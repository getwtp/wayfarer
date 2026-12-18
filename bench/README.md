# WTP against Wisp over a lossy link

This is the stop-and-fix gate from [docs/v1-scope.md](../docs/v1-scope.md):
"If we don't beat Wisp on a lossy link at the first gate, we stop and fix the
protocol." The harness runs our reference relay and the reference Wisp
implementation (`@mercuryworkshop/wisp-js` 0.5.4, default options, Wisp v2)
behind identical emulated bad paths and fetches the same payloads from the same
origin through each.

## Run

```sh
(cd relay && npm run build:wasm)
(cd bench && npm install)
node bench/bench.mjs             # 5 trials per point
TRIALS=9 node bench/bench.mjs    # tighter median
```

`bench` has its own `node_modules` because `@mercuryworkshop/wisp-js` is
LGPL-3.0 and only ever runs as a benchmark baseline; nothing in the data path
depends on it.

## What is compared

- **WTP** — `relay/src/relay.mjs` + the WASM translator (`bench/wtp-driver.mjs`).
- **Wisp** — `@mercuryworkshop/wisp-js` server and `ClientConnection`, defaults.
- Both dial a local HTTP origin through their relay; every response body is
  checked byte for byte.

Two scenarios, each measured from the start of the connect to completion:

| Scenario | What it measures |
|---|---|
| `small` — one 256-byte response, connection included | time-to-first-byte: handshake + one request |
| `bulk` — four streams of 512 KiB, connection included | sustained transfer with four streams sharing one carrier |

## The link: `emulator.mjs`

A TCP proxy whose two directions each behave like a TCP sender over a bad path:

- writes are cut into 1400-byte packets, held for `delayMs` one way (20 ms →
  40 ms RTT);
- each packet is lost with probability `loss`; a lost packet is retransmitted
  one round trip later when other packets are still in flight (fast retransmit)
  or after `rtoMs` (200 ms) when it was alone (tail loss), and in-order delivery
  stalls everything behind it;
- bytes in flight are capped by a congestion window that starts at 10 packets,
  grows by one MTU per round trip and halves on every loss.

It is a model, not kernel TCP: no SACK, no delayed ACKs, no receive window
limits. It is applied with identical parameters to both protocols, and it
reproduces the two effects that matter on a lossy carrier — head-of-line
stalling behind a lost packet, and the congestion window halving.

## Results — 9 trials per point, median [min..max], 40 ms RTT

| Link | Scenario | WTP | Wisp | WTP / Wisp |
|---|---|---|---|---|
| clean, 0% loss | small | 126 ms [126..134] | 190 ms [188..191] | **0.67x** |
| clean, 0% loss | bulk | 1583 ms [1578..1586] | 1648 ms [1635..1653] | **0.96x** |
| 1% loss | small | 127 ms [124..128] | 191 ms [187..380] | **0.66x** |
| 1% loss | bulk | 4469 ms [3714..5069] | 4461 ms [3424..5133] | 1.00x |
| 3% loss | small | 127 ms [122..129] | 191 ms [188..775] | **0.66x** |
| 3% loss | bulk | 7949 ms [7193..9511] | 8191 ms [7009..9151] | **0.97x** |

All responses byte-identical in every run.

## Reading it

- **Latency is a clear win, in every configuration including loss:** one third
  less time to complete a small request, because WTP's handshake is one round
  trip shorter than Wisp's (client HELLO and server HELLO cross on the wire; the
  relay sends its preface and HELLO the moment the socket opens). That is one
  round trip no amount of loss can hide.
- **Bulk throughput is at parity on a lossy link** (0.97–1.00x) and a few
  percent ahead on a clean one (0.96x). Under loss the carrier's TCP is the
  bottleneck: a lost packet halves the shared congestion window, so the ceiling
  is set by RTT, loss rate and cwnd, not by WTP's windows (256 KiB per stream,
  8 MiB per session — far above cwnd here). Variance is large: an earlier
  5-trial run had 1% loss bulk at 0.82x and another at 1.17x, which is why this
  table uses 9 trials and still reports the full range.
- **No protocol fix is indicated.** The gate asked whether we beat Wisp on a
  lossy link; on what a user feels — time to first byte — we do, and on raw
  throughput we are not behind.

## Carrier coupling on both relays — `coupling.mjs`

Draft 01 §16 and §17 issue 6 ask what one stalled stream costs its 63 neighbours,
and `docs/v2-plan.md` A6 asks the same question of both relays before draft 02
fixes carrier binding. The method is the same emulated TCP path as above and the
same client: 64 streams of 256 KiB, 1% loss, 40 ms RTT, one stream reading 8 KiB
and then stopping for good, every response checked byte for byte. `RELAY=node`
runs the Node reference in-process; `RELAY=posthouse` runs the `cargo build
--release` binary on the same link and samples its process RSS.

