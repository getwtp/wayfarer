// The head readers' one rule: a field ends at CRLF or at a bare LF, and a value
// carrying a control byte is not a value.
//
//   node --test browser/head.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { findHeadEnd, headLines, isFieldValue } from "./head.js";

const bytes = (text) => new TextEncoder().encode(text);

test("a head ends at CRLF CRLF and the body starts after it", () => {
  const buf = bytes("HTTP/1.1 200 OK\r\nA: 1\r\n\r\nbody");
  const end = findHeadEnd(buf);
  assert.deepEqual(end, { at: 23, skip: 2 });
  assert.equal(new TextDecoder().decode(buf.subarray(end.at)), "\r\nbody");
  assert.equal(new TextDecoder().decode(buf.subarray(0, end.at)), "HTTP/1.1 200 OK\r\nA: 1\r\n");
  assert.equal(new TextDecoder().decode(buf.subarray(end.at + end.skip)), "body");
});

test("a head ends at a bare LF LF, which is what CRLF-only reading missed", () => {
  const buf = bytes("HTTP/1.1 200 OK\nX-Thing: a\nSet-Cookie: evil=1\n\nbody");
  const end = findHeadEnd(buf);
  assert.equal(new TextDecoder().decode(buf.subarray(end.at + end.skip)), "body");
  assert.deepEqual(headLines(new TextDecoder().decode(buf.subarray(0, end.at))), [
    "HTTP/1.1 200 OK",
    "X-Thing: a",
    "Set-Cookie: evil=1",
  ]);
});

test("an incomplete head has no end yet", () => {
  assert.equal(findHeadEnd(bytes("HTTP/1.1 200 OK\r\nA: 1\r\n")), null);
  assert.equal(findHeadEnd(bytes("HTTP/1.1 200 OK\nA: 1\n")), null);
  assert.equal(findHeadEnd(new Uint8Array(0)), null);
});

test("a field ends at CRLF or at a bare LF, never at a lone CR", () => {
  assert.deepEqual(headLines("a: 1\r\nb: 2\r\n\r\n"), ["a: 1", "b: 2", "", ""]);
  assert.deepEqual(headLines("a: 1\nb: 2\n\n"), ["a: 1", "b: 2", "", ""]);
  assert.deepEqual(headLines("a: 1\rb: 2"), ["a: 1\rb: 2"]);
});

test("a value with a line terminator or another control byte is not a value", () => {
  assert.equal(isFieldValue("sid=abc"), true);
  assert.equal(isFieldValue("a b\tc"), true, "HTAB is legal in a field value");
  assert.equal(isFieldValue("sid=abc\nHost: evil.example"), false);
  assert.equal(isFieldValue("sid=abc\rHost: evil.example"), false);
  assert.equal(isFieldValue("sid=\u0000abc"), false);
  assert.equal(isFieldValue("sid=\u007f"), false);
  assert.equal(isFieldValue(undefined), false);
});
