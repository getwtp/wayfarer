# The channel corpus

One case per channel a browser page can need, run through the **real** service worker and the
**real** relay, on the engines the harness can drive:

```sh
cd relay && npm install && npm run build:wasm    # the WASM core the worker loads
cd corpus && npm install && npx playwright install chromium

node corpus/run.mjs --engines=chromium            # one engine while you work
node corpus/run.mjs --engines=chromium,firefox,webkit
node corpus/run.mjs --case=streaming-chunked      # one case
```

Design and rules: [docs/design/004-corpus-and-attribution.md](../docs/design/004-corpus-and-attribution.md).

## Why it exists

The v2 plan adds a rewriter and a sandbox on top of a proxy that has loaded exactly one real
page. Before either exists, this suite asks a narrower question of every channel: **does our own
stack carry it, and if not, which component do we blame?** A failure that is not attributed to a
component is a failure nobody can act on, so an unattributed one fails the run.

## Verdicts

| Verdict | Meaning |
|---|---|
| `PASS` | The check passed and nothing was known about it. |
| `GAP` | The check failed exactly as the case said it would, with an `owner`. The suite stays green because the failure is known work, not a surprise. |
| `FIXED` | A check the case called broken now passes. Delete its `known` marker so it is guarded from then on. |
| `REGRESSION` | A check failed and the attribution rules blame a component. |
| `UNATTRIBUTED` | A check failed and nothing in the rules explains it. This fails the run. |

The report lives in `corpus/.out/report.json` (ignored by git) and holds the full evidence for
every case: the page snapshot, every request the origin saw with whether the worker carried it,
and the browser console. A verdict is reproducible from that file alone.

## What it reports today

Ten cases, 29 checks: every one passes, on Chromium, Firefox and WebKit.

No case carries a `known` marker any more, so a failure here is news. That is the state the suite was
built to reach, and it took four passes over the same problem:

- `Range` comes back as a real 206 because the worker forwards the page's request headers.
- The cookie round trip works because the worker keeps its own jar for target origins
  (`browser/jar.js`, unit-tested in `browser/jar.test.mjs`).
- `redirect-root-absolute` passes because a `Location` or `Refresh` pointing at the target is mapped
  back inside the prefix (`browser/rewrite.js`, unit-tested in `browser/rewrite.test.mjs`).
- `root-absolute-url` and `stylesheet-root-absolute-url` pass because URL-bearing attributes and CSS
  `url()` values in the body are mapped by the [`rewriter/`](../rewriter/) crate, whose grammar
  corpus is `rewriter/tests/grammar.rs`.

What the body pass does not cover, and what a future case should record as a gap rather than hide: a
URL inside a JavaScript string, a page larger than the worker's 2 MiB rewrite cap, and a cross-origin
URL (left alone on purpose, because that traffic was going direct).

## Adding a case

A case is a data module in `cases/`:

```js
export default {
  id: "streaming-chunked",
  channels: ["streaming"],
  settle: { marker: "chunks" },        // or { fact: "api" }, or null for the load event
  page: () => ({ "/": handler, "/stream": handler }),
  assertions: [{ check: "marker-at-least", key: "chunks", value: 2 }],
};
```

Four rules that are not negotiable:

- **Relative URLs only** for anything that should stay inside the worker. Root-absolute and
  cross-origin URLs are a routing gap with their own case, not a channel failure.
- **`data-wf="name"`** marks an element's text as a fact the checks can read. `window.__wf` holds
  numbers and timings.
- **Checks are named and pure** (`checks.mjs`), never code in the manifest: the manifest is
  third-party-shaped data and the runner executes only checks it owns.
- **A known failure carries an owner and a reason.** `known: { owner: "routing", why: "…" }`. The
  reason is what a reader sees instead of a mystery.

## Not built yet

The live tier — fifty real origins, nightly, attributed failure by attributed failure — is
designed in [004](../docs/design/004-corpus-and-attribution.md) §Tier 2 and does not exist.
This suite is the synthetic tier: deterministic, offline, and owned by us.
