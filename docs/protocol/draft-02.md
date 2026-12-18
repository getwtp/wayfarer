# Wayfarer Transport Protocol — draft 02

Status: draft, 2026-12-16. Normative for WTP 2. [Draft 01](draft-01.md) remains the v1 wire and nothing here changes what a v1 peer does.
License: CC BY 4.0. Implement this protocol in any language, freely.
Purpose: carry TCP streams and connected UDP associations between a client and a relay, over one carrier or several, and let a session outlive the carrier that started it.

---

## 0. Scope

v2 adds four things to v1 and changes nothing else:

1. **A second negotiated version.** Version selection stays entirely in `HELLO` (§2).
2. **Capabilities that can be required.** The caps list gains a flags byte so a peer can refuse a connection it cannot understand (§3).
3. **Datagrams and UDP associations.** `DATAGRAM` is a real frame and `CONNECT proto = 2` opens one connected UDP association (§5, §6).
4. **Sessions and carriers.** What v1 calls a connection becomes a session with one or more carriers, and a session can be reattached with its streams intact (§7, §8).

Everything not mentioned here is exactly draft 01. Where this document is silent, draft 01 applies unchanged; where it restates a draft 01 section, the restatement is the v2 reading and it is keyed on the negotiated version being `2`. A v2 endpoint that negotiates version `1` **MUST** behave exactly as draft 01 says, and **MUST NOT** send, negotiate, or accept any frame or capability value that exists only in this document (§12).

The three non-negotiable properties from draft 01 §0 still hold, with one addition:

1. The relay cannot read or forge content.
2. Flow control is exact.
3. The frames outlive the carrier — now literally, because a session can change carrier mid-stream (§7).
4. New: **a datagram is never made more reliable than the path it travels.** WTP never fragments, retransmits or reorders a datagram, and never reports a lost one as an error.

## 1. Conventions

Inherited unchanged from draft 01 §1: little-endian integers, `varint` as unsigned LEB128 of at most 5 bytes in its shortest form, `u8`/`u16`/`u32`, `string` as a `u8` length and UTF-8 bytes, and the normative use of MUST, SHOULD and MAY. Stream id `0` is the carrier- and session-level channel; client streams are `1..2^31-1` and are never allocated by the relay.

Two definitions this draft needs:

- **Session** — one authenticated identity with its quota counters, its token chain, its retained streams and its stream id space (§8.1). It exists while at least one carrier is attached or until its token expires.
- **Carrier** — one attached transport connection: a WebSocket or a WebTransport connection. It has its own `HELLO`, its own flow-control windows, its own `PING` state and its own lifetime.

## 2. Versioning

### 2.1 The preface does not change

Each side still sends the 8 bytes `WFAR/1\r\n` as the first bytes of the stream, inside the first binary message, exactly as draft 01 §2.3 requires. It stays byte-for-byte identical in v2.

This is deliberate. The preface exists so a misrouted connection fails before anything is parsed. Changing it would also make a v1 peer close at byte 7 instead of at `HELLO`, which removes the only graceful downgrade path the protocol has. The version lives in `HELLO`, where both sides can see it and answer it.

### 2.2 Selection

The client's `HELLO` `version` field is the highest version it supports. A v2 client that also speaks v1 sends `2`. The server replies with the highest version it supports that is **≤** the client's, so:

- A v2 server answering a v2 client selects `2`.
- A v2 server answering a v1 client selects `1`, and from that point it is a v1 peer in every respect.
- A v1 server answering a v2 client selects `1`. The client learns the selection from the server's `HELLO` and behaves as a v1 client for the rest of the connection.

A receiver that implements neither version refuses with `ERROR`/`UNSUPPORTED_VERSION`, listing what it does support in `reason`, and closes (draft 01 §5).

### 2.3 What a v2 endpoint must not do once version 1 is selected

The negotiated version is a property of the carrier and of the session, and it gates everything below:

- A v2 peer **MUST NOT** send `DATAGRAM` (§5), `RESUME` or `RESUMED` (§7), or `CONNECT` with `proto = 2` (§6) on a connection where version 1 was selected.
- A v2 peer **MUST NOT** encode capabilities with the version-2 encoding where version 1 was selected (§3.4).
- A v2 peer **MUST NOT** attach a second carrier to a v1 connection. Version 1 is one connection, one session, one carrier.

Downgrade is not an error path. A v2 client that gets version 1 has a working v1 connection and **SHOULD** use it; only features that exist solely in v2 are unavailable.

### 2.4 Reserved-feature rejection is unchanged

A v1 peer that receives `DATAGRAM`, or `CONNECT` with `proto = 2`, still answers `RESET` with `BLOCKED_BY_POLICY` and the connection survives (draft 01 §2.2). Draft 02 does not change that, and §5.3 and §6.4 require a *v2* peer to refuse those same two things identically when it cannot honour them. Rejecting a reserved or unavailable feature never kills a session.

## 3. Capabilities

### 3.1 The version-1 encoding is what v1 implements

For version 1 the caps field is a list of TLVs with a one-byte id and a one-byte length, and no flags byte:

```
caps      := entry*
entry     := id:u8 | len:u8 | value[len]
```

This is what both v1 implementations encode and decode. Draft 01 §13.1 prints this list as `id:u16 | flags:u8 | len:u8 | value`, which no v1 peer implements; the wire above is the v1 wire and draft 02 does not change it. Because there is no flags byte, v1 has no way to mark a capability as required, which is exactly why the flag below needs a new encoding rather than a new bit in an existing field.

### 3.2 The version-2 encoding

For version 2 each entry gains one flags byte between the id and the length, and nothing else moves:

```
caps      := entry*
entry     := id:u8 | flags:u8 | len:u8 | value[len]
```

- `id` stays one byte. All ids in §3.5 fit and the registry is closed to anything above `0xff` for as long as this framing stands.
- `flags` bit 0 is **required**. Bits 1..7 are reserved: senders **MUST** set them to zero, receivers **MUST** ignore them.
- `len` is the value length, at most 255 bytes, unchanged in meaning.

Two entries, `priority = 1` and a required `carrier = 3`, encode as

```
caps_len            08
03 00 01 01         priority, not required, value 01
01 01 01 03         carrier, required, value 03
```

The same four bytes read by a version-1 decoder are garbage: it sees `id = 03`, takes the flags byte as a length of `0`, then takes the real length byte as the next id. Garbled is bounded here, but the lesson is that this encoding cannot be sniffed — it is only ever decodable by a peer that already knows the version is 2, which is the rule in §3.4.

### 3.3 Required and unknown capabilities

- A capability the receiver does not know, with `required` **clear**, is **ignored**: its entry is skipped by its length and nothing else happens. This is how new capabilities are added.
- A capability the receiver does not know, with `required` **set**, is fatal: the receiver **MUST** send `ERROR` with `NO_COMMON_CAPABILITY` (0x0008), naming the unknown id in `reason`, and **MUST** close. The connection is not established and the session ends.

"Unknown" means the id is not in §3.5 and not in an extension registry this implementation knows. A capability whose id is known but whose **value** is not understood is treated the same way: unknown value with `required` clear is ignored, with `required` set is `NO_COMMON_CAPABILITY`. A capability whose id is known and whose value is known but whose *feature is not implemented* is not unknown — it is simply not offered, and a peer that depends on it does not use the feature.

### 3.4 Which encoding a `HELLO` uses

The encoding of the caps field is determined by the version **that `HELLO` settles**, not by guessing:

- A sender that does not yet know the selected version **MUST** use the version-1 encoding (§3.1). That is every client's first `HELLO`, because that frame can be answered with version 1.
- A sender that already knows version 2 is selected **MUST** use the version-2 encoding (§3.2). That is every server `HELLO` that selects 2, and every `HELLO` on a carrier attaching to a session the client already knows is version 2 — which it knows because the session token it presents came from a version-2 `HELLO`.

The consequence is worth stating plainly: **no v1 peer ever decodes the version-2 encoding.** A client's version-offering `HELLO` is plain v1 TLVs, so a v1 server parses it, ignores the ids it does not know, and answers with version 1. The `required` flag is therefore available to the side that answers, and on later carriers, and that asymmetry costs a client nothing: what it must check is the **server's** advertised set, and the server's `HELLO` is sent once the version is settled, so it always carries flags. A capability the server does not advertise and the client cannot proceed without means the client closes before it opens a stream — it does not need a flag to say so, and it must never "fix" this by putting flags in its offer, which is what breaks downgrade.

### 3.5 Registry

`scope` says what the value describes. A **carrier** capability describes the carrier whose `HELLO` carried it. A **session** capability describes the whole session and **MUST** have the same value on every carrier of that session; a carrier presenting a different value fails its handshake with `ERROR`/`PROTOCOL_VIOLATION` and never joins the session, which leaves the existing carriers untouched.