```sh
cargo build --release --manifest-path posthouse/Cargo.toml   # the pinned getwtp/posthouse tag
TRIALS=9 node bench/coupling.mjs                              # Node reference
RELAY=posthouse POSTHOUSE_DIR=posthouse TRIALS=9 node bench/coupling.mjs   # Rust relay
node ../posthouse/bench/coupling-wt.mjs   # WebTransport, 32 streams, 5% loss
```

The Rust relay is [getwtp/posthouse](https://github.com/getwtp/posthouse) now.
Benches that compare it against the reference stay here and find its binary
through `POSTHOUSE_DIR`, `POSTHOUSE_BIN`, or the `posthouse/` checkout CI makes;
the benches that measure the relay alone (its soak, its carrier gates,
WebTransport coupling) live in that repository and are invoked by path.

Run 50357475813 (`posthouse` v0.1.6, ubuntu-26.04, AMD EPYC 7763 64-Core, Node
22.24.0, 2026-12-18), medians with their min–max over **9 trials**; every run
byte-identical:

| 64 × 256 KiB, 1% loss, 40 ms RTT | Node reference | Rust relay (`posthouse`) |
|---|---|---|
| one carrier, no stalled stream | 24.73 s [22.06..26.22] | 24.42 s [23.48..27.90] |
| one carrier, one stalled stream | 25.10 s [22.14..27.87] | 23.06 s [21.32..26.07] |
| two carriers, one stalled stream | 12.38 s [11.86..13.33] (2.03×) | 12.60 s [11.29..15.12] (1.83×) |
| stalled stream alone on its own carrier | 23.95 s [23.15..26.67] | 23.77 s [20.33..25.12] |
| peak sampled relay RSS, row medians | 144–214 MiB (in-process, counts the client too) | 18.4–19.3 MiB, over a 3.9 MiB idle relay |

The spread here is wider than the differences between the rows the measurement is
used to argue about, so a point figure would be false precision; the median is
named because the bench prints one, and the range is beside it for the same
reason. The carrier ratio in brackets is the bench's own: the stalled
one-carrier median over the two-carrier median. `coupling.mjs` starts a
`posthouse` per trial and hedges each row's peak against that relay's idle
baseline (`wayfarer#87`), which is why the Rust column is no longer a lifetime
peak.

**At nine trials there is no measurable coupling between streams on one carrier
— within these ranges, and not "no coupling".** `posthouse` reads −5.6% (24417 →
23061 ms) with the unstalled row spanning 23484–27897 ms and the stalled row
21316–26067 ms; the Node reference reads +1.5% (24730 → 25102 ms) with
22056–26219 and 22142–27869 ms. The signs now agree across the two relays, and
both rows still overlap across most of their range: the unstalled range alone is
4.4 s wide against a 1.4 s gap between the two medians, so nothing smaller than
about a second and a half survives nine trials, and a cost smaller than that is
not excluded by this run. **The +16.1% published here from run 50353251425 is
retracted** — it sat inside this same spread — and so did −2.0%, −1.7%, −3.6%
and +9.8% before it, which is why this table is the median of 9 trials rather
than 3. Do not cite a percentage from this row. Per-stream flow control is what
bounds the effect in the design — an unread stream can hold one 256 KiB stream
window, 3% of the 8 MiB session window, and nothing else — and that argument is
about the wire, not about this measurement.

**What a second carrier recovers is capacity, not stall immunity.** The other 63
finish in about half the time on both relays: 24417 → 12599 ms on `posthouse`
(1.94×) and 24730 → 12384 ms on the Node reference (2.00×), both measured against
the unstalled one-carrier row. The ratio in the table's brackets is the bench's
own and divides by the *stalled* one-carrier row instead (1.83× and 2.03×). That
halving is far outside every range above and reads the same in every run recorded
here, so it is the number §16.1 can stand on: two carriers have two congestion
windows, not a cure for a stall. The isolated variant — the stalled stream alone
on one carrier, all 63 on the other — lands at the one-carrier time, which is the
control that says the stall was never the cost. That is A5's question, not A4's,
and it is why carrier binding defaults to pinned, per stream, with the client free
to attach a second carrier.

**Device run (DESKTOP-OKF8SI2, Windows 11, Node 24, Ryzen 5 5500GT; 2 trials
each).** The device reproduces the CI result within its own link penalty:
`posthouse` 34.57 s base [34.12..34.57], 31.76 s stalled [28.10..31.76] (−8.1%),
17.25 s on two carriers (1.84×), 34.80 s with the stalled stream alone on one,
peak relay RSS 23.5–27.1 MiB, every run byte-identical. The Node reference in the
same session: 36.14 s base [30.92..36.64], 33.79 s in the earlier device run.
All four configurations complete at 64 streams.

**What the earlier Windows run measured was the harness, not the relay.** Three
numbers here were once read as one Windows build defect, and all three were the
coupling bench itself:

- **The 2.9–3.6× gap.** The sampler asked the OS for the relay's RSS with a
  PowerShell spawn every 500 ms *in the process that is also the client and the
  emulated link*. The same 64-stream run took 84 s sampled and 36 s not, against
  the Node reference's 36 s. The sample is now asynchronous (it never blocks the
  event loop) and one spawn a second, which is enough for a peak and cheap enough
  not to be timed as the relay's.
