// End-to-end: the real Rust core compiled to WASM, talking WTP over a real
// WebSocket to the real relay, which dials a real TCP server.
//
// Nothing here is mocked. If this passes, the three components work together.
//
//   node test/integration.mjs      (after: npm run build:wasm)

import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import { WebSocket } from "ws";
import { createRelay } from "../src/relay.mjs";

const WASM_PATH = new URL(
  "../../translator/target/wasm32-unknown-unknown/release/wtp.wasm",
  import.meta.url,
);

const BUF = 1 << 20;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function loadCore() {
  const bytes = fs.readFileSync(WASM_PATH);
  const { instance } = await WebAssembly.instantiate(bytes, {});
  return instance.exports;
}

class Driver {
  constructor(exports, ws) {
    this.e = exports;
    this.ws = ws;
    this.mem = () => new Uint8Array(exports.memory.buffer);
    this.h = exports.waf_client_new(256, 262_144, 8_388_608, 65_536, 0, 0);
    if (!this.h) throw new Error("waf_client_new returned 0");
    this.buf = exports.waf_alloc(BUF);
    this.in = exports.waf_alloc(BUF);
    this.waiters = new Map();
    this.closed = [];
    this.messages = 0;
    ws.on("message", (data) => this.onMessage(Buffer.from(data)));
    this.pump();
  }

  onMessage(bytes) {
    this.messages++;
    this.mem().set(bytes, this.in);
    const r = this.e.waf_on_bytes(this.h, this.in, bytes.length);
    if (r !== 0) throw new Error(`waf_on_bytes failed: ${r}`);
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
      const n = this.e.waf_poll(this.h, this.buf, 4096);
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

  waitReadable(id, ms = 5000) {
    return new Promise((resolve, reject) => {
      const wake = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        const list = this.waiters.get(id) ?? [];
        this.waiters.set(id, list.filter((w) => w !== wake));
        reject(new Error(`stream ${id} not readable within ${ms}ms`));
      }, ms);
      const list = this.waiters.get(id) ?? [];
      list.push(wake);
      this.waiters.set(id, list);
    });
  }

  async ready(ms = 5000) {
    const deadline = Date.now() + ms;
    while (this.e.waf_ready(this.h) !== 1) {
      if (Date.now() > deadline) throw new Error("handshake timed out");
      await sleep(2);
    }
  }

  open(host, port) {
    const bytes = Buffer.from(host, "utf8");
    this.mem().set(bytes, this.in);
    const id = this.e.waf_open(this.h, this.in, bytes.length, port);
    if (id < 0) throw new Error(`waf_open failed: ${id}`);
    this.pump();
    return id;
  }

  async write(id, data) {
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
    let off = 0;
    const deadline = Date.now() + 10_000;
    while (off < bytes.length) {
      const chunk = bytes.subarray(off, off + 65_536);
      this.mem().set(chunk, this.in);
      const n = this.e.waf_write(this.h, id, this.in, chunk.length);
      if (n < 0) throw new Error(`waf_write failed: ${n}`);
      if (n === 0) {
        if (process.env.DBG) {
          this.stalls = (this.stalls ?? 0) + 1;
          if (this.stalls % 100 === 0) {
            console.log(`  [dbg] stalled at ${off}/${bytes.length}, ${this.messages} messages`);
          }
        }
        if (Date.now() > deadline) throw new Error("stalled waiting for credit");
        await sleep(2);
        continue;
      }
      off += n;
      this.pump();
    }
    return off;
  }

  fin(id) {
    const r = this.e.waf_fin(this.h, id);
    if (r !== 0) throw new Error(`waf_fin failed: ${r}`);
    this.pump();
  }

  async read(id, want = Infinity, ms = 15_000) {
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
      if (n === 0) break; // end of stream
      if (Date.now() > deadline) throw new Error("read timed out");
      await this.waitReadable(id, Math.max(50, deadline - Date.now()));
    }
    return Buffer.concat(chunks, got);
  }
}

async function listen(server) {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return server.address().port;
}

async function startRelay() {
  const relay = createRelay({
    allowPorts: null,
    allowPrivate: true,
    log: process.env.DBG ? (k, v) => console.log("  [relay]", k, JSON.stringify(v)) : () => {},
  });
  const server = http.createServer((req, res) => {
    res.writeHead(200);
    res.end("relay");
  });
  server.on("upgrade", relay.handleUpgrade);
  const port = await listen(server);
  return { server, port };
}

