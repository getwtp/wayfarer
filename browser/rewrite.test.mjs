// Mapping is small, and every way it can be wrong is quiet: a URL that should
// have stayed inside the prefix 404s at the harness, and a URL that should have
// been left alone silently becomes ours. Both are asserted here.
//
//   node --test browser/rewrite.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PREFIX, mapUrl, mapRefresh, mapBody, openStream } from "./rewrite.js";

const TARGET = "http://127.0.0.1:8080/dir/page";

// The worker's own decoding rule, so a mapping that cannot be decoded back is a
// test failure rather than a page that dies at run time.
const decode = (prefixed) => {
  const url = new URL(prefixed, "http://harness.test");
  const rest = url.pathname.slice("/sw/".length);
  // The prefix in these tests has no token in front; a token, when it is there,
  // is the first segment.
  const at = rest.startsWith("wt1_") ? rest.indexOf("/") + 1 : 0;
  return decodeURIComponent(rest.slice(at)) + url.hash;
};

test("a mapped URL carries the token it was mapped for", () => {
  const at = "/sw/wt1_abc/";
  assert.equal(mapUrl("/b", TARGET, at), "/sw/wt1_abc/" + encodeURIComponent("http://127.0.0.1:8080/b"));
  assert.equal(mapRefresh("5; url=/b", TARGET, at), "5; url=/sw/wt1_abc/" + encodeURIComponent("http://127.0.0.1:8080/b"));
});

test("a root-absolute Location maps back inside the prefix", () => {
  assert.equal(mapUrl("/b", TARGET, PREFIX), "/sw/http%3A%2F%2F127.0.0.1%3A8080%2Fb");
});

test("a root-absolute URL keeps its query string", () => {
  assert.equal(mapUrl("/search?q=1&p=2", TARGET, PREFIX), "/sw/http%3A%2F%2F127.0.0.1%3A8080%2Fsearch%3Fq%3D1%26p%3D2");
});

test("an absolute URL on the target origin maps", () => {
  assert.equal(mapUrl("http://127.0.0.1:8080/abs", TARGET, PREFIX), "/sw/http%3A%2F%2F127.0.0.1%3A8080%2Fabs");
});

test("a relative Location is resolved before mapping", () => {
  assert.equal(mapUrl("sibling", TARGET, PREFIX), "/sw/http%3A%2F%2F127.0.0.1%3A8080%2Fdir%2Fsibling");
  assert.equal(mapUrl("../up", TARGET, PREFIX), "/sw/http%3A%2F%2F127.0.0.1%3A8080%2Fup");
});

test("a protocol-relative URL on the target host maps", () => {
  assert.equal(mapUrl("//127.0.0.1:8080/x", TARGET, PREFIX), "/sw/http%3A%2F%2F127.0.0.1%3A8080%2Fx");
});

test("a fragment survives the mapping", () => {
  assert.equal(mapUrl("/b#top", TARGET, PREFIX), "/sw/http%3A%2F%2F127.0.0.1%3A8080%2Fb#top");
});

test("a cross-origin URL is left exactly as the origin sent it", () => {
  assert.equal(mapUrl("https://other.test/x", TARGET, PREFIX), "https://other.test/x");
  assert.equal(mapUrl("//other.test/x", TARGET, PREFIX), "//other.test/x");
  assert.equal(mapUrl("http://127.0.0.1:9999/x", TARGET, PREFIX), "http://127.0.0.1:9999/x");
});

test("something that is not a URL is left alone", () => {
  assert.equal(mapUrl("http://[::1", TARGET, PREFIX), "http://[::1");
  assert.equal(mapUrl("", TARGET, PREFIX), "");
});

test("what the mapping produces decodes back to the same target", () => {
  for (const value of ["/b", "/a%20b?q=x", "sibling", "http://127.0.0.1:8080/dir/x%2Fy"]) {
    const back = new URL(decode(mapUrl(value, TARGET, PREFIX)));
    const wanted = new URL(value, TARGET, PREFIX);
    assert.equal(back.href, wanted.href, value);
  }
});

