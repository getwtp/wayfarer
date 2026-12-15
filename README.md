# wayfarer

The most advanced web proxy on Earth.

```sh
cd translator && cargo test          # 23 tests
cd relay && npm install && npm test  # 21 tests
cd relay && npm run test:all         # builds the WASM and runs everything end to end
```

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
