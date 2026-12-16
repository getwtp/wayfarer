# Wayfarer Transport Protocol — draft 01

Status: draft, 2026-12-15. Normative. Name is provisional.
License: CC BY 4.0. Implement this protocol in any language, freely.
Purpose: carry TCP streams between a client and a relay, so that a full networking stack can be built above it — in the browser, or in a WASM runtime with no network at all.

---

## 0. Scope

v1 does one thing: carry TCP streams over a WebSocket. A client asks for `host:port`, bytes move both ways, and the connection is accounted for and closed cleanly. TLS, HTTP, name records, caching, UDP and WebRTC all live above this layer or arrive in v2.

Three properties are non-negotiable, because everything above depends on them:

1. **The relay cannot read or forge content.** TLS terminates in the client. The relay sees opaque bytes and destination addresses.
2. **Flow control is exact.** Every byte is accounted for in both directions, so a fast sender can never overrun a slow receiver.
3. **The frames outlive the carrier.** v1 ships on a WebSocket because that is the only pipe every browser has. The framing is designed so a different pipe can carry it later without changing semantics.

## 1. Conventions

- All integers are little-endian.
- `varint` is unsigned LEB128, at most 5 bytes, encoding a 32-bit value. Encoders MUST use the shortest form; decoders MUST reject non-minimal encodings.
- `u8`, `u16`, `u32` are fixed-width.
- `string` is a `u8` length followed by UTF-8 bytes (max 255).
- Normative words (MUST, SHOULD, MAY) are used in their usual sense.
- Stream id `0` is reserved for connection-level frames. Streams opened by the client are `1..2^31-1`.

## 2. Carrier

v1 has exactly one: a binary WebSocket, one session per socket, subprotocol `wayfarer-transport`.

A carrier message is one WebSocket message, and it MAY contain any number of frames. Senders SHOULD coalesce. Coalescing is the main efficiency lever: one WebSocket message per frame — what the previous generation did — costs an event callback, an allocation and a header per frame, and it is why small requests feel slow.

Rules:

- A frame MUST NOT span two carrier messages. To move more data, send more `DATA` frames.
- A carrier message MUST contain at least one frame. Empty messages are a protocol violation.
- Frames with an unknown type are ignored, except where §5 says otherwise.

### 2.1 Reliability

A WebSocket runs on TCP, so it already delivers every byte, in order, exactly once, for as long as the socket lives. WTP therefore adds no acknowledgements, no retransmission and no loss detection. Nothing is gained by doing it twice, and a second reliability layer would hide real loss from the layer above.

Two consequences worth stating plainly:

1. **Reliable is not durable.** Reliability covers the life of the connection. If the socket drops, everything in flight is lost and every stream on it is dead. Nothing above WTP may assume a stream survives a reconnect. Resumption is v2.
2. **One pipe means coupled streams.** Every stream shares one TCP connection, so a single lost packet stalls all of them, including streams to unrelated hosts. That is a property of the carrier, not of the protocol, and no framing change fixes it. v1 measures the cost; v2 removes it (`§2.2`).

Flow control (§7) is a separate concern. It stops a fast sender overrunning a slow receiver; it does not make anything arrive.

### 2.2 Deferred to v2

These are specified elsewhere in this document so the framing does not need to change, but they are **not implemented in v1** and a v1 peer MUST reject them:

- **A QUIC carrier** (WebTransport streams and datagrams). Removes cross-stream stalling and gives genuinely unreliable datagrams.
- **UDP streams and `DATAGRAM` frames.** Over a WebSocket an "unreliable" mode would be a lie, since the carrier retransmits everything. Reserving the frame type costs nothing; pretending to ship it would cost a rewrite.
- **Several carriers per session**, and the rules for binding a stream to one.
- **Session resumption** across reconnects.
- **Stream resumption** inside a retained session.

A v1 client that receives a `DATAGRAM` frame, or a `CONNECT` with `proto = udp`, MUST `RESET` the stream with `BLOCKED_BY_POLICY` and SHOULD log that it is talking to a newer peer.

### 2.3 Preface

