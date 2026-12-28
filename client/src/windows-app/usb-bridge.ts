import { decodeContainerHeader, decodeContainerParameters, encodeContainerHeader, encodeResponseContainer } from "../mtp/codec";
import {
  MTP_CONTAINER_HEADER_SIZE,
  MtpContainerType,
  MtpOperationCode,
  MtpResponseCode,
} from "../mtp/constants";
import type {
  UsbConfigurationLike,
  UsbConnectionEventLike,
  UsbDeviceLike,
  UsbDirection,
  UsbInTransferResultLike,
  UsbManagerLike,
  UsbOutTransferResultLike,
  UsbRequestDeviceOptionsLike,
} from "../usb/types";
import { HostError, type HostDevice, type WindowsHost } from "./host";
import { isConnectionLoss, MtpResponder, type MtpReply } from "./mtp-responder";

const PACKET_SIZE = 512;
const BULK_IN = 1;
const BULK_OUT = 2;
/** Upload bytes gathered before each message to the app. */
const WRITE_CHUNK_BYTES = 1024 * 1024;

function mtpConfiguration(): UsbConfigurationLike {
  const alternate = {
    alternateSetting: 0,
    interfaceClass: 0x06,
    interfaceSubclass: 0x01,
    interfaceProtocol: 0x01,
    interfaceName: "MTP",
    endpoints: [
      { endpointNumber: BULK_IN, direction: "in", type: "bulk", packetSize: PACKET_SIZE },
      { endpointNumber: BULK_OUT, direction: "out", type: "bulk", packetSize: PACKET_SIZE },
      { endpointNumber: 3, direction: "in", type: "interrupt", packetSize: 64 },
    ],
  } as const;
  return {
    configurationValue: 1,
    interfaces: [{ interfaceNumber: 0, alternate, alternates: [alternate] }],
  };
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const result = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.byteLength;
  }
  return result;
}

interface Command {
  readonly operation: number;
  readonly transactionId: number;
  readonly parameters: readonly number[];
}

/** One bulk-IN phase: its bytes, then the short packet that ends it. */
class InPhase {
  private buffered: Uint8Array[] = [];
  private bufferedLength = 0;
  private sourceDone = false;
  private readonly iterator: AsyncIterator<Uint8Array>;

  constructor(source: AsyncIterable<Uint8Array>) {
    this.iterator = source[Symbol.asyncIterator]();
  }

  /** Returns fewer than `length` bytes only when the phase is over. */
  async take(length: number): Promise<{ data: Uint8Array; ended: boolean }> {
    while (this.bufferedLength < length && !this.sourceDone) {
      const next = await this.iterator.next();
      if (next.done) {
        this.sourceDone = true;
      } else {
        this.buffered.push(next.value);
        this.bufferedLength += next.value.byteLength;
      }
    }
    const all = concat(this.buffered);
    const data = all.slice(0, length);
    const rest = all.subarray(data.byteLength);
    this.buffered = rest.byteLength > 0 ? [rest] : [];
    this.bufferedLength = rest.byteLength;
    return { data, ended: data.byteLength < length };
  }
}

async function* bytesOnly(bytes: Uint8Array): AsyncGenerator<Uint8Array> {
  yield bytes;
}

async function* withHeader(
  header: Uint8Array,
  chunks: AsyncIterable<Uint8Array>,
): AsyncGenerator<Uint8Array> {
  yield header;
  yield* chunks;
}

/**
 * A USB device made of a Windows Portable Devices connection.
 *
 * ShelfSend's page talks MTP over WebUSB bulk transfers. Windows keeps the
 * real USB interface to itself, so this class speaks the device's half of that
 * conversation and hands each operation to Windows through the app.
 */
export class WindowsKindleUsbDevice implements UsbDeviceLike {
  readonly vendorId: number;
  readonly productId: number;
  readonly manufacturerName: string;
  readonly productName: string;
  readonly serialNumber: string;
  readonly configurations: readonly UsbConfigurationLike[] = [mtpConfiguration()];
  readonly configuration = this.configurations[0];
  opened = false;

  private gone = false;
  private command: Command | undefined;
  private phase: Uint8Array[] = [];
  private uploadHeaderSeen = false;
  private uploadReceived = 0;
  private uploadFailure: unknown;
  private readonly inPhases: InPhase[] = [];

  constructor(
    private readonly host: WindowsHost,
    private readonly responder: MtpResponder,
    device: HostDevice,
  ) {
    this.vendorId = device.vendorId;
    this.productId = device.productId;
    this.manufacturerName = device.manufacturer;
    this.productName = device.model;
    this.serialNumber = device.serialNumber;
  }

