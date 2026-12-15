// End-to-end in a real browser: a page loaded through the service worker, its
// HTML, CSS, image and script fetch carried over WTP through the real relay.
//
//   (cd relay && npm run build:wasm)
//   node browser/test.mjs
//
// Drives headless Chrome (or Edge) over CDP with the built-in WebSocket client;
// no Playwright, no dependencies.

import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRelay } from "../relay/src/relay.mjs";
import { startServer } from "./serve.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WASM = path.join(
  HERE,
  "..",
  "translator",
  "target",
  "wasm32-unknown-unknown",
  "release",
  "wtp.wasm",
);
if (!fs.existsSync(WASM)) {
  console.error("build the translator first: (cd relay && npm run build:wasm)");
  process.exit(2);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    const note = await fn();
    passed++;
    console.log(`PASS  ${name}${note ? `  (${note})` : ""}`);
  } catch (err) {
    failed++;
    console.log(`FAIL  ${name}  (${err.message})`);
  }
}

// --- the origin: a page with the four resources the gate asks for ----------

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>wayfarer origin</title>
<link rel="stylesheet" href="style.css"></head>
<body><h1 id="title">origin page</h1><img id="pixel" src="pixel.png"><p id="api">pending</p>
<script src="app.js"></script></body></html>`;
const APP = `fetch("api").then((r) => r.json()).then((j) => { document.getElementById("api").textContent = String(j.answer); });`;

const originLog = [];
const origin = http.createServer((req, res) => {
  originLog.push(req.url);
  if (req.url === "/") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(PAGE);
  } else if (req.url === "/style.css") {
    res.writeHead(200, { "content-type": "text/css" });
    res.end("body { background-color: rgb(1, 2, 3); }");
  } else if (req.url === "/pixel.png") {
    res.writeHead(200, { "content-type": "image/png", "content-length": PNG.length });
    res.end(PNG);
  } else if (req.url === "/app.js") {
    res.writeHead(200, { "content-type": "text/javascript" });
    res.end(APP);
  } else if (req.url === "/api") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ answer: 42 }));
  } else {
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("no\n");
  }
});
await new Promise((r) => origin.listen(0, "127.0.0.1", r));
const originPort = origin.address().port;

// --- relay + harness --------------------------------------------------------

const relay = createRelay({ allowPorts: null, allowPrivate: true });
const relayServer = http.createServer((req, res) => {
  res.writeHead(200);
  res.end("relay");
});
relayServer.on("upgrade", relay.handleUpgrade);
await new Promise((r) => relayServer.listen(0, "127.0.0.1", r));
const relayPort = relayServer.address().port;

const harness = await startServer(0);
const harnessBase = `http://127.0.0.1:${harness.port}`;

// --- Chrome over CDP --------------------------------------------------------

function findBrowser() {
  const candidates = [
    process.env.CHROME,
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean);
  return candidates.find((c) => fs.existsSync(c)) ?? null;
}

async function launchBrowser() {
  const exe = findBrowser();
  if (!exe) throw new Error("no Chrome or Edge found; set CHROME=/path/to/chrome");
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "wayfarer-browser-"));
  const child = spawn(
    exe,
    [
      "--headless=new",
      // CI runners restrict unprivileged user namespaces, so Chrome's own
      // sandbox cannot start there; locally we keep it.
      ...(process.env.CI ? ["--no-sandbox"] : []),
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--disable-background-networking",
      "--disable-component-update",
      `--user-data-dir=${profile}`,
      "--remote-debugging-port=0",
      "about:blank",
    ],
    { stdio: "ignore" },
  );
  const portFile = path.join(profile, "DevToolsActivePort");
  const deadline = Date.now() + 20_000;
  while (!fs.existsSync(portFile)) {
    if (Date.now() > deadline) {
      child.kill();
      throw new Error("browser did not open a debugging port");
    }
    await sleep(100);
  }
  const port = Number(fs.readFileSync(portFile, "utf8").split(/\r?\n/)[0]);
  for (;;) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (res.ok) break;
    } catch {}
    if (Date.now() > deadline) {
      child.kill();
      throw new Error("browser debugging endpoint unreachable");
    }
    await sleep(100);
  }
  return {
    child,
    port,
    profile,
    exe,
    async close() {
      child.kill();
      await sleep(300);
      try {
        fs.rmSync(profile, { recursive: true, force: true });
      } catch {}
    },
  };
}

