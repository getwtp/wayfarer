# The channel corpus

One case per channel a browser page can need, run through the **real** service worker and the
**real** relay, on the engines the harness can drive:

```sh
cd relay && npm install && npm run build:wasm    # the WASM core the worker loads
cd corpus && npm install && npx playwright install chromium

node corpus/run.mjs --engines=chromium            # one engine while you work
node corpus/run.mjs --engines=chromium,firefox,webkit
node corpus/run.mjs --case=streaming-chunked      # one case
```

Design and rules: [docs/design/004-corpus-and-attribution.md](../docs/design/004-corpus-and-attribution.md).

## Why it exists

The v2 plan adds a rewriter and a sandbox on top of a proxy that has loaded exactly one real
page. Before either exists, this suite asks a narrower question of every channel: **does our own
stack carry it, and if not, which component do we blame?** A failure that is not attributed to a
component is a failure nobody can act on, so an unattributed one fails the run.

## Verdicts

| Verdict | Meaning |
|---|---|
| `PASS` | The check passed and nothing was known about it. |
| `GAP` | The check failed exactly as the case said it would, with an `owner`. The suite stays green because the failure is known work, not a surprise. |
| `FIXED` | A check the case called broken now passes. Delete its `known` marker so it is guarded from then on. |
| `REGRESSION` | A check failed and the attribution rules blame a component. |
| `UNATTRIBUTED` | A check failed and nothing in the rules explains it. This fails the run. |

The report lives in `corpus/.out/report.json` (ignored by git) and holds the full evidence for
every case: the page snapshot, every request the origin saw with whether the worker carried it,
and the browser console. A verdict is reproducible from that file alone.

## What it reports today

Twenty-seven cases, 260 checks, and two cases skipped on one engine. The run, its host, and its
date — and the rewriter it ran against, because a local build and the pinned asset are different
evidence:

```
node corpus/run.mjs --engines=chromium,firefox,webkit
DESKTOP-OKF8SI2  win32 x64  12 cores  node v24.12.0  2026-12-17
chromium 160.0.8195.19 · firefox 162.0 · webkit 27.2
rewriter.wasm from getwtp/rewriter v0.2.1, the pinned release asset (sha256 1f06fabc…)
260 passed, 0 known gaps, 0 fixed, 0 failing, 2 skipped   77.8 s
```

A red run closes with the counts and then the cases, named:

```
0 passed, 0 known gaps, 0 fixed, 1 failing
  failing: firefox  synthetic  fetch-abort  origin-closed
report: .out/report.json
```

That line exists because a summary reading `1 failing` and nothing else made a red job unattributable:
the per-case row was printed two hundred lines earlier, in a burst that had already scrolled past
(OLI-124, where a `fetch-abort` regression stayed anonymous). The name is printed from the same
results the rows are, so the two cannot disagree, and the counts line is unchanged for anything that
quotes it.

The three cases this milestone added were also run against the **previous pin, v0.1.1**, and all three
fail there — `js-string-url` 2 checks, `json-string-url` 3, `body-over-cap` 3 (the image left
`/pixel.png`, broken, the origin never saw it) — so the cases bite rather than merely pass.

The run above is the shipped copy: `browser/rewriter.wasm` as `node browser/fetch-rewriter.mjs`
fetched it, every byte from release asset `v0.2.1` — `1f06fabce8449542da19e17bcc645008ea08b852c1e3171157302aa7569990d9`
— and not a build of the crate. That is what makes these figures a statement about the bytes a tab
downloads rather than about a tree someone had on disk.

Every figure in this file is that run's. A number that does not name its host and run is not
published here.

### Every channel on the list, and where its case is

| Channel | Case | What it asserts |
|---|---|---|
| Documents | `documents-relative`, `root-absolute-url`, `stylesheet-root-absolute-url`, `js-string-url` | HTML, CSS, an image, a script; a root-absolute attribute, a CSS `url()` and a request built from a JavaScript string literal all mapped into the prefix |
| fetch / XHR | `fetch-status-codes`, `fetch-abort`, `head-request`, `json-string-url` | 200 and 404 through the worker; an aborted read stops and the origin's socket closes; a `HEAD` answer is the head alone; a URL field in a JSON body is mapped and the body still parses |
| Streaming | `streaming-chunked`, `sse-events`, `body-over-cap` | a chunked body reassembles byte-exact; three SSE events arrive with real gaps between them; a 16 MiB document is mapped by the streaming pass with the browser tree's peak memory printed against its bound |
| Sockets | `websocket-echo` | the echo, and that the handshake reached the target `direct` — see the gaps below |
| Forms | `form-post`, `post-redirect-307`, `post-json`, `post-multipart`, `post-over-bound` | a real form submission lands with its body; a 307 is followed as a POST with the same body; JSON and multipart arrive typed; a body past the bound is refused with `413` and never reaches the origin |
| Downloads | `range-request`, `range-resume` | a 206 with the page's `Range`; a resume whose two halves hash to the origin's whole file |
| Media | `media-segment`, `media-playback` | a segment fetched in a range whose bytes hash to the origin's; an element that plays those bytes |
| Cookies / storage | `set-cookie-roundtrip` | the worker's own jar hands the target's cookie back |
| Headers | `headers-coop-coep-sri` | `COOP`/`COEP` arrive intact; a script with the origin's SRI hash runs and a tampered one does not |
| Environment | `environment-apis` | the page sees the real `navigator` and storage; the target sees the worker's `User-Agent` |
| Workers | `worker-echo` | a worker script served through the prefix starts and answers |
| Origin-bound | — | out of scope for tier 1 by design: a synthetic origin cannot honestly be a login wall, a CAPTCHA or a DRM licence. Tier 2 carries that channel as `REFUSAL` rows |

