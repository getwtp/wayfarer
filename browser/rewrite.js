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

// `Refresh: 5; url=/b` is a redirect the browser applies without a status line.
// Only the url= value is mapped; the delay belongs to the origin.
const REFRESH = /^(\s*)([^;,]+?)(\s*;\s*url\s*=\s*)(\S+)(\s*)$/i;

export function mapRefresh(value, target) {
  const m = REFRESH.exec(String(value));
  if (!m) return value;
  return m[1] + m[2] + m[3] + mapUrl(m[4], target) + m[5];
}
