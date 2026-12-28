/**
 * Messages between the injected bridge and the ShelfSend Windows app.
 *
 * Every request gets exactly one reply. The app only knows Windows Portable
 * Devices (WPD) object IDs; MTP handles and datasets stay on this side.
 * Keep this in step with `desktop/windows/src/protocol.rs`.
 */
export type HostErrorCode =
  | "no-kindle"
  | "several-kindles"
  | "not-connected"
  | "disconnected"
  | "not-found"
  | "access-denied"
  | "storage-full"
  | "failed";

export interface HostDevice {
  readonly vendorId: number;
  readonly productId: number;
  readonly manufacturer: string;
  readonly model: string;
  readonly firmware: string;
  readonly serialNumber: string;
}

export interface HostStorage {
  readonly id: string;
  readonly description: string;
  readonly capacity: number;
  readonly free: number;
  readonly writable: boolean;
}

export interface HostObject {
  readonly id: string;
  readonly parentId: string;
  readonly name: string;
  readonly folder: boolean;
  /** MTP object format code, for example 0x3000. */
  readonly format: number;
  readonly size: number;
  /** `YYYYMMDDThhmmss`, or empty when the Kindle reports no date. */
  readonly modified: string;
  readonly isProtected: boolean;
}

export interface HostOperations {
  connect: { request: Record<never, never>; reply: HostDevice };
  disconnect: { request: Record<never, never>; reply: null };
  storages: { request: Record<never, never>; reply: readonly HostStorage[] };
  children: { request: { parent: string }; reply: readonly string[] };
  info: { request: { object: string }; reply: HostObject };
  delete: { request: { object: string }; reply: null };
  openRead: { request: { object: string }; reply: { size: number } };
  /** Base64 data; an empty string means end of file. */
  read: { request: { length: number }; reply: string };
  create: {
    request: { parent: string; name: string; size: number; modified: string };
    reply: null;
  };
  write: { request: { data: string }; reply: null };
  /** Finishes the file opened by `create` and returns its object ID. */
  commit: { request: Record<never, never>; reply: string };
  /** Drops the open read or write stream, if there is one. */
  abort: { request: Record<never, never>; reply: null };
  /** Shown in the window title; an empty string restores the normal title. */
  status: { request: { text: string }; reply: null };
}

export class HostError extends Error {
  constructor(readonly code: HostErrorCode, message: string) {
    super(message);
    this.name = "HostError";
  }
}

export interface WindowsHost {
  call<K extends keyof HostOperations>(
    operation: K,
    request: HostOperations[K]["request"],
  ): Promise<HostOperations[K]["reply"]>;
  /** Called when Windows reports that the connected Kindle has gone. */
  onDisconnect: (() => void) | undefined;
}

export type HostMessage =
  | { readonly id: number; readonly ok: unknown }
  | { readonly id: number; readonly error: { readonly code: HostErrorCode; readonly message: string } }
  | { readonly event: "disconnected" };

export class MessageHost implements WindowsHost {
  onDisconnect: (() => void) | undefined;
  /** Starts differently on each page load, so a reload never takes an old reply. */
  private nextId = Date.now() * 1_000;
  private readonly pending = new Map<number, {
    resolve: (value: never) => void;
    reject: (reason: unknown) => void;
  }>();

  constructor(private readonly post: (message: string) => void) {}

  call<K extends keyof HostOperations>(
    operation: K,
    request: HostOperations[K]["request"],
  ): Promise<HostOperations[K]["reply"]> {
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.post(JSON.stringify({ id, op: operation, ...request }));
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  receive(message: HostMessage): void {
    if ("event" in message) {
      this.onDisconnect?.();
      return;
    }
    const waiting = this.pending.get(message.id);
    if (!waiting) return;
    this.pending.delete(message.id);
    if ("error" in message) {
      waiting.reject(new HostError(message.error.code, message.error.message));
    } else {
      waiting.resolve(message.ok as never);
    }
  }
}

export function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let offset = 0; offset < bytes.byteLength; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

export function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}
