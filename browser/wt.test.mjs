// The carrier's own two pieces of wire knowledge, held to the contract: the frame
// header that decides which stream a frame belongs on, and the one capability the
// host adds to the core's offer.
//
//   node --test browser/wt.test.mjs

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { declareTransport, frameAt, readHello, readVarint, writeVarint } from "./frames.js";
import { clientFlags } from "./wtp.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const VECTORS = JSON.parse(fs.readFileSync(path.join(HERE, "..", "spec", "vectors.json"), "utf8"));
const OFFER = Uint8Array.from(
  VECTORS.v2.hello.find((v) => v.name === "caps-v1-downgrade").hex.match(/../g).map((h) => parseInt(h, 16)),
);

const hex = (bytes) => Buffer.from(bytes).toString("hex");

test("a varint round-trips, shortest form first", () => {
  for (const value of [0, 1, 127, 128, 16383, 16384, 2 ** 31 - 1]) {
    const encoded = writeVarint(value);
    const decoded = readVarint(encoded, 0);
    assert.equal(decoded.value, value);
    assert.equal(decoded.next, encoded.length);
  }
  assert.equal(hex(writeVarint(128)), "8001");
  assert.equal(hex(writeVarint(16384)), "808001");
});

test("a frame is only whole when its payload has all arrived", () => {
  const frame = Uint8Array.from([0x03, 0x00, 0x05, 0x04, 0xaa, 0xbb, 0xcc, 0xdd]);
  assert.equal(frameAt(frame, 0).stream, 5);
  assert.equal(frameAt(frame, 0).payload, 4);
  assert.equal(frameAt(frame, 0).end, 8);
  assert.equal(frameAt(frame.subarray(0, 7), 0), null, "a missing payload byte is not a frame");
});

test("the offer gains one `carrier = 3` entry and both lengths grow by three", () => {
  const before = readHello(OFFER);
  assert.deepEqual(
    before.entries.map((entry) => [entry.id, [...entry.value]]),
    [[1, [1]], [3, [1]]],
    "the vector offers the WebSocket carrier and priority, nothing more",
  );

  const after = declareTransport(OFFER);
  assert.equal(after.length, OFFER.length + 3);
  const frame = frameAt(after, 0);
  assert.equal(frame.end, after.length, "the frame's length covers the grown payload");
  assert.equal(frame.type, 0x01);

  const hello = readHello(after);
  assert.equal(hello.capsLength, before.capsLength + 3);
  assert.deepEqual(
    hello.entries.map((entry) => [entry.id, [...entry.value]]),
    [[1, [1]], [3, [1]], [1, [3]]],
    "the transport the host is carrying comes after what the core offered",
  );
});

test("an offer that already names WebTransport is left alone", () => {
  const once = declareTransport(OFFER);
  const twice = declareTransport(once);
  assert.equal(hex(twice), hex(once));
});

test("the flags word names the carrier, and the channel only when asked", () => {
  // translator#40: `0x1` still means carrier 3 and 4, `0x2` means carrier 3
  // alone. The host sets the second by default and the first only for a session
  // that opens UDP associations (`browser/dns.js`), so the two claims cannot
  // drift back together without this failing.
  assert.equal(clientFlags("webtransport"), 0x2, "the carrier, no channel");
  assert.equal(clientFlags("webtransport", { datagrams: true }), 0x1, "the carrier and its channel");
  assert.equal(clientFlags("websocket"), 0, "the WebSocket carrier offers nothing (§3.5.1)");
  assert.notEqual(clientFlags("webtransport"), clientFlags("webtransport", { datagrams: true }));
});

test("the flags word says who the recovery carrier is, and never one without the other", () => {
  // §7.1: `resume` offers the two capabilities; `primaryResume` says the first
  // carrier is the one that recovers, which is only legal if it also offers
  // them — so the bit can never appear alone.
  assert.equal(clientFlags("websocket", { resume: true }), 0x4);
  assert.equal(clientFlags("websocket", { primaryResume: true }), 0xc, "0x8 implies 0x4");
  assert.equal(clientFlags("webtransport", { primaryResume: true }), 0xe, "the carrier, the offer, and the role");
  assert.equal(clientFlags("websocket", { primaryResume: true }) & 0x4, 0x4, "the offer is never missing");
});