Before any frame, each side sends the 8 bytes `WFAR/1\r\n` as the first bytes of the stream, inside the first binary message. Receivers MUST reject a connection whose preface does not match. It exists so that a misrouted connection fails immediately and legibly instead of being parsed as frames.

The preface exists so that a misrouted or intercepted connection fails immediately and legibly, rather than being parsed as frames.

## 3. Frame format

```
frame   := type:u8 | flags:u8 | stream:varint | length:varint | payload[length]
```

Minimum header is 4 bytes (`type`, `flags`, one-byte stream id, one-byte length); typical headers are 5–6 bytes. `flags` is frame-type specific; bits not defined for a type MUST be zero on send and ignored on receive.

`length` MUST NOT exceed the `max_frame` value negotiated in `HELLO`. A receiver that gets a larger frame MUST close the connection with `FRAME_TOO_LARGE`.

## 4. Frame types

| id | name | stream | flags | purpose |
|---|---|---|---|---|
| 0x01 | `HELLO` | 0 | 0 | version, limits, capabilities, auth |
| 0x02 | `CONNECT` | new | 0 | open a TCP stream |
| 0x03 | `DATA` | open | bit0 = FIN | stream bytes; FIN means "no more data from me" |
| 0x04 | `WINDOW` | any | 0 | flow-control increment, in bytes |
| 0x05 | `FIN` | open | 0 | explicit half-close (equivalent to `DATA` with FIN and no payload) |
| 0x06 | `RESET` | any | 0 | abort a stream |
| 0x07 | `DATAGRAM` | — | — | reserved, v2 |
| 0x08 | `PING` | 0 | 0 | liveness and RTT |
| 0x09 | `PONG` | 0 | 0 | reply to `PING` |
| 0x0a | `GOAWAY` | 0 | 0 | drain and close the connection |
| 0x0b | `ERROR` | 0 | 0 | connection-level failure with a reason |
| 0x0c | `RESOLVE` | 0 | 0 | name resolution request |
| 0x0d | `RESOLVED` | 0 | 0 | name resolution result |
| 0x0e | `EXT` | 0..n | 0 | extension frame, unknown ones are ignored |

### 4.1 `HELLO`

Sent first by each side on stream 0. The client's:

```
version:u16          highest version the client supports
session_len:u8       length of session token, 0..16
session:bytes        opaque; empty on a fresh connection
token_len:u16        length of auth token, 0..256
token:bytes          opaque credential, may be empty
max_streams:u32      concurrent streams the sender will accept
init_stream_window:u32   bytes of credit per stream
init_session_window:u32  bytes of credit per connection
max_frame:u32        largest frame the sender will receive
max_datagram:u16     reserved, must be 0 in v1
caps_len:varint
caps:TLV[]           capabilities, see §13
```

The server's `HELLO` uses the same layout with the chosen `version` (the highest it supports that is ≤ the client's). If the client's version is unsupported, the server sends `ERROR` with `UNSUPPORTED_VERSION` and its own supported range, then closes.

The server's `caps` MAY include `quota` (§13.2). The server's `HELLO` also MAY carry a `session` token that the client presents on reconnect.

Until `HELLO` is received and accepted, no other frame may be sent.

### 4.2 `CONNECT`

```
proto:u8             1 = tcp; 2 = udp is reserved for v2 and MUST be rejected in v1
port:u16
host:string          UTF-8 hostname; may also be a literal address
opts_len:varint
opts:TLV[]           type:u8 | len:u8 | value
```

Options:

| type | name | value | meaning |
|---|---|---|---|
| 0x01 | `ip` | 4 or 16 bytes | the address to dial; the relay MUST NOT resolve when present |
| 0x02 | `weight` | u8, 1..255, default 16 | scheduling weight, see §9 |
| 0x03 | `parent` | varint | stream whose completion this one depends on |
| 0x04 | `tag` | string | opaque client label for debugging and attribution |

`CONNECT` is best-effort asynchronous: the client MAY send `DATA` immediately after it, and the server MUST buffer that data until the socket is open. Failures are reported as `RESET` on that stream with a code from §11, not as `ERROR` on the connection.

