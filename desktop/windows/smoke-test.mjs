/**
 * Starts the built app on Windows as a new user would: types a stand-in
 * server's address into the first form, then checks that the server's page can
 * reach Windows' device list. No Kindle is needed: the expected answer on a
 * machine without one is "no-kindle".
 *
 * Usage: node desktop/windows/smoke-test.mjs path\to\ShelfSend.exe
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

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
await new Promise((ready) => server.listen(0, "localhost", ready));

const localAppData = await mkdtemp(join(tmpdir(), "shelfsend-smoke-"));
const app = spawn(executable, [], {
  env: { ...process.env, LOCALAPPDATA: localAppData },
  stdio: "inherit",
});

function powershell(script) {
  const { stdout, stderr } = spawnSync("powershell", ["-NoProfile", "-Command", script], { encoding: "utf8" });
  if (stderr) console.log(stderr);
  return stdout.trim();
}

/** Types into whatever has focus, so this also checks that the form takes it. */
async function enterAddress() {
  await sleep(10_000);
  const address = `localhost:${server.address().port}`;
  powershell(`
    $shell = New-Object -ComObject WScript.Shell
    if (-not $shell.AppActivate(${app.pid})) { Write-Error "The app has no window" }
    Start-Sleep -Milliseconds 500
    $shell.SendKeys("${address}")
    Start-Sleep -Milliseconds 500
    Add-Type -AssemblyName System.Windows.Forms,System.Drawing
    $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
    $m = New-Object System.Drawing.Bitmap $b.Width, $b.Height
    [System.Drawing.Graphics]::FromImage($m).CopyFromScreen(0, 0, 0, 0, $m.Size)
    $m.Save("${join(localAppData, "shot.jpg").replaceAll("\\", "\\\\")}", [System.Drawing.Imaging.ImageFormat]::Jpeg)
    $shell.SendKeys("{ENTER}")`);
}
void enterAddress();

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
console.log("SHOT:" + ((await readFile(join(localAppData, "shot.jpg")).catch(() => Buffer.from(""))).toString("base64").match(/.{1,4000}/g) ?? []).join("\nSHOT:"));
console.log(await readFile(join(localAppData, "ShelfSend", "shelfsend.log"), "utf8").catch(() => "(no log)"));
process.exit(result.startsWith("no-kindle") ? 0 : 1);
