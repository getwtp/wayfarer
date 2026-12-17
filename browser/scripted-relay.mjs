// A scripted WTP relay, for tests that need the wire without a socket.
//
// `browser/wtp.js` reaches its transport through `openTransport`, which builds
// a `WebSocket` from the global scope. A test can therefore put a whole relay in
// front of the host by replacing that global: what the host sends arrives as
// `send`, and what the relay answers is delivered as a message event. No port,
// no process, no browser — and nothing about the client under test is faked,
// because the core is still the pinned `wtp.wasm` behind the same ABI.
//
// The relay is the smallest thing that is still a relay: it settles a `HELLO`,
// opens one stream per `CONNECT`, and writes the payload within the credit the
// client granted — the stream window is the relay's own ledger, so a client that
// never grants the credit it owes after a seam stalls it exactly as posthouse
// would. On `RESUME` it answers `RESUMED` with the offset it reached and charges
// the bytes the client has not released with `WINDOW` against the fresh window,
// which is draft 02 §7.4's rule and the one posthouse 0.1.5 implements: what the
// stream holds after `RESUMED` is its total, never a second window behind the
// spent one.

import { PREFACE, frameAt, writeVarint } from "./frames.js";

export const FRAME = { HELLO: 0x01, CONNECT: 0x02, DATA: 0x03, WINDOW: 0x04, FIN: 0x05, RESUME: 0x0f, RESUMED: 0x10 };
const CAP = { CARRIER: 0x01, PRIORITY: 0x03, SESSION_RESUME: 0x06, STREAM_RESUME: 0x07 };
const CARRIER_WS = 1;
/**
 * §8.4's token chain: the relay issues one on the first `HELLO` response and a
 * recovery carrier has to present it, so a test can tell a resume from a fresh
 * session by the token alone.
 */
export const SESSION_TOKEN = Uint8Array.of(0xa7, 0x11, 0xfe, 0x02);

/** §4.1's `HELLO`, version 2, offering both resume capabilities (§3.5). */
export function hello({ maxStreams, streamWindow, sessionWindow, session }) {
  // §3.5: the session-scoped entries have to agree with the client's offer, so
  // this answers what a client asks for — weight theory accepted (`1`) and both
  // resume capabilities — and nothing it did not offer.
  const entries = [
    [CAP.CARRIER, [CARRIER_WS]],
    [CAP.PRIORITY, [1]],
    [CAP.SESSION_RESUME, []],
    [CAP.STREAM_RESUME, []],
  ].map(([id, value]) => Uint8Array.of(id, 0, value.length, ...value));
  const capsList = new Uint8Array(entries.reduce((n, e) => n + e.length, 0));
  let at = 0;
  for (const entry of entries) {
    capsList.set(entry, at);
    at += entry.length;
  }
  const body = [
    0x02, 0x00, // version 2
    session.length, ...session,
    0x00, 0x00, // no credential
    ...u32(maxStreams), ...u32(streamWindow), ...u32(sessionWindow), ...u32(65_536),
    0x00, 0x00, // no datagrams
    ...varint(capsList.length), ...capsList,
  ];
  return frame(FRAME.HELLO, 0, 0, Uint8Array.from(body));
}

/** §7.3's `RESUMED`: one entry per stream the relay still holds. */
export function resumed(entries) {
  const out = [...varint(entries.length)];
  for (const e of entries) {
    out.push(...varint(e.stream), ...varint(e.recv), ...varint(e.sent), e.flags, e.code & 0xff, (e.code >>> 8) & 0xff);
  }
  return frame(FRAME.RESUMED, 0, 0, Uint8Array.from(out));
}

function frame(type, flags, stream, payload = new Uint8Array(0)) {
  const head = Uint8Array.of(type, flags, ...varint(stream), ...varint(payload.length));
  const out = new Uint8Array(head.length + payload.length);
  out.set(head, 0);
  out.set(payload, head.length);
  return out;
}

function u32(value) {
  return [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff];
}

function varint(value) {
  return [...writeVarint(value)];
}

/** The session token a client presents in its `HELLO`, so a test can read it. */
function offeredToken(payload) {
  const length = payload[2];
  return payload.slice(3, 3 + length);
}

/**
 * The relay. `payload` is what the origin serves; every chunk of it goes out
 * only against credit the client has granted, so the window is a real ledger.
 */
export class ScriptedRelay {
  constructor(payload, { chunk = 16_384, streamWindow = 262_144, sessionWindow = 8_388_608 } = {}) {
    this.payload = payload;
    this.chunk = chunk;
    this.streamWindow = streamWindow;
    this.freshWindow = streamWindow;
    this.sessionWindow = sessionWindow;
    this.sockets = [];
    /** Frames the client sent, per carrier, with a `WINDOW`'s increment decoded. */
    this.received = [];
    /** Bytes the client released with `WINDOW`; what §7.4 charges on a resume. */
    this.released = 0;
    this.sent = 0;
    this.ended = false;
    this.stream = 0;
  }

