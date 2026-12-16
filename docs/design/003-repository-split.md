# 003 — Repository split

Status: decided, revised 2026-12-16 after Phase 5. Org is [getwtp](https://github.com/getwtp);
Phases 1–5 are done (`wtls`, `rewriter`, `translator`, `http`, `posthouse`), each with its
pinned-copy or pinned-tag job green before the cut. Applies alongside
[the v2 plan](../v2-plan.md).

Wayfarer is one repository today, and it has become four kinds of thing: a wire protocol with
two implementations, a TLS 1.3 library compiled to wasm, a body rewriter compiled to wasm, and a
product that uses all three. v2 adds a Rust production relay and a second carrier. This note says
which seams to cut, why those and not others, and the order that keeps each cut cheap.

## The rule a repository has to satisfy

A repository is a unit of atomic change: two things belong together only if a change to one is
wrong without the change to the other *in the same commit*.

Two groups are glued, and one of them is glued only to itself:

- **The wire, and everything pinned to it** — `docs/protocol/`, `spec/vectors.json`,
  the Node reference relay (`relay/`), and the tests that check both implementations against the
  same vectors. Change a frame and all of those move together, or the two implementations
  disagree. This group is the contract, and it is `wayfarer` itself.
- **The TLS library and its ABI** — `wtls` and the `wts_*` boundary. Glued to each other and to
  nothing else: the crate has no idea WTP exists, no idea a service worker exists, no idea a
  proxy exists. That independence is the whole reason it left first.

Everything else is a library that implements or uses the wire, or the product.

## Target layout

| Repository | Contents | Why it is its own repository |
|---|---|---|
| `getwtp/wayfarer` | `docs/protocol/`, `docs/research/`, `spec/vectors.json`, `relay/` (Node reference + codec), `bench/`, integration and soak, `corpus/`, `browser/`, `c/`, `docs/guide`, `README`, `CHANGELOG` | The contract and the product: the golden vectors, the readable reference implementation, and the things that prove them. A wire change is one commit here, in two languages, and CI fails if they disagree. |
| `getwtp/translator` | `translator/`: the Rust core (crate `wtp`), the `waf_*` C ABI, `wtp.wasm` | A library for anyone with a socket and a wasm runtime. Releases a crate and an artifact; pins the vectors it implements. **Done: v1.1.0.** |
| `getwtp/wtls` | TLS 1.3 client, the `wts_*` ABI, `wtls.wasm`, its size gate, chain and OCSP tests | A TLS 1.3 client for `wasm32-unknown-unknown`. Consumed by the browser path at a pinned tag. **Done: v0.1.0.** |
| `getwtp/http` | `client/`: HTTP/1.1 over a WTP stream, the TLS channel glue, `wayfarer fetch` | The HTTP/HTTPS layer: a client library that uses the protocol and does not define it. |
| `getwtp/rewriter` | `rewriter/`: the body pass and its wasm | A pure function over a response body. Nothing about it is Wayfarer-specific. **Done: v0.1.0.** |
| `getwtp/posthouse` | Native relay, WebTransport/QUIC server, policy, soak | A deployable service with its own ops surface. **Done: v0.1.0**, cut once milestone A6 closed. |

Five details that matter more than the table:

- **The vectors do not split from the two implementations by accident.** `translator` vendors
  `spec/vectors.json` with `include_str!` and a test that asserts its copy is byte-identical to
  the contract's; `wayfarer` runs the crate's vector suite in a cross-repository CI job on every
  push. A failing vector is a red build in both places, not an issue. This is the mechanism that
  makes the cut safe, and it comes **before** the translator moves.
- **The Node reference relay stays with the contract**, not with `posthouse`. It is the readable
  implementation every vector is checked against, and it belongs in the same commit as the
  vectors.
- **`bench/` stays with the contract.** It measures WTP against Wisp over an emulated TCP path; it
  needs the reference relay and the vectors.
- **`corpus/` and `browser/` stay with the product.** They measure what real pages need through
  the service worker, which is the product's own claim.
- **Design notes follow their component.** `001`–`002` and `004` describe the product and stay
  with it; a design note about the wire stays with the wire.

```mermaid
flowchart LR
  wayfarer[getwtp/wayfarer<br/>vectors + reference relay + product] --> translator[getwtp/translator<br/>crate wtp + wtp.wasm]
  translator --> wayfarer
  wtls[getwtp/wtls<br/>TLS 1.3 for wasm] --> wayfarer
  rewriter[getwtp/rewriter<br/>body pass] --> wayfarer
  http[getwtp/http<br/>HTTP over WTP] --> wayfarer
  translator --> posthouse[getwtp/posthouse<br/>native relay]
```

## Order: cut the independent things first

Each phase is shippable on its own and leaves `main` green. The order is not the size of the
piece, it is how much coupling the cut breaks.

**Phase 0 — the prerequisites, in the monorepo.** Small, and every later cut depends on one of
them:

- Vendor `spec/vectors.json` into `translator/` with `include_str!`, keeping the repository copy
  as the source and a test that asserts the two are identical. **Done**, plus the parity job:
  `vectors-parity` in `.github/workflows/ci.yml` diffs the pinned `tests/vectors.json` against
  `spec/vectors.json` on every push.
- Make each library publishable as it stands: description, changelog section, licence text inside
  the crate, a tag each. **`wtls` is done** (`getwtp/wtls`, `v0.1.0`, `wtls.wasm` attached to the
  release).
- A CI job per cut that builds the library from its tag and runs the consumer against it, so the
  pin is proven before anything moves.

**Phase 1 — `wtls` — done.** Extracted with its history, its `wts_*` ABI, its wasm build and its
size gate. The browser path now downloads `wtls.wasm` from the `v0.1.0` release asset
(`browser/fetch-wtls.mjs`) instead of building a crate from this tree.

**Phase 2 — `rewriter` — done.** Extracted the same way, smaller: [getwtp/rewriter](https://github.com/getwtp/rewriter)
at `v0.1.0`, and the worker downloads `rewriter.wasm` from that release
(`browser/fetch-rewriter.mjs`) instead of building it here.

**Phase 3 — `translator` — done.** The cut with a real hazard, because it separates the Rust core
from the JS codec that shares its vectors. It moved only after both safeguards existed:
[getwtp/translator](https://github.com/getwtp/translator) at `v1.1.0`, with the vendored vectors
inside the crate and the parity job here. The tree now loads `browser/wtp.wasm` from that release
(`browser/fetch-wasm.mjs`), and the HTTP layer, [getwtp/http](https://github.com/getwtp/http), pins
the crate by tag.

**Phase 4 — `http` — done.** `client/` moved to [getwtp/http](https://github.com/getwtp/http) at
`v1.1.0` once the translator was pinned. The package is `wayfarer-http` because `wayfarer` is the
product and this is one layer of it; the binary keeps the product name, so the command is still
`wayfarer fetch`. Its end-to-end tests find the reference relay through `WTP_RELAY_DIR` or a
sibling checkout, because the relay is another repository now.

**Phase 5 — `posthouse` — done.** A6 closed with the interop matrix green at 22
cells, so the cut was made at [getwtp/posthouse](https://github.com/getwtp/posthouse),
`v0.1.0`. It carries both directory names' history (`relayd/` before the rename,
`posthouse/` after it) and consumes the wire as `wtp` at tag `v1.7.0`.

What the cut actually did, beyond moving the crate:

- **The comparison benches stayed.** `interop/matrix.mjs` executes the A6 cells
  here, and `bench/posthouse-throughput.mjs` is the per-core comparison against
  the Node reference; both build `getwtp/posthouse` from the pinned tag
  (`POSTHOUSE_DIR`/`POSTHOUSE_BIN`, or the `posthouse/` checkout CI makes).
  `bench/coupling.mjs` on the WebSocket side and `browser/test-webtransport.mjs`
  find the same binary the same way.
- **The relay's own gates went with it.** Unit and wire tests, interop,
  datagrams, the WebTransport carrier gate, the soak and the WebTransport
  coupling bench run in `getwtp/posthouse`, against this tree's reference relay
  found through `WTP_RELAY_DIR` or a sibling `wayfarer/` checkout — the same
  mechanism `http` uses, pointed the other way.
- **Two fixtures are now vendored, not just one.** `spec/vectors.json` is
  `posthouse/tests/vectors.json`, and the address parity table moved to
  `relay/test/address-table.json` (its Node assertion is
  `relay/test/address.test.mjs`) with `posthouse/tests/address-table.json` as the
  copy. `vectors-parity` diffs both copies against the pinned tag, so neither can
  drift.
- **CI stays named the same on purpose.** `posthouse` (the pinned tag is built
  and its own suite run) and `interop` (the matrix, against the tag) exist in
  both repositories; the job names the docs cite still mean the same thing.

Two things the note did not anticipate:

- **The address table is a third contract fixture.** The rule about the wire
  applies to it unchanged: the expected answers are the Node egress gate's, so
  the table is the contract's, and the Rust port is tested against a vendored
  copy rather than a copy that can drift.
- **The contract had no release tag that contains the v2 wire.** `wayfarer`'s
  last real release is `v1.1.0` (2026-12-15), and its `relay/` predates version 2
  and resumption, so `getwtp/posthouse`'s CI pins this repository by commit
  (`df45e80`, the split base) until a release is tagged from here. Pinning by tag
  is the intended end state.
- **A shared clone's tag refs are not a repository's tags.** Every split-out
  crate keeps `origin` on `wayfarer` and adds a `*-repo` remote; fetching tags
  from those remotes writes their `v*` tags into that one object database. In
  this device's clone, `v1.2.0`–`v1.7.0`, `v0.1.0` and `v2.0.0` resolve to
  translator, wtls and http commits, while `getwtp/wayfarer` itself carries only
  `v1.0.0` and `v1.1.0`. The remote is not wrong; the local view is. Read a tag
  with `gh api repos/<owner>/<repo>/git/ref/tags/<name>` before pinning,
  deleting, or trusting one.

## What the split costs, and how to pay it early

1. **Consumers need built artifacts.** The browser path loads `wtls.wasm` and the rewriter, and the
   C client compiles `wtp` to `wtp.wasm`. Across repositories those are release assets on their
   tags, downloaded by the consuming CI job — `browser/fetch-wtls.mjs` is the first one.
2. **Pin by version, develop by commit.** Before the split, the client's `Cargo.toml` depended on
   `wtp = { path = "../translator" }`. It is a tag pin now,
   `wtp = { git = "https://github.com/getwtp/translator", tag = "v1.2.0" }`, with a `[patch]` or a
   `git =` pin to a commit while work is in flight and back to a tag at release. The rule:
   `wayfarer` never ships a tag that depends on an unreleased tag.
3. **Cross-repository CI.** Two jobs, both cheap: the contract repository runs the library's
   vector suite nightly so breakage surfaces where it was caused; the product runs against the
   pinned tags on every push.
4. **Cross-repository changes.** Two PRs and a pin bump, slower by an hour and correct by
   construction. If a change genuinely cannot be split, that is evidence the seam is wrong, not
   that the rule is wrong.

## Tags, and one clone that carries several repositories

A tag belongs to a repository, but this crew's checkout layout does not keep them
apart. Each split-out crate keeps `origin` on `wayfarer` and adds a `<name>-repo`
remote, so fetching tags from those remotes writes translator, wtls and http
`v*` tags into one object database. On 2026-12-16 that made this device's
`v1.1.0` resolve to the translator's tree while getwtp/wayfarer's own `v1.1.0`
was correct, and a local-only artifact was nearly reported — and acted on — as a
polluted remote namespace.

The rule this note leaves behind: **in a split checkout, fetch with `--no-tags`**
(or keep one clone per repository), and read a tag you are about to pin with
`gh api repos/<owner>/<repo>/git/ref/tags/<name>` rather than `git tag` in the
shared clone. Prefixes are not the fix: three repositories legitimately share
version numbers (`wtls` and `rewriter` are both at `v0.1.0`, and the
`translator`/`http` lines overlap with wayfarer's), so a prefix scheme would have
to be org-wide and would still not repair an already-fetched ref.

## Revisit trigger

If the split happens and within a month every second wire change drags a library pull request
behind it, the seam is in the wrong place: fold the affected library back into `wayfarer` rather
than paying the queue. That is a one-way door worth naming now rather than discovering later.

## Open questions

- Publish the three libraries to crates.io, or consume them as git tags? Start with tags; publish
  when someone outside the project wants them. `wtls` is tagged and shipping its asset.
- Does the JavaScript face over `wtp.wasm` live with the contract or with the library? It is a
  thin binding, and it is what the C client's host and the harness both use. Proposed: with the
  translator, once the ABI is its own artifact.
- ~~Does `posthouse` share the Node relay's policy tests or fork them?~~ Answered
  by the split: the shared table is the contract's, the Node assertion lives here
  and the Rust port's assertion lives there, and the two copies are diffed. The
  behaviour itself is still asserted through the wire in each repository.
