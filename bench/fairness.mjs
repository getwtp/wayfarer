// What a small stream costs when it is opened behind bulk traffic.
//
// This is the case `weight` exists for: a page asks for one 1 KiB resource while
// 64 bulk streams are in flight on the same carrier. The relay can either write
// every stream's bytes into the WebSocket in arrival order — in which case the
// small response queues behind megabytes of bulk — or schedule by weight over
// bounded queues, in which case it goes out in the next round.
//
//   (cd relay && npm run build:wasm)
//   (cd bench && npm install)
//   node bench/fairness.mjs
//   BULK=64 MICE=4 node bench/fairness.mjs
//
// Every response is checked byte for byte.

import http from "node:http";
import { createLossyLink } from "./emulator.mjs";
import { connect as connectWtp } from "./wtp-driver.mjs";
import { createRelay } from "../relay/src/relay.mjs";

const BULK = Number(process.env.BULK ?? 64);
const MICE = Number(process.env.MICE ?? 4);
const TRIALS = Number(process.env.TRIALS ?? 3);
const SIZE = Number(process.env.SIZE ?? 512 * 1024);
const DELAY = Number(process.env.DELAY ?? 5);
const LOSS = Number(process.env.LOSS ?? 0.01);
/// How long the bulk streams run before the first small request arrives.
const GAP = Number(process.env.GAP ?? 700);
const BURST = Number(process.env.BURST ?? 1 << 20);

const payload = Buffer.alloc(SIZE);
for (let i = 0; i < SIZE; i++) payload[i] = (i * 131 + 7) & 0xff;
const TINY = Buffer.from("a small response that should not wait behind bulk bytes");

const origin = http.createServer((req, res) => {
  const body = req.url === "/tiny" ? TINY : payload;
  res.writeHead(200, { "content-type": "application/octet-stream", "content-length": body.length });
  res.end(body);
});
await new Promise((r) => origin.listen(0, "127.0.0.1", r));
const originPort = origin.address().port;

const relay = createRelay({ allowPorts: null, allowPrivate: true, burstBytes: BURST, log: () => {} });
const relayServer = http.createServer((req, res) => res.end("relay"));
relayServer.on("upgrade", relay.handleUpgrade);
await new Promise((r) => relayServer.listen(0, "127.0.0.1", r));

const requestBytes = (path) =>
  Buffer.from(
    `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${originPort}\r\n` +
      `User-Agent: wayfarer-bench\r\nConnection: close\r\n\r\n`,
  );

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};
const bodyOf = (response) => response.subarray(response.indexOf("\r\n\r\n") + 4);

async function trial() {
  const link = await createLossyLink({ targetPort: relayServer.address().port, delayMs: DELAY, loss: LOSS });
  const driver = await connectWtp(link.port, { maxStreams: BULK + MICE + 8 });
  await driver.ready();

  let peakHeld = 0;
  const sample = setInterval(() => {
    let held = 0;
    for (const client of relay.wss.clients) held += client.bufferedAmount ?? 0;
    peakHeld = Math.max(peakHeld, held);
  }, 20);

  const start = performance.now();
  const bulk = [];
  for (let i = 0; i < BULK; i++) {
    const id = driver.open("127.0.0.1", originPort);
    bulk.push(driver.write(id, requestBytes("/big")).then(() => driver.readAll(id)));
  }

  const ttfb = [];
  for (let i = 0; i < MICE; i++) {
    await new Promise((r) => setTimeout(r, GAP));
    const id = driver.open("127.0.0.1", originPort);
    const opened = performance.now();
    await driver.write(id, requestBytes("/tiny"));
    const body = await driver.readAll(id);
    ttfb.push({ ms: performance.now() - opened, ok: bodyOf(body).equals(TINY) });
  }

  const bodies = await Promise.all(bulk);
  clearInterval(sample);
  const ok = ttfb.every((t) => t.ok) && bodies.every((b) => bodyOf(b).equals(payload));
  driver.close();
  link.close();
  return { ttfb: ttfb.map((t) => t.ms), ok, peakHeld: peakHeld / (1 << 20), bulkMs: performance.now() - start };
}

console.log(
  `fairness: ${BULK} bulk streams of ${SIZE / 1024} KiB, ${MICE} small requests ${GAP} ms apart, burst ${BURST / 1024} KiB, ` +
    `${(LOSS * 100).toFixed(0)}% loss, ${2 * DELAY} ms RTT, ${TRIALS} trials`,
);
const runs = [];
for (let t = 0; t < TRIALS; t++) {
  const run = await trial();
  runs.push(run);
  console.log(`  trial ${t + 1}: small-request time to first byte ${run.ttfb.map((ms) => ms.toFixed(0)).join(", ")} ms`);
}
const all = runs.flatMap((r) => r.ttfb);
console.log(
  `\nsmall-request time to first byte: median ${median(all).toFixed(0)} ms, ` +
    `worst ${Math.max(...all).toFixed(0)} ms, n=${all.length}\n` +
    `bulk finished in ${median(runs.map((r) => r.bulkMs)).toFixed(0)} ms (median); ` +
    `peak carrier-held ${median(runs.map((r) => r.peakHeld)).toFixed(2)} MiB`,
);
origin.close();
relayServer.close();
const ok = runs.every((r) => r.ok);
console.log(ok ? "all responses byte-identical" : "BYTES BAD");
process.exit(ok ? 0 : 1);