test("Refresh maps its url value and keeps the delay", () => {
  assert.equal(mapRefresh("5; url=/b", TARGET, PREFIX), "5; url=/sw/http%3A%2F%2F127.0.0.1%3A8080%2Fb");
  assert.equal(mapRefresh("0;URL=/b", TARGET, PREFIX), "0;URL=/sw/http%3A%2F%2F127.0.0.1%3A8080%2Fb");
});

test("a Refresh without a url is left alone", () => {
  assert.equal(mapRefresh("5", TARGET, PREFIX), "5");
  assert.equal(mapRefresh("", TARGET, PREFIX), "");
});

test("a Refresh to another origin is left alone", () => {
  assert.equal(mapRefresh("0; url=https://other.test/", TARGET, PREFIX), "0; url=https://other.test/");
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
  const mapped = await mapBody("css", bytes, LONG, PREFIX, wasm);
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
    () => mapBody("html", encoder.encode("<a href=/>"), "about:blank", PREFIX, wasm),
    /the origin or prefix is not a configuration the pass can use/,
  );
});

test("a null span is reported as a bad span", async () => {
  const wasm = await rewriter();
  const nulls = { ...wasm, rwa_rewrite_html: () => -3 };
  await assert.rejects(
    () => mapBody("html", encoder.encode("<a href=/>"), TARGET, PREFIX, nulls),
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
  const mapped = await mapBody("html", encoder.encode("a"), TARGET, PREFIX, stub);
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
  assert.equal(await mapBody("css", new Uint8Array(0), TARGET, PREFIX, poison), null);
});

// The JS and JSON grammars, and the streaming pass, run against the pinned wasm
// the worker loads. The streaming calls need 0.2.0; a pinned 0.1.1 answers the
// first case with a sentence naming the pin rather than a stack trace.
test("a JavaScript string literal that is a URL is mapped", async () => {
  const wasm = await rewriter();
  const mapped = await mapBody("js", encoder.encode('fetch("/api"); const u = "rel";'), TARGET, PREFIX, wasm);
  assert.equal(new TextDecoder().decode(mapped), 'fetch("/sw/http://127.0.0.1:8080/api"); const u = "rel";');
});

test("a JSON string value that is a URL is mapped and the body stays JSON", async () => {
  const wasm = await rewriter();
  const mapped = await mapBody("json", encoder.encode('{"url":"/api","n":1}'), TARGET, PREFIX, wasm);
  const text = new TextDecoder().decode(mapped);
  assert.equal(text, '{"url":"/sw/http://127.0.0.1:8080/api","n":1}');
  assert.deepEqual(JSON.parse(text), { url: "/sw/http://127.0.0.1:8080/api", n: 1 });
});

test("a body fed in chunks through the streaming pass equals the buffered pass", async () => {
  const wasm = await rewriter();
  const body = encoder.encode('<img src="/a.png"><p>text</p><script>fetch("/api")</script>');
  const buffered = new TextDecoder().decode(await mapBody("html", body, TARGET, PREFIX, wasm));
  const stream = await openStream("html", TARGET, PREFIX, wasm);
  const pieces = [];
  try {
    for (let at = 0; at < body.length; at += 5) {
      const out = stream.push(body.subarray(at, at + 5));
      if (out.length > 0) pieces.push(out);
    }
    const tail = stream.end();
    if (tail.length > 0) pieces.push(tail);
    assert.equal(stream.skipped(), 0);
  } finally {
    stream.close();
  }
  const joined = Buffer.concat(pieces.map((piece) => Buffer.from(piece)));
  assert.equal(joined.toString("utf8"), buffered);
});

test("a stream reads back what it was given and refuses after it is closed", async () => {
  const wasm = await rewriter();
  if (typeof wasm.rwa_stream_open !== "function") {
    assert.fail("browser/rewriter.wasm predates 0.2.0: pin v0.2.0 and run `node browser/fetch-rewriter.mjs --force`");
  }
  const stream = await openStream("css", TARGET, PREFIX, wasm);
  const out = stream.push(encoder.encode("a{background:url(/bg.png)}"));
  assert.equal(new TextDecoder().decode(out), "a{background:url(/sw/http://127.0.0.1:8080/bg.png)}");
  stream.close();
  assert.throws(() => stream.push(encoder.encode("x")), /the stream is closed/);
});
