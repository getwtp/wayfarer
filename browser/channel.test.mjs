// A handshake that fails must give back everything it took.
//
//   node browser/fetch-wtls.mjs
//   node --test browser/channel.test.mjs
//
// The channel is the only place a TLS handle lives, and a failed handshake used
// to leave both the handle's 16 KiB allocation and the stream it ran on behind:
// `session.read` threw, the error left `secureChannel`, and nothing closed the
// stream. The relay keeps a stream slot until it sees the `FIN`, so six failed
// origins were six slots held by nobody — and the seventh page waits behind
// them. This asserts the release directly, on the session the channel was given.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WASM = path.join(HERE, "wtls.wasm");

if (!fs.existsSync(WASM)) {
  console.error("build the TLS module first: node browser/fetch-wtls.mjs");
  process.exit(2);
}

// `tls.js` asks for "/wtls.wasm", which is a page's URL, not Node's. The bytes
// are the same file the browser would be served.
const bytes = fs.readFileSync(WASM);
const realFetch = globalThis.fetch;
globalThis.fetch = (url, init) =>
  String(url) === "/wtls.wasm"
    ? Promise.resolve(new Response(bytes, { headers: { "content-type": "application/wasm" } }))
    : realFetch(url, init);

const { secureChannel } = await import("./channel.js");

/** A session that answers one `write` and then dies the way a reset stream does. */
function failingSession(stream) {
  const closed = [];
  const written = [];
  return {
    closed,
    written,
    async write(id, data) {
      written.push({ id, length: data.length });
    },
    async read() {
      throw new Error(`stream ${stream} closed: 6`);
    },
    closeStream(id) {
      closed.push(id);
    },
  };
}

test("a handshake that throws closes its stream and frees its handle", async () => {
  const stream = 7;
  const session = failingSession(stream);
  await assert.rejects(
    () => secureChannel(session, stream, "example.com"),
    /closed: 6/,
    "the failure is the caller's to see, not one to swallow",
  );
  assert.deepEqual(session.closed, [stream], "the stream the handshake ran on was given back");
  assert.ok(session.written.length > 0, "the ClientHello had already gone out, so the stream existed");
});
