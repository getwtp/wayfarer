# The browser path

A service worker that owns the browser's network, a JS face over the WASM
translator, and a harness page that loads a real page through the relay with no
rewriting. This is the v1 gate "M4": one real page loaded through the proxy.

## Files

| File | What |
|---|---|
| `sw.js` | The service worker. A request under `/sw/<token>/<target>` is decoded back to the target its token is bound to, carried over a WTP stream, and answered with the origin's response — streamed, or rewritten first when it is HTML or CSS. |
| `token.js` | The capability a proxied URL carries: which origin one document may reach, for how long, and proof this worker issued it. In memory on purpose — page script on this origin can read IndexedDB, so a key stored there would be forgeable by the pages this stops. |
| `proxy-url.js` | The URL shape and its four answers: the token it names is unknown, expired, or bound to another origin, or the URL is not this worker's at all. |
| `bind.js` | The page's half of the handshake a shell runs before it opens a document, so the frame is only ever given a URL the tab holds permission for. |
| `wtp.js` | The browser's JS face over `wtp.wasm`: one carrier to the relay, one WTP client, one stream per request, and a UDP association with one datagram per call. Knows no frames — only `waf_*`. |
| `transport.js` | Which carrier to open: the built-in WebSocket by default, WebTransport when the page asks for it (`carrier=webtransport`, `wt`, `wt-hash`). |
| `wt.js` | The WebTransport carrier (draft 02 §3.5.1, capability values 3 and 4): one QUIC connection per carrier, a control stream, one QUIC stream per WTP stream, and the connection's datagram channel for `DATAGRAM` frames. |
| `frames.js` | The little of the wire a carrier must read itself: a frame header, and a `HELLO`'s capabilities. |
| `body.js` | Incremental body decoders: fixed length, chunked, close-delimited. |
| `jar.js` | Target origins' cookies: `Set-Cookie` is filed here instead of on the `Response`, and matched back onto upstream requests. |
| `head.js` | What one header field is: a field ends at CRLF **or** a bare LF, and a value carrying a control byte is not a value. The worker's head reader and the jar both ask it, so the same bytes cannot mean two things on either side of the worker. |
| `bind-gate.js` | Who may mint: only the shell's own document, named by `?shell=` in the worker's script URL. It answers with a phase (`no-shell`, `not-the-shell`), never an origin. |
| `channel.js` | One shape for both schemes: a plain channel over a WTP stream, and a secure one that runs the TLS 1.3 handshake from `tls.js` and writes plaintext into records. |
| `tls.js` | The JS face over `wtls.wasm`: one instance, one handle per connection, and exactly two host imports — randomness and the clock. |
| `rewrite.js` | The mapping itself: `Location` and `Refresh` values in the head, and the `rewriter.wasm` call that maps URLs in a body. A URL that leaves the target origin is left as sent. |
| `index.html` | The harness: registers the worker, asks for a token for the target, and points an iframe at `/sw/<token>/<target>`. |
| `serve.mjs` | Static server for the harness, the worker and the three pinned wasm modules — `wtp.wasm`, `wtls.wasm`, `rewriter.wasm` — on `http://127.0.0.1` (loopback is a secure context, so service workers are allowed without TLS). |
| `test.mjs` | Headless Chrome (or Edge) over CDP, no dependencies: the service worker over the WebSocket carrier. |
| `test-webtransport.mjs` | The same, over QUIC: the worker and the carrier against `posthouse --wt-port`, plus a stalled stream under loss and the v1 refusals. |
| `probe.html`, `probe.js` | The page `test-webtransport.mjs` drives: many streams at once, one of them never read, and raw `HELLO`s for the refusal checks. Not part of the proxy. |
| `cdp.mjs` | Launch, open a page, evaluate, poll — shared by both browser gates. |
| `mint-gate.mjs` | The mint gate over the shapes a proxied page can really create: `about:blank`, `/sw`, `/swx`, the worker's own script URL (each carrying the worker's query), and the shell document itself. A refusal is the pass; a mint spends the token against a second origin and fails the run. |
| `sandbox/boot.js` | The origin sandbox's page half: a classic script the worker puts into every proxied document ahead of anything the page wrote, which makes the document's own URL, base and referrer, resolved relative URLs, CSSOM, stacks, resources, `Response.url` and `MessageEvent.origin` agree with the URL the document believes it is on. Derived from `location`, never told: it is handed no prefix and no origin. |
| `sandbox/attach.js` | The origin sandbox's worker half: the tag `sandbox/boot.js` is loaded from (with the document's cookie snapshot as base64url bytes), and the channel `document.cookie` talks over. It answers only for the origin a client's own URL and token bind. |
| `sandbox/origin.mjs` | The two real origins the isolation suite runs against, each recording the `Cookie:` line it received. |
| `sandbox/test.mjs` | Cookies reach the site that set them and no other; storage is per tab and per site; a page's patch and a revert leave the sandbox working. |
| `sandbox/compat.mjs` | The parsing mode, read from the framed document's own `document.compatMode`: standards mode at 1 KiB, at the 2 MiB cap, one byte past it and at 8 MiB, with a doctype split across the first read, and quirks mode kept for documents whose origin sent no doctype. |
| `sandbox/attach.test.mjs` | `node --test`: where the injected tag goes, and what it carries. |
| `leak/corpus.js` | The origin-leak corpus: 33 ways a page can learn where it is, read from inside the page — location and its ancestor forms, the document's URL, referrer and base, relative URLs resolved through an anchor, a form and a submit button, CSSOM, both stack flavours, `import.meta.url`, a worker global, fetch's resolved and rejected URLs, performance entries, and `postMessage`'s origin as both ends see it. Served by the origin, so its own relative URLs travel the prefix. |
| `leak/oracle.js` | The verdict, and the only place that decides: which harvester strings a value carries, and whether it agrees with a direct load of the same page. Names the surface, the value and the case in every failure. |
| `leak/run.mjs` | Three passes over one corpus in one browser: the page under the prefix, the same page straight from its origin, and that baseline with one surface patched by the runner to expose the prefix — which the harness has to catch. |
| `wt.test.mjs` | `node --test`: the frame header and the capability the carrier adds to the core's offer. |
| `release-asset.mjs` | The fetch path all three `fetch-*.mjs` share: the pinned wasm from its release tag, then `<module>.names.json` beside it, checked against the module's own sha256 before it is kept. A tag from before releases carried maps is reported in one line and the wasm stands alone. |
| `wasm-names.js` | The answer to a trap's index. `resolveName(map, 1701)` names it or says why it cannot — an unnamed function and an index past the module are different answers — and `describesModule` is the check that the map belongs to the bytes beside it. |
| `wasm-names.test.mjs` | `node --test`: refusal is the answer on a map small enough to read whole; where the pin publishes a map, the real pair is checked and a trap of `wts_dealloc` is resolved through it. |
| `dns.html`, `dns.js` | The DNS-over-UDP demo: one connected association to a resolver, A and AAAA, the boundary sizes, and the over-`max_datagram` refusal. |
| `dns-wire.js` | The DNS message itself — query with an EDNS(0) OPT record, answers read through their compression pointers. |
| `dns-wire.test.mjs` | `node --test`: the query's bytes, a compressed answer, a truncated answer, an rcode, and IPv6 text. |
| `test-dns.mjs` | The demo's gate in Chromium and Firefox: 20 names, A and AAAA, compared with this host's resolver. |

