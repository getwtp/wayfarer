// The request half of the worker, without a browser: which methods it carries,
// the head it rebuilds, and the bound it refuses a body at.

import test from "node:test";
import assert from "node:assert/strict";
import { REQUEST_CAP, isCarryable, readRequest, requestHead, tooLarge, notCarried } from "./request.js";

const target = new URL("http://origin.test:8080/dir/page?q=1");

test("a method is carried when an origin can answer it", () => {
  for (const method of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]) {
    assert.equal(isCarryable(method), true, method);
  }
  for (const method of ["CONNECT", "TRACE", "OPTIONS"]) {
    assert.equal(isCarryable(method), false, method);
  }
});

test("an un-carryable method is refused with a sentence naming it", async () => {
  const response = notCarried("TRACE");
  assert.equal(response.status, 405);
  assert.equal(await response.text(), "wayfarer: TRACE cannot be carried\n");
});

test("the head states the method, the length the worker holds, and the target's path", () => {
  const request = new Request("http://harness.test/sw/http://origin.test:8080/dir/page?q=1", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: "harness=1", "x-note": "kept" },
    body: "a=1&b=2",
  });
  const head = requestHead(request, target, { cookie: "sid=abc", length: 7 });
  const lines = head.split("\r\n");
  assert.equal(lines[0], "POST /dir/page?q=1 HTTP/1.1");
  assert.ok(lines.includes("Host: origin.test:8080"));
  assert.ok(lines.includes("Content-Length: 7"));
  // The jar's cookie replaces the harness's, and nothing forwards the latter.
  assert.ok(lines.includes("Cookie: sid=abc"));
  assert.ok(!head.includes("harness=1"));
  assert.ok(lines.includes("content-type: application/x-www-form-urlencoded"));
  assert.ok(lines.includes("x-note: kept"));
  assert.ok(!head.includes("User-Agent: undefined"));
  assert.ok(head.endsWith("\r\n\r\n"));
});

test("a bodyless GET says nothing about a length", () => {
  const request = new Request("http://harness.test/sw/http://origin.test:8080/dir/page?q=1");
  const head = requestHead(request, target, { length: 0 });
  assert.ok(!head.includes("Content-Length"));
  assert.equal(head.split("\r\n")[0], "GET /dir/page?q=1 HTTP/1.1");
});

test("an empty POST still states a zero length", () => {
  const request = new Request("http://harness.test/sw/http://origin.test:8080/dir/page?q=1", {
    method: "POST",
    body: "",
  });
  const head = requestHead(request, target, { length: 0 });
  assert.ok(head.includes("Content-Length: 0"));
});

test("a body under the cap is read whole", async () => {
  const request = new Request("http://harness.test/", { method: "POST", body: "hello body" });
  const { bytes, tooLarge: refused } = await readRequest(request, 64);
  assert.equal(refused, false);
  assert.equal(new TextDecoder().decode(bytes), "hello body");
});

test("a body over the cap is refused, not truncated", async () => {
  const request = new Request("http://harness.test/", { method: "POST", body: "x".repeat(REQUEST_CAP + 1) });
  const { bytes, tooLarge: refused } = await readRequest(request);
  assert.equal(refused, true);
  assert.equal(bytes, null);
});

test("the refusal names the bound", async () => {
  const response = tooLarge(1024);
  assert.equal(response.status, 413);
  assert.equal(await response.text(), "wayfarer: request body over 1024 bytes\n");
});