// The relay sends its preface and HELLO the moment the socket opens, so a
// listener attached after `open` would drop them and hang the handshake. Buffer
// first, then hand the buffered messages to the driver.
async function connect(port, core) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/`, "wayfarer-transport");
  ws.binaryType = "nodebuffer";
  const buffered = [];
  const buffering = (data) => buffered.push(Buffer.from(data));
  ws.on("message", buffering);

  await new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });

  ws.off("message", buffering);
  const driver = new Driver(core, ws);
  for (const bytes of buffered) driver.onMessage(bytes);
  return driver;
}

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

async function main() {
  const core = await loadCore();
  const relay = await startRelay();

  // --- A: byte-exact echo through relay ---
  {
    const echo = net.createServer((socket) => {
      socket.on("data", (d) => socket.write(d));
      socket.on("end", () => socket.end());
    });
    const echoPort = await listen(echo);

    const d = await connect(relay.port, core);
    await d.ready();
    const id = d.open("127.0.0.1", echoPort);

    const payload = Buffer.alloc(100_000);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 37) % 251;

    const t0 = Date.now();
    await d.write(id, payload);
    const back = await d.read(id, payload.length);
    const ms = Date.now() - t0;

    check(
      "echo: 100 KB round trip is byte-identical",
      back.length === payload.length && back.equals(payload),
      `${back.length} bytes in ${ms} ms`,
    );

    // Same stream, a second round: proves the stream survives and credit refills.
    const second = Buffer.from("after the first transfer");
    await d.write(id, second);
    const back2 = await d.read(id, second.length);
    check("echo: same stream reused after 100 KB", back2.equals(second));

    d.fin(id);
    d.ws.close();
    echo.close();
  }

  // --- B: real HTTP over the same pipe ---
  {
    const body = "hello from wayfarer\n";
    const web = http.createServer((req, res) => {
      res.writeHead(200, {
        "content-type": "text/plain",
        "content-length": Buffer.byteLength(body),
        connection: "close",
      });
      res.end(body);
    });
    const webPort = await listen(web);

    const d = await connect(relay.port, core);
    await d.ready();
    const id = d.open("127.0.0.1", webPort);

    const request = `GET / HTTP/1.1\r\nHost: 127.0.0.1:${webPort}\r\nConnection: close\r\n\r\n`;
    await d.write(id, request);
    d.fin(id);

    const response = (await d.read(id)).toString("utf8");
    check(
      "http: GET / returns 200 with the server's body",
      response.startsWith("HTTP/1.1 200") && response.endsWith(body),
      `${response.length} bytes`,
    );

    d.ws.close();
    web.close();
  }

  // --- C: many streams at once ---
  {
    const echo = net.createServer((socket) => {
      socket.on("data", (d) => socket.write(d));
    });
    const echoPort = await listen(echo);

    const d = await connect(relay.port, core);
    await d.ready();

    const N = 32;
    const SIZE = 4096;
    const payloads = [];
    const ids = [];
    for (let i = 0; i < N; i++) {
      const p = Buffer.alloc(SIZE, i + 1);
      payloads.push(p);
      ids.push(d.open("127.0.0.1", echoPort));
    }

    const t0 = Date.now();
    await Promise.all(ids.map((id, i) => d.write(id, payloads[i])));
    const got = await Promise.all(ids.map((id) => d.read(id, SIZE)));
    const ms = Date.now() - t0;

    const allOk = got.every((g, i) => g.equals(payloads[i]));
    check(
      "concurrency: 32 streams, 4 KB each, interleaved and intact",
      allOk,
      `${N * SIZE} bytes in ${ms} ms`,
    );

    d.ws.close();
    echo.close();
  }

  // --- D: throughput on one stream ---
  {
    const echo = net.createServer((socket) => {
      socket.on("data", (d) => socket.write(d));
    });
    const echoPort = await listen(echo);

    const d = await connect(relay.port, core);
    await d.ready();
    const id = d.open("127.0.0.1", echoPort);

    const size = 4 * 1024 * 1024;
    const payload = Buffer.alloc(size);
    for (let i = 0; i < size; i++) payload[i] = (i * 131) % 253;

    // Write and read concurrently. A peer that writes a whole buffer before
    // reading anything will stall at its own window, exactly as TCP would.
    const t0 = Date.now();
    const [, back] = await Promise.all([d.write(id, payload), d.read(id, size)]);
    const ms = Date.now() - t0;
    const mbps = ((size / 1024 / 1024) * 2) / (ms / 1000);

    check(
      "throughput: 4 MB round trip",
      back.equals(payload),
      `${mbps.toFixed(1)} MB/s both directions, ${ms} ms`,
    );

    d.ws.close();
    echo.close();
  }

  relay.server.close();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  if (failed.length) process.exit(1);
  process.exit(0);
}

main().catch((err) => {
  console.error("integration failed:", err);
  process.exit(1);
});