- **The `0xFFFFFFFF` exit.** That is Windows' `TerminateProcess(-1)`: a process
  killed from outside, not a relay exit. No stderr, no Windows Error Reporting
  entry and no reproduction in 13 isolated runs, whereas a Rust panic would print
  and exit 101, `abort` would exit 3, a stack overflow would say so and an access
  violation would leave a WER record. The harness now names the configuration,
  trial and exit code of any relay that dies without being asked, and fails the
  run, so this can never again be reported as an opaque exit.
- **The 100-stream soak timeout.** The Rust relay's `test/soak.mjs` sampled the same way,
  synchronously, so its own client was blocked through a 2 s frame deadline; the
  relay was healthy throughout. On Windows the sampler is now opt-in (`--rss`),
  and the default soak completes: 1024 MiB byte-identical in 4.7 s, 100 streams
  in 2.9 s, 30 s of churn alive, peak relay RSS 16.1 MiB measured with `--rss`.

One difference against the Node reference came out of the same reading: the Rust relay's
accepted WebSocket socket never set `TCP_NODELAY`, while `ws` sets it on every
socket it accepts. It is worth no measurable time on this workload (34.57 s with,
34.83 s without) and the relay now sets it for parity, not as a fix. The Windows
gap was the harness in all three forms above.

### WebTransport: one QUIC stream per WTP stream

A2's gate (getwtp/posthouse's `test/webtransport.mjs`) transfers 15 × 1 MiB beside a stalled
stream through a proxy dropping 5% of datagrams both ways; the fifteen neighbours
complete and the stalled stream moves none of its last MiB. That is 16 MiB of
total in-flight data through the 8 MiB session window, so the gate crosses the
window instead of sitting on it.

getwtp/posthouse's `bench/coupling-wt.mjs` runs the same shape at 32 streams × 256 KiB, 5%
datagram loss and no added propagation delay. Completion, run 50353251425
(`posthouse` v0.1.6, ubuntu-26.04, AMD EPYC 7763 64-Core, Node 22.24.0,
2026-12-18), median of 3 trials, every moving stream checked byte for byte:

| | completion | datagrams dropped |
|---|---|---|
| no stalled stream | 2.51 s `[2.26..2.78]` (3.18 MiB/s) | 810 |
| one stalled stream | 2.67 s `[2.56..2.82]` (2.90 MiB/s) | 789 |

Both rows finished with every byte identical. One stalled stream costs its 31
neighbours +6.4% (2514 → 2674 ms), the other direction from the −2.0% this bench
gave on the 2026-12-16 host; the trial ranges overlap, so three trials do not
resolve it and the per-stream layout's stall cost at this concurrency stays
unmeasured rather than zero. The absolute rates are not comparable across the
two hosts either: 3.54 MiB/s there against 3.18 MiB/s here, same 32 streams at
5% datagram loss with no added delay.

**A second three-trial reading, published beside the first and not behind it,**
comes from the nine-trial dispatch in run 50357475813, which re-ran this bench
unchanged at 3 trials: 1.923 s / 2.026 s (+5.4%) beside the 2.51 s / 2.67 s
(+6.4%) from run 50353251425 above, which stays the primary figure, the two
agreeing on sign and on "no measurable stall cost" but 24% apart in absolute time
at the same three trials, which is a difference this workload cannot resolve at
three trials.

