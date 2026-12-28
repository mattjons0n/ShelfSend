import {
  MTP_ROOT_PARENT,
  MtpAssociationType,
  MtpObjectFormat,
  MtpOperationCode,
  MtpResponseCode,
} from "../mtp/constants";
import {
  decodeObjectInfo,
  encodeDeviceInfo,
  encodeObjectHandles,
  encodeObjectInfo,
  encodeStorageIds,
  encodeStorageInfo,
} from "../mtp/datasets";
import {
  decodeBase64,
  encodeBase64,
  HostError,
  type HostDevice,
  type WindowsHost,
} from "./host";

const READ_CHUNK_BYTES = 512 * 1024;
const UINT32_MAX = 0xffff_ffff;
/** Handles chosen here rather than by the Kindle, kept clear of real ones. */
const FIRST_ASSIGNED_HANDLE = 0xe000_0000;
const LAST_ASSIGNED_HANDLE = 0xffff_fffe;
const MAX_PREPARE_MS = 3 * 60_000;

const SUPPORTED_OPERATIONS = [
  MtpOperationCode.GetDeviceInfo,
  MtpOperationCode.OpenSession,
  MtpOperationCode.CloseSession,
  MtpOperationCode.GetStorageIDs,
  MtpOperationCode.GetStorageInfo,
  MtpOperationCode.GetObjectHandles,
  MtpOperationCode.GetObjectInfo,
  MtpOperationCode.GetObject,
  MtpOperationCode.DeleteObject,
  MtpOperationCode.SendObjectInfo,
  MtpOperationCode.SendObject,
];

export interface MtpReply {
  readonly code: number;
  readonly parameters?: readonly number[];
  readonly data?: Uint8Array;
  /** Streams the data phase instead of `data`; must yield `length` bytes. */
  readonly stream?: { readonly length: number; readonly chunks: AsyncIterable<Uint8Array> };
}

interface PendingUpload {
  readonly handle: number;
  readonly storageId: number;
  readonly parentId: string;
  readonly filename: string;
  readonly size: number;
}

class MtpFailure extends Error {
  constructor(readonly code: number) {
    super(`MTP response 0x${code.toString(16)}`);
  }
}

function responseCodeFor(error: unknown): number {
  if (error instanceof MtpFailure) return error.code;
  if (error instanceof HostError) {
    switch (error.code) {
      case "not-found": return MtpResponseCode.InvalidObjectHandle;
      case "access-denied": return MtpResponseCode.AccessDenied;
      case "storage-full": return MtpResponseCode.StoreFull;
      // Without a device there is nobody left to answer.
      case "disconnected":
      case "not-connected": throw error;
      default: return MtpResponseCode.GeneralError;
    }
  }
  throw error;
}

/** `o1A` and `s10001` are how Windows' MTP driver spells handle 0x1A and storage 0x10001. */
function handleFromWpdId(id: string, prefix: "o" | "s"): number | undefined {
  const match = /^([os])([0-9a-f]{1,8})$/iu.exec(id);
  if (!match || match[1]!.toLowerCase() !== prefix) return undefined;
  const value = Number.parseInt(match[2]!, 16);
  return value > 0 && value < FIRST_ASSIGNED_HANDLE ? value : undefined;
}

/** Answers MTP operations by calling Windows Portable Devices in the app. */
export class MtpResponder {
  private readonly idsByHandle = new Map<number, string>();
  private readonly handlesById = new Map<string, number>();
  private readonly storageIds = new Map<number, string>();
  private readonly storageByObjectId = new Map<string, number>();
  private readonly failedUploads = new Map<number, PendingUpload>();
  private nextAssignedHandle = FIRST_ASSIGNED_HANDLE;
  private upload: PendingUpload | undefined;

  constructor(private readonly host: WindowsHost, private readonly device: HostDevice) {}

