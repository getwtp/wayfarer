# 004 — Corpus and attribution

Status: both tiers landed. Tier 1 — twenty-four cases, 230 checks, no known gaps, three engines,
two cases skipped on WebKit with their reasons printed (2026-12-17, DESKTOP-OKF8SI2) — gates
every pull request. Tier 2, the live corpus in the browser, runs nightly and recorded its first baseline:
34 of 51 origins load with no rewriting. 2026-12-15.
Details [v2-plan](../v2-plan.md) §B1.

B1 exists because v2 names a rewriter, a sandbox and a channel checklist with no evidence about
which of them a given page actually needs. v1 loads one page. Before any of B2 is designed,
fifty real origins have to be run through the pipe that exists today — no rewriter, no sandbox —
and every failure has to be assigned to the component that owns it. That assignment *is* the
rewriter and sandbox requirements list, in the only credible priority order: the one the corpus
produced.

## Two tiers, on purpose

**Tier 1 — synthetic channels.** Local origin servers, one per channel, each asserting the exact
behaviour: fetch with `AbortSignal`, SSE, chunked streaming, WebSocket echo, POST with a 307,
`Range` requests, a cookie round trip, `COOP`/`COEP`, a worker, an MSE segment. Deterministic, no
network, runs on every pull request.

Answers one question with no ambiguity: *does our own stack carry this channel?* It extends
[browser/test.mjs](../../browser/test.mjs), which already does exactly this for HTML, CSS, an
image, a script and a `fetch`.

**Tier 2 — live corpus.** Fifty real origins in a versioned manifest, run nightly and on demand.

Answers a different question: *does the outside world work?* Network-dependent, flaky by nature,
never required for merge.

`corpus/origins.json` holds the slots: fifty-one origins, every channel covered at least three times,
each with the channel it is there to prove and an empty `observed` list to be filled by a run.

The constraint that used to decide how it runs is gone. Until v1.1.0 the service worker refused any
target that was not `http://`, because TLS was not linked into the browser build, so the live tier had
to be measured through the Rust `wayfarer fetch` client — bytes, statuses and timings rather than the
DOM. `wtls` now does TLS 1.3 inside the worker, so a real `https://` origin can be loaded and
asserted on in the browser, which is the shape this tier was always for. The Rust client stays as the
path for a channel the browser cannot express, not as the only way to see a real origin.

Keeping them apart matters. Mixed together they produce a suite that goes red for reasons nobody
in the repository can fix, and that suite gets ignored within a month.

**Recorded replay (dropped).** The plan was to capture each origin's responses into fixtures under
`corpus/recorded/` and replay them through a local mirror, because the browser could not reach a real
origin at all. That was a workaround for missing TLS, and TLS arrived in v1.1.0, so the workaround is
not worth building: a snapshot still cannot answer the only question tier 2 exists for — does the
outside world work *today*. If a frozen snapshot is ever wanted for reproducibility, it is a new note,
not this one.

## The corpus

`corpus/origins.json`, one record per origin: `id`, `channels`, the entry `url`, `expect` (load or
refusal), `available` (reachable, endpoint, or unverified), the `check` a run should observe, one
line of `why` it earned the slot, and `observed` left empty until a run fills it. Selection is
stratified by channel, not by popularity — at least three origins per channel in the B3 list, plus a
control group of origin-bound sites (OAuth, CAPTCHA, DRM) whose expected result is a clear refusal
rather than a loaded page.

| Channel | What the origin has to exercise |
|---|---|
| Documents | HTML, CSS, images, fonts, relative and root-absolute URLs |
| fetch / XHR | JSON API, `AbortSignal`, error statuses |
| Streaming | SSE, chunked transfer, `ReadableStream` body |
| Sockets | WebSocket, and a page that degrades when it is blocked |
| Forms | POST, redirect after POST, multipart upload |
| Downloads | `Range`, resume, `Content-Disposition` |
| Media | A `<video>` with an MSE or progressive playable segment |
| Cookies / storage | `Set-Cookie`, `localStorage`, `IndexedDB`, third-party isolation |
| Headers | CSP, `COOP`/`COEP`, SRI, CORS with a preflight |
| Environment | UA-dependent behaviour, `navigator`, feature detection |
| Workers | Dedicated worker, and a worklet where the engine allows it |
| Origin-bound | Auth, CAPTCHA, WebAuthn, DRM — expected refusal |

