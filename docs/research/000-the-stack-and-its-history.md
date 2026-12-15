# The web proxy stack, and the thirty years that produced it

Status: research note, 2026-12-15. Purpose: establish what the modern proxy stack actually is, why it looks the way it does, and which parts of it are worth owning ourselves.

---

## 0. The one-paragraph version

A modern browser proxy is not one program. It is four layers that were invented at different times by different people for different reasons: a **page runtime** that makes a foreign site believe it is on its own origin, a **rewriter** that edits HTML/CSS/JS before the browser executes it, a **transport** that moves bytes past CORS, and a **relay** that terminates those bytes on a server. Every generation of proxy died because one of those four layers could not keep up with a new browser capability — and every generation that survived did so by pushing work *toward* the client and shrinking the server down to something dumb and cheap. Today's stack (Scramjet + proxy-transports + Wisp + epoxy-tls/libcurl.js) is the first one where all four layers are separable and replaceable, which is exactly why it is worth rebuilding rather than extending.

---

## 1. History in five eras

### Era 1 — The forward proxy is infrastructure, not circumvention (1994–1998)

The HTTP proxy was standardized as plumbing. CERN's `cern_httpd` could already act as a gateway; in spring 1994 Ari Luotonen extended it to handle *all* HTTP methods for WWW clients and added caching, and he and Kevin Altis presented "World-Wide Web Proxies" at WWW'94 in Geneva. The stated purpose was the opposite of what we mean today: let people *behind* a firewall get *out*, and let a whole subnet share a cache.

Two properties of that design are still load-bearing:

- The proxy is addressed by the **client**, not the destination (`CONNECT`, absolute-URI requests, `Proxy-Authorization`).
- The proxy can see and modify everything, because TLS termination is not yet a thing.

Squid, Netscape Proxy, and every corporate middlebox descend from here. When people say "proxy" in a networking context they still mean this. It is worth knowing because *every* circumvention proxy is a degenerate forward proxy that has been taught to lie about origins.

### Era 2 — Anonymizing CGI/PHP proxies (1995–2012)

The first circumvention proxy was a privacy service. **The Anonymizer** launched in 1995 (Lance Cottrell); its first version was literally the public-domain CERN proxy with the identifying bits removed — no source IP forwarding, no `User-Agent`, no `From`, no `Referer`. A 1997 CMU case study describes the interface that became universal: `http://www.anonymizer.com:8080/www.apple.com`.

Then came the scripts that defined the genre, all doing the same three things — fetch server-side, rewrite URLs in the response, serve from the proxy's own origin:

| Year | Project | Author | Notes |
|---|---|---|---|
| 1996 | **CGIProxy** | James Marshall | Perl CGI (also mod_perl/FastCGI/standalone). Rewrote HTML, JS, and Flash links; 70+ options; still maintained into 2018; commercial license. |
| 2002–2007 | **PHProxy** | Abdullah Arif | PHP/GPL. The "PHP proxy" template — spawned thousands of clones and the entire free-proxy-website economy. |
| 2008 | **Glype** | Glype | PHP. At its May 2008 peak, 4,500+ sites carried a "powered by Glype" tag; supported MySpace/YouTube/Orkut-era sites. |
| 2011 | **node-unblocker** | Nathan Friedly | node.js rewrite of the genre. Streamed instead of buffering, used "pretty URLs" (`/proxy/example.com/path`) so relative links worked untouched, rewrote cookie `Path` to keep cookies inside the proxy. |

This era's model: **the server does everything.** It owns the socket, the TLS session, the cookie jar, the rewriting, and the URL space. The client is a dumb browser rendering someone else's HTML.

It died for reasons that are still the reasons sites break today:

