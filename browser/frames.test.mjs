// The two frames the host reads for itself and a person: a `RESUMED` answer's
// entries (§7.3), and the frame header that bounds it.

import assert from "node:assert/strict";
import test from "node:test";

import { frameAt, readResumed, writeVarint } from "./frames.js";

function frame(type, stream, payload) {
  const head = Uint8Array.of(type, 0, ...writeVarint(stream));
  const length = writeVarint(payload.length);
  return Uint8Array.from([...head, ...length, ...payload]);
}

function resumedBytes(entries) {
  const parts = [writeVarint(entries.length)];
  for (const e of entries) {
    parts.push(writeVarint(e.stream), writeVarint(e.recv), writeVarint(e.sent));
    parts.push(Uint8Array.of(e.flags, e.code & 0xff, (e.code >> 8) & 0xff));
  }
  const payload = Uint8Array.from(parts.flatMap((p) => [...p]));
  return frame(0x10, 0, payload);
}

test("a RESUMED is read as the offsets the relay answered with", () => {
  const bytes = resumedBytes([
    { stream: 1, recv: 311_296, sent: 311_296, flags: 0, code: 0 },
    { stream: 3, recv: 0, sent: 65_536, flags: 0x02, code: 0 },
  ]);
  const resumed = readResumed(bytes);
  assert.equal(resumed.streams.length, 2);
  assert.deepEqual(resumed.streams[0], {
    stream: 1,
    recv: 311_296,
    sent: 311_296,
    finReceived: false,
    finSent: false,
    reset: false,
    code: 0,
  });
  assert.equal(resumed.streams[1].sent, 65_536);
  assert.equal(resumed.streams[1].finSent, true);
});

test("an empty RESUMED is the answer for a recovery that retained nothing", () => {
  const resumed = readResumed(resumedBytes([]));
  assert.deepEqual(resumed, { streams: [] });
});

test("a RESUMED that ends inside an entry is refused, not half-read", () => {
  // The count says one entry and the entry runs out after its stream id: the
  // frame arrived whole, but the entry did not.
  const payload = Uint8Array.from([1, ...writeVarint(1)]);
  assert.throws(() => readResumed(frame(0x10, 0, payload)), /ended inside/);
});

test("a RESUMED whose frame has not all arrived yet is not read at all", () => {
  const bytes = resumedBytes([{ stream: 1, recv: 300_000, sent: 300_000, flags: 0, code: 0 }]);
  assert.equal(readResumed(bytes.subarray(0, bytes.length - 1)), null);
});

test("a frame that is not a RESUMED is not read as one", () => {
  assert.equal(readResumed(frame(0x03, 1, new Uint8Array(0))), null);
});

test("a frame header is whole only when its payload has all arrived", () => {
  const bytes = frame(0x02, 4, Uint8Array.of(1, 2, 3));
  assert.equal(frameAt(bytes, 0).end, bytes.length);
  assert.equal(frameAt(bytes.subarray(0, bytes.length - 1), 0), null);
});
