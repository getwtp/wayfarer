# 002 — A protocol worth replacing Wisp with

Status: design sketch, 2026-12-15. Supersedes nothing yet; depends on [000](000-the-stack-and-its-history.md) and [001](001-transport-engine.md).

## Framing: what actually costs time here

Before designing "faster than Wisp", name the costs in the current path, in descending order of measured impact. These are hypotheses until the harness says otherwise, but they are the right hypotheses.

1. **Software TLS.** WASM has no AES instruction. mbedTLS/rustls do AES-GCM in software, and the record layer is usually the throughput ceiling for a single large transfer.
2. **Copies.** WebSocket message → JS `ArrayBuffer` → Emscripten heap → curl's read buffer → JS → page. Every hop is a memcpy, and each is a scheduling point.
3. **Per-message overhead.** One emscripten websocket callback per Wisp frame; no batching, no coalescing. With 100 streams this is thousands of callbacks/second through the JS/WASM boundary.
4. **Wisp's flow control.** `CONTINUE` credits are counted in *packets*, not bytes, so a window of N packets says nothing about how much data is in flight. Large frames starve; media gets jittery; and the server must emit `CONTINUE` often enough to avoid stalls, which is a round trip of its own.
5. **TCP inside TCP.** Every stream for a tab shares one WebSocket over one TCP connection. One lost segment stalls all of them.
6. **Pool defaults.** `libcurl.js` ships 50 total / 6 per host connections. A modern page touches 30+ origins; queueing shows up as content popping in late.

Wisp is a good protocol for its design goal ("low-overhead, easy to implement"). It is not optimized for any of the above, because in 2024 the goal was replacing Bare's HTTP-only transport, not winning a throughput contest. Items 3–6 are ours to fix at the protocol layer. Item 1 is the engine (doc 001). Item 2 is an implementation discipline.

## Goals

- Byte-accurate flow control, batched, with no per-packet round trips.
- One transport that rides WebSocket today and WebTransport/QUIC tomorrow, with the same wire format and no muxing needed on QUIC.
- Relay stays dumb: it never parses HTTP and never needs plaintext.
- Explicit stream priorities so render-blocking bytes win.
- Client-side DNS so the destination sees a correct resolver and CDN geo.
- Negotiated, versioned, extension-bearing — so it can grow without a v2.

## Non-goals

- Replacing TLS or HTTP semantics. This is a byte-carry protocol.
- Being implementable in 200 lines. It should be implementable in ~800, with a conformance suite.
- Optimizing the replay/offline case. That is the cache layer's job.

## Wire format

Frames are length-prefixed and **coalesced**: one WebSocket message carries 1..N frames. Batching is the single cheapest win available.

```
message  := frame+
frame    := len:varint | type:u8 | stream:varint | payload[len]
```

A TCP data frame is typically 4–6 bytes of header. That is not meaningfully smaller than Wisp's 5; the win is that forty of them ride one message and one callback.

### Frame types

| id | name | purpose |
|---|---|---|
| 1 | `HELLO` | version, capability TLV, session token, initial windows |
| 2 | `CONNECT` | proto (tcp/udp/http), host, port, options TLV (ip, sni, alpn, weight, parent) |
| 3 | `DATA` | stream bytes |
| 4 | `WINDOW` | byte delta, per stream or session (stream 0) |
| 5 | `FIN` | half-close, per direction |
| 6 | `RESET` | error code + optional reason string |
| 7 | `DATAGRAM` | unreliable payload (UDP / QUIC carry) |
| 8 | `PING` / `PONG` | RTT probe, also a pacing signal |
| 9 | `GOAWAY` | drain, with last-accepted stream id |
| 10 | `EXT` | 16-bit extension id namespace, unknown-ignore |

Wisp's `CLOSE` is a single close; `FIN` per direction matters because HTTP/1.1 request bodies and half-closed sockets are common and a full close forces a reset on the peer.

### Flow control

- Two windows: per stream and per session, both in **bytes**.
- `WINDOW` is a delta, sent when a receiver has consumed ≥ half its window, and coalesced with any in-flight `DATA`. No ack per packet.
- Initial windows negotiated in `HELLO`; a stream under 64 KiB needs no `WINDOW` at all, which covers most subresources.
- The relay applies backpressure by not reading its socket, not by buffering.

