// The worker's half of the sandbox, without a browser: where the tag goes, what
// it carries, and what it must not change about the origin's document.

import test from "node:test";
import assert from "node:assert/strict";
import { attachSandbox } from "./attach.js";

const scope = () => {
  const listeners = [];
  return { addEventListener: (type, listener) => listeners.push({ type, listener }), listeners };
};

const sandbox = (cookie = "") =>
  attachSandbox({ scope: scope(), tokens: { verify: () => ({ ok: false }) }, jar: { headerFor: () => cookie || null, store() {} } });

const text = (bytes) => new TextDecoder().decode(bytes);
const bytes = (text) => new TextEncoder().encode(text);
const target = new URL("http://localhost:4000/page.html");

test("the tag goes after the doctype, where the parser expects content", () => {
  const out = text(sandbox().enter(bytes("<!doctype html><html><body>x</body></html>"), target));
  assert.match(out, /^<!doctype html><script src="\/sandbox\/boot\.js" data-cookies=""><\/script><html>/);
});

test("a doctype with spaces and a BOM survives", () => {
  const source = "\ufeff  <!DOCTYPE html>\n<html></html>";
  const raw = sandbox().enter(bytes(source), target);
  // `TextDecoder` strips a leading BOM, so the bytes are what is checked here.
  assert.deepEqual([...raw.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  const out = text(raw);
  assert.ok(out.startsWith("  <!DOCTYPE html>"));
  assert.ok(out.includes('<script src="/sandbox/boot.js"'));
  assert.ok(out.endsWith("\n<html></html>"));
});

test("a document with no doctype still gets the tag first", () => {
  const out = text(sandbox().enter(bytes("<p>hello</p>"), target));
  assert.match(out, /^<script src="\/sandbox\/boot\.js"[^>]*><\/script><p>hello<\/p>$/);
});

test("the document's own bytes are unchanged around the insertion", () => {
  const source = '<!doctype html><meta charset="utf-8"><title>t</title><script>var a = 1;</script>';
  const out = text(sandbox("sid=abc").enter(bytes(source), target));
  const start = out.indexOf(">", out.indexOf("<!doctype html>")) + 1;
  const end = out.indexOf("</script>", start) + "</script>".length;
  assert.equal(out.slice(0, start), "<!doctype html>");
  assert.equal(out.slice(end), source.slice("<!doctype html>".length));
});

test("the cookie snapshot crosses as base64url bytes, and decodes back", () => {
  const cookie = "sid=abc; theme=dark";
  const out = text(sandbox(cookie).enter(bytes("<!doctype html><p>x</p>"), target));
  const encoded = /data-cookies="([^"]*)"/.exec(out)[1];
  assert.match(encoded, /^[A-Za-z0-9_-]*$/, "the attribute is base64url, so no quote or entity can break out");
  const base = encoded.replace(/-/g, "+").replace(/_/g, "/");
  const binary = Buffer.from(base + "=".repeat((4 - (base.length % 4)) % 4), "base64");
  assert.equal(binary.toString("utf8"), cookie);
});

test("no cookie is an empty attribute, not a missing one", () => {
  const out = text(sandbox().enter(bytes("<!doctype html>"), target));
  assert.ok(out.includes('data-cookies=""'));
});

// A page past the buffer is streamed, so its first bytes arrive in pieces and the
// splice has to happen across them: the tag goes where a held body puts it, after
// the doctype, even when the doctype itself straddles a chunk boundary. Both paths
// carry one tag, once, in the same form; the boundary is where a body stops being
// held.
const CAP = 2 * 1024 * 1024;

const bodyOf = (length) => {
  const head = "<!doctype html><html><head><title>t</title></head><body>";
  const tail = "</body></html>";
  const pad = "x".repeat(Math.max(0, length - head.length - tail.length));
  return bytes(head + pad + tail);
};

const tagOf = (out) => /<script src="\/sandbox\/boot\.js"[^>]*><\/script>/g.exec(out)?.[0] ?? null;

test("a body under the buffer, at it, and past it all carry the same tag exactly once", () => {
  const small = text(sandbox("sid=abc").enter(bodyOf(1024), target));
  const atCap = text(sandbox("sid=abc").enter(bodyOf(CAP), target));
  const past = text(sandbox("sid=abc").enter(bodyOf(CAP + 1), target));
  const tag = tagOf(small);
  assert.ok(tag, "a small document carries the tag");
  for (const [name, out] of [["at the cap", atCap], ["past the cap", past]]) {
    assert.equal(tagOf(out), tag, `${name}: the tag is the same bytes as a small document's`);
    assert.equal(out.split(tag).length - 1, 1, `${name}: exactly one tag`);
  }
  assert.equal(atCap.length, bodyOf(CAP).length + tag.length);
  assert.equal(past.length, bodyOf(CAP + 1).length + tag.length);
});