1. **JavaScript.** Server-side rewriting is static analysis of a language that cannot be statically analyzed. Once pages were *built* by scripts rather than *described* by markup, `src`/`href` rewriting stopped covering the load graph. node-unblocker's own README conceded that OAuth, `postMessage`, Roblox, Discord, YouTube, and Instagram were out of reach.
2. **Captchas and reputation.** A datacenter IP fronting thousands of users is immediately suspicious; Google began serving unsolvable challenges to proxy ranges.
3. **Filter vendors learned to fingerprint them.** A 2008 GIAC paper documents detection of CGIProxy/PHProxy/Glype/PHPMotion by response artifacts and URL shape. Blocklists beat proxies.
4. **Economics.** Free proxy sites were SEO link farms with injected ads; the operators had no incentive to fix anything.

### Era 3 — Client-side rewriting: bring the browser into it (2014–2021)

The unlock was realizing that the *client* can be reprogrammed. **testcafe-hammerhead** (DevExpress, mid-2010s) was built for browser-automation, not circumvention: a URL-rewriting proxy that injects a script into every page which overrides every DOM/JS property that carries a URL. **Wombat** (Webrecorder, standalone from 2018) generalized the same trick for web archives. Both prove the key lemma: *if you can run code on the page before the page's code, you can virtualize the origin.*

Circumvention picked it up fast:

- **Womginx** (2021-01, binary-person): Wombat + nginx. Proved the rewriting brain could live entirely on the client and the server could be a dumb reverse proxy with a `sub_filter`.
- **Alloy** (2020-07, TitaniumNetwork) → **Corrosion** (2021-07): the org's first-generation proxies; server-side URL rewriting with a bundled client script.
- **Rammerhead** (2021-08, binary-person): hammerhead underneath, but the innovation was the **session**: a per-user URL space with its own cookie and `localStorage` sync, so cookied requests could be mocked accurately and logins survived device switches. This was the first proxy that felt like a browser rather than a viewer.

What era 3 got right: the URL space and the origin virtualization belong on the client. What it still got wrong: the server still terminated TLS and did per-response rewriting, so throughput scaled with server CPU, and the injected-script approach was fragile against sites that replace `fetch`/`XMLHttpRequest` after load.

### Era 4 — Service workers and the transport abstraction (2022–2024)

Two independent inventions around 2022 turned era 3 into the architecture we use now.

**(a) Service-worker interception.** A service worker can intercept *every* request a page makes — script-initiated, image, XHR, WebSocket `fetch` up-conversions, `<link rel=prefetch>` — before it leaves the tab. So the proxy stops rewriting responses server-side and instead lets the page request things from *itself*; the worker decides where each request actually goes. Rewriting moves to the client, the server becomes a byte pipe, and hosting becomes cheap and horizontally scalable. **TompHTTP's "Bare" server** (spec 2022-01) codified the dumb-server half: a minimal HTTP endpoint that forwards a request described in headers and returns the response. **Ultraviolet** (2022-07, TitaniumNetwork) codified the smart-client half and became the reference implementation for a whole generation of sites: Holy Unblocker, Nebula, Anura OS, Terbium, Metallic.

**(b) Pluggable transport.** Bare was HTTP-only: the server made the TLS connection, so the server could read and alter traffic, and raw TCP features (HTTP/2 to the destination, WebSockets to non-`ws` ports, custom TLS) were unavailable. **bare-mux** (2024-02, Mercury Workshop) fixed the API problem by defining a swappable transport behind a shared worker, so one codebase could run Bare, or something better, at runtime.

Those two together are the "modern proxy" everyone means by the word.

### Era 5 — TLS inside the browser: the WASM transport winter (2024–now)

Three projects landed within twelve days of each other in January 2024, and together they replaced the Bare server as the serious option:

- **libcurl.js** (2024-01-01, ading2210) — libcurl compiled to WebAssembly behind a `fetch`-compatible API. Full TLS to 1.3, HTTP/2, WebSockets, streaming, connection reuse, 552 KB compressed, works in workers, no special headers.
- **epoxy-tls** (2024-01-06, r58Playz; originally `wsproxy-rust`) — TLS and HTTP written in Rust (`rustls` + `hyper`) and compiled to WASM. Same promise, different code path.
- **Wisp** (2024-01-12, ading2210) — the protocol those two need: a low-overhead, multiplexed way to carry many TCP/UDP streams over a single WebSocket, with explicit credit-based flow control, designed to be trivial to reimplement (the spec explicitly positions itself against `penguin-rs`).

