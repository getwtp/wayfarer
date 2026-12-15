# 003 — Repository split

Status: proposal, 2026-12-15. Applies after v1.0.0, alongside [the v2 plan](../v2-plan.md).

Wayfarer is one repository today. It should not stay one, because v2 roughly triples it:
a rewriter crate, a page corpus, a Rust production relay, and a second carrier. This note
says which seams to cut, why those and not others, and when cutting them is cheap.

## The rule a repository has to satisfy

A repository is a unit of atomic change. Two things belong together only if a change to one
is wrong without the change to the other *in the same commit*.

By that rule, exactly one group is glued: the wire format and everything pinned to it.

- `docs/protocol/draft-01.md` — normative prose.
- `spec/vectors.json` — golden vectors.
- `translator/` — the Rust core, crate `wtp`.
- `relay/src/protocol.mjs` — the JavaScript codec.
- `relay/` — the Node reference relay that exercises both.

Change a frame and all of those move or the two implementations disagree. Split them across
repositories and every wire tick becomes a merge queue with a version bump in the middle.
Nothing else in the tree has that property.

## Target layout

| Repository | Contents | Why it is its own repository |
|---|---|---|
| `sectersion/wtp` | `docs/protocol/`, `docs/research/`, `spec/`, `translator/`, the Node reference relay, `bench/`, integration and soak tests | The contract. Releases as crate `wtp` plus a `wtp.wasm` artifact. Changes with the wire. |
| `sectersion/wayfarer` | `client/`, `browser/`, `c/`, `rewriter/` (v2), the page corpus, `docs/guide`, the README | The product. Consumes `wtp` at a pinned version and can move without a wire change. |
| `sectersion/relayd` | Native relay, WebTransport/QUIC server, policy, soak | A deployable service with its own ops surface. Created at milestone A6, not before. |

Three details that matter more than the table:

- **`bench/` stays with the transport.** It measures WTP against Wisp over an emulated TCP
  path; it needs the reference relay and the vectors. It is not a product concern.
- **The Node reference relay stays with the contract**, not with `relayd`. It is the readable
  implementation every vector is checked against. `relayd` is a second server using the same
  `wtp` codec, which is why there is still one implementation of the wire per language.
- **Design notes follow their component.** `docs/design/001`–`002` and `004` describe the
  product and stay with it; a design note about the wire moves with the wire.
- **Do not split by language.** `translator/` (Rust) and the Node codec sitting in one
  repository, passing the same vectors, is the whole enforcement mechanism of rule 3 in
  [AGENTS.md](../../AGENTS.md). Separate Rust and JS repositories would turn a failing vector
  into an issue instead of a red build.

## What the split costs, and how to pay it early

1. **The crate has to carry its vectors.** `translator/tests/vectors.rs` reads
   `../spec/vectors.json` today. A published crate cannot reach outside its own directory:
   vendor `spec/vectors.json` into `translator/` and load it with `include_str!`, keeping the
   repository copy as the source and a test that asserts the two are identical. This is
   worth doing now, in the monorepo, because it is also what makes `cargo publish` possible.
2. **Consumers need a built WASM core.** The C client, the browser harness and the integration
   tests compile `wtp` to `wtp.wasm`. Across repositories that becomes a release asset on the
   `wtp` tag, downloaded by the consuming CI job.
3. **Pin by version, develop by commit.** `client/Cargo.toml` depends on
   `wtp = { path = "../translator" }`. In the split it becomes a version, with a `[patch]` or a
   `git =` pin to `wtp` main while v2 work is in flight, and a version pin at release.
   The consumption rule: `wayfarer` never depends on unreleased `wtp` main for a tag it ships.
4. **Cross-repository CI.** Two jobs, both cheap: `wtp` CI runs the consumer suites against
   `wayfarer` main nightly so breakage surfaces upstream; `wayfarer` CI runs against the pinned
   `wtp` tag on every push.

## When to cut

- **Now (in the monorepo):** the vector vendoring, a CI job that builds `wtp` from a tag,
  and keeping `relay/src/protocol.mjs` free of imports so it can move as one file with its
  vector test. All small, none risky, all prerequisites.
- **After milestone A1 (compatibility core), before B2 and A6.** A0 changes spec, vectors and
  both codecs together, which is exactly the change that must not be spread over two
  repositories, so the split waits for it. A1 then moves the client's handshake too, so it is
  the last wire tick that is cheap to do in one tree. After A1 the rewriter, the corpus and
  `relayd` arrive, and the repository stops being small enough to split casually.
- **Not before the v2 wire format is settled.** A split during A0/A1 would mean a version bump
  and a merge queue per frame.

## What does not move

- `docs/guide` stays with the product; the protocol draft and design notes stay with the
  contract. A separate docs repository has no atomic unit to protect.
- `.github/workflows/ci.yml` is per repository. An organization-level repository is only for
  shared actions, not for the suites themselves.
- `CHANGELOG.md` is per repository, versioned semantically, with one release train:
  `wtp` tags first, `wayfarer` pins that tag, `relayd` follows the same tag as the core.

## Revisit trigger

If the split happens and within a month every second wire change drags a `wayfarer` pull
request behind it, the seam is in the wrong place: move `client/` (the only Rust consumer of
`wtp`) into the contract repository and keep `wayfarer` to browser, C and rewriter. That is a
one-way door worth naming now rather than discovering later.
