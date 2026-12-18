# Interop matrix

A6's gate is: **Rust↔Node interop passes on shared vectors and real transfers.**
This page is that sentence, cell by cell, with what proves each one. The cells
are executed by [`interop/matrix.mjs`](../interop/matrix.mjs) in the `interop` CI
job on every push and pull request, against `getwtp/posthouse` checked out at the
pinned tag. A cell that cannot be exercised yet is listed as a gap with its owner,
never as "untested".

Two axes are crossed:

- **Carrier**: the WebSocket carrier (both relays) and the WebTransport carrier
  (`posthouse` only — the Node reference has no QUIC stack and does not advertise
  `carrier = 3`).
- **Peer version**: a client offering version 1 and a client offering version 2,
  against a relay configured as a v1 peer and one that speaks v2.
- **Feature**: downgrade, session resume, stream resume, datagrams, UDP
  `CONNECT proto = 2`, priorities/`parent`, and the flow-control ceiling.

Every cell is a real transfer or a real refusal over a real socket. Where a
feature must be refused (datagrams and UDP associations on a WebSocket carrier,
a v2-only feature offered to a v1 peer) the cell checks the `RESET` code *and*
that the session still carries a stream afterwards, because draft 02 §2.4 and
§5.3 make a refusal a stream event, never a connection event.

A v1 peer over WebTransport is not a cell: carrier value `3` does not exist in
version 1, so a v1 peer is never told the transport exists (`ws/v1-to-v2` below
asserts the v1 `HELLO` answer advertises `ws` and nothing else), and a v1
`HELLO` cannot select a carrier v1 never defined.

## Cells

`ok` means the cell ran and its assertions held. "Node" is `relay/src`, the
readable reference implementation; "Rust" is `posthouse`.

| Cell | Carrier | Peers | Feature | What proves it |
|---|---|---|---|---|
| `ws/v1-to-v2/downgrade` | WebSocket | v1 client → Node v2 relay | downgrade | Version 1 settles, the answer is v1 caps with no token, and 64 KiB is echoed byte-identically. |
| `ws/v1-to-v2/downgrade-rust` | WebSocket | v1 client → Rust v2 relay | downgrade | The same 64 KiB transfer against `posthouse`; the settled version is 1, so no v2-only frame is written. |
| `ws/v2-to-v1/downgrade` | WebSocket | v2 client → Node v1 relay | downgrade | A v2 offer against a relay configured as a v1 peer settles version 1, carries no token and moves real bytes. |
| `ws/v1-to-v1/baseline` | WebSocket | v1 client → Node v1 relay | downgrade | 64 KiB byte-identical: the v1 contract still holds before any v2 path is considered. |
| `ws/v2-to-v2/session-resume` | WebSocket | v2 client → Node v2 relay | session resume | A 16-byte token is issued, a second carrier attaches with it, the token rotates, and 64 KiB moves on the second carrier byte-identically. |
| `ws/v2-to-v2/session-resume-rust` | WebSocket | v2 client → Rust v2 relay | session resume | The same token chain and 64 KiB transfer against `posthouse`. |
| `ws/v2-to-v2/stream-resume` | WebSocket | v2 client → Node v2 relay | stream resume | 96 KiB is received, the carrier is terminated mid-transfer (no close frame), a new carrier attaches with the token and sends `RESUME`; `RESUMED` names the stream, the client retransmits only above the relay's offset, and all 160 KiB arrive exactly once. |
| `ws/v2-to-v2/stream-resume-rust` | WebSocket | v2 client → Rust v2 relay | stream resume | The same mid-transfer drop and byte-identical finish against `posthouse`, driven by the Node client — the cross-implementation half of the gate. |
| `ws/v2-to-v2/datagrams-refused` | WebSocket | v2 client → Node v2 relay | datagrams | `DATAGRAM` on a `ws` carrier is `RESET`/`BLOCKED_BY_POLICY`; a `PING` is still answered. |
| `ws/v2-to-v2/datagrams-refused-rust` | WebSocket | v2 client → Rust v2 relay | datagrams | The same refusal and the same surviving session on `posthouse`. |
| `ws/v1-to-v2/datagrams-refused` | WebSocket | v1 client → Node v2 relay | datagrams | A v1 peer knows frame `0x07` and must refuse it by `RESET`; the session survives. |
| `ws/v2-to-v2/udp-connect-refused` | WebSocket | v2 client → Node v2 relay | UDP `CONNECT proto = 2` | The association is `RESET`/`BLOCKED_BY_POLICY` and a TCP stream on the same carrier still echoes. |
| `ws/v2-to-v2/udp-connect-refused-rust` | WebSocket | v2 client → Rust v2 relay | UDP `CONNECT proto = 2` | The same refusal on `posthouse`. |
| `ws/v1-to-v2/udp-connect-refused` | WebSocket | v1 client → Node v2 relay | UDP `CONNECT proto = 2` | A v1 peer's `proto = 2` is refused without killing the connection. |
| `ws/v2-to-v2/priorities` | WebSocket | v2 client → Node v2 relay | priorities/`parent` | `priority = 1` is advertised; a child stream is *not* served while a live parent still has queued bytes, and is served once the parent drains. |
| `ws/v2-to-v2/priorities-rust` | WebSocket | v2 client → Rust v2 relay | priorities/`parent` | The same advertisement and parent ordering on `posthouse`. |
| `ws/v2-to-v2/window-ceiling` | WebSocket | v2 client → Node v2 relay **and** Rust v2 relay | flow-control ceiling | The same `WINDOW` of +0xffffffff is refused by both relays with the same code, `RESET`/`FLOW_CONTROL_ERROR`, with no `ERROR` frame: one regression answers with the two relays' codes compared to each other, so a relay that accepts the grant or makes the carrier its casualty fails the cell. Then a grant one window-start lower — exactly 2^31−1 — is credit on both, and bytes past the start window arrive on nothing else. |
| `wt/v2-to-v2/transfer` | WebTransport | v2 client → Rust v2 relay | transport + transfer | Two QUIC streams × 128 KiB over the control-stream/stream-per-stream carrier come back byte-identical. |
| `wt/v2-to-v2/udp-connect` | WebTransport | v2 client → Rust v2 relay | UDP `CONNECT proto = 2` | A connected association opens, the client reports no refusal, and the session is still serving. |
| `wt/v2-to-v2/datagrams` | WebTransport | v2 client → Rust v2 relay | datagrams | `carrier = 4` and `max_datagram = 1200` are advertised; 8 datagrams cross both ways with every reply boundary-exact and none corrupt. |
| `wt/v2-to-v2/stream-resume` | WebTransport | v2 client → Rust v2 relay | stream resume | 128 KiB is sent and echoed, the QUIC carrier is closed mid-flight, a second carrier attaches with the session token and sends `RESUME`; the client retransmits only above the relay's reported offset and all 256 KiB finish byte-identically. |
| `wt/v2-to-v2/session-resume` | WebTransport | v2 client → Rust v2 relay | session resume | The client prints the 16-byte token its `HELLO` was issued; a second QUIC carrier attaches with it, continues the session's id space and moves 64 KiB. |
| `wt/v2-to-v2/priorities` | WebTransport | v2 client → Rust v2 relay | priorities/`parent` | A parent stream to a firehose origin is held backed up; a child with `weight = 16` and `parent` is not served while the parent has queued bytes, and is served once the parent drains. |

