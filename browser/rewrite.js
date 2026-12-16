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

// The shape the harness and the worker already agree on: /sw/<absolute target
// url>. index.html builds it the same way, so a mapped URL is indistinguishable
// from one the page asked for itself.
export function insidePrefix(url) {
  // The worker decodes the prefix slice, so a literal % in the target path is
  // escaped once more: without that, /dir/x%2Fy decodes back as /dir/x/y.
  const path = url.pathname.replace(/%/g, "%25");
  return PREFIX + url.origin + path + url.search + url.hash;
}

// Resolve `value` the way the browser would — against the response's URL — and
// return the prefixed form when the result stays on that origin.
export function mapUrl(value, target) {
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
  return insidePrefix(next);
}

// The body pass is the same rules over markup and CSS, run inside the rewriter
// crate: the crate owns the grammar, the worker owns the bytes it hands over.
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

function why(code) {
  if (code === BAD_CONFIG) return "the origin or prefix is not a configuration the pass can use";
  if (code === BAD_SPAN) return "a span the pass needed was null";
  return `the pass returned ${code}`;
}

// Returns the rewritten body, or null when there is nothing to rewrite, and
// throws with the ABI's own reason when the pass refuses — so the caller can
// pass bytes through rather than serving a page it cannot vouch for, and can
// say why it did.
//
// `core` is the instantiated module. The worker passes nothing and the loader
// supplies it, because a service worker cannot read a file; a test passes the
// same wasm read from disk.
export async function mapBody(kind, bytes, target, core) {
  // A body of no bytes arrives as it left: the pass answers 0 for one whatever
  // the configuration is, and loading the wasm to be told so is waste.
  if (bytes.length === 0) return null;
  const wasm = core ?? (await load());
  const encoder = new TextEncoder();
  const origin = encoder.encode(new URL(target).origin);
  const prefix = encoder.encode(PREFIX);
  const originLen = Math.max(origin.length, 1);
  const input = wasm.rwa_alloc(bytes.length);
  const originPtr = wasm.rwa_alloc(originLen);
  const prefixPtr = wasm.rwa_alloc(prefix.length);
  // rwa_bound is the rewriter's own worst case for a body this length, so one
  // allocation covers it. `len * 9 + 4096` was a guess, and a dense body
  // against a long origin is past it.
  let cap = wasm.rwa_bound(bytes.length, origin.length, prefix.length);
  let out = wasm.rwa_alloc(cap);
  try {
    const mem = new Uint8Array(wasm.memory.buffer);
    mem.set(bytes, input);
    if (origin.length > 0) mem.set(origin, originPtr);
    mem.set(prefix, prefixPtr);
    const rewrite = kind === "css" ? wasm.rwa_rewrite_css : wasm.rwa_rewrite_html;
    for (let attempt = 0; ; attempt += 1) {
      const n = rewrite(input, bytes.length, originPtr, origin.length, prefixPtr, prefix.length, out, cap);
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
    wasm.rwa_dealloc(prefixPtr, prefix.length);
    wasm.rwa_dealloc(out, cap);
  }
}

// `Refresh: 5; url=/b` is a redirect the browser applies without a status line.
// Only the url= value is mapped; the delay belongs to the origin.
const REFRESH = /^(\s*)([^;,]+?)(\s*;\s*url\s*=\s*)(\S+)(\s*)$/i;

export function mapRefresh(value, target) {
  const m = REFRESH.exec(String(value));
  if (!m) return value;
  return m[1] + m[2] + m[3] + mapUrl(m[4], target) + m[5];
}
