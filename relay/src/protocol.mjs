// WTP wire protocol: draft 01 (v1) and the version-2 additions of draft 02.
// Spec: docs/protocol/draft-01.md, docs/protocol/draft-02.md
// One implementation, no dependencies. Every value is little-endian.

export const PREFACE = Buffer.from("WFAR/1\r\n", "latin1");
export const VERSION = 1;
export const VERSION_V2 = 2;

export const T = {
  HELLO: 0x01,
  CONNECT: 0x02,
  DATA: 0x03,
  WINDOW: 0x04,
  FIN: 0x05,
  RESET: 0x06,
  DATAGRAM: 0x07,
  PING: 0x08,
  PONG: 0x09,
  GOAWAY: 0x0a,
  ERROR: 0x0b,
  RESOLVE: 0x0c,
  RESOLVED: 0x0d,
  EXT: 0x0e,
  // v2 only, above every v1 id so a v1 peer reads them as unknown frames it
  // ignores rather than as errors (draft 02 §4).
  RESUME: 0x0f,
  RESUMED: 0x10,
};

export const FIN_FLAG = 0x01;

export const CODE = {
  PROTOCOL_VIOLATION: 0x0001,
  UNSUPPORTED_VERSION: 0x0002,
  FLOW_CONTROL_ERROR: 0x0003,
  FRAME_TOO_LARGE: 0x0004,
  STREAM_LIMIT: 0x0005,
  INVALID_STREAM: 0x0006,
  INTERNAL: 0x0007,
  NO_COMMON_CAPABILITY: 0x0008,
  UNAUTHORIZED: 0x0101,
  QUOTA_EXCEEDED: 0x0102,
  THROTTLED: 0x0103,
  BLOCKED_BY_POLICY: 0x0104,
  DEST_UNREACHABLE: 0x0201,
  DEST_REFUSED: 0x0202,
  DEST_TIMEOUT: 0x0203,
  DEST_INVALID: 0x0204,
  DNS_FAILURE: 0x0205,
};

export const OPTS = { IP: 0x01, WEIGHT: 0x02, PARENT: 0x03, TAG: 0x04 };

// draft 02 §3.5. The registry is printed as 0x0001..0x0007 and the v2 wire
// field is one byte (§3.2), so the value here is the byte that goes out.
export const CAPS = {
  CARRIER: 0x01,
  DATAGRAM_RELIABILITY: 0x02,
  PRIORITY: 0x03,
  RESOLVE: 0x04,
  QUOTA: 0x05,
  SESSION_RESUME: 0x06,
  STREAM_RESUME: 0x07,
};

/// §3.2: caps flags bit 0. Bits 1..7 are reserved, zero on send, ignored on receive.
export const CAP_REQUIRED = 0x01;

/// §7.2: the per-stream flags in a RESUME/RESUMED entry.
export const RESUME_FIN_RECEIVED = 0x01;
export const RESUME_FIN_SENT = 0x02;
export const RESUME_RESET = 0x04;

export const DEFAULTS = {
  maxStreams: 256,
  initStreamWindow: 262144,
  initSessionWindow: 8388608,
  maxFrame: 65536,
  maxDatagram: 0, // reserved in v1
};

/// §4.1 and §11: the v2 default largest DATAGRAM payload, in bytes.
export const MAX_DATAGRAM_V2 = 1200;

export class ProtocolError extends Error {
  constructor(message, code = CODE.PROTOCOL_VIOLATION) {
    super(message);
    this.code = code;
  }
}

// ---- varint ----

export function encodeVarint(value) {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new RangeError(`varint out of range: ${value}`);
  }
  const out = [];
  while (value >= 0x80) {
    out.push((value & 0x7f) | 0x80);
    value >>>= 7;
  }
  out.push(value);
  return Buffer.from(out);
}

export function decodeVarint(buf, offset = 0) {
  let value = 0;
  let shift = 0;
  let count = 0;
  let byte;
  do {
    if (offset >= buf.length) throw new ProtocolError("truncated varint");
    if (count === 5) throw new ProtocolError("varint too long");
    byte = buf[offset++];
    value |= (byte & 0x7f) << shift;
    shift += 7;
    count++;
  } while (byte & 0x80);
  if (count > 1 && byte === 0) throw new ProtocolError("non-minimal varint");
  return [value >>> 0, offset];
}

// ---- frames ----

export function encodeFrame({ type, flags = 0, stream = 0, payload = Buffer.alloc(0) }) {
  return Buffer.concat([
    Buffer.from([type, flags]),
    encodeVarint(stream),
    encodeVarint(payload.length),
    payload,
  ]);
}

