# The browser path

A service worker that owns the browser's network, a JS face over the WASM
translator, and a harness page that loads a real page through the relay with no
rewriting. This is the v1 gate "M4": one real page loaded through the proxy.

## Files

| File | What |
|---|---|
| `sw.js` | The service worker. A request under `/sw/<absolute target url>` is decoded back to a target, carried over a WTP stream, and answered with the origin's response — streamed, or rewritten first when it is HTML or CSS. |
| `wtp.js` | The browser's JS face over `wtp.wasm`: one WebSocket to the relay, one WTP client, one stream per request. Knows no frames — only `waf_*`. |
| `body.js` | Incremental body decoders: fixed length, chunked, close-delimited. |
| `jar.js` | Target origins' cookies: `Set-Cookie` is filed here instead of on the `Response`, and matched back onto upstream requests. |
| `channel.js` | One shape for both schemes: a plain channel over a WTP stream, and a secure one that runs the TLS 1.3 handshake from `tls.js` and writes plaintext into records. |
| `tls.js` | The JS face over `wtls.wasm`: one instance, one handle per connection, and exactly two host imports — randomness and the clock. |
| `rewrite.js` | The mapping itself: `Location` and `Refresh` values in the head, and the `rewriter.wasm` call that maps URLs in a body. A URL that leaves the target origin is left as sent. |
| `index.html` | The harness: registers the worker and points an iframe at `/sw/<target>`. |
| `serve.mjs` | Static server for the harness, the worker and the three pinned wasm modules — `wtp.wasm`, `wtls.wasm`, `rewriter.wasm` — on `http://127.0.0.1` (loopback is a secure context, so service workers are allowed without TLS). |
| `test.mjs` | Headless Chrome (or Edge) over CDP, no dependencies. |

## Run it by hand

```sh
(cd relay && npm run build:wasm)

cd relay && node src/relay.mjs 8081 --allow-private     # terminal 1
node browser/serve.mjs --relay 127.0.0.1:8081           # terminal 2
# open the URL it prints, e.g.
# http://127.0.0.1:8090/?relay=127.0.0.1:8081&target=http%3A%2F%2Fexample.com%2F
```

The harness page registers `sw.js?relay=…` at scope `/` and embeds
`/sw/http://example.com/`. The worker decodes the path, opens a stream to the
relay, sends `GET / HTTP/1.1`, and streams the answer back into an iframe.

## Why no rewriting is needed for some pages

A page's **relative** URLs resolve inside `/sw/`: `style.css` on
`/sw/http://host/dir/` becomes `/sw/http://host/dir/style.css`, which lands back
in the worker. That is enough for a page whose subresources are relative —
`example.com` (inline CSS and `<script src=/s.js>`, root-absolute so only the
HTML arrives through us) and the test origin page (CSS, image and a script
`fetch("api")`, all relative and all through us).

Root-absolute and absolute URLs still resolve against the harness origin, so
they have to be mapped: a `Location` or `Refresh` in the head by `rewrite.js`, and
the URL-bearing attributes and CSS `url()` values in a body by
[getwtp/rewriter](https://github.com/getwtp/rewriter), whose release asset
(`rewriter.wasm`, pinned by `browser/fetch-rewriter.mjs`) the worker calls.

What is still out of reach, and named rather than hidden:

- A URL inside a **JavaScript string** (`fetch("/api")`) — the JS pass does not
  exist yet, and guessing at JavaScript from outside is how programs get broken.
- A body **past 2 MiB**, which streams unrewritten instead of being buffered.
- A **cross-origin** URL, left exactly as the origin sent it, so traffic that was
  going direct keeps going direct. Mapping it is a product decision, not a bug.

## Limits in v1

- `http://` and `https://`. An `https://` target runs the `wtls.wasm` handshake
  inside the worker, so the relay carries ciphertext and never plaintext; any
  other scheme is refused with a 400.
- `GET` only; one stream per request, closed when the response completes.
- HTML and CSS bodies are rewritten up to 2 MiB; larger ones stream through
  unrewritten, because memory is bounded before anything else.
- The session lives in the worker; if the browser kills an idle worker the next
  request reconnects and redoes the handshake.

## Test

```sh
node browser/test.mjs
```

Drives headless Chrome over the DevTools protocol with Node's built-in
WebSocket client:

| Check | Proves |
|---|---|
| HTML, CSS, image, script `fetch("api")` | a real browser parses and executes a proxied page: styles apply, the image decodes, a script's fetch returns JSON — and the origin log shows every request came through the relay |
| `http://example.com/` | a real page loads over the plain channel (title "Example Domain") |
| `https://example.com/` | the same page loads through `wtls.wasm`, so the worker's TLS 1.3 client completes a real handshake and the relay carries ciphertext |
