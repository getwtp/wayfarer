# Wayfarer

**A web proxy built from scratch, protocol first.**

[![CI](https://github.com/sectersion/wayfarer/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/sectersion/wayfarer/actions/workflows/ci.yml)

Most web proxies are a proxy glued to a transport somebody else wrote. Wayfarer is the
transport: **WTP** (Wayfarer Transport Protocol) carries TCP streams over a single
WebSocket, with its own handshake, flow control, error codes and flow-control accounting.
TLS and HTTP live above it, in the client. One implementation per language, both checked
against the same golden vectors.

```mermaid
flowchart LR
  A["proxy app<br/>WASM program<br/>service worker"] -->|"waf_* C ABI<br/>or JS face"| B["wtp translator<br/>Rust → WASM"]
  B -->|"WTP frames<br/>one WebSocket"| C["relay<br/>Node, reference"]
  C -->|"raw bytes"| D["TCP<br/>any port"]
```

Because the translator exposes a flat C socket ABI, it is not only a proxy ingredient:
any program compiled to WASM can link against it and get a network. That is the point of
the C ABI, and the reason `c/wayfetch` exists — a hand-written HTTP/1.1 client, compiled
with clang, fetching real pages through the relay.

## Why

- **One round trip less.** The client and server HELLOs cross on the wire; the relay sends
  its preface the moment the socket opens. On a 40 ms RTT link that is a third off a small
  request, measured against the reference Wisp implementation in every loss configuration.
- **Spec first.** The wire format is [normative prose](docs/protocol/draft-01.md) plus
  [golden vectors](spec/vectors.json) that both the Rust core and the Node relay must pass.
  Neither implementation is the spec.
- **Bounded by construction.** Byte-credited streams, 256 KiB per stream, 8 MiB per
  session, per-stream queue caps, `THROTTLED` with retry-after, `GOAWAY` with a last-stream
  id, and a decoder that survives fuzzing.
- **Two languages, one protocol.** Rust (`getwtp/translator`, `getwtp/http`) and JavaScript
  (`relay/`). No shared code, no generated bindings, one contract.

## Quick start

```sh
# 1. The relay: one WebSocket in, one TCP socket out, nothing parsed.
cd relay && npm install && node src/relay.mjs 8081

# 2. Fetch through it, with TLS and HTTP/1.1 in the client. The client is
#    getwtp/http; the `wayfarer` binary is what it installs.
cargo install --git https://github.com/getwtp/http
wayfarer fetch https://example.com --body

# 3. Or a C program compiled to WASM, using the same translator.
(cd relay && npm run build:wasm)
node c/build.mjs && node c/host.mjs http://example.com/ --relay 127.0.0.1:8081 --body

# 4. Or a real page in a browser, through the service worker, with no rewriting.
node browser/serve.mjs --port 8090 --relay 127.0.0.1:8081
```

The harness at `http://127.0.0.1:8090/` loads a target page — relative-URL sites like
`example.com` work as-is, because v1 deliberately does no rewriting.

## What is here

| Path | What | Language |
|---|---|---|
| [`spec/vectors.json`](spec/vectors.json) | Golden frames and varints. The single source of truth. | data |
| [`getwtp/translator`](https://github.com/getwtp/translator) | WTP core, crate `wtp`: frames, flow control, session state, the C ABI. Its own repository; this tree loads its release asset and keeps only the JS face (`browser/wtp.js`). | Rust → WASM |
| [`getwtp/rewriter`](https://github.com/getwtp/rewriter) | Prefix mapping for a response body: URL-bearing HTML attributes and CSS `url()` values, a JavaScript string literal or JSON value whose whole value is a URL, and a streaming pass for bodies past the worker's buffer. Its own repository; the worker loads its release asset. | Rust → WASM |
| [`getwtp/wtls`](https://github.com/getwtp/wtls) | TLS 1.3 for the browser path, in its own repository; the worker loads its release asset. | Rust → WASM |
| [`relay/`](relay/) | Reference relay: WebSocket in, TCP out, bytes forwarded, nothing parsed. | JS (Node) |
| [`getwtp/http`](https://github.com/getwtp/http) | TLS (rustls) + HTTP/1.1 + the `wayfarer fetch` binary. Its own repository. | Rust |
| [`c/`](c/) | `wayfetch`: a hand-written HTTP/1.1 client for the `waf_*` ABI, and its Node host. | C + JS |
| [`browser/`](browser/) | Service worker, harness page, JS face over `wtp.wasm`, headless-browser test. | JS + HTML |
| [`corpus/`](corpus/) | Compatibility corpus: every channel through the service worker, with each known failure attributed to a component. | JS |
| [`bench/`](bench/) | Lossy-link benchmark: WTP against the reference Wisp implementation. | JS |
| [`docs/`](docs/) | Research, design, protocol, guides. | Markdown |

## Status: v1

Every gate in [docs/v1-scope.md](docs/v1-scope.md) is met and measured.

| Gate | Result |
|---|---|
| 1 GiB transfer, byte-identical | 1024 MiB, 37.1 MiB/s, 27.6 s |
| 100 streams for ten minutes, memory bounded | 59,760 MiB moved, 0 stalls, peak relay queue 1.3 MiB of 408 MiB budget |
| One stalled stream does not slow the others | verified in `relay/test/relay.test.mjs` |
| `FIN`, `RESET`, `GOAWAY`, window accounting, fuzzing | 29 `wtp` tests, 3 fuzz targets, 5 vector cases |
| `wayfarer fetch` beats a curl baseline on byte-exactness, and streams | 10 client tests, 3 end-to-end |
| A hand-written C client in WASM fetches a real page | 6 checks, including `http://example.com/` |
| One real page loads in a browser with no rewriting | 2 checks in headless Chrome, including `example.com` |

### Against Wisp

The scope had a stop-and-fix gate: *if we don't beat Wisp on a lossy link, stop and fix the
protocol*. Median of 9 trials per point over an emulated TCP path (1400-byte packets, 40 ms
RTT, loss with fast retransmit and cwnd halving):

| Link | Scenario | WTP | Wisp | WTP / Wisp |
|---|---|---|---|---|
| clean | small request | 126 ms | 190 ms | **0.67x** |
| clean | 4 × 512 KiB | 1583 ms | 1648 ms | **0.96x** |
| 1% loss | small request | 127 ms | 191 ms | **0.66x** |
| 1% loss | 4 × 512 KiB | 4469 ms | 4461 ms | 1.00x |
| 3% loss | small request | 127 ms | 191 ms | **0.66x** |
| 3% loss | 4 × 512 KiB | 7949 ms | 8191 ms | **0.97x** |

Every response byte-identical. Latency is the win; bulk throughput is at parity because
under loss the carrier's own TCP sets the ceiling. Details and caveats in
[`bench/README.md`](bench/README.md).

### Performance: the Rust relay against the Node reference

Measured by [`.github/workflows/bench.yml`](.github/workflows/bench.yml) on the `posthouse`
`v0.1.6` pin in [run 50353251425](https://github.com/getwtp/wayfarer/actions/runs/50353251425)
on **2026-12-18**: GitHub's `ubuntu-latest` image (ubuntu-26.04), an AMD EPYC 7763 64-Core,
Node 22.24.0. Seven interleaved trials of 256 MiB through the Rust `wtp` client and five of
128 MiB through the Node client, the two relays alternating trial by trial in one window.

**Every absolute rate below is a property of that box.** A different runner moves them by
tens of percent, and this table's predecessor was measured on an EPYC 9V74 two days earlier
against the in-tree `relayd/` at `7a016898` rather than `getwtp/posthouse`, so not one of its
cells is comparable with one here. What survives a runner change is the ratio, because both
relays ran interleaved on one machine in one window — that is the claim.

| Metric | Rust relay (`posthouse` v0.1.6, 1 thread) | Node reference (`relay/src`) | Ratio |
|---|---|---|---|
| Rust `wtp` client, 256 MiB, 7 trials | **977.1 MiB/s (823–1128)** | 507.9 MiB/s (325–586) | **1.92×** |
| Rust client, per relay-CPU-second | **1067 MiB/s** | 474 MiB/s | **2.25×** |
| Node WTP client, 128 MiB, 5 trials | 592.6 MiB/s (464–627) | 507.9 MiB/s (236–566) | 1.17× |
| Node client, per relay-CPU-second | **1164 MiB/s** | 441 MiB/s | **2.64×** |
| Soak, 1 GiB byte-identical | 325.0 MiB/s (3.15 s) | 320.7 MiB/s (3.19 s) | 1.01× |
| Soak, 100 concurrent streams × 256 KiB | 0.23 s | 0.28 s | 1.2× |
| **Peak relay RSS under the soak** | **12.7 MiB** | **117.4 MiB** | **9.2× less** |
| Coupling, WebTransport, 32 × 256 KiB, 5% datagram loss | **0 stalled of 32, 3.18 MiB/s, 810 datagrams dropped, every byte identical** | — | — |

Through the Rust client the relay moves 1.92× the bytes and 2.25× the bytes per
relay-CPU-second; through the JS client, where the client is the ceiling for both relays, the
same comparison reads 1.17× and 2.64×. The per-core figure is the relay process's own
`utime + stime`, so neither the client nor the kernel copy can flatter it, and the two memory
figures are each relay process sampled by the same soak.

**No cell here is a comparison with the table this replaces, and one would mislead if it were
read as one.** The last published set put the Rust relay at 653.1 MiB/s through the JS client
and the reference at 633.7; this run reads 592.6 and 507.9. That change moved with the
runner, not with the relay — the reference itself fell from 633.7 to 507.9 in the same step —
and the only claim being made is the same-run one, 1.17× and 2.64×. Every figure in this
table is a property of this host on this run.

**The soak and the coupling line are the correctness claims, and both pass on the shipped
relay.** One gibibyte arrives byte-identical at 325.0 MiB/s against the reference's 320.7,
and the WebTransport carrier finishes all 32 streams at 3.18 MiB/s with none stalled, 810
datagrams dropped and every byte still identical. A relay that corrupts or shortens anything
under load or loss fails those two lines, and the release these numbers come from —
`posthouse` v0.1.6 — is the one that fixes a resumed stream reading bytes it never received,
so the measurement and the fixed code are the same tree. Method, conditions and the
carrier-coupling runs are in [`bench/README.md`](bench/README.md); the Rust relay's own
defaults and bounded-memory arithmetic are in
[`getwtp/posthouse`'s README](https://github.com/getwtp/posthouse#readme).

## Tests

```sh
node browser/fetch-wasm.mjs                                                     # every pinned wasm: wtp, wtls, rewriter
cd relay && npm install && npm test                                             # 70: 22 relay, 20 codec, 17 v2, 6 interop, 5 addresses
cd relay && npm run test:all                                                    # 5 end-to-end
node c/build.mjs && node c/test.mjs                                             # 6
node browser/size.mjs                                                           # the TLS wasm against its budget
node browser/test.mjs                                                           # 2
node --test browser/jar.test.mjs browser/rewrite.test.mjs                       # the cookie jar, the URL mapping
(cd bench && npm install) && node bench/bench.mjs                               # comparison
cd relay && node test/soak.mjs --bytes=1073741824 --seconds=30 --streams=100     # soak
```

All of these run in CI ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)), and so does the
vectors parity check that diffs [`spec/vectors.json`](spec/vectors.json) against the pinned
translator tag. The full ten-minute soak stays a manual run.

The Rust libraries are their own repositories — [translator](https://github.com/getwtp/translator),
[rewriter](https://github.com/getwtp/rewriter), [wtls](https://github.com/getwtp/wtls),
[http](https://github.com/getwtp/http) — so their suites run in their own checkouts:
`cargo test && cargo clippy --all-targets` there, not here. This tree consumes them as pinned
release assets and checks the pins agree. The pins are the tags that
[`browser/fetch-wtp.mjs`](browser/fetch-wtp.mjs), [`fetch-wtls.mjs`](browser/fetch-wtls.mjs) and
[`fetch-rewriter.mjs`](browser/fetch-rewriter.mjs) name — `v1.11.4`, `v0.1.3` and `v0.2.1` today —
with the vectors-parity job curling the translator's `tests/vectors.json` from the same tag the
core is pinned at, so the vendored copy checked is the one the worker runs.
[getwtp/http](https://github.com/getwtp/http) has no pin here: `wayfarer fetch` is installed from
its own repository (`cargo install --git`), and its `wtp` dependency is the tag that repository
names.

## Docs

- [How it works](docs/guide/how-it-works.md) — the whole picture in one page.
- [Threat model](docs/guide/threat-model.md) — what a relay operator can see, what
  TLS through it protects, what is refused, and what to configure before serving
  strangers.
- [Protocol draft 01](docs/protocol/draft-01.md) — frames, flow control, errors, and the
  POSIX socket mapping.
- [Interop matrix](docs/interop-matrix.md) — carrier × peer version × feature, each
  cell a test or an attributed gap.
- [v2 plan](docs/v2-plan.md) — WebTransport, UDP and datagrams, resumption, multipath,
  priorities, the Rust relay, and the proxy stack that sits on top.
- [Using the crate](docs/guide/using-the-crate.md) — writing something on top of `wtp`.
- [Writing a relay](docs/guide/writing-a-relay.md) — implementing the other end, in any language.
- [The C ABI](docs/guide/c-client.md) — programs compiled to WASM on the wire.
- [The browser path](docs/guide/browser.md) — a service worker, a real page, no rewriting.
- [Benchmark](docs/guide/benchmark.md) — how the comparison is built and what it means.
- [Testing](docs/guide/testing.md) — what must pass before a commit.
- [Changelog](CHANGELOG.md) — release history.
- [Contributing](CONTRIBUTING.md) — fork, branch, commit, pull request and merge workflow.
- [Design](docs/design/000-stack.md) — the full stack, security model and build order.
- [Research](docs/research/000-the-stack-and-its-history.md) — thirty years of proxy stacks,
  and where the current one is still weak.
- [Security](SECURITY.md) — how to report a bug, and what counts as one.

## Not in v1

UDP and datagrams, WebTransport, resumption, HTTP/2, rewriting and sandboxing, site patches,
remote browsers, caching, accounts. Each has a designed extension path — reserved frame ids,
capability flags, a handshake that can grow — so none of them breaks v1 peers.
[docs/v1-scope.md](docs/v1-scope.md) is the contract, and its parking lot is where new ideas
wait.

## License

Two licenses, on purpose:

- **Code** — `relay/`, `c/`, `browser/`, `bench/` and
  everything else: [AGPL-3.0-only](LICENSE). Run a modified relay as a service and
  you publish your changes.
- **The protocol** — [docs/protocol/draft-01.md](docs/protocol/draft-01.md) and
  [spec/vectors.json](spec/vectors.json): [CC BY 4.0](LICENSE-spec). Implement
  WTP in any language, ship it, keep your implementation closed if you like; the
  only requirement is attribution. A protocol nobody can implement freely is not
  a protocol.
