// The assertion library: named, pure checks over recorded evidence.
//
// A corpus entry names a check and its arguments; it never carries code. The
// evidence is what the run recorded — the page snapshot from collect.mjs and
// the origin's request log — so every verdict is reproducible from the report.

const str = (v) => (v === null || v === undefined ? null : String(v));

function last(entries, path) {
  for (let i = entries.length - 1; i >= 0; i--) if (entries[i].path === path) return entries[i];
  return null;
}

const seen = (evidence) => evidence.origin.map((r) => `${r.path} (${r.via})`);

export const checks = {
  "title-matches": ({ pattern }, e) => ({
    ok: new RegExp(pattern, "i").test(e.snapshot.title),
    got: e.snapshot.title,
  }),

  "element-text": ({ key, value }, e) => ({
    ok: str(e.snapshot.facts[key]) === String(value),
    got: e.snapshot.facts[key],
  }),

  "element-matches": ({ key, pattern }, e) => ({
    ok: new RegExp(pattern, "i").test(str(e.snapshot.facts[key]) ?? ""),
    got: e.snapshot.facts[key],
  }),

  "body-matches": ({ pattern }, e) => ({
    ok: new RegExp(pattern, "i").test(e.snapshot.text),
    got: e.snapshot.text.slice(0, 80),
  }),

  "background-color": ({ value }, e) => ({
    ok: e.snapshot.background === value,
    got: e.snapshot.background,
  }),

  "images-loaded": (_args, e) => ({
    ok: e.snapshot.images.length > 0 && e.snapshot.images.every((img) => img.ok),
    got: e.snapshot.images.map((img) => `${img.ok ? "ok" : "broken"} ${img.src}`),
  }),

  "marker-at-least": ({ key, value }, e) => ({
    ok: Number(e.snapshot.markers[key]) >= value,
    got: e.snapshot.markers[key],
  }),

  "marker-gap-at-least": ({ from, to, ms }, e) => {
    const gap = Number(e.snapshot.markers[to]) - Number(e.snapshot.markers[from]);
    return { ok: gap >= ms, got: `${Math.round(gap)}ms` };
  },

  "origin-saw": ({ path, via }, e) => ({
    ok: e.origin.some((r) => r.path === path && (!via || r.via === via)),
    got: seen(e),
  }),

  "origin-header": ({ path, header, matches }, e) => {
    const entry = last(e.origin, path);
    const got = entry ? (entry.headers[header] ?? null) : null;
    const ok = entry !== null && (matches === null ? got === null : new RegExp(matches).test(str(got) ?? ""));
    return { ok, got: entry === null ? "origin never saw it" : got };
  },

  "cookie-visible": ({ name }, e) => ({
    ok: new RegExp(`${name}=`).test(e.snapshot.cookie),
    got: e.snapshot.cookie || "(none)",
  }),
};