  /** The `WebSocket` a host sees while a test runs. */
  socket() {
    const relay = this;
    return class ScriptedSocket {
      static OPEN = 1;
      static CLOSED = 3;

      constructor() {
        this.index = relay.sockets.length;
        this.readyState = 0;
        this.binaryType = "arraybuffer";
        this.listeners = new Map();
        this.partial = new Uint8Array(0);
        relay.sockets.push(this);
        queueMicrotask(() => {
          if (this.readyState !== 0) return;
          this.readyState = 1;
          this.#emit("open", {});
        });
      }

      addEventListener(type, fn, options) {
        const list = this.listeners.get(type) ?? [];
        list.push({ fn, once: Boolean(options?.once) });
        this.listeners.set(type, list);
      }

      removeEventListener(type, fn) {
        this.listeners.set(type, (this.listeners.get(type) ?? []).filter((l) => l.fn !== fn));
      }

      send(bytes) {
        if (this.readyState === 1) relay.#receive(this, new Uint8Array(bytes));
      }

      close() {
        this.drop();
      }

      // A socket is asynchronous: what the relay writes is never handed back to
      // the host inside the host's own call into the core.
      deliver(bytes) {
        const data = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        queueMicrotask(() => {
          if (this.readyState === 1) this.#emit("message", { data });
        });
      }

      /** The carrier is cut from outside: no close frame either side asked for. */
      drop() {
        if (this.readyState === 3) return;
        this.readyState = 3;
        this.#emit("close", {});
      }

      #emit(type, event) {
        for (const { fn, once } of [...(this.listeners.get(type) ?? [])]) {
          if (once) this.removeEventListener(type, fn);
          fn(event);
        }
      }
    };
  }

  /** §7's real loss: the carrier is destroyed, and the client learns it as a host does. */
  drop(index = 0) {
    this.sockets[index]?.drop();
  }

  /** Frames one carrier received from the client. */
  framesOn(index) {
    return this.received.filter((f) => f.carrier === index);
  }

  /** Credit the client granted on one carrier, in total. */
  grantedOn(index) {
    return this.framesOn(index)
      .filter((f) => f.type === FRAME.WINDOW)
      .reduce((n, f) => n + f.value, 0);
  }

  #greet(socket) {
    // The preface is the first thing on a carrier in either direction, and the
    // core refuses a peer that skips it.
    const greeting = hello({
      maxStreams: 256,
      streamWindow: this.streamWindow,
      sessionWindow: this.sessionWindow,
      session: SESSION_TOKEN,
    });
    const out = new Uint8Array(PREFACE.length + greeting.length);
    out.set(PREFACE, 0);
    out.set(greeting, PREFACE.length);
    socket.deliver(out);
  }

  #receive(socket, bytes) {
    const joined = new Uint8Array(socket.partial.length + bytes.length);
    joined.set(socket.partial, 0);
    joined.set(bytes, socket.partial.length);
    let at = 0;
    if (joined.length >= PREFACE.length && PREFACE.every((b, i) => joined[i] === b)) at = PREFACE.length;
    for (;;) {
      const parsed = frameAt(joined, at);
      if (!parsed) break;
      at = parsed.end;
      const body = joined.slice(parsed.payload, parsed.end);
      const value = parsed.type === FRAME.WINDOW ? new DataView(body.buffer).getUint32(0, true) : undefined;
      this.received.push({ carrier: socket.index, type: parsed.type, stream: parsed.stream, payload: body, value });
      this.#frame(socket, parsed, body, value);
    }
    socket.partial = joined.slice(at);
  }

  #frame(socket, parsed, body, value) {
    switch (parsed.type) {
      case FRAME.HELLO:
        socket.token = offeredToken(body);
        this.#greet(socket);
        return;
      case FRAME.CONNECT:
        this.stream = parsed.stream;
        this.#write(socket);
        return;
      case FRAME.WINDOW:
        if (parsed.stream === 0) {
          this.sessionWindow += value;
        } else {
          this.released += value;
          this.streamWindow += value;
        }
        this.#write(socket);
        return;
      case FRAME.RESUME:
        // §7.4: what the stream holds after `RESUMED` is its total window, with
        // the bytes it handed to a dead carrier and the client has not released
        // charged against it. Charging is what a relay that reads the fresh
        // window as a second one gets wrong, and the client refuses that overrun.
        this.streamWindow = Math.max(0, this.freshWindow - (this.sent - this.released));
        socket.deliver(resumed([{ stream: this.stream, recv: 0, sent: this.sent, flags: 0, code: 0 }]));
        this.#write(socket);
        return;
      default:
        return;
    }
  }

  /** Writes what the credit allows, then the end behind it. */
  #write(socket) {
    while (this.sent < this.payload.length && this.streamWindow > 0 && this.sessionWindow > 0) {
      const take = Math.min(this.chunk, this.streamWindow, this.sessionWindow, this.payload.length - this.sent);
      const chunk = this.payload.subarray(this.sent, this.sent + take);
      this.streamWindow -= take;
      this.sessionWindow -= take;
      this.sent += take;
      socket.deliver(frame(FRAME.DATA, 0, this.stream, chunk));
    }
    if (this.sent === this.payload.length && !this.ended) {
      this.ended = true;
      socket.deliver(frame(FRAME.FIN, 0, this.stream));
    }
  }
}