export function decodeMessage(buf, maxFrame = DEFAULTS.maxFrame) {
  const frames = [];
  let offset = 0;
  while (offset < buf.length) {
    if (offset + 2 > buf.length) throw new ProtocolError("truncated frame header");
    const type = buf[offset++];
    const flags = buf[offset++];
    let stream;
    let length;
    [stream, offset] = decodeVarint(buf, offset);
    [length, offset] = decodeVarint(buf, offset);
    if (length > maxFrame) throw new ProtocolError("frame too large", CODE.FRAME_TOO_LARGE);
    if (offset + length > buf.length) throw new ProtocolError("truncated frame payload");
    frames.push({ type, flags, stream, payload: buf.subarray(offset, offset + length) });
    offset += length;
  }
  return frames;
}

// ---- reader ----

class Reader {
  constructor(buf) {
    this.buf = buf;
    this.o = 0;
  }
  need(n) {
    if (this.o + n > this.buf.length) throw new ProtocolError("truncated payload");
  }
  u8() {
    this.need(1);
    return this.buf[this.o++];
  }
  u16() {
    this.need(2);
    const v = this.buf.readUInt16LE(this.o);
    this.o += 2;
    return v;
  }
  u32() {
    this.need(4);
    const v = this.buf.readUInt32LE(this.o);
    this.o += 4;
    return v;
  }
  varint() {
    const [v, o] = decodeVarint(this.buf, this.o);
    this.o = o;
    return v;
  }
  bytes(n) {
    this.need(n);
    const v = this.buf.subarray(this.o, this.o + n);
    this.o += n;
    return v;
  }
  string() {
    return this.bytes(this.u8()).toString("utf8");
  }
  rest() {
    return this.buf.subarray(this.o);
  }
}

function u8(v) {
  return Buffer.from([v]);
}
function u16(v) {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(v);
  return b;
}
function u32(v) {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(v);
  return b;
}
function str(s) {
  const b = Buffer.from(s, "utf8");
  if (b.length > 255) throw new RangeError("string too long");
  return Buffer.concat([u8(b.length), b]);
}

// ---- caps / TLV ----
//
// Two encodings for the same list, chosen by the version that settled (§3.4):
// v1 is id:u8 | len:u8 | value, v2 adds a flags byte between id and len. The
// `opts` of CONNECT keep the v1 shape in every version (§6.1).

export function encodeCaps(entries = [], version = VERSION) {
  const v2 = version >= VERSION_V2;
  const parts = [];
  for (const { id, required = false, value = Buffer.alloc(0) } of entries) {
    if (value.length > 255) throw new RangeError("caps value over 255 bytes");
    if (v2) {
      // §3.2: bit 0 carries `required`, bits 1..7 are reserved and MUST be zero.
      parts.push(u8(id), u8(required ? CAP_REQUIRED : 0), u8(value.length), value);
    } else {
      parts.push(u8(id), u8(value.length), value);
    }
  }
  return Buffer.concat(parts);
}

export function decodeCaps(buf, version = VERSION) {
  const v2 = version >= VERSION_V2;
  const r = new Reader(buf);
  const out = [];
  while (r.o < buf.length) {
    const id = r.u8();
    const flags = v2 ? r.u8() : 0;
    const value = r.bytes(r.u8());
    out.push({ id, flags, required: (flags & CAP_REQUIRED) !== 0, value });
  }
  return out;
}

export const encodeTlvs = (entries) => encodeCaps(entries, VERSION);
export const decodeTlvs = (buf) => decodeCaps(buf, VERSION);

// ---- HELLO ----

export function encodeHello(h) {
  if ((h.session?.length ?? 0) > 16) throw new RangeError("session token over 16 bytes");
  if ((h.token?.length ?? 0) > 256) throw new RangeError("auth token over 256 bytes");
  return Buffer.concat([
    u16(h.version ?? VERSION),
    u8(h.session?.length ?? 0),
    h.session ?? Buffer.alloc(0),
    u16(h.token?.length ?? 0),
    h.token ?? Buffer.alloc(0),
    u32(h.maxStreams ?? DEFAULTS.maxStreams),
    u32(h.initStreamWindow ?? DEFAULTS.initStreamWindow),
    u32(h.initSessionWindow ?? DEFAULTS.initSessionWindow),
    u32(h.maxFrame ?? DEFAULTS.maxFrame),
    u16(h.maxDatagram ?? DEFAULTS.maxDatagram),
  ]);
}