**Memory: a stalled stream costs nothing measurable, and the RSS that was
published here was the bench.** A process's `PeakWorkingSet64` is a *lifetime*
peak, and this bench used to start one relay before every row and read that one
process, so each row reported the sum of the rows before it and the row measured
second always looked worse (`wayfarer#87`). `coupling-wt.mjs` now starts a
`posthouse` per trial, reads that process's own peak, and prints the idle
baseline beside it. Device run (DESKTOP-OKF8SI2, Windows 11, Node 24), 3 trials
per row, every moving stream byte-exact:

| stalled of 32 | completion (median) | peak relay working set | idle relay |
|---|---|---|---|
| 0 | 3.48 s `[3.35..3.61]` | 24.9 MiB `[24.5..25.0]` | 9.4 MiB |
| 1 | 3.91 s `[3.11..4.11]` | 24.8 MiB `[24.6..25.6]` | 9.5 MiB |
| 2 | 3.42 s `[3.24..3.48]` | 24.7 MiB `[24.7..25.6]` | 9.5 MiB |
| 4 | 3.47 s `[3.32..3.85]` | 24.8 MiB `[24.7..25.2]` | 9.5 MiB |
| 8 | 3.50 s `[2.94..3.77]` | 25.7 MiB `[24.2..26.0]` | 8.0 MiB |
| 16 | 3.31 s `[3.25..3.60]` | 25.1 MiB `[25.1..25.4]` | 8.0 MiB |

A 32-stream run peaks around 25 MiB over an idle relay of 8–9.5 MiB, and going
from 0 to 16 stalled streams moves that peak 0.8 MiB — inside one row's own
trial range. Windows working-set numbers, comparable only with each other and
not with the Linux host's `/proc` figures above.

**One open question, and it is not a stall.** Reusing one relay for back-to-back
32-stream runs ratchets its working set ~9.5 MiB per run, identical with 0 or 1
stalled streams, still climbing at 15 runs (151.7 MiB) and released to 11.5 MiB
within ~20 s of idling. That is relay lifetime memory, and it is unmeasured:
whether it is state held past carrier close or the host heap keeping freed pages
takes an allocator counter and a churn soak, not this bench (`wayfarer#92`).

**This row replaces a set of figures that were never measurements.** The bench
read its timing with `/ms=(\d+)/`, which matched `streams=32`, so "0.0% stall
cost, 32 ms in both configurations, 242 MiB/s" was the stream count compared with
itself, and the RSS figures it was published beside came from a run that ended
early. The completion times above are its first real ones; the RSS column it
carried is withdrawn above.

**Do not compare this row with the WebSocket carrier's.** The two use different
parameters — 32 streams at 5% loss with no added delay here, 64 streams at 1%
loss with 40 ms RTT there — so the 3.18 MiB/s above and the 0.6–0.7 MiB/s of the
one-carrier rows in the §16 table are not a comparison of carriers. A
like-for-like run is a separate piece of work.

One limit found while building that bench, now fixed:

- **The carrier was closed as idle while it was writing.** The relay's connection
  idle timeout counted inbound frames only, so a carrier draining a slow origin
  into a peer with nothing left to say was reaped mid-transfer. Draft 01 §12
  defines that timer as "no frames at all"; the relay now counts written frames
  too (`wayfarer#83`). The "drains 8 MiB and stops" this section first carried was
  not a measurement — see draft 02 §16.3.

And one still open:

