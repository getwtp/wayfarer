# 001 — v1: three components

Status: implementation plan, 2026-12-15. Follows [stack](000-stack.md) and the [protocol](../protocol/draft-01.md).

## The chain

```
proxy app  →  WebSocket  →  WASM translator  →  POSIX API
```

Read it from the right: a program asks for a socket. The translator turns that into WTP frames over a WebSocket. The relay opens the real connection and forwards bytes. The proxy is whatever sits on top and makes it useful.

Three components, and nothing else:

| # | Component | Language | Size | Job |
|---|---|---|---|---|
| 1 | `relay` | Node (TS) | ~400 lines | accept WebSocket, speak WTP, dial TCP, forward, meter, close |
| 2 | `translator` | Rust → WASM | ~800 lines | WTP codec, stream table, flow control, and the socket ABI |
| 3 | `proxy` | TS + Rust | grows over time | TLS, HTTP, rewriting — everything above the socket |

The important boundary: components 1 and 2 know nothing about HTTP. They move bytes and account for them. If HTTP ever appears in either, the design has leaked.

## 1. Relay

- WebSocket server, subprotocol `wayfarer-transport`, one session per socket.
- Parses WTP, maintains a stream table, dials TCP, forwards both ways, applies window accounting, closes cleanly.
- Enforces: port allowlist, per-IP connection cap, per-session stream cap, byte quota, idle timeouts.
- Resolves names, or uses the `ip` supplied in `CONNECT`, after checking the address against an egress policy.
- No HTTP parsing, no TLS, no caching, no rewriting. It cannot read what it forwards.

It should be boring enough to audit in an afternoon, because it is the part that touches the network on everyone's behalf.

## 2. Translator

One Rust crate, compiled to WASM, with two faces on the same core.

**Face A — the socket ABI**, for programs compiled to WASM that have no network of their own:

```c
int32_t  waf_socket(int32_t domain, int32_t type, int32_t proto);
int32_t  waf_connect(int32_t fd, const char *host, uint16_t port);
int32_t  waf_send(int32_t fd, const uint8_t *buf, uint32_t len);
int32_t  waf_recv(int32_t fd, uint8_t *buf, uint32_t len);
int32_t  waf_shutdown(int32_t fd, int32_t how);
int32_t  waf_close(int32_t fd);
int32_t  waf_poll(void *fds, uint32_t n, int32_t timeout_ms);
int32_t  waf_getaddrinfo(const char *host, void *out, uint32_t cap);
int32_t  waf_last_error(int32_t fd);
```

Blocking and non-blocking modes, `EAGAIN`, `ECONNRESET`, and half-close included from the start. An ABI that only supports blocking send/recv is not a networking layer, it is a demo.

**Face B — a small JS API** for our own stack: `open(host, port) → Stream`, `Stream.write(bytes)`, `Stream.read()` as an async iterator, `Stream.close()`, plus a `readiness` callback. The proxy uses this; it never touches frames.

Both faces share one core: frames, stream ids, windows, FIN/RESET, errors, `RESOLVE`. There must be exactly one implementation of the protocol in this repository.

**Where the WebSocket lives.** In the browser, the socket is a WebSocket the JS glue owns, and the WASM talks to it through the ABI above. In a non-browser runtime, the same WASM can be given a raw byte channel instead. The core does not care which.

## 3. Proxy (v1 scope)

Enough to prove the chain end to end:

- TLS in the translator's client half (rustls first; BoringSSL later, behind the same seam).
- HTTP/1.1 client: request line, headers, chunked and fixed-length bodies, streaming responses, redirects.
- One command-line tool: `wayfarer fetch https://example.com` prints the response and timing.
- Then the browser path: a service worker that routes page requests through the translator.

No rewriting, no sandbox, no site support in v1. Those start in v2 of the *product*; this is v1 of the *transport*, and its job is to prove the pipe.

## Milestones and tests

**M1 — pipe.** Relay + translator + JS face, against local echo servers.
A 1 GB transfer with byte-identical output; 100 streams for ten minutes; per-session memory bounded and enforced; a stalled stream does not slow the others; `FIN`/`RESET`/`GOAWAY` behave under test; fuzz the frame decoder with malformed input and get clean rejections, never a crash.

**M2 — TLS and HTTP.** `wayfarer fetch` against real origins. Byte-exact against curl for a plain page, a gzipped page, a chunked page, a 302 chain, and a slow-drip server that must not delay first byte. Streaming must be visible in the timings: first byte arrives long before the last.

**M3 — dual use.** A small C program (an HTTP client, hand-written, no libcurl) compiled with clang to WASM, linked against `waf_*`, fetching a real page through the relay. This is the proof that the translator is a networking layer and not a proxy implementation detail. If a compiled program can use it, anyone can.

**M4 — in the browser.** Service worker plus the JS face, one real page loaded through the proxy with no rewriting: HTML, CSS, images, and one `fetch` from script.

Each milestone has a pass/fail gate in the harness, not a demo. If M1 does not beat Wisp on a lossy link, stop and fix the protocol before building on it.

## Deliberately out of scope for v1

- UDP and datagrams (reserved in the frame table, rejected by v1 peers).
- WebTransport and any second carrier.
- Session and stream resumption.
- Priorities beyond the advisory weight byte.
- Rewriting, the sandbox, site patches, DRM, remote browsers.

Each of these is a v2 with a designed extension path: the frame ids, the capability list and the handshake were built to make that possible without breaking v1 peers.
