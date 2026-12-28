# ShelfSend for Windows

A small Windows program that opens your existing ShelfSend library in its own window and sends books to a Kindle over USB.

Chrome and Edge can't open a Kindle on Windows: Windows gives the Kindle its own file-transfer driver, and those browsers only open devices that use a different one. This app reaches the Kindle through Windows' own file-transfer system instead, as File Explorer does. There is no driver to change.

> [!IMPORTANT]
> This is a first version. It has been tested against a simulated Kindle, not yet with a real one.

## Use it

You need 64-bit Windows 10 or 11, and a ShelfSend server you can open at an `https://` address (or on the same computer). The server needs no update.

1. Start `ShelfSend.exe`. There is nothing to install. The program isn't signed, so Windows may warn you: choose **More info**, then **Run anyway**.
2. Enter the address you use to open ShelfSend in your browser.
3. Plug in the Kindle and unlock it.
4. Choose **Connect eReader → Kindle**. There is no device chooser. The first connection can take a minute or more with many books; the window title shows progress.

Use one Kindle at a time. Kindles that appear as a drive letter aren't supported by this app.

The **ShelfSend** menu reloads the library, changes the server and opens the log. The log records connection problems and the Kindle's model and firmware, but not its serial number or your book titles. Settings, the log and browser data are in `%LOCALAPPDATA%\ShelfSend`.

## How it works

```text
ShelfSend page ── MTP over WebUSB calls ──> bridge script ── messages ──> app ── WPD ──> Kindle
```

- The app shows the server's page in Microsoft Edge WebView2 and adds a script to it before it loads. The script, in [`client/src/windows-app`](../../client/src/windows-app), replaces `navigator.usb` with one that answers the page's MTP requests.
- The app, in [`src`](src), carries those requests out through Windows Portable Devices (WPD). `src/protocol.rs` and `client/src/windows-app/host.ts` describe the same messages and must change together.
- The page keeps all of ShelfSend's own rules: the write test on connecting, checking each transfer, and deleting only exact files.
- Only pages from the chosen server may reach the Kindle, and the app refuses plain `http://` servers on other computers.

## Build and test

Pull requests that touch the app build it on Windows and attach `ShelfSend.exe` to the **Windows app** workflow run. To build it yourself, install Node.js 24 and Rust, then run this in the repository root:

```sh
npm ci
npm run build:windows-bridge
cd desktop/windows
cargo build --release
```

`cargo test` runs on any system. `npx vitest run tests/usb` runs ShelfSend's real connect, send and removal steps against a simulated Windows Kindle. `node desktop/windows/smoke-test.mjs <path to ShelfSend.exe>` starts the built app on Windows and checks that the page can reach Windows' device list.
