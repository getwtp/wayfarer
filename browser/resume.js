// The page-side driver for the drop-and-resume gate.
//
// Not part of the proxy: `wtp.js` and the pinned `wtp.wasm` are the product, and
// this page exists so a test can hold one live session across a carrier loss —
// the carrier is cut from outside, from the middle of the path, so neither half
// sees a close it asked for.
//
// The gate reads the capability exchange and does not infer resumption from the
// fact that bytes arrived: what the client's own `HELLO` offers (read back out of
// the ABI), what the relay's `HELLO` settled on the primary and on the recovery
// carrier, the `RESUME` this host put on the recovery carrier, the `RESUMED` that
// answered it, and only then the bytes across the seam.

import { RelaySession, clientFlags } from "./wtp.js";
import { PREFACE, frameAt, readHello } from "./frames.js";

const CAP = { SESSION_RESUME: 0x06, STREAM_RESUME: 0x07 };
const FRAME = { HELLO: 0x01, WINDOW: 0x04, FIN: 0x05, RESET: 0x06, RESUME: 0x0f, RESUMED: 0x10 };
const NAMES = { 0x01: "HELLO", 0x04: "WINDOW", 0x05: "FIN", 0x06: "RESET", 0x0f: "RESUME", 0x10: "RESUMED" };

const DEADLINE_MS = 15_000;
/** Once every byte is in hand, the wait for the stream's end, on its own clock. */
const END_DEADLINE_MS = 5_000;
const SCRATCH = 64 * 1024;
const SIZE = 1 << 20;
const DROP_AFTER = 300_000;

let live = null;

const status = (text) => {
  const el = document.getElementById("status");
  if (el) el.textContent = text;
};

const named = (type) => NAMES[type] ?? `frame 0x${Number(type).toString(16)}`;

