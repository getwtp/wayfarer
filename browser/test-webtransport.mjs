// A2's gate, in a browser: the WebTransport carrier carrying a page's traffic,
// beside the WebSocket gate in `test.mjs`.
//
//   cargo build --release --manifest-path ../posthouse/Cargo.toml
//   node browser/test-webtransport.mjs
//
// What it proves, in the order the plan asks for it:
//
//   1. a headless page loads a page's HTML, CSS, image, script and `fetch()`
//      through the service worker while the relay's WebSocket address is dead —
//      so QUIC is the only path that could have carried it;
//   2. eight WTP streams move their bytes byte-identically over one carrier, on
//      one QUIC stream per stream plus the control stream;
//   3. one stalled WTP stream leaves its neighbours unaffected under emulated
//      loss, the same shape `posthouse`'s own check uses;
//   4. the v1 rejection path still holds: a v1 peer sees no WebTransport, and an
//      attach the relay did not negotiate is refused on that carrier (§3.5.2,
//      §8.2) without taking the session with it.
//
// The relay is the real one, from getwtp/posthouse at the pinned tag CI checks
// out (or a sibling checkout, through POSTHOUSE_BIN/POSTHOUSE_DIR), started the
// way that repository's own `test/webtransport.mjs` starts it; the client is the
// browser's own carrier in `wt.js`.