- With 20 ms one-way delay added to the datagram proxy the run does not complete
  at 5% loss. With the idle fix in place the relay is verifiably idle for 38 s —
  no frames in either direction — while the client has its 8 MiB queued in QUIC
  and has opened no per-stream stream yet. That is a path-throughput question
  about this harness, not a relay accounting one. Filed as
  [#86](https://github.com/getwtp/wayfarer/issues/86) with the evidence; owner,
  nobody yet.

## Priorities — `fairness.mjs`

`docs/v2-plan.md` A4 asks whether priorities and pacing earn their complexity.
Answered here on the same emulated path, with every response checked byte for
byte.

```sh
node bench/fairness.mjs    # 64 bulk streams, then small requests behind them
```

**What priorities fix is the queue behind bulk traffic.** A 1 KiB response opened
700 ms into 64 bulk streams on a 1% loss carrier waited up to 27.6 s for its first
byte from the unstyled relay, which writes every stream straight into the
WebSocket. With bounded per-stream queues and weighted round-robin it waits up to
5.1 s, and the relay holds 1.00 MiB instead of 7.81 MiB:

| 64 bulk streams + 4 small requests, 1% loss | unstyled relay | scheduled relay |
|---|---|---|
| worst first byte, any small request | 27613 ms | 5106 ms |
| median first byte | 4780 ms | 3748 ms |
| peak bytes held in the carrier | 7.81 MiB | 1.00 MiB |
| bulk completion (median of 3) | 35058 ms | 33124 ms |

3 trials per column, 512 KiB per bulk stream, same origin, same link, all
responses byte-identical. The remaining 3–5 s is the emulator's own queue on the
path — a clean 2 ms link puts the same request at 32 ms — so what the relay
removed is the part the relay was holding.

The weight ratio itself is measured off the wire in `relay/test/priority.test.mjs`
and getwtp/posthouse's `src/sched.rs`: with one carrier window of credit to spend, a stream
weighted 8 gets more than three times the bytes of one weighted 1, and no child's
bytes precede a live parent's.

## Published throughput and memory — the CI bench host

The numbers below are a run of [`.github/workflows/bench.yml`](../.github/workflows/bench.yml)
on the `posthouse` `v0.1.6` pin — [run 50353251425](https://github.com/getwtp/wayfarer/actions/runs/50353251425) —
on GitHub's `ubuntu-latest` image (`ubuntu-26.04`, AMD EPYC 7763 64-Core, Node 22.24.0)
on **2026-12-18**, not a local build. Reproduce with:

```sh
gh workflow run bench.yml      # or push a tag matching bench-*
```

Wall-clock rates on a shared runner are a distribution: the Rust relay's own
range is 823–1128 MiB/s across seven interleaved trials. The per-core claim is
therefore **MiB per relay-CPU-second**, the relay process's own `utime + stime`,
which the client and the kernel copy cannot flatter. Trials are interleaved by
trial, not by relay, so a drift hits both equally.

Every absolute figure in this section is a property of that host. The set this
one replaces was measured on an EPYC 9V74 against the in-tree `relayd/` at
`7a016898`, before the relay moved to `getwtp/posthouse`, so it is a different
machine and a different tree; no row below is a comparison with it.

### Throughput, one stream

| 256 MiB, Rust `wtp` client, 7 trials | Node reference | Rust relay, 1 thread | Ratio |
|---|---|---|---|
| wall median | 507.9 MiB/s (325–586) | 977.1 MiB/s (823–1128) | 1.92× |
| per relay-CPU-second | 474 MiB/s | 1067 MiB/s | **2.25×** |

| 128 MiB, Node WTP client, 5 trials | Node reference | Rust relay, 1 thread | Ratio |
|---|---|---|---|
| wall median | 507.9 MiB/s (236–566) | 592.6 MiB/s (464–627) | 1.17× |
| per relay-CPU-second | 441 MiB/s | 1164 MiB/s | **2.64×** |

The Node client brings both relays within 17% of each other, so its wall column
says more about the client than the relays; the Rust client's wall column is the
one that sees the relay, and its per-CPU column is the one the plan's gate is
about. The JS client's Rust figure reads 592.6 here against 653.1 there: the
reference fell from 633.7 to 507.9 in the same step, so that is the runner and
not the relay, and it is why only the ratio is quoted.

### Soak, 1 GiB and 100 streams

getwtp/posthouse's `test/soak.mjs` spawns each relay as its own process and samples that
process's RSS, so the two memory figures are like for like. Every transfer is
hashed and compared byte for byte.

| | Node reference | Rust relay (`posthouse`) |
|---|---|---|
| 1 GiB byte-identical | 3.19 s (320.7 MiB/s) | 3.15 s (325.0 MiB/s) |
| 100 × 256 KiB, concurrent | 0.28 s | 0.23 s |
| 30 s of stream churn | alive | alive |
| **peak relay RSS** | **117.4 MiB** | **12.7 MiB** |

The Rust relay uses 9.2× less memory under the soak and 2.25–2.64× less CPU per
byte, and the one large stream through this JS client is now at parity (325.0
against 320.7 MiB/s) rather than behind it. The ten-minute soak stays manual; on
this device the Node reference passed it and the Rust relay could not run 100
streams on Windows (see the device note above).

One row moved between the two sets for a reason the runner does not explain, so
it is stated rather than attributed: the Rust relay's 1 GiB transfer went from
221.2 to 325.0 MiB/s while the reference moved 316.2 to 320.7. The reference is
the control for the host and it barely moved, so the change is in the relay's own
path between the in-tree `relayd` and `posthouse` v0.1.6, not in the machine. The
soak prints one run per relay and no trial range, so nothing here says how much
of it is noise.

## Caveats

This is an emulation on one machine, not a field test across a real lossy
network. A real-path comparison would add jitter, reordering, SACK, receiver
window limits and the browser's own TCP, none of which the emulator models. The
qualitative conclusions — one round trip less, parity once TCP is the bottleneck
— are the ones the design predicts and are what the model supports.
