# 005 — the browser's WebTransport carrier

Draft 02 §3.5.1 gives WebTransport one carrier per QUIC connection: a reliable
control stream for stream-0 frames, one reliable stream per WTP stream, and the
capability values `3` (and, from A3, `4`). `relayd` serves it
(`docs/design`'s A2 milestone). This is the other end: what the browser does with
it, what a headless page proved, and where the browser stops.

## Layering

Nothing above the carrier changed. `sw.js`, `channel.js`, `tls.js`, `body.js`,
`jar.js` and `rewrite.js` work through `RelaySession`, which knows `waf_*` and
nothing else; the carrier is the only new seam.

| File | What |
|---|---|
| `browser/transport.js` | Which carrier to open: `websocket` (the default, unchanged) or `webtransport`, from the page's `carrier`/`wt`/`wt-hash` parameters. |
| `browser/wt.js` | The WebTransport carrier: the QUIC connection, its control stream, one stream per WTP stream, and the close of either half. |
| `browser/frames.js` | The two things a carrier must read for itself: a frame header (which stream it belongs to) and a `HELLO`'s capabilities. |

A carrier is a byte path with two verbs. `send(bytes)` takes one carrier message
from the core — the preface, then whole frames — and `onBytes(bytes)` receives
what the relay sent. The core does not know which transport is underneath, which
is the whole point of §8.2.

## The three jobs the carrier does

1. **Route by header, not by payload.** A frame goes to the control stream when
   its kind is a control kind or its stream id is 0, and to that stream's own
   QUIC stream otherwise. The kind has to be checked first: a `CONNECT` names the
   stream it opens in its own stream field and still belongs on the control
   channel. The list is `CONTROL_FRAMES`, the mirror of `stream_scoped` in
   `relayd/src/carrier/frames.rs`.
2. **Open a stream when its first frame appears.** The QUIC stream is opened
   lazily and its first bytes are the WTP stream id as a varint (§3.5.1). It is
   closed when the *relay* ends its side, not when the client sends `FIN`: a
   `WINDOW` for that stream can still follow the `FIN` on the same channel
   (§8.3), and a channel closed too early turns that credit into a refused
   second stream.
3. **Declare its own transport.** See below.

## The capability the host has to supply

§3.5.1: "The carrier a `HELLO` arrives on **MUST** be in the list its sender
advertises." The sender's list is built by the core, and the pinned
`wtp.wasm` (v1.5.1) offers `carrier = 1` and `priority = 1`, hardcoded in
`client_caps()`: *"One WebSocket carrier exists today; `webtransport` (values 3
and 4) joins this list when it lands."* `waf_client_new` has no parameter for it,
and `Config` has no carrier list, so the changed ABI is not something this tree
can reach.

The host is the only side that knows which transport it is carrying, so `wt.js`
adds the one missing entry to the core's offer as it goes out:
`declareTransport()` appends `carrier = 3` to the caps list and grows both the
caps length and the frame length by three. That is the *whole* difference from
what the core wrote — the offer is still the core's, in the core's encoding, and
nothing else in the frame moves.

This is a gap being papered over by the layer that owns the fact, not a protocol
change, and it should go away: a `waf_client_new` parameter (or the `waf_attach`
split the crate's own `Client::attach` already has) plus a translator release
would let the core say it, and this function would be deleted. Until then, a
WebTransport attach that omits it is refused — which the gate checks from the
page, because the core's own offer is exactly that case (`0x0001`,
"webtransport is not in the offered carriers").

## What the headless page proved

`node browser/test-webtransport.mjs`, Chrome 158 on Windows 11, relayd release
build, echo origin on loopback:

| Check | Result |
|---|---|
| The service worker loads a page's HTML, CSS, image, script and `fetch()` with the relay's **WebSocket address dead** | 5 requests, title/`background-color`/image/`answer: 42` all correct, 252–267 ms |
| 8 streams × 256 KiB byte-identical | 2.00 MiB in 68–72 ms (28–29 MiB/s), 9 QUIC streams (control + one per WTP stream) |
| 8 streams × 1 MiB byte-identical | 8.00 MiB each way in 317 ms |
| 7 streams × 768 KiB beside one stalled stream, 5% datagram loss both ways | byte-identical in 0.96–1.25 s, ≈630 of ≈12 000 datagrams dropped, stalled stream moved 0 bytes back |
| A v1 peer | sees version 1 and `carrier = 1` only |
| A v2 peer | sees version 2 and `carrier = 1, 3` |
| An attach that omits `carrier = 3` | `ERROR` `0x0001`, "webtransport is not in the offered carriers" |
| A WebTransport attach that handshakes as version 1 | `ERROR` `0x0104`, "no webtransport carrier for version 1" |
| The relay after both refusals | still serving |

The certificate is not a problem: Chrome accepts `relayd`'s default self-signed
identity through `serverCertificateHashes` (ECDSA P-256, which is what Chrome
requires for a pinned certificate hash).

## Where the browser stops

**One stalled stream costs more than its own window.** With 1 MiB per stream and
one stream never read, the neighbours stop at ≈900 KiB of 1 MiB and the carrier
never recovers — not even after the stalled stream is drained. The relay is left
holding about 128 KiB per stuck stream in its scheduler (`can_write` false, the
stream's own writer idle), and the client sees neither the tail nor the `FIN`.

At 768 KiB per stream the same shape completes; at 512 KiB it completes in
129 ms. So the ceiling is one WTP window short of relayd's own check, and the
stalled stream's window (256 KiB) is the part the browser's QUIC connection has
to hold while its neighbours keep moving. This is reported, not worked around:
the gate uses 768 KiB so that what it claims is true, and the 1 MiB case is open
for A3/A4 with the numbers above. Two candidates remain indistinguishable from
here — Chrome's WebTransport connection-level credit, or `relayd`'s late-credit
path at a stream's fourth window — and the fact that draining the stalled stream
does not clear it points at the relay rather than at the browser.

## A relay bug this found

A WTP `FIN` can overtake the bytes its stream still owes. `stream_writer` in
`relayd/src/carrier/link/wt/tasks.rs` selects on the stream's control queue
first (`biased`), so a `FIN` that the scheduler queued after the last data frames
is written *before* them; the client then sees `DATA` after the end of its
stream and, for the pinned core, a `PROTOCOL_VIOLATION`. It shows up as soon as a
client ends a stream it has just written (which is every `GET`), so the fix is in
this change: the writer drains the data queue before writing a `FIN`, and only
before a `FIN` — a `WINDOW` may still overtake data, which is the whole reason the
control queue goes first.