// encodeHello is split so caps length is computed after the fixed body.
// `capsVersion` is the encoding, not the `version` field: §3.4 keys it on the
// version the frame settles, so a client offering 2 still writes v1 caps.
export function helloFrame(h) {
  const body = encodeHello(h);
  const caps = encodeCaps(h.caps, h.capsVersion ?? VERSION);
  return encodeFrame({
    type: T.HELLO,
    payload: Buffer.concat([body, encodeVarint(caps.length), caps]),
  });
}

/// The fixed body of a HELLO, with the caps left as bytes. The caps encoding is
/// chosen by the version the frame settles (§3.4) and a carrier attaching to a
/// known session learns that version from the token it presents, which is
/// inside the body — so the body has to be readable before the caps are.
export function decodeHelloHeader(buf) {
  const r = new Reader(buf);
  const version = r.u16();
  const session = r.bytes(r.u8());
  if (session.length > 16) throw new ProtocolError("session token over 16 bytes");
  const token = r.bytes(r.u16());
  if (token.length > 256) throw new ProtocolError("auth token over 256 bytes");
  const maxStreams = r.u32();
  const initStreamWindow = r.u32();
  const initSessionWindow = r.u32();
  const maxFrame = r.u32();
  const maxDatagram = r.u16();
  const capsLen = r.varint();
  const caps = r.bytes(capsLen);
  return { version, session, token, maxStreams, initStreamWindow, initSessionWindow, maxFrame, maxDatagram, caps };
}

export function decodeHello(buf, capsVersion = VERSION) {
  const h = decodeHelloHeader(buf);
  return { ...h, caps: decodeCaps(h.caps, capsVersion) };
}

// ---- CONNECT ----

export function connectPayload({ proto = 1, host, port, opts = [] }) {
  const tlvs = encodeTlvs(opts);
  return Buffer.concat([u8(proto), u16(port), str(host), encodeVarint(tlvs.length), tlvs]);
}

export function decodeConnect(buf) {
  const r = new Reader(buf);
  const proto = r.u8();
  const port = r.u16();
  const host = r.string();
  const optsLen = r.varint();
  const opts = decodeTlvs(r.bytes(optsLen));
  const out = { proto, host, port, opts };
  const ip = opts.find((o) => o.id === OPTS.IP);
  if (ip) {
    // §4.2 and §6.2: 4 bytes for IPv4 or 16 for IPv6, and all of it is used.
    // A width in between is a malformed CONNECT, not an address.
    if (ip.value.length !== 4 && ip.value.length !== 16) {
      throw new ProtocolError("connect ip must be 4 or 16 bytes");
    }
    out.ipBytes = ip.value;
    out.ip = formatIp(ip.value);
  }
  const weight = opts.find((o) => o.id === OPTS.WEIGHT);
  out.weight = weight ? weight.value[0] : 16;
  // §4.2, §9: the parent is a varint, and a stream that names one is not served
  // ahead of it while it is alive. A malformed value is a CONNECT fault, not a
  // number to guess at.
  const parent = opts.find((o) => o.id === OPTS.PARENT);
  if (parent) {
    try {
      out.parent = new Reader(parent.value).varint();
    } catch {
      throw new ProtocolError("connect parent is not a varint");
    }
  } else {
    out.parent = null;
  }
  return out;
}

// For humans and logs. The wire value is `ipBytes`; an IPv6 literal is printed
// as eight groups without compressing runs of zeros, so nothing is lost.
function formatIp(bytes) {
  if (bytes.length === 4) return [...bytes].join(".");
  const groups = [];
  for (let i = 0; i < 16; i += 2) groups.push(((bytes[i] << 8) | bytes[i + 1]).toString(16));
  return groups.join(":");
}

// ---- small frames ----

export const dataFrame = (stream, payload, fin = false) =>
  encodeFrame({ type: T.DATA, flags: fin ? FIN_FLAG : 0, stream, payload });

export const windowFrame = (stream, increment) =>
  encodeFrame({ type: T.WINDOW, stream, payload: u32(increment) });

export const finFrame = (stream) => encodeFrame({ type: T.FIN, stream });

export const resetFrame = (stream, code, reason = "") =>
  encodeFrame({ type: T.RESET, stream, payload: Buffer.concat([u16(code), str(reason || "")]) });

export const pingFrame = (token) => encodeFrame({ type: T.PING, payload: token });

export const pongFrame = (token) => encodeFrame({ type: T.PONG, payload: token });

