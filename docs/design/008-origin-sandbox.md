# The origin sandbox

What a proxied page is allowed to know about where it is, and what it cannot be
told. The gate is [`browser/leak/run.mjs`](../../browser/leak/run.mjs): 33 surfaces
read from inside a page under the prefix, judged against a direct load of the same
page with the same corpus. This note is the record of what closed, what did not,
and who owns the rest.

## The shape

```
worker  ──injects──▶  <script src="/sandbox/boot.js" data-cookies="…">  ──▶  page
   │  `sandbox/attach.js`                           `sandbox/boot.js`  │
   │                                                                  │
   └────── jar (target origins' cookies, the only holder) ◀─ bytes ────┘
```

`browser/sandbox/attach.js` is the worker's half: it splices the tag into every
mapped HTML navigation, after the doctype — `sandbox.enter(bytes, target)` for a
body the worker holds, `sandbox.stream` for one past `BODY_CAP` that it streams, which
carries the doctype's bytes across a chunk boundary so the tag cannot land in front
of it (wayfarer#163: it did, and every document larger than 2 MiB parsed in quirks
mode). It also answers the channel the page's `document.cookie` uses. It registers
its own `message` listener and touches nothing in `sw.js`'s navigation, session or
bind paths.

`browser/sandbox/boot.js` is the page's half: one classic script, so it runs before
any page script, that reads the one thing a page cannot patch — its own `location`
— works out the URL the document believes it is on, and makes every other surface
agree with it. It is handed no prefix and no origin; a page reading the file learns
nothing a page could not already read off `location`.

## The rules it is built on

- **The believed URL is derived, never told.** `boot.js` parses
  `/sw/<token>/<target>` out of `location.href` and mirrors `proxy-url.js`'s
  decoding: one percent-encoded segment, absolute or relative to the document.
- **A patch is a pure view.** Every getter closes over the believed URL and the
  cookie snapshot. A page that saves a descriptor, patches over it and puts the
  saved one back gets the sandbox working again, and a second load of `boot.js`
  finds its own marker and stands down rather than wrapping twice. Both are in
  [`sandbox/test.mjs`](../../browser/sandbox/test.mjs).
- **Values cross contexts as bytes.** The cookie snapshot is base64url bytes in the
  tag's attribute; a write from the page is a `Uint8Array` over a `MessagePort`; the
  jar's answer is a `Uint8Array` back. Nothing that carries a page's data is
  serialised as JSON.
- **The jar stays the only holder.** `document.cookie` is a rendered view of
  `jar.headerFor(origin, path)`; a write goes into the jar and the view follows the
  jar's answer. The worker decides which origin a channel speaks for from the
  client's own URL and its token, never from what the page says.

## What closed — 19 of 33

`window.origin`, `document.URL`, `documentURI`, `baseURI`, `referrer`,
`<base href>`, anchor and area `href`, form `action`, input and button
`formAction`, `CSSStyleSheet.href`, the stylesheet's `ownerDocument.URL`,
`Error.stack` (synchronous and async frames), `Response.url`, the fetch rejection's
text and stack, `PerformanceEntry.name` for resource and navigation entries, and
`MessageEvent.origin` as the page sees it.

The stack cases matter most for the shape of the work: V8's default formatting is
`"    at " + callSite`, so a `prepareStackTrace` that formats the sites itself and
maps each URL produces the direct load's stack byte for byte, and dropping frames
whose file is `boot.js` means a wrapper of `fetch` is not a frame of the page.

## What did not close — 14, and why

| Surface | Class | Owner |
|---|---|---|
| `Location.href`, `.origin`, `.host`, `.hostname`, `.port`, `.pathname`, `.search`, `.hash`, `.ancestorOrigins`; `Document.location.href` | architecture | Captain |
| `WorkerGlobalScope.location.href`, `.origin` | architecture | Captain |
| `import.meta.url` | body pass | `getwtp/rewriter` |
| `MessageEvent.origin`, seen by the parent | architecture | Captain |

**The location family (12 surfaces).** `location` and `document.location` are
`[LegacyUnforgeable]`: their attributes are own, non-configurable accessors on the
instance, so `Object.defineProperty(location, "href", …)` throws
`Cannot redefine property: href` and the same for `window.location`. Nothing a page
can execute replaces them. A worker global's `location` is unforgeable in exactly
the same way, and a blob worker would only trade the prefix for a `blob:` URL that
still names the proxy origin.

