# AGENTS.md

Instructions for anyone — human or agent — working in this repository.

## What this is

Wayfarer is a web proxy built from the ground up. Three components and nothing else:

```
proxy app  →  WebSocket  →  WASM translator  →  POSIX API
```

The transport protocol is called **WTP** (Wayfarer Transport Protocol). It carries TCP streams; TLS and HTTP live above it.

## Read these first, in order

1. [docs/v1-scope.md](docs/v1-scope.md) — what v1 is, what it is not. **This is a contract.**
2. [docs/protocol/draft-01.md](docs/protocol/draft-01.md) — the wire format.
3. [docs/design/002-translator-api.md](docs/design/002-translator-api.md) — the Rust API.
4. [docs/guide/README.md](docs/guide/README.md) — how to use and extend it.
5. [docs/v2-plan.md](docs/v2-plan.md) — the proposed v2 plan: transport (track A), proxy
   product (track B), and the gate each track has to pass. Proposed, not yet a contract.
6. [docs/design/009-policy-card.md](docs/design/009-policy-card.md) — the policy card a
   deployment publishes: its surface, its schema, and what a reader may conclude from it.

## Layout

| Path | What | Language |
|---|---|---|
| `spec/vectors.json` | Golden frames and varints. The single source of truth for the wire format. | data |
| [getwtp/rewriter](https://github.com/getwtp/rewriter) | Prefix mapping for a response body: HTML attributes and CSS `url()`; its own repository since 0.1.0, consumed as a pinned release asset. | Rust |
| [getwtp/wtls](https://github.com/getwtp/wtls) | TLS 1.3 for the browser path, written here over RustCrypto; its own repository since 0.1.0, consumed as a pinned release asset (`node browser/fetch-wtls.mjs`). | Rust |
| `relay/` | Reference relay: WebSocket in, TCP out. Nothing parsed. | TypeScript/JS (Node) |
| [getwtp/posthouse](https://github.com/getwtp/posthouse) | The production relay: the same wire over `wtp`, WebSocket and WebTransport carriers, policy parity with `relay/`, bounded memory. Its own repository since 0.1.0; this tree builds it from the pinned tag for the interop matrix and the browser gate. | Rust |
| [getwtp/translator](https://github.com/getwtp/translator) | WTP core, crate `wtp`, compiled to WASM. Its own repository since 1.1.0; this tree loads the pinned release asset (`node browser/fetch-wtp.mjs`) and keeps the JS face. | Rust |
| [getwtp/http](https://github.com/getwtp/http) | TLS + HTTP/1.1 + the `wayfarer fetch` binary, crate `wayfarer-http`. Its own repository since 1.1.0. | Rust |
| `c/` | `wayfetch`: a hand-written HTTP/1.1 client for the `waf_*` C ABI, and its Node host. | C + JS |
| `browser/` | Service worker, harness page, JS face over `wtp.wasm`, its two carriers (WebSocket and WebTransport), and the headless-browser tests. | JS + HTML |
| `bench/` | Lossy-link benchmark: WTP against the reference Wisp implementation, through an emulated TCP path. | JS |
| `corpus/` | Compatibility corpus: one case per channel through the service worker, with every known failure attributed to a component. | JS |
| `relay/test/client.mjs` | Minimal WTP client used only by tests. | JS |
| `.github/workflows/ci.yml` | Every suite, on every push and pull request. | YAML |
| `rust-toolchain.toml` | Stable Rust with clippy, rustfmt and the wasm target, for CI and local alike. | TOML |
| `LICENSE`, `LICENSE-spec` | Code is AGPL-3.0-only; the protocol and its vectors are CC BY 4.0. | text |
| `SECURITY.md` | How to report a vulnerability, and what is in scope. | Markdown |
| `CONTRIBUTING.md` | Fork, branch, commit, pull request and merge workflow. | Markdown |
| `docs/` | Research, design, protocol, guides. | Markdown |

## Commands

```sh
# Rust core (29 tests: 22 core, 3 fuzz, 4 vectors)
node browser/fetch-wtp.mjs     # the pinned wtp.wasm; the crate is getwtp/translator now

# Relay (64 tests)
cd relay && npm install && npm test

# C client: clang -> WASM, then fetch local + a real page through the relay
node c/build.mjs && node c/test.mjs

# Rewriter: the body pass, and the WASM both browser paths load
node browser/fetch-rewriter.mjs   # the pinned rewriter.wasm; the crate is getwtp/rewriter now

# TLS 1.3 for the browser path (rustls is the test server, not the client)
node browser/fetch-wtls.mjs   # the pinned wtls.wasm; the crate is getwtp/wtls now

# Browser path: headless Chrome loads a page through the service worker (needs Chrome or Edge)
node browser/test.mjs
node browser/size.mjs    # the TLS wasm against its 640 KiB budget
node --test browser/jar.test.mjs browser/rewrite.test.mjs browser/wt.test.mjs
node browser/test-webtransport.mjs   # the same page over QUIC; needs getwtp/posthouse built (POSTHOUSE_DIR)
node browser/test-resume.mjs   # a carrier cut mid-stream and resumed; posthouse + real Chrome
node browser/test-dns.mjs   # 20 names, A and AAAA, over one UDP association; posthouse + playwright

# Corpus: every channel through the service worker, in Chromium, Firefox and WebKit
cd corpus && npm install && npx playwright install chromium && node run.mjs --engines=chromium

# Rust relay: its own gates run in getwtp/posthouse (cargo test, test/interop.mjs,
# test/webtransport.mjs, test/datagram.mjs, test/soak.mjs). Here, from a checkout
# of it at the pinned tag or a sibling posthouse/:
POSTHOUSE_DIR=posthouse node interop/matrix.mjs          # the A6 matrix, 23 cells
POSTHOUSE_DIR=posthouse node bench/posthouse-throughput.mjs --client=rust

# Benchmark against Wisp over a lossy link (needs the bench dependencies once)
cd bench && npm install && cd .. && node bench/bench.mjs

# Client: TLS and HTTP over the relay (unit + e2e, the e2e spawns node)
# HTTP/HTTPS layer: getwtp/http (its own repository; cargo test there)

# Everything, including the end-to-end run: real WASM core -> real relay -> real TCP
cd relay && npm run test:all

# Soak: 1 GiB byte-identical transfer, then N streams for a while (minutes, not ms)
cd relay && node test/soak.mjs --bytes=1073741824 --seconds=30 --streams=100

# Everything, from the repo root
node browser/fetch-wasm.mjs && cd relay && npm test && npm run test:integration
```

All of them must be green before any commit, and [.github/workflows/ci.yml](.github/workflows/ci.yml) runs them on every push and pull request: the vectors parity check against the pinned `wtp`, relay, integration, the C client, the browser check, the corpus on all three engines, a short soak and one benchmark trial. The ten-minute soak stays manual. Run `npm run test:all` after touching anything in flow control, window arithmetic, or the handshake: the bugs that matter there only show up past one window's worth of data.

## Rules

### 1. v1 scope is frozen

[docs/v1-scope.md](docs/v1-scope.md) lists what v1 is and what it is not. Ideas that are not v1 go in its parking lot, not into code. If a change cannot be justified by "this is v1", stop and ask.

### 2. The spec comes first

The order is always: spec → `spec/vectors.json` → both implementations. Never change an implementation to match a convenience, and never edit the spec to match the code. If the spec is wrong, change the spec, add a vector, then fix both sides.

### 3. One implementation per language, and they must agree

`spec/vectors.json` is read by `relay/test/protocol.test.mjs` here, and vendored into the `wtp` crate upstream (`tests/vectors.json`, `include_str!`). Adding a frame type or a field means adding a vector first. If one side passes and the other fails, the vector is right and one implementation is wrong, and the `vectors-parity` CI job is what keeps the vendored copy from drifting.

### 4. Small files, no spaghetti

- A module over ~250 lines is a smell. Split by responsibility, not by layer-of-the-week.
- `relay/src/` is split into `protocol.mjs` (the codec), `negotiate.mjs` (version and capability agreement), `carrier.mjs` (one transport connection), `session.mjs` (identity, token chain, carriers) and `streams.mjs` (the stream table and forwarding), with `relay.mjs` as wiring; `browser/` is one file per responsibility (`sw.js`, `channel.js`, `jar.js`, `rewrite.js`, `tls.js`, `wtp.js`). Follow that pattern.
- No module reaches across a boundary it does not own: the relay never learns HTTP, the translator never learns rewriting, the core never touches sockets or time.
- One job per function. If a function needs a paragraph to explain, split it.

### 5. No new dependencies without a reason

The relay depends on `ws`. The crate depends on nothing at runtime (`serde_json` is a dev-dependency for vector tests). Adding a dependency to the data path is a design decision, not a convenience.

### 6. Tests are part of the change

Every behaviour gets a test in the same commit. Prefer tests that would fail loudly if the behaviour regressed, and name them for the behaviour, not the function.

### 7. Commits

- Imperative subject, under ~70 characters: `translator: bound writes by peer credit`.
- Body explains *why*, not what the diff shows.
- Scope prefix by area: `protocol:`, `relay:`, `translator:`, `docs:`, `spec:`.
- Work on a topic branch and open a pull request to `main`; see [CONTRIBUTING.md](CONTRIBUTING.md). Merge only after CI is green and review is complete.
- **Always push after every commit.** A commit is not finished until it is pushed to the current branch's remote; never leave commits local-only.

### 8. Do not commit

`node_modules/`, `target/`, editor state, secrets, or generated bundles. `.gitignore` covers the first two; do not weaken it.

## Adding a frame type

1. Add it to `docs/protocol/draft-01.md` with its payload layout and rules.
2. Add a vector to `spec/vectors.json`.
3. Implement decoding in `getwtp/translator`'s `src/frame.rs` (constants) and handling in `src/client/inbound.rs`, in the commit that copies the new vector into that crate.
4. Implement it in `relay/src/protocol.mjs` and `relay/src/relay.mjs`.
5. Tests on both sides, and an error path for peers that cannot handle it.

## Style notes

- Rust: `#![deny(clippy::all)]`; prefer explicit types at boundaries; no `unwrap()` in library code (tests may use it).
- JS: ESM only, no build step, no TypeScript compiler in the loop for the relay.
- Errors carry a WTP code from `wtp::code` when they would go on the wire, and `0` when they are local.
- Comments explain decisions, never syntax.
