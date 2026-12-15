# Testing

Two suites, one shared source of truth. Both must be green before any commit.

```sh
cd translator && cargo test        # 22 tests: 18 core, 4 vectors
cd translator && cargo clippy --all-targets
cd relay && npm test               # 16 tests: 13 relay/protocol, 3 vectors
```

## The shared vectors

[`spec/vectors.json`](../../spec/vectors.json) is the contract between the two implementations. It holds:

- `varints` — every encoding shape we rely on, with exact hex.
- `invalidVarints` — non-minimal, oversized and truncated encodings, which must be rejected.
- `frames` — full frame hex with the fields it must decode to.
- `coalesced` — several frames in one carrier message.
- `hello` and `connect` — the shape of those messages.

`translator/tests/vectors.rs` and `relay/test/protocol.test.mjs` both read it. That is deliberate: two implementations of one protocol drift unless something forces them together, and a shared file is the cheapest forcing function we have.

**To change the wire format:** edit the spec, then the vectors, then both implementations. In that order. If one suite is red and the other is green, the vector is right.

## What the Rust tests cover

`translator/tests/core.rs`, one test per behaviour:

| Area | Tests |
|---|---|
| Handshake | preface first, HELLO contents, not ready before the peer's HELLO, CONNECT before HELLO refused |
| Streams | CONNECT payload, unknown stream errors, server may not open streams |
| Credit | writes bounded by peer window, resume on `WINDOW`, connection window, `max_frame` splitting |
| Receive | read grants credit at half consumed, peer exceeding the window is an error, partial frames buffered |
| Lifecycle | FIN gives EOF, RESET is reported and blocks writes, write after FIN refused |
| Control | PING answered with PONG, ERROR sets the connection error, unknown frames ignored |
| Resolution | RESOLVE/RESOLVED round trip |

`translator/tests/vectors.rs` covers varints, invalid varints, frames, and coalescing against the JSON.

## What the Node tests cover

`relay/test/protocol.test.mjs` — the codec: varints, frame vectors, coalescing, rejection cases, HELLO and CONNECT round trips.

`relay/test/relay.test.mjs` — the server against a real WebSocket and a real TCP echo server: handshake, 100 KB byte-exact echo, a 4-byte window honoured and resumed, bad preface, `proto = udp` rejection, `RESOLVE`.

`relay/test/client.mjs` is a test-only client. It is not the translator and must never grow into one: if it starts implementing behaviour the Rust core has, delete it and test through the core instead.

## Writing a test that is worth having

- Name it for the behaviour: `peer_exceeding_the_window_is_a_flow_control_error`, not `test_read_2`.
- Make it fail loudly if the behaviour regresses. A test that passes when the feature is removed is worse than no test.
- Test the error path as often as the happy path. Every protocol bug we have hit so far was an error path.
- Prefer the smallest fixture that exercises the rule. Two frames beat a whole session.

## The gap in M1

The Rust core is tested against a fake peer, not against the actual Node relay, because that needs a WebSocket client in Rust. The `wasm-bindgen` JS face closes it: JS owns the socket, WASM owns the protocol, and the two run against the real relay. Until then, "the two implementations agree" rests on the vectors alone — which is stronger than nothing and weaker than an integration test.
