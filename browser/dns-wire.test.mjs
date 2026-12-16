// The demo's DNS message, held to its own bytes: the query it sends, the
// compression a resolver answers with, and the two record types the page shows.
// A page that only ever sends canned bytes would pass a test of the pipe, not of
// its question, so the encoding is pinned here.

import { test } from "node:test";
import assert from "node:assert/strict";
import { A, AAAA, buildQuery, formatIpv6, parseResponse } from "./dns-wire.js";

const hex = (bytes) => Buffer.from(bytes).toString("hex");

test("a query is the question a resolver expects, with EDNS(0) for its size", () => {
  const query = buildQuery("example.com", A, 0x1234, { udpSize: 1200 });
  assert.equal(
    hex(query),
    "1234" + // id
      "0100" + // RD
      "0001" + "0000" + "0000" + "0001" + // one question, no answers, one OPT
      "076578616d706c6503636f6d00" + // example.com
      "0001" + "0001" + // A, IN
      "00" + "0029" + "04b0" + "00000000" + "0000", // OPT, 1200 bytes, no options
  );
});

test("a padding option makes a real message that is a chosen size", () => {
  const plain = buildQuery("example.com", AAAA, 7, { udpSize: 1200 });
  const padded = buildQuery("example.com", AAAA, 7, { udpSize: 1200, pad: 64 });
  assert.equal(padded.length, plain.length + 4 + 64);
  const at = plain.length; // the option starts where the unpadded message ends
  assert.equal((padded[at] << 8) | padded[at + 1], 12); // PADDING
  assert.equal((padded[at + 2] << 8) | padded[at + 3], 64);
});

/** A response as a resolver writes one: a pointer for every owner name. */
function response({ id, qname, answers, flags = 0x8180, rcode = 0 }) {
  const labels = qname.split(".").map((l) => [l.length, ...Buffer.from(l)]).flat();
  const head = Buffer.from([id >> 8, id & 0xff, flags >> 8, (flags & 0xff) | rcode, 0, 1, 0, answers.length, 0, 0, 0, 0]);
  const tail = [];
  for (const answer of answers) {
    tail.push(0xc0, 0x0c, answer.type >> 8, answer.type & 0xff, 0, 1, 0, 0, 0x00, 0x3c, 0, answer.data.length, ...answer.data);
  }
  return Uint8Array.from([...head, ...labels, 0, 0, 1, 0, 1, ...tail]);
}

test("an answer is read through its compression pointers", () => {
  const parsed = parseResponse(
    response({
      id: 0x1234,
      qname: "example.com",
      answers: [
        { type: A, data: [93, 184, 216, 34] },
        { type: AAAA, data: [0x26, 0x06, 0x28, 0, 0x02, 0x20, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1] },
      ],
    }),
  );
  assert.equal(parsed.id, 0x1234);
  assert.equal(parsed.response, true);
  assert.equal(parsed.rcode, 0);
  assert.deepEqual(parsed.addresses, ["93.184.216.34", "2606:2800:220:1::1"]);
  assert.deepEqual(parsed.answers.map((a) => a.owner), ["example.com", "example.com"]);
});

test("a truncated answer is reported, not repaired", () => {
  const bytes = response({ id: 9, qname: "example.com", answers: [], flags: 0x8380 });
  assert.equal(parseResponse(bytes).truncated, true);
});

test("an rcode the page does not know is still an rcode", () => {
  const parsed = parseResponse(response({ id: 9, qname: "example.com", answers: [], rcode: 3 }));
  assert.equal(parsed.rcode, 3);
  assert.deepEqual(parsed.addresses, []);
});

test("IPv6 is written in its shortest form", () => {
  assert.equal(formatIpv6(Uint8Array.from([0x20, 1, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1])), "2001:db8::1");
  const oneThenSixZeros = Uint8Array.from([0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
  assert.equal(formatIpv6(oneThenSixZeros), "1::1");
});