## Run it by hand

```sh
(cd relay && npm run build:wasm)

cd relay && node src/relay.mjs 8081 --allow-private     # terminal 1
node browser/serve.mjs --relay 127.0.0.1:8081           # terminal 2
# open the URL it prints, e.g.
# http://127.0.0.1:8090/?relay=127.0.0.1:8081&target=http%3A%2F%2Fexample.com%2F
```

The harness page registers `sw.js?relay=…` at scope `/`, asks the worker for a
token for `http://example.com/` over the `wayfarer-bind` message, and embeds
`/sw/<token>/http%3A%2F%2Fexample.com%2F`. The worker verifies the token, decodes
the one segment after it, opens a stream to the relay, sends `GET / HTTP/1.1`, and
streams the answer back into an iframe.

The token is why a page the worker proxied cannot use it as an open proxy. That
page runs on the harness origin, so `/sw/...` is a URL it may write; the token is
what says which origin it may reach, it is minted only for a top-level client that
is not itself proxied, and the jar answers under the token's origin rather than the
decoded hostname. A request that resolves to any other origin is refused before a
cookie is looked up, as `token-unknown`, `token-expired` or `token-mismatch` —
three sentences, none of which names an origin.

## Why no rewriting is needed for some pages

A page's **relative** URLs resolve inside `/sw/<token>/`: `style.css` on
`/sw/<token>/http%3A%2F%2Fhost%2Fdir%2F` becomes `/sw/<token>/style.css`, which
the worker resolves against the document the token was minted for. Because the
target is one segment, `..` cannot reach past the token at all. That is enough for a page whose subresources are relative —
`example.com` (inline CSS and `<script src=/s.js>`, root-absolute so only the
HTML arrives through us) and the test origin page (CSS, image and a script
`fetch("api")`, all relative and all through us).

