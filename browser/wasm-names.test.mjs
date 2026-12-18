// The index a trap reports, answered from the map its release publishes.
//
//   node browser/fetch-wtls.mjs
//   node --test browser/wasm-names.test.mjs
//
// A released module is stripped, so a trap says `wasm-function[1701]` and stops
// there; `wtls.names.json` is the build's own answer for that index. The answer
// is only valid for the bytes it was built with, so it is resolved against the
// real pair — the pinned module and the map from the same build — and a map of
// some other module is refused rather than used. A pin from before releases
// published maps has no pair, and the pair tests say so instead of passing on a
// fixture.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

import { describesModule, resolveName } from "./wasm-names.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MODULE = "wtls.wasm";
const WASM = path.join(HERE, MODULE);
const MAP = path.join(HERE, "wtls.names.json");

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

// Small enough to read whole. Index 1 is a function the build never named,
// which is a different answer from an index the module does not have.
const example = {
  module: "example.wasm",
  sha256: "0".repeat(64),
  functions: 3,
  named: 2,
  names: { 0: "start", 2: "end" },
};

test("an index the build named resolves to that name", () => {
  assert.deepEqual(resolveName(example, 2), { found: true, name: "end", message: "2 -> end" });
});

test("a function the build never named is unnamed, not guessed", () => {
  const answer = resolveName(example, 1);
  assert.equal(answer.found, false);
  assert.match(answer.message, /unnamed/);
});

test("an index past the module's function space is refused", () => {
  for (const index of [3, 1701, Number.MAX_SAFE_INTEGER]) {
    const answer = resolveName(example, index);
    assert.equal(answer.found, false);
    assert.match(answer.message, /outside example\.wasm, which has 3 functions/);
  }
});

test("an index that is not a function index is refused", () => {
  for (const index of [-1, 1.5, "2", NaN, null, undefined]) {
    assert.equal(resolveName(example, index).found, false);
  }
});

test("a map that describes another module is refused", () => {
  assert.equal(describesModule(example, "example.wasm", "0".repeat(64)).ok, true);
  assert.equal(describesModule(example, "wtls.wasm", "0".repeat(64)).ok, false);
  assert.equal(describesModule(example, "example.wasm", "1".repeat(64)).ok, false);
  assert.equal(describesModule(null, "example.wasm", "0".repeat(64)).ok, false);
});

const pair =
  fs.existsSync(WASM) && fs.existsSync(MAP)
    ? { bytes: fs.readFileSync(WASM), map: JSON.parse(fs.readFileSync(MAP, "utf8")) }
    : null;
const PAIR = pair ? `${MODULE} sha256 ${sha256(pair.bytes)}, map sha256 ${sha256(fs.readFileSync(MAP))}` : null;
const NO_PAIR = "no browser/wtls.names.json: the pinned tag publishes no name map, so there is no real pair to resolve";

const pairOptions = pair ? {} : { skip: NO_PAIR };

test(`the fetched map is the build's answer for the pinned module (${PAIR ?? "no pair"})`, pairOptions, () => {
  const verdict = describesModule(pair.map, MODULE, sha256(pair.bytes));
  assert.equal(verdict.ok, true, verdict.message);
  assert.equal(pair.map.named, Object.keys(pair.map.names).length);
  assert.ok(pair.map.named <= pair.map.functions);
});

test(`every index the pair names resolves to itself (${PAIR ?? "no pair"})`, pairOptions, () => {
  let named = 0;
  let unnamed = 0;
  for (let index = 0; index < pair.map.functions; index++) {
    const answer = resolveName(pair.map, index);
    const expected = pair.map.names[index];
    if (expected === undefined) {
      unnamed++;
      assert.equal(answer.found, false, `${index} has no name but resolved to ${answer.name}`);
      assert.match(answer.message, /unnamed/);
    } else {
      named++;
      assert.equal(answer.name, expected);
    }
  }
  assert.equal(named, pair.map.named);
  assert.equal(named + unnamed, pair.map.functions);
});

test(`the first index past the pair is refused, not clamped (${PAIR ?? "no pair"})`, pairOptions, () => {
  for (const index of [pair.map.functions, pair.map.functions + 1, 1 << 20]) {
    const answer = resolveName(pair.map, index);
    assert.equal(answer.found, false);
    assert.match(answer.message, new RegExp(`outside ${MODULE}`));
  }
});

test(`a real trap names itself from the pair (${PAIR ?? "no pair"})`, pairOptions, () => {
  const module = new WebAssembly.Module(pair.bytes);
  const imports = {};
  for (const { module: from, name, kind } of WebAssembly.Module.imports(module)) {
    assert.equal(kind, "function", `${name} is an import this probe cannot stand in for`);
    (imports[from] ??= {})[name] = () => 0;
  }
  const instance = new WebAssembly.Instance(module, imports);

  let trap = null;
  try {
    instance.exports.wts_dealloc(268435440, 16);
  } catch (error) {
    trap = error;
  }
  assert.ok(trap, "wts_dealloc(268435440, 16) has to trap, or there is no trap to name");

  const frames = [...`${trap.stack ?? trap}`.matchAll(/wasm-function\[(\d+)\]/g)].map((m) => Number(m[1]));
  assert.ok(frames.length > 0, `the trap names no function index:\n${trap.stack ?? trap}`);

  const named = frames.map((index) => resolveName(pair.map, index));
  for (const answer of named) assert.equal(answer.found, true, answer.message);
  assert.ok(
    named.some((answer) => answer.name.includes("wts_dealloc")),
    `no frame resolved to wts_dealloc: ${named.map((a) => a.message).join(", ")}`,
  );
});
