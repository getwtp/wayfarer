// The join: the shipped WASM client and the released relay, on one wire.
//
//   POSTHOUSE_DIR=posthouse node interop/resume.mjs
//
// `browser/wtp.js` is the host the service worker uses, `browser/wtp.wasm` is the
// translator compiled from the pinned commit, and `posthouse` is the release CI
// checks out for its own gates. Neither half has met the other on a real ring
// before: the client's resume tests use a scripted relay in Rust, the relay's use
// a hand-written wire client. This is the cell between them.
//
// What the run proves, in the order it happens:
//
//   1. the session negotiates `stream-resume` and `session-resume` — the guard
//      asserts the capabilities in the relay's `HELLO`, not the absence of an
//      error afterwards (a session that never negotiated resumption completes
//      every transfer it is given and proves nothing);
//   2. a carrier is dropped mid-transfer, from under both halves — the link
//      between them is destroyed, so the client's close is a real loss and the
//      relay's is a real disconnect, not something either side asked for;
//   3. the client re-attaches with `RESUME`, the relay answers `RESUMED`, and the
//      stream continues byte-identically at the offset each side counted;
//   4. the bytes are counted at both ends: the origin wrote the whole payload and
//      the client received the whole payload, identical.
//
// Against the client as it is today the mid-stream drop fails, on purpose, and
// the issues say why: getwtp/translator#45 — on `RESUMED` the client does not
// adopt the relay's per-stream window, so a client that is behind refuses the
// first post-seam burst with `FLOW_CONTROL_ERROR`; getwtp/translator#46 — there
// is no carrier-scoped open, so a host cannot open a stream on a carrier that
// survived the primary's loss. The negotiation assertions and the
// silent-downgrade guard pass regardless, and they are what this harness proves
// until those land.
//
// The second half of the run is the guard's own negative control: the same
// client, the same drop, against a relay started with `--stream-resume=off`. The
// download that follows still completes — on a new stream — so "the run
// finished" is exactly the shape that would hide a silent downgrade. The guard
// must fail there, and does.
//
// Everything is bounded by a deadline: no assertion waits on luck.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RelaySession } from "../browser/wtp.js";
import { posthouseBinary } from "../bench/posthouse.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");
const WASM = process.env.WTP_WASM ?? path.join(ROOT, "browser", "wtp.wasm");

/** A deterministic megabyte: a resume that loses or repeats a byte cannot pass. */
const SIZE = 1 << 20;
/** Stop the transfer here, so bytes remain in the relay's replay buffer. */
const DROP_AFTER = 300_000;
const DEADLINE_MS = 20_000;
const SILENCE_MS = 3_000;

const FRAME = { HELLO: 0x01, FIN: 0x03, RESET: 0x04, RESUME: 0x0f, RESUMED: 0x10 };
const CAP = { SESSION_RESUME: 0x06, STREAM_RESUME: 0x07 };

const payload = () => Uint8Array.from({ length: SIZE }, (_, i) => (i * 97 + 13) & 0xff);

function deadline(promise, ms, what) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms waiting for ${what}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

/**
 * One origin, one payload, written as fast as the socket takes it. The count on
 * this end is half of the byte proof; the client's is the other half.
 */
async function origin() {
  const data = payload();
  const state = { written: 0, connections: 0 };
  const server = net.createServer((socket) => {
    state.connections += 1;
    socket.on("error", () => {});
    let off = 0;
    const pump = () => {
      while (off < data.length) {
        const chunk = data.subarray(off, Math.min(off + 65_536, data.length));
        off += chunk.length;
        if (socket.destroyed) return;
        state.written += chunk.length;
        if (!socket.write(chunk)) {
          socket.once("drain", pump);
          return;
        }
      }
      socket.end();
    };
    pump();
  });
  const port = await listen(server);
  return { port, state, close: () => server.close() };
}

/** Serves the pinned wasm the way a page would fetch it. */
async function wasmServer() {
  const bytes = fs.readFileSync(WASM);
  const server = http.createServer((req, res) => {
    if (req.url !== "/wtp.wasm") {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/wasm", "content-length": bytes.length });
    res.end(bytes);
  });
  const port = await listen(server);
  return { url: `http://127.0.0.1:${port}/wtp.wasm`, close: () => server.close() };
}

function startRelay(args = []) {
  const child = spawn(posthouseBinary("posthouse"), ["--port=0", ...args], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  return new Promise((resolve, reject) => {
    let buffered = "";
    const timer = setTimeout(() => reject(new Error("posthouse did not start")), DEADLINE_MS);
    const seen = (chunk) => {
      buffered += chunk.toString();
      const m = buffered.match(/listening on 127\.0\.0\.1:(\d+)/);
      if (!m) return false;
      clearTimeout(timer);
      resolve({ child, port: Number(m[1]), stop: () => child.kill() });
      return true;
    };
    child.stdout.on("data", seen);
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`posthouse exited ${code}`));
    });
  });
}