  /**
   * Walks the root and the book folders before the MTP session starts.
   *
   * Windows reads a folder from the Kindle the first time it is listed, which
   * can take longer than the page waits for a single MTP answer. Nothing found
   * here is reused: later listings always ask Windows again.
   */
  async prepare(onProgress: (files: number) => void): Promise<void> {
    const deadline = Date.now() + MAX_PREPARE_MS;
    let files = 0;
    const visit = async (parent: string, isRoot: boolean): Promise<void> => {
      for (const id of await this.host.call("children", { parent })) {
        if (Date.now() > deadline) return;
        files += 1;
        if (files % 25 === 0) onProgress(files);
        try {
          const info = await this.host.call("info", { object: id });
          if (!info.folder || info.name.toLowerCase().endsWith(".sdr")) continue;
          if (isRoot && info.name.toLowerCase() !== "documents") continue;
          await visit(id, false);
        } catch (error) {
          if (isConnectionLoss(error)) throw error;
          // The page's own scan reports files and folders it cannot read.
        }
      }
    };
    for (const storage of await this.host.call("storages", {})) await visit(storage.id, true);
  }

  async execute(operation: number, parameters: readonly number[]): Promise<MtpReply> {
    try {
      return await this.dispatch(operation, parameters);
    } catch (error) {
      return { code: responseCodeFor(error) };
    }
  }

  private async dispatch(operation: number, parameters: readonly number[]): Promise<MtpReply> {
    const ok = MtpResponseCode.OK;
    switch (operation) {
      case MtpOperationCode.OpenSession:
      case MtpOperationCode.CloseSession:
        return { code: ok };
      case MtpOperationCode.GetDeviceInfo:
        return { code: ok, data: this.deviceInfo() };
      case MtpOperationCode.GetStorageIDs:
        return { code: ok, data: encodeStorageIds(await this.listStorages()) };
      case MtpOperationCode.GetStorageInfo:
        return { code: ok, data: await this.storageInfo(parameters[0] ?? 0) };
      case MtpOperationCode.GetObjectHandles:
        return { code: ok, data: await this.objectHandles(parameters) };
      case MtpOperationCode.GetObjectInfo:
        return { code: ok, data: await this.objectInfo(this.requireObject(parameters[0])) };
      case MtpOperationCode.GetObject:
        return { code: ok, stream: await this.readObject(this.requireObject(parameters[0])) };
      case MtpOperationCode.DeleteObject:
        await this.deleteObject(parameters[0] ?? 0);
        return { code: ok };
      default:
        return { code: MtpResponseCode.OperationNotSupported };
    }
  }

  private deviceInfo(): Uint8Array {
    return encodeDeviceInfo({
      standardVersion: 100,
      vendorExtensionId: 6,
      vendorExtensionVersion: 100,
      vendorExtensionDescription: "microsoft.com: 1.0;",
      functionalMode: 0,
      operationsSupported: SUPPORTED_OPERATIONS,
      eventsSupported: [],
      devicePropertiesSupported: [],
      captureFormats: [],
      imageFormats: [MtpObjectFormat.Undefined, MtpObjectFormat.Association],
      manufacturer: this.device.manufacturer,
      model: this.device.model,
      deviceVersion: this.device.firmware,
      serialNumber: this.device.serialNumber,
    });
  }

  private async listStorages(): Promise<number[]> {
    this.storageIds.clear();
    const storages = await this.host.call("storages", {});
    return storages.map((storage, index) => {
      const parsed = handleFromWpdId(storage.id, "s");
      const id = parsed !== undefined && !this.storageIds.has(parsed)
        ? parsed
        : 0x7fff_0001 + index;
      this.storageIds.set(id, storage.id);
      return id;
    });
  }

  private async storageInfo(storageId: number): Promise<Uint8Array> {
    const wpdId = this.storageIds.get(storageId);
    const storage = (await this.host.call("storages", {})).find(({ id }) => id === wpdId);
    if (!storage) throw new MtpFailure(MtpResponseCode.InvalidStorageID);
    return encodeStorageInfo({
      storageType: 3,
      filesystemType: 2,
      accessCapability: storage.writable ? 0 : 1,
      maxCapacity: BigInt(storage.capacity),
      freeSpaceInBytes: BigInt(storage.free),
      freeSpaceInImages: UINT32_MAX,
      storageDescription: storage.description,
      volumeLabel: "",
    });
  }