Streams are opened only by the client. The server never opens a stream.

### 4.3 `DATA`, `FIN`, `WINDOW`

`DATA` carries stream bytes. `FIN` (flag or frame) marks the end of the sender's direction and consumes no credit.

`WINDOW` carries a `u32` increment that adds credit to the receiving side's allowance for that stream, or to the connection allowance when the stream id is 0. See §7.

### 4.4 `RESET`

```
code:u16
reason:string        optional, for humans and logs
```

Aborts both directions immediately. Buffered data is discarded and the socket is closed. After `RESET`, no further frames may reference that stream id, and the id MUST NOT be reused.

### 4.5 `DATAGRAM` — reserved, v2

The type id is reserved so that the framing never has to change. v1 peers MUST NOT send it and MUST reject it on receipt (§2.2). The intended payload is one datagram with the boundary preserved; the rest of the design is in §8.

### 4.6 `PING`, `PONG`

8 bytes of opaque payload, connection-level. The peer echoes it in `PONG`. Either side may send `PING` at any time; a side that receives `PING` SHOULD reply immediately. Used for RTT estimation and liveness.

### 4.7 `GOAWAY`

```
last_stream:varint   highest stream id the sender will still process
code:u16
reason:string
```

Senders MUST stop opening streams after sending `GOAWAY` and MUST NOT open new streams after receiving one. Streams with ids ≤ `last_stream` continue; ids above it are implicitly reset and MAY be retried on a new connection.

### 4.8 `ERROR`

```
code:u16
reason:string
```

Terminal for the connection; the sender closes after sending it. Used for protocol violations, auth failures, and quota exhaustion that applies to the whole connection.

## 5. Version negotiation

The protocol version is carried in `HELLO`, not inferred from packet shapes. A receiver that sees a version it does not implement sends `ERROR` with `UNSUPPORTED_VERSION`, including a list of versions it does support, and closes.

Adding a frame type is not a version change: unknown frame types are ignored, and senders that require a frame type to be understood MUST declare it in `caps` with the `required` flag (§13.1). If a peer does not understand a required capability, the connection is refused with `ERROR`/`NO_COMMON_CAPABILITY`.

## 6. Stream lifecycle

```mermaid
stateDiagram-v2
  [*] --> Idle
  Idle --> Opening: CONNECT sent
  Opening --> Open: first DATA or WINDOW
  Open --> HalfClosedLocal: FIN sent
  Open --> HalfClosedRemote: FIN received
  HalfClosedLocal --> Closed: FIN received
  HalfClosedRemote --> Closed: FIN sent
  Opening --> Closed: RESET either way
  Open --> Closed: RESET either way
  Closed --> [*]
```

Rules:

- A stream id is consumed on `CONNECT` and never reused, whether the stream succeeded or failed.
- After `FIN` from one side, that side MUST NOT send more `DATA`; the other side MAY continue until it sends its own `FIN`.
- A stream that has been `RESET` by either side is closed and silent.
- The receiver of `FIN` SHOULD send its own `FIN` as soon as it is done writing, even if the socket remains readable, so that the peer can release state.

## 7. Flow control

Two windows per stream: one governing client→server, one governing server→client. Plus two connection-level windows. All four are counted in **bytes**, never in packets.

The receiver grants credit and the sender spends it. The sender MUST NOT send `DATA` that would drive either the stream window or the connection window below zero.

Initial windows come from `HELLO`. A receiver sends `WINDOW` with an increment when either condition is met:

1. The bytes it has consumed since its last `WINDOW` reach half of the window it granted, or
2. The sender's window is exhausted and it is waiting (a zero-window probe).

Rule 2 is mandatory. Without it, a slow consumer and a blocked sender deadlock.

A receiver MAY send unsolicited `WINDOW` at any time. A sender MUST NOT increase its window based on anything but `WINDOW` frames. If the sum of a window and its increments would exceed 2^31−1, the receiver MUST `RESET` the stream with `FLOW_CONTROL_ERROR`.

