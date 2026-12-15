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
const GROWTH = 9;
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

// Returns the rewritten body, or null when the pass cannot run — no module, or
// output larger than the room reserved — so the caller passes bytes through
// rather than serving a page it cannot vouch for.
export async function mapBody(kind, bytes, target) {
  if (bytes.length === 0) return null;
  const core = await load();
  const encoder = new TextEncoder();
  const origin = encoder.encode(new URL(target).origin);
  const prefix = encoder.encode(PREFIX);
  const originLen = Math.max(origin.length, 1);
  const cap = bytes.length * GROWTH + 4096;
  const input = core.rwa_alloc(bytes.length);
  const originPtr = core.rwa_alloc(originLen);
  const prefixPtr = core.rwa_alloc(prefix.length);
  const out = core.rwa_alloc(cap);
  try {
    const mem = new Uint8Array(core.memory.buffer);
    mem.set(bytes, input);
    if (origin.length > 0) mem.set(origin, originPtr);
    mem.set(prefix, prefixPtr);
    const rewrite = kind === "css" ? core.rwa_rewrite_css : core.rwa_rewrite_html;
    const n = rewrite(input, bytes.length, originPtr, origin.length, prefixPtr, prefix.length, out, cap);
    if (n < 0) return null;
    return new Uint8Array(core.memory.buffer).slice(out, out + n);
  } finally {
    core.rwa_dealloc(input, bytes.length);
    core.rwa_dealloc(originPtr, originLen);
    core.rwa_dealloc(prefixPtr, prefix.length);
    core.rwa_dealloc(out, cap);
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