### Priorities

`CONNECT` carries `weight:u8` and an optional `parent` stream. The service worker knows which request is render-blocking (`<head>` CSS, the document, the module graph) and can mark it; the relay schedules socket reads and writes by weight. Wisp has no notion of this, so under congestion a proxy competes its own critical CSS against a hero image.

### DNS

`CONNECT` may carry `ip` + `sni`. If `ip` is present the relay must not resolve; it dials the address and uses `sni` for routing only if it is doing TLS (it usually is not, because TLS lives in the browser). This fixes CDN geo, removes the relay's resolver from the privacy story, and makes destination DNS policy explicit.

### Session and migration

`HELLO` carries an opaque `session` token. It exists for proxy-level state only — stream orphans after a reconnect, per-session quotas, and 0-RTT resumption of *proxy* state. TLS resumption stays where it belongs, in the engine's session cache. Streams are otherwise stateless: a dropped connection kills its streams unless the relay retained them within a declared grace window.

### Extension and versioning

`HELLO` negotiates `version` and a TLV block of capabilities in both directions; unknown TLVs are ignored, not fatal. `EXT` frames use a 16-bit id registry so experiments (terminal multiplexing, per-stream compression, tracing) do not need a protocol bump. Wisp has none of this: its packet types are a fixed enum and there is no negotiation step, which is why every new idea has to become a new protocol.

## Transport independence

The same frames must ride three carriers, and this is a design constraint, not a nice-to-have:

- **WebSocket** (today): one binary channel, our mux, our flow control.
- **WebTransport / QUIC** (next): each stream becomes a QUIC stream; `WINDOW`, `FIN`, `RESET` map onto QUIC primitives and the mux layer disappears. Datagrams map to QUIC datagrams.
- **MASQUE `CONNECT-UDP`** (later, for edge-deployed relays): streams ride capsules.

Writing the wire format so a QUIC carrier is a *degraded-execution* of the same semantics — rather than a second protocol — is what keeps the investment from being stranded.

## What to keep from Wisp

- Binary framing over one WebSocket.
- Stream ids chosen by the client.
- A trivially implementable server, with reference implementations in Node and in a Workers-compatible runtime, because deplorability is the whole point of the ecosystem.
- UDP as a first-class stream type (it is what makes QUIC-to-destination, DNS, and `WebTransport` sites possible later).

## Measurement plan

Nothing here is credible without numbers. The harness:

- Synthetic relay with `tc netem`: 0 / 1 / 3% loss × 20 / 80 / 200 ms RTT.
- Corpus: 20 real origins (Wikipedia, a news site, YouTube watch page, Reddit, Discord, a Cloudflare-fronted SPA), cold and warm.
- Metrics: p50/p95 TTFB; single-stream bytes/s; 100-stream aggregate; HOL delta with one artificially stalled stream; JS↔WASM boundary calls/s; peak memory per tab; time-to-first-paint for the page corpus.
- Baselines: wisp-js + epoxy, wisp-js + libcurl, Bare + UV-style rewriting.
- Levers to test, each independently: batching on/off, byte vs packet credits, WebSocket vs WebTransport carrier, WebCrypto AES-GCM vs software AES.

## The libcurl question, at the protocol layer

Keeping libcurl as the HTTP engine while replacing the transport is coherent, with one rule: **the protocol must live above libcurl, not inside it.** libcurl.js implements its Wisp client in C (`client/libcurl/websocket.c`) feeding curl's socket layer. That is convenient and it is exactly the trap — a protocol designed inside a C socket callback inherits curl's buffering, its single-threaded event loop, and its copy pattern, and then the engine swap in doc 001 becomes a rewrite.

The seam should be a duplex byte stream exposed to the engine as a small socket shim: `read(into_sab, max)`, `write(from_sab, len)`, `on_readable`. Whether the bytes behind it come from our protocol, from Wisp for compatibility, or from a QUIC stream should be invisible to the engine. That keeps the fast path in JS/Workers (transferables, `SharedArrayBuffer`, batched frames), keeps three engines pluggable, and makes the protocol independently testable against a mock.