Why bytes and not packets: credit denominated in packets means the achievable window is whatever the sender's write size happens to be, so an application that writes in small chunks gets a proportionally smaller pipe on identical hardware. That was the previous design's single biggest throughput defect and it is not repeated here.

## 8. Datagrams — deferred to v2

Sketched here so v2 does not have to reopen the framing. Nothing in this section is implemented in v1.

`DATAGRAM` carries one datagram, unfragmented. Boundaries are preserved exactly: one frame, one datagram, always.

- Datagrams MUST NOT be fragmented, retransmitted by this protocol, or reordered deliberately. A datagram too large for `max_datagram` is dropped. Datagram loss is not an error and must not be reported as one.
- Datagrams are only meaningful on an unreliable carrier (WebTransport datagram, raw UDP), where they may be lost or reordered and both sides MUST tolerate it.
- On a reliable carrier they are as reliable as the carrier, which makes the frame a lie for the traffic that needs it: QUIC or RTP carried over a retransmitting pipe gets double retransmission and a corrupted view of loss. So v1 does not ship it, rather than shipping a mode that appears to work and quietly degrades.
- Datagrams are not flow-controlled by `WINDOW`; they are rate-limited by relay policy and by the carrier.

## 9. Priorities

`CONNECT` carries `weight` (1..255) and an optional `parent`. The relay SHOULD use weight to decide which socket to read from and which queued data to write first when it is capacity-constrained. Weights are advisory: a relay MAY ignore them, but if it does it MUST advertise that in `caps`.

The client knows more about urgency than the server does — the browser knows which stylesheet blocks rendering — so the client is responsible for setting weights. There is no other scheduling metadata: no trees, no exclusive dependencies, no server-side HTML understanding.

## 10. Name resolution

`RESOLVE` (stream 0) lets a client resolve names and pass addresses to `CONNECT`, so that the relay is not the only resolver in the system.

```
id:u32               client-chosen, echoed in the reply
flags:u8             bit0 = want A, bit1 = want AAAA
host:string
```

`RESOLVED`:

```
id:u32
status:u8            0 = ok, 1 = not found, 2 = refused, 3 = timeout
count:u8
entries: { family:u8, ttl:u32, addr:bytes }[count]   family 4 = A, 6 = AAAA
```

A relay that does not implement `RESOLVE` MUST reply `status = 2` rather than closing, and clients MUST be able to fall back to hostname `CONNECT`.

This frame exists for two reasons. Correct DNS makes CDN geo-selection right and keeps the user's resolver policy intact. And a POSIX-shaped client (Appendix A) needs `getaddrinfo` to be a real operation, not a side effect of `connect`.

## 11. Error codes

`RESET` and `ERROR` share a registry.

| code | name | retryable |
|---|---|---|
| 0x0001 | `PROTOCOL_VIOLATION` | no |
| 0x0002 | `UNSUPPORTED_VERSION` | no |
| 0x0003 | `FLOW_CONTROL_ERROR` | no |
| 0x0004 | `FRAME_TOO_LARGE` | no |
| 0x0005 | `STREAM_LIMIT` | yes, after a stream closes |
| 0x0006 | `INVALID_STREAM` | no |
| 0x0007 | `INTERNAL` | yes |
| 0x0008 | `NO_COMMON_CAPABILITY` | no |
| 0x0101 | `UNAUTHORIZED` | no |
| 0x0102 | `QUOTA_EXCEEDED` | yes, later |
| 0x0103 | `THROTTLED` | yes, later |
| 0x0104 | `BLOCKED_BY_POLICY` | no |
| 0x0201 | `DEST_UNREACHABLE` | maybe |
| 0x0202 | `DEST_REFUSED` | maybe |
| 0x0203 | `DEST_TIMEOUT` | yes |
| 0x0204 | `DEST_INVALID` | no |
| 0x0205 | `DNS_FAILURE` | yes |

`THROTTLED` and `QUOTA_EXCEEDED` carry a retry hint in `reason` as `retry-after=<seconds>`, because a client that cannot distinguish "blocked forever" from "try again in 30s" will hammer the relay.

## 12. Limits and defaults

