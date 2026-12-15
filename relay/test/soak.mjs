// Soak test: one big transfer and many streams for a while.
//
//   node test/soak.mjs                            # defaults: 1 GiB, 100 streams, 10 min
//   node test/soak.mjs --bytes=67108864 --seconds=10 --streams=16
//
// The point is the assertions, not the numbers: bytes must be identical, memory
// must stay bounded, and nothing may wedge over time. It reuses the same WASM
// core and the same relay as the integration test.

import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import { WebSocket } from "ws";
import { createRelay } from "../src/relay.mjs";

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, "").split("=");
    return [k, v ?? "true"];
  }),
);
const TOTAL_BYTES = Number(args.bytes ?? 1024 ** 3);
const SECONDS = Number(args.seconds ?? 600);
const STREAMS = Number(args.streams ?? 100);
const debug = args.debug === "true";
let stats = null;
let debugDump = null;
const CHUNK = 64 * 1024;
const BUF = 1 << 20;

const WASM_PATH = new URL(
  "../../translator/target/wasm32-unknown-unknown/release/wtp.wasm",
  import.meta.url,
);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Driver {
  constructor(exports, ws) {
    this.e = exports;
    this.ws = ws;
    this.mem = () => new Uint8Array(exports.memory.buffer);
    this.h = exports.waf_client_new(1024, 262_144, 8_388_608, 65_536, 0, 0);
    this.buf = exports.waf_alloc(BUF);
    this.in = exports.waf_alloc(BUF);
    this.waiters = new Map();
    ws.on("message", (data) => this.onMessage(Buffer.from(data)));
    this.pump();
  }
  onMessage(bytes) {
    this.mem().set(bytes, this.in);
    const r = this.e.waf_on_bytes(this.h, this.in, bytes.length);
    if (r !== 0) throw new Error(`on_bytes ${r}`);
    this.pump();
    this.dispatch();
  }
  pump() {
    for (;;) {
      const n = this.e.waf_take_output(this.h, this.buf, BUF);
      if (n <= 0) break;
      this.ws.send(this.mem().slice(this.buf, this.buf + n));
    }
  }
  dispatch() {
    for (;;) {
      const n = this.e.waf_poll(this.h, this.buf, 8192);
      if (n <= 0) break;
      const view = new DataView(this.e.memory.buffer);
      for (let i = 0; i < n; i++) {
        const id = view.getUint32(this.buf + i * 4, true);
        const list = this.waiters.get(id);
        this.waiters.delete(id);
        for (const wake of list ?? []) wake();
      }
    }
  }
  waitReadable(id, ms) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`stream ${id} idle`)), ms);
      const wake = () => {
        clearTimeout(timer);
        resolve();
      };
      const list = this.waiters.get(id) ?? [];
      list.push(wake);
      this.waiters.set(id, list);
    });
  }
  async ready() {
    while (this.e.waf_ready(this.h) !== 1) await sleep(2);
  }
  open(host, port) {
    const bytes = Buffer.from(host, "utf8");
    this.mem().set(bytes, this.in);
    const id = this.e.waf_open(this.h, this.in, bytes.length, port);
    if (id < 0) throw new Error(`open ${id}`);
    this.pump();
    return id;
  }
  async write(id, bytes) {
    let off = 0;
    const deadline = Date.now() + 60_000;
    while (off < bytes.length) {
      const chunk = bytes.subarray(off, off + CHUNK);
      this.mem().set(chunk, this.in);
      const n = this.e.waf_write(this.h, id, this.in, chunk.length);
      if (n < 0) throw new Error(`write ${n}`);
      if (n === 0) {
        if (debug) {
          this.stalls = (this.stalls ?? 0) + 1;
          if (this.stalls % 200 === 0) {
            console.log(`  [debug] stream ${id} waiting for credit, ${this.stalls} polls`);
          }
        }
        if (Date.now() > deadline) {
          throw new Error(
            `no credit on stream ${id} (relay: ${JSON.stringify(stats?.() ?? {})})`,
          );
        }
        // Jittered, not a fixed 1 ms: the session window is one budget shared
        // by all streams, and a hundred writers re-arming an identical timer in
        // the same order every tick starve everyone behind the first few. That
        // is the test's unfairness, not the protocol's: the relay still showed
        // full per-stream windows while 67 streams waited. Real clients do not
        // poll a hundred sockets from one timer either.
        await sleep(1 + Math.random() * 3);
        continue;
      }
      off += n;
      this.pump();
    }
    return off;
  }
  async read(id, want, ms = 60_000) {
    const chunks = [];
    let got = 0;
    const deadline = Date.now() + ms;
    while (got < want) {
      const n = this.e.waf_read(this.h, id, this.buf, BUF);
      if (n > 0) {
        chunks.push(Buffer.from(this.mem().slice(this.buf, this.buf + n)));
        got += n;
        this.pump();
        continue;
      }
      if (n === 0) break;
      if (Date.now() > deadline) throw new Error("read timeout");
      await this.waitReadable(id, Math.max(50, deadline - Date.now()));
    }
    return Buffer.concat(chunks, got);
  }
}

