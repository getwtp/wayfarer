// Prefix mapping: keeping a URL that points at the target origin inside /sw/.
//
// This is the worker's only rewrite, and it stays a mapping pass. A URL is
// resolved against the response's target, compared to that target's origin, and
// re-expressed in the prefix when it points there. Nothing else in the response
// is read, and a URL that leaves the target — a cross-origin redirect, an
// absolute link to another site — is returned exactly as the origin sent it.
//
// Without this, a root-absolute `Location: /b` resolves against the harness
// origin, leaves /sw/ entirely, and lands on the harness 404.

export const PREFIX = "/sw/";

// The shape the harness and the worker already agree on:
// /sw/<token>/<target>. The token is the page's permission for the one origin it
// is bound to, and it travels with every mapped URL so a link inside a proxied
// page is still one that page may follow. index.html builds the same shape, so a
// mapped URL is indistinguishable from one the page asked for itself.
//
// The target is one percent-encoded segment, not raw segments: from a document
// whose whole target is one segment, `..` can only move within /sw/<token>/, so
// a relative URL cannot name a target of its own. A literal % in the target path
// is encoded with it and decodes exactly once, which is what keeps /dir/x%2Fy
// from coming back as /dir/x/y.
export function insidePrefix(url, prefix) {
  return prefix + encodeURIComponent(url.origin + url.pathname + url.search) + url.hash;
}

// Resolve `value` the way the browser would — against the response's URL — and
// return the prefixed form when the result stays on that origin.
export function mapUrl(value, target, prefix) {
  const raw = String(value).trim();
  if (raw === "") return value;
  const base = new URL(target);
  let next;
  try {
    next = new URL(raw, base);
  } catch {
    return value;
  }
  if (next.origin !== base.origin) return value;
  return insidePrefix(next, prefix);
}

// The body pass is the same rules over markup, CSS, JavaScript and JSON, run
// inside the rewriter crate: the crate owns the grammar, the worker owns the
// bytes it hands over.
const REWRITER = "/rewriter.wasm";
let rewriter = null;

function load() {
  if (!rewriter) {
    rewriter = (async () => {
      const bytes = await (await fetch(REWRITER)).arrayBuffer();
      const { instance } = await WebAssembly.instantiate(bytes, {});
      return instance.exports;
    })().catch((err) => {
      rewriter = null;
      throw err;
    });
  }
  return rewriter;
}

// What the ABI's negative returns mean, from getwtp/rewriter's src/abi.rs: -1
// the output did not fit, -2 a configuration the pass cannot use, -3 a span it
// cannot read. One code for all three — which is what this call used to get —
// cannot tell a retry from a bug, so a bad origin looked exactly like a full
// buffer and the page was served unmapped with nothing saying why.
const SHORT_OUTPUT = -1;
const BAD_CONFIG = -2;
const BAD_SPAN = -3;
const BAD_HANDLE = -4;
const STREAM_FULL = -5;
const OUTPUT_FULL = -6;

function why(code) {
  if (code === BAD_CONFIG) return "the origin or prefix is not a configuration the pass can use";
  if (code === BAD_SPAN) return "a span the pass needed was null";
  if (code === BAD_HANDLE) return "the stream handle is not open";
  if (code === STREAM_FULL) return "every stream slot is in use";
  if (code === OUTPUT_FULL) return "more output was pending than the stream holds";
  return `the pass returned ${code}`;
}

// The kind numbers are the ABI's, from the crate's `stream::Kind`: a host names
// a grammar by number across the boundary.
const KINDS = { html: 0, css: 1, js: 2, json: 3 };

// Which export maps a body of each kind. Three of them are the buffered pass;
// the kind is the grammar, not the size.
const PASSES = {
  html: "rwa_rewrite_html",
  css: "rwa_rewrite_css",
  js: "rwa_rewrite_js",
  json: "rwa_rewrite_json",
};

// Returns the rewritten body, or null when there is nothing to rewrite, and
// throws with the ABI's own reason when the pass refuses — so the caller can
// pass bytes through rather than serving a page it cannot vouch for, and can
// say why it did.
//
// `core` is the instantiated module. The worker passes nothing and the loader
// supplies it, because a service worker cannot read a file; a test passes the
// same wasm read from disk.
export async function mapBody(kind, bytes, target, prefix, core) {
  // A body of no bytes arrives as it left: the pass answers 0 for one whatever
  // the configuration is, and loading the wasm to be told so is waste.
  if (bytes.length === 0) return null;
  const wasm = core ?? (await load());
  const encoder = new TextEncoder();
  const origin = encoder.encode(new URL(target).origin);
  const prefixBytes = encoder.encode(prefix);
  const originLen = Math.max(origin.length, 1);
  const input = wasm.rwa_alloc(bytes.length);
  const originPtr = wasm.rwa_alloc(originLen);
  const prefixPtr = wasm.rwa_alloc(prefixBytes.length);
  // rwa_bound is the rewriter's own worst case for a body this length, so one
  // allocation covers it. `len * 9 + 4096` was a guess, and a dense body
  // against a long origin is past it.
  let cap = wasm.rwa_bound(bytes.length, origin.length, prefixBytes.length);
  let out = wasm.rwa_alloc(cap);
  try {
    const mem = new Uint8Array(wasm.memory.buffer);
    mem.set(bytes, input);
    if (origin.length > 0) mem.set(origin, originPtr);
    mem.set(prefixBytes, prefixPtr);
    const rewrite = wasm[PASSES[kind] ?? PASSES.html];
    if (typeof rewrite !== "function") {
      // A pinned rewriter older than the grammar: a sentence naming the pin is
      // what the worker's console should hold, not a TypeError from a missing
      // export.
      throw new Error(`rewrite: the pinned rewriter has no ${kind} pass; pin 0.2.0`);
    }
    for (let attempt = 0; ; attempt += 1) {
      const n = rewrite(input, bytes.length, originPtr, origin.length, prefixPtr, prefixBytes.length, out, cap);
      if (n >= 0) return new Uint8Array(wasm.memory.buffer).slice(out, out + n);
      if (n !== SHORT_OUTPUT) throw new Error(`rewrite: ${why(n)}`);
      // A short answer after rwa_bound is not something to keep guessing at:
      // grow once, and treat a second one as the bug it would be.
      if (attempt > 0) throw new Error(`rewrite: no capacity was enough (${cap} bytes)`);
      wasm.rwa_dealloc(out, cap);
      cap *= 2;
      out = wasm.rwa_alloc(cap);
    }
  } finally {
    wasm.rwa_dealloc(input, bytes.length);
    wasm.rwa_dealloc(originPtr, originLen);
    wasm.rwa_dealloc(prefixPtr, prefixBytes.length);
    wasm.rwa_dealloc(out, cap);
  }
}