## Gaps

None. Every cell above runs in the `interop` CI job. The three WebTransport
cells that used to be attributed gaps became proofs when `posthouse-wt-client`
grew `RESUME`, token chaining and `weight`/`parent`; the client reuses the
pinned crate's `wire::resume` codec and adds no protocol of its own.

## Shared vectors

`spec/vectors.json` is decoded and re-encoded by both implementations, and the
`vectors-parity` CI job diffs it against the copy vendored in the pinned `wtp`
crate (`v1.11.3`), so the two never drift:

- `relay/test/protocol.test.mjs` — every frame, varint and rejection vector
  through the Node codec;
- the `wtp` crate's vectors suite, run by `cargo test` in the `posthouse` job
  against the relay at the pinned tag;
- `vectors-parity` — the crate's `tests/vectors.json` is byte-identical to the
  one in this tree.

The resume vectors (`resume-empty`, `resume-two-streams`,
`resume-impossible-offset`), the datagram and v2 caps vectors are part of that
same set on both sides.

## Fail-closed coverage

The cells above prove the happy path. The cases that must fail closed are in
`relay/test/resume.test.mjs` (Node) and the `posthouse` session tests, named for the
rule they pin:

| Case | Where |
|---|---|
| An offset the relay cannot have sent is `RESET`/`PROTOCOL_VIOLATION` on that stream, and the session opens a new stream afterwards | `relay/test/resume.test.mjs` |
| An offset below bytes the relay already released is `RESET`/`INTERNAL` | `relay/test/resume.test.mjs` |
| A stream named twice in one `RESUME` is that stream's fault | `relay/test/resume.test.mjs` |
| A second `RESUME` on one carrier is `ERROR`/`PROTOCOL_VIOLATION` | `relay/test/resume.test.mjs` |
| A `CONNECT` before `RESUMED` is refused, and the resume can still follow | `relay/test/resume.test.mjs` |
| A client that sends no `RESUME` loses its retained streams, and the carrier proceeds | `relay/test/resume.test.mjs` |
| A carrier still alive when its token is used is fenced: closed without `GOAWAY`, bytes continue byte-identically on the new carrier | `relay/test/resume.test.mjs` |
| A replayed token starts a fresh session and resumes nothing, with no replay/expiry oracle | `relay/test/resume.test.mjs` |
| A token whose grace window lapsed starts a fresh session | `relay/test/resume.test.mjs` |
| The retained table's count budget evicts the oldest stream first | `relay/test/resume.test.mjs` |
| With `streamResume` off, the capability is not advertised and `RESUME` is a carrier fault | `relay/test/resume.test.mjs` |
| Carrier drop mid-transfer resumes byte-identically (304 KiB received, replay, no gap or duplicate); replay, expiry, fencing and memory budgets | [getwtp/posthouse's `tests/stream_resume.rs`](https://github.com/getwtp/posthouse/blob/main/tests/stream_resume.rs), its session tests |

## Reproducing

```sh
cargo build --release --manifest-path posthouse/Cargo.toml   # getwtp/posthouse, pinned
npm ci --prefix relay
POSTHOUSE_DIR=posthouse node interop/matrix.mjs          # the table, cell by cell
POSTHOUSE_DIR=posthouse node interop/matrix.mjs --json   # plus the machine-readable rows
```

The `interop` CI job runs exactly that, after checking `getwtp/posthouse` out at
`v0.1.0`. The contract and the Rust relay each own their unit suites; this job is
the cross-implementation one.