### The request body

`browser/request.js` reads a body whole, up to 1 MiB, before the worker opens a stream, then states
the length it holds. A body past that bound is refused at the page with
`413 wayfarer: request body over 1048576 bytes`, and the origin is never asked to accept half a
request. Methods outside `GET`, `HEAD`, `POST`, `PUT`, `PATCH` and `DELETE` still answer `405` with
the sentence naming the method.

### Three gaps recorded rather than hidden

Both are the engine's, not the stack's, and both are visible in a run rather than in a note:

- `websocket-echo` asserts the echo **and** that the handshake reached the target `direct`. A
  service worker gets no event for an upgrade, so a WebSocket is not proxied. Routing that started
  carrying one would fail this case until the assertion was updated with it.
- `media-playback` is skipped on WebKit, and the report prints the reason: WebKit's media loader
  does not send its requests through a service worker and refuses blob URLs, so a proxied segment
  cannot reach its element there. `media-segment` runs on all three engines and holds the bytes to
  the origin's hash, so the channel is still measured everywhere.
- `worker-echo` is **known-flaky on this VM's Chromium**: about one run in four the worker never
  starts and the origin never sees `/w.js` (the row reads `pending`, and the origin log holds only
  `/`). It does the same against the pinned v0.1.1 wasm, where the JavaScript pass is not involved at
  all, so it is the box's Chromium and not the pass. Measured 2026-12-17 on capy-hollis-vm: 1 of 4
  runs on v0.1.1, 1 of 10 on the local 0.2.0 build. Re-run the case before treating its red row as
  news.