// `Refresh: 5; url=/b` is a redirect the browser applies without a status line.
// Only the url= value is mapped; the delay belongs to the origin.
const REFRESH = /^(\s*)([^;,]+?)(\s*;\s*url\s*=\s*)(\S+)(\s*)$/i;

export function mapRefresh(value, target, prefix) {
  const m = REFRESH.exec(String(value));
  if (!m) return value;
  return m[1] + m[2] + m[3] + mapUrl(m[4], target, prefix) + m[5];
}

// --- the streaming pass -----------------------------------------------------
//
// A body bigger than BODY_CAP is not held: the same grammars run over chunks,
// holding at most the rewriter's carry (64 KiB) per stream. The worker reads a
// chunk, pushes it, drains what the pass produced, and hands that on; the cap
// stops being where rewriting ends and becomes a fast path for small bodies.

// The buffer output is drained into. One read of this size covers what a
// 16 KiB write can expand to for any origin this worker serves; a bigger write
// is drained in a loop, never refused.
const STREAM_OUT = 64 * 1024;

export async function openStream(kind, target, prefix, core) {
  const wasm = core ?? (await load());
  if (typeof wasm.rwa_stream_open !== "function") {
    throw new Error("rewrite: the pinned rewriter has no streaming pass; pin 0.2.0");
  }
  const encoder = new TextEncoder();
  const origin = encoder.encode(new URL(target).origin);
  const prefixBytes = encoder.encode(prefix);
  const originLen = Math.max(origin.length, 1);
  const prefixLen = Math.max(prefixBytes.length, 1);
  const originPtr = wasm.rwa_alloc(originLen);
  const prefixPtr = wasm.rwa_alloc(prefixLen);
  const mem = () => new Uint8Array(wasm.memory.buffer);
  mem().set(origin, originPtr);
  mem().set(prefixBytes, prefixPtr);
  const handle = wasm.rwa_stream_open(
    KINDS[kind] ?? KINDS.html,
    originPtr,
    origin.length,
    prefixPtr,
    prefixBytes.length,
  );
  wasm.rwa_dealloc(originPtr, originLen);
  wasm.rwa_dealloc(prefixPtr, prefixLen);
  if (handle < 0) throw new Error(`rewrite: the streaming pass refused to open (${why(handle)})`);

  const outPtr = wasm.rwa_alloc(STREAM_OUT);
  let closed = false;

  const drain = () => {
    const pieces = [];
    for (;;) {
      const pending = wasm.rwa_stream_pending(handle);
      if (pending < 0) throw new Error(`rewrite: ${why(pending)}`);
      if (pending === 0) break;
      const n = wasm.rwa_stream_read(handle, outPtr, Math.min(pending, STREAM_OUT));
      if (n <= 0) throw new Error(`rewrite: the stream read returned ${n}`);
      pieces.push(new Uint8Array(wasm.memory.buffer).slice(outPtr, outPtr + n));
    }
    if (pieces.length === 0) return new Uint8Array(0);
    if (pieces.length === 1) return pieces[0];
    let total = 0;
    for (const piece of pieces) total += piece.length;
    const out = new Uint8Array(total);
    let at = 0;
    for (const piece of pieces) {
      out.set(piece, at);
      at += piece.length;
    }
    return out;
  };

  return {
    push(bytes) {
      if (closed) throw new Error("rewrite: the stream is closed");
      if (bytes.length === 0) return new Uint8Array(0);
      const input = wasm.rwa_alloc(bytes.length);
      mem().set(bytes, input);
      const pending = wasm.rwa_stream_write(handle, input, bytes.length);
      wasm.rwa_dealloc(input, bytes.length);
      if (pending < 0) throw new Error(`rewrite: ${why(pending)}`);
      return drain();
    },
    end() {
      if (closed) return new Uint8Array(0);
      const pending = wasm.rwa_stream_end(handle);
      if (pending < 0) throw new Error(`rewrite: ${why(pending)}`);
      return drain();
    },
    skipped() {
      const n = wasm.rwa_stream_skipped(handle);
      return n > 0 ? n : 0;
    },
    close() {
      if (closed) return;
      closed = true;
      wasm.rwa_stream_close(handle);
      wasm.rwa_dealloc(outPtr, STREAM_OUT);
    },
  };
}
