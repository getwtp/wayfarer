// Carrier loss coupling: what one stalled stream costs its neighbours on a
// shared WebSocket carrier, and what a second carrier recovers.
//
//   (cd relay && npm run build:wasm)
//   (cd bench && npm install)
//   cargo build --release --manifest-path ../posthouse/Cargo.toml   # for RELAY=posthouse
//   node bench/coupling.mjs                       # 5 trials per configuration
//   TRIALS=9 node bench/coupling.mjs              # tighter median
//   STREAMS=64 LOSS=0.01 node bench/coupling.mjs
//
// This is draft 01 §16's coupling row and §17's open issue 6, the measurement
// draft 02's carrier-binding decision is waiting on: 64 concurrent streams over
// an emulated lossy path, one of them stalled on purpose, and the other 63
// timed. Every response is checked byte for byte, so a run that finishes fast
// by dropping bytes fails instead of winning.
//
// Relay memory is measured one relay at a time: `RELAY=posthouse` starts a
// `posthouse` per trial and reads that one process's `PeakWorkingSet64` (or
// `/proc`'s `VmHWM`), because a process's peak is a *lifetime* peak — a relay
// that outlives its rows reports the sum of them, and a row measured later then
// looks worse than a row measured earlier for no reason but order
// (getwtp/wayfarer#87). The idle baseline is printed beside the peak, so the
// number reads as "so much of the run, so much of it the relay being loaded".
// `POSTHOUSE_PORT`/`POSTHOUSE_PID` still point the bench at a relay the caller
// owns; that process's peak then spans whatever the caller ran on it.

import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createLossyLink } from "./emulator.mjs";
import { connect as connectWtp } from "./wtp-driver.mjs";
import { createRelay } from "../relay/src/relay.mjs";
import { posthouseBinary } from "./posthouse.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STREAMS = Number(process.env.STREAMS ?? 64);
const RELAY = process.env.RELAY ?? "node";
const TRIALS = Number(process.env.TRIALS ?? 5);
const SIZE = Number(process.env.SIZE ?? 256 * 1024);
const DELAY = Number(process.env.DELAY ?? 20);
const LOSS = Number(process.env.LOSS ?? 0.01);
const STREAM_WINDOW = Number(process.env.STREAM_KB ?? 256) * 1024;
const SESSION_WINDOW = Number(process.env.SESSION_MB ?? 8) * 1024 * 1024;

const payload = Buffer.alloc(SIZE);
for (let i = 0; i < SIZE; i++) payload[i] = (i * 131 + 7) & 0xff;

const origin = http.createServer((req, res) => {
  if (req.url === "/stall") {
    // Answer the request, send a first chunk, then go quiet forever: the
    // stalled stream is one whose producer stopped, not one that never started.
    res.writeHead(200, { "content-type": "application/octet-stream", "content-length": SIZE });
    res.write(payload.subarray(0, 16 * 1024));
    return;
  }
  res.writeHead(200, { "content-type": "application/octet-stream", "content-length": SIZE });
  res.end(payload);
});
await new Promise((r) => origin.listen(0, "127.0.0.1", r));
const originPort = origin.address().port;

const relay = createRelay({
  allowPorts: null,
  allowPrivate: true,
  initStreamWindow: STREAM_WINDOW,
  initSessionWindow: SESSION_WINDOW,
  maxStreams: STREAMS,
  log: () => {},
});
let relayServer = null;
let relayPort = 0;
/// A relay the caller owns, through `POSTHOUSE_PORT`/`POSTHOUSE_PID`. Otherwise
/// every run starts and stops its own `posthouse`.
let externalRelay = null;
// The configuration in flight, so a relay that dies mid-run is named with the
// workload it died under; and every such death, so the run cannot pass.
let running = null;
const deaths = [];

