// The live tier's assertion library: named, pure checks over what a real origin
// offered through the worker.
//
// Same contract as ../checks.mjs — a check has a name and fixed arguments, and
// the manifest never carries code. The evidence is what probe.mjs recorded, so
// every verdict is reproducible from the report.

const ok = (value, got) => ({ ok: Boolean(value), got });

export const liveChecks = {
  "document-carried": (_args, e) =>
    ok(e.top && e.top.scope === "worker", e.top ? `${e.top.status} ${e.top.scope}` : "no document"),

  "document-status": ({ status = 200 }, e) => ok(e.top?.status === status, e.top?.status ?? "no document"),

  "document-html": (_args, e) => ok(/html/i.test(e.top?.type ?? ""), e.top?.type ?? "no document"),

  // A document rendered when it has a title or enough body text to be a page
  // rather than a blank shell.
  rendered: ({ chars = 40 }, e) => {
    const title = (e.snapshot?.title ?? "").trim();
    const text = (e.snapshot?.text ?? "").trim();
    // The worker's own error page is not the origin's page.
    if (/^wayfarer:/.test(text)) return ok(false, text.slice(0, 80));
    return ok(title.length > 0 || text.length >= chars, { title, text: text.slice(0, 80) });
  },

  "status-ok": (_args, e) => ok(e.bytes && e.bytes.status >= 200 && e.bytes.status < 300, e.bytes?.status ?? "no response"),

  "bytes-at-least": ({ count = 1 }, e) => ok((e.bytes?.count ?? e.top?.bytes ?? 0) >= count, e.bytes?.count ?? e.top?.bytes ?? 0),

  "chunks-at-least": ({ count = 1 }, e) => ok((e.bytes?.chunks ?? 0) >= count, e.bytes?.chunks ?? 0),

  "first-byte": (_args, e) => ok(e.bytes?.firstMs !== null && e.bytes?.firstMs !== undefined, e.bytes?.firstMs ?? null),

  // Contained means nothing the page asked its own origin for went to the origin
  // directly. It is the "with no rewriting" half of the baseline: a page can
  // load and still leak every root-absolute subresource past the prefix.
  //
  // A cross-origin subresource that went direct is recorded, not failed: the
  // worker leaves a URL that points at another origin exactly as the origin sent
  // it, on purpose (browser/rewrite.js), and tier 1 measures it the same way.
  contained: (_args, e) => {
    const escaped = (e.requests ?? []).filter((r) => r.scope === "origin" || r.scope === "third-party");
    const sameSite = escaped.filter((r) => r.scope === "origin").length;
    const thirdParty = escaped.length - sameSite;
    return ok(sameSite === 0, {
      sameSite,
      thirdParty,
      examples: escaped.filter((r) => r.scope === "origin").slice(0, 5).map((r) => r.url),
    });
  },
};
