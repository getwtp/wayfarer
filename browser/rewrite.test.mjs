// Mapping is small, and every way it can be wrong is quiet: a URL that should
// have stayed inside the prefix 404s at the harness, and a URL that should have
// been left alone silently becomes ours. Both are asserted here.
//
//   node --test browser/rewrite.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { mapUrl, mapRefresh } from "./rewrite.js";

const TARGET = "http://127.0.0.1:8080/dir/page";

// The worker's own decoding rule, so a mapping that cannot be decoded back is a
// test failure rather than a page that dies at run time.
const decode = (prefixed) => {
  const url = new URL(prefixed, "http://harness.test");
  return decodeURIComponent(url.pathname.slice("/sw/".length)) + url.search;
};

test("a root-absolute Location maps back inside the prefix", () => {
  assert.equal(mapUrl("/b", TARGET), "/sw/http://127.0.0.1:8080/b");
});

test("a root-absolute URL keeps its query string", () => {
  assert.equal(mapUrl("/search?q=1&p=2", TARGET), "/sw/http://127.0.0.1:8080/search?q=1&p=2");
});

test("an absolute URL on the target origin maps", () => {
  assert.equal(mapUrl("http://127.0.0.1:8080/abs", TARGET), "/sw/http://127.0.0.1:8080/abs");
});

test("a relative Location is resolved before mapping", () => {
  assert.equal(mapUrl("sibling", TARGET), "/sw/http://127.0.0.1:8080/dir/sibling");
  assert.equal(mapUrl("../up", TARGET), "/sw/http://127.0.0.1:8080/up");
});

test("a protocol-relative URL on the target host maps", () => {
  assert.equal(mapUrl("//127.0.0.1:8080/x", TARGET), "/sw/http://127.0.0.1:8080/x");
});

test("a fragment survives the mapping", () => {
  assert.equal(mapUrl("/b#top", TARGET), "/sw/http://127.0.0.1:8080/b#top");
});

test("a cross-origin URL is left exactly as the origin sent it", () => {
  assert.equal(mapUrl("https://other.test/x", TARGET), "https://other.test/x");
  assert.equal(mapUrl("//other.test/x", TARGET), "//other.test/x");
  assert.equal(mapUrl("http://127.0.0.1:9999/x", TARGET), "http://127.0.0.1:9999/x");
});

test("something that is not a URL is left alone", () => {
  assert.equal(mapUrl("http://[::1", TARGET), "http://[::1");
  assert.equal(mapUrl("", TARGET), "");
});

test("what the mapping produces decodes back to the same target", () => {
  for (const value of ["/b", "/a%20b?q=x", "sibling", "http://127.0.0.1:8080/dir/x%2Fy"]) {
    const back = new URL(decode(mapUrl(value, TARGET)));
    const wanted = new URL(value, TARGET);
    assert.equal(back.href, wanted.href, value);
  }
});

test("Refresh maps its url value and keeps the delay", () => {
  assert.equal(mapRefresh("5; url=/b", TARGET), "5; url=/sw/http://127.0.0.1:8080/b");
  assert.equal(mapRefresh("0;URL=/b", TARGET), "0;URL=/sw/http://127.0.0.1:8080/b");
});

test("a Refresh without a url is left alone", () => {
  assert.equal(mapRefresh("5", TARGET), "5");
  assert.equal(mapRefresh("", TARGET), "");
});

test("a Refresh to another origin is left alone", () => {
  assert.equal(mapRefresh("0; url=https://other.test/", TARGET), "0; url=https://other.test/");
});
