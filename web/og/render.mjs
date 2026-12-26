// Draws the pictures the site is known by outside itself, into web/public/:
// og.png, which a shared link shows, from og.html beside this file, and
// favicon.ico and apple-touch-icon.png from web/public/icon.svg. The pictures
// are committed, so no build runs this. Run it after changing a source, and
// look at what it drew:
//
//   node web/og/render.mjs
//
// It needs Chrome or Chromium. CHROME=<path> names one it does not find.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const PUBLIC = new URL("../public/", import.meta.url);
const BROWSERS = [
  process.env.CHROME,
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
];
const browser = BROWSERS.find((path) => path !== undefined && existsSync(path));
if (browser === undefined) throw new Error("No Chrome found. Name one: CHROME=<path> node web/og/render.mjs");

const profile = mkdtempSync(join(tmpdir(), "waybill-og-"));
// Port 0: Chrome picks a free one and prints where it listens.
const chrome = spawn(browser, ["--headless=new", "--hide-scrollbars", "--no-first-run", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
const listening = await new Promise((resolve, reject) => {
  let said = "";
  chrome.stderr.on("data", (chunk) => {
    said += chunk;
    const found = /ws:\/\/127\.0\.0\.1:(\d+)\//.exec(said);
    if (found) resolve(`http://127.0.0.1:${found[1]}`);
  });
  chrome.on("exit", () => reject(new Error(`Chrome ended before it listened:\n${said}`)));
});

const [page] = await (await fetch(`${listening}/json/list`)).json();
const socket = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((open) => socket.addEventListener("open", open, { once: true }));
let calls = 0;
function call(method, params = {}) {
  const id = ++calls;
  return new Promise((resolve, reject) => {
    const answer = ({ data }) => {
      const message = JSON.parse(data);
      if (message.id !== id) return;
      socket.removeEventListener("message", answer);
      if (message.error) reject(new Error(`${method}: ${message.error.message}`));
      else resolve(message.result);
    };
    socket.addEventListener("message", answer);
    socket.send(JSON.stringify({ id, method, params }));
  });
}

/** A PNG of `source`, once its fonts and styles are in. */
async function draw(source, width, height) {
  await call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  await call("Page.navigate", { url: source });
  const ready = "new Promise((done) => (document.readyState === 'complete' ? done() : addEventListener('load', done))).then(() => document.fonts?.ready).then(() => location.href)";
  for (;;) {
    const { result } = await call("Runtime.evaluate", { expression: ready, awaitPromise: true, returnByValue: true });
    if (result.value === source) break;
  }
  const { data } = await call("Page.captureScreenshot", { format: "png" });
  return Buffer.from(data, "base64");
}

/** The icon on a black page, so that a rounded corner never shows white. */
const icon = (size) => {
  const svg = readFileSync(new URL("icon.svg", PUBLIC)).toString("base64");
  const html = `<body style="margin:0;background:#000"><img width="${size}" height="${size}" style="display:block" src="data:image/svg+xml;base64,${svg}">`;
  return draw(`data:text/html;base64,${Buffer.from(html).toString("base64")}`, size, size);
};

/** One PNG in an .ico: a six-byte header, one directory entry, the picture. */
function icoOf(png, size) {
  const head = Buffer.alloc(22);
  head.writeUInt16LE(1, 2); // an icon
  head.writeUInt16LE(1, 4); // holding one picture
  head.writeUInt8(size, 6);
  head.writeUInt8(size, 7);
  head.writeUInt16LE(1, 10);
  head.writeUInt16LE(32, 12);
  head.writeUInt32LE(png.length, 14);
  head.writeUInt32LE(head.length, 18);
  return Buffer.concat([head, png]);
}

function save(name, bytes) {
  writeFileSync(new URL(name, PUBLIC), bytes);
  console.log(`${fileURLToPath(new URL(name, PUBLIC))}  ${bytes.length} bytes`);
}

try {
  save("og.png", await draw(new URL("og.html", import.meta.url).href, 1200, 630));
  save("apple-touch-icon.png", await icon(180));
  save("favicon.ico", icoOf(await icon(48), 48));
} finally {
  // Chrome can be gone before it answers, so its end is waited for and not its word.
  const ended = chrome.exitCode === null ? new Promise((resolve) => chrome.once("exit", resolve)) : null;
  socket.send(JSON.stringify({ id: ++calls, method: "Browser.close" }));
  await ended;
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
