# Benchmark: WTP against Wisp over a lossy link

[docs/v1-scope.md](../v1-scope.md) ends with a stop-and-fix condition: "If we
don't beat Wisp on a lossy link at the first gate, we stop and fix the
protocol." This page is how that gate is tested and what it found.

```sh
(cd relay && npm run build:wasm)
(cd bench && npm install)
node bench/bench.mjs             # 5 trials per point
TRIALS=9 node bench/bench.mjs    # tighter median
```

## What runs

`bench/` compares, over identical emulated paths:

- **WTP**: the reference relay (`relay/src/relay.mjs`) and the WASM translator
  driven through its C ABI (`bench/wtp-driver.mjs`).
- **Wisp**: the reference implementation, `@mercuryworkshop/wisp-js` 0.5.4,
  server and `ClientConnection`, default options, Wisp v2. It is a benchmark
  baseline only — LGPL-3.0, installed in `bench/`, untouched by the data path.

Both dial the same local HTTP origin through their own relay and every response
is compared byte for byte with what the origin sent.

Two scenarios, each timed from the start of the connect to completion:

| Scenario | What it measures |
|---|---|
| `small` — one 256-byte response, connection included | time to first byte: handshake + request |
| `bulk` — four streams of 512 KiB, connection included | sustained transfer with four streams on one carrier |

## The lossy link

`bench/emulator.mjs` is a TCP proxy whose directions each act like a TCP sender
on a bad path: writes are cut into 1400-byte packets held for a 20 ms one-way
delay, a fraction are lost, a lost packet is retransmitted after one round trip
when others are in flight (fast retransmit) or after the 200 ms RTO when it was
alone (tail loss), delivery is in order so everything behind a loss waits, and
the bytes in flight are capped by a congestion window that starts at 10 packets,
grows by one MTU per round trip and halves on loss.

It is a model, not kernel TCP — no SACK, no delayed ACKs, no receive window
limit — and both protocols ride copies with identical parameters.

## Result — 9 trials per point, median [min..max], 40 ms RTT

| Link | Scenario | WTP | Wisp | WTP / Wisp |
|---|---|---|---|---|
| clean, 0% loss | small | 126 ms [126..134] | 190 ms [188..191] | **0.67x** |
| clean, 0% loss | bulk | 1583 ms [1578..1586] | 1648 ms [1635..1653] | **0.96x** |
| 1% loss | small | 127 ms [124..128] | 191 ms [187..380] | **0.66x** |
| 1% loss | bulk | 4469 ms [3714..5069] | 4461 ms [3424..5133] | 1.00x |
| 3% loss | small | 127 ms [122..129] | 191 ms [188..775] | **0.66x** |
| 3% loss | bulk | 7949 ms [7193..9511] | 8191 ms [7009..9151] | **0.97x** |

All responses byte-identical.

## What it says

- **Time to first byte: WTP wins everywhere, loss or not** — one third less
  time for a small request. WTP's handshake is one round trip shorter than
  Wisp's: both sides send HELLO the moment the socket opens, so they cross on
  the wire instead of the client waiting for the server's.
- **Bulk on a lossy link: parity** (0.97–1.00x), and a few percent ahead on a
  clean link. Under loss the carrier's TCP sets the ceiling — every lost packet
  halves the shared congestion window — and WTP's windows (256 KiB/stream,
  8 MiB/session) are far above the congestion window the emulator allows. The
  measurement is noisy: a 5-trial run had 1% loss bulk at 0.82x once and 1.17x
  another time, which is why the table uses 9 trials and shows the spread.
- **No protocol fix is indicated**: we beat Wisp on the metric a user feels on a
  lossy link, and are not behind on raw throughput.

The honest limit: this is an emulated path on one machine, not a field trial.
Real links add jitter, reordering, SACK, receive-window effects and the
browser's own stack. The two conclusions — a round trip saved, and parity once
TCP is the bottleneck — are what the design predicts.