function withDeadline(promise, what, ms = DEADLINE_MS) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms waiting for ${what}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function until(test, what, ms = DEADLINE_MS) {
  const deadline = Date.now() + ms;
  while (!test()) {
    if (Date.now() > deadline) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** The deterministic megabyte both ends count: a resume cannot lose or repeat a byte. */
function payload() {
  return Uint8Array.from({ length: SIZE }, (_, i) => (i * 97 + 13) & 0xff);
}

function joined(chunks) {
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

function equal(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * Both halves of §3.5 for one `HELLO`'s capability list. A session that never
 * negotiated resumption finishes every transfer it is given, so the absence of
 * an error proves nothing; this is the assertion that can tell the two apart.
 */
function required(caps, what) {
  const list = caps ?? [];
  const missing = [];
  if (!list.includes(CAP.SESSION_RESUME)) missing.push("session-resume");
  if (!list.includes(CAP.STREAM_RESUME)) missing.push("stream-resume");
  if (missing.length > 0) {
    throw new Error(
      `negotiation: ${what} advertised caps [${list.join(",")}] — ${missing.join(" and ")} absent`,
    );
  }
  return list;
}

/**
 * The client's half of the exchange: what this host's own `HELLO` offers, read
 * from the pinned wasm with the flags `RelaySession` asks for, not taken on
 * trust from the transfer completing.
 */
async function offered() {
  const core = (await WebAssembly.instantiate(await (await fetch("/wtp.wasm")).arrayBuffer(), {}))
    .instance.exports;
  const flags = clientFlags("websocket", { resume: true });
  const handle = core.waf_client_new_flags(64, 262_144, 8_388_608, 65_536, 0, 0, flags);
  const out = core.waf_alloc(SCRATCH);
  try {
    const n = core.waf_take_output(handle, out, SCRATCH);
    const message = new Uint8Array(core.memory.buffer).slice(out, out + n);
    const frame = frameAt(message, PREFACE.length);
    if (!frame) throw new Error(`the core's HELLO is ${message.length} bytes and holds no frame`);
    const caps = readHello(message.subarray(frame.start, frame.end)).entries.map((entry) => entry.id);
    return { flags, caps: caps.filter((id) => id === CAP.SESSION_RESUME || id === CAP.STREAM_RESUME) };
  } finally {
    core.waf_client_free(handle);
    core.waf_dealloc(out, SCRATCH);
  }
}

/**
 * The first leg: handshake, negotiate, and read up to the drop point. Resolves
 * with how many bytes are in hand, so the test can cut the carrier from outside
 * with bytes still owed on both sides of the seam.
 */
async function start({ relay, host, port, dropAfter = DROP_AFTER }) {
  if (live) throw new Error("a run is already in progress");
  status("handshaking…");
  const session = new RelaySession(relay, "/wtp.wasm", { resume: true });
  await withDeadline(session.ready(), "the handshake with the relay");
  const caps = required(session.relayCaps(0), "the relay's HELLO on the primary carrier");
  const stream = session.open(host, port);
  const got = [];
  let seen = 0;
  while (seen < dropAfter) {
    const chunk = await withDeadline(session.read(stream), "bytes before the drop");
    if (chunk.length === 0) {
      throw new Error("drop: the origin finished before the drop, so no byte of the seam is in flight");
    }
    got.push(chunk);
    seen += chunk.length;
  }
  live = { session, stream, got, before: seen, caps };
  status(`ready to drop at ${seen} B`);
  return { before: seen, caps };
}

/**
 * Holds the reader off while the relay keeps writing. A client that is behind at
 * the seam is the case §7.4 governs: the relay is entitled to give the resumed
 * stream the fresh carrier's window, and a client that kept the old depletion
 * refuses that burst with FLOW_CONTROL_ERROR.
 */
async function behind(ms) {
  if (!live) throw new Error("behind before start");
  status(`holding the reader for ${ms} ms`);
  await new Promise((r) => setTimeout(r, ms));
  return { held: ms };
}

/**
 * The second leg, after the test has cut the carrier: wait for the loss, attach a
 * recovery carrier, read the exchange, and read the rest of the stream. Every
 * failure names the seam it broke.
 */
async function finish() {
  if (!live) throw new Error("finish before start");
  const { session, stream, got, before, caps } = live;
  const startedAt = performance.now();
  try {
    await withDeadline(
      until(() => session.lost.includes(0), "the carrier to be reported lost"),
      "drop: the host to notice the cut carrier",
    );
    status("carrier lost; attaching a recovery carrier…");

    const carrier = await withDeadline(
      session.reattach({ resume: true }),
      "reattach: the recovery carrier to attach",
    );
    await withDeadline(
      until(
        () => session.core.waf_carrier_ready(session.handle, carrier) === 1,
        "the recovery carrier's HELLO",
      ),
      "reattach: the recovery carrier's HELLO",
    );

    const recovery = required(
      session.relayCaps(carrier),
      `the relay's HELLO on the recovery carrier ${carrier}`,
    );
    const out = session.wire.filter((f) => f.carrier === carrier && f.dir === "out").map((f) => f.type);
    if (out[0] !== FRAME.HELLO) {
      throw new Error(
        `reattach: the recovery carrier ${carrier} opened with ${named(out[0])}, not a HELLO`,
      );
    }
    if (out[1] !== FRAME.RESUME) {
      throw new Error(
        `reattach: the recovery carrier ${carrier} put ${named(out[1])} after its HELLO, not a RESUME`,
      );
    }
    if (!session.canResume(carrier)) {
      throw new Error(
        `negotiation: the host will not resume on carrier ${carrier} — caps [${recovery.join(",")}]`,
      );
    }

    await withDeadline(
      until(() => !session.awaitingResumed(carrier), "RESUMED"),
      "resume: the relay to answer RESUME with RESUMED",
    );
    const resumed = session.wire.filter(
      (f) => f.carrier === carrier && f.dir === "in" && f.type === FRAME.RESUMED,
    ).length;
    if (resumed !== 1) {
      throw new Error(`resume: the relay answered ${resumed} RESUMED on carrier ${carrier}, not one`);
    }
    status("RESUMED; reading the rest of the stream…");

    let ended = false;
    let seen = before;
    const readMore = async (ms, what) => {
      const chunk = await withDeadline(session.read(stream), what, ms);
      if (chunk.length === 0) {
        ended = true;
        return 0;
      }
      got.push(chunk);
      seen += chunk.length;
      return chunk.length;
    };
    while (seen < SIZE && !ended) {
      await readMore(DEADLINE_MS, `bytes: the rest of the stream (${seen} of ${SIZE} B in hand)`);
    }
    if (!ended) {
      // All the bytes are in hand; the only thing left that can cross the seam is
      // the end of the stream itself.
      await readMore(END_DEADLINE_MS, `end: the stream's FIN (${seen} of ${SIZE} B in hand)`).catch(
        () => {},
      );
    }

    const bytes = joined(got);
    const identical = equal(bytes, payload());
    if (bytes.length !== SIZE) {
      throw new Error(`bytes: the client received ${bytes.length} of ${SIZE} B (dropped at ${before})`);
    }
    if (!identical) {
      let at = 0;
      const want = payload();
      while (at < bytes.length && bytes[at] === want[at]) at += 1;
      throw new Error(`bytes: the payload diverges from the origin's at byte ${at} (dropped at ${before})`);
    }
    if (!ended) {
      throw new Error(
        `end: the client received ${bytes.length} B but the stream never ended — ` +
          `no FIN reached it on carrier ${carrier} after RESUMED`,
      );
    }

    const resets = session.wire.filter((f) => f.type === FRAME.RESET).length;
    const report = {
      before,
      carrier,
      capsPrimary: caps,
      capsCarrier: recovery,
      canResume: session.canResume(carrier),
      firstOut: out.slice(0, 4),
      resumed,
      resets,
      total: bytes.length,
      identical,
      ms: Math.round(performance.now() - startedAt),
    };
    live = null;
    status(`resumed at ${before} B; ${bytes.length} B identical`);
    return report;
  } finally {
    if (live) {
      try {
        session.core.waf_client_free(session.handle);
      } catch {
        // The session is gone; nothing to free.
      }
      live = null;
    }
  }
}

/**
 * A transfer with no resumption anywhere: what a downgraded session still does,
 * and the shape that would hide it if nothing asserted the negotiation.
 */
async function download({ relay, host, port }) {
  const session = new RelaySession(relay, "/wtp.wasm", { resume: true });
  try {
    await withDeadline(session.ready(), "the handshake with the relay");
    const stream = session.open(host, port);
    const got = [];
    await withDeadline(
      (async () => {
        for (;;) {
          const chunk = await session.read(stream);
          if (chunk.length === 0) return;
          got.push(chunk);
        }
      })(),
      "a plain transfer",
    );
    const bytes = joined(got);
    return { total: bytes.length, identical: equal(bytes, payload()), canResume: session.canResume(0) };
  } finally {
    try {
      session.core.waf_client_free(session.handle);
    } catch {
      // Nothing was opened.
    }
  }
}

async function stop() {
  if (!live) return "no run";
  const session = live.session;
  live = null;
  try {
    session.core.waf_client_free(session.handle);
  } catch {
    // The session is gone.
  }
  return "stopped";
}

window.resume = { start, finish, behind, download, offered, stop, sizes: { SIZE, DROP_AFTER } };
status("resume driver ready");
