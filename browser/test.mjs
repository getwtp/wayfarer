// End-to-end in a real browser: a page loaded through the service worker, its
// HTML, CSS, image and script fetch carried over WTP through the real relay.
//
//   (cd relay && npm run build:wasm)
//   node browser/test.mjs
//
// Drives headless Chrome (or Edge) over CDP with the built-in WebSocket client;
// no Playwright, no dependencies.

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRelay } from "../relay/src/relay.mjs";
import { launchBrowser, openPage, poll } from "./cdp.mjs";
import { startServer } from "./serve.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WASM = path.join(HERE, "wtp.wasm");
if (!fs.existsSync(WASM)) {
  console.error("build the translator first: (cd relay && npm run build:wasm)");
  process.exit(2);
}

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

// --- the second origin: the one a proxied page must never reach -------------
//
// A different *name* on purpose. The jar is keyed by hostname, so 127.0.0.1 and
// localhost are two credentials' worth of separation even though one machine
// answers both; a test that used two ports would be testing the jar's key, not
// the worker's boundary.
const VICTIM_PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>victim page</title></head>
<body><h1 id="title">victim page</h1><p id="secret">nothing</p></body></html>`;

const victimLog = [];
const victim = http.createServer((req, res) => {
  victimLog.push({ url: req.url, cookie: req.headers.cookie ?? null });
  if (req.url === "/") {
    // The cookie is planted here, through the worker, so the jar holds it under
    // `localhost` before anything tries to reach it.
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "set-cookie": "session=the-victim-cookie; Path=/",
    });
    res.end(VICTIM_PAGE);
  } else if (req.url === "/secret") {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(`victim sees ${req.headers.cookie ?? "nothing"}`);
  } else {
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("no\n");
  }
});
await new Promise((r) => victim.listen(0, "127.0.0.1", r));
const victimPort = victim.address().port;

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

  // The worker's boundary, not the jar's key. A page it proxied from one origin
  // runs on the harness origin, so `/sw/<target>` is a request it is allowed to
  // write; today the worker maps it and attaches that target's stored cookie
  // without ever asking who is asking. Two names on one machine, because the
  // jar is keyed by hostname and a test over two ports would prove the wrong
  // thing.
  await test("a page proxied from one origin cannot reach another origin's cookie", async () => {
    const relayParam = encodeURIComponent("ws://127.0.0.1:" + relayPort);
    const victimBase = `http://localhost:${victimPort}`;
    const open = async (target) => {
      const page = await openPage(
        browser,
        `${harnessBase}/?relay=${relayParam}&target=${encodeURIComponent(target)}`,
      );
      await poll(page, SNAPSHOT, (s) => s && s.title === "victim page");
      page.close();
    };
    // The positive control: the jar carries the victim's cookie on a second
    // visit, so a refusal below is the worker's boundary and not an empty jar.
    await open(victimBase + "/");
    await open(victimBase + "/");
    const planted = victimLog.filter((r) => r.cookie && r.cookie.includes("the-victim-cookie"));
    if (planted.length === 0) throw new Error("the jar never carried the victim's cookie, so nothing is being tested");

    const page = await openPage(
      browser,
      `${harnessBase}/?relay=${relayParam}&target=${encodeURIComponent("http://127.0.0.1:" + originPort + "/")}`,
    );
    try {
      await poll(page, SNAPSHOT, (s) => s && s.title === "wayfarer origin");
      // Sent from the proxied page's own window: exactly what one of its scripts
      // would send, and the harness may evaluate it because the page is served
      // on the harness origin.
      const reach = await page.evaluate(`(async () => {
        const frame = document.getElementById("page");
        const url = ${JSON.stringify("/sw/" + encodeURIComponent(victimBase + "/secret"))};
        const response = await frame.contentWindow.fetch(url);
        return { status: response.status, body: (await response.text()).slice(0, 160) };
      })()`);
      if (reach.status === 200) {
        throw new Error(`a proxied page reached another origin through the worker: ${reach.body}`);
      }
      return `refused with ${reach.status}`;
    } finally {
      page.close();
    }
  });
} finally {
  await browser.close();
  harness.server.close();
  relayServer.close();
  origin.close();
  victim.close();
}

console.log(`\n${passed}/${passed + failed} passed`);
process.exit(failed === 0 ? 0 : 1);