| name | default | notes |
|---|---|---|
| `max_streams` | 256 | per connection |
| `init_stream_window` | 262144 | bytes |
| `init_session_window` | 8388608 | bytes |
| `max_frame` | 65536 | payload bytes |
| `max_datagram` | 0 | reserved; v2 sets 1200 |
| connection idle timeout | 60 s | no frames at all |
| stream idle timeout | 120 s | no progress on an open stream |
| `PING` interval | 20 s | when idle |
| max `reason` length | 128 | bytes |
| max `tag` length | 64 | bytes |
| max `host` length | 255 | bytes |

All are negotiable in `HELLO`; the effective value is the minimum of the two sides'. A peer MUST NOT unilaterally exceed the negotiated value.

## 13. Capabilities and extensions

### 13.1 Capabilities

> **Erratum, 2026-12-16 — prose only, the wire did not move.** The layout printed in this
> section is not the v1 wire and never was. Both v1 implementations encode and parse
> `id:u8 | len:u8 | value`, with no flags byte and a one-byte id, so no v1 peer has ever
> sent or accepted the TLV shown here. The flags byte, and the `required` rule below it,
> belong to the version-2 encoding that [draft 02](draft-02.md) §3 defines
> (`id:u8 | flags:u8 | len:u8 | value`). v1 layouts are unchanged and no vector changes.

A TLV list in `HELLO`. In the **version-2** encoding each entry is `id:u8 | flags:u8 | len:u8 | value`; in the v1 encoding it is `id:u8 | len:u8 | value` and there is no flags byte (`draft-02.md` §3). `flags` bit0 means **required**: if a peer does not understand a required capability, it must refuse the connection.

| id | name | value |
|---|---|---|
| 0x0001 | `carrier` | one byte: 1 ws (the only v1 value), 2 tcp, 3 webtransport-stream, 4 datagram |
| 0x0002 | `datagram-reliability` | v2 |
| 0x0003 | `priority` | 0 = advisory, 1 = honored |
| 0x0004 | `resolve` | empty |
| 0x0005 | `quota` | bytes-per-second:u32, streams:u16 |
| 0x0006 | `session-resume` | v2 |

### 13.2 Quotas

The relay advertises what a client may use. It SHOULD enforce quotas by withholding `WINDOW` (slowing the connection) before it resets streams, and MUST use `THROTTLED` with a retry hint if it does reset.

### 13.3 Extension frames

`EXT` is `ext_id:u16 | payload`. Unknown extensions are ignored. An extension that must be understood is declared as a required capability; the frame itself stays ignorable so that an implementation with the capability but not the frame cannot break a connection.

## 14. Security considerations

- **The relay is not trusted with content.** TLS runs above this protocol, so the relay forwards ciphertext. It does learn destination addresses, timing and byte counts; nothing in this protocol hides that, and claiming otherwise would be dishonest.
- **Destinations are attacker-controlled.** The relay MUST resolve names itself or accept a client-supplied `ip`, then validate the resolved address against an egress policy: no private, loopback, link-local, or cloud-metadata ranges, re-checked after every redirect the layer above performs. This is the SSRF defence.
- **Ports.** Relays SHOULD allowlist destination ports (443 and 80 by default) rather than permitting arbitrary dials.
- **Amplification (v2).** Once UDP exists, `DATAGRAM` to UDP destinations can amplify. Relays will need per-stream and per-session datagram caps, and UDP outside the port allowlist must be refused. Not a v1 concern, since v1 has no UDP.
- **Resource exhaustion.** Stream count, window sizes, frame sizes, and idle timers all have defaults and all are enforced. A peer that violates them gets `RESET` or `GOAWAY`, never unbounded memory.
- **Replay.** If a session token grants resumption, it must be single-use and short-lived, and the relay must bound how many streams it will accept on a resumed session.

## 15. Appendix A — POSIX socket mapping

The protocol is designed so a WASM-compiled program with no network can be given one. A shim exposes the usual POSIX surface and maps it as follows.

