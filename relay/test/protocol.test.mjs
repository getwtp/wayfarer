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

// ---- draft 02: the version-2 vectors — §14's nine, plus §3.5's repeat rule ----

const v2 = vectors.v2;

test("shared v2 vectors: HELLO carries version 2 and max_datagram 1200", () => {
  for (const h of v2.hello) {
    const frames = P.decodeMessage(Buffer.from(h.hex, "hex"));
    assert.equal(frames.length, 1, h.name);
    const [f] = frames;
    assert.equal(f.type, P.T.HELLO, h.name);
    assert.equal(f.flags, 0, h.name);
    assert.equal(f.stream, 0, h.name);

    const hello = P.decodeHello(f.payload, h.capsVersion);
    assert.equal(hello.version, h.version, h.name);
    assert.equal(hello.session.toString("hex"), h.sessionHex, h.name);
    assert.equal(hello.token.toString("hex"), h.tokenHex, h.name);
    assert.equal(hello.maxStreams, h.maxStreams, h.name);
    assert.equal(hello.initStreamWindow, h.initStreamWindow, h.name);
    assert.equal(hello.initSessionWindow, h.initSessionWindow, h.name);
    assert.equal(hello.maxFrame, h.maxFrame, h.name);
    assert.equal(hello.maxDatagram, h.maxDatagram, h.name);
    assert.equal(P.encodeCaps(hello.caps, h.capsVersion).toString("hex"), h.capsHex, h.name);

    // The encoder must put those exact bytes back on the wire.
    assert.equal(
      P.helloFrame({
        version: hello.version,
        capsVersion: h.capsVersion,
        session: hello.session,
        token: hello.token,
        maxStreams: hello.maxStreams,
        initStreamWindow: hello.initStreamWindow,
        initSessionWindow: hello.initSessionWindow,
        maxFrame: hello.maxFrame,
        maxDatagram: hello.maxDatagram,
        caps: hello.caps,
      }).toString("hex"),
      h.hex,
      h.name,
    );
  }
});

test("shared v2 vectors: caps flags, and the unknown required id", () => {
  const known = new Set(Object.values(P.CAPS));
  for (const c of v2.caps) {
    const caps = P.decodeCaps(Buffer.from(c.hex, "hex"), c.encoding);
    assert.deepEqual(
      caps.map((e) => [e.id, e.required, e.value.toString("hex")]),
      c.entries.map((e) => [e.id, e.required, e.valueHex]),
      c.name,
    );
    assert.equal(P.encodeCaps(caps, c.encoding).toString("hex"), c.hex, c.name);

    const unknown = caps.filter((e) => !known.has(e.id));
    if (c.ignoredIds) {
      assert.deepEqual(
        unknown.filter((e) => !e.required).map((e) => e.id),
        c.ignoredIds,
        `${c.name}: an unknown id with required clear is ignored`,
      );
    }
    if (c.unknownRequiredId) {
      const fatal = unknown.find((e) => e.required);
      assert.equal(fatal.id, c.unknownRequiredId, c.name);
      assert.equal(c.code, P.CODE.NO_COMMON_CAPABILITY, c.name);
    }
  }
});

test("caps: the repeat rule is one carrier value per entry", () => {
  // §3.5: `carrier`'s value list "may repeat. Repeat the entry once per
  // value". The vector pins the wire and its reading, not the policy: three
  // `carrier` entries of one value each, and a reader takes their union.
  const repeat = v2.caps.find((c) => c.name === "caps-repeat-carrier-per-value");
  const caps = P.decodeCaps(Buffer.from(repeat.hex, "hex"), repeat.encoding);
  const carriers = caps.filter((e) => e.id === P.CAPS.CARRIER);
  assert.deepEqual(
    carriers.map((e) => e.value[0]),
    [1, 3, 4],
    "ws, webtransport, webtransport-datagrams, one value per entry",
  );
  assert.equal(
    carriers.every((e) => e.value.length === 1),
    true,
    "§3.5: never more than one value in an entry",
  );
});

test("caps: a v1 decoder cannot read the v2 encoding", () => {
  // §3.2 and §3.4: the flags byte makes the v2 blob undecodable by a v1 peer,
  // which is why a client's version-offering HELLO must use the v1 encoding.
  // The v1 read does not fail here — it silently finds different entries.
  const flags = v2.caps.find((c) => c.name === "caps-v2-flags");
  const asV1 = P.decodeCaps(Buffer.from(flags.hex, "hex"), 1);
  assert.notDeepEqual(
    asV1.map((e) => e.id),
    flags.entries.map((e) => e.id),
  );
});

test("caps: only bit 0 is required, and reserved bits are ignored", () => {
  const blob = Buffer.from([P.CAPS.CARRIER, 0x81, 1, 1]);
  const [cap] = P.decodeCaps(blob, 2);
  assert.equal(cap.required, true, "bit 0 alone means required");
  assert.equal(cap.flags, 0x81, "the reserved bit is reported, not acted on");
  assert.equal(
    P.encodeCaps([{ id: P.CAPS.CARRIER, required: true, value: Buffer.from([1]) }], 2).toString("hex"),
    "01010101",
    "a sender writes reserved bits as zero",
  );
  assert.throws(() => P.encodeCaps([{ id: 1, value: Buffer.alloc(256) }], 2), /over 255 bytes/);
});

