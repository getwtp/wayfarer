// Who may mint, and the refusals that say why not.
//
//   node --test browser/bind-gate.test.mjs
//
// The forgeries are the point: each one is a document a page the worker proxied
// can actually create, and each must be refused. `browser/mint-gate.mjs` runs the
// same shapes in a real browser, because a predicate that is right here and
// bypassed by the browser would look exactly this green.

import test from "node:test";
import assert from "node:assert/strict";
import { mayMint, shellOf } from "./bind-gate.js";

const WORKER = "http://127.0.0.1:8090/sw.js?relay=ws%3A%2F%2F127.0.0.1%3A8081&shell=%2F";
const top = (url) => ({ url, frameType: "top-level" });

test("the shell path comes from the worker's own script URL", () => {
  assert.deepEqual(shellOf(WORKER), { ok: true, path: "/" });
  assert.deepEqual(shellOf("http://127.0.0.1:8090/sw.js?relay=x"), { ok: false, phase: "no-shell" });
  assert.deepEqual(shellOf("http://127.0.0.1:8090/sw.js?shell=index.html"), { ok: false, phase: "no-shell" });
  assert.deepEqual(shellOf("http://127.0.0.1:8090/sw.js?shell=//evil.example/"), { ok: false, phase: "no-shell" });
  assert.deepEqual(shellOf("http://127.0.0.1:8090/sw.js?shell=/sw/"), { ok: false, phase: "no-shell" });
  assert.deepEqual(shellOf("not a url"), { ok: false, phase: "no-shell" });
});

test("the shell's own document is the one that may mint", () => {
  assert.deepEqual(mayMint(top("http://127.0.0.1:8090/?relay=ws%3A%2F%2F127.0.0.1%3A8081"), WORKER), { ok: true });
});

test("no shell configured mints for nobody, and says so", () => {
  assert.deepEqual(mayMint(top("http://127.0.0.1:8090/"), "http://127.0.0.1:8090/sw.js"), {
    ok: false,
    phase: "no-shell",
  });
});

test("a nested client is not the shell", () => {
  assert.deepEqual(mayMint({ url: "http://127.0.0.1:8090/", frameType: "nested" }, WORKER), {
    ok: false,
    phase: "not-the-shell",
  });
  assert.deepEqual(mayMint({ url: "http://127.0.0.1:8090/", frameType: "none" }, WORKER), {
    ok: false,
    phase: "not-the-shell",
  });
});

test("the accepted sources are not the shell, even carrying the worker's own query", () => {
  // `/sw/up.png` and friends are what a proxied page creates; the search is the
  // worker's, copied from `controller.scriptURL`, which a page can read.
  const search = "?relay=ws%3A%2F%2F127.0.0.1%3A8081&shell=%2F";
  for (const href of [
    `http://127.0.0.1:8090/swx${search}`,
    `http://127.0.0.1:8090/sw${search}`,
    `http://127.0.0.1:8090/sw.js${search}`,
    `http://127.0.0.1:8090/sw/wt1_abc/http%3A%2F%2Fevil.example%2F${search}`,
  ]) {
    assert.deepEqual(mayMint(top(href), WORKER), { ok: false, phase: "not-the-shell" }, href);
  }
});

test("about:blank and anything unreadable is not the shell", () => {
  for (const href of ["about:blank", "about:srcdoc", "not a url", ""]) {
    assert.deepEqual(mayMint(top(href), WORKER), { ok: false, phase: "not-the-shell" }, href);
  }
  assert.deepEqual(mayMint(null, WORKER), { ok: false, phase: "not-the-shell" });
  assert.deepEqual(mayMint({ frameType: "top-level" }, WORKER), { ok: false, phase: "not-the-shell" });
});

test("a shell at a path of its own is matched exactly, not by prefix", () => {
  const worker = "http://127.0.0.1:8090/sw.js?shell=%2Fapp%2Findex.html";
  assert.deepEqual(mayMint(top("http://127.0.0.1:8090/app/index.html?x=1"), worker), { ok: true });
  assert.deepEqual(mayMint(top("http://127.0.0.1:8090/app/index.html.evil"), worker), {
    ok: false,
    phase: "not-the-shell",
  });
  assert.deepEqual(mayMint(top("http://127.0.0.1:8090/app/"), worker), { ok: false, phase: "not-the-shell" });
});
