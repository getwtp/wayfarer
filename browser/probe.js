// The page-side driver the WebTransport gate runs in a headless browser.
//
// It is not part of the proxy: the service worker and `wtp.js` are the product,
// and this page exists so a test can do the things a page can do and a service
// worker cannot — open many streams at once, refuse to read one of them, and
// speak a raw `HELLO` to see what the relay answers before any session exists.
//
// Every function returns plain data, so the test can read the numbers back over
// CDP without interpreting them here.

import { RelaySession, clientFlags } from "./wtp.js";
import { declareTransport, frameAt, readHello, PREFACE } from "./frames.js";

const CARRIER = 0x01;

const params = new URLSearchParams(location.search);
const SCRATCH = 64 * 1024;

/** A session on the carrier this page was opened with. */
function session() {
  return new RelaySession(params.get("relay") ?? "ws://127.0.0.1:8081", "/wtp.wasm", {
    carrier: params.get("carrier") ?? "websocket",
    wtUrl: params.get("wt"),
    wtHash: params.get("wt-hash"),
  });
}

/** Deterministic bytes, so what comes back can be compared with what went out. */
function pattern(seed, length) {
  const out = new Uint8Array(length);
  let state = seed * 7919 + 13;
  for (let i = 0; i < length; i++) {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    out[i] = state >> 16;
  }
  return out;
}

