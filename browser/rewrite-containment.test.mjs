// A response body must not be able to steer the pass. Two shapes could, and
// both were fixed in getwtp/rewriter v0.2.1:
//
//   - a dot-segment path, `/a/../../evil.example/x`, which the pass emitted
//     inside the prefix as written; a browser collapsing it turned the URL the
//     pass vouched for into one that names another origin, and the worker
//     decoded that as its target;
//   - `<!-->` and `<!--->`, which are complete comments to a browser but which
//     the streaming scanner waited past, so every URL after one went unmapped.
//
// The tests run against `browser/rewriter.wasm`, the pinned release asset the
// worker loads, not a build of the crate in this tree — so a failure here is a
// statement about the bytes a tab runs. Both fail on v0.2.0's asset and pass on
// v0.2.1's:
//
//   REWRITER_VERSION=v0.2.0 node browser/fetch-rewriter.mjs --force
//   node --test browser/rewrite-containment.test.mjs
//   node browser/fetch-rewriter.mjs --force
//
//   node --test browser/rewrite-containment.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PREFIX, mapBody, openStream } from "./rewrite.js";

const TARGET = "http://127.0.0.1:8080/dir/page";
const ORIGIN = new URL(TARGET).origin;

// The document a mapped URL is read in: the harness origin, the token, and the
// target as the one segment the worker decodes.
const DOCUMENT = `http://harness.test${PREFIX}wt1_cap/${encodeURIComponent(TARGET)}`;
const HARNESS = new URL(DOCUMENT).origin;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const wasmPath = fileURLToPath(new URL("./rewriter.wasm", import.meta.url));

async function rewriter() {
  try {
    readFileSync(wasmPath);
  } catch {
    assert.fail("browser/rewriter.wasm is missing: run `node browser/fetch-rewriter.mjs`");
  }
  return (await WebAssembly.instantiate(readFileSync(wasmPath), {})).instance.exports;
}

// Every URL the pass emitted into a body, whichever grammar it sits in.
function emitted(out) {
  return [...out.matchAll(/\/sw\/[^"')\s<>]*/g)].map((m) => m[0]);
}

// What the browser and then the worker make of an emitted URL: resolve it
// against the document (collapsing dot segments), then decode the segment after
// /sw/, which is the target the worker would open a stream to.
function target(emittedUrl) {
  const url = new URL(emittedUrl, DOCUMENT);
  assert.equal(url.origin, HARNESS, `${emittedUrl} left the harness origin`);
  const rest = url.pathname.slice(PREFIX.length);
  const at = rest.startsWith("wt1_") ? rest.indexOf("/") + 1 : 0;
  return decodeURIComponent(rest.slice(at)) + url.hash;
}

function assertContained(out, body) {
  const urls = emitted(out);
  for (const url of urls) {
    let decoded;
    try {
      decoded = new URL(target(url));
    } catch {
      assert.fail(`${body}\nemitted ${url}, which decodes back to "${target(url)}" — not a URL`);
    }
    assert.equal(
      decoded.origin,
      ORIGIN,
      `${body}\nemitted ${url}, which a browser and the worker read as ${decoded.origin}, not the response's ${ORIGIN}`,
    );
  }
  return urls;
}

async function streamed(kind, body, size, wasm) {
  const bytes = encoder.encode(body);
  const stream = await openStream(kind, TARGET, PREFIX, wasm);
  const pieces = [];
  try {
    for (let at = 0; at < bytes.length; at += size) {
      const out = stream.push(bytes.subarray(at, at + size));
      if (out.length > 0) pieces.push(Buffer.from(out));
    }
    const tail = stream.end();
    if (tail.length > 0) pieces.push(Buffer.from(tail));
    assert.equal(stream.skipped(), 0, "the scanner skipped bytes");
  } finally {
    stream.close();
  }
  return Buffer.concat(pieces).toString("utf8");
}

test("a path that climbs is resolved inside the response's origin", async () => {
  const wasm = await rewriter();
  const bodies = {
    html: '<img src="/a/../../evil.example/x">',
    css: "a{background:url(/a/../../evil.example/x)}",
    js: 'fetch("/a/../../evil.example/x");',
    json: '{"u":"/a/../../evil.example/x"}',
  };
  for (const [kind, body] of Object.entries(bodies)) {
    const out = decoder.decode(await mapBody(kind, encoder.encode(body), TARGET, PREFIX, wasm));
    const urls = assertContained(out, `${kind}: ${body}`);
    assert.equal(urls.length, 1, `${kind}: one URL in, one out: ${out}`);
    assert.equal(
      target(urls[0]),
      `${ORIGIN}/evil.example/x`,
      `${kind}: the climb belongs to the path inside the response's origin, and no emitted URL may hold a segment a browser collapses — got ${urls[0]}`,
    );
    // The same body through the streaming pass, which has its own scanner.
    const chunked = await streamed(kind, body, 7, wasm);
    assert.equal(chunked, out, `${kind}: the streaming pass disagrees with the buffered one`);
  }
});

test("every URL a body rewrites resolves back to the response origin", async () => {
  const wasm = await rewriter();
  // Every shape a page can arrange to make the pass emit a URL that points
  // somewhere else once a browser has read it.
  const bodies = [
    '<a href="/a/../../evil.example/x">',
    '<a href="/%2e%2e/%2e%2e/evil.example/x">',
    '<a href="/..%2f..%2fevil.example/x">',
    '<a href="/../../../x.png">',
    '<a href="/a/../b.png?q=/../y">',
    '<a href="/v1.2/..a/x.png">',
    '<a href="//127.0.0.1:8080/./a/../b">',
    '<style>a{background:url(/a/../../evil.example/x)}</style>',
    '<script>fetch("/../../../evil.example/x")</script>',
    '<img src="/a/../../evil.example/x"><img src="/b.png">',
  ];
  for (const body of bodies) {
    const out = decoder.decode(await mapBody("html", encoder.encode(body), TARGET, PREFIX, wasm));
    assertContained(out, body);
    const chunked = await streamed("html", body, 5, wasm);
    assert.equal(chunked, out, `${body}: the streaming pass disagrees with the buffered one`);
    assertContained(chunked, `${body} (streamed)`);
  }
});

test("an empty comment closes, so what follows it is mapped", async () => {
  const wasm = await rewriter();
  const bodies = [
    '<!--><img src="/after.png">',
    '<!---><img src="/after.png">',
    '<p>text</p><!--><img src="/after.png"><!---><img src="/also.png">',
  ];
  for (const body of bodies) {
    const out = decoder.decode(await mapBody("html", encoder.encode(body), TARGET, PREFIX, wasm));
    assert.equal(
      emitted(out).length,
      (body.match(/src="/g) ?? []).length,
      `buffered: every URL after an empty comment is mapped: ${out}`,
    );
    // The streaming pass is the one that waited past `<!-->`; it must agree with
    // the buffered pass at every chunk boundary, which is what a body over the
    // worker's buffer runs through.
    for (const size of [1, 2, 3, 7, 64]) {
      const chunked = await streamed("html", body, size, wasm);
      assert.equal(chunked, out, `chunks of ${size} disagreed with the buffered pass: ${chunked}`);
    }
  }
  // And a comment that holds a URL still holds it: the fix closes the empty
  // forms, it does not turn a comment into markup.
  const body = '<!-- <img src="/x.png"> --><img src="/y.png">';
  const out = decoder.decode(await mapBody("html", encoder.encode(body), TARGET, PREFIX, wasm));
  assert.equal(out, `<!-- <img src="/x.png"> --><img src="${PREFIX}${ORIGIN}/y.png">`);
});