- `post-redirect-307` is skipped on WebKit for a different engine bug: the first leg arrives with
  the body (`who=corpus` in the origin's log) and the re-issued second leg arrives as a POST with
  `content-length 0`. Without a service worker the same form keeps its body across the 307, so the
  loss is WebKit's handling of a redirect the worker answered. `form-post` proves the body path on
  all three engines, and the redirect leg is asserted where the browser re-sends the body.

No case carries a `known` marker, so a failure here is news. That is the state the suite was built
to reach, and it took four passes over the same problem:

- `Range` comes back as a real 206 because the worker forwards the page's request headers.
- The cookie round trip works because the worker keeps its own jar for target origins
  (`browser/jar.js`, unit-tested in `browser/jar.test.mjs`).
- `redirect-root-absolute` passes because a `Location` or `Refresh` pointing at the target is mapped
  back inside the prefix (`browser/rewrite.js`, unit-tested in `browser/rewrite.test.mjs`).
- `root-absolute-url` and `stylesheet-root-absolute-url` pass because URL-bearing attributes and CSS
  `url()` values in the body are mapped by the [getwtp/rewriter](https://github.com/getwtp/rewriter)
  crate, whose grammar corpus is `tests/grammar.rs` in that repository.
- What the mapped body is *allowed* to contain is guarded separately, in
  `browser/rewrite-containment.test.mjs`, against the same pinned bytes: every URL the pass emits
  must resolve back to the response's own origin once a browser has collapsed its dot segments. That
  is the regression `v0.2.1` closed — a body could ask for `/a/../../evil.example/x` and get a URL
  that read `evil.example` as the origin — and it is the kind of failure no case here can see,
  because the URL is still inside the prefix until something resolves it.

What the body pass still does not cover, and what a case should record as a gap rather than hide, is
narrower than it was: a URL **computed at run time** (assembled from variables, `String.replace`, or
any other value the pass cannot read without executing the page), a URL in a form or position the
grammar does not know, and a cross-origin URL (left alone on purpose, because that traffic was going
direct). A URL in a JavaScript string literal, a URL in a JSON body, and a body larger than the 2 MiB
buffer are cases now.

## Adding a case

A case is a data module in `cases/`:

```js
export default {
  id: "streaming-chunked",
  channels: ["streaming"],
  settle: { marker: "chunks" },        // or { fact: "api" }, or null for the load event
  page: () => ({ "/": handler, "/stream": handler }),
  assertions: [{ check: "marker-at-least", key: "chunks", value: 2 }],
};
```

Four rules that are not negotiable:

- **Relative URLs only** for anything that should stay inside the worker. Root-absolute and
  cross-origin URLs are a routing gap with their own case, not a channel failure.
- **`data-wf="name"`** marks an element's text as a fact the checks can read. `window.__wf` holds
  numbers and timings.
- **Checks are named and pure** (`checks.mjs`), never code in the manifest: the manifest is
  third-party-shaped data and the runner executes only checks it owns.
- **A known failure carries an owner and a reason.** `known: { owner: "routing", why: "…" }`. The
  reason is what a reader sees instead of a mystery.
- **A case an engine cannot express names that engine and why.** `engines: ["chromium", "firefox"]`
  with a `why`; the run prints a `SKIP` row with the reason for every other engine, so the
  limitation is measured rather than assumed. Nothing else on that case is weakened.

## The memory ceiling

Two things a proxy must not do with a large body: hold it, or buy a little more memory for every
second a page stays open. Both are measured rather than asserted, by a gate of their own, because a
2 GiB transfer takes half a minute and has no place on a pull request:

```sh
node corpus/memory.mjs                          # 2 GiB through the worker, then 120 s, chromium
node corpus/memory.mjs --bytes=268435456 --seconds=20
```

It streams a synthetic body from a local origin through the real worker and the real relay, reads it
to a byte count and a checksum (a short or corrupted transfer fails), and samples memory while it
runs. Two figures, because they answer two questions:

| Figure | How it is measured |
|---|---|
| peak browser RSS | the whole Chromium process tree: process ids from CDP `SystemInfo.getProcessInfo`, resident size from the OS |
| peak worker heap | the service worker's own JS heap over CDP (`Runtime.getHeapUsage` on the service worker target); `worker retained` is the same figure after `HeapProfiler.collectGarbage` |

The ceilings are in `corpus/memory.mjs` (`CEILING`), and every run prints them beside the number it
passed or failed:

| Ceiling | Value | Why that value |
|---|---|---|
| peak browser RSS, 2 GiB download | 900 MiB | measured 274 MiB; the ceiling is ~3x, so it fails on a change of shape (holding the body would be 2 GiB) and not on a noisy sample |
| peak worker heap, 2 GiB download | 64 MiB | measured 30.5 MiB, 1.49% of the body; a bound that must not move with the size of the body |
| long-lived page, RSS growth | 160 MiB | measured −0.2 MiB over 131 s of beats |
| long-lived page, worker heap growth | 16 MiB | measured +0.8 MiB over the same |
| disk drift | 256 MiB | the body is generated, never written (measured 7.2 MiB); a run that started writing the body fails rather than filling the volume |

The published run, and it names its host because a memory figure without one is not a result:

```
node corpus/memory.mjs
DESKTOP-OKF8SI2  win32 x64  node v24.12.0  2026-12-17   chromium 160.0.8195.19
  download 2.00 GiB in 31.7 s (64.7 MiB/s), checksum ok
  peak browser RSS   274 MiB      (ceiling 900 MiB)
  peak worker heap   30.5 MiB     (ceiling 64 MiB; 1.49% of the body)
  worker retained    0.6 MiB      after a forced collection, with the body gone
  long-lived page    131 s, 123 beats: RSS -0.2 MiB (ceiling 160 MiB), worker heap +0.8 MiB (ceiling 16 MiB)
  driver + relay     95.1 MiB RSS; disk drift 7.2 MiB
```

The relay half of the same question is its own suite — 1 GiB byte-identical, then 100 streams for
30 s: `cd relay && node test/soak.mjs --bytes=1073741824 --seconds=30 --streams=100`. On the same host
and date it passed 3/3 with the relay queue peaking at **346.1 MiB of a 408 MiB per-session
budget**, 1024 MiB byte-identical at 35.8 MiB/s, 100 streams for 30 s with no stalls.

The download path is what makes those numbers what they are: `streamBody` hands the decoder's output
on as it arrives, so only a rewritable markup or CSS body is ever held, and only up to the 2 MiB
`BODY_CAP` in `browser/body.js`.
## The streaming body, and its bound

A body larger than the worker's buffer used to stream unrewritten: the cap was where rewriting
stopped, not where the pass changed shape. `browser/rewrite.js` now opens a stream on the rewriter
(`rwa_stream_*`), feeds it every decoded chunk, and hands on what it produces, so the cap is only a
fast path for bodies that fit. The rewriter holds at most its carry (64 KiB) per stream; a single
construct longer than that is copied through and counted.

Two figures, two questions, both measured on capy-hollis-vm (2026-12-17, chromium 160.0.8195.19),
against a locally built 0.2.0 wasm rather than a release asset:

```
node corpus/stream-heap.mjs --bytes=16777216 --bound=8
  body 16.0 MiB in 0.7 s; worker heap 0.9 MiB at rest,
  1.0 MiB live mid-body (0.1 MiB over rest, bound 8 MiB),
  12.1 MiB sampled peak including uncollected garbage,
  0.6 MiB retained after a forced collection

node corpus/stream-heap.mjs --bytes=67108864 --bound=8
  body 64.0 MiB in 2.2 s; worker heap 0.9 MiB at rest,
  1.8 MiB live mid-body (0.9 MiB over rest, bound 8 MiB),
  retained 0.6 MiB after a forced collection
```

The live heap does not move with the body — 0.1 MiB at 16 MiB, 0.9 MiB at 64 MiB — and the bound is
absolute and smaller than either body, so a pass that buffered one cannot pass it. The corpus case
`body-over-cap` prints the other figure, the whole browser tree's peak RSS over the case's own
baseline, on all three engines: chromium 140.6 MiB, firefox 140.4 MiB, webkit 118.0 MiB (bound
220 MiB). That figure includes the renderer's own buffers, so it is a gross-change bound; the
proportional claim is the worker-heap one above.


## The live tier

Fifty-one real origins, measured through the same worker and the same relay, on a schedule
rather than on a pull request:

```sh
node corpus/run.mjs --live --engines=chromium          # all of them, writes `observed`
node corpus/run.mjs --live --origin=doc-mdn --engines=chromium
```

An origin is loaded **top-level** through `/sw/<url>`, not inside the harness's frame: a page
that sends `X-Frame-Options` is still the origin's page, and refusing to render it would be the
harness's fault. An origin the manifest marks `available: "endpoint"` — SSE, a playlist, a
binary — is fetched through the worker instead, where the assertions are status, bytes and a
first byte rather than the DOM. An origin may carry its own `assertions` array; otherwise a
document is held to what a document has to do, an endpoint to what an endpoint has to do.

Two numbers come out, and they are different questions:

- **loaded** — the page arrived through the worker and rendered.
- **loaded and contained** — and nothing its own origin serves went there directly. This is the
  baseline [004](../docs/design/004-corpus-and-attribution.md) records: how many origins need no
  rewriting at all. A cross-origin subresource that went direct is reported on the row, not
  failed, because the worker leaves a URL pointing at another origin exactly as the origin sent
  it, on purpose.

A site that answers no TCP connection from this machine is `UNREACHABLE`: it says nothing about
the stack, and a run that blamed a component for it would be lying.

### Verdicts

| Verdict | Meaning |
|---|---|
| `PASS` | Every assertion passed. |
| `REGRESSION` | An assertion failed and exactly one component owns it. |
| `UNATTRIBUTED` | An assertion failed and the rules blame nobody. **This fails the run.** |
| `REFUSAL` | The manifest expects a refusal (`origin-bound`); the page was measured, not asserted. |
| `UNREACHABLE` | This machine could not reach the origin at all. |

Attribution uses the owners in 004 — `routing`, `transport`, `engine`, `environment`,
`origin-bound` — and is a first-match rules pass over evidence: the worker's own refusals and
their wording, the page errors, the console, every request with whether it went through the
prefix, and the top-level status.

### What a run writes

`corpus/.out/live-report.json` holds the baseline, the ranked channels and the full evidence for
every origin. `corpus/.out/origins.json` is the manifest with `observed` filled in. With
`--no-write` the tracked manifest is left alone (the nightly does this); without it, each run
replaces that origin's own `observed` value in place, so the diff is observations and not a
reformat:

```json
"observed": [{ "date": "2026-12-15", "engine": "chromium", "state": "pass", "loaded": true, "contained": true, "owner": null, "note": null }]
```

### Flags

| Flag | Meaning |
|---|---|
| `--live` | Measure the manifest instead of the synthetic cases. |
| `--origin=a,b` | Only these origins. |
| `--engines=chromium` | Which engines, same as the synthetic tier. |
| `--timeout=30000` | Per-origin deadline, milliseconds. |
| `--settle=1500` | How long to keep collecting subresources after the load event. |
| `--connect=5000` | TCP reachability check before a probe starts. |
| `--no-write` | Leave `corpus/origins.json` untouched. |

[nightly.yml](../.github/workflows/nightly.yml) runs it on Chromium every morning and uploads the
report. It never runs on a pull request and is never a required check: a suite that goes red for
reasons nobody in the repository can fix gets ignored within a month, which is why the two tiers
stay separate.