The consequence is the important part: **the browser terminates TLS.** The relay sees only ciphertext, so a hostile or compromised relay cannot read, inject into, or rewrite traffic — it can only fail to deliver it. That is a categorical privacy upgrade over Bare, and it is why every maintained stack moved.

Then the layer above consolidated:

- **Scramjet** (2024-05, Mercury Workshop) superseded Ultraviolet: interception + a Rust/WASM rewriter + a client sandbox, with better site support (Google, YouTube, Instagram, Discord, Spotify, GeForce NOW). Repo layout mirrors the layering: `core/src/{client,fetch}`, `core/rewriter` (Rust: `js`, `native`, coverage tooling), `controller`, `bootstrap`, `rpc`, `runway`. 3.0.0-alpha.1 shipped 2026-12-12.
- **proxy-transports** (2025-12) replaced bare-mux with a transport-agnostic interface, and bare-mux is now explicitly deprecated.
- Puter shipped **browser.js** on Scramjet and published the clearest public write-up of the architecture (2025-12-01).

Ultraviolet is now marked unmaintained in its own README. The era is over; the stack we have is Scramjet-shaped.

---

## 2. How the stack actually fits together

```
 ┌───────────────────────────────────────────── browser tab ─────────────────────────────────────────────┐
 │  page (thinks it is on example.com)                                                                   │
 │      │ document / fetch / XHR / img / WS / import                                                    │
 │      ▼                                                                                                │
 │  [1] PAGE RUNTIME      service worker intercepts every request; injected `client` monkeypatches       │
 │      │                 DOM APIs, virtualizes location/origin/storage, maps proxy-URL ↔ real-URL      │
 │      ▼                                                                                                │
 │  [2] REWRITER          HTML/CSS/JS edited in flight (Rust→WASM): URLs, imports, eval, srcset, CSP     │
 │      │                                                                                                │
 │      ▼                                                                                                │
 │  [3] TRANSPORT        proxy-transports (ex-bare-mux): one swappable interface for bytes              │
 │      │                    ├── Bare        HTTP endpoint, server terminates TLS                        │
 │      │                    ├── libcurl.js  libcurl+WASM in-tab, TLS to destination                    │
 │      │                    └── epoxy-tls   rustls+hyper in WASM, TLS to destination                   │
 │      ▼                                                                                                │
 │  [4] PROTOCOL         Wisp: CONNECT/DATA/CONTINUE/CLOSE over one WebSocket, many streams, credits    │
 └──────┼────────────────────────────────────────────────────────────────────────────────────────────────┘
        │  wss://relay/  (ciphertext if [3] is epoxy/libcurl; plaintext if Bare)
        ▼
   [5] RELAY             wisp-server-node / epoxy-server / bare-server-node
                         opens the TCP/UDP socket to destination:443, forwards bytes, cannot read them
```

### Layer by layer

**[1] Page runtime.** Two halves. The *service worker* owns the network: it holds a routing table from `/<proxy-prefix>/<encoded-url>` back to real URLs, decides which requests are proxied, and answers from cache or transport. The *injected client* owns the environment: it must be installed before any page script runs and must virtualize `location`, `document.URL`, `document.domain`, `history.pushState`, `document.cookie`, `localStorage`/`IndexedDB`, `navigator`, `XMLHttpRequest`, `fetch`, `WebSocket`, `EventSource`, `Worker`, `import()`, `new Function`, `eval`, and `postMessage` origins. Scramjet compiles this into a `client` bundle plus a `sync` script (for synchronous bootstrapping before first paint) and an `rpc` channel.

