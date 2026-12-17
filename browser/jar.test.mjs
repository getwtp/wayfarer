// The jar is small enough to be obvious and fiddly enough to be wrong: path
// matching, expiry and domain rejection are all places a cookie quietly stops
// being sent, which the corpus sees only as an unexplained missing login.
//
//   node --test browser/jar.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { createJar } from "./jar.js";

const at = (ms) => () => ms;

test("a cookie comes back for the host that set it", () => {
  const jar = createJar(at(1000));
  jar.store("http://example.com", ["sid=abc; Path=/"]);
  assert.equal(jar.headerFor("http://example.com", "/"), "sid=abc");
});

test("a cookie never crosses to another host", () => {
  const jar = createJar(at(1000));
  jar.store("http://example.com", ["sid=abc; Path=/"]);
  assert.equal(jar.headerFor("http://other.test", "/"), null);
  assert.equal(jar.headerFor("http://sub.example.com", "/"), null);
});

test("path scoping decides which requests carry it", () => {
  const jar = createJar(at(1000));
  jar.store("http://example.com", ["scoped=1; Path=/app"]);
  assert.equal(jar.headerFor("http://example.com", "/app"), "scoped=1");
  assert.equal(jar.headerFor("http://example.com", "/app/page"), "scoped=1");
  assert.equal(jar.headerFor("http://example.com", "/apple"), null);
  assert.equal(jar.headerFor("http://example.com", "/"), null);
});

test("the longest path wins when two cookies share a name", () => {
  const jar = createJar(at(1000));
  jar.store("http://example.com", ["who=root; Path=/", "who=app; Path=/app"]);
  assert.equal(jar.headerFor("http://example.com", "/app/x"), "who=app; who=root");
});

test("an expired cookie is dropped and never sent", () => {
  let clock = 10_000;
  const jar = createJar(() => clock);
  jar.store("http://example.com", ["gone=1; Path=/; Max-Age=0"]);
  assert.equal(jar.headerFor("http://example.com", "/"), null);

  jar.store("http://example.com", ["later=1; Path=/; Max-Age=60"]);
  assert.equal(jar.headerFor("http://example.com", "/"), "later=1");

  clock += 61_000;
  assert.equal(jar.headerFor("http://example.com", "/"), null);
});

test("a Domain that is not this host is refused", () => {
  const jar = createJar(at(1000));
  jar.store("http://example.com", ["evil=1; Path=/; Domain=other.test"]);
  assert.equal(jar.headerFor("http://example.com", "/"), null);
  jar.store("http://www.example.com", ["fine=1; Path=/; Domain=.example.com"]);
  assert.equal(jar.headerFor("http://www.example.com", "/"), "fine=1");
});

test("the jar stays bounded per host", () => {
  const jar = createJar(at(1000));
  const many = Array.from({ length: 200 }, (_, i) => `c${i}=v; Path=/`);
  jar.store("http://example.com", many);
  assert.ok(jar.size("http://example.com") <= 64, `kept ${jar.size("http://example.com")}`);
  const header = jar.headerFor("http://example.com", "/");
  assert.ok(header.length <= 8 * 1024);
});

test("two ports on one host are two credential sets", () => {
  const jar = createJar();
  jar.store("http://127.0.0.1:8080", ["a=1; Path=/"]);
  assert.equal(jar.headerFor("http://127.0.0.1:9090", "/"), null);
  assert.equal(jar.headerFor("http://127.0.0.1:8080", "/"), "a=1");
});

// The origin sends a field that is only terminated by a bare LF. It is one line
// to a reader that accepts LF, and RFC 9112 §2.2 says a recipient may accept it;
// reading only CRLF makes it one Set-Cookie whose value carries the next field,
// and the jar would replay both inside a Cookie: line it built itself.
test("a bare LF in a Set-Cookie is not part of the value", () => {
  const jar = createJar(at(1000));
  jar.store("http://example.com", ["sid=abc\nHost: evil.example"]);
  const header = jar.headerFor("http://example.com", "/");
  assert.equal(header, null, `stored and replayed ${JSON.stringify(header)}`);
});

test("a bare CR in a Set-Cookie is not part of the value", () => {
  const jar = createJar(at(1000));
  jar.store("http://example.com", ["sid=abc\rHost: evil.example"]);
  assert.equal(jar.headerFor("http://example.com", "/"), null);
});

test("the refusal is the field, not the jar: a good cookie beside it still comes back", () => {
  const jar = createJar(at(1000));
  jar.store("http://example.com", ["sid=abc\nHost: evil.example", "kept=1; Path=/"]);
  assert.equal(jar.headerFor("http://example.com", "/"), "kept=1");
});
