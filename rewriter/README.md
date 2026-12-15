# The rewriter

Prefix mapping for a response body: the pass that keeps a page's URLs inside
`/sw/` so the service worker carries them.

```sh
cd rewriter && cargo test && cargo clippy --all-targets && cargo fmt --check
cd rewriter && cargo build --release --target wasm32-unknown-unknown   # rewriter.wasm
```

## Why it exists

A proxied page lives at `/sw/<target url>`. A relative URL resolves inside that
prefix and comes back through the worker, which is why the v1 browser path could
load `example.com` with no rewriting. A root-absolute or absolute URL does not:
`/logo.png` resolves against the harness origin, the request never reaches the
relay, and the page is missing pieces. The corpus recorded exactly that as
`root-absolute-url`, and this crate is the answer to it.

## What it changes

| Where | What | Example |
|---|---|---|
| HTML attributes | `href`, `src`, `srcset`, `action`, `poster`, `formaction` | `<img src="/a.png">` → `<img src="/sw/http://host/a.png">` |
| HTML `style` attribute and `<style>` block | `url()` values | `background: url(/bg.png)` |
| A CSS response body | `url()` values | `@font-face { src: url(/f.woff2) }` |

Nothing else. A relative URL is left alone (it already works), a URL on another
origin is left alone (that traffic was going direct), and a `mailto:`, `data:`,
`javascript:` or `#fragment` is not a network URL at all. A literal `%` in a
mapped path is escaped once more, because the worker decodes the prefix slice;
the crate's tests assert that whatever it writes decodes back to the same target.

## What it is not

- **Not a DOM.** No tree, no document model, no interpretation. A scanner that
  copies bytes and looks only at the values it is about to write.
- **Not the JS pass.** `<script>` bodies are copied verbatim; a URL inside a
  JavaScript string is the JS pass's problem, and guessing at it from outside
  would corrupt programs.
- **Not a stream.** The worker buffers a body up to 2 MiB and rewrites it whole;
  past that cap the response streams unrewritten. Bounded memory first, rewriting
  when it fits. A streaming scanner is the next step, not this one.
- **Not a cache, a sandbox, or a policy engine.** It maps URLs and has no opinion
  about the page.

## Boundary

`rwa_*` in `src/abi.rs`, in the same shape as the translator's `waf_*`:
integers and pointers into linear memory, no Rust types crossing it.

```js
const n = rwa_rewrite_html(input, len, origin, o_len, prefix, p_len, out, cap);
// n >= 0: read `out..out+n`; n < 0: the caller passes the body through
```

## Rules

- Every behaviour is a case in `tests/grammar.rs`, named for the behaviour.
- A body that needs no mapping must come back byte-identical. That is a test.
- No dependency. The grammar this needs is small enough to own.
