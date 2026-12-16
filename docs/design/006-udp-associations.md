# 006 — UDP associations and datagrams

Draft 02 gives v2 real UDP: `CONNECT proto = 2` opens one connected association
per stream (§6), `DATAGRAM` (`0x07`) carries exactly one datagram per frame with
no fragmentation, retransmission, ordering or window accounting (§5), and all of
it is legal only on a carrier with an unreliable datagram channel — which in v2
means the WebTransport connection (§3.5.1 value `4`, §5.3). This is what A3
implemented in `posthouse`, what the gate measured, and where the browser stops.

## What the relay does

| Piece | Where | What it decides |
|---|---|---|
| The datagram channel | `carrier/link/wt/tasks.rs::datagram_reader` | Every QUIC datagram is one whole `DATAGRAM` frame; it becomes an `Inbound::Datagram` and waits for nothing. |
| The verbs | `carrier/link/mod.rs` | `datagram_limit()` (the transport's real payload) and `write_datagram()`. A `ws` link answers `None` and refuses to write: a WebSocket retransmits everything, so a datagram on it would be a lie. |
| The advertisement | `negotiate::Caps` | `carrier = 4` and a non-zero `max_datagram` only when the endpoint really serves datagrams; `datagram-reliability` only on the carrier that really carries them. |
| `CONNECT proto = 2` | `carrier/frames.rs::on_connect` | The §6.4 order — version, carrier, UDP port policy, then the same `ip`/resolved-address gate a TCP dial gets — and then one association. |
| The association | `udp.rs` | One connected `UdpSocket` to one destination, both directions, the idle timeout. |
| The caps | `rate.rs`, `session.rs` | Per-association and per-session inbound buckets, an outbound bucket, the association cap. |
| Stream discipline | `carrier/frames.rs` | `DATA` on an association and `DATAGRAM` on a TCP stream are `RESET`/`PROTOCOL_VIOLATION` on that stream; a `WINDOW` for an association is ignored; a datagram for an id nobody has is dropped. |

Two details are load-bearing.

**The socket is connected.** That is §6.1's "no unconnected listener, no
`sendto` to arbitrary addresses" enforced by the kernel rather than by a check:
anything that is not the dialled destination is dropped before the relay sees it,
so an association cannot be used as a reflector even if a spoofed source reaches
it.

**Nothing is queued.** A datagram from the client goes to the socket in the
association's own task; a reply goes back through `CarrierMsg::Datagram` and is
written by the carrier immediately. There is no scheduler entry, no window, no
retry. What bounds the path is policy: the buckets in `rate.rs` and the cap on how
many associations a session may hold. Inbound overload is dropped where it
arrives — the datagram never enters a queue — and a peer that keeps going past
its rate loses the association (`RESET`/`THROTTLED`, `retry-after=1`), not the
session.

## Effective datagram size

§11.1's rule is implemented literally on both sides:

```
usable = min(peer_max_datagram, carrier_payload - header)
header = 2 + varint(stream) + varint(payload length)     // 4..12 bytes
```

The relay advertises `min(policy 1200, carrier payload - 12)` in `HELLO`, so a
payload it accepts always fits the widest header; the sender (the test client, its
`datagram_max()`) computes the same figure per association id and drops what does
not fit. A peer that ignores it loses the datagram at the relay, silently: an
oversize datagram is never split and never an error.

## The gate, and its numbers

`node test/datagram.mjs` in [getwtp/posthouse](https://github.com/getwtp/posthouse) — 12 checks, `posthouse-wt-client` speaking the wire,
a Node UDP echo origin as the peer, and `test/loss.mjs` (now with reordering) as
the path:

| Check | Measurement |
|---|---|
| Boundary-exact echo | 300 datagrams of 0..1024 bytes: 300/300 identical, 43 of them zero-length (§5.1) |
| Lossless | 200 × 32 bytes: 200/200 back |
| Loss and reorder | 5% drop, 30% reorder, 34 packets dropped, 164 reordered: 0 boundary errors, no `RESET`, no `ERROR`, association alive |
| Oversize, sender side | `max_datagram = 64`, ten 100-byte datagrams: the client dropped all ten, nothing came back |
| Oversize, receiver side | the same ten sent anyway: the relay dropped all ten, no reset, association still usable |
| v1 and ws | `proto = 2` and `DATAGRAM` each `RESET`/`0x0104`, TCP on the same session still echoes |
| Flood | 50/s cap: 8 lawful datagrams, then 600 back to back → `RESET`/`0x0103` with `retry-after=1`, and a fresh association on the same session still works |
| Association cap | `max_udp = 2`: the third association → `RESET`/`0x0103` `retry-after=1` |
| UDP port policy | `udp_ports = 443`, origin on an ephemeral port → `RESET`/`0x0104` `udp port NNNN` |
| Idle | `udp-idle-ms = 200`, 900 ms of silence → `RESET`/`0x0203` |
| Wrong frame kinds | `DATA` on an association and `DATAGRAM` on a TCP stream → `0x0001` each, session alive |

That repository's `test/webtransport.mjs` still passes 5/5, and its carrier assertion now
expects `[1, 3, 4]` for a v2 peer.

## Where the browser stops, with evidence

The browser client cannot carry a datagram today, and this milestone does not
pretend otherwise. The pinned core (`wtp` v1.5.1, `browser/wtp.wasm`) exposes
exactly:

```
waf_alloc waf_client_free waf_client_new waf_closed_pending waf_dealloc waf_fin
waf_last_error waf_on_bytes waf_open waf_peer_error waf_pending_output_len
waf_poll waf_read waf_readable_pending waf_ready waf_reset waf_resolve
waf_resolved_len waf_resolved_pending waf_take_closed waf_take_output
waf_take_resolved waf_write
```

There is no `sendto`/`recvfrom`-shaped export at all, and `waf_open` takes
`(handle, host, host_len, port)` — no `proto` — so a host cannot even ask for a UDP
association. The core's own inbound path refuses a `DATAGRAM` it does receive:

```rust
frame::DATAGRAM => {
    // §5.3: a datagram where it is not legal is refused exactly as v1 refuses it
    self.refuse_stream(f.stream, code::BLOCKED_BY_POLICY);
    Ok(())
}
```

(`getwtp/translator` v1.5.1, `src/client/inbound.rs`.) `browser/wt.js` has no
datagram reader either: it holds the control stream and one stream per WTP stream.

So the browser capability stays **off**. What a host needs, additively, in the
crate — the plan's own words are `SOCK_DGRAM`, `sendto`, `recvfrom`:

- `waf_open` gaining a `proto` (or a `waf_open_udp` beside it), so a host can ask
  for an association;
- `waf_send_datagram(handle, stream, ptr, len)` and a
  `waf_recv_datagram(handle, stream, ptr, len)` / `waf_datagram_pending(handle)`
  pair, because a datagram is not a byte stream and `waf_read` cannot express a
  boundary;
- the client core surfacing `DATAGRAM` for a live association instead of refusing
  it, and offering `carrier = 4` + `datagram-reliability` (the same gap
  `docs/design/005-webtransport-carrier.md` describes for `carrier = 3`, which the
  host papers over today).

Until a translator release carries that, a browser attach cannot use `proto = 2`:
the relay will refuse it (`0x0104`) exactly as it refuses any carrier without a
datagram channel, which is the honest outcome rather than a capability advertised
and unimplemented.