/**
 * The link between the client and the relay, as a byte-level TCP proxy. This is
 * where the drop happens: both of its sockets are destroyed at once, so neither
 * side sees a WebSocket close frame or a FIN it sent — the carrier is simply
 * gone, which is the only way to test what a host does about a real loss.
 */
async function link(targetPort) {
  const pairs = new Set();
  const server = net.createServer((client) => {
    const upstream = net.connect(targetPort, "127.0.0.1");
    const pair = { client, upstream };
    pairs.add(pair);
    client.on("error", () => {});
    upstream.on("error", () => {});
    client.pipe(upstream);
    upstream.pipe(client);
    const done = () => {
      if (!pairs.delete(pair)) return;
      client.destroy();
      upstream.destroy();
    };
    client.on("close", done);
    upstream.on("close", done);
  });
  const port = await listen(server);
  return {
    port,
    get connections() {
      return pairs.size;
    },
    /** The whole carrier goes away, from the middle of the path. */
    drop() {
      for (const pair of pairs) {
        pair.client.destroy();
        pair.upstream.destroy();
      }
      pairs.clear();
    },
    close: () => server.close(),
  };
}

/** Reads a stream to its end, or to the deadline. */
async function readAll(session, stream, into) {
  for (;;) {
    const chunk = await session.read(stream);
    if (chunk.length === 0) return;
    into.push(chunk);
  }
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

/**
 * The silent-downgrade guard. A session where `stream-resume` was never
 * negotiated finishes its transfers and reports no error, so nothing about the
 * transfer itself can tell you resumption happened. These four assertions are
 * what can: the capabilities the relay settled, the `RESUME` the client put on
 * the recovery carrier, and the `RESUMED` that answered it.
 */
function assertResumeNegotiated(session, carrier) {
  const caps = session.relayCaps(carrier);
  assert.ok(caps, `the relay's HELLO on carrier ${carrier} was read`);
  assert.ok(caps.includes(CAP.SESSION_RESUME), "session-resume was negotiated");
  assert.ok(caps.includes(CAP.STREAM_RESUME), "stream-resume was negotiated");
  const out = session.wire.filter((f) => f.carrier === carrier && f.dir === "out");
  const back = session.wire.filter((f) => f.carrier === carrier && f.dir === "in");
  assert.equal(out[0]?.type, FRAME.HELLO, "the recovery carrier opened with a HELLO");
  assert.equal(out[1]?.type, FRAME.RESUME, "RESUME was the client's first frame after its HELLO");
  assert.ok(back.some((f) => f.type === FRAME.RESUMED), "the relay answered RESUMED");
}

async function waitLost(session, carrier) {
  await deadline(
    (async () => {
      while (!session.lost.includes(carrier)) await sleep(5);
    })(),
    DEADLINE_MS,
    `carrier ${carrier} to be reported lost`,
  );
}

async function waitResumed(session, carrier) {
  await deadline(
    (async () => {
      while (session.awaitingResumed(carrier)) await sleep(5);
    })(),
    DEADLINE_MS,
    `RESUMED on carrier ${carrier}`,
  );
}

/** The gate: a real drop, a real resume, bytes identical across the seam. */
async function throughAResume(env) {
  const originServer = await origin();
  const relay = await startRelay(["--allow-private", "--ports=any"]);
  const wire = await link(relay.port);
  const ws = `ws://127.0.0.1:${wire.port}/`;
  const session = new RelaySession(ws, env.wasm, { resume: true });
  try {
    await session.ready();
    const caps = session.relayCaps(0);
    assert.ok(caps?.includes(CAP.STREAM_RESUME), `the session negotiated stream-resume: ${caps}`);
    assert.ok(caps.includes(CAP.SESSION_RESUME), "the session negotiated session-resume");

    const stream = session.open("127.0.0.1", originServer.port);
    const got = [];
    let seen = 0;
    while (seen < DROP_AFTER) {
      const chunk = await deadline(session.read(stream), DEADLINE_MS, "bytes before the drop");
      if (chunk.length === 0) throw new Error("the origin finished before the drop");
      got.push(chunk);
      seen += chunk.length;
    }
    const before = seen;

    wire.drop();
    await waitLost(session, 0);

    const carrier = await session.reattach({ resume: true });
    await deadline(
      (async () => {
        while (!session.core.waf_carrier_ready(session.handle, carrier)) await sleep(5);
      })(),
      DEADLINE_MS,
      "the recovery carrier's HELLO",
    );
    await waitResumed(session, carrier);

    assertResumeNegotiated(session, carrier);

    await deadline(readAll(session, stream, got), DEADLINE_MS, "the rest of the stream");
    const bytes = joined(got);

    assert.equal(originServer.state.written, SIZE, "the origin wrote the whole payload");
    assert.equal(bytes.length, SIZE, `the client received the whole payload (dropped at ${before})`);
    assert.deepEqual(bytes, payload(), "the bytes are identical across the carrier change");
    assert.equal(wire.connections, 1, "the reconnect went through the link, not around it");

    const resumed = session.wire.filter((f) => f.carrier === carrier && f.dir === "in" && f.type === FRAME.RESUMED);
    assert.equal(resumed.length, 1, "exactly one RESUMED");
    const resets = session.wire.filter((f) => f.type === FRAME.RESET);
    assert.equal(resets.length, 0, "nothing was reset across the seam");

    return `resumed at ${before} B, ${bytes.length} B identical, origin wrote ${originServer.state.written} B`;
  } finally {
    session.core && session.core.waf_client_free(session.handle);
    wire.close();
    relay.stop();
    originServer.close();
  }
}

/**
 * The guard's negative control: a relay that never offers `stream-resume`. The
 * old stream is lost with the carrier, a fresh stream completes end to end —
 * the run finishes, and that is the point. Only the guard can tell the two runs
 * apart, and it must.
 */
async function throughADowngrade(env) {
  const originServer = await origin();
  const relay = await startRelay(["--allow-private", "--ports=any", "--stream-resume=off"]);
  const wire = await link(relay.port);
  const ws = `ws://127.0.0.1:${wire.port}/`;
  const session = new RelaySession(ws, env.wasm, { resume: true });
  try {
    await session.ready();
    assert.equal(session.canResume(0), false, "the relay never offered stream-resume");

    const stream = session.open("127.0.0.1", originServer.port);
    const got = [];
    let seen = 0;
    while (seen < DROP_AFTER) {
      const chunk = await deadline(session.read(stream), DEADLINE_MS, "bytes before the drop");
      if (chunk.length === 0) throw new Error("the origin finished before the drop");
      got.push(chunk);
      seen += chunk.length;
    }

    wire.drop();
    await waitLost(session, 0);

    const carrier = await session.reattach({ resume: false });

    // The guard first: this is the assertion the run exists for, and it does not
    // depend on what the client can do with the carrier afterwards.
    assert.throws(
      () => assertResumeNegotiated(session, carrier),
      /stream-resume/,
      "the guard fails when the session never negotiated stream-resume",
    );

    // Then the shape that would hide it: the session is healthy and a new stream
    // ought to complete while the old one is gone.
    let rest = 0;
    try {
      await deadline(readAll(session, stream, got), SILENCE_MS, "the dropped stream");
      rest = joined(got).length;
    } catch {
      rest = joined(got).length;
    }
    assert.ok(rest < SIZE, `the dropped stream did not finish (${rest} of ${SIZE} B)`);

    const second = session.open("127.0.0.1", originServer.port);
    const whole = [];
    await deadline(readAll(session, second, whole), DEADLINE_MS, "a fresh stream after the downgrade");
    assert.equal(joined(whole).length, SIZE, "a fresh stream still completes: the session is fine");

    return `downgrade survived: new stream ${SIZE} B complete, old stream stopped at ${rest} B, guard failed`;
  } finally {
    session.core && session.core.waf_client_free(session.handle);
    wire.close();
    relay.stop();
    originServer.close();
  }
}

const env = {
  wasm: null,
  close: async () => {},
};

if (!fs.existsSync(WASM)) {
  console.error(`no ${WASM}: build the translator and copy it there, or set WTP_WASM`);
  process.exit(2);
}
{
  const bytes = fs.readFileSync(WASM);
  const { instance } = await WebAssembly.instantiate(bytes, {});
  if (typeof instance.exports.waf_attach !== "function") {
    console.error(
      `${WASM} has no waf_attach: this is a translator release from before resumption.` +
        " The join needs one built from getwtp/translator at or after 88f8932.",
    );
    process.exit(2);
  }
}

const server = await wasmServer();
env.wasm = server.url;

const cases = [
  ["a real drop, a real RESUME, and the bytes identical across the seam", throughAResume],
  ["the guard fails on a session that never negotiated stream-resume", throughADowngrade],
];

let failed = 0;
for (const [name, run] of cases) {
  const started = Date.now();
  try {
    const note = await run(env);
    console.log(`ok   ${name}\n     ${note} (${Date.now() - started} ms)`);
  } catch (error) {
    failed += 1;
    const text = String(error?.message ?? error);
    const why = /FLOW_CONTROL_ERROR/.test(text)
      ? "\n     finding: after RESUMED the client does not restore its per-stream receive\n" +
        "     window to the new carrier's init_stream_window, so the relay's first fresh\n" +
        "     window (§7.4) overflows it."
      : /fresh stream after the downgrade/.test(text)
        ? "\n     finding: after the primary carrier is lost the host has no carrier-scoped\n" +
          "     open (the ABI exports waf_open only), so a new stream is queued on the dead\n" +
          "     carrier and never reaches the relay."
        : "";
    console.error(`FAIL ${name}\n     ${error.stack ?? error}${why}`);
  }
}

server.close();
process.exit(failed ? 1 : 0);
