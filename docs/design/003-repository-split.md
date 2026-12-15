# 003 — Repository split

Status: proposal, revised 2026-12-15 after v1.1.0. Applies after v1.0.0, alongside
[the v2 plan](../v2-plan.md).

Wayfarer is one repository today, and it has become four kinds of thing: a wire protocol with
two implementations, a TLS 1.3 library compiled to wasm, a body rewriter compiled to wasm, and a
product that uses all three. v2 adds a Rust production relay and a second carrier. This note says
which seams to cut, why those and not others, and the order that keeps each cut cheap.

## The rule a repository has to satisfy

A repository is a unit of atomic change: two things belong together only if a change to one is
wrong without the change to the other *in the same commit*.

By that rule exactly two groups are glued, and they are glued to different things:

- **The wire, and everything pinned to it** — `docs/protocol/draft-01.md`, `spec/vectors.json`,
  `translator/` (crate `wtp`), `relay/src/protocol.mjs`, the Node reference relay, `bench/`, the
  integration and soak tests. Change a frame and all of those move together, or the two
  implementations disagree. This group is the contract.
- **The TLS library and its ABI** — `wtls/` and the `wts_*` boundary. These are glued to each
  other and to nothing else: the crate has no idea WTP exists, no idea a service worker exists, and
  no idea a proxy exists. That independence is the whole reason it can leave first.

Everything else is the product, and the product is not a library.

## Target layout

| Repository | Contents | Why it is its own repository |
|---|---|---|
| `sectersion/wtp` | `docs/protocol/`, `docs/research/`, `spec/`, `translator/`, the Node reference relay, `bench/`, integration and soak | The contract. Releases as crate `wtp` plus a `wtp.wasm` artifact. Changes with the wire. |
| `sectersion/wtls` | `wtls/`: TLS 1.3 client, the `wts_*` ABI, `wtls.wasm`, its size gate, chain and OCSP tests | A TLS 1.3 client for `wasm32-unknown-unknown` that is useful to anyone with a wasm runtime and a socket. Consumed by the product at a pinned version. |
| `sectersion/rewriter` | `rewriter/`: the body pass and its wasm | A pure function over a response body. Nothing about it is Wayfarer-specific. |
| `sectersion/wayfarer` | `client/`, `browser/`, `c/`, `corpus/`, `docs/guide`, `README`, `CHANGELOG` | The product. Consumes `wtp`, `wtls` and `rewriter` at pinned versions, and can move without a wire change. |
| `sectersion/relayd` | Native relay, WebTransport/QUIC server, policy, soak | A deployable service with its own ops surface. Created at milestone A6, not before. |

Five details that matter more than the table:

- **Do not split by language.** `translator/` (Rust) and the Node codec sitting in one repository,
  passing the same vectors, is the entire enforcement mechanism of rule 3 in
  [AGENTS.md](../../AGENTS.md). Separate Rust and JS repositories would turn a failing vector into
  an issue instead of a red build.
- **`bench/` stays with the transport.** It measures WTP against Wisp over an emulated TCP path; it
  needs the reference relay and the vectors. It is not a product concern.
- **`corpus/` stays with the product.** It measures what real pages need through the service
  worker, which is the product's own claim.
- **The Node reference relay stays with the contract**, not with `relayd`. It is the readable
  implementation every vector is checked against. `relayd` is a second server using the same
  `wtp` codec, which is why there is still one implementation of the wire per language.
- **Design notes follow their component.** `001`–`002` and `004` describe the product and stay
  with it; a design note about the wire moves with the wire.

```mermaid
flowchart LR
  wtp[sectersion/wtp<br/>wire + vectors + reference relay] --> wayfarer
  wtls[sectersion/wtls<br/>TLS 1.3 for wasm] --> wayfarer
  rewriter[sectersion/rewriter<br/>body pass] --> wayfarer
  wtp --> relayd[sectersion/relayd<br/>native relay]
  wayfarer[sectersion/wayfarer<br/>worker, client, C client, corpus]
```

## Order: cut the independent things first

Each phase is shippable on its own and leaves `main` green. The order is not the size of the
piece, it is how much coupling the cut breaks.

**Phase 0 — in the monorepo, no moves.** All prerequisites, all small:

- Vendor `spec/vectors.json` into `translator/` and load it with `include_str!`, keeping the
  repository copy as the source and a test that asserts the two are identical. A published crate
  cannot reach outside its own directory, and this is also what makes `cargo publish` possible.
- Make `wtls` and `rewriter` publishable as they stand: they already depend on nothing in this
  tree, so this is a `CHANGELOG` section, a description, and a tag each (`wtls-v0.2.0`,
  `rewriter-v0.2.0`).
- A CI job that builds `wtp` from a tag and runs the consuming suites against it, so the pin
  mechanism is proven before anything moves.

**Phase 1 — extract `wtls`.** The cheapest cut and the most reusable artifact. Crate, ABI, wasm
build and size gate move together; the product pins a version. Nothing about the wire is involved,
so this can happen while draft 02 is being argued about.

**Phase 2 — extract `rewriter`.** The same shape, smaller, and it proves the pattern a second time.

**Phase 3 — extract `wtp`.** The contract: spec, vectors, translator, JS codec, reference relay,
bench. This is the one that must wait for the wire to settle (A0 and A1), because a split during a
wire change means a version bump and a merge queue per frame.

**Phase 4 — `relayd` when it exists** (milestone A6), never before it.

**Phase 5 — `wayfarer` keeps the product**: `client/`, `browser/`, `c/`, `corpus/`, `docs/guide`.

## What the split costs, and how to pay it early

1. **Consumers need built artifacts.** The C client, the browser harness and the corpus compile
   `wtp` to `wtp.wasm`, and the worker loads `wtls.wasm` and the rewriter. Across repositories
   those become release assets on their tags, downloaded by the consuming CI job.
2. **Pin by version, develop by commit.** `client/Cargo.toml` depends on `wtp = { path = "../translator" }`
   today. After the split it is a version, with a `[patch]` or a `git =` pin to main while work is
   in flight, and a version pin at release. The rule: `wayfarer` never ships a tag that depends on
   an unreleased tag.
3. **Cross-repository CI.** Two jobs, both cheap: the upstream repository runs the consumer suites
   against the product's `main` nightly so breakage surfaces where it was caused; the product runs
   against the pinned tags on every push.
4. **Cross-repository changes.** Two PRs and a pin bump, slower by an hour and correct by
   construction. If a change genuinely cannot be split, that is evidence the seam is wrong, not
   that the rule is wrong.

## Revisit trigger

If the split happens and within a month every second wire change drags a `wayfarer` pull request
behind it, the seam is in the wrong place: move `client/` (the only Rust consumer of `wtp`) into
the contract repository and keep `wayfarer` to browser, C and rewriter. That is a one-way door
worth naming now rather than discovering later.

## Open questions

- Publish the three libraries to crates.io, or consume them as git tags? Start with tags; publish
  when someone outside the project wants them.
- Does the JavaScript face over `wtp.wasm` live with the contract or with the product? It is a
  thin binding, and it is what the C client's host and the harness both use.
- Does `relayd` share the Node relay's policy tests or fork them?
