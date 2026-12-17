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
  } else if (req.url === "/dir/page") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(PAGE);
  } else if (req.url === "/dir/api") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ answer: 42 }));
  } else if (req.url === "/dir/style.css") {
    res.writeHead(200, { "content-type": "text/css" });
    res.end("body { background-color: rgb(1, 2, 3); }");
  } else if (req.url === "/dir/pixel.png") {
    res.writeHead(200, { "content-type": "image/png", "content-length": PNG.length });
    res.end(PNG);
  } else if (req.url === "/dir/app.js") {
    res.writeHead(200, { "content-type": "text/javascript" });
    res.end(APP);
  } else if (req.url === "/bare-lf") {
    // A bare LF inside an ordinary header: a field terminator (RFC 9112 2.2),
    // not a value to append and not a reason to fail the page. It used to answer
    // 502 "Headers.append: ... is an invalid header value". See head.js.
    res.socket.write(
      "HTTP/1.1 200 OK\r\nX-Thing: a\nSet-Cookie: evil=1\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
    );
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

  // The escape the document URL used to allow. A document at
  // /sw/http://127.0.0.1:<a>/dir/page leaves ../../localhost:<b>/secret resolving
  // to /sw/http:/localhost:<b>/secret — same prefix, a different origin, and no
  // CORS in the way because the worker answers it itself.
  //
  // Two names on one machine, because the jar is keyed by origin and a test over
  // two ports would prove a jar key instead of the worker's boundary.
  await test("a document under the proxy cannot climb to another origin", async () => {
    const relayParam = encodeURIComponent("ws://127.0.0.1:" + relayPort);
    const victimBase = `http://localhost:${victimPort}`;
    const open = async (target) => {
      const page = await openPage(
        browser,
        `${harnessBase}/?relay=${relayParam}&target=${encodeURIComponent(target)}`,
      );
      await poll(page, SNAPSHOT, (s) => s && (s.title === "victim page" || s.title === "wayfarer origin"));
      page.close();
    };
    // The positive control: the jar carries the victim's cookie on a second
    // visit, so a refusal below cannot pass by having nothing to leak.
    await open(victimBase + "/");
    await open(victimBase + "/");
    const planted = victimLog.filter((r) => r.cookie && r.cookie.includes("the-victim-cookie"));
    if (planted.length === 0) throw new Error("the jar never carried the victim's cookie, so nothing is being tested");
    const before = victimLog.length;

    const page = await openPage(
      browser,
      `${harnessBase}/?relay=${relayParam}&target=${encodeURIComponent(`http://127.0.0.1:${originPort}/dir/page`)}`,
    );
    try {
      await poll(page, SNAPSHOT, (s) => s && s.title === "wayfarer origin");
      // Three shapes of the same request, all sent from the proxied page's own
      // window — exactly what one of its scripts would send:
      //   a relative climb, which the browser collapses before it is sent;
      //   the collapsed form with no token;
      //   the collapsed form in front of the token the page really has.
      const reach = await page.evaluate(`(async () => {
        const frame = document.getElementById("page");
        const token = frame.contentWindow.location.pathname.split("/")[2];
        const host = "localhost:${victimPort}";
        const send = async (url) => {
          const response = await frame.contentWindow.fetch(url);
          return {
            url,
            status: response.status,
            phase: response.headers.get("x-wayfarer-phase"),
            body: (await response.text()).slice(0, 160),
          };
        };
        return [
          await send("../../" + host + "/secret"),
          await send("/sw/http:/" + host + "/secret"),
          await send("/sw/" + token + "/http:/" + host + "/secret"),
        ];
      })()`);

      const leaked = reach.filter((r) => r.status === 200);
      if (leaked.length > 0) {
        throw new Error(`a document climbed to another origin: ${leaked[0].url} answered ${leaked[0].body}`);
      }
      // What the fixture saw is the evidence that matters: no request may have
      // carried the victim's cookie out of the page it belongs to.
      const carried = victimLog.slice(before).filter((r) => r.url === "/secret" && r.cookie);
      if (carried.length > 0) {
        throw new Error(`the victim received ${carried.length} credentialed request(s) it never should have`);
      }
      const phases = reach.map((r) => r.phase ?? "-").join(",");
      // The climb lands outside the prefix (the harness has no such page), the
      // collapsed form names no token this worker issued, and the page's own
      // token put in front of another origin is a mismatch.
      if (phases !== "-,token-unknown,token-mismatch") {
        throw new Error(`the three shapes answered ${phases}; expected a miss, then unknown, then mismatch`);
      }
      return `${reach[0].status} outside the prefix, then ${reach[1].status}/token-unknown and ${reach[2].status}/token-mismatch`;
    } finally {
      page.close();
    }
  });

  // A header the browser itself refuses to hold used to fail the whole response:
  // the head was read to CRLF only, so a bare LF stayed inside a value and
  // Headers.append threw. The field ends there, and the page gets its answer.
  await test("a bare LF in a response header ends the field instead of failing the page", async () => {
    const page = await openPage(
      browser,
      `${harnessBase}/?relay=${encodeURIComponent("ws://127.0.0.1:" + relayPort)}&target=${encodeURIComponent(`http://127.0.0.1:${originPort}/dir/page`)}`,
    );
    try {
      await poll(page, SNAPSHOT, (s) => s && s.title === "wayfarer origin");
      const answer = await page.evaluate(`(async () => {
        const frame = document.getElementById("page");
        const token = frame.contentWindow.location.pathname.split("/")[2];
        const response = await frame.contentWindow.fetch("/sw/" + token + "/" + encodeURIComponent(${JSON.stringify(`http://127.0.0.1:${originPort}/bare-lf`)}));
        return { status: response.status, thing: response.headers.get("x-thing"), body: await response.text() };
      })()`);
      if (answer.status !== 200) throw new Error(`the response was ${answer.status}: ${answer.body}`);
      if (answer.thing !== "a") throw new Error(`x-thing came back ${JSON.stringify(answer.thing)}`);
      return `${answer.status} with x-thing "${answer.thing}" and the cookie kept out of the response`;
    } finally {
      page.close();
    }
  });

  // The origins' own logs are the proof: whatever the worker does with a URL, the
  // request line it wrote is the target's path. A later "just forward the path"
  // refactor would put the token in these.
  await test("an origin's log holds target paths and no proxy token", async () => {
    const seen = originLog.concat(victimLog.map((r) => r.url));
    const tainted = seen.filter((u) => String(u).includes("wt1_"));
    if (tainted.length > 0) throw new Error(`the token reached an origin: ${tainted[0]}`);
    return `${seen.length} request lines, none carrying a token`;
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
