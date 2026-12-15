import test from "node:test";
import assert from "node:assert/strict";
import * as P from "../src/protocol.mjs";

test("varint matches the spec vectors", () => {
  const vectors = [
    [0, "00"],
    [1, "01"],
    [127, "7f"],
    [128, "8001"],
    [16384, "808001"],
    [0xffffffff, "ffffffff0f"],
  ];
  for (const [value, hex] of vectors) {
    assert.equal(P.encodeVarint(value).toString("hex"), hex, `encode ${value}`);
    const [decoded, offset] = P.decodeVarint(Buffer.from(hex, "hex"));
    assert.equal(decoded, value >>> 0, `decode ${value}`);
    assert.equal(offset, hex.length / 2);
  }
});

test("varint rejects non-minimal and oversized encodings", () => {
  assert.throws(() => P.decodeVarint(Buffer.from("8000", "hex")), /non-minimal/);
  assert.throws(() => P.decodeVarint(Buffer.from("ffffffffff7f", "hex")), /too long/);
  assert.throws(() => P.decodeVarint(Buffer.from("80", "hex")), /truncated/);
});

test("frame vectors from the spec", () => {
  assert.equal(P.dataFrame(1, Buffer.from("hi"), true).toString("hex"), "030101026869");
  assert.equal(P.windowFrame(7, 65536).toString("hex"), "0400070400000100");
});

test("frames coalesce in one message and decode back", () => {
  const msg = Buffer.concat([P.dataFrame(1, Buffer.from("a")), P.dataFrame(2, Buffer.from("bb")), P.finFrame(2)]);
  const frames = P.decodeMessage(msg);
  assert.equal(frames.length, 3);
  assert.equal(frames[0].payload.toString(), "a");
  assert.equal(frames[1].stream, 2);
  assert.equal(frames[1].payload.toString(), "bb");
  assert.equal(frames[2].type, P.T.FIN);
});

test("decoder rejects a truncated frame and an oversized frame", () => {
  const truncated = P.dataFrame(1, Buffer.from("hello")).subarray(0, 6);
  assert.throws(() => P.decodeMessage(truncated), /truncated/);
  assert.throws(() => P.decodeMessage(P.windowFrame(1, 1), 2), /frame too large/);
});

test("HELLO round-trips", () => {
  const frame = P.helloFrame({
    version: 1,
    maxStreams: 5,
    initStreamWindow: 4096,
    initSessionWindow: 65536,
    maxFrame: 16384,
    caps: [{ id: 1, value: Buffer.from([1]) }],
  });
  const [f] = P.decodeMessage(frame);
  const h = P.decodeHello(f.payload);
  assert.equal(h.version, 1);
  assert.equal(h.maxStreams, 5);
  assert.equal(h.initStreamWindow, 4096);
  assert.equal(h.initSessionWindow, 65536);
  assert.equal(h.maxFrame, 16384);
  assert.equal(h.maxDatagram, 0);
  assert.equal(h.caps.length, 1);
  assert.equal(h.caps[0].value[0], 1);
});

test("CONNECT round-trips with an ip option", () => {
  const payload = P.connectPayload({
    host: "example.com",
    port: 443,
    opts: [{ id: P.OPTS.IP, value: Buffer.from([93, 184, 216, 34]) }],
  });
  const c = P.decodeConnect(payload);
  assert.equal(c.proto, 1);
  assert.equal(c.port, 443);
  assert.equal(c.host, "example.com");
  assert.equal(c.ip, "93.184.216.34");
  assert.equal(c.weight, 16);
});

// Shared golden vectors: the same file drives the Rust core tests, so the two
// implementations cannot drift without a red test on one side.
import fs from "node:fs";

const vectors = JSON.parse(
  fs.readFileSync(new URL("../../spec/vectors.json", import.meta.url), "utf8"),
);

test("shared vectors: varints", () => {
  for (const { value, hex } of vectors.varints) {
    assert.equal(P.encodeVarint(value).toString("hex"), hex, `encode ${value}`);
  }
  for (const { hex, why } of vectors.invalidVarints) {
    assert.throws(() => P.decodeVarint(Buffer.from(hex, "hex")), why);
  }
});

test("shared vectors: frames", () => {
  for (const f of vectors.frames) {
    const frames = P.decodeMessage(Buffer.from(f.hex, "hex"));
    assert.equal(frames.length, 1, f.name);
    const [frame] = frames;
    assert.equal(frame.type, f.type, f.name);
    assert.equal(frame.flags, f.flags, f.name);
    assert.equal(frame.stream, f.stream, f.name);
    assert.equal(frame.payload.toString("hex"), f.payloadHex, f.name);
  }
});

test("shared vectors: coalesced message", () => {
  const frames = P.decodeMessage(Buffer.from(vectors.coalesced.hex, "hex"));
  assert.equal(frames.length, vectors.coalesced.count);
  assert.deepEqual(
    frames.map((f) => [f.type, f.stream, f.payload.toString()]),
    [
      [3, 1, "a"],
      [3, 2, "bb"],
      [5, 1, ""],
    ],
  );
});