  private async objectHandles(parameters: readonly number[]): Promise<Uint8Array> {
    const [storageId = 0, format = 0, parentHandle = 0] = parameters;
    if (format !== 0) throw new MtpFailure(MtpResponseCode.SpecificationByFormatUnsupported);
    // Zero would mean every object on the Kindle, which ShelfSend never asks for.
    if (parentHandle === 0) throw new MtpFailure(MtpResponseCode.InvalidParentObject);
    const parentId = this.parentId(storageId, parentHandle);
    const children = await this.host.call("children", { parent: parentId });
    return encodeObjectHandles(children.map((id) => {
      this.storageByObjectId.set(id, storageId);
      return this.handleFor(id);
    }));
  }

  private async objectInfo(id: string): Promise<Uint8Array> {
    const info = await this.host.call("info", { object: id });
    const storageId = this.storageByObjectId.get(id);
    if (storageId === undefined) throw new MtpFailure(MtpResponseCode.InvalidObjectHandle);
    return encodeObjectInfo({
      storageId,
      objectFormat: info.folder ? MtpObjectFormat.Association : info.format,
      protectionStatus: info.isProtected ? 1 : 0,
      compressedSize: Math.min(info.size, UINT32_MAX),
      thumbFormat: 0,
      thumbCompressedSize: 0,
      thumbPixelWidth: 0,
      thumbPixelHeight: 0,
      imagePixelWidth: 0,
      imagePixelHeight: 0,
      imageBitDepth: 0,
      parentHandle: info.parentId === this.storageIds.get(storageId) ? 0 : this.handleFor(info.parentId),
      associationType: info.folder ? MtpAssociationType.GenericFolder : MtpAssociationType.Undefined,
      associationDescription: 0,
      sequenceNumber: 0,
      filename: info.name,
      captureDate: "",
      modificationDate: info.modified,
      keywords: "",
    });
  }

  private async readObject(id: string): Promise<NonNullable<MtpReply["stream"]>> {
    const { size } = await this.host.call("openRead", { object: id });
    if (size > UINT32_MAX - 12) {
      await this.host.call("abort", {});
      throw new MtpFailure(MtpResponseCode.GeneralError);
    }
    const { host } = this;
    return {
      length: size,
      chunks: (async function* () {
        let remaining = size;
        while (remaining > 0) {
          const chunk = decodeBase64(
            await host.call("read", { length: Math.min(READ_CHUNK_BYTES, remaining) }),
          );
          if (chunk.byteLength === 0) break;
          remaining -= chunk.byteLength;
          yield chunk;
        }
        await host.call("abort", {});
      })(),
    };
  }

  /** SendObjectInfo: opens the new file and reserves the handle it will get. */
  async beginUpload(parameters: readonly number[], dataset: Uint8Array): Promise<MtpReply> {
    try {
      const [storageId = 0, parentHandle = 0] = parameters;
      const parentId = this.parentId(storageId, parentHandle);
      const info = decodeObjectInfo(dataset);
      if (info.objectFormat === MtpObjectFormat.Association) {
        throw new MtpFailure(MtpResponseCode.InvalidObjectFormatCode);
      }
      await this.host.call("create", {
        parent: parentId,
        name: info.filename,
        size: info.compressedSize,
        modified: info.modificationDate,
      });
      const handle = this.assignHandle();
      this.upload = { handle, storageId, parentId, filename: info.filename, size: info.compressedSize };
      return { code: MtpResponseCode.OK, parameters: [storageId, parentHandle, handle] };
    } catch (error) {
      return { code: responseCodeFor(error) };
    }
  }

  /** The size SendObject must deliver, or undefined without a SendObjectInfo. */
  get expectedUploadSize(): number | undefined {
    return this.upload?.size;
  }

