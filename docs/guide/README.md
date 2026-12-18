# Guides

How to work with Wayfarer, from the outside in.

| Guide | Read it when |
|---|---|
| [How it works](how-it-works.md) | you want the whole picture in one page |
| [Threat model](threat-model.md) | you are deciding whether to trust a relay with your traffic |
| [Using the crate](using-the-crate.md) | you are writing something on top of `wtp` |
| [Writing a relay](writing-a-relay.md) | you are implementing the server side, in any language |
| [Fetching a URL](fetching-a-url.md) | you want to run the client and read its timings |
| [Using the C ABI](c-client.md) | you want a C program in WASM to use the translator, or want to see how the `waf_*` boundary works |
| [The browser path](browser.md) | you want a real page to load through a service worker, with no rewriting |
| [Benchmark against Wisp](benchmark.md) | you want to know how WTP compares to Wisp on a lossy link |
| [Testing](testing.md) | you are adding a feature and want to know what must pass |

Reference material:

- [Protocol draft](../protocol/draft-01.md) — the wire format, normative.
- [v2 plan](../v2-plan.md) — the next transport and product release.
- [Translator API](../design/002-translator-api.md) — the Rust surface in detail.
- [Phase guards](../design/007-phase-guards.md) — why a well-formed message is not a legal one, and where the guard belongs.
- [Stack design](../design/000-stack.md) — where this fits in a whole proxy.
- [Repository split](../design/003-repository-split.md) — which seams to cut into separate repos, and when.
- [Corpus and attribution](../design/004-corpus-and-attribution.md) — how v1.1 measures what real pages need before the rewriter exists.
- [v1 scope](../v1-scope.md) — what we are and are not building yet.
