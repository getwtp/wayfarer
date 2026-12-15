# The browser path

A service worker that owns the browser's network, a JS face over the WASM
translator, and a harness page that loads a real page through the relay with no
rewriting. This is the v1 gate "M4": one real page loaded through the proxy.

## Files

| File | What |
|---|---|
| `sw.js` | The service worker. A request under `/sw/<absolute target url>` is decoded back to a target, carried over a WTP stream, and answered with the origin's response, streamed. |
| `wtp.js` | The browser's JS face over `wtp.wasm`: one WebSocket to the relay, one WTP client, one stream per request. Knows no frames — only `waf_*`. |
| `body.js` | Incremental body decoders: fixed length, chunked, close-delimited. |
| `jar.js` | Target origins' cookies: `Set-Cookie` is filed here instead of on the `Response`, and matched back onto upstream requests. |
| `rewrite.js` | Prefix mapping: a `Location` or `Refresh` that points at the target origin is expressed back inside `/sw/`. Nothing else is read, and a URL that leaves the target is left as sent. |
| `index.html` | The harness: registers the worker and points an iframe at `/sw/<target>`. |
| `serve.mjs` | Static server for the harness, the worker and `wtp.wasm` on `http://127.0.0.1` (loopback is a secure context, so service workers are allowed without TLS). |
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

What still escapes: **root-absolute or absolute URLs in a response body** —
`<img src="/logo.png">`, `url(/bg.png)` — resolve against the harness origin, not
the target, so they never carry a target URL for the worker to decode. That is
the boundary where a rewriter and a client sandbox (Scramjet's layers) start.

Response headers are the exception, because a redirect the browser cannot
resolve leaves the prefix entirely: a `Location` or `Refresh` value that points
at the target (root-absolute, or absolute on the same origin) is mapped back to
`/sw/<target url>` in `rewrite.js`. A cross-origin one is left as the origin sent
it, so traffic that was going direct still goes direct.

## Limits in v1

- `http://` only: TLS sits above WTP and is not linked into the WASM translator.
- `GET` only; one stream per request, closed when the response completes.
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
| `http://example.com/` | a real page loads with no rewriting (title "Example Domain") |
