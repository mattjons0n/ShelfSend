/**
 * Starts the built app on Windows against a stand-in server and checks that a
 * page can reach Windows' device list through it. No Kindle is needed: the
 * expected answer on a machine without one is "no-kindle".
 *
 * Usage: node desktop/windows/smoke-test.mjs path\to\ShelfSend.exe
 */
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const DEBUG_PORT = 9333;
const executable = resolve(process.argv[2] ?? "");

const server = createServer((_request, response) => {
  response.setHeader("Content-Type", "text/html");
  response.setHeader("Content-Security-Policy", "default-src 'self'");
  response.end("<!DOCTYPE html><title>Stand-in library</title>");
});
await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
const origin = `http://127.0.0.1:${server.address().port}`;

const localAppData = await mkdtemp(join(tmpdir(), "shelfsend-smoke-"));
await mkdir(join(localAppData, "ShelfSend"));
await writeFile(join(localAppData, "ShelfSend", "server.txt"), origin);

const app = spawn(executable, [], {
  env: {
    ...process.env,
    LOCALAPPDATA: localAppData,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${DEBUG_PORT}`,
  },
  stdio: "inherit",
});

async function findPage() {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (app.exitCode !== null) throw new Error(`The app exited with code ${app.exitCode}`);
    try {
      const pages = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json();
      const page = pages.find(({ url }) => url.startsWith(origin));
      if (page) return page;
    } catch {
      // The window is still starting.
    }
    await sleep(500);
  }
  throw new Error("The app never opened the library page");
}

async function evaluate(page, expression) {
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((opened, failed) => {
    socket.onopen = opened;
    socket.onerror = failed;
  });
  const answer = new Promise((answered) => {
    socket.onmessage = ({ data }) => answered(JSON.parse(data));
  });
  socket.send(JSON.stringify({
    id: 1,
    method: "Runtime.evaluate",
    params: { expression, awaitPromise: true, returnByValue: true },
  }));
  const message = await Promise.race([
    answer,
    sleep(30_000).then(() => { throw new Error("The page did not answer"); }),
  ]);
  socket.close();
  return message.result.result.value;
}

let failure;
try {
  const result = await evaluate(await findPage(), `
    navigator.usb.requestDevice({ filters: [] })
      .then(() => "connected", (error) => error.code + ": " + error.message)`);
  console.log(`Answer from Windows: ${result}`);
  if (!String(result).startsWith("no-kindle")) {
    throw new Error("Expected Windows to report that no Kindle is connected");
  }
} catch (error) {
  failure = error;
} finally {
  app.kill();
  server.close();
  console.log(await readFile(join(localAppData, "ShelfSend", "shelfsend.log"), "utf8").catch(() => "(no log)"));
}
if (failure) {
  console.error(failure);
  process.exit(1);
}
process.exit(0);