function equals(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** What the peer said about a failure, so a gate failure names the real reason. */
function why(session, stream, err) {
  const said = session.peerError?.(stream);
  return new Error(said ? `${err.message} — peer ${said.code}: ${said.reason}` : err.message);
}

function concat(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/**
 * Writes `data` on a stream while reading everything it echoes back. The write
 * ends with a `FIN`, because the echo origin answers until the stream ends: half
 * of the traffic is the client's own end of it.
 */
async function echo(session, id, data, seen) {
  const reading = (async () => {
    for (;;) {
      const bytes = await session.read(id);
      if (bytes.length === 0) return;
      seen[id] = concat(seen[id] ?? new Uint8Array(0), bytes);
    }
  })();
  await session.write(id, data);
  session.closeStream(id);
  await reading;
}

/**
 * `streams` × `bytes` through the carrier and back, all streams at once. Reports
 * what each stream moved and whether the bytes matched, and how many QUIC streams
 * the carrier opened to do it — one control stream plus one per WTP stream.
 */
async function transfer({ host, port, streams, bytes }) {
  const s = session();
  await s.ready().catch((err) => {
    throw why(s, 0, err);
  });
  const ids = [];
  const seen = {};
  const sent = {};
  const started = performance.now();
  for (let i = 0; i < streams; i++) ids.push(s.open(host, port));
  await Promise.all(
    ids.map(async (id, i) => {
      const data = pattern(i + 1, bytes);
      sent[id] = data.length;
      await echo(s, id, data, seen).catch((err) => {
        throw why(s, id, err);
      });
    }),
  );
  const ms = performance.now() - started;
  const per = ids.map((id, i) => ({
    id,
    sent: sent[id] ?? 0,
    received: seen[id]?.length ?? 0,
    identical: equals(seen[id] ?? new Uint8Array(0), pattern(i + 1, bytes)),
  }));
  const moved = per.reduce((sum, p) => sum + p.received, 0);
  s.transport.close();
  return {
    ms: Math.round(ms),
    moved,
    carrier: s.options.carrier ?? "websocket",
    quicStreams: s.transport.quicStreams,
    streams: per,
  };
}

/**
 * The same shape as `posthouse`'s own check: `streams - 1` streams that read what
 * they write beside one that writes and never reads. The stalled stream's write
 * is left pending on purpose — its QUIC stream's flow control is what stops it —
 * and its own report says only how much the client got out.
 */
async function stall({ host, port, streams, bytes, stall }) {
  const s = session();
  await s.ready();
  const ids = [];
  const seen = {};
  const sent = {};
  for (let i = 0; i < streams; i++) ids.push(s.open(host, port));
  const started = performance.now();
  const writing = ids.map(async (id, i) => {
    const data = pattern(i + 1, bytes);
    if (i + 1 === stall) {
      // Handed to the carrier in chunks and never read: the relay's writer for
      // this stream parks, and nothing else may wait on it.
      for (let off = 0; off < data.length; off += SCRATCH) {
        const chunk = data.subarray(off, Math.min(off + SCRATCH, data.length));
        await s.write(id, chunk);
        sent[id] = (sent[id] ?? 0) + chunk.length;
      }
      return "stalled";
    }
    const reading = (async () => {
      for (;;) {
        const chunk = await s.read(id);
        if (chunk.length === 0) return;
        seen[id] = concat(seen[id] ?? new Uint8Array(0), chunk);
      }
    })();
    for (let off = 0; off < data.length; off += SCRATCH) {
      const chunk = data.subarray(off, Math.min(off + SCRATCH, data.length));
      await s.write(id, chunk);
      sent[id] = (sent[id] ?? 0) + chunk.length;
    }
    s.closeStream(id);
    await reading;
    return "done";
  });
  // The claim under test is that the stalled stream costs only itself: its
  // neighbours finish, and the stalled one reports whatever it got out. Its own
  // writes are left pending on purpose — the relay stops granting it credit the
  // moment its origin stops taking bytes — so they are not part of what is waited
  // for, or the run would be measuring that stream's window and nothing else.
  const neighbours = writing.filter((_, index) => index + 1 !== stall);
  await Promise.race([
    Promise.all(neighbours),
    new Promise((resolve) => setTimeout(resolve, 90_000)),
  ]);
  const ms = performance.now() - started;
  const per = ids.map((id, i) => ({
    id,
    sent: sent[id] ?? 0,
    received: seen[id]?.length ?? 0,
    identical: i + 1 === stall ? false : equals(seen[id] ?? new Uint8Array(0), pattern(i + 1, bytes)),
  }));
  const stalledRead = per[stall - 1].received;
  s.transport.close();
  return {
    ms: Math.round(ms),
    carrier: s.options.carrier ?? "websocket",
    quicStreams: s.transport.quicStreams,
    stalledRead,
    streams: per,
  };
}

/** The `HELLO` frame the pinned core offers, and the preface before it. */
async function offer() {
  const core = (await WebAssembly.instantiate(await (await fetch("/wtp.wasm")).arrayBuffer(), {}))
    .instance.exports;
  const handle = core.waf_client_new(64, 262_144, 8_388_608, 65_536, 0, 0);
  const out = core.waf_alloc(SCRATCH);
  const n = core.waf_take_output(handle, out, SCRATCH);
  return new Uint8Array(core.memory.buffer).slice(out, out + n);
}

/**
 * The core's offer as a chosen peer's `HELLO`: a different version field, no
 * transport declared unless `carrier` is set (the core's own list names the
 * WebSocket carrier alone), and, for version 1, the reserved unit of draft 01
 * §4.1 zeroed.
 */
async function offerAs(version, carrier) {
  const bytes = await offer();
  let frame = carrier ? declareTransport(bytes.subarray(PREFACE.length)) : bytes.subarray(PREFACE.length).slice();
  const p = frameAt(frame, 0).payload;
  frame[p] = version & 0xff;
  frame[p + 1] = version >> 8;
  if (version < 2) {
    // version:u16 | session:u8+bytes | token:u16+bytes | four u32s, then the unit.
    let at = p + 2;
    at += 1 + frame[at];
    at += 2 + (frame[at] | (frame[at + 1] << 8));
    at += 16;
    frame[at] = 0;
    frame[at + 1] = 0;
  }
  return frame;
}

/** The relay's first frame, once the preface before it has arrived. */
function replyOf(buffer) {
  if (buffer.length < PREFACE.length) return null;
  return frameAt(buffer, PREFACE.length);
}

/** What the relay's first frame says: what it settled, or why it refused. */
function interpret(buffer, frame) {
  if (frame.type === 0x0b) {
    const body = buffer.subarray(frame.payload, frame.end);
    return {
      error: {
        code: body[0] | (body[1] << 8),
        reason: new TextDecoder().decode(body.subarray(3, 3 + body[2])),
      },
    };
  }
  const hello = readHello(buffer.subarray(frame.start, frame.end), { encoding: "settled" });
  return {
    version: hello.version,
    carriers: hello.entries.filter((entry) => entry.id === CARRIER).map((entry) => entry.value[0]),
  };
}

/**
 * §3.5.1's v1 rule, checked over the carrier v1 does have: what a version-1
 * `HELLO` sees in the relay's answer.
 */
async function negotiate({ version }) {
  const frame = await offerAs(version, false);
  const ws = new WebSocket(params.get("relay"), "wayfarer-transport");
  ws.binaryType = "arraybuffer";
  const opening = new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", () => reject(new Error("relay unreachable")), { once: true });
  });
  const arriving = new Promise((resolve, reject) => {
    ws.addEventListener("message", (event) => resolve(new Uint8Array(event.data)), { once: true });
    ws.addEventListener("close", () => reject(new Error("the relay closed before answering")), { once: true });
    setTimeout(() => reject(new Error("the relay did not answer")), 10_000);
  });
  await opening;
  // §2.1's preface and the `HELLO` are the first message, in one piece: a
  // WebSocket carrier is a message stream, not a byte stream.
  ws.send(concat(PREFACE, frame));
  const answer = await arriving;
  ws.close();
  const reply = replyOf(answer);
  if (!reply) throw new Error(`the relay's answer was ${answer.length} bytes, too short for a frame`);
  return interpret(answer, reply);
}

