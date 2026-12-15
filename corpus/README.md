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

Nine cases, 27 checks: 26 pass, one known gap — the same result on Chromium, Firefox and WebKit.

- **`root-absolute-url`** — a `http://host/path` subresource leaves the worker prefix entirely and
  lands on the harness 404. Relative URLs stay inside it.

That case is the attribute half of the rewriter's requirements list, in the order the corpus found
it, which is exactly what this suite is for. Three former gaps are guards now: `Range` comes back as
a real 206 because the worker forwards the page's request headers, the cookie round trip works
because the worker keeps its own jar for target origins (`browser/jar.js`, unit-tested in
`browser/jar.test.mjs`), and `redirect-root-absolute` passes because the worker maps a `Location` or
`Refresh` that points at the target back inside the prefix (`browser/rewrite.js`, unit-tested in
`browser/rewrite.test.mjs`). The response body is still the origin's; only those two headers are
mapped, and a URL that leaves the target is left exactly as sent.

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
