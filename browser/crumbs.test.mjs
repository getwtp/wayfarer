// Breadcrumbs around the wasm ABI: off by default, and naming calls when on.
//
//   node browser/fetch-wtp.mjs
//   node --test browser/crumbs.test.mjs
//
// A worker whose thread has stopped cannot be paused and cannot be evaluated, so
// the only way to name the call that never returned is a record written before it
// was entered. Two things have to be true of such an instrument: it must record
// the calls by name when it is on, and it must not exist at all when it is off —
// otherwise every visitor pays for a measurement only a test asked for.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { RelaySession, crumbs } from "./wtp.js";
import { ScriptedRelay } from "./scripted-relay.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WASM = path.join(HERE, "wtp.wasm");
const SIZE = 1024;
const DEADLINE_MS = 10_000;

if (!fs.existsSync(WASM)) {
  console.error("build the translator first: node browser/fetch-wtp.mjs");
  process.exit(2);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function wasmServer() {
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

function only(relay) {
  const real = globalThis.WebSocket;
  globalThis.WebSocket = relay.socket();
  return () => {
    globalThis.WebSocket = real;
  };
}

async function withSession(options, body) {
  const wasm = await wasmServer();
  const relay = new ScriptedRelay(new Uint8Array(SIZE));
  const restore = only(relay);
  const session = new RelaySession("ws://scripted/", wasm.url, options);
  try {
    const deadline = new Promise((_, reject) =>
      setTimeout(() => reject(new Error("timed out waiting for the handshake")), DEADLINE_MS),
    );
    await Promise.race([session.ready(), deadline]);
    return await body(session, relay);
  } finally {
    session.transport?.close?.();
    await sleep(10);
    restore();
    wasm.close();
  }
}

test("with crumbs on, the ABI calls are recorded by name", async () => {
  const observed = await withSession({ crumbs: true }, async (session) => {
    // Read at the moment the call under test has just been made: the ring is a
    // ring, and the stream's own traffic would otherwise overwrite it.
    const stream = session.open("localhost", 4000);
    const afterOpen = crumbs.ring.filter(Boolean).map((entry) => entry.enter ?? entry.exit);
    session.closeStream(stream);
    await sleep(20);
    return { afterOpen, atRest: crumbs.ring.filter(Boolean).map((entry) => entry.enter ?? entry.exit), inside: crumbs.inside };
  });
  assert.ok(observed.afterOpen.includes("waf_open"), `opening a stream is in the ring: ${observed.afterOpen.slice(-8)}`);
  assert.ok(
    observed.atRest.every((name) => /^(waf|rwa|wts)_/.test(name)),
    "every entry is an ABI call by name",
  );
  assert.equal(observed.inside, null, "at rest no call is open, so a last entry with no exit names a block");
});

test("with crumbs off there is no ring, and the ABI is bound directly", async () => {
  const before = crumbs.seq;
  const observed = await withSession({}, async (session) => {
    const stream = session.open("localhost", 4000);
    session.closeStream(stream);
    await sleep(20);
    return { ring: session.crumbRing ?? null, seq: crumbs.seq };
  });
  assert.equal(observed.ring, null, "no ring is attached to a session that did not ask for one");
  assert.equal(observed.seq, before, "and nothing was recorded by it");
});
