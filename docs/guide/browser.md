# The browser path: a service worker over the translator

v1's last gate is one real page loaded in a browser through the proxy. Both
schemes go through the same worker: `http://` over the bare stream, `https://`
with TLS 1.3 from `wtls.wasm` wrapped around it. This is how the browser bundle
works and what it can and cannot do.

## Why a service worker

A page cannot open sockets. It can only fetch things, and the browser decides
how. The service worker is the one primitive that lets your own code be the
network for requests under a scope: it gets a `fetch` event for each request and
answers with `event.respondWith(...)`.

That makes it the browser's host adapter for the translator, the same role the
Node host plays for the C client: the worker owns I/O and time, the WASM
translator owns the protocol.

```
page / iframe  →  service worker (sw.js)  →  wtp.js  →  wtp.wasm  →  WebSocket  →  relay  →  origin

inside the worker, two more pinned wasm modules:
  channel.js  wraps the stream in wtls.wasm when the target is https://
  rewrite.js  calls rewriter.wasm for a body, and maps Location and Refresh itself
```

## The URL scheme

Requests are addressed as `/sw/<absolute target url>`:

```
/sw/http://example.com/
/sw/https://example.com/
/sw/http://example.com/style.css
```

The worker's scope is `/`, and it only answers paths that start with `/sw/`;
everything else falls through to the network. The target is decoded from the
path (`decodeURIComponent(pathname.slice(4)) + search`), so a **relative** URL in
a page resolves inside the prefix automatically:

- page at `/sw/http://127.0.0.1:4000/`
- `<link href="style.css">` → `/sw/http://127.0.0.1:4000/style.css` → back in the
  worker → target `http://127.0.0.1:4000/style.css`
- `fetch("api")` in a script → `/sw/http://127.0.0.1:4000/api`

No HTML is rewritten. A page whose subresources are relative works unchanged.

**What escapes without rewriting:** root-absolute paths (`/s.js`) and
cross-origin URLs (`https://cdn.example.com/x.js`) resolve against the harness
origin, not the target, so the worker never sees a target in the path and cannot
proxy them. That is the boundary where a rewriter and a client sandbox
(Scramjet's layers) are needed; they are deliberately out of v1.

## The JS face (`browser/wtp.js`)

`RelaySession` is thin on purpose. It loads `wtp.wasm`, calls `waf_*`, owns one
WebSocket to the relay, pumps output frames on every send and feeds incoming
bytes to `waf_on_bytes`. It exposes promises:

- `ready()` — connects and completes the handshake (idempotent; retries after a
  failure, which matters when the browser restarts an idle worker).
- `open(host, port)` — a stream id.
- `write(stream, bytes)` — waits for credit.
- `read(stream)` — the next bytes, or empty at end of stream.
- `closeStream(stream)` — `waf_fin`.

It has no idea what a frame is. If it ever needs to, something leaked.

## The worker (`browser/sw.js`)

For each GET under `/sw/`:

1. Decode the target; refuse anything but `http:` and `https:`. An `https:`
   target opens its stream to port 443 and is handed to `channel.js`'s
   `secureChannel`, which runs the `wtls.wasm` handshake inside the worker and
   then writes plaintext into TLS records. The relay sees ciphertext, exactly as
   it does for the native client.
2. `session.ready()`, `open(host, port)`, write `GET <path> HTTP/1.1` with `Host`,
   `User-Agent: wayfarer-browser/0.1` and `Connection: close`, then every header the
   page sent that the worker can honour (`Range`, `If-Range`, conditionals, `Accept`).
   Four are dropped: hop-by-hop, `Cookie` (the harness's cookies are not the target's),
   `Accept-Encoding` (no decompressor, so identity is requested), and `User-Agent`
   (the corpus reads it to tell traffic the worker carried from traffic that escaped).
3. Read until `\r\n\r\n`. Parse the status line and headers. Framing
   (`transfer-encoding: chunked` / `content-length`) is noted **before**
   hop-by-hop headers are stripped for the `Response`.
4. `Set-Cookie` never reaches the `Response`: it is filed into `jar.js` under the target
   hostname, and the next request to that host carries it back as `Cookie`. The page
   cannot see those cookies — it lives on the harness origin, and that separation is the
   point.
5. Stream the body through `body.js` (chunked decoded, fixed-length bounded,
   close-delimited passed through) into a `ReadableStream`, pulling from the
   session only when the browser asks, so backpressure reaches the wire as WTP
   window grants. A truncated body errors the stream rather than closing early.
6. Close the stream once the response is complete.

Do not send `FIN` immediately after the request: some origins (Cloudflare) treat
a half-closed client as gone and drop the connection instead of answering.

Two bugs worth remembering, both found on the first real page the worker
fetched: `transfer-encoding` is both hop-by-hop (must not be forwarded) and the
only thing that says the body is chunked — read the framing before stripping
headers, or the chunk sizes leak into the body and CSS/JSON break.

## Harness and static server

```sh
(cd relay && npm run build:wasm)

cd relay && node src/relay.mjs 8081 --allow-private
node browser/serve.mjs --relay 127.0.0.1:8081
# open http://127.0.0.1:8090/?relay=127.0.0.1:8081&target=http%3A%2F%2Fexample.com%2F
```

`serve.mjs` serves `index.html`, `sw.js`, `wtp.js`, `body.js` and `wtp.wasm` on
`http://127.0.0.1`, which the browser treats as a secure context so service
workers are allowed without TLS. The harness registers
`/sw.js?relay=ws://127.0.0.1:8081` at scope `/` and embeds the target in an
iframe.

## Test

```sh
node browser/test.mjs
```

Starts a local origin page (HTML, a stylesheet, a 1×1 PNG, a script that does
`fetch("api")`), the relay, and the harness server, then drives headless Chrome
over CDP using Node's built-in WebSocket client — no browser automation
dependency.

| Check | Proves |
|---|---|
| HTML, CSS, image, script fetch | the browser parsed and executed the proxied page: styles applied (`rgb(1, 2, 3)`), the image decoded (`naturalWidth > 0`), the fetch returned `42`, and the origin's request log shows all five requests |
| `http://example.com/` | a real page loads through the worker over the plain channel ("Example Domain") |
| `https://example.com/` | the same page loads through `wtls.wasm`, so the TLS 1.3 client in the worker completes a real handshake and the relay only ever carries ciphertext |