/// The Rust relay, in its own process, when `RELAY=posthouse`. It takes no
/// per-run knobs for the windows: its defaults are the ones published, and the
/// point of the comparison is that the same client and the same emulated path
/// run against both relays.
async function startPosthouse() {
  const exe = posthouseBinary("posthouse");
  const child = spawn(exe, ["--port=0", "--allow-private", "--ports=any", `--max-streams=${STREAMS}`], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  // This harness kills its own relay at the end of every run; only an exit the
  // harness did not ask for is a death.
  let askedToExit = false;
  child.on("exit", (code, signal) => {
    // The relay is killed by this harness at the end of its own run. Any other
    // exit is the relay dying on its own, and that must be named here
    // rather than surfacing later as a client-side "closed while reading". On
    // Windows such a death reads as `0xFFFFFFFF` (the OS's `TerminateProcess(-1)`),
    // which looks like a relay crash when nothing says who did the killing.
    if (!running || askedToExit) return;
    const where = `"${running.name}" trial ${running.trial}`;
    console.error(
      `posthouse died during ${where}: code=${code} signal=${signal} — the harness did not ask it to exit`,
    );
    deaths.push(`${where}: code=${code} signal=${signal}`);
  });

  child.on("error", (error) => console.error(`posthouse spawn error: ${error}`));
  return new Promise((resolve, reject) => {
    let buffered = "";
    const timer = setTimeout(() => reject(new Error("posthouse did not start")), 10_000);
    child.stdout.on("data", (chunk) => {
      buffered += chunk.toString();
      const match = buffered.match(/listening on 127\.0\.0\.1:(\d+)/);
      if (match) {
        clearTimeout(timer);
        resolve({
          child,
          port: Number(match[1]),
          async stop() {
            askedToExit = true;
            await new Promise((done) => {
              const fallback = setTimeout(done, 3000);
              child.once("exit", () => {
                clearTimeout(fallback);
                done();
              });
              child.kill();
            });
          },
        });
      }
    });
  });
}

/// One relay process's resident bytes, handed to `done` when they are known, or
/// `null`: `"now"` is what it is holding, `"peak"` is its own lifetime peak, which
/// no sampling interval can miss.
///
/// On Windows asking the OS about another process is a PowerShell spawn. It must
/// not be synchronous: this process is also the client and the emulated link, so
/// a blocking spawn is charged to the relay's time. Sampling every 500 ms that
/// way turned a 36 s run into 84 s (`bench/README.md`).
function processMiB(pid, which, done) {
  if (!pid) return done(null);
  if (process.platform === "win32") {
    const field = which === "peak" ? "PeakWorkingSet64" : "WorkingSet64";
    execFile(
      "powershell",
      ["-NoProfile", "-Command", `(Get-Process -Id ${pid}).${field}`],
      { encoding: "utf8" },
      (error, out) => done(error ? null : Number(String(out).trim()) / (1 << 20)),
    );
    return;
  }
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
    const match = status.match(which === "peak" ? /VmHWM:\s+(\d+) kB/ : /VmRSS:\s+(\d+) kB/);
    done(match ? Number(match[1]) / 1024 : null);
  } catch {
    done(null);
  }
}

const measure = (pid, which) =>
  new Promise((resolve) => processMiB(pid, which, resolve));

if (RELAY === "posthouse") {
  if (process.env.POSTHOUSE_PORT) {
    externalRelay = {
      port: Number(process.env.POSTHOUSE_PORT),
      pid: Number(process.env.POSTHOUSE_PID ?? 0),
    };
    relayPort = externalRelay.port;
  }
} else {
  relayServer = http.createServer((req, res) => {
    res.writeHead(200);
    res.end("wtp relay");
  });
  relayServer.on("upgrade", relay.handleUpgrade);
  await new Promise((r) => relayServer.listen(0, "127.0.0.1", r));
  relayPort = relayServer.address().port;
}

function requestBytes(path) {
  return Buffer.from(
    `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${originPort}\r\n` +
      `User-Agent: wayfarer-bench\r\nConnection: close\r\n\r\n`,
  );
}

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};
const quantile = (xs, q) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
};

