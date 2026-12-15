# wayfarer

The most advanced web proxy on Earth.

```sh
cd translator && cargo test          # 29 tests: the protocol
cd relay && npm install && npm test  # 26 tests: the relay
cd relay && npm run test:all         # builds the WASM and runs everything end to end
cd client && cargo test              # 10 tests: TLS and HTTP through a real relay
node c/build.mjs && node c/test.mjs  # 6 checks: the C client in WASM, incl. a real page
node browser/test.mjs                # 2 checks: a page in headless Chrome via the service worker
(cd bench && npm install) && node bench/bench.mjs  # WTP vs Wisp over a lossy link
```

Fetch something:

```sh
cd relay && node src/relay.mjs 8081
cd client && cargo run --release -- fetch https://example.com --body
node c/host.mjs http://example.com/ --relay 127.0.0.1:8081 --body
```

## Status

| Milestone | State |
|---|---|
| M1 transport: WTP core, relay, WASM ABI | done, 5 end-to-end checks |
| M2 TLS + HTTP/1.1 + `wayfarer fetch` | done, byte-identical to curl |
| M3 socket ABI for compiled-to-WASM programs | done: `c/wayfetch.c` linked against `waf_*`, fetches a real page |
| M4 browser service worker | done: a real page (example.com) and a full HTML/CSS/image/fetch page load through the worker |

## Start here

- [Guides](docs/guide/README.md) — how it works, how to use the crate, how to write a relay, how to test.
- [AGENTS.md](AGENTS.md) — layout, rules, conventions for anyone working in the repo.
- [v1 scope](docs/v1-scope.md) — what v1 is, and what it deliberately is not.

## Protocol

- [Wayfarer Transport Protocol, draft 01](docs/protocol/draft-01.md) — frames, flow control, datagrams, name resolution, errors, and the POSIX socket mapping that makes the same library usable by compiled-to-WASM apps.
- [spec/vectors.json](spec/vectors.json) — the shared golden vectors both implementations test against.

## Design

- [The stack](docs/design/000-stack.md) — what we build: one relay surface, the channel checklist, what every channel must guarantee, security, costs, build order.
- [Bring-up](docs/design/001-bring-up.md) — the three components and the milestones that prove them.
- [Translator API](docs/design/002-translator-api.md) — the Rust crate's core, socket layer, C ABI and JS face.

## Research

- [The web proxy stack, and the thirty years that produced it](docs/research/000-the-stack-and-its-history.md) — how Scramjet, Wisp, epoxy-tls and libcurl.js fit together, what each era of proxy died of, and where the current stack is still weak.
- [Transport engine: build, borrow, or fork](docs/research/001-transport-engine.md) — why libcurl.js is the wrong foundation and what we'd own instead.
- [A protocol worth replacing Wisp with](docs/research/002-protocol-design.md) — where the real latency lives, a byte-credited, batched wire format, and Wisp's drawbacks with the spec line that causes each.