export const goawayFrame = (lastStream, code, reason = "") =>
  encodeFrame({ type: T.GOAWAY, payload: Buffer.concat([encodeVarint(lastStream), u16(code), str(reason || "")]) });

export const errorFrame = (code, reason = "") =>
  encodeFrame({ type: T.ERROR, payload: Buffer.concat([u16(code), str(reason || "")]) });

export const resolvePayload = ({ id, host, flags = 3 }) =>
  Buffer.concat([u32(id), u8(flags), str(host)]);

export const resolvedPayload = ({ id, status, entries = [] }) => {
  const parts = [u32(id), u8(status), u8(entries.length)];
  for (const e of entries) {
    parts.push(u8(e.family), u32(e.ttl || 60));
    parts.push(Buffer.from(e.addr));
  }
  return Buffer.concat(parts);
};

export const encodeResolve = (opts) => encodeFrame({ type: T.RESOLVE, payload: resolvePayload(opts) });
export const encodeResolved = (opts) => encodeFrame({ type: T.RESOLVED, payload: resolvedPayload(opts) });

export function decodeReset(buf) {
  const r = new Reader(buf);
  const code = r.u16();
  const reason = r.string();
  return { code, reason };
}

export function decodeGoaway(buf) {
  const r = new Reader(buf);
  const lastStream = r.varint();
  const code = r.u16();
  const reason = r.string();
  return { lastStream, code, reason };
}

export function decodeError(buf) {
  const r = new Reader(buf);
  const code = r.u16();
  const reason = r.string();
  return { code, reason };
}

export function decodeWindow(payload) {
  if (payload.length !== 4) throw new ProtocolError("WINDOW payload must be 4 bytes");
  return payload.readUInt32LE(0);
}

/// §7: every window is bounded by 2^31−1 — "if the sum of a window and its
/// increments would exceed 2^31−1, the receiver MUST `RESET` the stream with
/// `FLOW_CONTROL_ERROR`." A sender's window is a JavaScript number here, so it
/// has no width of its own to overflow: this check is the only bound, and it is
/// what a peer's `WINDOW` cannot raise past the wire's maximum.
export const WINDOW_CEILING = 0x7fffffff;

/// Whether one increment would take a window past the ceiling. Not `grant`:
/// an exact sum is legal, which is the case the tests pin.
export function overCeiling(available, increment) {
  return available + increment > WINDOW_CEILING;
}

// ---- DATAGRAM (0x07), draft 02 §5 ----

/// One datagram, raw bytes, boundary intact. A zero-length payload is a legal
/// zero-length datagram and is not dropped.
export const datagramFrame = (stream, payload) =>
  encodeFrame({ type: T.DATAGRAM, stream, payload });

/// The payload is exactly one datagram; nothing here may split or join it.
export function decodeDatagram(frame) {
  if (frame.type !== T.DATAGRAM) throw new ProtocolError("not a DATAGRAM frame");
  return frame.payload;
}

// ---- RESUME / RESUMED (0x0f, 0x10), draft 02 §7 ----
//
// One layout for both frames (§7.3).

export function encodeResume(entries = []) {
  const parts = [encodeVarint(entries.length)];
  for (const e of entries) {
    parts.push(
      encodeVarint(e.stream),
      encodeVarint(e.recvOffset),
      encodeVarint(e.sentOffset),
      u8(e.flags ?? 0),
      u16(e.code ?? 0),
    );
  }
  return Buffer.concat(parts);
}

export function decodeResume(buf) {
  const r = new Reader(buf);
  const count = r.varint();
  const out = [];
  for (let i = 0; i < count; i++) {
    out.push({
      stream: r.varint(),
      recvOffset: r.varint(),
      sentOffset: r.varint(),
      flags: r.u8(),
      code: r.u16(),
    });
  }
  if (r.o !== buf.length) throw new ProtocolError("trailing bytes after RESUME entries");
  return out;
}

export const resumeFrame = (entries) => encodeFrame({ type: T.RESUME, payload: encodeResume(entries) });
export const resumedFrame = (entries) => encodeFrame({ type: T.RESUMED, payload: encodeResume(entries) });

/// §7.4: `recv_offset` above what this side actually sent is a stream fault,
/// never a silent overlap.
export const impossibleOffset = (entry, ownSent) => entry.recvOffset > ownSent;

/// §7.4: a stream named twice in one frame is a stream fault on that stream.
/// Returns the first repeated id, or null.
export function duplicateStream(entries) {
  const seen = new Set();
  for (const e of entries) {
    if (seen.has(e.stream)) return e.stream;
    seen.add(e.stream);
  }
  return null;
}
