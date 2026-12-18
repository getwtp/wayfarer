// Freeing a TLS handle twice must be a no-op, not a panic.
//
// `wts_dealloc` hands the same pointer back to the module's allocator, and the
// allocator's own check is `unreachable` — which in a module built with
// `panic = "abort"` arrives at a caller as `RuntimeError: unreachable`, with no
// message and no stack, and as `memory access out of bounds` when it reads the
// freed chunk's header instead. The demo's failure pages carried both strings for
// hours against Hacker News, and a channel is closed from several places, so a
// double free is the ordinary case rather than a strange one.
//
// The wasm here is the pinned asset the browser path loads, so this is the module
// users run and not a stand-in.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WASM = await readFile(path.join(HERE, "wtls.wasm"));

globalThis.fetch = async (url) => {
  if (String(url).includes("wtls.wasm")) {
    return {
      ok: true,
      status: 200,
      arrayBuffer: async () => WASM.buffer.slice(WASM.byteOffset, WASM.byteOffset + WASM.byteLength),
    };
  }
  throw new Error(`no fetch for ${url}`);
};

const { Tls } = await import("./tls.js");

test("freeing a handle twice does not trap", async () => {
  const tls = await Tls.open("news.ycombinator.com");
  tls.free();
  assert.doesNotThrow(() => tls.free(), "the second free reached the allocator");
});

test("closing a handle after it is freed does not trap", async () => {
  const tls = await Tls.open("news.ycombinator.com");
  tls.close();
  tls.free();
  assert.doesNotThrow(() => tls.close());
  assert.doesNotThrow(() => tls.free());
});

test("the module still traps on a genuine double free, so this is the guard and not a fence", async () => {
  // The control: the same wasm, freed the same way, with the guard bypassed.
  const { instance } = await WebAssembly.instantiate(WASM, {
    env: {
      wts_random: (ptr, len) => {
        new Uint8Array(instance.exports.memory.buffer).fill(7, ptr, ptr + len);
        return 0;
      },
      wts_now_millis: () => Date.now(),
    },
  });
  const core = instance.exports;
  const name = new TextEncoder().encode("news.ycombinator.com");
  const ptr = core.wts_alloc(name.length);
  new Uint8Array(core.memory.buffer).set(name, ptr);
  const handle = core.wts_new(ptr, name.length);
  core.wts_dealloc(ptr, name.length);
  const out = core.wts_alloc(16384);
  core.wts_dealloc(out, 16384);
  core.wts_free(handle);
  assert.throws(
    () => core.wts_dealloc(out, 16384),
    (error) => {
      assert.match(String(error), /unreachable|out of bounds/);
      return true;
    },
    "the pinned wtls.wasm no longer traps on a double free, so this test has stopped proving anything",
  );
});
