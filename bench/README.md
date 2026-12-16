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

## Carrier coupling and priority — `coupling.mjs` and `fairness.mjs`

Draft 01 §16 and §17 issue 6 ask what one stalled stream costs its 63 neighbours,
and `docs/v2-plan.md` A4 asks whether priorities and pacing earn their complexity.
Both are answered here, on the same emulated path, with every response checked
byte for byte.

```sh
node bench/coupling.mjs    # 64 streams, one stalled, 1% loss, 1 or 2 carriers
node bench/fairness.mjs    # 64 bulk streams, then small requests behind them
```

**A stalled stream costs its neighbours nothing measurable.** 64 streams of
512 KiB, 1% loss, 10 ms RTT, one stream reading 8 KiB and then stopping for good:
the other 63 finished in 34.1 s against 34.3 s with no stalled stream (−0.6%,
one trial). Per-stream flow control is what bounds it: an unread stream can hold
one 256 KiB stream window, 3% of the 8 MiB session window, and nothing else.

**What a second carrier recovers is capacity, not stall immunity.** The same 63
streams finish in 17.3 s on two carriers (1.98x) and 35.7 s when the stalled
stream has one carrier to itself — the stall was never the cost. That is A5's
question, not A4's, and it is why carrier binding is worth doing.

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
and `relayd/src/sched.rs`: with one carrier window of credit to spend, a stream
weighted 8 gets more than three times the bytes of one weighted 1, and no child's
bytes precede a live parent's.

## Caveats

This is an emulation on one machine, not a field test across a real lossy
network. A real-path comparison would add jitter, reordering, SACK, receiver
window limits and the browser's own TCP, none of which the emulator models. The
qualitative conclusions — one round trip less, parity once TCP is the bottleneck
— are the ones the design predicts and are what the model supports.
