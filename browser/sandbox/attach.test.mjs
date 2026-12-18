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