/// Peak process memory and peak relay-side queueing, sampled while a run is in
/// flight. `pendingBytes` is what the relay holds for streams whose consumer is
/// behind; it is the number the bounded-queue requirement is about.
///
/// This only covers the Node reference, which runs in this process. A
/// `posthouse` relay is a process of its own and is read by `processMiB` around
/// the run instead, so its peak is the relay's and not this process's.
class Meter {
  constructor() {
    this.rss = 0;
    this.pending = 0;
    this.buffered = 0;
    this.timer = setInterval(() => this.sample(), 20);
  }
  sample() {
    this.rss = Math.max(this.rss, process.memoryUsage().rss);
    const s = relay.stats();
    this.pending = Math.max(this.pending, s.pendingBytes);
    let buffered = 0;
    for (const client of relay.wss.clients) buffered += client.bufferedAmount ?? 0;
    this.buffered = Math.max(this.buffered, buffered);
  }
  stop() {
    clearInterval(this.timer);
    this.sample();
    return {
      peakRssMiB: this.rss / (1 << 20),
      peakPendingMiB: this.pending / (1 << 20),
      peakBufferedMiB: this.buffered / (1 << 20),
    };
  }
}

/// One run: `carriers` WebSocket sessions over independent lossy paths,
/// `STREAMS` streams spread over them, and (with `stall`) the first stream
/// reading a few kilobytes and then stopping for good. `isolate` puts the
/// stalled stream alone on its own carrier: that is the floor a v2 per-stream
/// carrier binding could reach, not something v1 can do.
///
/// A `posthouse` relay lives for exactly this run. Its working set is read twice
/// — once loaded and idle, before any stream, and once for its lifetime peak
/// after the last one — because a peak read off a process that outlives its row
/// is the sum of every row, and rows then rank by order rather than by stall
/// (getwtp/wayfarer#87).
async function run({ carriers = 1, stall = true, isolate = false }) {
  const relay = RELAY === "posthouse" && !externalRelay ? await startPosthouse() : null;
  const port = relay ? relay.port : relayPort;
  const pid = relay ? relay.child.pid : externalRelay?.pid;
  try {
    return await measureRun({ carriers, stall, isolate, port, pid });
  } finally {
    await relay?.stop();
  }
}

async function measureRun({ carriers, stall, isolate, port, pid }) {
  // Before anything attaches: the relay loaded and idle.
  const idleMiB = await measure(pid, "now");
  const links = [];
  for (let i = 0; i < carriers; i++) {
    links.push(await createLossyLink({ targetPort: port, delayMs: DELAY, loss: LOSS }));
  }
  const drivers = [];
  for (const link of links) {
    const driver = await connectWtp(link.port, {
      maxStreams: STREAMS,
      streamWindow: STREAM_WINDOW,
      sessionWindow: SESSION_WINDOW,
    });
    await driver.ready();
    drivers.push(driver);
  }
  const placement = (index) => (isolate ? (index === 0 ? 0 : 1) : index % carriers);
  const meter = new Meter();
  const t0 = performance.now();

  const ids = [];
  for (let i = 0; i < STREAMS; i++) {
    const driver = drivers[placement(i)];
    ids.push({ driver, id: driver.open("127.0.0.1", originPort), index: i });
  }

  const stalledIndex = stall ? 0 : -1;
  const done = [];
  const work = ids.map(async ({ driver, id, index }) => {
    await driver.write(id, requestBytes(index === stalledIndex ? "/stall" : "/big"));
    if (index === stalledIndex) {
      // A consumer that stops: it reads a little, then never reads again, so
      // the stream's window and its share of the session window stay closed.
      await driver.readSome(id, 8 * 1024);
      return null;
    }
    const body = await driver.readAll(id);
    done.push(performance.now() - t0);
    return body;
  });
  const bodies = await Promise.all(work);
  const totalMs = performance.now() - t0;
  const memory = meter.stop();
  // Before the relay is stopped: its own lifetime peak, so no interval can miss
  // a spike, plus the idle baseline the run started from.
  const peakRelayRssMiB = await measure(pid, "peak");
  for (const driver of drivers) driver.close();
  for (const link of links) link.close();

  const moving = bodies.filter(Boolean);
  const separator = Buffer.from([13, 10, 13, 10]);
  const ok = moving.every((b) => b.subarray(b.indexOf(separator) + 4).equals(payload));
  return {
    totalMs,
    done,
    memory: { ...memory, idleMiB, peakRelayRssMiB },
    ok,
    stalled: stalledIndex >= 0,
  };
}

