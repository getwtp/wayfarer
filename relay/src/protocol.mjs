// WTP v1 wire protocol. Spec: docs/protocol/draft-01.md
// One implementation, no dependencies. Every value is little-endian.

export const PREFACE = Buffer.from("WFAR/1\r\n", "latin1");
export const VERSION = 1;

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

export const DEFAULTS = {
  maxStreams: 256,
  initStreamWindow: 262144,
  initSessionWindow: 8388608,
  maxFrame: 65536,
  maxDatagram: 0, // reserved in v1
};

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

// ---- TLV ----

export function encodeTlvs(entries = []) {
  const parts = [];
  for (const { id, value = Buffer.alloc(0) } of entries) {
    if (value.length > 255) throw new RangeError("tlv too long");
    parts.push(u8(id), u8(value.length), value);
  }
  return Buffer.concat(parts);
}

export function decodeTlvs(buf) {
  const r = new Reader(buf);
  const out = [];
  while (r.o < buf.length) {
    const id = r.u8();
    const len = r.u8();
    out.push({ id, value: r.bytes(len) });
  }
  return out;
}

// ---- HELLO ----

export function encodeHello(h) {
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
export function helloFrame(h) {
  const body = encodeHello(h);
  const caps = encodeTlvs(h.caps);
  return encodeFrame({
    type: T.HELLO,
    payload: Buffer.concat([body, encodeVarint(caps.length), caps]),
  });
}

export function decodeHello(buf) {
  const r = new Reader(buf);
  const version = r.u16();
  const session = r.bytes(r.u8());
  const token = r.bytes(r.u16());
  const maxStreams = r.u32();
  const initStreamWindow = r.u32();
  const initSessionWindow = r.u32();
  const maxFrame = r.u32();
  const maxDatagram = r.u16();
  const capsLen = r.varint();
  const caps = decodeTlvs(r.bytes(capsLen));
  return { version, session, token, maxStreams, initStreamWindow, initSessionWindow, maxFrame, maxDatagram, caps };
}

// ---- CONNECT ----

export function connectPayload({ proto = 1, host, port, opts = [] }) {
  return Buffer.concat([u8(proto), u16(port), str(host), encodeVarint(encodeTlvs(opts).length), encodeTlvs(opts)]);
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
  if (ip) out.ip = ip.value.length === 4 ? [...ip.value].join(".") : null;
  const weight = opts.find((o) => o.id === OPTS.WEIGHT);
  out.weight = weight ? weight.value[0] : 16;
  return out;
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
