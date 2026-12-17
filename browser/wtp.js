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

/** §11: the `max_datagram` this client advertises. The effective size is the
 * smaller of this and what the relay's `HELLO` accepts. */
export const MAX_DATAGRAM = 1200;

/** The waf_client_new_flags bit FLAG_WEBTRANSPORT: offer the WebTransport
 * carrier and stop there. No carrier `4`, no `datagram-reliability`, and
 * `max_datagram = 0` — a claim about the carrier alone, for a session that will
 * not open a UDP association. */
const FLAG_WEBTRANSPORT = 0x2;

/** The waf_client_new_flags bit FLAG_DATAGRAMS: the same carrier plus its
 * datagram channel (`4`, best effort), which is what a session that calls
 * `openUdp` needs. */
const FLAG_DATAGRAMS = 0x1;

/**
 * The flags word this host asks the core for. A WebTransport carrier is the one
 * that has the offer at all, so a WebSocket carrier asks for nothing.
 *
 * `datagrams` says this session will carry `DATAGRAM` frames: only
 * `browser/dns.js` does, and a session that never opens an association must not
 * advertise the channel — a channel offered is one the relay may route frames
 * to, and a host with nothing reading them loses them silently (§5.2). This is
 * translator#40's split: the carrier's bit and the channel's bit are separate
 * claims, and the host sets only the ones its own code honours.
 */
export function clientFlags(carrier, { datagrams = false } = {}) {
  if (carrier !== "webtransport") return 0;
  return datagrams ? FLAG_DATAGRAMS : FLAG_WEBTRANSPORT;
}

export class RelaySession {
  /** `options.carrier` is `"websocket"` (default) or `"webtransport"`;
   * `options.datagrams` says this session will open UDP associations, which is
   * what offers carrier `4` (see `clientFlags`). */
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
    this.handle = core.waf_client_new_flags(64, 262_144, 8_388_608, 65_536, 0, 0, clientFlags(this.options.carrier, this.options));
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

  /**
   * §6: one connected UDP association to `host:port`. Returns its stream id —
   * every datagram on it goes to that destination and nothing else.
   */
  openUdp(host, port) {
    const hostBytes = new TextEncoder().encode(host);
    this.mem().set(hostBytes, this.in);
    const id = this.core.waf_open_udp(this.handle, this.in, hostBytes.length, port);
    if (id < 0) throw new Error(`waf_open_udp: ${id}`);
    this.#pump();
    return id;
  }

  /** The payload size this association may send: §11.1's `min(peer, carrier)`. */
  datagramLimit() {
    const peer = this.transport?.peerMaxDatagram ?? 0;
    return peer > 0 ? Math.min(MAX_DATAGRAM, peer) : MAX_DATAGRAM;
  }

  /**
   * Sends one datagram (§5). One call is one boundary: nothing here splits a
   * message, and `sent: false` is §11.1's answer for one that does not fit, not
   * an error — WTP never promised a datagram it dropped (§5.2).
   */
  sendDatagram(stream, bytes) {
    const limit = this.datagramLimit();
    if (bytes.length > SCRATCH) return { sent: false, limit, length: bytes.length };
    this.mem().set(bytes, this.in);
    const n = this.core.waf_send_datagram(this.handle, stream, this.in, bytes.length);
    if (n < 0) throw new Error(`waf_send_datagram: ${n}`);
    this.#pump();
    return { sent: n === 1, limit, length: bytes.length };
  }

  /**
   * Resolves with the next datagram on an association, boundary intact. It asks
   * `waf_recv_datagram` directly rather than `waf_datagram_len` first, because a
   * zero-length datagram is a real datagram (§5.1) and its length reads as 0 —
   * the same number an empty queue gives. Here a non-negative return is one whole
   * datagram and `-11` is "none yet".
   */
  async recvDatagram(stream, cap = 65_536) {
    for (;;) {
      if (this.closed) throw this.error ?? new Error("carrier closed");
      const room = Math.min(Math.max(cap, MAX_DATAGRAM), SCRATCH);
      const n = this.core.waf_recv_datagram(this.handle, stream, this.out, room);
      if (n >= 0) {
        const bytes = this.mem().slice(this.out, this.out + n);
        this.#pump();
        return bytes;
      }
      if (n !== WOULD_BLOCK) throw new Error(`waf_recv_datagram: ${n}`);
      await this.#waitStream(stream);
    }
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
      await this.#waitStream(stream);
    }
  }

  /** Resolves at the next call to `#notifyAll`, having registered for `stream`. */
  #waitStream(stream) {
    return new Promise((resolve) => {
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
