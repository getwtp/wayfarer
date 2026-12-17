// The streaming body's memory, measured where it lives: the service worker.
//
// The corpus case `body-over-cap` proves the >2 MiB body is mapped and prints
// the browser tree's resident size, which answers "what the tab cost". This
// answers the other question — "what did the worker hold" — because a pass that
// buffered the body would show it here and nowhere else: a 16 MiB body held
// once is 16 MiB of worker heap, and twice (the buffer and the mapped copy) is
// 32. The figure is the peak over the worker's own resting heap, measured on the
// same worker after a small document first, so the bound is about the body and
// not about the module's base. The bound is 8 MiB against a 16 MiB body, so a
// buffered path cannot pass it.
//
//   node corpus/stream-heap.mjs                       # 16 MiB, bound 8 MiB, chromium
//   node corpus/stream-heap.mjs --bytes=33554432 --bound=8
//
// Chromium only: the other engines expose no worker heap over a protocol this
// driver can speak, and a figure from a different measurement is not the figure.

import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createRelay } from "../relay/src/relay.mjs";
import { startServer } from "../browser/serve.mjs";
import { startOrigin } from "./fixtures.mjs";
import { harnessUrl, waitForFrame } from "./harness.mjs";
import { freeSafePort } from "./ports.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

const arg = (name, fallback) => {
  const hit = process.argv.slice(2).find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};

const mib = (bytes) => Math.round((bytes / (1024 * 1024)) * 10) / 10;

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

/** The service worker's JS heap, over CDP: attach to the worker target and ask. */
async function workerHeap(browserCdp, { collect = false } = {}) {
  const { targetInfos } = await browserCdp.send("Target.getTargets");
  const worker = targetInfos.find((t) => t.type === "service_worker");
  if (!worker) return null;
  const { sessionId } = await browserCdp.send("Target.attachToTarget", {
    targetId: worker.targetId,
    flatten: false,
  });
  const replies = new Map();
  const onMessage = (event) => {
    if (event.sessionId !== sessionId) return;
    const message = JSON.parse(event.message);
    if (message.id !== undefined) replies.set(message.id, message.result ?? {});
  };
  browserCdp.on("Target.receivedMessageFromTarget", onMessage);
  let nextId = 1;
  const ask = async (method) => {
    const id = nextId++;
    const reply = new Promise((resolve) => {
      const deadline = Date.now() + 2000;
      const poll = () => {
        if (replies.has(id)) return resolve(replies.get(id));
        if (Date.now() > deadline) return resolve(null);
        setTimeout(poll, 25);
      };
      poll();
    });
    await browserCdp.send("Target.sendMessageToTarget", {
      sessionId,
      message: JSON.stringify({ id, method }),
    });
    return reply;
  };
  try {
    if (collect) {
      await ask("HeapProfiler.enable");
      await ask("HeapProfiler.collectGarbage");
    }
    const usage = await ask("Runtime.getHeapUsage");
    if (!usage) return null;
    return usage.usedSize + (usage.backingStorageSize ?? 0);
  } finally {
    browserCdp.off("Target.receivedMessageFromTarget", onMessage);
    await browserCdp.send("Target.detachFromTarget", { sessionId }).catch(() => {});
  }
}