Open question worth an experiment before committing: whether AES-GCM via WebCrypto (hardware-accelerated, async) beats software AES in WASM for record processing. If it does, the engine's record layer has to be built around async crypto from day one — a constraint that is invisible from the protocol layer and decisive for the engine.

---

# Appendix — Wisp's drawbacks, with the spec line that causes each

Wisp v1.2 is a good protocol *for its stated goal*: "low-overhead, easy to implement, proxying multiple TCP/UDP sockets over a single websocket". Every criticism below is a consequence of that goal, not of incompetence. But each one is a place where our protocol must differ.

## 1. Credit is denominated in packets, but cost is bytes

> "Buffer Remaining — the number of packets that the server can buffer"

> "The size of this send buffer is predetermined and must be the same for every stream."

Your achievable in-flight window is `max_packets × your_write_size`. An application that writes 1 KiB at a time gets a window twenty times smaller than one that writes 20 KiB, on the same path, with the same server. So a chatty protocol or an h2 frame streamer gets a hard throughput ceiling of roughly `window_bytes / RTT` that it cannot negotiate its way out of — because the credit unit is the packet, not the byte. Buffer sizes are also implementation-defined, so the ceiling differs per server with no way for either side to discover it.

## 2. It only has flow control in one direction

`CONTINUE` exists solely so the *server* can tell the *client* how much the server can buffer. Nothing governs server → client. A fast origin can push data at the browser as fast as the relay reads it, and the only backstop is the browser's internal WebSocket queue growing in memory. There is no way for the client to say "slow down" other than closing the stream. Downloads are the common case; the missing direction is the one users feel.

## 3. No connection-level credit

Per-stream credits only. K streams each get their own buffer, so the memory a session can pin on a relay is unbounded in K, and the aggregate has no window. A connection-level window is the standard fix (h2, QUIC) and it is absent.

## 4. One packet per WebSocket message, so no batching

> "Every packet must follow this format regardless of the type."

The packet *is* the WebSocket message. That means one dispatch through the JS/WASM boundary per frame, one allocation per frame, and 5 bytes of Wisp header plus 2–6 bytes of WS frame plus a 4-byte mask per message. For 16 KiB TLS records that is noise; for the small frames HTTP/2 and TLS handshakes actually produce, it is double-digit percentage overhead *and* a scheduling cost, which is worse. Coalescing multiple frames into one message is not expressible.

## 5. TCP inside TCP, with no way to spread the load

All streams for a session ride one WebSocket on one TCP connection. A single lost segment stalls every stream (transport-layer head-of-line blocking that the mux cannot see), and a session's total throughput is capped by one BDP. There is no mechanism to assign streams to multiple carrier connections, so "add more sockets" is not available to the client.

## 6. No priorities

No weights, no dependencies, no scheduling hints. Under congestion, the document and blocking CSS compete on equal terms with a 4 MB hero image and a preload, because the relay has no information to order them with. The browser knows the difference (`fetchpriority`, render-blocking discovery order) and has no way to tell the relay.

## 7. No half-close and no graceful drain

> "Any CLOSE packets sent from either side must immediately close the associated stream and TCP socket."

`CLOSE` is both directions at once, and it truncates: there is no `FIN`, no "I'm done sending, keep reading", no drain-after-close. HTTP/1.1 request bodies, `shutdown(SHUT_WR)`, and any protocol with directional close semantics get an abrupt reset instead. There is also no `GOAWAY`, so a relay restarting cannot tell a client "these streams survived, those did not".

## 8. UDP is a reliable stream pretending otherwise

> "UDP support is mandatory for both the server and the client." … "If the associated stream is a UDP socket, then CONTINUE packets must not be sent"

UDP rides the reliable, ordered WebSocket, with no flow control and no datagram framing discipline beyond the frame boundary. Consequences: a QUIC handshake carried over it gets retransmitted by the *transport* as well as by QUIC, which corrupts QUIC's own loss detection and RTT estimation; loss-sensitive traffic can't degrade; and loss-tolerant traffic (media, games) pays for reliability it doesn't want. A datagram frame type over an unreliable carrier is the only correct shape.

## 9. DNS is the relay's business

