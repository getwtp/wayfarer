// The resume path without a browser: a scripted relay, the pinned core, no Chrome.
//
//   node browser/fetch-wtp.mjs
//   node --test browser/resume.test.mjs
//
// wayfarer#117's gate drives this through headless Chrome, which is the right
// place to prove the whole path but the wrong place to find a defect: it needs a
// browser, a relay binary and a real carrier cut before it can say anything.
// These two tests drive the same host (`browser/wtp.js`) and the same pinned
// `wtp.wasm` against a scripted relay in-process (`scripted-relay.mjs`), so the
// seam is exercised in CI in milliseconds and the failure names a frame.
//
// What they pin is the credit a resumed stream owes the relay. The core queues a
// `WINDOW` on the carrier the stream is pinned to — after a resume, the recovery
// carrier, not the primary — and a host that drains only the primary leaves that
// grant in the core's queue. The relay then sits on a full send window with bytes
// still owed, and nothing is left to arrive that would make the host drain the
// right carrier: the transfer stops exactly one fresh window past the seam.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { RelaySession } from "./wtp.js";
import { FRAME, SESSION_TOKEN, ScriptedRelay } from "./scripted-relay.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WASM = path.join(HERE, "wtp.wasm");
const SIZE = 1_572_864;
/** Stop reading here, so bytes are still owed on both halves of the seam. */
const DROP_AFTER = 300_000;
/** The window both ends start a stream on, and what a resume re-starts it on. */
const WINDOW = 262_144;
const DEADLINE_MS = 10_000;

const payload = () => Uint8Array.from({ length: SIZE }, (_, i) => (i * 97 + 13) & 0xff);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function deadline(promise, what, ms = DEADLINE_MS) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms waiting for ${what}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function until(test, what, ms = DEADLINE_MS) {
  const end = Date.now() + ms;
  while (!test()) {
    if (Date.now() > end) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await sleep(2);
  }
}

/** Serves the pinned wasm the way a page would fetch it; `null` when absent. */
function wasmServer() {
  if (!fs.existsSync(WASM)) return null;
  const bytes = fs.readFileSync(WASM);
  const server = http.createServer((req, res) => {
    if (req.url !== "/wtp.wasm") return res.writeHead(404).end();
    res.writeHead(200, { "content-type": "application/wasm", "content-length": bytes.length });
    res.end(bytes);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () =>
      resolve({ url: `http://127.0.0.1:${server.address().port}/wtp.wasm`, close: () => server.close() }),
    );
  });
}

/** Puts the scripted relay where a host's `WebSocket` would be, for one test. */
function only(relay) {
  const real = globalThis.WebSocket;
  globalThis.WebSocket = relay.socket();
  return () => {
    globalThis.WebSocket = real;
  };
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

/** Reads until the stream ends, which is the only thing that stops the loop. */
async function readToEnd(session, stream, got) {
  for (;;) {
    const chunk = await session.read(stream);
    if (chunk.length === 0) return;
    got.push(chunk);
  }
}

async function withCore(relay, body) {
  const wasm = await wasmServer();
  const restore = only(relay);
  const session = new RelaySession("ws://scripted/", wasm?.url, { resume: true });
  try {
    await deadline(session.ready(), "the handshake with the scripted relay");
    return await body(session);
  } finally {
    try {
      session.core?.waf_client_free(session.handle);
    } catch {
      // The session is already gone.
    }
    restore();
    wasm?.close();
  }
}

/** A transfer the scripted relay serves whole: proof the relay is not the fault. */
test("a plain transfer through the scripted relay completes", async (t) => {
  if (!fs.existsSync(WASM)) return t.skip("no browser/wtp.wasm: run node browser/fetch-wtp.mjs");
  const relay = new ScriptedRelay(payload(), { streamWindow: WINDOW });
  const got = [];
  const bytes = await withCore(relay, async (session) => {
    const stream = session.open("127.0.0.1", 80);
    await deadline(readToEnd(session, stream, got), "a plain transfer");
    return joined(got);
  });
  assert.equal(bytes.length, SIZE, "the whole payload arrived");
  assert.deepEqual(bytes, payload());
  assert.ok(relay.grantedOn(0) > 0, "the relay waited on credit the client granted");
  assert.equal(relay.grantedOn(0) >= SIZE - WINDOW, true, "the client funded every window the relay spent");
});

/**
 * The seam. The relay spends the fresh window a resume gives it and stops; the
 * rest of the payload can only arrive if the client's grants cross the seam.
 */
test("the credit a resumed stream owes the relay is granted on the recovery carrier", async (t) => {
  if (!fs.existsSync(WASM)) return t.skip("no browser/wtp.wasm: run node browser/fetch-wtp.mjs");
  const relay = new ScriptedRelay(payload(), { streamWindow: WINDOW });
  const got = [];
  const report = await withCore(relay, async (session) => {
    const stream = session.open("127.0.0.1", 80);
    let seen = 0;
    while (seen < DROP_AFTER) {
      const chunk = await deadline(session.read(stream), "bytes before the drop");
      if (chunk.length === 0) throw new Error("the origin finished before the drop");
      got.push(chunk);
      seen += chunk.length;
    }
    const before = seen;

    relay.drop(0);
    await until(() => session.lost.includes(0), "the carrier to be reported lost");

    const carrier = await deadline(session.reattach({ resume: true }), "the recovery carrier to attach");
    await until(() => session.core.waf_carrier_ready(session.handle, carrier) === 1, "the relay's HELLO");
    await until(() => !session.awaitingResumed(carrier), "RESUMED");
    // The reader is behind at the seam, as a page that paused is: the relay spends
    // the fresh window first, and only then is the credit this side owes it the
    // one thing left that can move the stream.
    await sleep(50);

    // The recovery carrier is the relay's second socket; its HELLO presents the
    // token the first HELLO response issued, so this is a resume and not a second
    // session that happens to work.
    const index = relay.sockets.length - 1;
    const hello = relay.framesOn(index).find((f) => f.type === FRAME.HELLO);
    assert.deepEqual(Array.from(hello.payload.slice(3, 3 + hello.payload[2])), Array.from(SESSION_TOKEN));

    await deadline(readToEnd(session, stream, got), "the rest of the stream");
    return { before, carrier: index, bytes: joined(got) };
  });

  assert.equal(report.bytes.length, SIZE, `the whole payload arrived (dropped at ${report.before})`);
  assert.deepEqual(report.bytes, payload(), "the bytes are identical across the seam");
  assert.equal(relay.ended, true, "the relay wrote the stream's end");
  assert.ok(
    relay.grantedOn(report.carrier) > 0,
    `the client granted credit on the recovery carrier ${report.carrier}, not only on the primary`,
  );
});
