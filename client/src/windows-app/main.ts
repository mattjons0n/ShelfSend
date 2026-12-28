import { MessageHost, type HostMessage } from "./host";
import { WindowsUsbManager } from "./usb-bridge";

/**
 * Injected by the ShelfSend Windows app before the page's own scripts run, so
 * it works with any ShelfSend server without a server update.
 */
declare global {
  interface Window {
    readonly ipc?: { postMessage(message: string): void };
    /** Set by the app: the one origin allowed to reach the Kindle. */
    readonly __SHELFSEND_ORIGIN__?: string;
  }
}

if (window.ipc && window.location.origin === window.__SHELFSEND_ORIGIN__) {
  const { ipc } = window;
  const host = new MessageHost((message) => ipc.postMessage(message));
  Object.defineProperty(window, "__shelfsendReceive", {
    value: (message: HostMessage) => host.receive(message),
  });
  Object.defineProperty(navigator, "usb", {
    configurable: true,
    value: new WindowsUsbManager(host),
  });
}
