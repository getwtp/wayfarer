// Destination policy for the relay's CONNECT gate.
//
// Every path — a literal the client sent and an address a name resolved to —
// arrives here, so the judgement is written once and made on canonical bytes,
// never on the spelling of an address. A destination is dialable only when it
// is globally routable; an IPv6 form that embeds an IPv4 address is judged as
// the IPv4 address it carries, which is what the peer will reach.

// IANA IPv4 special-purpose blocks. 240.0.0.0/4 covers 255.255.255.255.
const V4_BLOCKED = [
  { prefix: [0, 0, 0, 0], bits: 8, reason: "this network" },
  { prefix: [10, 0, 0, 0], bits: 8, reason: "private" },
  { prefix: [100, 64, 0, 0], bits: 10, reason: "shared" },
  { prefix: [127, 0, 0, 0], bits: 8, reason: "loopback" },
  { prefix: [169, 254, 0, 0], bits: 16, reason: "link-local" },
  { prefix: [172, 16, 0, 0], bits: 12, reason: "private" },
  { prefix: [192, 0, 0, 0], bits: 24, reason: "protocol assignments" },
  { prefix: [192, 0, 2, 0], bits: 24, reason: "documentation" },
  { prefix: [192, 88, 99, 0], bits: 24, reason: "6to4 relay anycast" },
  { prefix: [192, 168, 0, 0], bits: 16, reason: "private" },
  { prefix: [198, 18, 0, 0], bits: 15, reason: "benchmark" },
  { prefix: [198, 51, 100, 0], bits: 24, reason: "documentation" },
  { prefix: [203, 0, 113, 0], bits: 24, reason: "documentation" },
  { prefix: [224, 0, 0, 0], bits: 4, reason: "multicast" },
  { prefix: [240, 0, 0, 0], bits: 4, reason: "reserved" },
];

// IPv6 global unicast, then the special-purpose blocks inside it. Everything
// outside 2000::/3 is already refused, which covers ::, ::1, 100::/64,
// 64:ff9b::/96 (NAT64), fc00::/7, fe80::/10 and ff00::/8.
const V6_GLOBAL_UNICAST = { prefix: [0x20, 0, 0, 0], bits: 3 };
const V6_BLOCKED = [
  { prefix: [0x20, 0x01, 0x0d, 0xb8], bits: 32, reason: "documentation" },
  { prefix: [0x20, 0x01, 0x00, 0x02, 0x00, 0x00], bits: 48, reason: "benchmark" },
  { prefix: [0x20, 0x02], bits: 16, reason: "6to4" },
  { prefix: [0x3f, 0xff, 0x00], bits: 20, reason: "documentation" },
];

/// The bytes of a dotted quad, or null. Leading zeros are refused rather than
/// read as octal, so "010.0.0.1" cannot mean 8.0.0.1 to us and 10.0.0.1 to a
/// resolver underneath.
function parseV4(text) {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  const bytes = [];
  for (const part of parts) {
    if (!/^(0|[1-9][0-9]{0,2})$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    bytes.push(octet);
  }
  return bytes;
}

function parseV6Groups(text) {
  if (text === "") return [];
  const groups = [];
  const parts = text.split(":");
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (i === parts.length - 1 && part.includes(".")) {
      const v4 = parseV4(part);
      if (!v4) return null;
      groups.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      continue;
    }
    if (!/^[0-9a-fA-F]{1,4}$/.test(part)) return null;
    groups.push(parseInt(part, 16));
  }
  return groups;
}

function parseV6(text) {
  const zone = text.indexOf("%");
  const body = zone >= 0 ? text.slice(0, zone) : text;
  const halves = body.split("::");
  if (halves.length > 2) return null;
  const head = parseV6Groups(halves[0]);
  const tail = halves.length === 2 ? parseV6Groups(halves[1]) : [];
  if (!head || !tail) return null;
  if (halves.length === 2 ? head.length + tail.length > 7 : head.length + tail.length !== 8) {
    return null;
  }
  const groups = [...head, ...new Array(8 - head.length - tail.length).fill(0), ...tail];
  return groups.flatMap((g) => [g >> 8, g & 0xff]);
}

/// The family and canonical bytes of an address, or null when it is not one.
export function canonicalize(addr) {
  if (typeof addr !== "string") return null;
  if (addr.includes(":")) {
    const bytes = parseV6(addr);
    return bytes ? { family: 6, bytes } : null;
  }
  const bytes = parseV4(addr);
  return bytes ? { family: 4, bytes } : null;
}

function inPrefix(bytes, { prefix, bits }) {
  const whole = bits >> 3;
  for (let i = 0; i < whole; i++) if (bytes[i] !== prefix[i]) return false;
  const rest = bits & 7;
  if (rest === 0) return true;
  const mask = (0xff << (8 - rest)) & 0xff;
  return (bytes[whole] & mask) === (prefix[whole] & mask);
}

function blockedV4(bytes) {
  return V4_BLOCKED.find((block) => inPrefix(bytes, block))?.reason ?? null;
}

function bytesAreZero(bytes, from, to) {
  for (let i = from; i < to; i++) if (bytes[i] !== 0) return false;
  return true;
}

function blockedV6(bytes) {
  if (bytesAreZero(bytes, 0, 16)) return "unspecified";
  if (bytesAreZero(bytes, 0, 15) && bytes[15] === 1) return "loopback";

  // ::ffff:a.b.c.d is an IPv4 address with an IPv6 spelling, and ::a.b.c.d is
  // its deprecated form. Both are judged as the IPv4 address they carry.
  if (bytesAreZero(bytes, 0, 10) && bytes[10] === 0xff && bytes[11] === 0xff) {
    return blockedV4(bytes.slice(12));
  }
  if (bytesAreZero(bytes, 0, 12)) {
    return blockedV4(bytes.slice(12)) ?? "deprecated IPv4-compatible";
  }

  if (!inPrefix(bytes, V6_GLOBAL_UNICAST)) return "not global unicast";
  return V6_BLOCKED.find((block) => inPrefix(bytes, block))?.reason ?? null;
}

/// Why the relay must refuse this destination, or null when it may dial it.
/// Unparseable input is refused: a value net.isIP calls a literal that this
/// module cannot read is one whose meaning is not ours to guess.
export function blockReason(addr) {
  const parsed = canonicalize(addr);
  if (!parsed) return "unparseable address";
  return parsed.family === 4 ? blockedV4(parsed.bytes) : blockedV6(parsed.bytes);
}