This is one architecture problem, not twelve: **a document on the proxy origin
cannot deny what origin it has.** It closes when the document is *served at* the
believed origin, which is a browser-level network layer (an extension, a CDP-level
fetch override, an embedded engine) or per-origin host mapping with local TLS — not
a patch. The sandbox's own part is finished: every surface it can reach is mapped.

**`import.meta.url`.** `import.meta` is syntax bound to the module record; there is
no accessor to patch and no object to shadow. It can only be changed by rewriting
the module's own bytes, which is the rewriter's grammar, not a patched API. The
gate is evidence for that claim rather than an argument: the case reports the proxied
URL whatever the sandbox does.

**`MessageEvent.origin`, seen by the parent.** The observer is the other realm. Our
shell is on the proxy origin, so what it sees is our origin — the page cannot patch
its parent's view of it. Closes when there is no proxy-origin parent, which is the
same per-origin document model the location family needs.

## What this does not do

- **A `Content-Security-Policy` without `self` for scripts blocks the tag**, and the
  document is then unsandboxed. Serving it with a hash or a nonce needs the policy
  read in the same pass; the live corpus is where that will show up.
- **IndexedDB and CacheStorage are not partitioned.** They are keyed by the browser's
  origin, which is the proxy origin, so two sites in two tabs share them. The
  location family's fix partitions them for free; a shim would be a lie about
  durability.
- **Storage is per document, not persistent.** Two tabs on one site see nothing of
  each other's `localStorage` or `sessionStorage` — that is the isolation asked for
  — and a page that stores here loses it with the tab.
- **A cookie write is not visible to a synchronous read in the same tick.** The view
  follows the jar's answer, as a browser's jar does between a `Set-Cookie` and the
  next read.

## The gate

`node browser/leak/run.mjs --expect=clean` is the claim. It fails today with exactly
the 14 rows above and passes the other 19 against a direct load — and it fails
*honestly*: nothing is exempted, no case is skipped, and breaking one patch puts its
surface back in the list (verified by commenting out the anchor mapping and watching
`anchor.href: leak` appear).

The corpus reads every surface twice in one document, `early` in the first chunks
and `late` behind padding that carries the document past `BODY_CAP`, and runs at
four sizes: 0, 2 MiB − 64 KiB, 2 MiB + 64 KiB and 8 MiB. Each size is a document
of exactly that many bytes, so the sizes straddle the boundary by construction, and
the run reads which path the worker took (`content-length` present when the body
was held, absent when it was streamed) and fails if a size no longer straddles it.
66 cases, 28 failing: the same 14 surfaces at both positions and at every size,
measured 2026-12-17. The set is what matters, and it does not change with size —
which is the answer to "were these numbers taken on small documents only", and it is
worth only what the broken control says it is worth: with `sandbox.stream` stood
down as the pre-#162 tree had it, the held sizes stay at 28 and both streamed sizes
jump to 64, so the harness can report a size difference when there is one.

`browser/sandbox/test.mjs` does the same for isolation, at 0 and 2 MiB + 64 KiB,
every cookie and storage assertion at both. The same broken control fails nine of
its checks at the large size only, including one site reading another site's cookie.

The boundary is not a byte. `readBody` buffers until a read takes the total past
`BODY_CAP` with the body still unfinished, so a body that completes in that read is
held whole: 2 097 152 and 2 097 153 bytes are both held here, and the smallest body
that streamed was 2 109 441 bytes (2 113 372 on a second run of the same sweep),
while 2 MiB + 64 KiB streamed every time. Size and delivery decide together, so a
size above the cap proves nothing about the streamed path by itself — which is why
every suite here reads the path each case took from the worker's own behaviour
instead of inferring it from the size.

`browser/sandbox/compat.mjs` is the parsing-mode gate, and it reads the browser's
own answer — the framed document's `document.compatMode` — rather than the tag's
byte order: 1 KiB, the 2 MiB cap, one byte past it and 8 MiB, plus a doctype split
across the worker's first read and two documents with no doctype that must stay in
quirks mode. It reads which path each size took from the worker's own behaviour for
the same reason the leak corpus does. Without the doctype carrying, the streamed
sizes report `BackCompat`; with it, every document parses the way its origin asked.

`node browser/leak/run.mjs` — what CI runs — is the instrument check, and it stays
green through all of this. Every surface must still show the harvester, so no
surface can quietly stop being read. It runs with the sandbox stood down
(`window.__wayfarerNoSandbox`, set by the runner before the document exists, so the
corpus never sees it), because a sandbox that has closed a surface cannot be asked
whether that surface is observable. Standing it down is not a hole: a page can strip
every getter out of its own realm, and the token, not the sandbox, is what keeps one
site from reaching another.