> CONNECT carries `Destination Hostname`, and the server "must immediately try to establish a TCP/UDP socket to the specified hostname".

The relay resolves. The destination therefore sees the relay's resolver, not the user's, which breaks CDN geo-selection, contradicts the user's DNS policy, and makes the relay's resolver part of the trust story. There is no way to pass an IP, pin a resolution, or express "resolve client-side".

## 10. No negotiation, no extensions, no versioning

Packet types are a closed enum (`0x01`–`0x04`). There is no hello, no capability exchange, no TLV, no extension namespace. Version is inferred from a `CONTINUE` on stream 0 whose payload happens to be the initial buffer size:

> "The stream ID for this packet must be set to 0, which corresponds to the version of the Wisp protocol (0 means Wisp v1)."

So the only way to add a feature is a new version, which is why epoxy's terminal multiplexing shipped as `twisp` outside the spec, and why there are now v1 and v2 implementations in the wild with no downgrade path. Any experiment costs a fork.

## 11. The error model is five bytes of u8

Close reasons are a small fixed set, and:

> "The close reason in the payload doesn't affect this behavior, but may provide extra information which is useful for debugging."

There is no reason string, no structured detail, no retry directive, and no distinction between permanent and transient failures a client could act on. `0x49 Throttled` is the only abuse signal and it carries no retry-after. Every proxy operator has therefore built a second, out-of-band way to explain failures, which is where most "why did this site break" debugging time goes.

## 12. Nothing about streams, quotas, auth, or limits is in the protocol

No max concurrent streams, no max frame size, no per-session quota, no token, no rate limit. Authentication is explicitly out of scope ("It may be ignored, or used for gatekeeping"), which is why public Wisp servers are abused and why every deployment invents its own path-prefix password scheme. Limits are enforced by closing, which the client cannot distinguish from a network fault.

## 13. No liveness, resumption, or migration

No `PING`/`PONG`: a silently dead connection is discovered only by TCP timeout, which on mobile is a multi-minute stall. Reconnect starts from zero — no session token, no orphan grace window, no 0-RTT for proxy state. Handoff between networks kills every stream.

## 14. Metadata is exposed even with end-to-end TLS

epoxy and libcurl.js keep the relay from reading traffic, but the relay still learns the exact destination host, the timing, and the byte counts of every stream. Nothing in the protocol supports padding, coalescing across streams, or cover traffic, so "encrypted" here means confidentiality, not privacy.

## 15. Spec quality: the ambiguous parts are the ones that matter

"Predetermined" buffer sizes, "should regularly send CONTINUE" with no interval, "must be the same for every stream" with no units, close reasons that "don't affect behavior" — these are exactly the constants that determine throughput and interop, and they are left to each implementation. There is no conformance suite, so `wisp-server-node`, `wisp-server-python`, `Woeful` and `epoxy-server` diverge in pacing and buffer behavior while all claiming the same version.

## What Wisp gets right, and we should keep

Binary framing over one WebSocket; client-chosen stream ids; UDP named as a first-class stream type; a slash-terminated endpoint that coexists with wsproxy URLs; and — the actual achievement — a spec short enough that five independent server implementations exist. Deployability is a feature, and our protocol should be judged on whether a stranger can implement it in an afternoon.

## Implications, one line each

| Wisp property | Our protocol |
|---|---|
| packet-denominated credit | byte windows, per stream and per session, delta `WINDOW` at half-consumption |
| one direction of flow control | symmetric credit |
| one frame per message | coalesced frames per message |
| one TCP carrier | several carriers per session, streams assignable |
| no priorities | `weight`/`parent` on `CONNECT`, driven by the service worker's render-blocking knowledge |
| hard `CLOSE` | `FIN` per direction, `RESET` for abort, `GOAWAY` to drain |
| UDP over a reliable stream | `DATAGRAM` frame over an unreliable carrier |
| relay-side DNS | `ip` + `sni` in `CONNECT` |
| closed enum | `HELLO` negotiation + 16-bit `EXT` namespace |
| u8 close reasons | structured error code + reason + retry hint |
| no limits in-protocol | advertised stream limits, quotas, and backoff |
| no liveness/resumption | `PING`/`PONG`, session token, orphan grace window |
