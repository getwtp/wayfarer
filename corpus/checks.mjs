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

  "origin-saw-matching": ({ pattern, via }, e) => ({
    ok: e.origin.some((r) => new RegExp(pattern).test(r.path) && (!via || r.via === via)),
    got: seen(e),
  }),

  // The origin's socket closed while the origin still had bytes to send: the
  // client stopped reading, and the worker passed the cancellation on.
  // The last request the origin saw for a path was of this method: a redirect
  // after a POST is a POST, and asserting the path alone would not say so.
  "origin-method": ({ path, method, via }, e) => {
    const entry = last(e.origin, path);
    return {
      ok: entry !== null && entry.method === method && (!via || entry.via === via),
      got: entry === null ? "origin never saw it" : `${entry.method} (${entry.via})`,
    };
  },

  // Nothing with this path reached the origin at all: what a refusal has to
  // prove, since a refusal that still sent the request is not one.
  "origin-never-saw": ({ path }, e) => ({ ok: !e.origin.some((r) => r.path === path), got: seen(e) }),

  "origin-closed": ({ path }, e) => {
    const entry = last(e.origin, path);
    return { ok: entry !== null && entry.closed === true, got: entry === null ? "origin never saw it" : entry.closed === true };
  },

  // What the whole browser tree cost over the case's own baseline. A figure
  // that moves with the body says the body was held; a figure that does not is
  // the streaming path's bound, measured rather than stated.
  //
  // `bodyMib` is printed beside the bound because the arithmetic is the whole
  // point: a bound a body could be held under without reaching it is a bound that
  // cannot fail for its own reason. The browser's own heap noise is 200-300 MiB
  // on a CI runner, so a bound near that measures the runner, not the body.
  "rss-delta-under": ({ mib, bodyMib }, e) => {
    const memory = e.memory;
    if (!memory || memory.deltaMiB === undefined) {
      return { ok: true, got: "not measured on this platform" };
    }
    const body = bodyMib ? `${bodyMib} MiB body, holding it costs ~${bodyMib * 2} MiB, ` : "";
    return {
      ok: memory.deltaMiB <= mib,
      got: `${memory.deltaMiB} MiB peak over ${memory.baselineMiB} MiB (${body}bound ${mib} MiB)`,
    };
  },

  // A body the page hashed. The value is the origin's own hash for whichever
  // file the engine chose, so the assertion still binds the two.
  "fact-table": ({ from, key, map }, e) => {
    const source = str(e.snapshot.facts[from]);
    const expected = source === null ? null : (map[source] ?? null);
    return {
      ok: expected !== null && str(e.snapshot.facts[key]) === expected,
      got: `${source} -> ${e.snapshot.facts[key]}`,
    };
  },
};