  markGone(): void {
    this.gone = true;
    this.opened = false;
  }

  async open(): Promise<void> {
    this.assertPresent();
    this.opened = true;
  }

  async close(): Promise<void> {
    if (!this.opened) return;
    this.opened = false;
    // The app lets go of the Kindle here; connecting again starts afresh.
    this.gone = true;
    await this.host.call("disconnect", {});
  }

  async selectConfiguration(_configurationValue: number): Promise<void> {}
  async claimInterface(_interfaceNumber: number): Promise<void> {}
  async releaseInterface(_interfaceNumber: number): Promise<void> {}
  async selectAlternateInterface(_interface: number, _alternate: number): Promise<void> {}
  async clearHalt(_direction: UsbDirection, _endpoint: number): Promise<void> {}

  async transferOut(
    _endpointNumber: number,
    data: BufferSource,
  ): Promise<UsbOutTransferResultLike> {
    this.assertOpen();
    const bytes = data instanceof ArrayBuffer
      ? new Uint8Array(data)
      : new Uint8Array(data.buffer as ArrayBuffer, data.byteOffset, data.byteLength);
    // USB ends a phase with a transfer that is not a whole number of packets.
    const phaseEnded = bytes.byteLength % PACKET_SIZE !== 0 || bytes.byteLength === 0;
    if (this.command?.operation === MtpOperationCode.SendObject) {
      await this.receiveUpload(bytes, phaseEnded, this.command);
    } else {
      this.phase.push(bytes.slice());
      if (phaseEnded) {
        const complete = concat(this.phase);
        this.phase = [];
        await this.receivePhase(complete);
      }
    }
    return { status: "ok", bytesWritten: bytes.byteLength };
  }

  async transferIn(_endpointNumber: number, length: number): Promise<UsbInTransferResultLike> {
    this.assertOpen();
    const phase = this.inPhases[0];
    if (!phase) throw new DOMException("The Kindle has no answer waiting.", "NetworkError");
    try {
      const { data, ended } = await phase.take(length);
      if (ended) this.inPhases.shift();
      return { status: "ok", data: new DataView(data.buffer, data.byteOffset, data.byteLength) };
    } catch (error) {
      throw asUsbError(error);
    }
  }

  private async receivePhase(bytes: Uint8Array): Promise<void> {
    const header = decodeContainerHeader(bytes);
    const payload = bytes.subarray(MTP_CONTAINER_HEADER_SIZE);
    if (header.type === MtpContainerType.Command) {
      const command: Command = {
        operation: header.code,
        transactionId: header.transactionId,
        parameters: decodeContainerParameters(payload),
      };
      if (
        command.operation === MtpOperationCode.SendObjectInfo
        || command.operation === MtpOperationCode.SendObject
      ) {
        this.command = command;
        this.uploadHeaderSeen = false;
        this.uploadReceived = 0;
        this.uploadFailure = undefined;
        return;
      }
      await this.answer(command, () => this.responder.execute(command.operation, command.parameters));
      return;
    }
    const { command } = this;
    this.command = undefined;
    if (header.type !== MtpContainerType.Data || !command) {
      throw new DOMException("Unexpected MTP container.", "NetworkError");
    }
    await this.answer(command, () => this.responder.beginUpload(command.parameters, payload));
  }

  private async receiveUpload(
    bytes: Uint8Array,
    phaseEnded: boolean,
    command: Command,
  ): Promise<void> {
    let payload = bytes;
    if (!this.uploadHeaderSeen) {
      this.uploadHeaderSeen = true;
      payload = bytes.subarray(MTP_CONTAINER_HEADER_SIZE);
    }
    this.uploadReceived += payload.byteLength;
    if (this.uploadFailure === undefined) {
      this.phase.push(payload.slice());
      const waiting = this.phase.reduce((total, part) => total + part.byteLength, 0);
      if (phaseEnded || waiting >= WRITE_CHUNK_BYTES) {
        const chunk = concat(this.phase);
        this.phase = [];
        try {
          await this.responder.writeUpload(chunk);
        } catch (error) {
          // MTP reports a failed write after the data phase, not during it.
          this.uploadFailure = error;
        }
      }
    }
    if (!phaseEnded) return;
    this.command = undefined;
    this.phase = [];
    const expected = this.responder.expectedUploadSize;
    if (
      this.uploadFailure === undefined
      && expected !== undefined
      && expected !== this.uploadReceived
    ) {
      this.uploadFailure = new HostError("failed", "The file ended early.");
    }
    await this.answer(command, () => this.responder.finishUpload(this.uploadFailure));
  }

