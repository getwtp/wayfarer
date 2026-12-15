# 004 — Corpus and attribution

Status: tier 1 landed — ten cases, 29 checks, no known gaps, three engines; recorded replay
(issue 7) and the live tier proposed. 2026-12-15.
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

One constraint decides how it runs. The service worker refuses any target that is not `http://`, because
TLS is not linked into the browser build, and every real origin is `https://`. So the live tier is
measured through the Rust `wayfarer fetch` client, which has TLS and HTTP/1.1, and its assertions are
over bytes, statuses and timings rather than the DOM. Real origins inside the browser are a B4
milestone, not a corpus feature: until the worker can do TLS, DOM assertions belong to tier 1, where
we own the pages.

Keeping them apart matters. Mixed together they produce a suite that goes red for reasons nobody
in the repository can fix, and that suite gets ignored within a month.

**Recorded replay (issue 7, not built).** The other way to get real page shape into a browser:
capture each origin's responses once into fixtures under `corpus/recorded/`, replay them over plain
HTTP through a local mirror, and the harness, the worker and the DOM checks run unchanged against a
snapshot. It buys absolute URLs, CSP headers and script order without WASM TLS, and it is not a
substitute for a live run: the report labels a recorded result as recorded and every fixture carries
its capture date, so a snapshot is never read as a nightly. Until the worker can do TLS, the browser
tier is synthetic or recorded; only the Rust client sees a live origin.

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
| `engine` | TLS failure, HTTP/2-only origin, transfer-encoding mismatch, timeout | `client/` (B4) |
| `routing` | top-level 200 and a subresource that escaped the worker scope | router + rewriter (B2) |
| `environment` | page runs and sees the wrong API, UA or storage | sandbox (B2) |
| `origin-bound` | login wall, CAPTCHA, DRM licence, WebAuthn prompt | refusal, out of scope |

A failure with no owner fails the run. A maintainer overriding a rule is recorded on that origin
with a reason and counts as a bug in the rules, not a permanent note — otherwise attribution rots
into a hand-maintained list of excuses.

## Gate

- Every origin in the manifest produces a row.
- Zero unattributed failures.
- Through the Rust client: two consecutive runs agree on at least 40 of 51 origins (the flake
  budget, stated so that "flaky" is measurable rather than an excuse).
- One recorded baseline: how many origins load with zero rewriting. It is 1 today
  (`example.com`), and it only has to go up.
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
