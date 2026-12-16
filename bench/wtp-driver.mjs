// The smallest client that can carry an HTTP exchange over WTP: the WASM
// translator plus a WebSocket, driven the same way the soak test drives it.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WASM = path.join(HERE, "..", "browser", "wtp.wasm");
const BUF = 1 << 20;
const CHUNK = 64 << 10;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let corePromise = null;
function loadCore() {
  if (!corePromise) {
    corePromise = WebAssembly.instantiate(fs.readFileSync(WASM), {}).then((m) => m.instance.exports);
  }
  return corePromise;
}

export async function connect(port, { maxStreams = 64, streamWindow = 262_144, sessionWindow = 8_388_608 } = {}) {
  const e = await loadCore();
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
  const driver = new Driver(e, ws, { maxStreams, streamWindow, sessionWindow });
  for (const b of buffered) driver.onMessage(b);
  return driver;
}

class Driver {
  constructor(e, ws, { maxStreams, streamWindow, sessionWindow }) {
    this.e = e;
    this.ws = ws;
    this.mem = () => new Uint8Array(e.memory.buffer);
    this.h = e.waf_client_new(maxStreams, streamWindow, sessionWindow, 65_536, 0, 0);
    if (!this.h) throw new Error("waf_client_new returned 0");
    this.buf = e.waf_alloc(BUF);
    this.in = e.waf_alloc(BUF);
    this.waiters = new Map();
    this.closed = false;
    ws.on("message", (data) => this.onMessage(Buffer.from(data)));
    ws.on("close", () => {
      this.closed = true;
      for (const list of this.waiters.values()) for (const wake of list) wake();
    });
    this.pump();
  }

  onMessage(bytes) {
    this.mem().set(bytes, this.in);
    const r = this.e.waf_on_bytes(this.h, this.in, bytes.length);
    if (r !== 0) throw new Error(`waf_on_bytes: ${r}`);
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
    const deadline = Date.now() + 15_000;
    while (this.e.waf_ready(this.h) !== 1) {
      if (this.closed) throw new Error("closed during handshake");
      if (Date.now() > deadline) throw new Error("handshake timed out");
      await sleep(1);
    }
  }

  open(host, port) {
    const bytes = Buffer.from(host, "utf8");
    this.mem().set(bytes, this.in);
    const id = this.e.waf_open(this.h, this.in, bytes.length, port);
    if (id < 0) throw new Error(`waf_open: ${id}`);
    this.pump();
    return id;
  }

  async write(id, bytes) {
    let off = 0;
    const deadline = Date.now() + 20_000;
    while (off < bytes.length) {
      const chunk = bytes.subarray(off, Math.min(off + CHUNK, bytes.length));
      this.mem().set(chunk, this.in);
      const n = this.e.waf_write(this.h, id, this.in, chunk.length);
      if (n < 0) throw new Error(`waf_write: ${n}`);
      if (n === 0) {
        if (this.closed) throw new Error("closed while writing");
        if (Date.now() > deadline) throw new Error(`no credit on stream ${id}`);
        await sleep(1 + Math.random() * 3);
        continue;
      }
      off += n;
      this.pump();
    }
  }

  /// One read of at most `max` bytes: what a consumer that stops after a while
  /// does. Waits for it to be there, then returns whatever arrived.
  async readSome(id, max) {
    // Under 64 streams on a lossy path the first bytes of one stream can arrive
    // long after it opened; this waits for the fact, it does not time anything.
    const deadline = Date.now() + 180_000;
    for (;;) {
      const n = this.e.waf_read(this.h, id, this.buf, Math.min(max, BUF));
      if (n > 0) {
        const out = Buffer.from(this.mem().slice(this.buf, this.buf + n));
        this.pump();
        return out;
      }
      if (n === 0) return Buffer.alloc(0);
      if (n < 0 && n !== -11) throw new Error(`waf_read: ${n}`);
      if (this.closed) throw new Error("closed while reading");
      if (Date.now() > deadline) throw new Error(`stream ${id} idle`);
      await this.waitReadable(id, Math.max(50, deadline - Date.now()));
    }
  }

  async readAll(id, onFirstByte) {
    const chunks = [];
    let first = false;
    // 64 streams behind one emulated TCP path at 1% loss can take longer than a
    // minute to finish even when nothing is wrong; the deadline only stops a
    // truly wedged run, it is not the measurement.
    const deadline = Date.now() + 240_000;
    for (;;) {
      const n = this.e.waf_read(this.h, id, this.buf, BUF);
      if (n > 0) {
        if (!first) {
          first = true;
          onFirstByte?.();
        }
        chunks.push(Buffer.from(this.mem().slice(this.buf, this.buf + n)));
        this.pump();
        continue;
      }
      if (n === 0) break;
      if (this.closed) throw new Error("closed while reading");
      if (Date.now() > deadline) throw new Error("read timed out");
      await this.waitReadable(id, Math.max(50, deadline - Date.now()));
    }
    return Buffer.concat(chunks);
  }

  close() {
    this.ws.close();
  }
}