| id | name | scope | value | meaning |
|---|---|---|---|---|
| `0x0001` | `carrier` | session | `u8`, may repeat | A carrier this endpoint will attach or serve for this session. Repeat the entry once per value; repeats are a union, and the entry is `required` if any repeat sets the bit. |
| `0x0002` | `datagram-reliability` | carrier | `u8` | This carrier carries `DATAGRAM` frames and both sides tolerate loss, duplication and reordering on it. |
| `0x0003` | `priority` | session | `u8`: `0` = advisory, `1` = honoured | `1` means `weight` and `parent` on `CONNECT` are actually scheduled by. |
| `0x0004` | `resolve` | session | empty | `RESOLVE`/`RESOLVED` are served. |
| `0x0005` | `quota` | session | `bytes-per-second:u32, streams:u16` | What the client may use, enforced by withholding `WINDOW` before resetting (draft 01 §13.2). Server only. |
| `0x0006` | `session-resume` | session | empty | The session survives its carriers: `HELLO` may carry a token, and retained state is kept for a grace window (§8.4). |
| `0x0007` | `stream-resume` | session | empty | Streams survive the reattach: the `RESUME`/`RESUMED` handshake in §7 is available. Requires `session-resume` on the same side. |

#### 3.5.1 `carrier` values

| value | name | transport |
|---|---|---|
| `1` | `ws` | One binary WebSocket, subprotocol `wayfarer-transport`, frames coalesced exactly as in draft 01 §2. No datagrams. |
| `2` | `tcp` | Raw TCP. Reserved and unbuilt in v2; an endpoint **MUST NOT** advertise it and **MUST** ignore it when received. |
| `3` | `webtransport` | WebTransport over HTTP/3. One reliable control stream carries stream-0 frames; one reliable WebTransport stream per WTP stream carries that stream's frames, beginning with the WTP stream id as a varint. |
| `4` | `webtransport-datagrams` | The unreliable datagram channel of that same WebTransport connection, carrying `DATAGRAM` frames. Advertising `4` without `3` is ignored. |

The carrier a `HELLO` arrives on **MUST** be in the list its sender advertises — a WebSocket `HELLO` that does not include `1` is a protocol violation. Advertising a carrier is a promise to accept an attach on it, nothing more; a session is not required to hold any particular carrier.

The `ws` row says frames are coalesced exactly as in draft 01 §2, and v2 neither adds to that nor narrows it. Stated as the rule a receiver owes rather than as a property of the table:

A carrier message **MAY** carry several whole frames, and a frame **MUST** be sent whole within one carrier message: it **MUST NOT** be split across two. A receiver **MUST** refuse a carrier message whose bytes do not parse as whole frames, with `PROTOCOL_VIOLATION` on the carrier — not a stream fault, because no stream id can be trusted out of a message that did not parse.

#### 3.5.2 Operational meaning of the capability values

- **`carrier` repeated.** A v2 client reads the server's list to decide which carrier to open next; a v2 server reads the client's list to decide whether an attach on a given transport is allowed at all. A carrier whose transport is not in the peer's list is refused on that carrier with `ERROR`/`BLOCKED_BY_POLICY` and closed, and the session survives on its existing carriers.
- **`datagram-reliability`.** Present means "the `DATAGRAM` frames I send on this carrier are best-effort and I will not be surprised". The value is the reliability class; only `0` — best effort, may be lost, duplicated or reordered, no delivery guarantee, no error on loss — is defined in v2. `DATAGRAM` is legal on a carrier only when both sides' `HELLO` for that carrier carry this capability.
- **`priority = 1`.** The sender of this capability schedules its outgoing streams by `weight` (1..255, default 16) and respects `parent` (a stream is not served ahead of a live parent). `0` is draft 01's advisory declaration and the default in the field if absent. A peer that receives `0` **SHOULD** keep sending weights — they cost nothing and a later carrier may honour them.
- **`session-resume`.** Both sides keep retained state across a carrier loss for a bounded grace window, and the server issues a rotating single-use token in `HELLO`. Its presence is what makes a `HELLO` carrying a `session` token meaningful rather than noise.
- **`stream-resume`.** Both sides additionally track a byte offset per stream, retain sent-but-unconsumed bytes in a replay buffer bounded by flow-control credit, and keep `FIN`/`RESET` state, so §7 can run. `stream-resume` without `session-resume` is meaningless and **MUST** be ignored.

## 4. Frame types

The table is draft 01 §4 with three changes: `0x07` is no longer reserved, and two control frames are new. Every other row is unchanged, including its flags and stream rules.

| id | name | stream | flags | purpose |
|---|---|---|---|---|
| 0x01 | `HELLO` | 0 | 0 | version, limits, capabilities, auth, session token |
| 0x02 | `CONNECT` | new | 0 | open a TCP stream, or one UDP association with `proto = 2` |
| 0x03 | `DATA` | open | bit0 = FIN | stream bytes; TCP streams only |
| 0x04 | `WINDOW` | any | 0 | flow-control increment, in bytes |
| 0x05 | `FIN` | open | 0 | explicit half-close, or the end of a UDP association |
| 0x06 | `RESET` | any | 0 | abort a stream |
| 0x07 | `DATAGRAM` | association | 0 | exactly one datagram, raw bytes (§5) |
| 0x08 | `PING` | 0 | 0 | liveness and RTT, per carrier |
| 0x09 | `PONG` | 0 | 0 | reply to `PING` |
| 0x0a | `GOAWAY` | 0 | 0 | drain and close one carrier (§8.6) |
| 0x0b | `ERROR` | 0 | 0 | connection-level failure with a reason |
| 0x0c | `RESOLVE` | 0 | 0 | name resolution request |
| 0x0d | `RESOLVED` | 0 | 0 | name resolution result |
| 0x0e | `EXT` | 0..n | 0 | extension frame, unknown ones are ignored |
| 0x0f | `RESUME` | 0 | 0 | client's half of the stream-reattach handshake (§7) |
| 0x10 | `RESUMED` | 0 | 0 | relay's half of that handshake (§7) |

A v2 peer receiving `0x0f` or `0x10` on a connection that selected version 1 is receiving an unknown frame type, which draft 01 requires it to ignore — that is the correct v1 behaviour and it is why these ids are above every v1 id rather than inserted among them.

### 4.1 `HELLO` in v2

Same layout as draft 01 §4.1, with two fields meaning something new and one encoding rule from §3.4:

```
version:u16          highest version the sender supports; 2 for a v2 endpoint
session_len:u8       length of session token, 0..16
session:bytes        opaque; empty on a fresh connection
token_len:u16        length of auth token, 0..256
token:bytes          opaque credential, may be empty
max_streams:u32      concurrent streams on this carrier
init_stream_window:u32   bytes of credit per stream, on this carrier
init_session_window:u32  bytes of credit per carrier
max_frame:u32        largest frame the sender will receive
max_datagram:u16     largest DATAGRAM payload the sender will accept, 0 = none
caps_len:varint
caps:TLV[]           version-1 or version-2 encoding per §3.4
```

- `max_streams`, `init_stream_window` and `init_session_window` are **per carrier** in v2, because every carrier has its own `HELLO`. A stream's windows are those of the carrier it is pinned to (§8.3). The effective value is still the minimum of the two sides' for that carrier, and a peer **MUST NOT** unilaterally exceed it.
- `max_datagram` is live rather than reserved. `0` means the sender accepts no `DATAGRAM` frames at all. The v2 default is 1200 (§11). It bounds the **payload**, and it is further clamped by the carrier as described in §11.1.
- The server's `HELLO` **MAY** carry `quota` and, when it advertised `session-resume`, a fresh `session` token. Each `HELLO` response rotates that token (§8.4).

Until `HELLO` is received and accepted no other frame may be sent, and on a resumed session until `RESUMED` is received only the frames §7.4 permits may be sent.

## 5. `DATAGRAM` (`0x07`)

### 5.1 Layout

```
type:u8        0x07
flags:u8       0
stream:varint  the stream id of the UDP association
length:varint  payload length, which is the datagram length
payload        exactly one datagram, raw bytes
```

`DATAGRAM` on stream 5 carrying the two bytes `hi` is `07 00 05 02 68 69`.

A `length` of `0` is legal and is a zero-length datagram, which is a real thing UDP can carry. It is not an empty frame and it **MUST NOT** be dropped for being empty.

### 5.2 Rules