async function main() {
  const bytes = Number(arg("bytes", String(16 * 1024 * 1024)));
  const bound = Number(arg("bound", "8")) * 1024 * 1024;

  const origin = await startOrigin();
  const big = Buffer.concat([
    Buffer.from('<!doctype html><meta charset="utf-8"><title>corpus streaming heap</title>'),
    Buffer.from("<!--"),
    Buffer.alloc(bytes, 0x78),
    Buffer.from("-->"),
    Buffer.from(
      '<body><img id="px" src="/pixel.png" alt=""><p data-wf="src">pending</p>' +
        '<script>const img = document.getElementById("px");' +
        'const src = img.getAttribute("src");' +
        'document.querySelector(\'[data-wf="src"]\').textContent = src;' +
        "window.__wf = { src };</script></body>",
    ),
  ]);
  // The same document twice: a small one first, so the worker's resting heap is
  // measured on the same worker before the body arrives.
  const small = Buffer.from(
    '<!doctype html><meta charset="utf-8"><title>small</title><body><p data-wf="warm">warm</p>' +
      '<script>window.__x = { async read() { const r = await fetch("big.html");' +
      'const text = await r.text();' +
      'const m = /<img[^>]+src="([^"]*)"/.exec(text);' +
      'window.__x.result = { bytes: text.length, src: m ? m[1] : null };' +
      'return window.__x.result; } };</script></body>',
  );
  origin.setRoutes({
    "/": (req, res) => {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-length": small.length,
        "cache-control": "no-store",
      });
      res.end(small);
    },
    "/big.html": (req, res) => {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-length": big.length,
        "cache-control": "no-store",
      });
      res.end(big);
    },
    "/pixel.png": (req, res) => {
      res.writeHead(200, { "content-type": "image/png", "content-length": PNG.length });
      res.end(PNG);
    },
  });

  const relay = createRelay({ allowPorts: null, allowPrivate: true });
  const relayServer = http.createServer((_req, res) => res.end("relay"));
  relayServer.on("upgrade", relay.handleUpgrade);
  const relayPort = await freeSafePort();
  await new Promise((resolve) => relayServer.listen(relayPort, "127.0.0.1", resolve));
  const harness = await startServer(await freeSafePort());

  const browser = await chromium.launch();
  const context = await browser.newContext();
  const page = await context.newPage();
  const cdp = await browser.newBrowserCDPSession();

  let peakHeap = 0;
  let samples = 0;
  let queue = Promise.resolve();
  const sample = () => {
    queue = queue.then(async () => {
      const heap = await workerHeap(cdp);
      samples += 1;
      if (heap !== null && heap > peakHeap) peakHeap = heap;
    });
    return queue;
  };

  const url = harnessUrl(`http://127.0.0.1:${harness.port}`, {
    relay: `ws://127.0.0.1:${relayPort}`,
    target: `http://127.0.0.1:${origin.port}/`,
  });
  // The worker at rest: a small document through the same worker, sampled until
  // it stops moving. That is the base the body's cost is measured over.
  await page.goto(url, { waitUntil: "domcontentloaded" });
  const frame = await waitForFrame(page, Date.now() + 60_000);
  let baseline = 0;
  for (let i = 0; i < 6; i += 1) {
    await sample();
    baseline = Math.max(baseline, peakHeap);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  peakHeap = 0;

  const started = Date.now();
  const ticker = setInterval(() => sample().catch(() => {}), 120);
  let facts;
  let liveDuringBody = 0;
  try {
    const reading = frame.evaluate(() => window.__x.read());
    // Mid-body: collect the garbage the pass has finished with, then read what
    // the worker actually holds while the body is still arriving. A buffered
    // path would hold the body here; the streaming path holds its carry.
    await new Promise((resolve) => setTimeout(resolve, 150));
    liveDuringBody = (await workerHeap(cdp, { collect: true })) ?? 0;
    facts = await reading;
  } finally {
    clearInterval(ticker);
  }
  const retained = await workerHeap(cdp, { collect: true });
  const elapsedMs = Date.now() - started;
  const saw = origin.log.filter((r) => r.path === "/big.html" && r.via === "worker");
  await browser.close();
  harness.server.close();
  relayServer.close();
  await origin.close();

  const mapped = /^\/sw\/http:\/\/127[.]0[.]0[.]1:/.test(String(facts.src));
  const delta = Math.max(0, peakHeap - baseline);
  const live = Math.max(0, liveDuringBody - baseline);
  const pass = mapped && saw.length > 0 && liveDuringBody > 0 && live <= bound;
  const figures = {
    host: os.hostname(),
    date: new Date().toISOString().slice(0, 10),
    platform: `${os.platform()} ${os.arch()}`,
    node: process.version,
    engine: `chromium ${browser.version()}`,
    bodyBytes: big.length,
    baselineWorkerHeap: baseline,
    peakOverBaseline: Math.max(0, peakHeap - baseline),
    elapsedMs,
    samples,
    peakWorkerHeap: peakHeap,
    liveDuringBody,
    retainedWorkerHeap: retained,
    bound,
    delta,
    live,
    mapped,
    originSaw: saw.length,
    pass,
  };
  fs.mkdirSync(path.join(HERE, ".out"), { recursive: true });
  fs.writeFileSync(path.join(HERE, ".out", "stream-heap.json"), `${JSON.stringify(figures, null, 2)}\n`);
  console.log(
    `stream heap  ${figures.host}  ${figures.platform}  node ${figures.node}  ${figures.date}  ${figures.engine}`,
  );
  console.log(
    `  body ${(big.length / 1024 ** 2).toFixed(1)} MiB in ${(elapsedMs / 1000).toFixed(1)} s, ` +
      `${samples} samples; image ${mapped ? "mapped" : "UNMAPPED"}, origin saw ${saw.length} request(s)`,
  );
  console.log(
    `  worker heap ${mib(baseline)} MiB at rest; ${mib(liveDuringBody)} MiB live mid-body ` +
      `(${mib(live)} MiB over rest, bound ${mib(bound)} MiB); ${mib(peakHeap)} MiB sampled peak ` +
      `(${mib(delta)} MiB, garbage included); retained ${mib(retained ?? 0)} MiB after collection`,
  );
  console.log(`  ${pass ? "PASS" : "FAIL"}  corpus/.out/stream-heap.json`);
  return pass;
}

main().then(
  (pass) => process.exit(pass ? 0 : 1),
  (err) => {
    console.error(`stream heap: ${err.message}`);
    process.exit(2);
  },
);