Root-absolute and absolute URLs still resolve against the harness origin, so
they have to be mapped: a `Location` or `Refresh` in the head by `rewrite.js`, and
the URL-bearing attributes and CSS `url()` values in a body by
[getwtp/rewriter](https://github.com/getwtp/rewriter), whose release asset
(`rewriter.wasm`, pinned by `browser/fetch-rewriter.mjs`) the worker calls.

## The origin sandbox

The worker puts one script into every proxied document — after the doctype, so the
parser's mode is the origin's — whether the body is held whole or streamed. It
closes 19 of the 33 surfaces the origin-leak corpus reads, at both positions in the
document and at every size from nothing to 8 MiB — the same 14 remain, and they are
one architecture problem and one rewriter problem, named in
[design/008](../docs/design/008-origin-sandbox.md): `location`, `document.location`
and a worker global's `location` are `[LegacyUnforgeable]`, so a document on the
proxy origin cannot deny what origin it has, and `import.meta.url` is syntax bound
to the module record.

Cookies live in `jar.js` and nowhere else: `document.cookie` is a view of it,
refreshed by the jar's own answer, and a channel answers only for the origin the
client's URL and token bind. `localStorage` and `sessionStorage` are per document,
which is per tab and per site.

What is still out of reach, and named rather than hidden:

- A URL inside a **JavaScript string** (`fetch("/api")`) — the JS pass does not
  exist yet, and guessing at JavaScript from outside is how programs get broken.
- A body **larger than the 2 MiB cap**, which is rewritten as it streams rather
  than held whole; a pass that refuses mid-body leaves the rest exactly as the
  origin sent it.
- A **cross-origin** URL, left exactly as the origin sent it, so traffic that was
  going direct keeps going direct. Mapping it is a product decision, not a bug.

## Limits in v1

- `http://` and `https://`. An `https://` target runs the `wtls.wasm` handshake
  inside the worker, so the relay carries ciphertext and never plaintext; any
  other scheme is refused with a 400.
- `GET` only; one stream per request, closed when the response completes.
- HTML, CSS, JavaScript and JSON bodies are rewritten: held whole while they fit
  in 2 MiB — the cap is inclusive, so a body of exactly 2 MiB is still held — and
  through the same grammar over the stream once a body is still unfinished when a
  read takes it past the cap. That second condition is the one that decides: 2 MiB
  + 1 byte is still held whole, and the smallest body that streamed here was
  2 109 441 bytes (2 113 372 on another run). Memory is bounded before anything
  else.
- The session lives in the worker; if the browser kills an idle worker the next
  request reconnects and redoes the handshake.

## DNS over UDP

The demo page asks a resolver for A and AAAA records over **one connected UDP
association** (draft 02 §6), one `DATAGRAM` frame per question and one per answer
(§5). The carrier is the WebTransport connection's datagram channel (value 4) —
never a WebSocket, where §5.3 says a datagram is a lie — and the page prints the
association's destination and port, the relay it attached to, and the
`max_datagram` the two sides negotiated.

```sh
cargo build --release --manifest-path ../posthouse/Cargo.toml
cd corpus && npm install && npx playwright install chromium firefox && cd ..
node browser/test-dns.mjs           # 20 names × A/AAAA in Chromium and Firefox
```

`posthouse` is started with `--udp-ports=53,<echo>` because its UDP allowlist
defaults to `443`; port 53 is the deployment change this demo needs and nothing
in the relay's code. The gate compares every answer with `dns.resolve4`/`resolve6`
on this host, counts the datagrams the carrier sent and received, shows a
zero-length and a 1024-byte datagram surviving an echo, and shows a genuine
1300-byte DNS message refused with a sentence rather than split.

## Two things that bite whoever edits the worker

**A module added to the worker's import graph must be listed in `serve.mjs` and vendored by
every host that copies this tree.** An unlisted one is a 404 on the import, and the browser says
`Failed to register a ServiceWorker … ServiceWorker cannot be started` — a launch failure that
looks like a policy problem. `head.js` and `bind-gate.js` are both listed there for this reason.

**Only the shell may mint, so the shell is the one document a proxied page must not script.** A
proxied page runs on this origin, so it can `window.open` the shell and reach into it. The shell
therefore declares itself with `?shell=/` at registration (its own path), and it is served with
`Cross-Origin-Opener-Policy: same-origin`: the opener is left with a reference it cannot read
(`SecurityError` on `eval` and on `document`). A host with its own shell page must do both —
`serve.mjs` shows the header, `index.html` the registration.

## Test

```sh
node browser/test.mjs               # the WebSocket carrier
node browser/mint-gate.mjs          # who may mint a token; exits 1 if a proxied page can
node browser/leak/run.mjs           # can a proxied page see the proxy? 33 surfaces, and
                                    # a planted leak it has to catch
node browser/leak/run.mjs --expect=clean   # the sandbox's gate: no surface may name the
                                           # proxy, and every surface must agree with a
                                           # direct load. 19 of 33 pass; the other 14 are
                                           # named in design/008.
node browser/sandbox/test.mjs              # cookies and storage per tab and per site,
                                           # and patching that survives a page's patch
node browser/sandbox/compat.mjs            # a proxied document's parsing mode at every
                                           # size the worker treats differently: the tag
                                           # must not precede the doctype
node --test browser/wt.test.mjs     # the carrier's own two pieces of wire
node --test browser/dns-wire.test.mjs
```

And over QUIC, which needs the Rust relay:

```sh
# the Rust relay is getwtp/posthouse now: a sibling checkout or POSTHOUSE_DIR
cargo build --release --manifest-path ../posthouse/Cargo.toml
node browser/test-webtransport.mjs
```

`posthouse` is started on port 0 with `--wt-port=0` and prints the certificate
digest to pin; the harness page asks for the carrier with
`?relay=…&carrier=webtransport&wt=https://127.0.0.1:<port>&wt-hash=<digest>`.
The first check gives the worker a **dead** WebSocket address, so a page that
loads can only have been carried by QUIC. What each check proved, the numbers,
and where the browser stops are in
[design/005](../docs/design/005-webtransport-carrier.md).

Drives headless Chrome over the DevTools protocol with Node's built-in
WebSocket client:

| Check | Proves |
|---|---|
| HTML, CSS, image, script `fetch("api")` | a real browser parses and executes a proxied page: styles apply, the image decodes, a script's fetch returns JSON — and the origin log shows every request came through the relay |
| `http://example.com/` | a real page loads over the plain channel (title "Example Domain") |
| `https://example.com/` | the same page loads through `wtls.wasm`, so the worker's TLS 1.3 client completes a real handshake and the relay carries ciphertext |

`test-webtransport.mjs` adds: the same page over QUIC with the WebSocket carrier
unreachable; 8 streams × 256 KiB byte-identical over one carrier on 9 QUIC
streams; 7 streams that finish beside one that is never read, through a 5% UDP
loss proxy; and the v1 path — a v1 peer sees no WebTransport, an attach that does
not name the carrier is refused on it, and the relay keeps serving.