**[2] Rewriter.** The only place a compiler belongs. Scramjet's rewriter is Rust compiled to WASM (the repo carries both a `native` and a `js` crate, plus a coverage macro for testing which syntax it actually handles). It rewrites four grammars — HTML, CSS, JS, and JSON/other inline blobs — because escaping only works per grammar. The hard parts are not the URL attributes; they are `eval`/`new Function`, dynamic `import()`, string-concatenated URLs, `document.write`, `srcset`, `@import`, `<base href>`, `<iframe srcdoc>`, `blob:`/`data:` URLs, CSS `url()` in custom properties, WebAssembly module imports, and CSP nonces.

**[3] Transport.** A deliberately tiny interface, because everything above it must not care who terminates TLS. Two operations — "make an HTTP request, stream the response" and "open a stream to host:port" — behind a shared worker so every tab shares one connection pool. This is the seam that made the 2024 transport war survivable: Bare didn't have to be rewritten out of upstreams, it just became one option.

**[4] Protocol.** Wisp, because a WebSocket is the only bidirectional byte channel a browser will open to an arbitrary server without special negotiation. One WebSocket carries N logical streams; each packet is `type:u8 | stream_id:u32 | payload`, little-endian, with `CONNECT` (TCP/UDP + host + port), `DATA`, `CONTINUE` (credit in *packets*, not bytes), `CLOSE`, and an extension for stateless resets. Servers are cheap to write: there are reference implementations in Node, Python, C++, Rust (`epoxy-server`), and WASIX.

**[5] Relay.** Owns the socket, not the session. It resolves DNS, dials, forwards, and enforces policy (per-IP bandwidth, port allowlists, DNS pinning, egress selection). Correctly designed, it is stateless per stream and therefore trivially scalable; incorrectly designed, it is a single WebSocket that every stream for a tab shares, which is where HOL blocking comes from.

### What each transport actually buys

| | Bare (HTTP) | epoxy-tls | libcurl.js |
|---|---|---|---|
| TLS terminates in | relay | browser | browser |
| Relay can read traffic | yes | no | no |
| Raw TCP sockets | no | yes | yes |
| HTTP/2 to destination | no | yes (hyper) | yes (libcurl) |
| HTTP/3 / QUIC to destination | no | no | no |
| Code path | JS/Node | Rust→WASM | C→WASM |
| Cost per tab | ~0 | WASM instance + ~300 KB | WASM instance + ~550 KB |
| Deployment | any HTTP host, CDN-friendly | needs long-lived WS + raw TCP | same as epoxy |

The reason both WASM clients exist and both are maintained is not redundancy for its own sake: they have different bugs against different origins. libcurl brings curl's twenty years of server-compat quirks; epoxy brings a memory-safe, async-native, much smaller attack surface. A serious stack keeps both behind one interface — which is what proxy-transports is for.

---

## 3. The invariants (this is the spec skeleton)

Every proxy in the history above fails at exactly one of these. A from-scratch design should treat them as acceptance criteria, not features.

