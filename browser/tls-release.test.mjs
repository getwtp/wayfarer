// Freeing a TLS handle twice must be a no-op, not a panic, and a released
// handle must say it is gone rather than look like one that failed.
//
// `wts_dealloc` hands the same pointer back to the module's allocator, and the
// allocator's own check is `unreachable` — which in a module built with
// `panic = "abort"` arrives at a caller as `RuntimeError: unreachable`, with no
// message and no stack, and as `memory access out of bounds` when it reads the
// freed chunk's header instead. `wts_free` is the silent no-op of the pair, so
// the handle half of a double free hides the buffer half. The demo's failure
// pages carried both strings for hours against Hacker News, and a channel is
// closed from several places, so a double free is the ordinary case rather than
// a strange one.
//
// `wts_state` reports `FAILED` for a handle the module does not hold, which is
// also what a genuinely failed handshake reports, so the wrapper has to carry
// the difference itself: a released handle answers `NO_HANDLE`.
//
// The wasm here is the pinned asset the browser path loads, so this is the
// module users run and not a stand-in.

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

const { Tls, NO_HANDLE } = await import("./tls.js");

/** `wts_state`'s HANDSHAKING, the state a fresh handle is in. */
const HANDSHAKING = 0;

test("freeing a handle with a live output buffer twice does not trap", async () => {
  const tls = await Tls.open("news.ycombinator.com");
  assert.equal(tls.state, HANDSHAKING, "the handle has to be live for the release to prove anything");
  assert.ok(tls.take().length > 0, "the output buffer is live and the wrapper has written through it");
  tls.free();
  assert.doesNotThrow(() => tls.free(), "the second free reached the allocator");
  assert.doesNotThrow(() => tls.free(), "and a third: the release is a state, not a count");
});

test("a released handle reports gone, not failed, and keeps nothing to give back", async () => {
  const tls = await Tls.open("news.ycombinator.com");
  tls.take();
  tls.free();
  assert.equal(
    tls.state,
    NO_HANDLE,
    "the module answers FAILED for a handle it does not hold, which is indistinguishable from a failed handshake",
  );
  assert.equal(tls.out, 0, "the output buffer's pointer must not outlive the release");
  assert.equal(tls.handle, 0, "the handle must not outlive the release");
  assert.equal(tls.error(), "the TLS handle is released", "error() must name the release, not a bare state number");
  // The data path answers for a released handle instead of trapping: a null
  // handle and a null buffer are what the module reads as "nothing here".
  assert.equal(tls.take().length, 0);
  assert.equal(tls.read().length, 0);
});

test("a free the guard somehow lets through still cannot hand the allocator a pointer it owns", async () => {
  // The regression this pins: the second free used to carry the pointer the
  // first one released. Clearing the flag is the mistake a caller or a future
  // path makes; the cleared field is what keeps the heap whole.
  const tls = await Tls.open("news.ycombinator.com");
  tls.take();
  const out = tls.out;
  tls.free();
  assert.notEqual(out, 0, "the buffer was live before the first free, so the control is not vacuous");
  tls.released = false;
  assert.doesNotThrow(() => tls.free(), "the released pointer was handed back to the allocator a second time");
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
