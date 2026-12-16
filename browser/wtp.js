// The browser's JS face over the translator.
//
// One carrier to the relay, one WTP client in WASM, one stream per HTTP
// request. Nothing here knows what a frame is: the C ABI (`waf_*`) is the whole
// interface, exactly as it is for the C client in `c/`. The browser supplies
// the carrier — the built-in WebSocket by default, WebTransport when the page
// asks for it — and the host drives the state machine.

import { openTransport } from "./transport.js";

const SCRATCH = 1 << 20;
const WOULD_BLOCK = -11;

/** The waf_client_new_flags bit FLAG_DATAGRAMS: offer the WebTransport carrier and its datagram channel. */
const FLAG_DATAGRAMS = 0x1;

/**
 * The flags word this host asks the core for. A WebTransport connection has a
 * datagram channel, so the core advertises carrier 3 and 4 for it; a WebSocket
 * carrier has neither and asks for nothing.
 */
export function clientFlags(carrier) {
  return carrier === "webtransport" ? FLAG_DATAGRAMS : 0;
}

export class RelaySession {
  /** `options.carrier` is `"websocket"` (default) or `"webtransport"`. */
  constructor(relayUrl, wasmUrl = "/wtp.wasm", options = {}) {
    this.relayUrl = relayUrl;
    this.wasmUrl = wasmUrl;
    this.options = options;
    this.connecting = null;
    this.closed = false;
    this.error = null;
    this.streamWaiters = new Map();
    this.anyWaiters = new Set();
  }

  /** Opens the carrier and finishes the handshake. Idempotent; retries after failure. */
  ready() {
    if (!this.connecting) {
      this.connecting = this.#connect().catch((err) => {
        this.connecting = null;
        throw err;
      });
    }
    return this.connecting;
  }

  async #connect() {
    const bytes = await (await fetch(this.wasmUrl)).arrayBuffer();
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const core = instance.exports;
    this.core = core;
    this.mem = () => new Uint8Array(core.memory.buffer);
    this.in = core.waf_alloc(SCRATCH);
    this.out = core.waf_alloc(SCRATCH);
    this.handle = core.waf_client_new_flags(64, 262_144, 8_388_608, 65_536, 0, 0, clientFlags(this.options.carrier));
    if (!this.handle) throw new Error("waf_client_new_flags returned 0");

    this.transport = await openTransport({
      relayUrl: this.relayUrl,
      carrier: this.options.carrier,
      wtUrl: this.options.wtUrl,
      wtHash: this.options.wtHash,
      onBytes: (bytes) => this.#onMessage(bytes),
      onClose: () => {
        this.closed = true;
        this.#notifyAll();
      },
      onError: (err) => {
        this.error = err;
        this.#notifyAll();
      },
    });
    this.#pump();
    await this.#waitUntil(() => core.waf_ready(this.handle) === 1, "handshake with the relay");
  }

  #pump() {
    if (!this.core || !this.transport) return;
    for (;;) {
      const n = this.core.waf_take_output(this.handle, this.out, SCRATCH);
      if (n <= 0) break;
      this.transport.send(this.mem().slice(this.out, this.out + n));
    }
  }

  #onMessage(bytes) {
    for (let off = 0; off < bytes.length; off += SCRATCH) {
      const piece = bytes.subarray(off, Math.min(off + SCRATCH, bytes.length));
      this.mem().set(piece, this.in);
      const r = this.core.waf_on_bytes(this.handle, this.in, piece.length);
      if (r !== 0) {
        this.error = new Error(`waf_on_bytes: ${r}`);
        this.closed = true;
      }
    }
    this.#pump();
    this.#dispatch();
    this.#notifyAll();
  }

  #dispatch() {
    for (;;) {
      const n = this.core.waf_poll(this.handle, this.out, 4096);
      if (n <= 0) break;
      const view = new DataView(this.core.memory.buffer);
      for (let i = 0; i < n; i++) {
        const id = view.getUint32(this.out + i * 4, true);
        const set = this.streamWaiters.get(id);
        if (set) for (const wake of [...set]) wake();
      }
    }
  }

  #waitUntil(test, what) {
    return new Promise((resolve, reject) => {
      const check = () => {
        if (test()) {
          this.anyWaiters.delete(check);
          resolve();
          return true;
        }
        if (this.closed || this.error) {
          this.anyWaiters.delete(check);
          reject(this.error ?? new Error(`carrier closed waiting for ${what}`));
          return true;
        }
        return false;
      };
      if (!check()) this.anyWaiters.add(check);
    });
  }

  #waitAny() {
    return new Promise((resolve) => {
      const wake = () => {
        this.anyWaiters.delete(wake);
        resolve();
      };
      this.anyWaiters.add(wake);
    });
  }

  #notifyAll() {
    for (const wake of [...this.anyWaiters]) wake();
  }

  open(host, port) {
    const hostBytes = new TextEncoder().encode(host);
    this.mem().set(hostBytes, this.in);
    const id = this.core.waf_open(this.handle, this.in, hostBytes.length, port);
    if (id < 0) throw new Error(`waf_open: ${id}`);
    this.#pump();
    return id;
  }

  async write(stream, bytes) {
    let off = 0;
    while (off < bytes.length) {
      if (this.closed) throw this.error ?? new Error("carrier closed");
      const chunk = bytes.subarray(off, Math.min(off + SCRATCH, bytes.length));
      this.mem().set(chunk, this.in);
      const n = this.core.waf_write(this.handle, stream, this.in, chunk.length);
      if (n < 0) throw new Error(`waf_write: ${n}`);
      if (n === 0 || n === WOULD_BLOCK) {
        await this.#waitAny();
        continue;
      }
      off += n;
      this.#pump();
    }
  }

  /** Resolves with the next bytes from the stream, or an empty array at EOF. */
  async read(stream, max = 65_536) {
    for (;;) {
      if (this.closed) throw this.error ?? new Error("carrier closed");
      const n = this.core.waf_read(this.handle, stream, this.out, Math.min(max, SCRATCH));
      if (n > 0) {
        const bytes = this.mem().slice(this.out, this.out + n);
        this.#pump();
        return bytes;
      }
      if (n === 0) return new Uint8Array(0);
      if (n !== WOULD_BLOCK) throw new Error(`waf_read: ${n}`);
      await new Promise((resolve) => {
        const wake = () => {
          this.streamWaiters.get(stream)?.delete(wake);
          this.anyWaiters.delete(wake);
          resolve();
        };
        let set = this.streamWaiters.get(stream);
        if (!set) {
          set = new Set();
          this.streamWaiters.set(stream, set);
        }
        set.add(wake);
        this.anyWaiters.add(wake);
      });
    }
  }

  closeStream(stream) {
    try {
      this.core.waf_fin(this.handle, stream);
      this.#pump();
    } catch {
      // The session is gone; the stream went with it.
    }
  }

  /**
   * What the peer said when it ended a stream, or the carrier for `stream = 0`:
   * `{ code, reason }`, or null when it said nothing (`waf_peer_error`, the ABI
   * record behind a closed stream).
   */
  peerError(stream = 0) {
    const cap = 512;
    const at = this.core.waf_alloc(cap);
    try {
      const n = this.core.waf_peer_error(this.handle, stream, at, cap);
      if (n <= 0) return null;
      const view = new DataView(this.core.memory.buffer);
      const len = view.getUint16(at + 6, true);
      return {
        code: view.getUint16(at, true),
        reason: new TextDecoder().decode(this.mem().subarray(at + 8, at + 8 + len)),
      };
    } finally {
      this.core.waf_dealloc(at, cap);
    }
  }
}