| POSIX | Protocol |
|---|---|
| `socket(AF_INET, SOCK_STREAM, 0)` | allocate a local handle; no frame is sent |
| `socket(AF_INET, SOCK_DGRAM, 0)` | v2; v1 returns `ENOTSUP` |
| `connect(fd, addr)` | `RESOLVE` if the address is a name, then `CONNECT` |
| `send`, `write` | `DATA`, spending window credit; blocks (or returns `EAGAIN`) when credit is exhausted |
| `recv`, `read` | dequeue from the stream buffer; `EAGAIN` when empty on a non-blocking handle |
| `shutdown(fd, SHUT_WR)` | `FIN` |
| `shutdown(fd, SHUT_RD)` | discard inbound data locally; no frame |
| `close(fd)` | `FIN` if not already sent, then release the id |
| `sendto`, `recvfrom` | v2; v1 returns `ENOTSUP` |
| `getaddrinfo` | `RESOLVE` / `RESOLVED` |
| `poll`, `select`, `epoll` | readiness callbacks driven by inbound frames and window credit |
| `setsockopt(TCP_NODELAY)` | `CONNECT` option `tag`, advisory; the relay may coalesce anyway |
| `getsockopt(SO_ERROR)` | the last `RESET` code for that handle |

Requirements this imposes on the protocol, all of which are already in it: half-close, per-direction flow control, connection-level errors, and name resolution as its own operation. A protocol that lacks any of these cannot back a POSIX API, and a WASM runtime with sockets has no other option. Real datagrams complete the picture in v2.

Two limitations must be documented to users of the shim: `SO_REUSEADDR`, `SO_BINDTODEVICE`, raw sockets, and multicast have no mapping and must return `ENOTSUP` rather than pretend.

## 16. Appendix B — Test vectors

Implementations must pass these before interop testing:

- `varint`: `0` → `00`; `1` → `01`; `127` → `7f`; `128` → `80 01`; `16384` → `80 80 01`; `0xffffffff` → `ff ff ff ff 0f`. Decoder must reject `80 00` and any encoding longer than 5 bytes.
- `frame`: a `DATA` frame on stream 1 with payload `"hi"` and FIN set is `03 01 01 02 68 69`.
- `WINDOW`: increment 65536 on stream 7 is `04 00 07 04 00 00 01 00`.
- `HELLO` round-trip on both sides with empty session, empty token, default limits.
- State machine: `FIN` after `FIN` is a violation; `DATA` after `RESET` is a violation; a `WINDOW` for a closed stream is ignored, not an error.
- Flow control: a sender that is given a 4096-byte window and writes 4096 bytes must block; the receiver must grant more credit without the sender sending anything else.
- v1 scope: a client that sends a `DATAGRAM` frame, or `CONNECT` with `proto = 2`, receives `RESET`/`BLOCKED_BY_POLICY` and the connection survives. Rejecting a reserved feature must never kill a session.
- Coupling: on a WebSocket carrier with 64 open streams, injecting 1% loss and stalling one stream must be measured, not assumed. The result is a required input to the carrier-binding design in draft 02.

## 17. Open issues for draft 02

1. **Congestion and pacing.** Today the relay inherits the kernel's congestion control for each stream. With hundreds of streams to one origin, per-stream control is wrong — the relay needs to pace per destination, not per stream. Not specified yet.
2. **Stream resumption.** The `session-resume` capability exists, but the semantics of reattaching a stream to a new connection (which buffered bytes survive, how the peer knows) are not written.
3. **Multipath (v2).** Nothing prevents a client from opening several carriers for one session, but stream-to-carrier assignment is undefined.
4. **Datagram congestion (v2).** UDP to arbitrary destinations can be abused; the relay needs an explicit policy and the protocol needs a way to signal it before the client floods.
5. **Encrypted metadata.** Destination hostnames are in the clear to the relay. Hiding them (encrypted SNI-style, with the relay doing oblivious routing) is a research problem, not a draft-02 feature.
6. **Carrier loss coupling.** Point 2 in §2.1 is the largest remaining performance risk on the default carrier. We need numbers for how much one stalled stream costs the other 63, and how much of that a second carrier recovers, before fixing stream-to-carrier binding.