Rules for inclusion: public, no login, no personal data, a documented removal path, a fixed entry
URL. An origin that changes shape is edited in a data file, not in the runner.

## Assertions are data, not code

An assertion has a name and fixed arguments, implemented once in a small library
(`corpus/assertions.mjs`), and the manifest refers to it:

```json
{ "origin": "mdn-fetch", "channels": ["fetch", "streaming"],
  "assertions": [
    { "check": "status", "expect": 200 },
    { "check": "fetch-json", "path": "/api", "expect": "object" },
    { "check": "element-text", "selector": "#result", "expect": "42" }
  ] }
```

Deliberately no `eval` of manifest strings. The manifest is third-party-shaped data; the runner
executes only checks it owns.

## Attribution

Every run records evidence, whether it passes or fails: every request the worker saw and every
one that escaped to the origin, console and page errors, resource timings, the top-level status,
and a screenshot of the failure.

Attribution is then a rules pass over that evidence that must produce exactly one owner:

| Owner | Evidence signature | Component |
|---|---|---|
| `transport` | stream reset before the body, window stall, relay policy block | `translator/`, `relay/` |
| `engine` | TLS failure, HTTP/2-only origin, transfer-encoding mismatch, timeout | `getwtp/http` (B4) |
| `routing` | top-level 200 and a subresource that escaped the worker scope | router + rewriter (B2) |
| `environment` | page runs and sees the wrong API, UA or storage | sandbox (B2) |
| `origin-bound` | login wall, CAPTCHA, DRM licence, WebAuthn prompt | refusal, out of scope |

A failure with no owner fails the run. A maintainer overriding a rule is recorded on that origin
with a reason and counts as a bug in the rules, not a permanent note — otherwise attribution rots
into a hand-maintained list of excuses.

Tier 1's rules are [corpus/attribute.mjs](../../corpus/attribute.mjs); tier 2's are
[corpus/live/attribute.mjs](../../corpus/live/attribute.mjs), first-match order, over the evidence a
real origin leaves behind: the worker's own refusal text, the page's errors and console, every
request with whether it went through the prefix, and the top-level status. A real origin has no
request log we can read, so the page's own request list is the witness. A site that answers no TCP
connection from the machine running the suite is `UNREACHABLE` — it says nothing about the stack,
and blaming a component for it would be a lie the nightly would repeat every morning.

## Gate

- Every origin in the manifest produces a row.
- Zero unattributed failures.
- Through the Rust client: two consecutive runs agree on at least 40 of 51 origins (the flake
  budget, stated so that "flaky" is measurable rather than an excuse).
- One recorded baseline: how many origins load with zero rewriting. It was 1 when this was
  written (`example.com`, through the Rust client, before there was a rewriter). The first run of
  tier 2 in the browser measured **34 of 51** — the prefix pass, the jar and the header forwarding
  are all in play there — and it only has to go up. A run writes the entry it recorded back into
  the origin's `observed`, so the baseline is read from the manifest and not from a document.
- Every failure that is not `origin-bound` names its B2 or B3 owner.

## Cost and order

1. **Tier 1 runner and assertion library** — a few days. Reuses `browser/serve.mjs` and the
   service worker; adds Playwright as a dev-dependency of `corpus/package.json`. One API across
   Chromium, Firefox and WebKit beats three bespoke CDP drivers, and it never enters the data
   path.
2. **Manifest and fifty origins** — about a week, mostly judgement about which sites represent a
   channel honestly.
3. **Attribution rules and the report** — two days.
4. **CI** — tier 1 on Chromium for every pull request; tier 2 nightly on every available engine,
   reported as a delta against the last green run so the signal is change, not a wall of totals.

No wire change, no relay change, no new runtime dependency.

## What B1 is not

Not a rewriter test — there is no rewriter yet, which is the point of the baseline. Not an
HTTP/2 or HTTP/3 measurement — the client is HTTP/1.1 until B4. Not a performance benchmark —
[bench/](../guide/benchmark.md) owns that. Not an attempt at OAuth, CAPTCHA or DRM: those
origins are in the corpus to prove the refusal is clean and legible.
