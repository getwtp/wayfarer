# Changelog

All notable changes to Wayfarer are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project follows
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.3.0] - 2026-12-18

Wayfarer 1.3.0 is the release where the reference relay enforces the
destination-name policy draft 02 §13 already specified. At `v1.2.0` the relay
took `--allow-hosts` and ignored it: it printed `relay listening on :8790
ports=443,80 private=true`, never named the lists, and served any name on an
allowed port — a deployment that believed it had set an allowlist was an open
proxy with a clean startup line (WAYF-193, getwtp/posthouse#44). No tag carried
the policy until this one, so the correction is a release and not a footnote.

What this version is not: it is not a `posthouse` release and not a wire change.
`spec/vectors.json`, draft 01 and draft 02 are untouched, no client changed, and
the libraries are consumed at the tags `v1.2.0` named — `wtp` `v1.7.0`, `wtls`
`v0.1.0`, `rewriter` `v0.1.0`, `wayfarer-http` `v2.0.0`. The `posthouse` pin in
this tree stays `v0.1.5`. The parity cell that asks both relays the same
`CONNECT`s lives in `getwtp/posthouse` and compares its `main` against the
`wayfarer` this tag names: at `v1.2.0` it skipped, and it runs from the pin bump
there, not from this tag on its own.

### Added

- **The reference relay refuses a destination name its policy does not serve
  (draft 02 §6.3, §13).** `--allow-hosts=` and `--deny-hosts=` (or the
  `allowHosts`/`denyHosts` options) are judged on the name as asked, before it is
  resolved and before a socket exists, so an `ip` option cannot carry a stream to
  a host the policy refused. An entry matches as a suffix on a label boundary —
  `example.com` admits `example.com` and `sub.example.com` and never
  `notexample.com`, `*.example.com` admits the subdomains and not the apex —
  case-insensitively, with one trailing dot tolerated, and the denylist wins. An
  allowlist refuses an address literal, which is not a name; an entry the parser
  cannot read throws at startup rather than narrowing the list the operator
  asked for. A refusal is `RESET`/`BLOCKED_BY_POLICY` with a reason naming the
  list, and the carrier keeps serving. Both lists empty is still the demo relay —
  any public host on an allowed port — and the startup line now says so in
  words, `allow_hosts=any (an open proxy: any public host on an allowed port)`.
  `relay/src/hosts.mjs` is the policy; `relay/test/hosts.test.mjs` asserts the
  refusals on the wire against a real echo origin, the case and trailing-dot
  rules, the wildcard apex, the address literal and the entries that must not
  parse (getwtp/wayfarer#170).

- **A deployment can publish the policy it enforces
  (docs/design/009-policy-card.md).** `--policy-port=` binds a second, read-only
  listener whose `GET /policy` answers the card as JSON, or as one self-contained
  HTML page when the client asks for it, and 404/405 for anything else. The card
  is built from the configuration the relay enforces and never from prose: the
  ports and their policy, the destination names with allow and deny in order, the
  private-range posture, the caps, the retention budgets, whether refused
  destinations are logged, and — from `--policy-file=`, a declaration with only
  what the software cannot know — the operator's name, abuse address and notes,
  where an unknown key is an error rather than a typo that publishes a card which
  is not the deployment. Every value carries its source, so `default`,
  `configured` and `unset` stay distinct and "off" cannot be read as "unasked".
  `relay/src/policy.mjs`, `relay/test/policy.test.mjs`, and the listener is bound
  before the carrier listener so an operator who asked for a published policy
  hears that it is not published instead of serving half a relay
  (getwtp/wayfarer#172, #173).

- **docs/guide/threat-model.md: what a reader needs before trusting a relay.**
  The claims a deployment rests on, each one tied to the line that sets it, and
  the ones that do not hold — what the operator carries for `https://`, the
  surfaces where an origin can still see it is being proxied, and the numbers a
  soak in this tree measured rather than the ones a marketing page would like
  (getwtp/wayfarer#171).

- **The browser path drives a connected UDP association, and a page resolves DNS
  over it.** Milestone 1.1's host half: `browser/wtp.js` creates its client
  through `waf_client_new_flags` with the datagram bit, opens an association with
  `waf_open_udp`, and sends and receives with `waf_send_datagram` /
  `waf_recv_datagram` — one call, one datagram, no splitting and no retry. The
  WebTransport carrier (`browser/wt.js`) now carries `DATAGRAM` frames on the
  connection's datagram channel (draft 02 §3.5.1 value `4`) in both directions,
  and reads the relay's `max_datagram` off its `HELLO`. `browser/dns.html` and
  `browser/dns.js` ask a resolver for A and AAAA with a real encoded question,
  show the association's port and the relay, refuse a message over the negotiated
  size with a sentence (§11.1), and demonstrate a zero-length and a 1024-byte
  datagram boundary-exact. `node browser/test-dns.mjs` is the gate: 20 names in
  Chromium and Firefox, every answer compared with this host's own resolver,
  against `posthouse` with port 53 opted into its UDP policy.

### Changed

- **The browser host tells the ABI which capabilities it has, instead of
  claiming both from one bit.** `waf_client_new_flags` used to offer carrier `3`
  and carrier `4` together, so a WebTransport session that never opened a UDP
  association still advertised the datagram channel. `browser/wtp.js::clientFlags`
  now asks for `FLAG_WEBTRANSPORT` (bit 1, getwtp/translator#40) on a session
  that carries WebTransport and no datagram: the `HELLO` offers `1, 3` with no
  `4`, no `datagram-reliability` and `max_datagram = 0`. The one session that
  does open associations — `browser/dns.js` — asks for `FLAG_DATAGRAMS` (bit 0)
  and keeps the `1, 3, 4` offer it has today, so `node browser/test-dns.mjs` is
  unchanged. `browser/test-webtransport.mjs` now asserts the pair: carrier `3`
  offered, carrier `4` withdrawn, and the flags word named by each.

### Fixed

- **A proxied document past 2 MiB no longer parses in quirks mode.** The worker
  streams a body bigger than its 2 MiB buffer, and the sandbox tag was written in
  front of the stream — so the parser met a start tag before `<!doctype html>` and
  every page past the buffer laid out with the quirks-mode box model, table layout
  and line-height, with nothing in the page to say why (wayfarer#163, measured as
  `document.compatMode` from the framed document). The streamed path now holds its
  leading bytes until the doctype's end is known, carried across a chunk boundary
  when the doctype straddles one, and splices the tag where the held path already
  put it. The carry is bounded at 4 KiB, so a body with no doctype still gets the
  tag first and stays in quirks mode when that is what its origin sent.
  `browser/sandbox/compat.mjs` reads `compatMode` at 1 KiB, at the cap, one byte
  past it and at 8 MiB, with a doctype split across the first read and documents
  with no doctype, and runs in CI on every push.

- **The reference relay enforces §7's window ceiling, and the interop
  matrix proves it against `posthouse`.** §7: "if the sum of a window and
  its increments would exceed 2^31−1, the receiver MUST `RESET` the stream
  with `FLOW_CONTROL_ERROR`." `relay/src/streams.mjs::window` took whatever a
  `WINDOW` named — `sendWindow += increment` on a JavaScript number, so one
  frame (posthouse#28's `04 00 01 04 ff ff ff ff`) widened a 256 KiB stream to
  4 GiB and the reference accepted with nothing to say otherwise. A grant past
  the ceiling now resets that stream with `FLOW_CONTROL_ERROR` and leaves the
  carrier serving; the same overflow on stream 0, which cannot be reset, is an
  `ERROR` on the carrier, as it already was in `posthouse`. The new
  `ws/v2-to-v2/window-ceiling` cell asks both relays the same frame and
  compares the codes to each other, so a relay that accepts it fails the cell
  rather than leaving the divergence as a footnote. `relay/test/window_ceiling.test.mjs`
  holds the refusal, the exact-ceiling case that must still be credit, and the
  stream-0 arm. No wire change: this is a refusal rule, not a frame.

## [1.2.0] - 2026-12-16

Wayfarer 1.2.0 is the contract and the product: the wire — WTP v1 (draft 01) and
the version-2 draft — `spec/vectors.json`, the readable Node reference relay, the
browser service worker with both carriers, the C client and its host, the
compatibility corpus, and the benches that measure the protocol against Wisp and
the production relay against the reference.

It is not the production Rust relay, which is
[getwtp/posthouse](https://github.com/getwtp/posthouse) at `v0.1.0` now, and it
does not contain a browser path for UDP datagrams, a browser client that sends
`RESUME`, or HTTP/2 and above; none of those is claimed by this version. The
libraries are consumed at their own tags: `wtp` `v1.7.0`, `wtls` `v0.1.0`,
`rewriter` `v0.1.0` and `wayfarer-http` `v2.0.0`.

**Corrected 2026-12-18.** The entry below that describes `posthouse/` as
forwarding "under the same policy as the Node relay" is true of ports, egress
ranges, limits and quota, and was not true of destination names: at this version
the reference relay had no destination-name policy at all, so it accepted
`--allow-hosts` and served every name on an allowed port regardless. The Rust
relay gained that policy in getwtp/posthouse#40, and the reference relay in
[1.3.0](#130---2026-12-18) — the first tag whose reference relay enforces one,
and the first at which the two relays' policy parity includes host names. Until
then the cross-relay parity cell in `posthouse` skipped rather than passed.

### Added

- **The WebTransport test client drives resumption and priorities, closing
  A6's last three interop gaps.** `posthouse-wt-client` offers `session-resume`
  and `stream-resume`, captures the rotating token its `HELLO` is issued,
  reattaches a second QUIC carrier with it, sends `RESUME`, applies `RESUMED`
  and retransmits only above the relay's reported offset; `--priority` opens a
  parent against a firehose origin and a child with `weight`/`parent`, holding
  credit so the child is observably not served while the parent has queued
  bytes. It reuses the pinned crate's `wire::resume` codec, so it adds no
  protocol of its own. `docs/interop-matrix.md` now has no gaps: 22 cells, all
  run by the `interop` job. Also fixes the client's control-stream preface
  reader, which could hand a whole read buffer to the frame parser when a QUIC
  read ended exactly at the last preface byte.

- **Node relay: session and stream resumption, and the A6 interop matrix.** The
  reference relay now speaks the same resumption the Rust relay does, so the
  matrix can compare the two implementations instead of one of them being the
  only peer that keeps a stream. `stream-resume` is advertised with
  `session-resume` on a version-2 `HELLO`; a carrier that dies mid-transfer
  leaves its streams in a retained table bounded in count
  (`retainedStreams`, 64) and bytes (`retainedBytes`, 8 MiB, clamped to
  `maxStreams × initStreamWindow`), oldest evicted first; `RESUME` reconciles the
  tables before either side retransmits, `RESUMED` names the survivors and their
  two offsets, a stream absent from it is the client's to reset, bytes below the
  reported offset are never re-sent, an offset above what was sent is
  `PROTOCOL_VIOLATION` on that stream and one below released bytes is `INTERNAL`,
  a repeated id, a second `RESUME` and a `CONNECT` before `RESUMED` are faults,
  a client that sends no `RESUME` loses its retained streams, and a carrier still
  alive when its token is presented is fenced: closed without `GOAWAY`, with the
  streams moved only after it answers. Session tokens are now also bound to the
  address they were issued to. `sessionResume`, `streamResume` and the two
  retention budgets are `createRelay` options and default on.
  `relay/test/resume.test.mjs` pins the happy path and every fail-closed case.
  New: `docs/interop-matrix.md` and `posthouse/test/matrix.mjs`, the latter run by
  the `interop` CI job — carrier × peer version × feature, each cell a real
  transfer or refusal against both relays, with the three WebTransport cells the
  in-tree QUIC client cannot drive yet recorded as gaps and their owner named.

- **Stream resumption (v2-plan A5, the stream half).** A carrier that dies
  mid-transfer no longer takes its streams with it. On a session where both sides
  advertise `stream-resume`, `posthouse` keeps a per-stream received and sent offset,
  a replay buffer of the bytes the client has not confirmed, and the stream's
  `FIN`/`RESET` state; the stream's task outlives the carrier through a movable
  route and waits for a `RESUME` instead of ending. The handshake is §7's, to the
  frame: `RESUME` carries the client's offsets and half-close state, `RESUMED`
  answers with the streams that survived and their two offsets, and a stream
  absent from the answer is reset by the client. Each side retransmits only bytes
  at or above the offset the other reports, under the new carrier's windows. A
  carrier still alive when its streams move is **fenced**: closed without
  `GOAWAY` — whose implicit reset would kill the streams that just moved — and
  the move waits for it to answer, so two carriers never write one stream. An
  offset the client cannot have is `PROTOCOL_VIOLATION` on that stream; one whose
  bytes the relay has already released is `INTERNAL`; a second `RESUME` or a
  `CONNECT` before `RESUMED` is a fault. The gate: `posthouse/tests/stream_resume.rs`
  drops a carrier mid-transfer and compares the finished megabyte byte for byte
  (304 KiB received, 208 KiB replayed, no gap and no duplicate), and pins the
  replay, expiry and fencing failures. Memory: a session holds at most
  `retained_bytes` (8 MiB by default) for streams it may still resume, whatever
  was in flight — measured at exactly 8 MiB with 8 MiB in flight and trimmed to a
  configured 2 MiB in the budget test. `stream-resume` is advertised only with
  `session-resume` and only when `--stream-resume` is not `off`; new in `posthouse`:
  `src/replay.rs`, `src/route.rs`, `src/carrier/resume.rs`.

- **Session resumption (v2-plan A5, the session half).** A session now outlives
  its carriers inside a grace window instead of being dissolved with them: a
  `HELLO` response issues a rotating single-use token, and a client that presents
  one on a new carrier gets the same session back — its id space (an id already
  spent stays spent, §8.5), its quota counters, and its session-scoped
  capabilities, which must still agree. A token that is invalid, expired,
  replayed, or presented from another address grants none of that: the `HELLO` is
  answered normally and a fresh session starts, with no reason on the wire, as
  §8.4 requires. What the session keeps of the streams that were pinned to the
  lost carrier is a retained table bounded by `retained_streams` (64) and
  `retained_bytes` (8 MiB, clamped to `streams × init_stream_window`), oldest
  first; a retained entry is a record with no socket and no task, so a relay that
  is told to forget has nothing to forget. `session-resume` is advertised only
  when this is on — `--session-resume=off`, `--retained-streams=N`,
  `--retained-bytes=N` — and with it off no token is issued and a session ends
  with its last carrier. New in `posthouse`: `src/retain.rs` and the session's
  retained-table accessors.

- **The browser's WebTransport carrier (v2-plan A2, the browser half).** The
  service worker can now be told to carry the page over QUIC instead of a
  WebSocket: `?carrier=webtransport&wt=https://127.0.0.1:<port>&wt-hash=<digest>`
  on the harness registers a worker that opens one WebTransport connection per
  carrier, sends the preface and the core's `HELLO` on a control stream, and
  gives every WTP stream its own QUIC stream, opened with the stream id as a
  varint and kept open past the client's `FIN` so late `WINDOW` credit still
  arrives. WebSocket stays the default and nothing that works today changed
  behaviour. New in `browser/`: `transport.js` (which carrier), `wt.js` (the
  carrier), `frames.js` (the frame header and `HELLO` capabilities a carrier must
  read), `cdp.mjs` (the DevTools plumbing both browser gates share),
  `probe.html`/`probe.js` (the page the gate drives), and
  `test-webtransport.mjs`. A headless page now proves, against
  `posthouse --wt-port`: the worker loading a page with its WebSocket address dead
  (5 requests, 252 ms), 8 streams × 256 KiB byte-identical over 9 QUIC streams,
  and 7 streams finishing beside one that is never read through a 5% loss proxy.
  The pinned `wtp.wasm` (v1.5.1) cannot say which transport it is on — its client
  offers `carrier = 1` alone and the ABI has no parameter for it — so the carrier
  adds its own `carrier = 3` entry to the offer on the way out; when the
  translator's ABI can express it, that goes away. Known limit, measured:
  1 MiB per stream beside a stalled reader wedges the carrier at ≈900 KiB, so the
  gate uses 768 KiB and the rest is reported in
  `docs/design/005-webtransport-carrier.md`. `carrier = 4`, `DATAGRAM`, UDP
  associations, resumption and the wire itself are untouched; the capability is
  claimed only when the relay serves the endpoint.

### Changed

- **The Rust relay is its own repository,
  [getwtp/posthouse](https://github.com/getwtp/posthouse), at `v0.1.0`.**
  `posthouse/` — `relayd/` before the rename — left this tree with its history.
  The wire did not move: the relay pins `wtp` at `v1.7.0`, vendors
  `spec/vectors.json` and `relay/test/address-table.json`, and this tree's
  `vectors-parity` job diffs both copies against the tag. The comparison benches
  stayed: the interop matrix is `interop/matrix.mjs`, the per-core throughput
  comparison is `bench/posthouse-throughput.mjs`, and `bench/coupling.mjs` and
  `browser/test-webtransport.mjs` find the relay through `POSTHOUSE_DIR`,
  `POSTHOUSE_BIN`, or the `posthouse/` checkout CI makes. The relay's own gates
  (unit and wire tests, interop, datagrams, the WebTransport gate, soak,
  WebTransport coupling) run in that repository, against this one's reference
  relay through `WTP_RELAY_DIR` or a sibling checkout.

- **The Rust relay was renamed from `relayd` to `posthouse` before its first
  release.** Its directory was `posthouse/` (it is its own repository now), the
  crate and library `posthouse`, and the three binaries `posthouse`,
  `posthouse-client` and `posthouse-wt-client`. The wire, the policy and every
  test are unchanged.

- **`wtp` pinned at `v1.5.0`.** The tag `browser/fetch-wtp.mjs` downloads, the tag CI's
  vectors-parity job reads `tests/vectors.json` from, and the tag the README lists, all the same
  one now that the two halves of A1 agree. v1.5.0 is draft 02 §8's session/carrier split and §2's
  version negotiation: the shipped client offers version 2 and is a plain v1 client on the wire
  when the relay answers 1, and a relay that answers 2 gets a session token and per-carrier
  windows. No frame, field, vector or `waf_*` export changed, so the service worker, the C
  client and the bench speak it without an edit.

- **A relay can be pinned to one version.** `createRelay({ maxVersion: 1 })` answers every
  client with 1 and is a v1 peer for the rest of the connection (§2.2) — what a relay built
  before v2 does, and what the interop matrix's downgrade row is measured against.

- **`wtls` moved to its own repository.** [getwtp/wtls](https://github.com/getwtp/wtls) is the
  TLS 1.3 client now, at `v0.1.0`, extracted with its history, its `wts_*` ABI, its wasm build
  and its size gate. The browser path consumes the release asset instead of a crate in this tree:
  `node browser/fetch-wtls.mjs` downloads the pinned `wtls.wasm`, and `relay build:wasm` calls
  it. Nothing about the protocol, the relay or a page changed.

- **`rewriter` moved to its own repository.** [getwtp/rewriter](https://github.com/getwtp/rewriter) is the
  body pass now, at `v0.1.0`, with its grammar corpus and its history.
  `browser/fetch-rewriter.mjs` downloads the pinned `rewriter.wasm`, and `relay build:wasm`
  calls it the same way it calls the wtls one.

- **`translator` moved to its own repository.** [getwtp/translator](https://github.com/getwtp/translator) is
  crate `wtp` at `v1.1.0`, with the golden vectors vendored inside it and a parity job here that
  fails when its copy drifts from `spec/vectors.json`. Every host in this tree — the worker, the C
  client's host, the relay's integration and soak tests, the bench driver — loads
  `browser/wtp.wasm` from the release, and `client/` pins the crate by tag instead of by path.

- **The HTTP/HTTPS layer moved to its own repository.** [getwtp/http](https://github.com/getwtp/http)
  is `wayfarer-http` at `v1.1.0` — HTTP/1.1 and TLS over WTP, with the `wayfarer fetch` binary.
  The package is renamed because it is one layer of the product and not the product; behaviour is
  unchanged, and its end-to-end tests find the reference relay here through `WTP_RELAY_DIR`.

### Fixed

- **A WTP `FIN` could overtake the bytes its stream still owed.** `posthouse`'s
  per-stream WebTransport writer drained its control queue first, so a `FIN` the
  scheduler queued after the last `DATA` frames was written before them and the
  client saw data after the end of its stream — a `PROTOCOL_VIOLATION` for the
  pinned core. It showed up as soon as a client ended a stream it had just
  written, which is every `GET`. The writer now drains the stream's data queue
  before writing a `FIN`, and only before a `FIN`: a `WINDOW` may still overtake
  data, which is why the control queue goes first. Found by the browser gate in
  `browser/test-webtransport.mjs`.

- **Priorities and per-destination pacing, in both relays (v2-plan A4).** `CONNECT`'s `weight`
  and `parent` options are now scheduled by rather than read and dropped: each carrier keeps a
  bounded queue per stream and serves them by weighted deficit round-robin, destinations first,
  so the streams heading to one resolved `(address, port)` share one budget instead of each
  taking a full share of the carrier. A stream that names a live parent is not served while that
  parent still has bytes. The carrier writes at most a burst window (1 MiB) ahead of the socket,
  which is the bound that stops one bulk stream owning the pipe: a 1 KiB response opened behind
  64 bulk streams on a 1% loss carrier went from up to 27.6 s to first byte to 5.1 s, with the
  relay's held bytes down from 7.81 MiB to 1.00 MiB and no bulk regression (33.1 s against
  35.1 s). Both relays advertise `priority = 1`, which draft 02 §3.5 says they may only do if
  they schedule; the Node reference keeps the simple rotation and `posthouse` carries the same
  controller with a queue gate the origin-reading task parks on. The crate gains `parent` on
  `ConnectOpts` and `waf_open_ex`, an additive ABI export, so a host can ask for both. Measured
  in `bench/README.md`; the wire, the vectors and every capability value are unchanged, and
  nothing of WebTransport, UDP, datagrams or resumption is implemented.

- **`posthouse/`, the production relay: a Rust server over the `wtp` wire codec, WebSocket carrier
  only.** It speaks draft 01 and draft 02 — `min(peer, ours)` version selection, both caps
  encodings keyed on the version a `HELLO` settles, `required` capabilities that fail closed,
  the single-use rotating session token chain, and frames pinned to the carrier that carried
  them — and forwards TCP streams under the same policy as the Node relay: port allowlist,
  egress checks against the same reserved ranges (one shared 47-destination table tests both
  implementations), per-carrier stream limit, idle timeout, per-IP cap and session quota. The
  wire is `wtp`'s: the crate encodes no byte layout of its own. It does **not** contain
  WebTransport/QUIC, UDP or `DATAGRAM`, priorities or pacing, resumption or multipath, and it
  advertises none of them: `DATAGRAM` and `CONNECT proto = 2` are `RESET`/`BLOCKED_BY_POLICY`
  and `RESUME` is `ERROR`/`PROTOCOL_VIOLATION`. Interop runs both ways (Node client ↔ Rust relay,
  Rust `wtp` client ↔ Node relay), the soak moves 1 GiB byte-identically and 100 concurrent
  streams, and the crate README states the dependency fallbacks, the queue caps as numbers, and
  the measured throughput per core (1.71× the Node relay with the Rust client on this machine).
  CI gains one `posthouse` job; the Node relay is unchanged and stays the reference for every frame.

- **Draft 02 §12's interop matrix, run against the shipped client and the shipped relay.**
  `relay/test/interop.test.mjs` drives the `wtp` core from `browser/wtp.wasm` — the same
  artifact every host loads — through `c/waf.h` against the real relay, which is the pair no
  suite had put together before: a v2 client settles 2, opens a stream on its carrier and moves a
  window's worth of bytes, and a stream-scoped frame for it from a second carrier of the same
  session resets only that stream (`PROTOCOL_VIOLATION`, session alive and still carrying bytes);
  a v1 client negotiating 2 sees a v1 peer in every respect, `DATAGRAM` and `CONNECT proto = 2`
  refused by `RESET`/`BLOCKED_BY_POLICY` with the connection alive; a v2 client whose relay
  selects 1 downgrades, sends no v2-only frame and moves 300 KB byte-identically; and an unknown
  capability marked `required` ends that connection with `ERROR`/`NO_COMMON_CAPABILITY` while
  the same capability optional is skipped. The wasm driver moved to
  `relay/test/wasm-driver.mjs` and the integration suite uses it too.

- **The reference relay negotiates version 2, and a session can hold several carriers.**
  A v2 client's `HELLO` settles version 2 and gets a version-2 caps answer (the flags byte
  included) and a single-use session token; a v1 client settles version 1 and sees exactly the
  v1 relay, caps encoding and all, with `DATAGRAM` and `CONNECT proto = 2` still refused by
  `RESET`/`BLOCKED_BY_POLICY`. What was a connection is now a session with one or more
  carriers: a second WebSocket attaches with the token the previous `HELLO` issued, shares the
  session's stream id space and quotas, and a stream stays pinned to the carrier its `CONNECT`
  arrived on, so a stream-scoped frame from any other carrier is `RESET` with
  `PROTOCOL_VIOLATION` while the session survives. An unknown capability marked `required` is
  `ERROR`/`NO_COMMON_CAPABILITY`, a session-scoped capability that contradicts the session
  refuses only that carrier, and `GOAWAY` drains one carrier. `RESUME`, datagrams and
  WebTransport are not built and are not advertised, so a stream does not survive its carrier
  yet. Refs #60.

- **The nine version-2 vectors, and the codec that reads them.** `spec/vectors.json` gains
  draft 02 §14's set: a version-2 `HELLO` (version 2, `max_datagram = 1200`) as exact frame bytes,
  a v2 client's offer in the version-1 caps encoding, the caps flags byte with a `required`
  entry, an unknown id with `required` set (the `NO_COMMON_CAPABILITY` case), a `DATAGRAM`
  including a zero-length one, `CONNECT` with `proto = 2` carrying all 16 bytes of an IPv6 `ip`,
  and `RESUME`/`RESUMED` with the impossible-offset rejection. `relay/src/protocol.mjs` encodes
  and decodes every one of them — the caps encoding is a parameter keyed on the negotiated
  version (§3.4), the 16-byte `ip` option is no longer dropped on decode, and `RESUME`/`RESUMED`
  take `0x0f`/`0x10` above every v1 id. Codec only: no scheduler, no carrier, no policy, and
  every v1 vector and rejection case still passes byte for byte. Refs #44.

- **The relay's destination gate could be walked around with an IPv6 spelling.** A CONNECT to
  `::ffff:127.0.0.1` reached a loopback listener with `allowPrivate: false`, because the gate
  matched address strings instead of comparing the bytes of an address: IPv4-mapped and
  IPv4-compatible forms, CGNAT, multicast, broadcast and the documentation ranges all passed.
  The gate now canonicalizes the destination and asks one question — is this globally
  routable? — of a literal and of every address a name resolves to before the socket is given
  one. Refs #32.

- **A rejected CONNECT no longer leaves its stream id free to reuse.** Draft 01 §6 says an id is
  consumed by CONNECT whether the stream opens or not; the relay only consumed it once the
  destination passed policy, so a peer could recycle the id of a stream the client still
  believed dead. Refs #33.

## [1.1.0] - 2026-12-15

The release where a page over `https://` loads through the proxy. The transport did not
change — WTP still carries bytes, and the relay still never parses them. What changed is above
it: TLS 1.3 written from scratch in `wtls/`, compiled to wasm and driven by the service worker
through an ABI in the translator's shape, with the server's chain checked against the Mozilla
store and a stapled OCSP response checked when the server sends one. `node browser/test.mjs`
loads a real `https://example.com/` in headless Chrome.

### Added

- **Chain validation** — `wtls` verifies the server's certificate path against the Mozilla root
  store: DNS and IP name matching with one-label wildcards, expiry against the host clock,
  `basicConstraints`/`keyUsage` CA checks, and signatures in RSA PKCS#1, RSA-PSS, ECDSA P-256/P-384
  and Ed25519. 15 chain cases pin their own root and cover the refusals as loudly as the
  acceptances. The permissive test verifier is gone.
- **wtls/** — a TLS 1.3 client written from scratch over RustCrypto primitives (SHA-256,
  HKDF, AES-128-GCM, ChaCha20-Poly1305, X25519, ECDSA/RSA-PSS/Ed25519 verification),
  because `rustls` with `ring` does not compile for `wasm32-unknown-unknown`. Handshake, key
  schedule, record layer and application data both ways; 15 tests, six of them a full handshake
  against a real `rustls` server in the test process, including records split into single
  bytes. No C toolchain and no JavaScript glue; the service worker drives it through the `wts_*` ABI
  below.
- **Rewriter (`rewriter/`)** — a Rust crate compiled to WASM that maps the URLs in a response body
  back inside `/sw/`: `href`, `src`, `srcset`, `action`, `poster`, `formaction`, and CSS `url()` in a
  `style` attribute, a `<style>` block or a CSS response body. A mapping pass, not a DOM: a relative
  URL, a cross-origin URL and a non-network URL are left exactly as the origin sent them, and a
  `<script>` body is never read. 26 grammar cases in `rewriter/tests/grammar.rs`.
- **Body rewriting in the service worker** — `text/html` and `text/css` responses are buffered up to
  2 MiB, rewritten, and served with a corrected `content-length`; past the cap the response streams
  unrewritten rather than growing memory.
- **Prefix mapping for redirects** — the service worker rewrites a `Location` or `Refresh` value
  that points at the target origin back inside `/sw/`, so a root-absolute redirect reaches the
  origin instead of the harness's 404. Response bodies are untouched and a cross-origin URL is left
  as sent. Unit-tested in `browser/rewrite.test.mjs`; `redirect-root-absolute` is a corpus guard
  now, on all three engines.
- **TLS in the service worker** — `wtls` compiles to `wtls.wasm` and the worker drives
  it through a `wts_*` ABI in the translator's shape: allocate a buffer, take ciphertext, feed
  ciphertext, read plaintext, never a socket or a clock of its own; randomness and time are the
  host's two imports. `browser/channel.js` gives the worker one shape for both schemes — a plain
  channel over a WTP stream, and a secure one that wraps it — so an `https://` page takes the same
  path as an `http://` one. `node browser/test.mjs` loads a real `https://example.com/` in headless
  Chrome.
- **Stapled OCSP** — the client asks for a stapled revocation response and checks it: the response's
  signature against the issuer's key or a delegated responder certificate the issuer marked for OCSP
  signing, the CertID against the leaf's serial and the issuer's name and key hashes, and the
  response's own validity window. A revoked answer fails the handshake; anything the response cannot
  settle is ignored, as a browser does. Fetching is still not done, so a server that staples nothing
  is not checked — named in `wtls/README.md` rather than hidden. 11 tests encode the DER a CA would
  send, and `example.com`'s real staple reads as good.

### Changed

- **A size budget for `wtls.wasm`** — a release profile built for a tab rather than a benchmark
  (`opt-level = "z"`, fat LTO, one codegen unit, abort panics, stripped) takes the wasm from
  879,928 bytes to 620,594, and `node browser/size.mjs` fails the browser job past 640 KiB so growth
  is a decision rather than a drift. The Mozilla store is 52 KiB of what is left; the rest is the
  verifiers.
- The corpus reports **ten cases, 29 checks, no known gaps** on Chromium, Firefox and WebKit.
  `root-absolute-url` is a guard now, and `stylesheet-root-absolute-url` is new.

### Fixed

- **A chain that ends at a root the store ships** — `webpki-roots` ships the *contents* of a name
  and of a subjectPublicKeyInfo, without their SEQUENCE headers, so the exact comparison against a
  certificate could never match and every real chain failed with "no trusted root for this chain",
  `example.com` included. Anchors are whole DER values now, in both constructors.
- **A polite close is not a failure** — an alert's level byte was read as its description, so the
  warning-level `close_notify` a server sends when it is finished failed the session instead of
  ending it.

## [1.0.0] - 2026-12-15

First stable release. Every gate in the frozen [v1 scope](docs/v1-scope.md) is met and
measured.

### Added

- **WTP v1 protocol** — normative [draft 01](docs/protocol/draft-01.md) and golden
  [vectors](spec/vectors.json) for the handshake, frames, flow control, errors, name
  resolution and stream lifecycle.
- **Translator (`wtp`)** — the Rust core of WTP, compiled to WASM, with a synchronous
  state machine, per-stream and session byte windows, half-close, `RESET`, `GOAWAY`,
  `PING`/`PONG`, `RESOLVE`, a C ABI (`waf_*`) for compiled-to-WASM programs and a thin
  JavaScript face.
- **Reference relay** — Node WebSocket server that speaks WTP, dials TCP, forwards bytes,
  enforces port and egress policy, quotas, stream limits, bounded queues and idle
  timeouts, and never parses HTTP or TLS.
- **Client (`wayfarer`)** — TLS via `rustls`, HTTP/1.1, and the `wayfarer fetch` command
  with streaming timings and byte-exact checks.
- **C client (`wayfetch`)** — hand-written HTTP/1.1 client compiled with clang to WASM
  against `waf_*`, plus its Node host.
- **Browser path** — service worker, harness page and JS face over `wtp.wasm`; a real
  page loads in headless Chrome with no rewriting.
- **Benchmark** — lossy-link comparison against the reference Wisp implementation over an
  emulated TCP path in [bench/](bench/).
- **Documentation** — [how it works](docs/guide/how-it-works.md), the protocol draft,
  translator API, stack design, research notes, guides and the [v2 plan](docs/v2-plan.md).
- **CI** — translator, relay, end-to-end integration, client, C client, browser, soak and
  benchmark suites on every push and pull request.

### Verified

- 1 GiB transfer, byte-identical: 1024 MiB at 37.1 MiB/s in 27.6 s.
- 100 streams for ten minutes: 59,760 MiB moved, zero stalls, peak relay queue 1.3 MiB
  against a 408 MiB budget.
- One stalled stream does not slow its neighbours.
- `FIN`, `RESET`, `GOAWAY`, window accounting and decoder fuzzing covered by tests.
- `wayfarer fetch` streams and matches reference bytes across plain, gzipped, chunked and
  redirected responses.
- A hand-written C client in WASM and a real page in headless Chrome both fetch through
  the relay.
- Lossy-link comparison: median small-request latency is 0.66–0.67x Wisp; bulk throughput
  is at parity under 0–3% loss.

### Limitations

UDP, datagrams, WebTransport and other carriers, session and stream resumption, priorities
beyond the advisory weight byte, HTTP/2, HTTP/3, rewriting, sandboxing, site patches,
caching, accounts and remote browsers are not part of v1. They are tracked in the
[v2 plan](docs/v2-plan.md) or remain deliberately out of scope.

[Unreleased]: https://github.com/sectersion/wayfarer/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/sectersion/wayfarer/releases/tag/v1.0.0