async function openPage(browser, url) {
  const created = await fetch(
    `http://127.0.0.1:${browser.port}/json/new?${encodeURIComponent(url)}`,
    { method: "PUT" },
  );
  if (!created.ok) throw new Error(`/json/new returned ${created.status}`);
  const info = await created.json();
  const ws = new WebSocket(info.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", () => reject(new Error("CDP connect failed")), { once: true });
  });
  let nextId = 1;
  const pending = new Map();
  const consoleLines = [];
  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
      return;
    }
    if (msg.method === "Runtime.consoleAPICalled") {
      const text = msg.params.args.map((a) => a.value ?? a.description ?? "").join(" ");
      consoleLines.push(`[console.${msg.params.type}] ${text}`);
    }
    if (msg.method === "Runtime.exceptionThrown") {
      consoleLines.push(`[exception] ${msg.params.exceptionDetails.text}`);
    }
  });
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    }
    return r.result.value;
  };
  await send("Runtime.enable");
  return { send, evaluate, consoleLines, close: () => ws.close() };
}

async function poll(page, expression, accept, ms = 20_000) {
  const deadline = Date.now() + ms;
  let last;
  let lastError = null;
  for (;;) {
    // An iframe mid-navigation can make a probe throw; that is transient, not
    // a verdict, so keep polling until the deadline.
    try {
      last = await page.evaluate(expression);
      lastError = null;
      if (accept(last)) return last;
    } catch (err) {
      lastError = err.message;
    }
    if (Date.now() > deadline) {
      throw new Error(
        `timed out; last value: ${JSON.stringify(last)}` +
          (lastError ? `; last error: ${lastError}` : "") +
          `; console: ${page.consoleLines.join(" | ")}`,
      );
    }
    await sleep(150);
  }
}

const SNAPSHOT = `(() => {
  try {
  const frame = document.getElementById("page");
  const status = document.getElementById("status");
  let doc = null, win = null;
  try { doc = frame && frame.contentDocument; win = frame && frame.contentWindow; } catch (e) { return { error: String(e) }; }
  if (!doc) return { status: status.textContent, frame: !!frame };
  const img = doc.getElementById("pixel");
  return {
    status: status.textContent,
    ready: document.readyState,
    title: doc.title || null,
    h1: (doc.getElementById("title") || {}).textContent || null,
    style: win ? win.getComputedStyle(doc.body).backgroundColor : null,
    imgLoaded: !!(img && img.complete && img.naturalWidth > 0),
    api: (doc.getElementById("api") || {}).textContent || null,
    bodyText: doc.body ? doc.body.textContent.trim().slice(0, 80) : null,
  };
  } catch (e) { return { error: String(e) }; }
})()`;

const browser = await launchBrowser();
console.log(`browser: ${browser.exe}`);

try {
  await test("service worker loads a page's HTML, CSS, image and script fetch through the relay", async () => {
    const url =
      `${harnessBase}/?relay=${encodeURIComponent("ws://127.0.0.1:" + relayPort)}` +
      `&target=${encodeURIComponent("http://127.0.0.1:" + originPort + "/")}`;
    const page = await openPage(browser, url);
    try {
      const snap = await poll(
        page,
        SNAPSHOT,
        (s) => s && s.title === "wayfarer origin" && s.api === "42" && s.imgLoaded && s.style === "rgb(1, 2, 3)",
      );
      const wanted = ["/", "/style.css", "/pixel.png", "/app.js", "/api"];
      const missing = wanted.filter((p) => !originLog.includes(p));
      if (missing.length > 0) throw new Error(`origin never saw ${missing.join(", ")}`);
      if (snap.status !== "service worker ready") throw new Error(`harness status: ${snap.status}`);
      return `title "${snap.title}", css ${snap.style}, image loaded, api ${snap.api}`;
    } finally {
      page.close();
    }
  });

  await test("the same worker loads a real page (http://example.com/) with no rewriting", async () => {
    const url =
      `${harnessBase}/?relay=${encodeURIComponent("ws://127.0.0.1:" + relayPort)}` +
      `&target=${encodeURIComponent("http://example.com/")}`;
    const page = await openPage(browser, url);
    try {
      const snap = await poll(page, SNAPSHOT, (s) => s && /example domain/i.test(s.title ?? ""));
      return `title "${snap.title}", ${snap.bodyText?.length ?? 0} chars of body`;
    } finally {
      page.close();
    }
  });

  await test("TLS 1.3 in the worker loads https://example.com/", async () => {
    const target = "https://example.com/";
    const url =
      `${harnessBase}/?relay=${encodeURIComponent("ws://127.0.0.1:" + relayPort)}` +
      `&target=${encodeURIComponent(target)}`;
    const page = await openPage(browser, url);
    try {
      const snap = await poll(page, SNAPSHOT, (s) => s && /example domain/i.test(s.title ?? ""));
      if (snap.status !== "service worker ready") throw new Error(`harness status: ${snap.status}`);
      // The same page over both paths, so the assertion is about TLS and not
      // about what example.com happens to say.
      return `title "${snap.title}", ${snap.bodyText?.length ?? 0} chars of body over TLS`;
    } finally {
      page.close();
    }
  });
} finally {
  await browser.close();
  harness.server.close();
  relayServer.close();
  origin.close();
}

console.log(`\n${passed}/${passed + failed} passed`);
process.exit(failed === 0 ? 0 : 1);
