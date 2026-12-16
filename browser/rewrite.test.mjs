// Mapping is small, and every way it can be wrong is quiet: a URL that should
// have stayed inside the prefix 404s at the harness, and a URL that should have
// been left alone silently becomes ours. Both are asserted here.
//
//   node --test browser/rewrite.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PREFIX, mapUrl, mapRefresh, mapBody } from "./rewrite.js";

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

// The body pass runs as the pinned release asset the worker loads —
// browser/rewriter.wasm, not a build of a crate in this tree — so these cases
// drive that file. A missing one is a failure with the command that fetches it,
// because a suite that skips is a suite that stops noticing.
const wasmPath = fileURLToPath(new URL("./rewriter.wasm", import.meta.url));
const encoder = new TextEncoder();
let core = null;

async function rewriter() {
  if (!core) {
    try {
      readFileSync(wasmPath);
    } catch {
      assert.fail("browser/rewriter.wasm is missing: run `node browser/rewriter.wasm`'s fetcher, `node browser/fetch-rewriter.mjs`");
    }
    core = (await WebAssembly.instantiate(readFileSync(wasmPath), {})).instance.exports;
  }
  return core;
}

// The shape the worker used to guess at with `len * 9 + 4096`: a CSS body of
// one-byte values against an origin long enough that each mapped value is 70
// bytes, eleven and a half times what it replaces. rwa_bound is computed for
// exactly this; the old constant is short by 200 KiB here.
const LONG = "http://a-very-long-origin-name-for-the-worst-case-density.example:8080/dir/page";
const DENSE = `a{b:url(/)${",url(/)".repeat(11999)}}`;

test("a body at the bound's own worst-case density is mapped whole", async () => {
  const wasm = await rewriter();
  const bytes = encoder.encode(DENSE);
  const origin = encoder.encode(new URL(LONG).origin);
  const bound = wasm.rwa_bound(bytes.length, origin.length, encoder.encode(PREFIX).length);
  const mapped = await mapBody("css", bytes, LONG, wasm);
  const text = new TextDecoder().decode(mapped);
  assert.equal(text.split(`/sw/${new URL(LONG).origin}/`).length - 1, 12000, "every value mapped");
  assert.ok(mapped.length <= bound, `${mapped.length} bytes came back inside a ${bound}-byte bound`);
  const guess = bytes.length * 9 + 4096;
  assert.ok(
    mapped.length > guess,
    `the old guess (${guess}) would have refused this body: it maps to ${mapped.length} bytes`,
  );
});

test("a configuration the pass cannot use is named, not swallowed", async () => {
  // `about:blank` has the opaque origin `null`, which is not an absolute URL.
  const wasm = await rewriter();
  await assert.rejects(
    () => mapBody("html", encoder.encode("<a href=/>"), "about:blank", wasm),
    /the origin or prefix is not a configuration the pass can use/,
  );
});

test("a null span is reported as a bad span", async () => {
  const wasm = await rewriter();
  const nulls = { ...wasm, rwa_rewrite_html: () => -3 };
  await assert.rejects(
    () => mapBody("html", encoder.encode("<a href=/>"), TARGET, nulls),
    /a span the pass needed was null/,
  );
});

test("a short output is retried with more room, not passed through", async () => {
  const memory = { buffer: new ArrayBuffer(64) };

  const allocs = [];
  let calls = 0;
  const stub = {
    memory,
    rwa_alloc: (n) => {
      allocs.push(n);
      return 0;
    },
    rwa_dealloc: () => {},
    rwa_bound: (len) => len * 4,
    rwa_rewrite_html: () => {
      calls += 1;
      if (calls === 1) return -1;
      new Uint8Array(memory.buffer).set(encoder.encode("ok"), 0);
      return 2;
    },
  };
  const mapped = await mapBody("html", encoder.encode("a"), TARGET, stub);
  assert.equal(new TextDecoder().decode(mapped), "ok");
  assert.equal(calls, 2, "one retry, not a guess");
  assert.deepEqual(allocs.slice(-1), [8], "the second buffer is twice the bound");
});

test("an empty body is returned without loading the module", async () => {
  const poison = {
    get rwa_alloc() {
      throw new Error("the module was loaded for a body of no bytes");
    },
  };
  assert.equal(await mapBody("css", new Uint8Array(0), TARGET, poison), null);
});