/**
 * A WebTransport attach that offers something the relay cannot accept, read back
 * as the `ERROR` the relay answers with (§3.5.2, §8.2). `carrier: false` sends the
 * core's own offer, which names the WebSocket carrier alone.
 */
async function refuse({ version, carrier }) {
  const frame = await offerAs(version, carrier);
  const hash = params.get("wt-hash").split(":").map((part) => parseInt(part, 16));
  const wt = new WebTransport(params.get("wt"), {
    serverCertificateHashes: [{ algorithm: "sha-256", value: Uint8Array.from(hash) }],
  });
  await wt.ready;
  const { readable, writable } = await wt.createBidirectionalStream();
  const writer = writable.getWriter();
  await writer.write(concat(PREFACE, frame));
  const reader = readable.getReader();
  let buffer = new Uint8Array(0);
  const deadline = Date.now() + 10_000;
  for (;;) {
    let chunk = null;
    try {
      const read = await reader.read();
      if (!read.done) chunk = read.value;
    } catch {
      // The relay closed the connection behind the frame it just sent; whatever
      // arrived is still in the buffer, which is where the answer lives.
    }
    if (chunk) buffer = concat(buffer, chunk);
    const reply = replyOf(buffer);
    if (reply) {
      const answer = interpret(buffer, reply);
      wt.close();
      return answer.error ? { code: answer.error.code, reason: answer.error.reason } : answer;
    }
    if (!chunk || Date.now() > deadline) {
      wt.close();
      return { code: null, reason: `${buffer.length} bytes arrived without a frame` };
    }
  }
}

/**
 * The carrier entries of the HELLO this host itself sends on `carrier`, read
 * back from the core with the same flags `RelaySession` asks for. This is the
 * advertisement, not a forged peer offer: if the ABI stops emitting carrier 3,
 * the list shrinks here and the relay would read no WebTransport carrier.
 */
async function advertised({ carrier }) {
  const core = (
    await WebAssembly.instantiate(await (await fetch("/wtp.wasm")).arrayBuffer(), {})
  ).instance.exports;
  const flags = clientFlags(carrier);
  const handle = core.waf_client_new_flags(64, 262_144, 8_388_608, 65_536, 0, 0, flags);
  const out = core.waf_alloc(SCRATCH);
  const n = core.waf_take_output(handle, out, SCRATCH);
  const message = new Uint8Array(core.memory.buffer).slice(out, out + n);
  core.waf_client_free(handle);
  core.waf_dealloc(out, SCRATCH);
  const frame = frameAt(message, PREFACE.length);
  const hello = readHello(message.subarray(frame.start, frame.end));
  const entries = hello.entries.filter((entry) => entry.id === CARRIER);
  return {
    carrier,
    flags,
    carriers: entries.map((entry) => entry.value[0]),
    packed: entries.filter((entry) => entry.value.length !== 1).length,
    capsEntries: hello.entries.length,
  };
}

window.probe = { transfer, stall, negotiate, refuse, advertised };
document.getElementById("status").textContent = "probe ready";
