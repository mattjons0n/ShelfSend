import {
  decodeBase64,
  encodeBase64,
  MessageHost,
  type HostDevice,
  type HostErrorCode,
  type HostMessage,
} from "../../client/src/windows-app/host";

interface FakeObject {
  parent: string;
  name: string;
  folder: boolean;
  data: Uint8Array;
  modified: string;
}

type Request = { id: number; op: string } & Record<string, unknown>;

class Failure extends Error {
  constructor(readonly code: HostErrorCode) {
    super(code);
  }
}

/** The app's side of the conversation, with a small Kindle held in memory. */
export class FakeWindowsApp {
  readonly host = new MessageHost((message) => {
    const request = JSON.parse(message) as Request;
    this.requests.push(request);
    queueMicrotask(() => this.answer(request));
  });
  readonly requests: Request[] = [];
  readonly objects = new Map<string, FakeObject>();
  readonly failures = new Map<string, HostErrorCode>();
  /** Whether Windows leaves part of a file behind when a write is abandoned. */
  keepsPartialFiles = false;
  connected = false;
  device: HostDevice = {
    vendorId: 0x1949,
    productId: 0x9981,
    manufacturer: "Amazon",
    model: "Kindle",
    firmware: "5.17.1",
    serialNumber: "G000AA0000000001",
  };
  private nextObject = 0x40;
  private reading: { data: Uint8Array; offset: number } | undefined;
  private writing: { object: FakeObject; size: number; chunks: Uint8Array[] } | undefined;

  constructor() {
    this.add("s10001", "documents", undefined, "o1");
    this.add("s10001", "system", undefined, "o2");
  }

  add(parent: string, name: string, data?: Uint8Array, id = this.newId()): string {
    this.objects.set(id, {
      parent,
      name,
      folder: data === undefined,
      data: data ?? new Uint8Array(),
      modified: "20261201T101500",
    });
    return id;
  }

  named(name: string): FakeObject | undefined {
    return [...this.objects.values()].find((object) => object.name === name);
  }

  names(parent: string): string[] {
    return [...this.objects.values()]
      .filter((object) => object.parent === parent)
      .map(({ name }) => name);
  }

  unplug(): void {
    this.connected = false;
    this.send({ event: "disconnected" });
  }

  private newId(): string {
    const id = `o${this.nextObject.toString(16).toUpperCase()}`;
    this.nextObject += 1;
    return id;
  }

  private send(message: HostMessage): void {
    this.host.receive(JSON.parse(JSON.stringify(message)) as HostMessage);
  }

  private answer(request: Request): void {
    try {
      const failure = this.failures.get(request.op);
      if (failure) throw new Failure(failure);
      this.send({ id: request.id, ok: this.perform(request) });
    } catch (error) {
      if (!(error instanceof Failure)) throw error;
      this.send({ id: request.id, error: { code: error.code, message: error.message } });
    }
  }

  private object(request: Request): FakeObject {
    const object = this.objects.get(request.object as string);
    if (!object) throw new Failure("not-found");
    return object;
  }

  private perform(request: Request): unknown {
    if (request.op === "connect") {
      this.connected = true;
      return this.device;
    }
    if (request.op === "status") return null;
    if (request.op === "disconnect") {
      this.connected = false;
      return null;
    }
    if (!this.connected) throw new Failure("not-connected");
    switch (request.op) {
      case "storages":
        return [{
          id: "s10001",
          description: "Internal Storage",
          capacity: 32_000_000_000,
          free: 16_000_000_000,
          writable: true,
        }];
      case "children":
        return [...this.objects]
          .filter(([, object]) => object.parent === request.parent)
          .map(([id]) => id);
      case "info": {
        const object = this.object(request);
        return {
          id: request.object,
          parentId: object.parent,
          name: object.name,
          folder: object.folder,
          format: object.folder ? 0x3001 : 0x3000,
          size: object.data.byteLength,
          modified: object.modified,
          isProtected: false,
        };
      }
      case "delete":
        this.object(request);
        this.objects.delete(request.object as string);
        return null;
      case "openRead":
        this.reading = { data: this.object(request).data, offset: 0 };
        return { size: this.reading.data.byteLength };
      case "read": {
        if (!this.reading) throw new Failure("failed");
        // Uneven pieces, as Windows does not promise full reads.
        const length = Math.min(request.length as number, 70_001);
        const chunk = this.reading.data.subarray(this.reading.offset, this.reading.offset + length);
        this.reading.offset += chunk.byteLength;
        return encodeBase64(chunk);
      }
      case "create":
        this.writing = {
          object: {
            parent: request.parent as string,
            name: request.name as string,
            folder: false,
            data: new Uint8Array(),
            modified: (request.modified as string).slice(0, 15),
          },
          size: request.size as number,
          chunks: [],
        };
        return null;
      case "write":
        if (!this.writing) throw new Failure("failed");
        this.writing.chunks.push(decodeBase64(request.data as string));
        return null;
      case "commit": {
        const { writing } = this;
        if (!writing) throw new Failure("failed");
        writing.object.data = Buffer.concat(writing.chunks);
        if (writing.object.data.byteLength !== writing.size) throw new Failure("failed");
        this.writing = undefined;
        const id = this.newId();
        this.objects.set(id, writing.object);
        return id;
      }
      case "abort":
        if (this.writing && this.keepsPartialFiles) this.objects.set(this.newId(), this.writing.object);
        this.writing = undefined;
        this.reading = undefined;
        return null;
      default:
        throw new Failure("failed");
    }
  }
}
