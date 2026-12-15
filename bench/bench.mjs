// WTP against the reference Wisp implementation, over a lossy link.
//
//   (cd relay && npm run build:wasm)
//   (cd bench && npm install)
//   node bench/bench.mjs              # 5 trials per point
//   TRIALS=9 node bench/bench.mjs     # more trials, tighter median
//
// Each protocol talks to its own reference relay through an emulated bad path
// with identical parameters (see emulator.mjs). Both fetch the same payloads
// from the same origin and every response is checked byte for byte.

import http from "node:http";
import { createLossyLink } from "./emulator.mjs";
import { connect as connectWtp } from "./wtp-driver.mjs";
import { createRelay } from "../relay/src/relay.mjs";
import { server as wispServer } from "@mercuryworkshop/wisp-js/server";
import { client as wispClient } from "@mercuryworkshop/wisp-js/client";
import { logging as wispLogging } from "@mercuryworkshop/wisp-js";

const STREAMS = 4;
const TRIALS = Number(process.env.TRIALS ?? 5);
const BIG_SIZE = 512 * 1024;

const CONFIGS = [
  { name: "clean (0% loss, 40 ms RTT)", delayMs: 20, loss: 0, rtoMs: 200 },
  { name: "lossy (1% loss, 40 ms RTT)", delayMs: 20, loss: 0.01, rtoMs: 200 },
  { name: "lossy (3% loss, 40 ms RTT)", delayMs: 20, loss: 0.03, rtoMs: 200 },
];

const SCENARIOS = [
  { name: "small  (1 stream, 256 B, connect included)", path: "/small", streams: 1 },
  { name: `bulk   (${STREAMS} streams, 512 KiB each, connect included)`, path: "/big", streams: STREAMS },
];

const BIG = Buffer.alloc(BIG_SIZE);
for (let i = 0; i < BIG.length; i++) BIG[i] = (i * 131 + 7) & 0xff;
const SMALL = Buffer.from("wayfarer benchmark payload ".repeat(10));
const payloadFor = (path) => (path === "/big" ? BIG : SMALL);

const origin = http.createServer((req, res) => {
  const body = payloadFor(req.url);
  res.writeHead(200, { "content-type": "application/octet-stream", "content-length": body.length });
  res.end(body);
});
await new Promise((r) => origin.listen(0, "127.0.0.1", r));
const originPort = origin.address().port;

// WTP relay: the reference implementation, default limits.
const wtpRelay = createRelay({ allowPorts: null, allowPrivate: true });
const wtpRelayServer = http.createServer((req, res) => {
  res.writeHead(200);
  res.end("wtp relay");
});
wtpRelayServer.on("upgrade", wtpRelay.handleUpgrade);
await new Promise((r) => wtpRelayServer.listen(0, "127.0.0.1", r));
const wtpRelayPort = wtpRelayServer.address().port;

// Wisp relay: the reference implementation, default limits.
wispLogging.set_level(wispLogging.NONE);
wispServer.options.allow_private_ips = true;
wispServer.options.allow_loopback_ips = true;
wispServer.options.allow_direct_ip = true;
const wispRelayServer = http.createServer((req, res) => {
  res.writeHead(200);
  res.end("wisp relay");
});
wispRelayServer.on("upgrade", (req, socket, head) => wispServer.routeRequest(req, socket, head));
await new Promise((r) => wispRelayServer.listen(0, "127.0.0.1", r));
const wispRelayPort = wispRelayServer.address().port;

function bodyOf(response) {
  const at = response.indexOf("\r\n\r\n");
  if (at < 0) throw new Error("no header terminator in response");
  return response.subarray(at + 4);
}

function requestBytes(path) {
  return Buffer.from(
    `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${originPort}\r\nUser-Agent: wayfarer-bench\r\nConnection: close\r\n\r\n`,
  );
}

async function wtpRun(linkPort, scenario) {
  const t0 = performance.now();
  const driver = await connectWtp(linkPort);
  await driver.ready();
  const readyMs = performance.now() - t0;
  let firstByteMs = null;
  const ids = [];
  for (let i = 0; i < scenario.streams; i++) ids.push(driver.open("127.0.0.1", originPort));
  const req = requestBytes(scenario.path);
  const bodies = await Promise.all(
    ids.map(async (id) => {
      await driver.write(id, req);
      return driver.readAll(id, () => {
        if (firstByteMs === null) firstByteMs = performance.now() - t0;
      });
    }),
  );
  const totalMs = performance.now() - t0;
  driver.close();
  const ok = bodies.every((b) => bodyOf(b).equals(payloadFor(scenario.path)));
  return { readyMs, firstByteMs: firstByteMs ?? totalMs, totalMs, ok };
}

