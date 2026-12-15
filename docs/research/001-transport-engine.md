# 001 — Transport engine: build, borrow, or fork

Status: decision record, 2026-12-15. Depends on [000](000-the-stack-and-its-history.md).

## Decision

Own the transport engine — TLS + HTTP/1.1 + HTTP/2 + HTTP/3 in Rust compiled to WASM — but ship it as *one implementation behind the proxy-transports seam*, with `libcurl.js` and `epoxy-tls` retained as fallbacks. Do not fork libcurl.js. Do not build a new JS `fetch` shim; that layer is the least valuable thing in the stack.

## Why not just keep libcurl.js

What it is, verified from its build script and README: curl compiled with mbedTLS, nghttp2, zlib, brotli and cJSON into a single-threaded Emscripten module (~550 KB compressed), exposing a Fetch-shaped API, `HTTPSession` objects with curl cookie jars, SOCKS4a/5h/HTTP `proxy` options, `raw_headers`, streaming bodies with `AbortSignal`, and a connection pool defaulting to 50 active / 6 per host.

That is a lot of hard-won behaviour for free — curl has twenty years of accumulated workarounds for broken servers, and dual-engine fallback is exactly why. But four things disqualify it as the *foundation*:

1. **mbedTLS is a fingerprint dead end.** The ClientHello is mbedTLS-shaped: extension set, order, cipher suite preference and key-share layout match no browser on earth. Cloudflare-shaped edges classify on JA3/JA4 plus HTTP/2 SETTINGS and header order. This cannot be patched from JS, and it cannot be fixed in mbedTLS without becoming a fork of the TLS stack.
2. **No HTTP/3.** The build links nghttp2 and nothing else; there is no ngtcp2/quiche. Every destination that prefers h3 gets downgraded, `WebTransport` is unreachable, and media performance suffers.
3. **The cookie jar is curl's, not the browser's.** Our sandbox has to own cookie and storage semantics (session partitioning, per-tab jars, `Set-Cookie` attribute rewriting). A second authoritative jar inside WASM means two sources of truth for the same state, and the reconciliation bugs are unfixable from outside.
4. **Licensing and control.** libcurl.js is LGPL-3.0 (earlier npm releases were tagged AGPL-3.0-or-later), and LGPL-3 for a statically-linked WASM blob is legally contested — the "relink" obligation has no clean meaning for a 550 KB artifact. Scramjet, meanwhile, is AGPL-3.0-only. A product that wants permissive terms has to own at least the pieces it links into its bundle.

Add the engineering shape: single-threaded C with `ALLOW_MEMORY_GROWTH`, so a large transfer can trigger a heap grow and a stall; callback-driven I/O that has to be shoehorned into an Emscripten event loop; and no way to express per-request priority, `103 Early Hints`, or h2 dependency weighting.

## Why not fork libcurl.js

Forking means patching mbedTLS's ClientHello plus curl's h2 layer plus the Emscripten glue, in C, in a build we do not control, to chase a fingerprint that changes when Chrome's BoringSSL lands new extensions. It is the worst of both worlds: we inherit the maintenance and still don't get the configurability we need.

## Why not epoxy-tls as the foundation either

epoxy is much closer to what we want: `rustls` + `hyper`, memory-safe, async-native, MIT, ~300 KB, and it already fits the transport interface. It is the right *interim* and the right *reference*. But `rustls` is not Chrome either — it does not GREASE by default, has a different extension order, no ALPS, no ECH — and its HTTP/2 layer (`h2`) exposes far less knobs-and-dials than fingerprint parity requires. It also has no h3.

The distinguishing requirement is: **a ClientHello and h2 SETTINGS frame we can shape to match a specific Chrome build, and the ability to reshape it as Chrome changes.** That requirement forces BoringSSL, and BoringSSL forces us to own the engine.

## What we'd own

| Piece | Choice | Why |
|---|---|---|
| TLS | BoringSSL (Chrome's fork) via `boring-sys`/`boring` bindings, WASM build | Only realistic path to ClientHello parity: GREASE, ALPS, extension order, key share groups, session tickets |
| HTTP/2 | `h2`-class framing, our own settings/priority shaping | SETTINGS values, WINDOW_UPDATE cadence, header order and casing are all fingerprinted |
| HTTP/1.1 | our own, deliberately boring | Proxy responses include malformed ones; needs curl-grade tolerance |
| HTTP/3 / QUIC | `quinn` + h3 | h3 destinations, `WebTransport`, and UDP as a first-class carry |
| Sockets | our transport interface (proxy-transports shape) | Must remain swappable: epoxy, libcurl, Bare all stay usable |
| Cookie/storage authority | the sandbox, not the engine | One source of truth for session state |

Not owned, deliberately: the rewriter, the page sandbox, the relay's policy engine. Those are separate documents.

## Risks and mitigations

- **TLS in WASM is security-critical surface.** Mitigation: use BoringSSL rather than hand-rolled crypto, keep the JS boundary to a narrow byte-oriented API, and never expose key material to page-reachable objects.
- **Server quirks that curl handles.** Mitigation: differential testing — run the same URL set through curl-linux, libcurl.js, epoxy and ours; any divergence is either a bug or a documented tolerance.
- **Fingerprint drift.** Mitigation: pin a Chrome build profile as data (a table of ClientHello/SETTINGS/header-order parameters), regenerate from the profile, and track Chrome stable per release.
- **Build complexity.** BoringSSL + Rust + WASM is a three-toolchain build. Mitigation: hermetic Nix flake, prebuilt artifacts in CI, and the engine kept out of the critical path until it beats the fallback on the conformance corpus.

## Revisit triggers

- If BoringSSL-in-WASM proves unbuildable or unacceptably large, fall back to a `rustls` engine with GREASE emulation and treat fingerprint parity as best-effort.
- If a maintained engine appears that exposes Chrome-shaped ClientHello configuration without forking, adopt it and delete ours.
- If destination-side fingerprinting stops mattering (it will not), the whole argument collapses to "use epoxy".
