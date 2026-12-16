// The shipped WTP client: the Rust core compiled to WASM, driven exactly as a
// host drives it (the ABI in `c/waf.h`). It is the only client in this tree that
// is not a test double, so both the integration suite and the interop matrix run
// against this one.
//
// `sniff` records the bytes in each direction as they pass, so a test can assert
// what the real client put on the wire without reaching inside it.

import fs from "node:fs";
import { WebSocket } from "ws";

const WASM_PATH = new URL("../../browser/wtp.wasm", import.meta.url);

export const BUF = 1 << 20;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function loadCore() {
  const bytes = fs.readFileSync(WASM_PATH);
  const { instance } = await WebAssembly.instantiate(bytes, {});
  return instance.exports;
}

export class WasmDriver {
  constructor(exports, ws, { sniff = false } = {}) {
    this.e = exports;
    this.ws = ws;
    this.sniff = sniff;
    this.out = [];
    this.inc = [];
    this.mem = () => new Uint8Array(exports.memory.buffer);
    this.h = exports.waf_client_new(256, 262_144, 8_388_608, 65_536, 0, 0);
    if (!this.h) throw new Error("waf_client_new returned 0");
    this.buf = exports.waf_alloc(BUF);
    this.in = exports.waf_alloc(BUF);
    this.waiters = new Map();
    this.closed = false;
    this.messages = 0;
    ws.on("message", (data) => this.onMessage(Buffer.from(data)));
    ws.on("close", () => this.onClosed());
    this.pump();
  }

  onClosed() {
    this.closed = true;
  }

  onMessage(bytes) {
    if (this.sniff) this.inc.push(Buffer.from(bytes));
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
      const bytes = Buffer.from(this.mem().slice(this.buf, this.buf + n));
      if (this.sniff) this.out.push(bytes);
      this.ws.send(bytes);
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
    let list = this.waiters.get(id);
    if (!list) {
      list = [];
      this.waiters.set(id, list);
    }
    return new Promise((resolve, reject) => {
      const wake = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        this.waiters.set(id, (this.waiters.get(id) ?? []).filter((w) => w !== wake));
        reject(new Error(`stream ${id} not readable within ${ms}ms`));
      }, ms);
      list.push(wake);
    });
  }

  /// Waits until `test()` holds, or throws after `ms`. The carrier's own
  /// progress is what a test polls — there is no event for "the token arrived".
  async until(test, what, ms = 5000) {
    const deadline = Date.now() + ms;
    while (!test()) {
      if (this.closed) throw new Error(`carrier closed waiting for ${what}`);
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await sleep(2);
    }
  }

  async ready(ms = 5000) {
    await this.until(() => this.e.waf_ready(this.h) === 1, "the handshake", ms);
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

  close() {
    this.ws.close();
  }
}

/// The relay sends its preface and HELLO the moment the socket opens, so a
/// listener attached after `open` would drop them and hang the handshake. Buffer
/// first, then hand the buffered messages to the driver.
export async function connectWasm(port, core, opts = {}) {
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
  const driver = new WasmDriver(core, ws, opts);
  for (const bytes of buffered) driver.onMessage(bytes);
  return driver;
}
