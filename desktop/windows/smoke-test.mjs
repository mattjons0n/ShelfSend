/**
 * Starts the built app on Windows against a stand-in server and checks that a
 * page can reach Windows' device list through it. No Kindle is needed: the
 * expected answer on a machine without one is "no-kindle".
 *
 * Usage: node desktop/windows/smoke-test.mjs path\to\ShelfSend.exe
 */
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const TIMEOUT_MS = 90_000;
const executable = resolve(process.argv[2] ?? "");

const PAGE = `<!DOCTYPE html><title>Stand-in library</title><script src="/check.js"></script>`;
const CHECK = `
  navigator.usb.requestDevice({ filters: [] })
    .then(() => "connected", (error) => error.code + ": " + error.message)
    .then((body) => fetch("/answer", { method: "POST", body }));`;

let answered;
const answer = new Promise((resolveAnswer) => { answered = resolveAnswer; });
const server = createServer(async (request, response) => {
  console.log(`${request.method} ${request.url}`);
  if (request.url === "/answer") {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    response.end();
    answered(Buffer.concat(chunks).toString("utf8"));
    return;
  }
  const script = request.url === "/check.js";
  response.setHeader("Content-Type", script ? "text/javascript" : "text/html");
  response.setHeader("Content-Security-Policy", "default-src 'self'");
  response.end(script ? CHECK : PAGE);
});
await new Promise((ready) => server.listen(0, "127.0.0.1", ready));

const localAppData = await mkdtemp(join(tmpdir(), "shelfsend-smoke-"));
await mkdir(join(localAppData, "ShelfSend"));
await writeFile(
  join(localAppData, "ShelfSend", "server.txt"),
  `http://127.0.0.1:${server.address().port}`,
);

const app = spawn(executable, [], {
  env: { ...process.env, LOCALAPPDATA: localAppData },
  stdio: "inherit",
});
const result = await Promise.race([
  answer,
  new Promise((stopped) => {
    app.once("error", (error) => stopped(`The app didn't start: ${error.message}`));
    app.once("exit", (code) => stopped(`The app exited with code ${code}`));
    setTimeout(() => stopped("The page never answered"), TIMEOUT_MS);
  }),
]);
app.kill();

console.log(`Answer: ${result}`);
console.log(await readFile(join(localAppData, "ShelfSend", "shelfsend.log"), "utf8").catch(() => "(no log)"));
process.exit(result.startsWith("no-kindle") ? 0 : 1);