function wispRun(linkPort, scenario) {
  return new Promise((resolve, reject) => {
    const t0 = performance.now();
    const conn = new wispClient.ClientConnection(`ws://127.0.0.1:${linkPort}/`);
    let firstByteMs = null;
    let finished = false;
    const req = new TextEncoder().encode(
      `GET ${scenario.path} HTTP/1.1\r\nHost: 127.0.0.1:${originPort}\r\nUser-Agent: wayfarer-bench\r\nConnection: close\r\n\r\n`,
    );
    conn.onerror = () => reject(new Error("wisp connection error"));
    conn.onclose = () => {
      if (!finished) reject(new Error("wisp connection closed early"));
    };
    conn.onopen = () => {
      const readyMs = performance.now() - t0;
      Promise.all(
        Array.from(
          { length: scenario.streams },
          () =>
            new Promise((res, rej) => {
              const stream = conn.create_stream("127.0.0.1", originPort);
              const chunks = [];
              const timer = setTimeout(() => rej(new Error("wisp stream timed out")), 60_000);
              stream.onmessage = (data) => {
                if (firstByteMs === null) firstByteMs = performance.now() - t0;
                chunks.push(Buffer.from(data));
              };
              stream.onclose = () => {
                clearTimeout(timer);
                res(Buffer.concat(chunks));
              };
              stream.send(req);
            }),
        ),
      ).then(
        (bodies) => {
          const totalMs = performance.now() - t0;
          finished = true;
          conn.close();
          const ok = bodies.every((b) => bodyOf(b).equals(payloadFor(scenario.path)));
          resolve({
            readyMs,
            firstByteMs: firstByteMs ?? totalMs,
            totalMs,
            ok,
          });
        },
        (err) => {
          finished = true;
          conn.close();
          reject(err);
        },
      );
    };
  });
}

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

let bad = 0;
console.log(
  `benchmark: ${STREAMS} streams max, ${TRIALS} trials per point, ` +
    `payload ${BIG_SIZE / 1024} KiB per stream, origin on 127.0.0.1:${originPort}`,
);

for (const cfg of CONFIGS) {
  const wtpLink = await createLossyLink({ ...cfg, targetPort: wtpRelayPort });
  const wispLink = await createLossyLink({ ...cfg, targetPort: wispRelayPort });
  console.log(`\n=== ${cfg.name} ===`);
  for (const scenario of SCENARIOS) {
    const results = { wtp: [], wisp: [] };
    for (let t = 0; t < TRIALS; t++) {
      const order = t % 2 === 0 ? ["wtp", "wisp"] : ["wisp", "wtp"];
      for (const which of order) {
        const port = which === "wtp" ? wtpLink.port : wispLink.port;
        try {
          const r = which === "wtp" ? await wtpRun(port, scenario) : await wispRun(port, scenario);
          results[which].push(r);
          if (!r.ok) bad++;
        } catch (err) {
          console.log(`  ${which} trial ${t + 1} failed: ${err.message}`);
          results[which].push({ readyMs: NaN, firstByteMs: NaN, totalMs: Infinity, ok: false });
          bad++;
        }
      }
    }
    const fmt = (which) => {
      const rs = results[which];
      const ok = rs.every((r) => r.ok);
      const totals = rs.map((r) => r.totalMs).sort((a, b) => a - b);
      return (
        `${which.toUpperCase().padEnd(4)}  ready ${median(rs.map((r) => r.readyMs)).toFixed(0).padStart(5)} ms` +
        `   first byte ${median(rs.map((r) => r.firstByteMs)).toFixed(0).padStart(5)} ms` +
        `   total ${median(totals).toFixed(0).padStart(6)} ms  [${totals[0].toFixed(0)}..${totals[totals.length - 1].toFixed(0)}]` +
        `   ${ok ? "bytes ok" : "BYTES BAD"}`
      );
    };
    const wtpTotal = median(results.wtp.map((r) => r.totalMs));
    const wispTotal = median(results.wisp.map((r) => r.totalMs));
    const winner = wtpTotal < wispTotal ? "WTP" : "Wisp";
    const ratio = wtpTotal / wispTotal;
    console.log(`\n${scenario.name}`);
    console.log(`  ${fmt("wtp")}`);
    console.log(`  ${fmt("wisp")}`);
    console.log(`  => ${winner} is faster (WTP total is ${ratio.toFixed(2)}x Wisp's)`);
  }
  wtpLink.close();
  wispLink.close();
}

origin.close();
wtpRelayServer.close();
wispRelayServer.close();
console.log(bad === 0 ? "\nall responses byte-identical" : `\n${bad} failed or corrupted runs`);
process.exit(bad === 0 ? 0 : 1);