1. **URL bijection.** Every real URL has exactly one proxy URL; every proxy URL decodes unambiguously; relative resolution, `<base>`, `history`, redirects, `Location`, `Content-Location`, and `url()` all survive the round trip. Must be stable across tabs and reloads (hence Rammerhead's insight that the URL space is a *session*, not a request).
2. **Origin virtualization.** `location.origin`, `document.domain`, cookies, storage, `postMessage` targets, and `Origin`/`Referer` headers must all agree on the fiction. If any one leaks the proxy origin, the site either breaks or the user deanonymizes.
3. **Response fidelity.** Status codes, `Content-Length`, charset, compression, range requests, streaming (no buffering), cookie attributes rewritten to proxy scope, and CSP/CORS headers rewritten rather than stripped.
4. **Request fidelity.** Method, body, multipart, `Sec-Fetch-*`, client hints, header order, and TLS fingerprint — because destination WAFs now classify clients by the last two, not by IP.
5. **Containment.** Anything that can load a resource must be intercepted: `fetch`, `XHR`, `WebSocket`, `EventSource`, `Worker`, `SharedWorker`, `importScripts`, `import()`, `<script>`/`<link>`/`<img>`/`<video>`/`<audio>`/`<track>`/`<embed>`/`<object>`, `WebTransport`, `sendBeacon`, `ServiceWorker.register`, `Notification` icon fetches.
6. **Session isolation.** Per-tab cookie jars and storage partitions, a per-session URL space, and no cross-tab leakage of state belonging to a different destination.

---

## 4. Where today's stack is weak (i.e. where "most advanced" is actually available)

Ranked by how much a site or a user notices the difference.

1. **Transport is TCP-inside-TCP.** Every stream for a tab rides one WebSocket over one TCP connection. A single lost packet stalls every stream in that tab, and destinations speaking HTTP/3 get downgraded to h2. A modern transport wants QUIC underneath: either MASQUE (`CONNECT-UDP`/`CONNECT-IP`), or WebTransport as the browser-side channel, so streams are independent at the transport layer, with 0-RTT reconnects.
2. **Wisp flow control is packet-counted, not byte-counted.** Credits in packets means jitter for large frames and no usable backpressure for media. Byte-based credits with per-stream windows is strictly better and still trivial to implement.
3. **TLS fingerprint divergence.** ephemeral WASM TLS stacks present a ClientHello, HTTP/2 SETTINGS, and header order that match no real browser. Cloudflare-shaped edges notice. Deliberate fingerprint parity (curl-impersonate-style, or a Chrome-Util-style BoringSSL profile) is the single highest-leverage anti-detection move nobody in this stack has made.
4. **DNS is deferred to the relay.** The relay resolves, so the destination sees the relay's resolver, DNS-based geo/CDN decisions are wrong, and the user's DNS policy is silently overridden. Doing resolution client-side (DoH, pinned) and passing IP + SNI to the relay fixes correctness and privacy at once.
5. **HTTP/3 and WebTransport destinations are unroutable.** No QUIC inside the proxy means no h3, no `WebTransport` sites, and poor media performance (YouTube is served over h3 to normal browsers).
6. **Fingerprint fidelity of the *page*.** `navigator.userAgentData`, `navigator.plugins`, WebGL renderer, timezone, `Intl`, screen metrics, and `Sec-CH-UA` must be consistent with the rewritten UA. Half-spoofed clients are more detectable than unspoofed ones.
7. **Multi-tab and multi-device session state.** Cookie syncing exists (Rammerhead) but is not a first-class part of the modern stack; two tabs of the same site frequently disagree about their own state.
8. **Abuse economics.** Public proxies die of abuse, not of engineering. Rate limits, egress pools, blocklists, and per-session quotas are part of the architecture, not the deployment.
9. **Observability.** Nobody in this ecosystem can tell you *why* a site broke. A rewriter-coverage corpus (which syntax, which API, which header) plus per-site failure attribution is the difference between a demo and a product.
10. **Trust boundary is undocumented.** epoxy/libcurl give end-to-end encryption, but the JS shim that calls them, the service worker that routes, and the rewritten page all run in the same origin as whatever the proxy serves. A real system needs an explicit threat model for XSS in proxied content, worker scope collisions, and cache poisoning.

---

## 5. What this means for wayfarer

The stack we are inheriting is a good *specification* and a mediocre *implementation*. The layers are correct; each one is under-built.

Proposed ownership boundary, top to bottom:

- **Own the rewriter and the client sandbox.** It is the only part that determines whether sites work, it is pure logic, and it is testable without a network. Build a coverage harness first: a corpus of real pages, with a pass/fail signal per syntax construct.
- **Own the transport interface, borrow the transports.** Speak proxy-transports' shape (request + connect, shared worker, swappable) so epoxy, libcurl, and Bare remain usable as fallbacks, then add one transport nobody has: QUIC/MASQUE or WebTransport with byte-credited streams.
- **Own the relay only as much as policy requires.** It should be boring: dial, forward, meter, block, never inspect content. Anything smart in the relay is a scaling and privacy bug.
- **Treat fingerprint parity as a first-class subsystem**, on both sides of the wire (TLS/HTTP2 on the transport, navigator/CH on the page).

Open decisions for the next note:

- Rewriter implementation: Rust→WASM (Scramjet's choice, fast, shares the parser with the native test harness) vs TypeScript (faster iteration, worse perf, no grammar-level rigor). Leaning Rust with a TS prototype for the corpus harness.
- URL space: path-encoded (`/prefix/<url>`) vs session-subdomain vs opaque token. Path is the only one that survives service-worker scope and third-party cookies being blocked.
- Whether to target `file://`-like full sandboxing or to stay a same-origin rewrite — this decides the entire security model.

---

## Appendix: chronology

| Date | Event |
|---|---|
| 1994-05 | CERN `cern_httpd` gains full-method proxying + caching; Luotonen & Altis, *World-Wide Web Proxies* (WWW'94) |
| 1995 | The Anonymizer launches, derived from the public-domain CERN proxy |
| 1996 | CGIProxy (James Marshall), Perl CGI proxy with URL rewriting |
| 2002–2007 | PHProxy (Abdullah Arif) defines the PHP-proxy era |
| 2008-05 | Glype peak: 4,500+ "powered by Glype" sites; filter vendors begin fingerprinting proxy scripts |
| 2011-03 | node-unblocker: streaming node.js proxy, pretty URLs, cookie path rewriting |
| mid-2010s | testcafe-hammerhead: injected client script overrides URL-bearing DOM properties |
| 2018-05 | Wombat extracted as a standalone client-side rewriting library |
| 2020-07 | Alloy (TitaniumNetwork) |
| 2021-01 | Womginx: Wombat + nginx, rewriting brain moves fully client-side |
| 2021-07 | Corrosion replaces Alloy |
| 2021-08 | Rammerhead: per-session URL space + cookie/localStorage sync |
| 2022-01 | TompHTTP Bare server spec: the dumb, rewriteless transport |
| 2022-07 | Ultraviolet: service-worker interception + Bare; becomes the reference architecture |
| 2024-01-01 | libcurl.js: libcurl in WASM |
| 2024-01-06 | epoxy-tls: rustls + hyper in WASM |
| 2024-01-12 | Wisp protocol v1: multiplexed TCP/UDP over one WebSocket |
| 2024-02 | bare-mux: runtime-swappable transports |
| 2024-05 | Scramjet: successor to Ultraviolet |
| 2025-12 | proxy-transports replaces bare-mux; Puter publishes the Scramjet architecture write-up |
| 2026-12-12 | Scramjet 3.0.0-alpha.1 |

## Sources

- Luotonen & Altis, *World-Wide Web Proxies*, 1994 — <https://www.w3.org/History/1994/WWW/Proxies/>
- Boyan, *The Anonymizer: Protecting User Privacy on the Web*, CMU, 1997
- James Marshall, CGIProxy (source header and project page) — <https://jmarshall.com/tools/cgiproxy/>
- Brozycki, *Detecting and Preventing Anonymous Proxy Usage*, GIAC, 2008
- nfriedly/node-unblocker README — <https://github.com/nfriedly/node-unblocker>
- Wombat — <https://github.com/webrecorder/wombat>; testcafe-hammerhead — <https://github.com/DevExpress/testcafe-hammerhead>
- TitaniumNetwork docs and project READMEs (Alloy, Corrosion, Ultraviolet) — <https://docs.titaniumnetwork.org/>
- binary-person/rammerhead — <https://github.com/binary-person/rammerhead>
- TompHTTP Bare server — <https://github.com/tomphttp/bare-server-node>
- Wisp protocol spec — <https://github.com/MercuryWorkshop/wisp-protocol/blob/main/protocol.md>
- epoxy-tls — <https://epoxy.r58playz.dev/>; libcurl.js — <https://github.com/ading2210/libcurl.js>
- Scramjet repo/wiki — <https://github.com/MercuryWorkshop/scramjet/wiki>
- Velzie, *How I Ported the Web to the Web!*, Puter, 2025-12 — <https://developer.puter.com/blog/how-I-ported-the-web-to-the-web/>