  async writeUpload(bytes: Uint8Array): Promise<void> {
    if (bytes.byteLength > 0) await this.host.call("write", { data: encodeBase64(bytes) });
  }

  async finishUpload(failure?: unknown): Promise<MtpReply> {
    const { upload } = this;
    if (!upload) return { code: MtpResponseCode.NoValidObjectInfo };
    this.upload = undefined;
    try {
      if (failure !== undefined) throw failure;
      const id = await this.host.call("commit", {});
      this.idsByHandle.set(upload.handle, id);
      this.handlesById.set(id, upload.handle);
      this.storageByObjectId.set(id, upload.storageId);
      return { code: MtpResponseCode.OK };
    } catch (error) {
      this.failedUploads.set(upload.handle, upload);
      if (!isConnectionLoss(error)) await this.host.call("abort", {}).catch(() => undefined);
      return { code: responseCodeFor(error) };
    }
  }

  private async deleteObject(handle: number): Promise<void> {
    const failed = this.failedUploads.get(handle) ?? (
      this.upload?.handle === handle ? this.upload : undefined
    );
    if (!failed) {
      const id = this.requireObject(handle);
      // A folder delete could take the user's books with it, and ShelfSend
      // only ever deletes single files.
      if ((await this.host.call("info", { object: id })).folder) {
        throw new MtpFailure(MtpResponseCode.ObjectWriteProtected);
      }
      await this.host.call("delete", { object: id });
      this.forget(id);
      return;
    }
    if (this.upload === failed) {
      this.upload = undefined;
      this.failedUploads.set(handle, failed);
      await this.host.call("abort", {});
    }
    // Windows normally discards an unfinished file itself. If part of it
    // stayed behind, remove exactly that: same folder, same unique name, and
    // never listed to the page before.
    for (const id of await this.host.call("children", { parent: failed.parentId })) {
      if (this.handlesById.has(id)) continue;
      const info = await this.host.call("info", { object: id });
      if (!info.folder && info.name === failed.filename) {
        await this.host.call("delete", { object: id });
      }
    }
    this.failedUploads.delete(handle);
  }

  private parentId(storageId: number, handle: number): string {
    const storage = this.storageIds.get(storageId);
    if (storage === undefined) throw new MtpFailure(MtpResponseCode.InvalidStorageID);
    if (handle === MTP_ROOT_PARENT) return storage;
    const id = this.idsByHandle.get(handle);
    if (id === undefined) throw new MtpFailure(MtpResponseCode.InvalidParentObject);
    return id;
  }

  private requireObject(handle: number | undefined): string {
    const id = handle === undefined ? undefined : this.idsByHandle.get(handle);
    if (id === undefined) throw new MtpFailure(MtpResponseCode.InvalidObjectHandle);
    return id;
  }

  private handleFor(id: string): number {
    const known = this.handlesById.get(id);
    if (known !== undefined) return known;
    const own = handleFromWpdId(id, "o");
    const handle = own !== undefined && !this.idsByHandle.has(own) ? own : this.assignHandle();
    this.idsByHandle.set(handle, id);
    this.handlesById.set(id, handle);
    return handle;
  }

  private assignHandle(): number {
    if (this.nextAssignedHandle > LAST_ASSIGNED_HANDLE) {
      throw new MtpFailure(MtpResponseCode.GeneralError);
    }
    const handle = this.nextAssignedHandle;
    this.nextAssignedHandle += 1;
    return handle;
  }

  /** The Kindle may give a deleted file's ID to the next new file. */
  private forget(id: string): void {
    const handle = this.handlesById.get(id);
    this.handlesById.delete(id);
    this.storageByObjectId.delete(id);
    if (handle !== undefined) this.idsByHandle.delete(handle);
  }
}

export function isConnectionLoss(error: unknown): boolean {
  return error instanceof HostError
    && (error.code === "disconnected" || error.code === "not-connected");
}
