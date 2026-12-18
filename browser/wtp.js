// The browser's JS face over the translator.
//
// One WTP client in WASM, one stream per HTTP request, and the carriers the host
// can serve it on: the built-in WebSocket by default, WebTransport when the page
// asks for it, and, when the session asked for resumption, a carrier attached
// after the first one is lost (draft 02 §7). Nothing here knows what a frame
// means: the C ABI (`waf_*`) is the whole interface, exactly as it is for the C
// client in `c/`. What the host does read of the wire is the frame header and a
// `HELLO`'s capability list (`frames.js`), because those are the host's own
// decisions: which carrier a frame goes on, and whether the session may resume.

import { PREFACE, frameAt, readHello, readResumed } from "./frames.js";
import { openTransport } from "./transport.js";

const SCRATCH = 1 << 20;
const WOULD_BLOCK = -11;
/** One `waf_take_closed` record: the stream id, then the code that closed it. */
const CLOSED_RECORD = 6;

function concat(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/** The WTP codes an ABI call can come back with, for a message a person can read. */
const CODES = {
  1: "PROTOCOL_VIOLATION",
  2: "UNSUPPORTED_VERSION",
  3: "FLOW_CONTROL_ERROR",
  4: "FRAME_TOO_LARGE",
  5: "STREAM_LIMIT",
  6: "INVALID_STREAM",
  7: "INTERNAL",
  8: "NO_COMMON_CAPABILITY",
};

function wtpError(what, code) {
  const name = CODES[-code];
  return new Error(name ? `${what}: ${code} (${name})` : `${what}: ${code}`);
}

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

/** The waf_client_new_flags bit FLAG_RESUME: offer `session-resume` and
 * `stream-resume` (§3.5), which is what lets a carrier this host attaches after
 * a loss send `RESUME`. */
const FLAG_RESUME = 0x4;

/** The `waf_attach` bit ATTACH_RESUME: the carrier is a recovery, not extra
 * capacity (draft 02 §7.1). */
const ATTACH_RESUME = 0x1;

/** The waf_client_new_flags bit FLAG_PRIMARY_RESUME: the *first* carrier is the
 * recovery one, so its `RESUME` is the first frame after the relay's `HELLO` on
 * the connection the client was created with. This is the shape a host that is
 * picking a session up has — one transport, a token from someone else, and a
 * stream id it never opened — and §7.1 asks nothing more of a recovery carrier
 * than that ordering. It implies FLAG_RESUME. */
const FLAG_PRIMARY_RESUME = 0x8;

/** §3.5.1's capability ids the host reads back out of a `HELLO` response. */
const CAP_SESSION_RESUME = 0x06;
const CAP_STREAM_RESUME = 0x07;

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
export function clientFlags(carrier, { datagrams = false, resume = false, primaryResume = false } = {}) {
  const bits = carrier === "webtransport" ? (datagrams ? FLAG_DATAGRAMS : FLAG_WEBTRANSPORT) : 0;
  let flags = resume || primaryResume ? bits | FLAG_RESUME : bits;
  if (primaryResume) flags |= FLAG_PRIMARY_RESUME;
  return flags;
}

// --- breadcrumbs -------------------------------------------------------------
//
// A worker whose thread has stopped cannot be paused and cannot be evaluated, so
// the only way to name the call that never returned is to have written it down
// before it was entered. With `crumbs` on, every wasm ABI call records its entry
// and its exit in a small ring; a blocked thread stops recording, and the last
// entry with no exit beside it is the call under suspicion.
//
// Off by default and off with no cost: without the option the ABI is bound
// directly and no ring, timer or wrapper exists. The switch is read from the
// worker's own script URL by `sw.js` — the same trust boundary as the sandbox
// stand-down — so a page cannot turn it on and cannot see it either.

export const crumbs = { ring: new Array(64).fill(null), at: 0, seq: 0, inside: null, since: 0 };

function note(entry) {
  crumbs.seq += 1;
  crumbs.ring[crumbs.at] = { seq: crumbs.seq, ...entry, at: Date.now() };
  crumbs.at = (crumbs.at + 1) % crumbs.ring.length;
}

/**
 * The ABI with a breadcrumb before and after each call.
 *
 * A plain object rather than a `Proxy`: a wasm module's exports are read-only,
 * non-configurable data properties, and a proxy that answers a `get` with
 * anything but the property's own value throws. Everything that is not an ABI
 * call — `memory` above all — is carried over by reference.
 */
function crumbed(core) {
  const wrapped = {};
  for (const key of Object.keys(core)) {
    const value = core[key];
    if (typeof value !== "function" || !/^(waf|rwa|wts)_/.test(key)) {
      wrapped[key] = value;
      continue;
    }
    wrapped[key] = (...args) => {
      crumbs.inside = key;
      crumbs.since = Date.now();
      note({ enter: key });
      try {
        return value.apply(core, args);
      } finally {
        crumbs.inside = null;
        note({ exit: key, ms: Date.now() - crumbs.since });
      }
    };
  }
  return wrapped;
}

/** Posts the ring to every window this worker can see, once a second. */
function startCrumbs(scope) {
  if (!scope?.clients || globalThis.__crumbsPosted) return;
  globalThis.__crumbsPosted = true;
  setInterval(() => {
    scope.clients.matchAll({ includeUncontrolled: true, type: "window" }).then((clients) => {
      for (const client of clients) {
        client.postMessage({
          type: "crumbs",
          inside: crumbs.inside,
          sinceMs: crumbs.inside ? Date.now() - crumbs.since : 0,
          seq: crumbs.seq,
          ring: crumbs.ring.filter(Boolean).slice(-64),
        });
      }
    }).catch(() => {});
  }, 1000);
}

export class RelaySession {
  /** `options.carrier` is `"websocket"` (default) or `"webtransport"`;
   * `options.datagrams` says this session will open UDP associations, which is
   * what offers carrier `4` (see `clientFlags`); `options.sessionToken` is the
   * chain token another host handed over — the one a relay joins a session by,
   * which is how a session is picked up on another machine — and
   * `options.token` is the credential's own field; `options.primaryResume` makes
   * this session's first
   * carrier the recovery one; `options.adopt` is the list of streams
   * (`{ stream, recv, sent, flags }`) this host takes over from that token, and
   * it is applied before any byte of the relay's `HELLO` is read — `RESUME` is
   * composed the moment that `HELLO` arrives (§7.1). */
  constructor(relayUrl, wasmUrl = "/wtp.wasm", options = {}) {
    this.relayUrl = relayUrl;
    this.wasmUrl = wasmUrl;
    this.options = options;
    this.connecting = null;
    this.closed = false;
    this.error = null;
    this.streamWaiters = new Map();
    this.anyWaiters = new Set();
    /** carrier id -> its transport. `0` is the primary, the connection this
     * session was created with (§8.2). */
    this.carriers = new Map();
    /** Carrier ids the host has lost, in the order it learned of them. */
    this.lost = [];
    /** What the relay's `HELLO` said per carrier: `{ version, caps }`, cap ids
     * in `caps`. Absent until that carrier's `HELLO` has been read. */
    this.relayHello = new Map();
    /** Frames this host put on, or took off, a carrier: `{ carrier, dir, type,
     * stream, length }`. Headers only, never a body. */
    this.wire = [];
    this.scan = new Map();
    /** Streams the core has closed: id -> code. Learned by reading, not asked
     * for — nothing in the ABI lists the streams a session still holds. */
    this.closedStreams = new Map();
    /** Where the session is, as a name a page can show: `"new"`, `"loading"`,
     * `"handshake"`, `"ready"`, `"carrier-lost"`, `"attaching"`,
     * `"resumed"`, `"failed"`, `"closed"`. A failure keeps its phase in
     * `error.phase`, so a host shows one named step instead of a dead tab. */
    this.phase = "new";
    /** What the relay answered on each recovery carrier: `{ streams }` from
     * §7.3's `RESUMED`, read for display only — the core applied it already. */
    this.resumed = new Map();
    /** Called with the carrier id a recovery resumed, and with `(id, error)`
     * when a phase failed. Optional. */
    this.onresumed = null;
    this.onphase = null;
  }

  #phase(name) {
    this.phase = name;
    this.onphase?.(name);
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
    this.#phase("loading");
    const bytes = await (await fetch(this.wasmUrl)).arrayBuffer();
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const core = instance.exports;
    // Zero cost when the option is off: the exports are bound directly.
    this.core = this.options.crumbs ? crumbed(core) : core;
    if (this.options.crumbs) {
      this.crumbRing = crumbs;
      startCrumbs(globalThis.self);
    }
    this.mem = () => new Uint8Array(core.memory.buffer);
    this.in = core.waf_alloc(SCRATCH);
    this.out = core.waf_alloc(SCRATCH);
    // §8.4 and §8.1 put two different tokens in one `HELLO`: `session` is the
    // chain token a relay joins an existing session by, `token` is the credential
    // it authenticates. A host handed a session has the first, so it needs the
    // constructor that can say both — `waf_client_new_flags` only carries the
    // credential, and a client built with that alone joins nothing.
    const sessionToken = this.options.sessionToken ? Uint8Array.from(this.options.sessionToken) : null;
    const token = this.options.token ? Uint8Array.from(this.options.token) : null;
    const put = (bytes) => {
      if (!bytes?.length) return 0;
      const ptr = core.waf_alloc(bytes.length);
      this.mem().set(bytes, ptr);
      return ptr;
    };
    const sessionPtr = put(sessionToken);
    const tokenPtr = put(token);
    if (sessionToken?.length) {
      if (typeof core.waf_client_new_session !== "function") {
        throw new Error("this wtp.wasm has no waf_client_new_session: pin v1.11.0 or newer");
      }
      this.handle = core.waf_client_new_session(
        64,
        262_144,
        8_388_608,
        65_536,
        sessionPtr,
        sessionToken.length,
        tokenPtr,
        token?.length ?? 0,
        clientFlags(this.options.carrier, this.options),
      );
    } else {
      this.handle = core.waf_client_new_flags(64, 262_144, 8_388_608, 65_536, tokenPtr, token?.length ?? 0, clientFlags(this.options.carrier, this.options));
    }
    if (sessionPtr) core.waf_dealloc(sessionPtr, sessionToken.length);
    if (tokenPtr) core.waf_dealloc(tokenPtr, token.length);
    if (!this.handle) throw new Error("the client could not be created from those arguments");
    // §7.6: adopted before the relay's `HELLO` is read, because that is when the
    // core composes `RESUME`.
    if (this.options.adopt?.length) this.#adopt(0, this.options.adopt);

    const transport = await openTransport({
      relayUrl: this.relayUrl,
      carrier: this.options.carrier,
      wtUrl: this.options.wtUrl,
      wtHash: this.options.wtHash,
      onBytes: (bytes) => this.#onMessage(0, bytes),
      onClose: () => this.#carrierGone(0),
      onError: (err) => this.#carrierError(0, err),
    });
    this.transport = transport;
    this.carriers.set(0, transport);
    this.#pump();
    this.#phase("handshake");
    await this.#waitUntil(() => core.waf_ready(this.handle) === 1, "handshake with the relay");
    this.#phase("ready");
  }

  /**
   * Attaches a carrier to this session (§7.1). `resume` makes it a recovery:
   * the core presents the token its last `HELLO` response issued and sends
   * `RESUME` once the relay's `HELLO` confirms `stream-resume`. Without it the
   * carrier only adds capacity and fences nothing (§7.5).
   *
   * Resolves with the carrier id once its `HELLO` has been answered. On a
   * recovery, writes are held by the core until `RESUMED` arrives; `read()`
   * resumes at the offset the relay reports.
   */
  async reattach({ resume = true, adopt = [] } = {}) {
    if (!this.core) throw new Error("reattach before the first carrier");
    this.#phase("attaching");
    const held = { id: null, early: [] };
    const transport = await openTransport({
      relayUrl: this.relayUrl,
      carrier: this.options.carrier,
      wtUrl: this.options.wtUrl,
      wtHash: this.options.wtHash,
      onBytes: (bytes) => {
        if (held.id === null) held.early.push(bytes);
        else this.#onMessage(held.id, bytes);
      },
      onClose: () => {
        if (held.id === null) this.#carrierError(-1, new Error("the carrier closed before it attached"));
        else this.#carrierGone(held.id);
      },
      onError: (err) => {
        if (held.id === null) this.#carrierError(-1, err);
        else this.#carrierError(held.id, err);
      },
    });
    const id = this.core.waf_attach(this.handle, resume ? ATTACH_RESUME : 0);
    if (id < 0) {
      transport.close();
      throw new Error(`waf_attach: ${id}`);
    }
    // §7.6: the streams this host is taking over are adopted on the carrier that
    // will name them, before its `HELLO` is fed — `RESUME` is composed the
    // moment that `HELLO` arrives.
    if (adopt.length) {
      try {
        this.#adopt(id, adopt);
      } catch (err) {
        this.core.waf_close_carrier(this.handle, id);
        transport.close();
        throw err;
      }
    }
    held.id = id;
    this.carriers.set(id, transport);
    this.#pump(id);
    for (const bytes of held.early) this.#onMessage(id, bytes);
    await this.#waitUntil(() => this.core.waf_carrier_ready(this.handle, id) === 1, "the attach handshake");
    if (resume && this.awaitingResumed(id)) this.#phase("awaiting-resumed");
    return id;
  }

  /** 1 while a recovery carrier waits for `RESUMED`: nothing may be opened on
   * it before then (§7.1). */
  awaitingResumed(carrier) {
    return this.core ? this.core.waf_carrier_awaiting_resumed(this.handle, carrier) === 1 : false;
  }

  /** The capability ids the relay's `HELLO` on `carrier` settled, or null. */
  relayCaps(carrier = 0) {
    return this.relayHello.get(carrier)?.caps ?? null;
  }

  /** §3.5: both halves must have advertised both capabilities for `RESUME` to
   * be legal, so this is the question a host asks before it counts on a resume. */
  canResume(carrier = 0) {
    const caps = this.relayCaps(carrier);
    if (!caps) return false;
    return caps.includes(CAP_SESSION_RESUME) && caps.includes(CAP_STREAM_RESUME);
  }

  /**
   * §7.6: adopts streams this host never held, on `carrier`, so the `RESUME`
   * that carrier sends names them. Each entry is `{ stream, recv, sent, flags }`
   * — the departing host's numbers, unverified here because only `RESUMED` can
   * confirm them (§7.3). A refusal is thrown with its code, not swallowed: an
   * adopted stream that cannot be named is a handoff that must not look like a
   * transfer.
   */
  #adopt(carrier, list) {
    if (typeof this.core.waf_resume_adopt !== "function") {
      throw new Error("this wtp.wasm has no waf_resume_adopt: pin v1.11.0 or newer");
    }
    for (const s of list) {
      const r = this.core.waf_resume_adopt(this.handle, carrier, s.stream, s.recv, s.sent, s.flags ?? 0);
      if (r !== 0) throw wtpError(`waf_resume_adopt(stream ${s.stream})`, r);
    }
  }

  /**
   * §8.4: the token the next carrier of this session would present, copied and
   * not spent. This is what a page shows to whoever is picking the session up;
   * an empty array means the session has no chain yet.
   */
  sessionToken() {
    if (typeof this.core?.waf_session_token !== "function") {
      throw new Error("this wtp.wasm has no waf_session_token: pin v1.11.0 or newer");
    }
    const len = this.core.waf_session_token(this.handle, 0, 0);
    if (len <= 0) return new Uint8Array(0);
    const ptr = this.core.waf_alloc(len);
    const n = this.core.waf_session_token(this.handle, ptr, len);
    const token = this.mem().slice(ptr, ptr + n);
    this.core.waf_dealloc(ptr, len);
    return token;
  }

  /**
   * §7.2: `{ sent, recv }` for a stream this session still holds, or `null` for
   * an id it does not. These are the numbers a handoff carries, and they are the
   * core's rather than a page's own count.
   */
  streamOffsets(stream) {
    if (typeof this.core?.waf_stream_offsets !== "function") {
      throw new Error("this wtp.wasm has no waf_stream_offsets: pin v1.11.0 or newer");
    }
    const ptr = this.core.waf_alloc(8);
    const r = this.core.waf_stream_offsets(this.handle, stream, ptr);
    if (r !== 0) {
      this.core.waf_dealloc(ptr, 8);
      return null;
    }
    const view = new DataView(this.core.memory.buffer);
    const out = { sent: view.getUint32(ptr, true), recv: view.getUint32(ptr + 4, true) };
    this.core.waf_dealloc(ptr, 8);
    return out;
  }

  /**
   * Sends whatever the core queued: one carrier's output, or — with no carrier
   * named — every carrier this host still holds.
   *
   * The core queues a frame on the carrier its stream is pinned to, not on the
   * primary: the credit a read grants, the `WINDOW` a resumed stream owes, and
   * every frame a host starts on a carrier it attached go to that carrier alone
   * (§8.3, §002). A host that drains only the primary takes those frames off the
   * wire; after a resume they are the credit the relay is waiting for, and
   * nothing is left to arrive that would pump the right carrier.
   */
  #pump(carrier) {
    if (!this.core) return;
    for (const id of carrier === undefined ? [...this.carriers.keys()] : [carrier]) {
      const transport = this.carriers.get(id);
      if (!transport) continue;
      for (;;) {
        const n = this.core.waf_take_carrier_output(this.handle, id, this.out, SCRATCH);
        if (n <= 0) break;
        const bytes = this.mem().slice(this.out, this.out + n);
        this.#scan(id, "out", bytes);
        transport.send(bytes);
      }
    }
  }

  #onMessage(carrier, bytes) {
    this.#scan(carrier, "in", bytes);
    for (let off = 0; off < bytes.length; off += SCRATCH) {
      const piece = bytes.subarray(off, Math.min(off + SCRATCH, bytes.length));
      this.mem().set(piece, this.in);
      let r;
      try {
        r =
          carrier === 0
            ? this.core.waf_on_bytes(this.handle, this.in, piece.length)
            : this.core.waf_on_carrier_bytes(this.handle, carrier, this.in, piece.length);
      } catch (err) {
        // The core traps on a frame it cannot parse — a hostile relay's, or a
        // bug's. The tab keeps its life: the session stops, named for the step
        // it was on, rather than the page dying with the module.
        this.#fail("wire", err);
        return;
      }
      if (r !== 0) {
        this.#fail("wire", wtpError("waf_on_bytes", r));
        return;
      }
    }
    this.#pump(carrier);
    this.#dispatch();
    this.#notifyAll();
  }

  /** Ends the session at a named phase, once. */
  #fail(phase, err) {
    const error = err instanceof Error ? err : new Error(String(err));
    error.phase = phase;
    this.error = error;
    this.closed = true;
    this.#phase("failed");
    this.#notifyAll();
  }

  /**
   * The carrier's transport is gone. A session that offered resumption keeps its
   * streams and waits for a carrier (§7.3, §7.6); one that did not is over, as
   * it always was.
   */
  #carrierGone(carrier) {
    if (this.closed) return;
    if (this.core && this.options.resume && carrier >= 0) {
      this.core.waf_close_carrier(this.handle, carrier);
      this.carriers.delete(carrier);
      if (!this.lost.includes(carrier)) this.lost.push(carrier);
      if (this.carriers.size === 0) this.#phase("carrier-lost");
      this.#notifyAll();
      return;
    }
    this.closed = true;
    this.#phase("closed");
    this.#notifyAll();
  }

  #carrierError(carrier, err) {
    if (this.core && this.options.resume && carrier >= 0) {
      this.#carrierGone(carrier);
      return;
    }
    this.#fail("carrier", err);
  }

  /**
   * Reads frame headers off a carrier, and a `HELLO`'s capability list with
   * them. This is the host's own bookkeeping: which frames it has sent on what,
   * and what the relay agreed to. Bodies are left to the core.
   */
  #scan(carrier, dir, bytes) {
    const key = `${carrier}:${dir}`;
    const pending = this.scan.get(key);
    let buf = pending && pending.length ? concat(pending, bytes) : bytes;
    let at = 0;
    if (buf.length >= PREFACE.length && PREFACE.every((b, i) => buf[i] === b)) at = PREFACE.length;
    for (;;) {
      const frame = frameAt(buf, at);
      if (!frame) break;
      this.wire.push({ carrier, dir, type: frame.type, stream: frame.stream, length: frame.end - frame.payload });
      if (frame.type === 0x01 && dir === "in") {
        try {
          const hello = readHello(buf.subarray(at, frame.end), { encoding: "settled" });
          this.relayHello.set(carrier, { version: hello.version, caps: hello.entries.map((e) => e.id) });
        } catch {
          // A HELLO this host cannot read is the core's to refuse, not ours.
        }
      }
      if (frame.type === 0x10 && dir === "in") {
        // §7.3's answer, kept for the page to show. The core applied it before
        // this line ran: nothing here decides what is resumed.
        try {
          const resumed = readResumed(buf.subarray(at, frame.end));
          if (resumed) {
            this.resumed.set(carrier, resumed);
            this.#phase("resumed");
            this.onresumed?.(carrier, resumed);
          }
        } catch {
          // A malformed RESUMED is the core's to refuse.
        }
      }
      at = frame.end;
    }
    this.scan.set(key, buf.subarray(at));
  }

  #dispatch() {
    this.#takeClosed();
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

  /**
   * Streams the core has closed, with the code that closed them. A stream the
   * relay did not retain across a seam arrives here rather than as a frame the
   * host could have seen (§7.4), so this is how a survivor's end is learned:
   * `read()` answers from this table first.
   */
  #takeClosed() {
    if (!this.core.waf_take_closed) return;
    for (;;) {
      const n = this.core.waf_take_closed(this.handle, this.out, CLOSED_RECORD * 64);
      if (n <= 0) break;
      const view = new DataView(this.core.memory.buffer);
      for (let i = 0; i < n; i++) {
        const stream = view.getUint32(this.out + i * CLOSED_RECORD, true);
        const code = view.getUint16(this.out + i * CLOSED_RECORD + 4, true);
        this.closedStreams.set(stream, code);
        const set = this.streamWaiters.get(stream);
        if (set) for (const wake of [...set]) wake();
      }
    }
  }

  #waitUntil(test, what, ms = 10_000) {
    return new Promise((resolve, reject) => {
      const check = () => {
        if (test()) {
          this.anyWaiters.delete(check);
          clearTimeout(timer);
          resolve();
          return true;
        }
        if (this.closed || this.error) {
          this.anyWaiters.delete(check);
          clearTimeout(timer);
          reject(this.error ?? new Error(`carrier closed waiting for ${what}`));
          return true;
        }
        return false;
      };
      const timer = setTimeout(() => {
        this.anyWaiters.delete(check);
        const error = new Error(`timed out after ${ms} ms waiting for ${what}`);
        error.phase = what;
        reject(error);
      }, ms);
      if (check()) clearTimeout(timer);
      else this.anyWaiters.add(check);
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

  /**
   * The carrier a new stream goes on: the first one the session holds that is
   * not still waiting for `RESUMED` (§7.1 lets nothing be opened there).
   */
  openCarrier() {
    for (const id of this.carriers.keys()) if (!this.awaitingResumed(id)) return id;
    return 0;
  }

  open(host, port) {
    const hostBytes = new TextEncoder().encode(host);
    this.mem().set(hostBytes, this.in);
    const carrier = this.openCarrier();
    const id =
      carrier !== 0 && this.core.waf_open_on
        ? this.core.waf_open_on(this.handle, carrier, this.in, hostBytes.length, port)
        : this.core.waf_open(this.handle, this.in, hostBytes.length, port);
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
      // A stream the core has closed — a peer's `FIN` the read already gave
      // back, or a stream no carrier resumed — is an answer, not a wait.
      if (this.closedStreams.has(stream)) throw this.streamError(stream);
      await this.#waitStream(stream);
    }
  }

  /** The error for a stream the core closed: its code, and the peer's reason
   * when it gave one. */
  streamError(stream) {
    const code = this.closedStreams.get(stream) ?? 0;
    const reason = this.peerError(stream);
    const error = new Error(
      reason
        ? `stream ${stream} closed: ${code}${reason.reason ? ` (${reason.reason})` : ""}`
        : `stream ${stream} closed: ${code}`,
    );
    error.code = code;
    return error;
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