  /** Queues the answer without waiting, as a real device would. */
  private async answer(command: Command, work: () => Promise<MtpReply>): Promise<void> {
    const reply = work();
    reply.catch(() => undefined);
    const { operation, transactionId } = command;
    const first = async function* (): AsyncGenerator<Uint8Array> {
      const { code, data, stream, parameters } = await reply;
      const length = data?.byteLength ?? stream?.length;
      if (code !== MtpResponseCode.OK || length === undefined) {
        yield encodeResponseContainer(code, transactionId, parameters ?? []);
        return;
      }
      yield* withHeader(
        encodeContainerHeader(MtpContainerType.Data, operation, transactionId, length),
        stream?.chunks ?? bytesOnly(data!),
      );
    };
    const response = async function* (): AsyncGenerator<Uint8Array> {
      const { code, parameters } = await reply;
      yield encodeResponseContainer(code, transactionId, parameters ?? []);
    };
    this.inPhases.length = 0;
    this.inPhases.push(new InPhase(first()));
    if (returnsData(operation)) {
      // The page stops reading after an error response, so an unread second
      // phase is simply replaced by the next command's answer.
      this.inPhases.push(new InPhase(response()));
    }
  }

  private assertPresent(): void {
    if (this.gone) throw new DOMException("The Kindle was disconnected.", "NotFoundError");
  }

  private assertOpen(): void {
    this.assertPresent();
    if (!this.opened) throw new DOMException("The Kindle is not open.", "InvalidStateError");
  }
}

function returnsData(operation: number): boolean {
  switch (operation) {
    case MtpOperationCode.GetDeviceInfo:
    case MtpOperationCode.GetStorageIDs:
    case MtpOperationCode.GetStorageInfo:
    case MtpOperationCode.GetObjectHandles:
    case MtpOperationCode.GetObjectInfo:
    case MtpOperationCode.GetObject:
      return true;
    default:
      return false;
  }
}

function asUsbError(error: unknown): unknown {
  return isConnectionLoss(error)
    ? new DOMException("The Kindle was disconnected.", "NetworkError")
    : error;
}

/** Stands in for `navigator.usb` inside the ShelfSend Windows app. */
export class WindowsUsbManager implements UsbManagerLike {
  private device: WindowsKindleUsbDevice | undefined;
  private connecting = false;
  private readonly listeners = {
    connect: new Set<(event: UsbConnectionEventLike) => void>(),
    disconnect: new Set<(event: UsbConnectionEventLike) => void>(),
  };

  constructor(private readonly host: WindowsHost) {
    host.onDisconnect = () => this.handleDisconnect();
  }

  /** Windows already knows which device is the Kindle, so there is no chooser. */
  async requestDevice(_options: UsbRequestDeviceOptionsLike): Promise<UsbDeviceLike> {
    if (this.connecting) {
      throw new DOMException("ShelfSend is already connecting to the Kindle.", "InvalidStateError");
    }
    this.connecting = true;
    try {
      const details = await this.host.call("connect", {});
      const responder = new MtpResponder(this.host, details);
      try {
        await responder.prepare((files) => {
          void this.host.call("status", { text: `Reading Kindle (${files} files so far)` })
            .catch(() => undefined);
        });
      } catch (error) {
        await this.host.call("disconnect", {}).catch(() => undefined);
        throw error;
      } finally {
        await this.host.call("status", { text: "" }).catch(() => undefined);
      }
      this.device = new WindowsKindleUsbDevice(this.host, responder, details);
      return this.device;
    } finally {
      this.connecting = false;
    }
  }

  async getDevices(): Promise<UsbDeviceLike[]> {
    return [];
  }

  addEventListener(
    type: "connect" | "disconnect",
    listener: (event: UsbConnectionEventLike) => void,
  ): void {
    this.listeners[type].add(listener);
  }

  removeEventListener(
    type: "connect" | "disconnect",
    listener: (event: UsbConnectionEventLike) => void,
  ): void {
    this.listeners[type].delete(listener);
  }

  private handleDisconnect(): void {
    const { device } = this;
    if (!device) return;
    this.device = undefined;
    device.markGone();
    const event = Object.assign(new Event("disconnect"), { device }) as UsbConnectionEventLike;
    for (const listener of [...this.listeners.disconnect]) listener(event);
  }
}
