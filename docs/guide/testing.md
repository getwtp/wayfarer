# Testing

Every suite in this tree, plus the libraries' own suites in their own checkouts. All of them
must be green before any commit.

```sh
cd relay && npm test                 # 47 tests: 22 relay, 20 codec, 5 address policy
node c/build.mjs && node c/test.mjs  # C client in WASM: 6 checks, incl. a real page
node browser/test.mjs                # headless Chrome: 2 checks, a page through the service worker
node --test browser/jar.test.mjs browser/rewrite.test.mjs  # the cookie jar, and the URL mapping
cd corpus && node run.mjs --engines=chromium  # 27 channel cases, 260 checks, on any of three engines
cd corpus && node memory.mjs              # 2 GiB through the worker + a long-lived page: peak RSS and worker heap
cd corpus && node run.mjs --live --engines=chromium  # 51 real origins; nightly, never a merge gate
node bench/bench.mjs                 # WTP against Wisp over an emulated lossy link (cd bench && npm install once)
cd relay && npm run test:all         # builds the WASM and runs everything, including integration
cd relay && node test/soak.mjs --bytes=1073741824 --seconds=30 --streams=100
```

The compiler and crate suites are not in this tree any more. Run them in the checkout of the
repository that owns the code:

```sh
git clone https://github.com/getwtp/translator && cd translator
cargo test && cargo clippy --all-targets && cargo fmt --check   # 29 tests: 22 core, 3 fuzz, 4 vectors

git clone https://github.com/getwtp/rewriter && cd rewriter
cargo test                                                      # the body pass: 26 grammar cases

git clone https://github.com/getwtp/http && cd http
cargo test && cargo clippy --all-targets                        # TLS + HTTP: unit, command, end-to-end
```

