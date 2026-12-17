// The URL a proxied page may write, and every answer to it.
//
// These are the worker's own decoding rules, so a change that lets a page name an
// origin it holds no token for — or that forwards the token upstream — fails here
// rather than in a browser somebody has to watch.

import assert from "node:assert/strict";
import test from "node:test";

import { createTokens } from "./token.js";
import { targetFor, refusal, PHASE_HEADER } from "./proxy-url.js";
import { requestHead } from "./request.js";

const origin = "http://127.0.0.1:8080";
const other = "http://localhost:9090";
const document = `${origin}/dir/page`;
const at = (token, target) => `/sw/${token}/${encodeURIComponent(target)}`;

test("a token decodes the target it is bound to", () => {
  const tokens = createTokens();
  const { token, origin: bound } = tokens.mint(document);
  const parsed = targetFor(at(token, `${origin}/a/b?q=1`), "", tokens);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.target.href, `${origin}/a/b?q=1`);
  assert.equal(bound, origin);
  assert.equal(parsed.prefix, `/sw/${token}/`);
});

test("the target is one segment, so the query travels inside it", () => {
  const tokens = createTokens();
  const { token } = tokens.mint(document);
  const url = new URL(at(token, `${origin}/a?q=1`), "https://harness.test");
  assert.equal(url.pathname.split("/").length, 4, `the target split into segments: ${url.pathname}`);
  assert.equal(targetFor(url.pathname, url.search, tokens).target.href, `${origin}/a?q=1`);
});

test("a request line carries the target's path and nothing of the token", () => {
  const tokens = createTokens();
  const { token } = tokens.mint(document);
  const parsed = targetFor(at(token, `${origin}/a/b?q=1`), "", tokens);
  assert.equal(parsed.ok, true);
  const request = new Request(`https://harness.test${at(token, `${origin}/a/b?q=1`)}`);
  const head = requestHead(request, parsed.target, { cookie: null, length: 0 });
  const line = head.split("\r\n")[0];
  assert.equal(line, "GET /a/b?q=1 HTTP/1.1");
  assert.ok(!head.includes(token), "the token reached the origin");
  assert.ok(!head.includes("wt1_"), "some form of the token reached the origin");
});

test("a URL the page left relative resolves against the document it was minted for", () => {
  const tokens = createTokens();
  const { token } = tokens.mint(document);
  const parsed = targetFor(`/sw/${token}/img.png`, "", tokens);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.target.href, `${origin}/dir/img.png`);
});

test("a navigation moves the base, a subresource does not", () => {
  const tokens = createTokens();
  const { token } = tokens.mint(document);
  const moved = targetFor(at(token, `${origin}/deep/page`), "", tokens);
  tokens.navigate(token, moved.target);
  const parsed = targetFor(`/sw/${token}/x.css`, "", tokens);
  assert.equal(parsed.target.href, `${origin}/deep/x.css`);
  // A subresource is resolved by targetFor alone; the base only moves when the
  // worker is told a navigation happened.
  assert.equal(targetFor(`/sw/${token}/y.css`, "", tokens).target.href, `${origin}/deep/y.css`);
});

test("dot segments cannot name another origin", () => {
  const tokens = createTokens();
  const { token } = tokens.mint(document);
  // What ../../localhost:9090/secret becomes once the browser has collapsed it
  // inside a prefix whose target used to be raw segments.
  const parsed = targetFor(`/sw/${token}/http:/localhost:9090/secret`, "", tokens);
  assert.deepEqual([parsed.ok, parsed.phase], [false, "token-mismatch"]);
  // And the protocol-relative form, which is a path until it is resolved.
  const relative = targetFor(`/sw/${token}/${encodeURIComponent("//localhost:9090/x")}`, "", tokens);
  assert.deepEqual([relative.ok, relative.phase], [false, "token-mismatch"]);
});

test("a token whose encoded origin was edited is a mismatch, not a grant", () => {
  const tokens = createTokens();
  const { token } = tokens.mint(document);
  const id = token.slice(0, token.indexOf("."));
  const forged = `${id}.${Buffer.from(origin).toString("base64url")}`;
  assert.equal(token, forged, "the fixture did not build a different token");
  const edited = `${id}.${Buffer.from(other).toString("base64url")}`;
  const parsed = targetFor(at(edited, `${origin}/secret`), "", tokens);
  assert.deepEqual([parsed.ok, parsed.phase], [false, "token-mismatch"]);
});

test("a token this worker never issued is unknown", () => {
  const tokens = createTokens();
  const parsed = targetFor(at("wt1_00112233445566778899aabbccddeeff.eA", `${origin}/`), "", tokens);
  assert.deepEqual([parsed.ok, parsed.phase], [false, "token-unknown"]);
  assert.equal(targetFor("/sw/no-slash-here", "", tokens).phase, "token-unknown");
});

test("a token goes quiet an hour after the last request", () => {
  let clock = 1_000_000;
  const tokens = createTokens(() => clock);
  const { token } = tokens.mint(document);
  clock += 59 * 60 * 1000;
  assert.equal(targetFor(at(token, `${origin}/a`), "", tokens).ok, true, "still in use");
  clock += 59 * 60 * 1000;
  assert.equal(targetFor(at(token, `${origin}/b`), "", tokens).ok, true, "the use above moved the window");
  clock += 61 * 60 * 1000;
  assert.equal(targetFor(at(token, `${origin}/c`), "", tokens).phase, "token-expired");
});

test("the three refusals are three different answers, and none names an origin", async () => {
  const bodies = {};
  for (const phase of ["token-unknown", "token-expired", "token-mismatch"]) {
    const response = refusal(phase);
    assert.equal(response.status, 403);
    assert.equal(response.headers.get(PHASE_HEADER), phase);
    bodies[phase] = await response.text();
    assert.ok(bodies[phase].includes(phase), `${phase} is not named in its own answer`);
    assert.ok(!bodies[phase].includes("127.0.0.1"), `${phase} leaked an origin`);
    assert.ok(!bodies[phase].includes("localhost"), `${phase} leaked an origin`);
  }
  assert.equal(new Set(Object.values(bodies)).size, 3, "two refusals read the same");
});

test("a target that is not http or https is not proxied", () => {
  const tokens = createTokens();
  const { token } = tokens.mint(document);
  const parsed = targetFor(at(token, "file:///etc/passwd"), "", tokens);
  assert.deepEqual([parsed.ok, parsed.phase], [false, "bad-scheme"]);
  assert.equal(targetFor(`/sw/${token}/%E0%A4%A`, "", tokens).phase, "bad-url");
});
