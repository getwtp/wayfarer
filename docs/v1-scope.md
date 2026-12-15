# v1 scope — frozen

There is one version of this product until it works: **v1**. Nothing below the line gets built until everything above it is done and measured.

## v1 is

1. **Relay** — a Node WebSocket server that speaks WTP, dials TCP, forwards bytes, meters them, and closes cleanly. No HTTP, no TLS, no rewriting.
2. **Translator** — one Rust → WASM crate: the only implementation of WTP. Exposes a C socket ABI (`waf_*`) and a small JS face.
3. **Proxy** — enough on top to prove the chain: TLS, an HTTP/1.1 client, a `wayfarer fetch` command, and one real page loaded through a service worker.

## v1 is done when

- 1 GB transfer, byte-identical output.
- 100 streams for ten minutes, memory bounded and enforced.
- One stalled stream does not slow the others.
- `FIN`, `RESET`, `GOAWAY`, and window accounting verified; decoder survives fuzzing.
- `wayfarer fetch` beats a curl baseline check on byte-exactness, and streams (first byte arrives long before last).
- A hand-written C HTTP client compiled to WASM with clang fetches a real page through the relay.
- One real page loads in a browser with no rewriting.

If we don't beat Wisp on a lossy link at the first gate, we stop and fix the protocol.

## Not v1

Parked deliberately. Each has a designed extension path — reserved frame ids, capability flags, a handshake that can grow — so none of them requires breaking v1 peers.

- UDP, datagrams, WebTransport, any second carrier
- session or stream resumption, multiplexing across carriers
- priorities beyond the advisory weight byte
- HTTP/2, HTTP/3
- any rewriting, sandboxing, DOM emulation, storage shims
- site support, site patches, quirk tables
- OAuth, CAPTCHA, WebAuthn, DRM, remote browsers
- caching, CDN behaviour, deployment tooling
- BoringSSL, TLS fingerprints, curl-grade server tolerance
- metrics dashboards, admin UI, accounts, billing

## The rule

New ideas go in the parking lot below and get sorted into a version. They do not go into code, docs, or this scope until v1 is done.

If a change is proposed mid-build, the question is one question: **is this v1?** If the answer is anything but yes, it waits. That includes ideas from whoever is writing the code, and it includes ideas from Oliver — especially the interesting ones.

## Parking lot

| idea | parked for | note |
|---|---|---|
| protobuf / IDL for control frames | v2 at the earliest | data path must stay raw bytes; TLV already covers schema growth |
| QUIC carrier, real datagrams | v2 | reserved in the frame table |
| Rust production relay | after v1 | Node stays the reference; a Rust relay can reuse the `wtp` crate, so there is still one implementation per language. Faster per core and far less memory per Gbps (see stack doc §9). |
| remote browser / auth transplant | v3, maybe never | cost is 100–1000× a relay session |
| site quirk table | after v1 product | supply-chain surface, needs governance |