The `wayfarer-http` end-to-end tests ([getwtp/http](https://github.com/getwtp/http)) spawn the real Node relay and a local HTTP server, then fetch through the whole stack. They cover a plain body, a redirect chain, and a truncated response — which must be an error, not a short read. They find the relay through `WTP_RELAY_DIR` or a sibling checkout, so point it here if you run them from another directory.

## The shared vectors

[`spec/vectors.json`](../../spec/vectors.json) is the contract between the two implementations. It holds:

- `varints` — every encoding shape we rely on, with exact hex.
- `invalidVarints` — non-minimal, oversized and truncated encodings, which must be rejected.
- `frames` — full frame hex with the fields it must decode to.
- `coalesced` — several frames in one carrier message.
- `hello` and `connect` — the shape of those messages.
- `v2` — draft 02 §14's set: a version-2 `HELLO` and a v1-caps offer as exact frame bytes, the
  caps flags byte and an unknown `required` id, §3.5's repeat rule (three `carrier` values as
  three entries of one value each), `DATAGRAM` (including a zero-length one),
  `CONNECT` with `proto = 2` and a 16-byte `ip`, and `RESUME`/`RESUMED` with the
  impossible-offset rejection.

`tests/vectors.rs` in [getwtp/translator](https://github.com/getwtp/translator) and
`relay/test/protocol.test.mjs` here both read it. That is deliberate: two implementations of one protocol drift unless something forces them together, and a shared file is the cheapest forcing function we have.

**To change the wire format:** edit the spec, then the vectors, then both implementations. In that order. If one suite is red and the other is green, the vector is right.

## What the Rust tests cover

These live in the crate's repository; the paths are relative to its root.
`tests/core.rs`, one test per behaviour:

| Area | Tests |
|---|---|
| Handshake | preface first, HELLO contents, not ready before the peer's HELLO, CONNECT before HELLO refused, the peer's `max_streams` is the stream limit |
| Streams | CONNECT payload, unknown stream errors, server may not open streams |
| Credit | writes bounded by peer window, resume on `WINDOW`, connection window, `max_frame` splitting |
| Receive | read grants credit at half consumed, peer exceeding the window is an error, partial frames buffered |
| Lifecycle | FIN gives EOF, RESET is reported and blocks writes, write after FIN refused |
| Control | PING answered with PONG, ERROR sets the connection error, GOAWAY sets it, resets streams past `last_stream` and refuses new ones, unknown frames ignored |
| Resolution | RESOLVE/RESOLVED round trip |

`tests/vectors.rs` covers varints, invalid varints, frames, and coalescing against the JSON.

`tests/fuzz.rs` feeds the decoder mutated and truncated frames (every prefix of a valid frame, random bit flips with a fixed seed, oversized varints, unknown frame types) and asserts it never panics and never returns a stream id it was not given. A protocol decoder is the one place where "it should not crash on hostile bytes" is a testable claim.

## What the Node tests cover

`relay/test/protocol.test.mjs` — the codec: varints, frame vectors, coalescing, rejection cases, HELLO and CONNECT round trips.

`relay/test/relay.test.mjs` — the server against a real WebSocket and a real TCP echo server:

- handshake, 100 KB byte-exact echo, a 4-byte window honoured and resumed
- bad preface, `proto = udp` rejection, `RESOLVE`
- private destinations blocked by literal IP **and** by a name that resolves to one
- frames coalesced into one message all handled
- the queue for a slow client stays bounded (the relay pauses the origin socket)
- a response bigger than the client's window arrives whole and FIN comes last
- a paused origin resumes once its queue drains
- a stalled stream does not slow the others: an origin that accepts and never reads drives one stream to its queue cap and zero credit, and twenty round trips on a sibling stream in the same session still finish in well under a second
- a session byte quota ends the session with `THROTTLED`
- an idle session is ended with `GOAWAY` and `THROTTLED`, the carrier closes, and a peer `GOAWAY` is answered with `GOAWAY`

## The C client

`c/` holds `wayfetch`, a hand-written C HTTP/1.1 client compiled with clang to
WASM against the `waf_*` ABI. `node c/build.mjs` compiles it; `node c/test.mjs`
runs six checks through the real translator and relay, ending with a real page
(`http://example.com/`) through a relay with default policy. See
[Using the C ABI](c-client.md).

Building it found two relay bugs in the first hour, both now tested: the relay
sent `FIN` when the origin ended even with unsent bytes still queued (which
truncated any response bigger than the client's window), and a paused origin
socket was never resumed when its queue drained.

## The browser

`node browser/test.mjs` starts a local origin page (HTML, stylesheet, PNG, a
script's `fetch("api")`), the relay, and the harness server, then drives
headless Chrome or Edge over CDP with Node's built-in WebSocket — no browser
automation dependency. Two checks: the page's five requests all come through the
relay and the browser really parses them (style applied, image decoded, JSON
fetched); and `http://example.com/` loads through the service worker with no
rewriting. See [The browser path](browser.md).

## The channel corpus

`corpus/run.mjs` asks a narrower question than `browser/test.mjs` does, one channel at a time,
through the same real service worker and the same real relay, on Chromium, Firefox and WebKit.
Every check has a verdict, and a check that fails carries the component that owns the failure:

| Verdict | Meaning |
|---|---|
| `PASS` | passed, nothing known about it |
| `GAP` | failed exactly as the case said it would, with an owner — known work, not a surprise |
| `FIXED` | a gap that now passes; delete its marker so it is guarded |
| `REGRESSION` | failed, and the attribution rules blame a component |
| `UNATTRIBUTED` | failed with no explanation; this fails the run |

The three cases the rewrite milestone added (`js-string-url`, `json-string-url`, `body-over-cap`) fail
against the pinned v0.1.1 rewriter wasm, which is what makes them evidence: against a locally built
0.2.0 they pass on all three engines, and that run is what the corpus README publishes.
`worker-echo` is known-flaky on capy-hollis-vm's Chromium (about 1 run in 4, worker never starts,
origin never sees `/w.js`; the same on the pinned build), so re-run it before treating it as news.

Twenty-seven cases, 260 checks, passing on all three engines, and two cases skipped on WebKit with
their reasons printed: documents, status codes, an aborted fetch, a `HEAD` that answers with its head
alone, chunked streaming reassembled byte-exact, SSE with real gaps between events, `Range` answered
with a real 206 and a resume whose halves hash to the origin's whole file, relative redirects, a
root-absolute `Location` and a root-absolute `url()` in a stylesheet both mapped back inside the
prefix, a cookie round trip through the worker's jar, a worker started through the prefix,
`COOP`/`COEP` and a Subresource Integrity check, a media segment whose bytes hash identically to the
origin, the real `navigator` in the page and the worker's `User-Agent` at the target, a WebSocket
that records its own direct-connection gap, a real form POST that lands with its body, a 307 followed
as a POST with the same body, JSON and multipart posts, and a body past the request bound refused
with a 413. No case carries a `known` marker, so anything that fails here is a regression and not a
note.

That list is the rewriter's requirements list, and it came from evidence rather than intuition —
which is the entire point of running it before the rewriter exists. See
[the corpus README](../../corpus/README.md) and [004](../design/004-corpus-and-attribution.md).

In CI two jobs install browsers every run — the corpus job (three engines) and the dns gate (two) —
which is two downloads each: the browsers themselves and the ~192 MiB of system libraries
Playwright's `--with-deps` pulls from apt. Both are caches, so a cache miss is the only time either
is fetched:

| Cache | Path | Key |
|---|---|---|
| browsers | `~/.cache/ms-playwright` | `<runner.os>-playwright-<version>-<job>`, the version read from `corpus/package-lock.json` |
| system-library debs | `~/.cache/wayfarer-apt`, copied into `/var/cache/apt/archives` so apt reuses them | `<runner.os>-<ImageOS>-playwright-deps` |

The browsers are keyed per job because a job's entry has to hold the engines that job installs: an
entry carrying three engines, restored by the two-engine gate, would be a hit that is missing
nothing — and one carrying two, restored by the corpus job, would be a hit missing WebKit, which
is what the completeness check is there to catch. The debs are shared, because both jobs install a
subset of one apt list and apt ignores a deb it has no use for.

So a lockfile bump invalidates the browsers and a move to a different runner image family
invalidates the debs, and nothing else invalidates either. The deb key names the image family
rather than its exact version because the hosted fleet is never on one image at a time: apt
matches a deb by its exact version, so one left over from a superseded image is ignored and only
the packages that changed are fetched. The libraries still have to be installed on every run — they
land in the runner's system directories, not in anything a cache can carry — but with the debs
cached that is dpkg time with no mirror in it.

Tier 2 is the live tier: `node corpus/run.mjs --live` measures the fifty-one origins in
`corpus/origins.json` through the same worker and the same relay, writes what it saw back into
each origin's `observed`, and prints the baseline. The first recorded run: **34 of 51 origins
load with no rewriting**, 43 load at all, two were unreachable from the machine that ran it, and
four failures carried an owner (`routing` 2, `engine` 2) with none unattributed. The run on
2026-12-17 (capy-hollis-vm, chromium, local 0.2.0 rewriter build) puts it at **37 of 51 loaded and
contained**, with `developer.mozilla.org` and `bbc.com/news` contained; the two remaining `routing`
failures are Wikipedia's `Special:CentralAutoLogin/start`, a URL its JavaScript assembles at run
time. It runs on a schedule — [nightly.yml](../../.github/workflows/nightly.yml) — and
never on a pull request: what it produces is a ranked work list, not a merge gate.

`relay/test/client.mjs` is a test-only client. It is not the translator and must never grow into one: if it starts implementing behaviour the Rust core has, delete it and test through the core instead.

## Writing a test that is worth having

- Name it for the behaviour: `peer_exceeding_the_window_is_a_flow_control_error`, not `test_read_2`.
- Make it fail loudly if the behaviour regresses. A test that passes when the feature is removed is worse than no test.
- Test the error path as often as the happy path. Every protocol bug we have hit so far was an error path.
- Prefer the smallest fixture that exercises the rule. Two frames beat a whole session.

## Integration: all three components at once

```sh
cd relay && npm run test:all
```

`relay/test/integration.mjs` loads the real `wtp.wasm` pinned from the translator's release, drives it through the `waf_*` C ABI, and talks the real protocol over a real WebSocket to the real relay, which dials a real TCP server. Nothing is mocked, and there is no WebSocket client in Rust: JS owns the socket, WASM owns the protocol.

| Test | Proves |
|---|---|
| 100 KB echo, byte-identical | the whole path preserves bytes exactly |
| same stream reused | credit refills and a stream survives successive transfers |
| plain HTTP GET | real request/response semantics through the stack, including `FIN` |
| 32 streams at once | multiplexing and per-stream isolation |
| 4 MB round trip (~90 MB/s) | sustained throughput, not just correctness |

## The lossy-link benchmark

`bench/bench.mjs` is the v1 scope's stop-and-fix check: WTP and the reference
Wisp implementation behind identical emulated bad TCP paths, fetching the same
payloads. On 9 trials per point WTP is 0.66–0.67x Wisp's time for a small
request in every loss configuration (its handshake is one round trip shorter)
and 0.96–1.00x on bulk transfers, where the carrier's congestion window is the
bottleneck. See [Benchmark against Wisp](benchmark.md).

Two things this test caught that the unit tests could not:

**A flow-control deadlock.** The window top-up threshold was half of everything *ever granted*, so as credit accumulated the threshold climbed past what the peer could hold and both ends waited forever — the sender for credit, the receiver for data. It only appeared after about 768 KB. The threshold is now half of the *remaining* window, in both implementations, and `window_credits_are_not_lost_over_a_long_transfer` is the regression test.

**A lost handshake.** The relay sends its preface and `HELLO` the instant the socket opens. A listener attached after `open` drops them and the handshake hangs with no error. The driver buffers first and replays.

Write and read concurrently in any test bigger than the window. A peer that writes a whole buffer before reading anything stalls at its own window, exactly as TCP would — that is flow control working, not a bug.

## Soak: the bugs that need minutes

```sh
cd relay && node test/soak.mjs --bytes=1073741824 --seconds=30 --streams=100
```

`relay/test/soak.mjs` is the gate for the capacity claims in `docs/design/000-stack.md`. It runs three checks against a real relay and a local echo server:

| Check | Gate |
|---|---|
| 1 GiB one direction, byte-identical | v1's documented capacity, and no deadlock past many windows |
| N streams for T seconds, all echoing | multiplexing holds under sustained concurrency |
| relay queue under `N * 4 MiB + 8 MiB` | per-stream caps bound memory; a slow client cannot grow the relay without limit |

It is not part of `npm test` because it takes tens of seconds to minutes. Run it after touching flow control, windows, credit, or the queues.

One thing the soak taught us about the *test*, not the protocol: the session window is a single budget shared by every stream, and a hundred writers re-arming an identical 1 ms timer in the same order each tick starve all but the first ~30 of them. That looked exactly like a protocol deadlock — 67 readers idle, writers out of credit — while the relay's per-stream windows were wide open the whole time. The retry sleep is now jittered. If a stall ever shows up again, dump `relay.debug()` first: full per-stream `sendWindow`/`recvWindow` with an empty queue means the loss is in the writer's scheduling, not in credit.

Both of the flow-control bugs this project has found were **the same mistake in two places**, and neither was visible below one window of data:

1. The **stream** window's top-up threshold was half of everything ever granted, so the threshold climbed past what the peer could hold. Fixed to half of the *remaining* window; `window_credits_are_not_lost_over_a_long_transfer` guards it.
2. The **session** window had two faults: the client never granted back connection credit at all, and its `session_recv_window` was never decremented on receive, so the same cumulative threshold crept past the relay's budget and deadlocked after ~12 MiB. Fixed by charging arrivals against the window and granting half of what remains; `connection_credit_is_topped_up_too` guards the credit path, and the 1 GiB soak is the test that catches a regression in either.

Proof from the full ten-minute run (`--bytes=1073741824 --seconds=600 --streams=100`):

```
PASS  transfer: 1024 MiB byte-identical  (37.1 MiB/s one direction, 27.6s)
PASS  concurrency: 100 streams for 600s  (59760 MiB, peak queue 1344 KiB, 0 stalls)
PASS  memory: relay queue stayed within the per-stream caps  (peak 1.3 MiB of 408 MiB budget)
```

That run moved ~58 GiB across 100 concurrently active streams over ten minutes with zero stalls and a relay queue that never exceeded 1.3 MiB.