- **One frame, one datagram, always.** The boundary is preserved exactly. A receiver **MUST** deliver the payload as a single datagram, whatever its size.
- **Never fragmented.** A datagram that does not fit the effective maximum (§11.1) is dropped by the sender before it is sent. It **MUST NOT** be split across frames, concatenated with a neighbour, or moved into `DATA`.
- **Never retransmitted by WTP.** Loss, duplication by the path, and reordering **MUST** be tolerated and **MUST NOT** be reported as an error to the peer or to the application above. There is no acknowledgement and no loss signal.
- **No ordering.** `DATAGRAM` frames are not ordered relative to each other or to `DATA` on any other stream.
- **No flow control.** Datagrams are not charged to the stream window or the session window, are not affected by either being zero, and never produce `WINDOW`. A peer whose windows are exhausted **MAY** still send `DATAGRAM`, and a receiver **MUST NOT** reject one because credit is exhausted. Volume is bounded by policy, not by windows (§13).
- **No `FIN`.** A datagram cannot be a half-close. An association ends with `FIN` or `RESET` on its stream (§6.5).
- A `DATA` frame on a UDP association is a violation; see §6.5.

### 5.3 Where it is legal, and what happens where it is not

`DATAGRAM` is legal only on a carrier whose two `HELLO`s both carry `datagram-reliability` (§3.5) and both advertise `max_datagram` greater than zero. It is never legal on a WebSocket carrier, whatever the caps say — a WebSocket retransmits everything, so a datagram on it is a lie.

A `DATAGRAM` received where it is not legal is refused exactly as v1 refuses it:

- carrier without datagram support (a `ws` carrier, or `max_datagram = 0`) — `RESET` the named stream with `BLOCKED_BY_POLICY`, and the session survives;
- carrier supports datagrams but the named stream is not a UDP association — `RESET` that stream with `PROTOCOL_VIOLATION`, and the session survives.

The carrier check comes first, so a datagram on a WebSocket always produces `BLOCKED_BY_POLICY`.

## 6. `CONNECT` with `proto = 2`

### 6.1 Layout

Unchanged from draft 01 §4.2. One `CONNECT` with `proto = 2` creates **one connected UDP association** to `host:port`:

```
proto:u8             1 = tcp; 2 = udp, one connected association
port:u16
host:string          UTF-8 hostname; may also be a literal address
opts_len:varint
opts:TLV[]
```

The options are the draft 01 §4.2 set, unchanged and with the same meanings:

| type | name | value | meaning on a UDP association |
|---|---|---|---|
| 0x01 | `ip` | 4 or 16 bytes | the address to dial; the relay **MUST NOT** resolve when present |
| 0x02 | `weight` | u8, 1..255, default 16 | scheduling weight |
| 0x03 | `parent` | varint | stream whose completion this one depends on |
| 0x04 | `tag` | string | opaque client label |

An association is connected: the relay opens a socket bound to that one destination and forwards only datagrams between the socket and that association. There is no unconnected listener, no `sendto` to arbitrary addresses, and no multicast in v2. A relay that also accepts datagrams from other sources is not implementing this frame.

### 6.2 The `ip` option keeps all 16 bytes

**The `ip` option is 4 bytes for an IPv4 literal or 16 bytes for an IPv6 literal, and the relay MUST use whichever it receives in full.** This is not a new rule — draft 01 §4.2 already says 4 or 16 — but it is stated here because a relay that drops the 16-byte form falls back to resolving the host, which for a UDP association means dialling an address the client never chose, and for a `TURN` or `WebRTC` candidate means dialling the wrong family entirely.

An `ip` option whose value is neither 4 nor 16 bytes is a malformed `CONNECT`: `RESET` the stream with `PROTOCOL_VIOLATION`.

### 6.3 Policy and address checks

Identical in kind to a TCP `CONNECT`, applied before the socket is opened:

- the `UDP` port policy (the relay's allowlist; `443` by default, with explicit opt-in ranges for deployment patterns that need them);
- the resolved or supplied address checked against the egress policy — no private, loopback, link-local or metadata ranges — re-checked after resolution;
- a per-session cap on associations, and per-stream and per-session datagram rates.

A destination-name policy, when the relay is deployed with one, is the same list for both protocols and is judged first, on the name as asked rather than on what it resolves to (§13): a name a relay was never asked to serve is refused before a resolver or a socket is touched, and the same rule holds for a TCP stream and for an association.

The wire says only which code reports which refusal; the numbers are relay policy and are not negotiated.

### 6.4 Refusals

Every refusal is a `RESET` on that stream and the session survives. No refusal is ever a connection `ERROR`.

| situation | code |
|---|---|
| peer negotiated version 1 | `BLOCKED_BY_POLICY` (draft 01 §2.2, unchanged) |
| carrier has no datagram support | `BLOCKED_BY_POLICY` |
| port, address or host name outside policy | `BLOCKED_BY_POLICY` |
| address is malformed or not an address | `DEST_INVALID` |
| name does not resolve | `DNS_FAILURE` |
| association cap reached, or rate exceeded | `THROTTLED`, with `retry-after=<seconds>` in `reason` |
| `proto` is anything other than 1 or 2 | `BLOCKED_BY_POLICY` |

The stream id is consumed by every one of these, exactly as draft 01 §6 requires.

### 6.5 Stream discipline for a UDP association

A stream's protocol is fixed at `CONNECT` and never changes.

- `DATAGRAM` is the only data frame for a UDP association. `DATA` on one is `RESET` with `PROTOCOL_VIOLATION`; the session survives (as with draft 01 §2.2's refusals).
- `DATAGRAM` on a TCP stream is `RESET` with `PROTOCOL_VIOLATION`; the session survives.
- `FIN` ends the association: the relay closes the UDP socket and discards further datagrams for that stream. A UDP association has no half-close, so `FIN` in either direction ends it.
- `RESET` aborts it immediately and discards buffered datagrams.
- `WINDOW` on a UDP association is meaningless and **MUST** be ignored, not treated as an error — the same tolerance draft 01 gives a `WINDOW` for a closed stream.
- An association with no traffic in either direction for the relay's UDP idle timeout is closed and its stream `RESET` with `DEST_TIMEOUT`, which is retryable.

## 7. `RESUME` / `RESUMED`

The stream-reattach handshake. Available only when both sides advertised `session-resume` and `stream-resume` for the session (§3.5).

### 7.1 When it runs

A client that attaches a carrier to an existing session with a `session` token, on a version-2 carrier, **MUST** send `RESUME` as the first frame after the relay's `HELLO` when both sides advertised `stream-resume` and the attach is a recovery — one made because the carrier its streams were on is gone, whether or not it retains any of them. An attach that only adds capacity, made while the session's other carriers are alive, sends no `RESUME` (§7.5). That is the only implementable order: the client's `HELLO` is answered by the relay's `HELLO`, and only that frame tells the client that `stream-resume` was negotiated. The client **MUST** send nothing else on the carrier before `RESUMED`. Both halves exchange their per-stream state *before* any retransmission, so that neither side guesses what the other already has.

```mermaid
sequenceDiagram
  participant C as Client
  participant R as Relay
  C->>R: HELLO version 2, session token
  R->>C: HELLO version 2, rotated token, caps
  C->>R: RESUME {per-stream recv/sent offsets, FIN, reset}
  R->>C: RESUMED {surviving streams, its own offsets}
  Note over C,R: only now may data and new CONNECTs flow
  C->>R: DATA from the offset the relay reported
```

Frames that reach the relay on that carrier before it writes `RESUMED` are not the handshake's to hold hostage. `PING` is processed normally — liveness must never wait on a handshake — and so are `GOAWAY`, `ERROR` and `WINDOW`, because credit is monotonic and applying it early cannot move an offset. A `RESET` naming a stream the `RESUME` listed is honoured on arrival and ends that stream there. If it is processed before `RESUMED` is written, that stream appears in `RESUMED` with its end state, as §7.4 requires; if it arrives after, `RESUMED` has already reported it as running and its end reaches the client by the ordinary stream-fault path. A reader should not have to reason about which came first to know what they will see. The only frames that can put bytes on the wire twice wait. A `DATA` for a stream the `RESUME` names is `RESET` with `PROTOCOL_VIOLATION` and is not processed. A `CONNECT` is judged by its id: one whose id the `RESUME` named is `INVALID_STREAM` under §8.5, because that id is at or below the session's highest used, and one with any other id is `PROTOCOL_VIOLATION` under §7.4's "new streams wait". Either way its id is consumed. The client **MUST NOT** send any of them.

A recovery with nothing to resume still sends `RESUME` with `count = 0`, meaning "I retain no streams". A client that omits `RESUME` on a session where it promised `stream-resume` does not wedge the session: the relay treats every retained stream as not resumed, drops them, and the carrier proceeds normally. A client whose new carrier's `HELLO` did not negotiate `stream-resume` sends no `RESUME`, and that is a downgrade its retained streams cannot survive: it resets every one of them `INVALID_STREAM`, as if each were absent from `RESUMED` (§7.4), and the carrier then carries new streams normally.

### 7.2 `RESUME` payload

```
count:varint
entries[count]:
  stream:varint        stream id, 1..2^31-1
  recv_offset:varint   bytes this side has received in order from the peer
  sent_offset:varint   bytes this side has sent in order to the peer
  flags:u8             bit0 = FIN received, bit1 = FIN sent, bit2 = reset
  code:u16             the reset code when bit2 is set; 0 otherwise
```

One entry per stream the sender still knows. A stream the sender has already forgotten **MAY** be omitted; the peer then treats it as dead (§7.4).

`recv_offset` is the offset the peer **must** resume sending from. `sent_offset` is what this side has already put on a carrier for that stream, called a distinguishable "sent" rather than "acked" on purpose: there are no acknowledgements in WTP, only what each side counted.

### 7.3 `RESUMED` payload

Identical layout, same field meanings, from the relay's side. One layout for both frames keeps the codec and the vectors to one shape.

### 7.4 Rules

- **Surviving streams are listed.** A stream the relay still retains **MUST** appear with its own `recv_offset` (what it received from the client) and `sent_offset` (what it sent to the client); those two numbers are exactly what the client needs to resume both directions without overlap.
- **Absent means dead.** A stream in `RESUME` that is absent from `RESUMED` is reset locally by the client with `INVALID_STREAM` (0x0006) and **MAY** be retried with a new `CONNECT` and a new id. The relay **MUST** omit a stream it dropped for its retention budget, and it tells the client nothing beyond the omission, so a budget eviction and an unknown id look the same on the wire on purpose. The client **MUST NOT** re-open it under the same id, silently or otherwise (§8.5): the retry above is a new `CONNECT` with a new id, so a consumer observes a stream that ended and never one that restarted itself. An empty `RESUMED` is that same answer once for every stream the client listed.
- **A stream whose end the relay has seen during the gap is present, with its end state.** The relay **MUST** include an entry with `flags` bit0, bit1 or bit2 set and the offsets frozen, rather than omitting it, so the client learns the stream ended rather than losing it. `code` carries the reset code when the origin reset it during the gap.
- **A stream the client already finished is omitted.** A stream whose terminal state the client has already observed — its `RESET` was delivered — is omitted from `RESUMED`, because telling a client to resume a stream it has finished is a second answer to a question it already has.
- **Impossible offsets are a stream fault.** `recv_offset` greater than the peer's own `sent_offset`, an offset below bytes the receiver has already consumed and discarded, or a repeated `stream` id in one frame, is a protocol error **on that stream**: `RESET` it with `PROTOCOL_VIOLATION` and do not resume it. It is never a silent overlap and never a connection fault.
- **No retransmission below the reported offset.** After `RESUMED`, each side sends only bytes at or above the peer's reported `recv_offset`. Bytes below it **MUST NOT** be re-sent.
- **Retransmission runs on the new carrier's credit.** The new carrier's `HELLO` sets its windows, and retransmitted bytes are charged against them like new data. A stream resumed onto a carrier starts with that carrier's `init_stream_window` and `init_session_window`. Fresh because the carrier is new, not because the stream gains a window: the bytes a stream already retains are charged to that same window (§9.3).
- **Retained bytes are in flight, and count against the window.** Retained bytes are the ones this side has handed to a carrier for a stream and its peer has not yet released with `WINDOW` — what §7.2's `sent_offset` counts and §7.6's buffer holds. A carrier dying does not acknowledge them, so they are still unacknowledged when the stream resumes, and they are charged to the window the stream holds on the new carrier exactly as new data is. What a stream holds after `RESUMED` is therefore its **total** send window, never additional credit on top of what either side already holds. Neither side may retain more than one window's worth of unacknowledged bytes for a stream. A stream that arrives at a resume retaining more than the window it would resume into is a fault on that stream — `RESET` with `INTERNAL`, a retention limit and not a peer fault, so the code says so — and neither side may accumulate a second window's worth to make room for it. Counting it needs no new arithmetic: the number the sender already holds is the number that bounds it.
- **If the replay buffer no longer holds the bytes, the stream ends.** The buffer is bounded by flow-control credit; if the peer reports an offset below what is retained, the stream is `RESET` with `INTERNAL` and is not resumed. That is a local retention limit, not a peer fault, so the code says so. The rule is symmetric and binds both sides: a client whose retained outbound bytes begin above the `recv_offset` the relay reports in `RESUMED` cannot fill the gap either, and it **MUST** `RESET` that stream with `INTERNAL` rather than resume it with a hole. Each side applies the rule to its own buffer.
- **The buffer holds what a carrier took, and only that.** Its range ends at the last byte this side has *handed to a carrier*: bytes read from an origin and still waiting for a carrier are not in it. They are in the hand that read them and will follow on the new carrier. A buffer that counted them would have the resume replay bytes the reader still owes, and the peer would receive them twice; one that forgot them would lose them. The two ranges must be disjoint by construction, not by luck. A replay buffer **MAY** also hold origin bytes a carrier has not yet taken; the offset a client reports is what that carrier took, and replay starts there, never at `read`.
- **New streams wait.** A `CONNECT` that arrives before `RESUMED` is `RESET` with `PROTOCOL_VIOLATION` and its id is consumed. The client **MUST NOT** send one.
- **Once per carrier.** A second `RESUME` on one carrier is `ERROR`/`PROTOCOL_VIOLATION`.
- **A late `RESUME` is a first `RESUME` with nothing left to claim.** A client that attaches for capacity and sends `RESUME` later on the same carrier **MUST NOT** do so: the carrier has already carried another frame, so it attached as capacity (§7.1), and the streams a `RESUME` would have claimed were dropped when it did not. A `RESUME` arriving afterwards is answered as a first one — it fences whatever carrier still holds a stream it names (§7.5), and `RESUMED` carries only what the relay still holds, which after that drop is normally nothing. The client pays twice: every stream it names is absent from `RESUMED` and is reset `INVALID_STREAM`, and the carrier it meant to keep is closed if it held one.
- **`RESUMED` is the answer as sent.** The relay **MUST** list what it still retains when it writes the frame, so a stream its grace window or its budget drops while the handshake is in flight is absent from the answer rather than listed with offsets it will not honour. The client takes the answer as final and applies the absent case above, never a protocol fault.
- **Absent from `RESUMED` means not ended yet, never still running.** `RESUMED` reports the streams the relay holds at the moment it is written, with the end state of those it has already seen. An end that arrives from the origin while the carrier is gone **MAY** be parked in the route rather than processed: it is not in `RESUMED`, and it reaches the client as an ordinary `FIN` immediately after. The client **MUST NOT** treat "absent from `RESUMED`" as "still running", only as "not ended yet".
- **Only the client sends `RESUME`.** `RESUME` is the client's half of the handshake and the relay answers it with `RESUMED`; the relay **MUST NOT** send `RESUME` or initiate the exchange. A client that receives `RESUME` answers `ERROR`/`PROTOCOL_VIOLATION`, because a peer that sends it has the two roles backwards.
- **Only when negotiated.** A `RESUME` on a connection that did not negotiate `stream-resume` is `ERROR`/`PROTOCOL_VIOLATION` (draft 01 §5: a frame type that must be understood is declared in caps).
- **Ids are the session's.** A resumed stream keeps its id. Nothing in the handshake renumbers anything (§8.5).

### 7.5 Fencing

If a carrier the session's streams were on is still alive when `RESUME` names those streams on a new carrier, the relay **MUST** fence it: every stream the `RESUME` moves arrives on the new carrier atomically, and the carrier it came off is closed rather than drained. Fencing is scoped to the carrier a `RESUME` moves streams off, never to every carrier sharing the token. A carrier that attaches with the session's token and sends no `RESUME` is not fenced: it joins the session, the streams on other carriers stay where they are, and that is how capacity is added (§8.4, §16.1).

Closing, not `GOAWAY`, and that is deliberate. Draft 01 §4.7 makes `GOAWAY`'s `last_stream` implicitly reset every id above it — which would reset precisely the streams that have just moved. A fenced carrier therefore ends with a transport close, and the client learns the outcome from `RESUMED` on the new carrier. `GOAWAY` remains the right frame for a carrier that is draining without resumption (§8.6).

A client **MUST NOT** send `RESUME` while the carrier it would move streams off is alive and it only wants capacity: that fences its own live carrier, and the attach it wanted is the same attach with the frame omitted (§7.1).

A close is abrupt, so it may reach the client as a close or as a transport reset, and bytes the fenced carrier had already written may still arrive on it. Neither is an error: a client that has resumed a stream **MUST** close the fenced carrier once `RESUMED` has given the stream a home, discards whatever that carrier carried, and takes the stream's state from `RESUMED` (§7.3). Closing it is not optional: a client that keeps writing to a fenced carrier after the stream has moved is the split-brain write fencing exists to prevent. A client **MUST NOT** treat a reset on a fenced carrier as a session failure, and a relay **MUST NOT** wait for the fenced carrier to drain before it answers.

### 7.6 What the client keeps

A client resumes from its own memory, not from the carrier it lost: the session token from the last `HELLO` response, the id of every stream it still knows, and, per stream, the two offsets it counted itself (§7.2). Those three things are the whole of a resume — there is no fourth — and a client that keeps them anywhere a carrier's death discards has nothing to send.

The token exists only in the relay's `HELLO` response, so a client **MUST** store it as that frame is read. A dying carrier's `HELLO` cannot be consulted afterwards: by the time the client knows the carrier is gone, the frame went with it.

A client **MUST NOT** keep the token it presented. The response that answered it invalidated it (§8.4), so a second presentation is replay and yields a fresh session with no old state; what the client stores is always the token from the most recent `HELLO` response, whichever carrier produced it.

Retained bytes have one lifetime: from the moment a carrier takes them to the moment they cannot be asked for again. A client **MAY** drop everything below an offset a `RESUMED` reports as received, because those bytes are behind the peer, and it **MUST** hold the rest until the stream ends, because nothing else tells it what the relay still needs. Its own retention therefore has no size to tune — it is bounded by the credit the peer granted and by nothing this side chooses (§7.4, §9.3) — and dropping early is `RESET` with `INTERNAL` (§7.4), not a smaller buffer. A stream whose terminal `RESET` the client has observed is not listed in `RESUME` at all (§7.4).

## 8. Session and carriers

### 8.1 The split

A v1 connection is simultaneously an authenticated peer, a stream table, a token, and a pipe. v2 separates the two halves:

| | session | carrier |
|---|---|---|
| identity and auth token | yes | presented on attach, per carrier |
| quota counters | yes, shared | no |
| session token chain | yes, rotated per `HELLO` | carries the exchange |
| retained streams for resumption | yes | no |
| stream id space | yes, session-wide | no |
| `max_streams`, windows, `PING`, lifetime | no | yes, per carrier |

The relay caps how many carriers one session may hold and shares the session's quotas across all of them.

What bounds a stream's rate is also split: a stream's windows, its queue and the scheduler that serves it belongs to the carrier it is pinned to, while what lets it outlive that carrier belongs to the session (§7.5). The consequence is a rule for an implementation rather than for the wire: **when a carrier goes away, everything it was holding is released in the same step** — its queued bytes, the queue room its producers were waiting on, and the credit it never spent. A stream retained for a resume **MUST NOT** be left waiting for room a dead carrier will never give back; it waits for a new carrier, which it takes whole (§9.4).

### 8.2 Carriers

The values, their transports and their frame mapping are in §3.5.1. Two properties matter beyond that table:

- Every carrier has its own `HELLO`, and therefore its own negotiated version, limits and capability list. A session whose carriers negotiate different versions is not a session: the relay **MUST** refuse a carrier that selects a different version from the session's first, and a client **MUST NOT** offer one.
- Every carrier has its own stream-0 channel. `PING`, `PONG` and `GOAWAY` are per carrier, not per session.

### 8.3 Binding

- **A stream is pinned for life.** `CONNECT` is sent on a carrier's control channel and pins the stream to that carrier until the stream ends or is resumed onto another carrier. This is the only way a live stream changes carrier.
- **Frames for a stream on the wrong carrier are refused.** A stream-scoped frame arriving on a carrier the stream is not pinned to is not processed; the stream is `RESET` with `PROTOCOL_VIOLATION`, and the session survives. The relay **MUST** apply this uniformly, `WINDOW` included, so that a stream's flow control cannot be driven from a carrier that is not carrying it.
- **`WINDOW` belongs on the stream's carrier.** Stream-scoped `WINDOW` affects only that carrier's ledger for that stream.
- **Stream-0 frames are carrier-scoped**, except the `HELLO` token exchange, which is what binds a carrier to a session.
- **A carrier the relay never saw a `CONNECT` on knows no streams.** A frame for an id the carrier does not serve is refused the same way as a misbound one.
- **`GOAWAY` drains only its carrier** (§8.6). The session ends when its last carrier closes or its token expires.

### 8.4 Session tokens

- The token is the `session` field of `HELLO`: opaque, at most 16 bytes (§4.1), issued by the relay.
- **Rotation.** Every `HELLO` response issues a fresh token and invalidates the one presented. A token is therefore single-use. That is an obligation on the client as much as a promise by the relay: it **MUST** replace the token it holds with the one in the response, and it **MUST NOT** present the same token twice. A carrier that dies before its `HELLO` is read leaves the client holding the token it presented, which is already dead, and its next attach is a fresh session.
- **Chain.** A client attaches the next carrier with the token from the previous `HELLO`, which is what makes one session span several carriers without a second authentication.
- **Fail closed.** An invalid, expired or replayed token grants no old state. The relay **MUST** start a fresh session and give the client no oracle about which of the three it was: the `HELLO` is well-formed and the absence of resumed streams is the only signal. The client falls back to opening new streams. The shape it sees is not a timeout or a close: the attach succeeds, the `HELLO` is well-formed, the `RESUMED` answering its `RESUME` carries `count = 0`, and every stream it listed is absent and so reset `INVALID_STREAM` (§7.4). Nothing here is carrier- or connection-scoped, and a client that treats the empty `RESUMED` as a fault turns an expiry into an outage.
- **Consumption is atomic.** Two carriers presenting the same token must not both join; the second is a fresh session.
- **A token names a session, never a carrier.** Several carriers may be attached to one session, each joining with the chain's current token. What separates joining a session from recovering streams in it is `RESUME`, not the token (§7.5): a carrier that sends none is adding capacity, and one that sends it is moving streams.
- **Retention is bounded.** The relay keeps retained streams for a configurable grace window with a maximum retained count and byte cap. When a budget is hit the oldest are dropped and, being absent from `RESUMED`, they are reset at the client (§7.4).

### 8.5 Stream ids

- Ids are allocated by the client from one monotonic sequence for the whole session, `1..2^31-1`, and are **never reused** — not across carriers, not after resumption, not after a stream is reset or fully closed. A new carrier continues the sequence above the highest id already used in the session.
- An id is consumed by `CONNECT` whether the stream opens or not (draft 01 §6, unchanged). An id at or below the session's highest used id, on any carrier, is `INVALID_STREAM`.
- There is no id-space reset except by starting a new session.

### 8.6 `GOAWAY`

Draft 01 §4.7 applies, with one scope change: `GOAWAY` drains **the carrier it arrives on**, not the session. Its `last_stream` bounds that carrier's stream service; streams at or below it continue there, and a stream above it is implicitly reset on *that carrier* — the client **MAY** resume it onto another carrier instead of losing it, which is the one place draft 01's "retry on a new connection" becomes "resume on a new carrier". Senders **MUST NOT** open new streams on a carrier after sending or receiving `GOAWAY` on it.

The session ends when its last carrier closes, when it is closed with `ERROR`, or when its token chain lapses without a new attach.

## 9. Flow control in v2

### 9.1 Per carrier

Draft 01 §7's rules apply unchanged, per carrier: two stream windows and two carrier-level windows, all in bytes, `WINDOW` grants credit, and the zero-window probe is still mandatory. A stream's credit belongs to the carrier it is pinned to (§8.3).

A `WINDOW` is an increment to a ledger, not a message an implementation may drop. Credit lost while its carrier is alive is never repaired — no later frame carries it — so the stream it was meant to release stalls for good, and a stalled stream looks exactly like a slow peer. An implementation **MUST NOT** discard credit it has received on a live carrier, however it moves that news around internally. Credit addressed to a carrier that is already gone is a different thing: it is worth nothing, and §9.4 gives the stream the new carrier's windows instead.

### 9.2 Datagrams are outside it

`DATAGRAM` is not charged to any window and never produces `WINDOW` (§5.2). A session's datagram volume is bounded by policy and by the carrier's own congestion control, not by WTP credit.

### 9.3 The session window's ceiling

Draft 01 §7 gives every window one ceiling — "if the sum of a window and its increments would exceed 2^31−1, the receiver MUST `RESET` the stream with `FLOW_CONTROL_ERROR`" — and one remedy, resetting *the stream*. It never says what happens to the connection-level window, because stream 0 is not a stream and cannot be reset. Draft 02 decides:

- **The ceiling is the same.** A `WINDOW` increment that would take the carrier's session-level send window past `2^31−1` is a flow-control error.
- **The remedy is connection-scoped.** Since there is no stream to reset, the receiver **MUST** send `ERROR` with `FLOW_CONTROL_ERROR` and close the carrier. That is draft 01 §4.8's own rule — `ERROR` is for failures that apply to the whole connection — applied to the one ledger that has no stream.
- **What bounds host memory.** Two things together: the receive side only ever grants credit it has chosen to grant, and the ceiling bounds the send side, which is the side a host must buffer for when the application writes ahead of the network. In-flight bytes are therefore at most `2^31−1` in each direction on each carrier, and a session's total is bounded by that multiplied by the relay's carrier cap (§8.1).
- **A resume adds no credit.** Retained-but-unacknowledged bytes are in flight for this bound too (§7.4): a byte a carrier took and the peer has not confirmed stays charged to the window that carried it across a resume, so a resumed stream starts again with the headroom it had and never with a second window behind the first. Retention is a bound on how much may be unacknowledged in flight, and *in flight* does not stop being true because a carrier died, so nothing here grows with the number of times the network failed. The ceiling is the same `2^31−1` per direction per carrier and retention lives inside it, whether the session has resumed once or two hundred times.

This answers getwtp/translator#21. A v1 peer is unaffected in practice — the case needs a peer that grants a session window above 2 GiB — and draft 01's text is unchanged; see §15 for the erratum this implies.

### 9.4 Resumption and credit

Streams resumed onto a new carrier take that carrier's windows, not the old carrier's (§7.4). Retained streams therefore cannot hold credit on a dead carrier. What they do hold is bytes, and the new carrier's window is the whole of the credit that covers them (§7.4): a resume gives a stream a window to resume into, not a window on top of the one it was using.

## 10. Stream lifecycle in v2

Draft 01 §6's state machine stands. v2 adds two things to it.

### 10.1 A stream can change carrier

The `Idle → Opening → Open → HalfClosed… → Closed` machine is per session, not per carrier. A carrier loss does not move a retained stream; `RESUME`/`RESUMED` does, and the stream keeps its state and its id across the move. A stream is `Closed` when it is closed for the session.

### 10.2 `DATA` on a reset stream is a stream fault

getwtp/translator#22 asks whether `DATA` arriving for a stream that was already `RESET` is a connection fault. Read draft 01, and the answer is the other way:

- §4.4 binds the **sender**: "After `RESET`, no further frames may reference that stream id." It states an obligation, not a receiver behaviour.
- §6 says the stream "is closed and silent" — the stream's business is over, and silence is its whole remaining behaviour.
- §2.2 sets the precedent for the receiver: refusing a feature the peer should not have sent is a `RESET` on that stream and "must never kill a session".
- Appendix B lists "`DATA` after `RESET` is a violation" beside "a `WINDOW` for a closed stream is ignored, not an error" — the document is describing per-frame tolerance toward closed ids, not connection faults.

And the practical reason agrees with the text. The two directions are independent: a side may legitimately reset a stream while the peer's `DATA` is already in flight, and that `DATA` arrives after the `RESET` with no fault by the peer at all. A connection fault would therefore kill connections on an ordinary cancel.

So: **`DATA` or `FIN` on a stream that is already reset, or otherwise closed to that sender, is a stream fault.** The receiver **MUST** discard the bytes, **MUST** return any window credit it consumed on arrival (a byte charged to the ledger on arrival and then discarded must be given back, or the peer's window never refills, draft 01 §7), **MUST NOT** treat it as a connection fault, and **MUST NOT** answer with a second `RESET` on that id — §4.4 forbids that as much for the receiver as for the sender, so the stream stays silent. It **MAY** count the event. The same applies to `FIN` and, symmetrically, to a second `RESET`.

`PROTOCOL_VIOLATION` remains correct where a *live* stream is sent the wrong kind of data (§6.5), because there the stream still exists to be reset.

## 11. Limits and defaults

Draft 01 §12's table applies unchanged, except for these rows:

| name | v1 | v2 | notes |
|---|---|---|---|
| `max_datagram` | 0 (reserved) | 1200 | Payload bytes, not frame bytes. `0` means no datagrams. Each side advertises what it will accept. |
| `max_streams` | 256 | 256 | Per carrier in v2, not per session. |
| `init_stream_window` | 262144 | 262144 | Per carrier. |
| `init_session_window` | 8388608 | 8388608 | Per carrier. |
| `max_frame` | 65536 | 65536 | Unchanged; `DATAGRAM` frames are capped by `max_datagram` as well. |

All remain negotiable in `HELLO`, the effective value is the minimum of the two sides' for that carrier, and a peer **MUST NOT** unilaterally exceed it.

### 11.1 Effective datagram size

A sender's usable datagram payload on a carrier is

```
min(peer_max_datagram, carrier_datagram_limit - frame_overhead(stream))
```

where `frame_overhead` is the encoded header — 2 bytes of type and flags, the `varint` stream id, and the `varint` length, so at least 4 bytes and up to 12 for a large id and payload. A sender **MUST** compute this over the encoded frame and drop a datagram that would not fit, because a transport that fragments it for us would deliver something the protocol never agreed to. A zero-length datagram needs 4 header bytes (stream 0 is not a legal association id), so it always fits.

The 1200 default and a carrier's real limit can differ; that difference is documented and negotiated, never worked around by splitting.

## 12. Interop

| client | server | version selected | caps encoding | `DATAGRAM` / `proto = 2` | `RESUME` |
|---|---|---|---|---|---|
| v1 | v1 | 1 | v1 | refused: `RESET`/`BLOCKED_BY_POLICY`, connection alive | unknown frame, ignored |
| v1 | v2 | 1 | client v1, server v1 | same as above | unknown frame, ignored |
| v2 | v1 | 1 | client v1, server v1 | same as above | not sent |
| v2 | v2, `ws` only | 2 | client v1 on its offer, server v2 | refused: `RESET`/`BLOCKED_BY_POLICY`, session alive | available if both advertise |
| v2 | v2, WebTransport | 2 | as above | available if both advertise and `max_datagram > 0` | available if both advertise |

A v2 endpoint **MUST NOT** send a v2-only frame to a peer that selected version 1, and **MUST NOT** treat an unknown frame type as an error. Because `RESUME` and `RESUMED` sit above `0x0e`, a version-1 peer treats them as frame types it does not know and ignores them; `DATAGRAM` is the one frame id v1 does know, and it refuses that one by `RESET` as draft 01 §2.2 requires. Either way, a v2 feature offered to a v1 peer costs one stream at most, never the connection.

## 13. Security considerations

Draft 01 §14 applies. The v2 additions:

- **Amplification.** A UDP association is a reflector if a relay forwards to a destination that answers a spoofed source. v2 requires a *connected* socket per association (§6.1), an egress address check before it is opened (§6.3), the UDP port policy, and per-stream and per-session datagram rate and burst caps. Inbound overload is dropped; a flooding peer has its association `RESET` with `THROTTLED` and a retry hint.
- **Datagrams are unauthenticated inside the carrier.** WTP adds no integrity of its own to `DATAGRAM`; it inherits the carrier's. On WebTransport that is QUIC's; that is the only carrier where datagrams are legal (§5.3).
- **Token replay.** Tokens are single-use, short-lived, bound to the identity, and consumed atomically (§8.4). Replay yields a fresh session, never old state, and never an error that distinguishes replay from expiry.
- **Fencing.** A resumed session must not allow two carriers to write one stream. The old carrier is closed, not drained (§7.5), and streams move atomically.
- **Retention is a memory surface.** The replay buffer and the retained stream table are bounded by flow-control credit, a stream count, a byte cap and a time window (§8.4). Hitting a budget drops the oldest, it never grows.
- **Path asymmetry.** Several carriers mean the relay holds more state per identity than one connection did. The carrier cap per session is what bounds it.
- **Destination names.** A relay deployed for the public must be able to refuse a destination it was not asked to serve, and that is policy rather than wire: no new frame, no new code, and the refusal is `RESET`/`BLOCKED_BY_POLICY` on that stream (§6.4). A relay **MAY** hold an allowlist and a denylist of destination names.

  - **Matching.** An entry matches a name when it is a suffix of it on a label boundary: `example.com` admits `example.com` and `sub.example.com` and never `notexample.com`. Matching is case-insensitive and one trailing dot is tolerated on either side. An entry written `*.example.com` admits names with at least one label in front and never `example.com` itself.
  - **The denylist wins.** A destination on both lists is refused, so a name an operator blocked cannot be reached by also being allowed.
  - **Judged on the name as asked**, before it is resolved and before any socket exists, and whether or not the `CONNECT` carries an `ip` option: the option chooses the address for a name this policy admitted, and is never a destination of its own. An allowlist admits only the names it matches, so a `CONNECT` that names an address literal is refused while one is configured.
  - **No allowlist is an open proxy.** Without one the relay carries any public host on an allowed port, which is what a demo runs and what an operator who forgot the flag has. A relay deployed to serve the public **SHOULD** run with an allowlist, and **SHOULD** say at startup which posture it took.
  - **Publication.** A relay deployed to serve strangers **SHOULD** publish the policy it enforces — the ports, the destination names, the caps, the retention and whether it logs refused destinations — where anyone can fetch it without an account, at `GET /policy` on a listener of its own. The surface and the schema are specified in [design/009-policy-card.md](../design/009-policy-card.md). It is not a wire surface: no frame, capability, error code or vector is involved, and a client never depends on it.

## 14. Vectors to add

Values land in `spec/vectors.json` in the same change as the two decoders, never before. The set this draft requires:

| name | what it pins |
|---|---|
| `hello-v2` | version 2, `max_datagram = 1200`, empty session and token, default limits, empty caps |
| `caps-v2-flags` | the §3.2 example: one plain entry and one `required` entry, exact bytes |
| `caps-v2-unknown-required` | a caps list with an unknown id and `required` set — the `ERROR`/`NO_COMMON_CAPABILITY` case |
| `caps-v1-downgrade` | a v2 client's offer with the version-1 caps encoding, decodable by the v1 decoder |
| `datagram` | `07 00 05 02 68 69` and a zero-length datagram |
| `connect-udp-ip6` | `proto = 2` carrying a 16-byte `ip` option, all 16 bytes intact |
| `resume-empty` | `RESUME` with `count = 0` |
| `resume-two-streams` | the §7.2 example below, both frames |
| `resume-impossible-offset` | a `recv_offset` above the sender's `sent_offset` — the rejection case |

The §7.2 example, for reference: two entries, stream 3 with 100 received and 200 sent and `FIN` received, and stream 5 reset with `DEST_UNREACHABLE` and no bytes:

```
0f 00 00 0e   RESUME, stream 0, 14 bytes
02            count = 2
03 64 c8 01 01 00 00      stream 3, recv 100, sent 200, flags 0x01, code 0
05 00 00 04 01 02         stream 5, recv 0, sent 0, flags 0x04, code 0x0201
```

## 15. Open at freeze

Every question this draft had to answer, with the answer it chose. Anything a reader disagrees with should be settled here, before the vectors and the decoders land.

**Decided here, because the plan did not:**

1. **Which caps encoding a `HELLO` uses** (§3.4). Keyed on the version the frame settles, so a client's version-offering `HELLO` is always v1-encoded and a v1 peer never sees the v2 encoding. A client never needs `required` in its own offer: the set it checks is the server's, and that is always v2-encoded.
2. **Draft 01 §13.1 prints a caps TLV no v1 peer implements** — `id:u16` with a flags byte, where both implementations use `id:u8` and no flags. §3.1 states the v1 wire as it is and §3.2 adds the flag in v2. Draft 01 needs an erratum on that one line; its wire is not changed by this draft. (getwtp/wayfarer#34 is a documentation problem, not a code change.)
3. **Session-window ceiling** (§9.3): the same `2^31−1` as a stream, with `ERROR`/`FLOW_CONTROL_ERROR` as the remedy because stream 0 cannot be reset. Answers getwtp/translator#21.
4. **`DATA` on a reset stream is a stream fault** (§10.2): discard, credit back, no second `RESET`, never a connection fault. This is the reading draft 01 §6 and §2.2 support, and the one the RESET race requires. It answers getwtp/translator#22 with "stream fault", against that issue's title.
5. **One entry layout for `RESUME` and `RESUMED`**, carrying both offsets, the FIN bits, the reset bit and the reset code (§7.2), so a reset during the gap keeps its code.
6. **A stream absent from `RESUMED` is reset locally with `INVALID_STREAM`**, and may be retried with a new id (§7.4). No new error code.
7. **A stream that ended during the gap is listed, not omitted** (§7.4), so an eviction and an ended stream are distinguishable.
8. **Fencing closes the old carrier rather than sending `GOAWAY`** (§7.5), because `GOAWAY`'s implicit reset of ids above `last_stream` would reset the streams that just moved.
9. **Carrier value `4` is the datagram channel of the same WebTransport carrier and requires `3`** (§3.5.1); a `4` without a `3` is ignored.
10. **Session-scoped capability values must agree on every carrier** (§3.5); a contradicting carrier fails its own handshake and the session survives.
11. **A zero-length datagram is legal** and must not be dropped (§5.1).
12. **Refusal precedence for `DATAGRAM`** (§5.3): carrier capability first (`BLOCKED_BY_POLICY`), then stream type (`PROTOCOL_VIOLATION`).
13. **Retransmission after resume runs on the new carrier's windows**, and those windows are the whole of a stream's credit: retained bytes are charged to them, so a resume never adds one. A stream whose bytes are no longer in the replay buffer, or which retains more than the window it is resuming into, is reset with `INTERNAL` (§7.4).
14. **A missing `RESUME` on a promised session drops the retained streams rather than erroring** (§7.1).
15. **`stream-resume` takes cap id `0x0007`**, and `RESUME`/`RESUMED` take `0x0f`/`0x10` (§3.5, §4).

**Not decided here, deliberately:**

- **The value of `session-resume` is empty.** Whether the grace window, token lifetime or a retained-stream count should be advertised on the wire (a candidate: `grace_ms:varint`) is left to whoever measures it; today a client discovers expiry by trying to resume.
- **Whether "did not survive resume" deserves its own error code** instead of reusing `INVALID_STREAM`. The registry has no such code and adding one is a spec change with vectors, not a docs decision.
- **Whether the weight scheduler covers datagram associations** as well as reliable streams. `CONNECT proto = 2` accepts `weight` and `parent`, but scheduling datagrams against a round-robin of streams is a design question for A4, not a wire question.
- **The carrier cap per session, the UDP port allowlist, the datagram rate limits and the retention budgets.** All policy, all configurable, none negotiated.
- **What happens at stream-id exhaustion** (`2^31−1` ids spent). Not reachable in practice, not addressed.
- **Whether draft 01 §4.4's "no further frames may reference that stream id" should also gain the exception §10.2 makes for in-flight `DATA`**, in an erratum. This draft states the receiver's behaviour; it does not edit v1's text.

The two defaults that were waiting on measurement — carrier binding and the
WebTransport carrier's stream shape — are set in §16.

## 16. Defaults fixed by measurement

A6 measured the two things this draft left to numbers rather than to taste:
what one stalled stream costs its neighbours on a shared carrier, and what a
second carrier recovers. Method and raw output live in
[`bench/README.md`](../../bench/README.md) and `.github/workflows/bench.yml`.
The table below is CI run
[50357475813](https://github.com/getwtp/wayfarer/actions/runs/50357475813) on
2026-12-18, `.github/workflows/bench.yml` on the `posthouse` `v0.1.6` pin,
GitHub's `ubuntu-26.04` image, an AMD EPYC 7763 64-Core, Node 22.24.0: 64
streams × 256 KiB, 1% loss, 40 ms RTT, one stream reading 8 KiB and then
stopping, **9 trials per configuration**, every response checked byte for byte.

| 64 × 256 KiB, 1% loss, 40 ms RTT | Node reference | Rust relay (`posthouse` `v0.1.6`) |
|---|---|---|
| one carrier, no stalled stream | 24.73 s [22.06..26.22] | 24.42 s [23.48..27.90] |
| one carrier, one stalled stream | 25.10 s [22.14..27.87] | 23.06 s [21.32..26.07] |
| two carriers, one stalled stream | 12.38 s [11.86..13.33] (**2.03×**) | 12.60 s [11.29..15.12] (**1.83×**) |
| stalled stream alone on its own carrier | 23.95 s [23.15..26.67] | 23.77 s [20.33..25.12] |

The rows are medians with their whole trial range beside them, and the spread on
this host is wider than the differences between the rows the measurement is used
to argue about: an unstalled row's own range is 4.4 s wide against a 1.4 s gap
between the two medians the stall is read as. A point figure here would be false
precision. The carrier ratio in brackets is the bench's own, the stalled
one-carrier median over the two-carrier median. Every second in this table, and
every MiB/s in the project [`README.md`](../../README.md), is a property of that
host: a different runner moves it by tens of percent, and no cell here is
comparable with a cell from an earlier run on a different one. What carries
across a runner is the ratio between rows measured on one machine in one window,
and that is the only thing this section rests on.

### 16.1 Binding: a stream is pinned, and capacity comes from attaching carriers

- **A stream stays pinned to the carrier that carried its `CONNECT` for life**
  (§8.3). A relay **MUST NOT** move a live stream between carriers outside
  `RESUME`/`RESUMED`; a client that wants more capacity attaches a second carrier
  with the token, sending no `RESUME` (§7.5), and opens new streams on it.
- **Why.** **No coupling between streams on one carrier is measurable at this
  trial count**, and this section asserts no mechanism for the difference it
  does see. At 9 trials per configuration the Node reference moves **+1.5%**
  behind the stall (24730 → 25102 ms) and `posthouse` moves **−5.6%**
  (24417 → 23061 ms): the two relays disagree on the sign, and every pair of
  ranges overlaps — an unstalled row's own range is 4.4 s wide against the 1.4 s
  gap between the medians. That is what 3 trials could not show. **The 3-trial
  run before this one published +16.1% for `posthouse`, and this section carried
  it as unmeasured rather than as a cost; the retraction stands in the record
  here because the figure was published.** Its stalled median, 25140 ms, sits
  inside both nine-trial ranges, so it was a window and not a measurement of
  coupling. What the rows do support, far outside any of that spread, is what a
  second carrier buys: it cuts the other 63 streams' completion time to about
  half on both relays — 24417 → 12599 ms on `posthouse` (**1.94×**) and
  24730 → 12384 ms on the Node reference (**2.00×**), both against the unstalled
  one-carrier row, where the ratio in the table's brackets divides by the
  *stalled* row instead (1.83× and 2.03×) — and the isolated control — the
  stalled stream alone on one carrier — finishes at the one-carrier time, which
  is what says the gain is a second congestion window and not stall immunity. What
  bounds a stall on the wire is per-stream flow control: an unread stream can
  hold one 256 KiB stream window, 3% of the 8 MiB session window, and nothing
  else (§11). Capacity comes from attaching, not from moving a stream, and that
  is what this binding rests on.
- **What this is not.** It is not a promise that every client uses two carriers.
  The default is one carrier; a second is the client's choice, and the relay only
  has to police the carrier cap (§8.1).

### 16.2 WebTransport: one QUIC stream per WTP stream, always on

- The `webtransport` carrier (value 3) **always** carries each WTP stream on its
  own QUIC stream, with its own writer; sharing one QUIC stream between WTP
  streams is not a v2 mode.
- **Why.** A2's gate moves 15 × 1 MiB beside a stalled stream through 5% datagram
  loss: every neighbour completes and the stalled stream moves none of its last
  MiB. On the CI bench host, in a run of its own — 50353251425, median of 3
  trials, not re-measured at nine, so this row's trial count is not the table's
  above — 32 streams × 256 KiB through 5% datagram loss completes in 2.51 s
  `[2.26..2.78]` with no stall and 2.67 s `[2.56..2.82]` with one stream
  stalled, every moving stream byte-exact: +6.4%, the other direction from the
  −2.0% this bench gave on the 2026-12-16 host, and the trial ranges overlap, so
  three trials do not resolve it — the stall cost of the per-stream layout at
  this concurrency is unmeasured, not zero. A shared QUIC stream would put every
  neighbour behind one stalled stream's data in the transport, which is the
  head-of-line blocking §3.5.1 exists to remove.
- **What it costs in relay memory.** On one device (DESKTOP-OKF8SI2, Windows 11,
  Node 24), 32 streams × 256 KiB through 5% datagram loss peaks at 24.7–25.7 MiB
  of relay working set for 0, 1, 2, 4, 8 and 16 stalled streams, 3 trials per row,
  the relay a fresh process per trial and its idle baseline 8–9.5 MiB, every
  moving stream byte-exact. **A stalled stream costs no measurable relay memory
  at this concurrency.** The "about 30 MiB per stalled stream" this section first
  carried (32.2 MiB against 61.8 MiB) was the bench: it started one relay before
  every row and read that process's lifetime peak, so each row inherited the
  high-water mark of the rows before it (`wayfarer#87`). Windows working-set
  numbers, comparable only with each other. The figure to watch if `max_streams`
  or the per-stream queues grow is this peak, not a per-stall cost.
- **One memory question this opened, and the answer.** Reusing one relay for
  back-to-back 32-stream runs ratchets its working set ~9.5 MiB per run — the
  same with 0 or 1 stalled streams, still climbing at 15 runs (151.7 MiB) and
  released to 11.5 MiB within ~20 s of idling. That was reproducible, not a
  single observation: eight runs of 32 × 256 KiB moved live and commit 11.52 →
  82.02 MiB in lockstep, and the curve held its slope over 100 churn rounds of
  32 × 32 KiB. It was state held past carrier close, not the heap: the teardown
  awaited the control stream's `FIN`, so a closed WebTransport carrier stayed
  resident with its replay ledgers, frame pool and per-stream buffers until the
  negotiated QUIC idle timeout, and the per-address carrier permit was held for
  the same window — at the default `max_connections_per_ip = 32`, round 33 of a
  churn loop was refused. `getwtp/posthouse#7` (`dd1e1a4d`) bounds that
  teardown at 2 × `CLOSE_GRACE` = 300 ms, which is only the vanished peer's
  charge: one that acknowledges still finishes inside the grace it always had.
  The same commit drops the ledgers before the transport teardown and leaves
  the 8-run curve at 0.23–0.29 MiB live, with all 100 churn rounds complete at
  default policy. A real browser host now moves 16.00 MiB byte-identical over
  65 QUIC streams, its `handshake carrier=3 offered_carriers=[1, 3, 4]`
  answered with `caps=[1, 3, 4]` as three one-byte entries and no
  `PROTOCOL_VIOLATION`. Reachable memory then scales with live carriers and
  `max_connections_per_ip`, not with `idle_timeout`; it is not constant. The
  300 ms bound is a property of the code and holds anywhere; every MiB here is
  one device, Windows 11, one process.
- **What it costs.** One QUIC stream per WTP stream, bounded by `max_streams`
  (§11), plus one writer task per stream. Both are already inside the bounded
  memory table.

### 16.3 One limit this measurement found, and one it caused

These are recorded because a reader of the numbers needs to know what they rest
on; neither changes a wire rule.

1. **The WebTransport carrier was closed as idle while it was writing.** The
   connection idle timeout was reset by inbound frames only, so a carrier
   draining a slow origin into a peer that had already granted every byte of
   credit it would grant was reaped after one idle period and the transfer died
   mid-stream. Draft 01 §12 defines that timer as "no frames at all"; the relay
   now counts the frames it writes — control, stream control, data and datagrams
   — as activity too, and a genuinely stuck carrier is still reaped (measured at
   ~1.2 s against a 1 s timeout, unchanged). Fixed in `wayfarer#83`; the A2 gate
   now moves 16 MiB of total in-flight data through the 8 MiB window instead of
   exactly one window, so a carrier that never returned session credit could not
   pass it.

   **The "8 MiB in flight" figure this section first carried was not a
   measurement.** It was 32 × 256 KiB, derived from a bench that read its timing
   with `/ms=(\d+)/` and so reported `streams=64` as milliseconds; the state
   observed in the failing run was 48 KiB per stream. No reader should inherit an
   8 MiB ceiling: the session ledger is replenished correctly, and 16 MiB of
   total in-flight data through the 8 MiB window completes byte-identically in
   every shape measured — 64 × 256 KiB, 16 × 1 MiB with one stalled, 1 × 16 MiB,
   3 × 4 MiB and 2 × 8 MiB — on both the Rust and the browser client.
2. **The Windows figures this section first carried were the bench, not the
   relay.** `bench/coupling.mjs` and the Rust relay's `test/soak.mjs` asked Windows for the
   relay's resident bytes with a synchronous PowerShell spawn every 500 ms,
   inside the process that is also the client and the emulated link. Same relay,
   same configuration: 84 s sampled that way against 36 s not sampled, while the
   Node reference's unsampled run took 36 s. A spawn also outlived the soak's own
   2 s frame deadline while the client was blocked in it, which read as a relay
   unable to complete 100 concurrent streams. Re-measured with a sampler that
   does not block the event loop, on the same device (`wayfarer#81`), `posthouse`
   carries the §16 table's four 64-stream configurations in 34.57 s, 31.76 s,
   17.25 s and 34.80 s — the isolated-carrier one included, every response
   byte-identical — and moves 100 concurrent streams in 2.91 s, with the soak's
   1 GiB byte-identical in 4.72 s and peak relay RSS 16.1 MiB when the sampler is
   asked for explicitly. It is not slower on Windows: over 128 MiB per trial it
   measures 265 MiB/s against the Node reference's 208 MiB/s, and 630 against 186
   MiB per relay-CPU-second. The published numbers remain the Linux host's.

   **What that exit was.** `0xFFFFFFFF` is Windows' `TerminateProcess(-1)`: a
   process killed from outside, with no stderr and no Windows Error Reporting
   entry, not a Rust panic (101), an `abort` (3), a stack overflow
   (`0xC00000FD`) or an access violation (`0xC0000005`). It did not reproduce in
   13 isolated-carrier runs on the device, and the relay has no exit of its own.
   What remains is attribution: a relay that dies without being asked now fails
   the run with its configuration, trial and exit code, so this class can never
   again be reported as an opaque exit.