import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { posthouseBinary, posthouseRoot } from "../bench/posthouse.mjs";
import { launchBrowser, openPage, poll, sleep } from "./cdp.mjs";
import { startServer } from "./serve.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
for (const name of ["wtp.wasm"]) {
  if (!fs.existsSync(path.join(HERE, name))) {
    console.error("build the translator first: (cd relay && npm run build:wasm)");
    process.exit(2);
  }
}
let POSTHOUSE;
let lossyLink;
try {
  POSTHOUSE = posthouseBinary("posthouse");
  // The UDP loss proxy is posthouse's own test harness; it travels with it.
  ({ lossyLink } = await import(
    pathToFileURL(path.join(posthouseRoot(), "test", "loss.mjs")).href
  ));
} catch (error) {
  console.error(`${error.message}
build the relay first: cargo build --release --manifest-path ../posthouse/Cargo.toml`);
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

const mib = (bytes) => (bytes / 1048576).toFixed(2);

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

/** A TCP echo server, the same origin shape `posthouse`'s own check uses. */
const echo = net.createServer((socket) => {
  socket.on("error", () => {});
  socket.on("data", (chunk) => {
    if (!socket.destroyed) socket.write(chunk);
  });
  socket.on("end", () => socket.end());
});
await new Promise((r) => echo.listen(0, "127.0.0.1", r));
const echoPort = echo.address().port;

// --- the relay: both carriers, one process --------------------------------

function rustRelay(args = []) {
  const child = spawn(POSTHOUSE, ["--port=0", "--wt-port=0", ...args], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  return new Promise((resolve, reject) => {
    let buffered = "";
    const timer = setTimeout(() => reject(new Error("posthouse did not start")), 20_000);
    const done = () => {
      const ws = buffered.match(/listening on 127\.0\.0\.1:(\d+)/);
      const wt = buffered.match(/webtransport on 127\.0\.0\.1:(\d+) cert-sha256=([0-9a-f:]+)/);
      if (!ws || !wt) return false;
      clearTimeout(timer);
      resolve({ child, port: Number(ws[1]), wtPort: Number(wt[1]), digest: wt[2] });
      return true;
    };
    child.stdout.on("data", (chunk) => {
      buffered += chunk.toString();
      done();
    });
    child.on("exit", (code) => reject(new Error(`posthouse exited ${code}`)));
  });
}

const relay = await rustRelay(["--allow-private", "--ports=any"]);
const wtUrl = `https://127.0.0.1:${relay.wtPort}`;
const harness = await startServer(0);
const harnessBase = `http://127.0.0.1:${harness.port}`;

/** A probe page on a chosen carrier, with a script API in it. */
async function probePage(browser, { relayUrl, wt = wtUrl, carrier = "webtransport" }) {
  const query = new URLSearchParams({ relay: relayUrl, carrier, wt, "wt-hash": relay.digest });
  const page = await openPage(browser, `${harnessBase}/probe.html?${query}`);
  await poll(page, "typeof window.probe === 'object'", (ready) => ready === true);
  return page;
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
    title: doc.title || null,
    style: win ? win.getComputedStyle(doc.body).backgroundColor : null,
    imgLoaded: !!(img && img.complete && img.naturalWidth > 0),
    api: (doc.getElementById("api") || {}).textContent || null,
  };
  } catch (e) { return { error: String(e) }; }
})()`;

const browser = await launchBrowser();
console.log(`browser: ${browser.exe}`);
console.log(`posthouse:  ws :${relay.port}, webtransport :${relay.wtPort}`);

try {
  // ---- 1. the page's own traffic, carried over QUIC -----------------------
  await test("the service worker loads a page's HTML, CSS, image and script over WebTransport", async () => {
    const query = new URLSearchParams({
      // A dead WebSocket address on purpose: if the page arrives, QUIC carried it.
      relay: "ws://127.0.0.1:1",
      carrier: "webtransport",
      wt: wtUrl,
      "wt-hash": relay.digest,
      target: `http://127.0.0.1:${originPort}/`,
    });
    const started = Date.now();
    const page = await openPage(browser, `${harnessBase}/?${query}`);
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
      return `title "${snap.title}", 5 requests over QUIC, ${Date.now() - started} ms`;
    } finally {
      page.close();
    }
  });

  // ---- 1b. what the client itself advertised ----------------------------
  await test("the host offers carrier 3 and has withdrawn carrier 4", async () => {
    const page = await probePage(browser, { relayUrl: `ws://127.0.0.1:${relay.port}` });
    try {
      const wt = await page.evaluate(`window.probe.advertised({ carrier: "webtransport" })`);
      // §3.5.1: 3 is the WebTransport carrier and 4 the datagram channel of that
      // same connection. This host implements the carrier and no datagram send
      // or receive, so the claim it is allowed to make is the pair — 3 offered,
      // 4 withdrawn. The assertion is the pair and not the list, because the
      // failure that matters is a host that starts offering 3 and keeps 4: it
      // has then promised a channel it has no code for, which is exactly what
      // translator#40's second flag bit exists to stop. A host that drops 3
      // loses the carrier and Posthouse refuses every WebTransport attach
      // (§3.5.2), so both halves are checked.
      const carriers = new Set(wt.carriers);
      if (!carriers.has(3)) {
        throw new Error(`the WebTransport host offers no carrier 3 (advertises ${wt.carriers})`);
      }
      if (carriers.has(4)) {
        throw new Error(
          `the WebTransport host offers carrier 4 and carries no datagram (advertises ${wt.carriers})`,
        );
      }
      // The bits, so the pair is the ABI word's doing and not a test's.
      if ((wt.flags & 0x2) === 0) throw new Error(`flags ${wt.flags} do not ask for FLAG_WEBTRANSPORT`);
      if ((wt.flags & 0x1) !== 0) throw new Error(`flags ${wt.flags} still claim FLAG_DATAGRAMS`);
      // §3.5: repeat the entry once per value. A packed entry has value length
      // above one and posthouse reads it as no carrier at all.
      if (wt.packed !== 0) throw new Error(`${wt.packed} carrier entries carry more than one value`);
      const ws = await page.evaluate(`window.probe.advertised({ carrier: "websocket" })`);
      if (ws.carriers.join(",") !== "1") {
        throw new Error(`the WebSocket client advertises carriers ${ws.carriers}`);
      }
      return `webtransport flags 0x${wt.flags.toString(16)} → carriers ${wt.carriers.join(",")}, no 4; websocket flags ${ws.flags} → ${ws.carriers.join(",")}`;
    } finally {
      page.close();
    }
  });

  // ---- 2. one carrier, many streams, byte-identical ----------------------
  //
  // 64 × 256 KiB is 16 MiB through an 8 MiB session window, so the session ledger
  // has to be replenished twice over for the run to finish. The shape this
  // replaced was 8 × 256 KiB, which never leaves the window and so cannot tell a
  // carrier that returns session credit from one that does not.
  await test("64 streams × 256 KiB byte-identical over one carrier, one QUIC stream each", async () => {
    const page = await probePage(browser, { relayUrl: `ws://127.0.0.1:${relay.port}` });
    try {
      const streams = 64;
      const result = await page.evaluate(
        `window.probe.transfer({ host: "127.0.0.1", port: ${echoPort}, streams: ${streams}, bytes: 262144 })`,
      );
      const wrong = result.streams.filter((s) => !s.identical || s.received !== 262144);
      if (wrong.length > 0) throw new Error(`streams not byte-identical: ${JSON.stringify(wrong)}`);
      if (result.quicStreams !== streams + 1) {
        throw new Error(`expected ${streams + 1} QUIC streams, got ${result.quicStreams}`);
      }
      return `${result.carrier} carrier, ${mib(result.moved)} MiB in ${result.ms} ms ` +
        `(${mib(result.moved / (result.ms / 1000))} MiB/s), ${result.quicStreams} QUIC streams`;
    } finally {
      page.close();
    }
  });

  // ---- 2b. the negative control: the same page on the WebSocket carrier --
  //
  // A gate that cannot tell the two carriers apart is testing the page, not
  // the transport, so the same probe page and transfer run over `/wt` and must
  // report the WebSocket carrier and no QUIC streams.
  await test("the same page on /wt reports the WebSocket carrier, no QUIC streams", async () => {
    const page = await probePage(browser, { relayUrl: `ws://127.0.0.1:${relay.port}`, carrier: "websocket" });
    try {
      const result = await page.evaluate(
        `window.probe.transfer({ host: "127.0.0.1", port: ${echoPort}, streams: 2, bytes: 65536 })`,
      );
      if (result.carrier !== "websocket") throw new Error(`the page reported carrier ${result.carrier}`);
      if (result.quicStreams !== 0) throw new Error(`${result.quicStreams} QUIC streams on the WebSocket carrier`);
      if (result.streams.some((s) => !s.identical)) throw new Error("the WebSocket carrier did not echo the bytes");
      return `${result.carrier} carrier, ${result.quicStreams} QUIC streams, ${mib(result.moved)} MiB byte-identical`;
    } finally {
      page.close();
    }
  });

  // ---- 3. one stalled stream, its neighbours unaffected under loss -------
  //
  // 1 MiB per stream, the size that used to wedge: it is four WTP windows, so the
  // stalled stream fills its window and the relay's own per-stream buffers, and
  // nothing else may wait on that. `docs/design/005-webtransport-carrier.md`
  // records what used to happen here and why it cannot now.
  //
  // Sixteen of them is 16 MiB through an 8 MiB session window: the neighbours
  // finish only if the relay returns session credit, which the 8 × 1 MiB shape
  // this replaced — exactly one window — could not ask for.
  await test("15 streams finish beside a stalled one under 5% loss", async () => {
    const link = await lossyLink({ target: { host: "127.0.0.1", port: relay.wtPort }, drop: 0.05 });
    const page = await probePage(browser, { relayUrl: `ws://127.0.0.1:${relay.port}`, wt: `https://127.0.0.1:${link.port}` });
    try {
      const streams = 16;
      const result = await page.evaluate(
        `window.probe.stall({ host: "127.0.0.1", port: ${echoPort}, streams: ${streams}, bytes: 1048576, stall: ${streams} })`,
      );
      const bytes = 1048576;
      for (const stream of result.streams) {
        if (stream.id === result.streams[result.streams.length - 1].id) {
          if (stream.sent === 0) throw new Error("the stalled stream never got a byte out");
          if (stream.received >= bytes) throw new Error("the stalled stream was read after all");
          continue;
        }
        if (!stream.identical || stream.received !== bytes) {
          throw new Error(`stream ${stream.id} did not finish beside the stalled one: ${JSON.stringify(stream)}`);
        }
      }
      // §3.5.1 is the point: loss on one stream's path no longer stalls the rest.
      return `${streams - 1} × ${mib(bytes)} MiB byte-identical in ${result.ms} ms beside a stalled stream that moved ` +
        `${result.stalledRead}/${result.streams[streams - 1].sent} bytes, ${link.stats.dropped} datagrams dropped`;
    } finally {
      page.close();
      link.close();
    }
  });

  // ---- 4. the v1 rejection path ------------------------------------------
  await test("a v1 peer sees no WebTransport, a v2 peer sees every carrier", async () => {
    const page = await probePage(browser, { relayUrl: `ws://127.0.0.1:${relay.port}` });
    try {
      const v1 = await page.evaluate("window.probe.negotiate({ version: 1 })");
      const v2 = await page.evaluate("window.probe.negotiate({ version: 2 })");
      if (v1.version !== 1) throw new Error(`a v1 offer settled on version ${v1.version}`);
      if (JSON.stringify(v1.carriers) !== "[1]") throw new Error(`a v1 peer was offered carriers ${v1.carriers}`);
      if (v2.version !== 2) throw new Error(`a v2 offer settled on version ${v2.version}`);
      // [1, 3, 4]: A3 adds the datagram channel of that same WebTransport
      // connection (draft 02 §3.5.1 value 4).
      if (JSON.stringify(v2.carriers) !== "[1,3,4]") throw new Error(`a v2 peer was offered carriers ${v2.carriers}`);
      return `v1 → version ${v1.version} carriers ${v1.carriers}; v2 → version ${v2.version} carriers ${v2.carriers}`;
    } finally {
      page.close();
    }
  });

  await test("an attach the relay did not negotiate is refused on that carrier", async () => {
    const page = await probePage(browser, { relayUrl: `ws://127.0.0.1:${relay.port}` });
    try {
      // The core's own offer names the WebSocket carrier alone (§3.5.1).
      const omitted = await page.evaluate("window.probe.refuse({ version: 2, carrier: false })");
      if (omitted.code !== 0x0001) {
        throw new Error(`omitting carrier = 3 must be 0x0001, got ${JSON.stringify(omitted)}`);
      }
      const v1 = await page.evaluate("window.probe.refuse({ version: 1, carrier: true })");
      if (v1.code !== 0x0104) {
        throw new Error(`version 1 on WebTransport must be 0x0104, got ${JSON.stringify(v1)}`);
      }
      // §3.5.2: the refusal is that carrier's alone, so the relay still serves.
      const after = await page.evaluate(
        `window.probe.transfer({ host: "127.0.0.1", port: ${echoPort}, streams: 2, bytes: 65536 })`,
      );
      if (after.streams.some((s) => !s.identical)) throw new Error("the relay stopped serving after refusing");
      return `omitted → 0x0001 "${omitted.reason}", v1 → 0x0104 "${v1.reason}", relay still serving`;
    } finally {
      page.close();
    }
  });
} finally {
  await browser.close();
  harness.server.close();
  relay.child.kill();
  origin.close();
  echo.close();
}

console.log(`\n${passed}/${passed + failed} WebTransport checks passed`);
process.exit(failed === 0 ? 0 : 1);