test("a streamed document's tag goes after its doctype, exactly where a held body puts it", async () => {
  const source = bodyOf(CAP + 1);
  const out = text(await streamAll(sandbox("sid=abc").stream(chunksOf(source, 64 * 1024), target)));
  const tag = tagOf(out);
  assert.ok(tag, "the document carries the tag");
  assert.equal(tag, tagOf(text(sandbox("sid=abc").enter(source, target))), "and it is the same tag as a held body's");
  assert.equal(out.split(tag).length - 1, 1, "exactly once, however many pieces the body arrives in");
  assert.equal(out.slice(0, out.indexOf(tag)), "<!doctype html>", "the doctype is still the first thing the parser sees");
  assert.equal(
    out.slice(out.indexOf(tag) + tag.length),
    text(source).slice("<!doctype html>".length),
    "the document's own bytes are untouched behind it",
  );
});

test("a doctype split across the chunk boundary lands where a whole one does", async () => {
  const source = "<!doctype html><html><body>x</body></html>";
  const doctype = "<!doctype html>";
  const whole = text(sandbox("sid=abc").enter(bytes(source), target));
  for (let at = 1; at <= doctype.length; at++) {
    const inner = pieces([bytes(source.slice(0, at)), bytes(source.slice(at))]);
    assert.equal(text(await streamAll(sandbox("sid=abc").stream(inner, target))), whole, `split at ${at} of ${doctype.length}`);
  }
  const dribbled = [...bytes(source)].map((byte) => Uint8Array.of(byte));
  assert.equal(text(await streamAll(sandbox("sid=abc").stream(pieces(dribbled), target))), whole, "one byte per chunk");
});

test("a BOM and the whitespace after it survive a doctype that arrives in pieces", async () => {
  const source = [
    String.fromCharCode(0xfeff) +
      "  " +
      "<!DOCTYPE html PUBLIC " +
      "'-//W3C//DTD XHTML 1.0 Strict//EN'" +
      " 'http://www.w3.org/TR/xhtml1/DTD/xhtml1-strict.dtd'",
    "<html></html>",
  ].join(String.fromCharCode(10));
  const raw = bytes(source);
  const whole = text(sandbox("sid=abc").enter(raw, target));
  for (const cut of [1, 2, 3, 4, 5, 6, 20, 60, raw.length - 1]) {
    const out = text(await streamAll(sandbox("sid=abc").stream(pieces([raw.subarray(0, cut), raw.subarray(cut)]), target)));
    assert.equal(out, whole, `split at ${cut}`);
  }
});

test("a streamed document with no doctype keeps the tag first and gains no doctype", async () => {
  const source = "<p>hello</p>";
  const out = text(await streamAll(sandbox().stream(pieces([bytes("<p>he"), bytes("llo</p>")]), target)));
  assert.equal(out, '<script src="/sandbox/boot.js" data-cookies=""></script>' + source);
  assert.ok(!/doctype/i.test(out), "nothing here invented one");
});

test("a stream that ends inside a doctype is placed the way a held body places it", async () => {
  for (const source of ["<!doc", "<!doctype html", "   ", ""]) {
    const held = text(sandbox().enter(bytes(source), target));
    const streamed = text(await streamAll(sandbox().stream(pieces([bytes(source.slice(0, 2)), bytes(source.slice(2))]), target)));
    assert.equal(streamed, held, JSON.stringify(source));
  }
});

test("the leading bytes a stream holds stay bounded, and the document is still whole", async () => {
  const open = "<!doctype" + " ".repeat(8192);
  const noClose = bytes(open + "<p>x</p>");
  const out = text(await streamAll(sandbox().stream(chunksOf(noClose, 512), target)));
  assert.equal(out, '<script src="/sandbox/boot.js" data-cookies=""></script>' + text(noClose), "a doctype with no `>` is not one");

  const spaces = bytes(" ".repeat(8192) + "<p>x</p>");
  const placed = text(await streamAll(sandbox().stream(chunksOf(spaces, 512), target)));
  assert.equal(placed, text(sandbox().enter(spaces, target)), "and neither is a run of whitespace with nothing after it");
});

function pieces(list) {
  return new ReadableStream({
    start(controller) {
      for (const piece of list) if (piece.length > 0) controller.enqueue(piece);
      controller.close();
    },
  });
}

function chunksOf(source, size) {
  const list = [];
  for (let at = 0; at < source.length; at += size) list.push(source.subarray(at, Math.min(at + size, source.length)));
  return pieces(list);
}

async function streamAll(stream) {
  const reader = stream.getReader();
  const read = [];
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    read.push(value);
  }
  return concatAll(read);
}

function concatAll(pieces) {
  const total = pieces.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const piece of pieces) {
    out.set(piece, at);
    at += piece.length;
  }
  return out;
}
