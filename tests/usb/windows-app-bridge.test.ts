import { afterEach, describe, expect, it } from "vitest";
import { openKindle, type ConnectedKindle } from "../../client/src/device-runtime";
import { MtpSession } from "../../client/src/mtp/session";
import { WebUsbBulkTransport } from "../../client/src/usb/bulk-transport";
import { requestKindleDevice } from "../../client/src/usb/device-discovery";
import { WindowsUsbManager } from "../../client/src/windows-app/usb-bridge";
import { FakeWindowsApp } from "./fake-windows-host";

const hooks = {
  onDescriptor: () => undefined,
  onUsbOpen: () => undefined,
  onMtpReading: () => undefined,
};
const leaseProvider = {
  acquire: async () => ({ scope: "realm" as const, released: false, release: async () => undefined }),
};

function bytes(length: number): Uint8Array<ArrayBuffer> {
  return Uint8Array.from({ length }, (_, index) => (index * 31 + (index >> 8)) & 0xff);
}

describe("Windows app USB bridge", () => {
  let connection: ConnectedKindle | undefined;

  async function connect(app: FakeWindowsApp) {
    const usb = new WindowsUsbManager(app.host);
    const device = await requestKindleDevice({ usb });
    connection = await openKindle(device, hooks, usb, { leaseProvider });
    return { usb, device, connection };
  }

  afterEach(async () => {
    await connection?.disconnect().catch(() => undefined);
    connection = undefined;
  });

  it("runs ShelfSend's own connect, self-test, send and removal through Windows", async () => {
    const app = new FakeWindowsApp();
    app.add("o1", "Existing book.azw3", bytes(5_000));
    const { connection: kindle } = await connect(app);

    expect(kindle.details).toMatchObject({
      vendorId: 0x1949,
      productId: 0x9981,
      model: "Kindle",
      storageId: 0x10001,
      documentsHandle: 1,
      freeBytes: 16_000_000_000n,
    });

    const prepared = await kindle.prepareAfterConnect();
    expect(prepared.selfTest.cleanedUp).toBe(true);
    expect(prepared.inventoryRefresh).toBe("complete");
    expect(app.names("o1")).toEqual(["Existing book.azw3"]);

    const book = bytes(700_123);
    const progress: number[] = [];
    const sent = await kindle.sendAzW3AndRefreshInventory(new Blob([book]), "New book.azw3", {
      onProgress: ({ bytesTransferred }) => progress.push(bytesTransferred),
    });
    expect(progress.at(-1)).toBe(book.byteLength);
    expect(app.named(sent.transfer.filename)?.data).toEqual(Buffer.from(book));
    expect(sent.inventory?.objects.some(({ handle }) => handle === sent.transfer.handle)).toBe(true);

    await kindle.removeBookAndRefreshInventory(sent.transfer.handle);
    expect(app.names("o1")).toEqual(["Existing book.azw3"]);

    await kindle.disconnect();
    expect(app.connected).toBe(false);
  });

  // Sizes around USB packet (512) and transfer (64 KiB) edges, with the 12-byte header.
  it.each([0, 1, 500, 501, 1_012, 65_524, 65_525, 131_060, 600_000])(
    "reads and writes a %i-byte file exactly",
    async (size) => {
      const app = new FakeWindowsApp();
      const content = bytes(size);
      const id = app.add("o1", "file.bin", content);
      const usb = new WindowsUsbManager(app.host);
      const transport = await WebUsbBulkTransport.connect(await usb.requestDevice({ filters: [] }), { usb });
      const session = new MtpSession(transport);
      const { MtpObjectStore } = await import("../../client/src/mtp/object-store");
      const store = new MtpObjectStore(session);
      await session.open();
      const [storageId] = await store.listStorageIds();
      const [documents] = await store.listObjectHandles({ storageId: storageId!, associationHandle: 0xffff_ffff });
      await store.listObjectHandles({ storageId: storageId!, associationHandle: documents });
      expect(await store.readObject(Number.parseInt(id.slice(1), 16))).toEqual(content);

      const created = await store.createObject({
        storageId: storageId!,
        parentHandle: documents!,
        filename: "copy.bin",
        size,
        data: content,
      });
      expect(await store.readObject(created.handle)).toEqual(content);
      await transport.close();
    },
  );

  it("removes what a failed upload left behind and keeps the connection usable", async () => {
    const app = new FakeWindowsApp();
    app.keepsPartialFiles = true;
    app.add("o1", "Existing book.azw3", bytes(100));
    const { connection: kindle } = await connect(app);
    await kindle.prepareAfterConnect();

    app.failures.set("write", "storage-full");
    await expect(kindle.sendAzW3(new Blob([bytes(300_000)]), "Too big.azw3"))
      .rejects.toMatchObject({ cleanupSucceeded: true });
    expect(app.names("o1")).toEqual(["Existing book.azw3"]);

    app.failures.clear();
    const sent = await kindle.sendAzW3(new Blob([bytes(300_000)]), "Fits.azw3");
    expect(app.names("o1")).toContain(sent.filename);
  });

  it("reports a refused delete instead of claiming the book is gone", async () => {
    const app = new FakeWindowsApp();
    app.add("o1", "Existing book.azw3", bytes(5_000), "o30");
    const { connection: kindle } = await connect(app);
    await kindle.prepareAfterConnect();

    app.failures.set("delete", "access-denied");
    await expect(kindle.removeBookAndRefreshInventory(0x30)).rejects.toThrow(/0x200f/u);
    expect(app.names("o1")).toEqual(["Existing book.azw3"]);
  });

  it("tells the page when the Kindle is unplugged", async () => {
    const app = new FakeWindowsApp();
    const { usb, device, connection: kindle } = await connect(app);
    const gone: unknown[] = [];
    usb.addEventListener("disconnect", (event) => gone.push(event.device));

    app.unplug();
    expect(gone).toEqual([device]);
    await expect(kindle.runSelfTest()).rejects.toThrow();

    // Plugging it back in and connecting again works without a page reload.
    await kindle.closeAfterPhysicalDisconnect();
    const again = await connect(app);
    expect((await again.connection.runSelfTest()).cleanedUp).toBe(true);
  });

  it("passes on why no Kindle could be reached", async () => {
    const app = new FakeWindowsApp();
    app.failures.set("connect", "no-kindle");
    await expect(requestKindleDevice({ usb: new WindowsUsbManager(app.host) }))
      .rejects.toMatchObject({ code: "USB_DEVICE_NOT_FOUND" });
  });

  it("reads the book folders before the page starts its own timed requests", async () => {
    const app = new FakeWindowsApp();
    const downloads = app.add("o1", "Downloads");
    app.add(downloads, "Store book.kfx", bytes(10));
    const sidecar = app.add("o1", "Existing book.sdr");
    await new WindowsUsbManager(app.host).requestDevice({ filters: [] });

    const listed = app.requests.filter(({ op }) => op === "children").map(({ parent }) => parent);
    expect(listed).toEqual(["s10001", "o1", downloads]);
    expect(listed).not.toContain(sidecar);
  });
});
