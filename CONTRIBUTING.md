# Contributing to Wayfarer

Thanks for helping. Wayfarer is protocol-first: the spec and golden vectors lead, both
implementations follow, and the relay stays a byte forwarder. Read
[AGENTS.md](AGENTS.md) and the docs it lists before changing code.

## Standard workflow

Wayfarer uses the usual fork → branch → commit → pull request → merge flow. You do not
need write access to this repository.

### 1. Fork and clone

Fork `sectersion/wayfarer` on GitHub, then clone your fork and add this repository as
`upstream`:

```sh
git clone https://github.com/<your-account>/wayfarer.git
cd wayfarer
git remote add upstream https://github.com/sectersion/wayfarer.git
git fetch upstream
```

Keep your local `main` in sync with upstream before starting work:

```sh
git switch main
git pull --ff-only upstream main
```

### 2. Create a topic branch

Create one branch per change, from up-to-date `main`:

```sh
git switch -c fix/relay-window-accounting
```

Name it for the change, not the person: `feat/`, `fix/`, `docs/`, `protocol/`, `ci/` are
good prefixes.

### 3. Make the change

- For anything on the wire, follow spec → `spec/vectors.json` → both implementations.
  Never change an implementation to match a convenience or edit the spec to match code.
- Add or update tests in the same commit as the behaviour. Name tests for the behaviour.
- Keep files small and responsibilities separate; follow the existing module split.
- Do not add dependencies to the data path without a stated reason.
- Do not commit `node_modules/`, `target/`, editor state, secrets or generated bundles.
- Code is AGPL-3.0-only; the protocol and vectors are CC BY 4.0. By contributing you agree
  to license your contribution under the same terms.

### 4. Run the checks

All of these must be green before you open or update a pull request:

```sh
cd relay && npm install && npm test && cd ..
cd relay && npm run test:integration && cd ..
node c/build.mjs && node c/test.mjs
node browser/test.mjs
node --test browser/jar.test.mjs browser/rewrite.test.mjs
cd corpus && npm install && npx playwright install chromium && node run.mjs --engines=chromium && cd ..
```

The Rust libraries are separate repositories — [translator](https://github.com/getwtp/translator),
[rewriter](https://github.com/getwtp/rewriter), [wtls](https://github.com/getwtp/wtls),
[http](https://github.com/getwtp/http) — so their suites run in their own checkouts:
`cargo test && cargo clippy --all-targets && cargo fmt --check` there. A change to a library is
two pull requests and a pin bump here, in that order.

CI in [.github/workflows/ci.yml](.github/workflows/ci.yml) runs the vectors parity check against
the pinned translator tag, the relay, the integration suite, the C client, the browser, the
corpus, a short soak and one benchmark trial. Run the full `npm run test:all` after touching flow
control, window arithmetic or the handshake.

### 5. Commit

Use an imperative subject under about 70 characters, a scope prefix and a body that explains
why:

```
translator: bound writes by peer credit

Without this a sender can spend credit it does not have and overrun
the receiver's window buffer.
```

Common scopes are `protocol:`, `relay:`, `translator:`, `client:`, `c:`, `browser:`,
`bench:`, `spec:`, `ci:`, `docs:`.

**Always push after every commit.** A commit is not finished until the branch is pushed to
your fork:

```sh
git push -u origin fix/relay-window-accounting
```

### 6. Open a pull request

Open the pull request against `sectersion/wayfarer` `main` from your topic branch. In the
description include:

- what changed and why;
- the spec/vector impact, if any;
- which checks you ran and their results;
- the issue it closes, if one exists.

Keep the pull request focused on one change. The CI checks must be green and discussions
resolved before merge.

### 7. Review and update

Push follow-up commits to the same branch as you address review comments. If you rewrite
history after review, use `git push --force-with-lease` — never a bare `--force`. Re-sync
with `main` by merging `upstream/main` into your branch unless a maintainer asks for a
rebase.

### 8. Merge

A maintainer merges after CI is green and review is complete. The default merge is
**squash and merge** so `main` stays linear; a clean series of meaningful commits may be
rebase-merged instead. Branch deletion happens after merge. Merging to `main` is done by
maintainers, not by pushing directly to `main`.

## Reporting bugs and security issues

Open a normal issue for bugs and feature proposals with a small repro. Report security
problems privately as described in [SECURITY.md](SECURITY.md).