test("shared v2 vectors: a DATAGRAM is one datagram, boundaries intact", () => {
  for (const d of v2.datagrams) {
    const frames = P.decodeMessage(Buffer.from(d.hex, "hex"));
    assert.equal(frames.length, 1, d.name);
    const [f] = frames;
    assert.equal(f.type, d.type, d.name);
    assert.equal(f.flags, d.flags, d.name);
    assert.equal(f.stream, d.stream, d.name);
    assert.equal(P.decodeDatagram(f).toString("hex"), d.payloadHex, d.name);
  }

  assert.equal(P.datagramFrame(5, Buffer.from("hi")).toString("hex"), v2.datagrams[0].hex);
  // §5.1: a zero-length payload is a real zero-length datagram, not an empty frame.
  assert.equal(P.datagramFrame(5, Buffer.alloc(0)).toString("hex"), v2.datagrams[1].hex);
  assert.equal(P.datagramFrame(5, Buffer.alloc(0)).length, 4, "four header bytes");
});

test("shared v2 vectors: CONNECT proto 2 keeps all 16 bytes of an IPv6 ip", () => {
  const c = v2.connect;
  const frames = P.decodeMessage(Buffer.from(c.hex, "hex"));
  assert.equal(frames.length, 1);
  const [f] = frames;
  assert.equal(f.type, c.type);
  assert.equal(f.stream, c.stream);

  const req = P.decodeConnect(f.payload);
  assert.equal(req.proto, c.proto);
  assert.equal(req.port, c.port);
  assert.equal(req.host, c.host);
  assert.equal(req.ipBytes.toString("hex"), c.ipHex, "all 16 bytes, in order");
  assert.equal(req.ip, c.ip);
  assert.equal(req.opts.map((o) => o.value).reduce((n, v) => n + v.length + 2, 0), c.optsHex.length / 2);

  assert.equal(
    P.encodeFrame({
      type: P.T.CONNECT,
      stream: c.stream,
      payload: P.connectPayload({
        proto: c.proto,
        host: c.host,
        port: c.port,
        opts: [{ id: P.OPTS.IP, value: Buffer.from(c.ipHex, "hex") }],
      }),
    }).toString("hex"),
    c.hex,
  );
});

test("CONNECT: an ip that is neither 4 nor 16 bytes is malformed", () => {
  // §6.2: a width in between is not an address, and must not fall back to
  // resolving the host.
  const payload = P.connectPayload({
    proto: 2,
    host: "example.com",
    port: 443,
    opts: [{ id: P.OPTS.IP, value: Buffer.alloc(8, 1) }],
  });
  assert.throws(() => P.decodeConnect(payload), /4 or 16 bytes/);
});

test("shared v2 vectors: RESUME and RESUMED share one layout", () => {
  for (const r of v2.resume) {
    const frames = P.decodeMessage(Buffer.from(r.hex, "hex"));
    assert.equal(frames.length, 1, r.name);
    const [f] = frames;
    assert.equal(f.type, r.type, r.name);
    assert.equal(f.stream, r.stream, r.name);

    const entries = P.decodeResume(f.payload);
    assert.equal(entries.length, r.count, r.name);
    assert.deepEqual(entries, r.entries, r.name);
    assert.equal(P.encodeResume(entries).toString("hex"), f.payload.toString("hex"), r.name);
    assert.equal(P.encodeFrame({ type: f.type, stream: f.stream, payload: P.encodeResume(entries) }).toString("hex"), r.hex, r.name);

    if (r.resumedHex) {
      const [g] = P.decodeMessage(Buffer.from(r.resumedHex, "hex"));
      assert.equal(g.type, r.resumedType, r.name);
      assert.equal(g.payload.toString("hex"), f.payload.toString("hex"), `${r.name}: one payload, two frame types`);
      assert.equal(P.resumedFrame(entries).toString("hex"), r.resumedHex, r.name);
    }
  }
});

test("shared v2 vectors: an impossible offset or a repeated id is a stream fault", () => {
  const r = v2.resume.find((x) => x.name === "resume-impossible-offset");
  const [f] = P.decodeMessage(Buffer.from(r.hex, "hex"));
  const entries = P.decodeResume(f.payload);

  const faulty = entries.filter((e) => P.impossibleOffset(e, r.ownSentOffset));
  assert.deepEqual(faulty.map((e) => e.stream), [r.faultyStream], "recv_offset above what we sent");
  assert.equal(P.impossibleOffset(entries[0], entries[0].recvOffset), false, "equal is not a fault");
  assert.equal(P.duplicateStream(entries), null);
  assert.equal(P.duplicateStream([{ stream: 3 }, { stream: 3 }]), 3, "§7.4: one id twice in a frame");
});

test("v2 frame ids sit above every v1 id, so a v1 peer ignores them", () => {
  // §4 and §12: a v1 peer treats RESUME/RESUMED as unknown frame types.
  assert.ok(P.T.RESUME > P.T.EXT);
  assert.ok(P.T.RESUMED > P.T.RESUME);
  const [f] = P.decodeMessage(Buffer.from(v2.resume[0].hex, "hex"));
  assert.equal(f.type, P.T.RESUME);
});