const CONFIGS = [
  { name: "1 carrier, no stalled stream", carriers: 1, stall: false },
  { name: "1 carrier, 1 stalled stream", carriers: 1, stall: true },
  { name: "2 carriers, 1 stalled stream", carriers: 2, stall: true },
  { name: "2 carriers, stalled stream alone on one", carriers: 2, stall: true, isolate: true },
].filter((cfg) => !process.env.ONLY || cfg.name.includes(process.env.ONLY));

let bad = 0;
const moving = STREAMS - 1;
console.log(
  `coupling: ${STREAMS} streams x ${SIZE / 1024} KiB, ${(LOSS * 100).toFixed(0)}% loss, ` +
    `${2 * DELAY} ms RTT, ${TRIALS} trials per configuration, relay=${RELAY}`,
);
const rows = [];
for (const cfg of CONFIGS) {
  const results = [];
  for (let t = 0; t < TRIALS; t++) {
    // The isolated variant is the same work split so that the stalled stream is
    // the only stream on its carrier; it is the floor a per-stream binding could
    // reach in v2, not something v1 can do.
    running = { name: cfg.name, trial: t + 1 };
    const r = await run({ carriers: cfg.carriers, stall: cfg.stall, isolate: cfg.isolate });
    if (!r.ok) bad++;
    results.push(r);
  }
  const totals = results.map((r) => r.totalMs);
  const perStream = results.flatMap((r) => r.done);
  const mib = (moving * SIZE) / (1 << 20);
  const row = {
    name: cfg.name,
    medianMs: median(totals),
    range: `[${Math.min(...totals).toFixed(0)}..${Math.max(...totals).toFixed(0)}]`,
    mbps: (mib / (median(totals) / 1000)).toFixed(2),
    p50: median(perStream),
    p99: quantile(perStream, 0.99),
    memory: results.map((r) => r.memory),
    ok: results.every((r) => r.ok),
  };
  rows.push(row);
  const mem = row.memory;
  const memory =
    RELAY === "posthouse"
      ? `  peak relay rss ${median(mem.map((m) => m.peakRelayRssMiB)).toFixed(1)} MiB ` +
        `over ${median(mem.map((m) => m.idleMiB)).toFixed(1)} MiB idle`
      : `  peak rss ${median(mem.map((m) => m.peakRssMiB)).toFixed(0)} MiB, ` +
      `peak relay-held bytes ${median(mem.map((m) => m.peakPendingMiB)).toFixed(2)} MiB, ` +
      `peak ws outbound ${median(mem.map((m) => m.peakBufferedMiB)).toFixed(2)} MiB`;
  console.log(
    `\n${row.name}\n` +
      `  other 63 done in ${row.medianMs.toFixed(0)} ms ${row.range}  (${row.mbps} MiB/s)\n` +
      `  per-stream completion p50 ${row.p50.toFixed(0)} ms, p99 ${row.p99.toFixed(0)} ms\n` +
      memory +
      `  ${row.ok ? "bytes ok" : "BYTES BAD"}`,
  );
}

if (rows.length === 4) {
  const [base, stalled, second, isolated] = rows;
  const cost = ((stalled.medianMs - base.medianMs) / base.medianMs) * 100;
  console.log(
    `\n=== answer to draft 01 §16 ===\n` +
      `one stalled stream costs its neighbours ${cost >= 0 ? "+" : ""}${cost.toFixed(1)}% ` +
      `(${base.medianMs.toFixed(0)} -> ${stalled.medianMs.toFixed(0)} ms for the other 63);\n` +
      `a second carrier finishes those 63 in ${second.medianMs.toFixed(0)} ms ` +
      `(${(stalled.medianMs / second.medianMs).toFixed(2)}x the one-carrier time), ` +
      `and the stalled stream alone on its own carrier in ${isolated.medianMs.toFixed(0)} ms.`,
  );
}

running = null;
origin.close();
relayServer?.close();
if (deaths.length) {
  console.error(
    `\nposthouse died under its own steam in ${deaths.length} run(s), so no number here is a measurement:\n` +
      deaths.map((death) => `  ${death}`).join("\n"),
  );
}
console.log(bad === 0 ? "\nall responses byte-identical" : `\n${bad} failed or corrupted runs`);
process.exit(bad === 0 && deaths.length === 0 ? 0 : 1);