async function connect(port, core) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/`, "wayfarer-transport");
  ws.binaryType = "nodebuffer";
  const buffered = [];
  const buffering = (d) => buffered.push(Buffer.from(d));
  ws.on("message", buffering);
  await new Promise((res, rej) => {
    ws.once("open", res);
    ws.once("error", rej);
  });
  ws.off("message", buffering);
  const driver = new Driver(core, ws);
  for (const b of buffered) driver.onMessage(b);
  return driver;
}

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

async function main() {
  const core = await WebAssembly.instantiate(fs.readFileSync(WASM_PATH), {}).then(
    (m) => m.instance.exports,
  );

  const sockets = new Set();
  const echo = net.createServer((s) => {
    sockets.add(s);
    s.on("error", () => {});
    s.on("close", () => sockets.delete(s));
    s.on("data", (d) => s.write(d));
  });
  await new Promise((r) => echo.listen(0, "127.0.0.1", r));
  const echoPort = echo.address().port;

  const relay = createRelay({ allowPorts: null, allowPrivate: true });
  stats = () => relay.stats();
  debugDump = () => relay.debug();
  const server = http.createServer((q, s) => s.end("x"));
  server.on("upgrade", relay.handleUpgrade);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const relayPort = server.address().port;

  // --- one big transfer ---
  {
    const d = await connect(relayPort, core);
    await d.ready();
    const id = d.open("127.0.0.1", echoPort);

    const payload = Buffer.alloc(CHUNK);
    for (let i = 0; i < CHUNK; i++) payload[i] = (i * 37) % 251;

    const started = Date.now();
    let written = 0;
    let read = 0;
    let ok = true;

    const reader = (async () => {
      while (read < TOTAL_BYTES) {
        const want = Math.min(1 << 20, TOTAL_BYTES - read);
        const got = await d.read(id, want);
        for (let i = 0; i < got.length; i++) {
          if (got[i] !== payload[(read + i) % CHUNK]) {
            ok = false;
            break;
          }
        }
        read += got.length;
        if (got.length === 0) break;
      }
    })();

    const writer = (async () => {
      while (written < TOTAL_BYTES) {
        await d.write(id, payload);
        written += payload.length;
      }
    })();

    await Promise.all([writer, reader]);
    const seconds = (Date.now() - started) / 1000;
    const mbps = (TOTAL_BYTES / 1024 / 1024 / seconds).toFixed(1);
    check(
      `transfer: ${(TOTAL_BYTES / 1024 / 1024).toFixed(0)} MiB byte-identical`,
      ok && read === TOTAL_BYTES,
      `${mbps} MiB/s one direction, ${seconds.toFixed(1)}s`,
    );
    d.ws.close();
  }

  // --- many streams, for a while ---
  {
    const started = Date.now();
    let bytes = 0;
    let worstPending = 0;

    // One session, many streams: that is what a browser does, and it also stays
    // under the relay's per-IP connection cap.
    const d = await connect(relayPort, core);
    await d.ready();
    const ids = [];
    for (let i = 0; i < STREAMS; i++) ids.push(d.open("127.0.0.1", echoPort));

    const payload = Buffer.alloc(CHUNK, 9);
    // One round at a time per stream: a second read started before the first
    // finishes would race for the same buffer, and a write without a matching
    // read would eventually exhaust the peer's window and look like a stall.
    // Readers and writers run concurrently per stream. A loop that blocks in
    // write() and only then reads can deadlock against a peer doing the same:
    // the receiver's window fills, the relay stops granting credit, and both
    // ends wait. Real clients read while they write, and so must this.
    const deadline = started + SECONDS * 1000;
    let stalls = 0;
    const worker = async (id) => {
      let stopped = false;
      const reader = (async () => {
        while (!stopped && Date.now() < deadline) {
          let echoed = null;
          try {
            echoed = await d.read(id, CHUNK, 30_000);
          } catch (err) {
            // A read that times out before the deadline is a stall, not a
            // shutdown: the echo server answers within milliseconds.
            if (Date.now() < deadline - 1000) {
              stalls++;
              console.log(`  [debug] reader on stream ${id}: ${err.message}`);
            }
            stopped = true;
            break;
          }
          if (!echoed || echoed.length === 0) break;
        }
      })();
      const writer = (async () => {
        while (!stopped && Date.now() < deadline) {
          await d.write(id, payload);
          bytes += payload.length;
        }
      })();
      await Promise.all([reader, writer]);
    };

    const statsTimer = setInterval(() => {
      const s = relay.stats();
      worstPending = Math.max(worstPending, s.pendingBytes);
    }, 250);

    await Promise.all(ids.map((id) => worker(id)));
    clearInterval(statsTimer);

    const seconds = (Date.now() - started) / 1000;
    check(
      `concurrency: ${STREAMS} streams for ${seconds.toFixed(0)}s`,
      stalls === 0,
      `${(bytes / 1024 / 1024).toFixed(0)} MiB, peak queue ${(worstPending / 1024).toFixed(0)} KiB, ${stalls} stalls`,
    );
    // The relay caps each stream's queue at 4 MiB, so a session with N streams
    // can hold N times that. Bounded, and proportional to what the client asked
    // for. A per-session budget is a v2 refinement (docs/design/000-stack.md).
    const ceiling = STREAMS * 4 * 1024 * 1024 + 8 * 1024 * 1024;
    check(
      "memory: relay queue stayed within the per-stream caps",
      worstPending <= ceiling,
      `peak ${(worstPending / 1024 / 1024).toFixed(1)} MiB of ${(ceiling / 1024 / 1024).toFixed(0)} MiB budget`,
    );

    d.ws.close();
  }

  for (const s of sockets) s.destroy();
  echo.close();
  server.close();

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error("soak failed:", e);
  if (debugDump) {
    const d = debugDump();
    const notable = d.streams.filter(
      (s) => s.sendWindow <= 0 || s.recvWindow <= 0 || s.backpressured || s.paused,
    );
    console.error(`relay: sessionSendWindow=${d.sessionSendWindow} streams=${d.streams.length}`);
    console.error(`notable: ${JSON.stringify(notable.slice(0, 16))}`);
  }
  process.exit(1);
});
