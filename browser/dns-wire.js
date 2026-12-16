// A real DNS message, encoded and decoded here rather than canned as bytes.
//
// The demo asks a resolver for A and AAAA records over one UDP association, so
// this file owns exactly what that needs: a query with one question and an
// EDNS(0) OPT record (RFC 6891) so the resolver may answer past 512 bytes
// without setting `TC`, and a parser that walks the answer section and reads the
// two record types the page shows. Names in a response are compression pointers
// (RFC 1035 §4.1.4), so every name read follows them, with a bound.

export const A = 1;
export const AAAA = 28;
export const OPT = 41;
export const PADDING = 12;

const MAX_POINTERS = 64;

/** Encodes `name` as a sequence of length-prefixed labels, or throws. */
function nameToWire(name) {
  const labels = name.replace(/\.$/, "").split(".");
  const out = [];
  for (const label of labels) {
    const bytes = new TextEncoder().encode(label);
    if (bytes.length === 0 || bytes.length > 63) throw new Error(`${name}: a label is 1..63 bytes`);
    out.push(bytes.length, ...bytes);
  }
  if (name.replace(/\.$/, "").length > 253) throw new Error(`${name}: a name is at most 253 bytes`);
  out.push(0);
  return Uint8Array.from(out);
}

/**
 * One question, recursive, with an OPT record advertising `udpSize` — so a
 * response is allowed to be as large as one datagram may be. `pad` adds an
 * EDNS(0) padding option, which is how the demo builds a genuine message that is
 * larger than the association's `max_datagram` (§11.1).
 */
export function buildQuery(name, type, id, { udpSize = 1200, pad = 0 } = {}) {
  const qname = nameToWire(name);
  const option = pad > 0 ? 4 + pad : 0;
  const out = new Uint8Array(12 + qname.length + 4 + 11 + option);
  const view = new DataView(out.buffer);
  view.setUint16(0, id & 0xffff);
  view.setUint16(2, 0x0100); // RD: recursion desired.
  view.setUint16(4, 1); // QDCOUNT
  view.setUint16(10, 1); // ARCOUNT: the OPT record.
  out.set(qname, 12);
  let at = 12 + qname.length;
  view.setUint16(at, type);
  view.setUint16(at + 2, 1); // IN
  at += 4;
  // OPT: root name, type 41, CLASS is the sender's UDP payload size, TTL 0.
  out[at] = 0;
  view.setUint16(at + 1, OPT);
  view.setUint16(at + 3, udpSize);
  view.setUint32(at + 5, 0);
  view.setUint16(at + 9, option);
  at += 11;
  if (option > 0) {
    view.setUint16(at, PADDING);
    view.setUint16(at + 2, pad);
  }
  return out;
}

/** A name at `at`, following compression pointers; returns text and the offset after it. */
function readName(bytes, at) {
  const labels = [];
  let next = at;
  let jumped = false;
  for (let hops = 0; hops < MAX_POINTERS; hops++) {
    if (at >= bytes.length) throw new Error("a name runs past the message");
    const length = bytes[at];
    if (length === 0) {
      if (!jumped) next = at + 1;
      return { name: labels.join("."), next };
    }
    if ((length & 0xc0) === 0xc0) {
      if (at + 1 >= bytes.length) throw new Error("a compression pointer is cut in half");
      if (!jumped) next = at + 2;
      at = ((length & 0x3f) << 8) | bytes[at + 1];
      jumped = true;
      continue;
    }
    if (at + 1 + length > bytes.length) throw new Error("a label runs past the message");
    labels.push(new TextDecoder().decode(bytes.subarray(at + 1, at + 1 + length)));
    at += 1 + length;
  }
  throw new Error("a name points to itself");
}

/** `2001:db8::1`, in RFC 5952's shortest form. */
export function formatIpv6(bytes) {
  const groups = [];
  for (let i = 0; i < 16; i += 2) groups.push((bytes[i] << 8) | bytes[i + 1]);
  let best = { at: -1, length: 0 };
  for (let i = 0; i < 8; i++) {
    if (groups[i] !== 0) continue;
    let j = i;
    while (j < 8 && groups[j] === 0) j++;
    if (j - i > best.length) best = { at: i, length: j - i };
  }
  const hex = groups.map((g) => g.toString(16));
  if (best.length < 2) return hex.join(":");
  return `${hex.slice(0, best.at).join(":")}::${hex.slice(best.at + best.length).join(":")}`;
}

const formatIpv4 = (bytes) => Array.from(bytes).join(".");

/**
 * The parts of a response the page reads: the id it must match, whether the
 * answer was truncated, the rcode, and every A/AAAA record's address. Anything
 * the demo does not show — authority and additional sections, other record types
 * — is skipped, not guessed at.
 */
export function parseResponse(bytes) {
  if (bytes.length < 12) throw new Error("a response is at least 12 bytes");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const flags = view.getUint16(2);
  const response = {
    id: view.getUint16(0),
    response: (flags & 0x8000) !== 0,
    truncated: (flags & 0x0200) !== 0,
    rcode: flags & 0x000f,
    questions: view.getUint16(4),
    answers: [],
    addresses: [],
  };
  let at = 12;
  for (let i = 0; i < response.questions; i++) {
    at = readName(bytes, at).next + 4;
  }
  for (let i = 0, count = view.getUint16(6); i < count; i++) {
    const owner = readName(bytes, at);
    at = owner.next;
    if (at + 10 > bytes.length) throw new Error("an answer record runs past the message");
    const type = view.getUint16(at);
    const ttl = view.getUint32(at + 4);
    const length = view.getUint16(at + 8);
    const rdata = bytes.subarray(at + 10, at + 10 + length);
    at += 10 + length;
    if (rdata.length !== length) throw new Error("a record's data runs past the message");
    const record = { owner: owner.name, type, ttl };
    if (type === A && length === 4) record.address = formatIpv4(rdata);
    else if (type === AAAA && length === 16) record.address = formatIpv6(rdata);
    else continue;
    response.answers.push(record);
    response.addresses.push(record.address);
  }
  return response;
}
