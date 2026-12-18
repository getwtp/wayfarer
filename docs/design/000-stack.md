# 000 — The stack

Status: proposed architecture, 2026-12-15 (revised after review). Depends on [history and stack](../research/000-the-stack-and-its-history.md), [engine](../research/001-transport-engine.md), [protocol](../research/002-protocol-design.md).

## Thesis

Compatibility is the product of three things, and only the first one is about rewriting:

1. Every way a page can send or receive bytes is handled — not just the ones that show up in the DOM.
2. The fake browser we put around the page behaves like a real one, including where it is ugly.
3. Traffic to the real server looks like traffic from a real browser.

We have a good record of where the current stack fails at all three, and it is not a list of websites. It is a list of causes, and each cause has an architectural fix.

## 1. What actually breaks

From Scramjet's public issue tracker, sorted by cause rather than by symptom:

| Cause | What it looks like | Fix |
|---|---|---|
| Rewriter bugs | destructuring keys wrapped in `$prop()`, inline function args skipped, wrapper glued to `typeof` (#239, #232, #185); crashes on JavaScript that YouTube generates at runtime (#206) | treat the rewriter as a compiler: a grammar-level test corpus in CI, before any page sees it |
| Sandbox behaving differently from a browser | `srcdoc` throws inside `about:srcdoc` (#251), `Reflect.get` leaks real data (#234), `toString` returns garbage (#177), wrong `event.source` (#191) | a test suite of browser-behaviour assertions for every API we patch |
| Missing channel | WebSockets broken (#162, #82), downloads broken (#102), IndexedDB stores missing (#132) | a written checklist of every channel, each with an owner and a test |
| Chrome-only assumptions | Safari can't move a `ReadableStream` between contexts (#192), Firefox rejects `cssRules` (#240) | never pass anything but raw bytes between contexts; test on all three engines |
| Things tied to the real origination | reCAPTCHA "invalid domain for site key" (#63), BotGuard (#76), OAuth `redirect_uri` (#151), Microsoft/Fandom/Discord logins | these cannot be rewritten; see §5 |
| One transport is the real one, others rot | Bare fallback makes "90% of the service invalid" (#88) | test every transport equally |
| Memory and lifecycle | dies after ~2 minutes on one page (#218), cookie sync stalls 1s per request (#250) | hard memory ceiling per session; no synchronous cross-context calls |
| Server-side request forgery | (#168) | resolve, check against an allowlist, then dial by IP |

The useful part: almost none of these are site-specific. The current stack finds them because users report them. We should find them because a test failed.

## 2. One surface, one server job

The server does exactly one thing: it opens a connection to a host and port, forwards bytes in both directions, and meters them. It never parses HTTP, never terminates TLS, never rewrites, never caches. That is the whole server.

Everything else happens in the browser: TLS, HTTP, parsing, rewriting, cookies, storage, and every decision about what a page is allowed to see.

So there is one abstraction across the wire — a stream to `host:port` — with two kinds: reliable (TCP) and unreliable (UDP). Every feature the page has reduces to one of those:

| What the page does | What crosses the wire | What the server does |
|---|---|---|
| fetch, XHR, page load, SSE, downloads | TCP stream, TLS terminated in the browser | forward bytes |
| WebSocket | TCP stream after the upgrade | forward bytes |
| WebRTC (video, data channels) | UDP datagrams, ICE and DTLS untouched | forward datagrams |
| QUIC / WebTransport destinations | UDP datagrams | forward datagrams |
| video, MSE, large downloads | TCP stream, byte-exact | forward bytes |

This is the correction to my previous draft. I described four "modes" and that was wrong twice over: it invented server topologies that don't need to exist, and it made the cheap part of the system sound expensive. There is one surface and one server behaviour. What varies is only what the client does with the pipe, which is the client's business and costs the server nothing.

It also means WebRTC is not a special server mode. If the relay carries UDP, WebRTC works the same way everything else does: the sandbox rewrites the SDP and the ICE candidates so the browser talks to our relay, and the relay forwards datagrams without understanding them. That is a client-side rewriting job, not a second product.

## 3. The channel checklist

The practical artifact. Every row needs an owner and a test; "we'll see if it works" is not a plan.

| Channel | What the client must do |
|---|---|
| Page loads, `history`, redirects | keep the URL mapping exact, including back/forward and reload |
| `<script>`, modules, `import()`, import maps | rewrite the module graph, including specifiers computed at runtime |
| `fetch` / XHR | stream request and response bodies both ways, honour `AbortSignal`, `duplex: "half"`, redirect modes |
| WebSocket | real upgrade, subprotocols, binary frames, no buffering, ordering preserved |
| SSE | flush every event as it arrives, handle reconnect and `Last-Event-ID` |
| WebRTC | rewrite SDP and ICE to point at the relay; pass datagrams through untouched |
| WebTransport, QUIC origins | UDP through the relay; needs a QUIC-capable engine eventually |
| Video, MSE, HLS, DASH | byte-exact ranges, `206`, never touch media bytes, get blob URL lifetimes right |
| Workers (all kinds) and worklets | inject the bootstrap, handle `importScripts`, keep each site's workers separate |
| WebAssembly | byte-exact, correct `Content-Type`; we cannot rewrite inside it |
| Forms and POST navigations | exact bodies, multipart, file inputs, preserve 307/308 |
| Uploads and downloads | `Content-Disposition`, blob and data URLs, ranges, filenames |
| Cookies | one jar per tab, `SameSite`, `Partitioned`, `__Host-`, scope rewritten correctly |
| Storage (localStorage, IDB, OPFS, Cache) | per-site separation, correct quota behaviour, correct IDB object shape (#132) |
| BroadcastChannel, SharedWorker, `postMessage` | separated per site (#200), correct `source` and `origin` |
| Push, notifications, permissions | proxy the prompt and the subscription endpoint |
| Camera, mic, screen capture | local only; must never touch the relay |
| CSP, COOP/COEP, OAC, DIP, SRI, CORS | rewrite, never strip; keep report-only behaviour |
| Preload, prefetch, preconnect, speculation rules, `ping` | these are requests you don't see in the DOM and they leak the real origin if missed |
| PDF viewer, `view-source`, `about:` | dedicated handling, not the generic path |
| Environment values (`navigator`, screen, memory, battery) | consistent with the user agent we claim |
| OAuth, CAPTCHA, WebAuthn | cannot be done by rewriting — §5 |

Two rules fall out of the list. Media and real-time traffic must never be terminated by us, only forwarded. And anything that the real server ties to its own origin (a site key, a relying-party ID, a registered redirect URI) cannot be faked convincingly, so it needs a decision rather than a workaround.

## 4. Components

```mermaid
flowchart TD
  subgraph tab["Browser tab"]
    page["page, believing it is on the real origin"]
    sandbox["sandbox — client, bootstrap, patched APIs"]
    router["router — service worker, routing, cache"]
    rewriter["rewriter — Rust to WASM"]
    engine["engine — TLS, HTTP/1.1, h2, h3"]
    proto["proto — framing, flow control, priorities"]
    page --> sandbox --> router
    router --> rewriter
    router --> engine --> proto
  end
  proto -->|"WebSocket now, WebTransport later"| relay["relay — dial, forward, meter, block"]
  relay --> origin["origin"]
  control["control — sessions, quotas, policy"] -.-> relay
  corpus["compat — corpus, attribution"] -.-> control
```

| Piece | Language | Does | Never does |
|---|---|---|---|
| `sandbox` | TypeScript | makes the page believe it is on the real origin; patches APIs; owns cookies and storage | parse network responses |
| `rewriter` | Rust → WASM | edits HTML, CSS, JS, JSON | know anything about the network |
| `router` | service worker | decides what each request is and where it goes; per-session cache | framing |
| `engine` | Rust → WASM | speaks TLS and HTTP to the real server, presents a browser-like fingerprint | rewriting |
| `proto` | TypeScript and Rust | framing, flow control, priorities, datagrams | understand HTTP |
| `relay` | Node, Workers, Rust | opens the connection, forwards, meters, enforces policy | decrypt, parse, cache |
| `control` | TypeScript | sessions, quotas, egress policy, the site-quirk table | sit in the data path |
| `compat` | TypeScript and CI | the test corpus, failure attribution | anything user-facing |

The boundary that matters: the rewriter never learns about the network, and the relay never learns about the page. Every generation of proxy that blurred those two got slow and fragile.

## 5. Where rewriting stops

Some pages cannot work through a rewriting proxy, and it is better to say which than to pretend otherwise. The blockers are cryptographic or server-side: a reCAPTCHA site key is registered to a domain, a WebAuthn credential is bound to a relying-party ID, Widevine licences are issued per origin, and OAuth providers check the registered redirect URI. None of that can be patched in JavaScript.

Three honest options:

1. **Refuse.** Those sites don't work; the proxy says so clearly instead of half-loading. Server cost: zero. This is the default.
2. **Forward-only.** For a page that needs its own transport but not rewriting (a canvas game, a raw WebRTC app), carry the traffic and skip the rewriting. Still one surface, no extra server work.
3. **A real browser on a server**, streaming pixels, for the handful of cases that need the true origin. This is the only expensive option, roughly two to three orders of magnitude per session, and it is a different product sharing a login store — not a mode of the proxy. It stays out of the data path and off unless someone asks for it.

If we do build (3), the useful trick is to use it only for the login: sign in where the origin is genuinely correct, then copy the resulting cookies into the rewritten session and continue on the fast path. That turns the largest failure class into a one-time cost. But it is optional, and the stack has to be good without it.

## 6. What every channel must guarantee

Written as properties we can test, not intentions:

- **Byte-exact.** For forwarded traffic, what the server sent is what the page gets. Tested by hashing ranged pieces of media and wasm.
- **Streaming.** First byte arrives without waiting for the last. Tested with a slow origin.
- **Bounded memory.** Peak memory per session stays under a fixed number regardless of file size; a 2 GB download costs kilobytes (#218).
- **Errors stay errors.** Origin status codes, network failures and policy blocks are distinguishable to the page and to us (#250 is what happens when they aren't).
- **Bytes only between contexts.** No streams or other structured objects passed between windows and workers — Safari can't (#192).
- **Patching survives patching.** Every patched API can be patched twice, restored, and re-patched without leaking state.
- **No origin leaks.** A fuzz corpus of ways to read the real origin (`location`, `document.URL`, `referrer`, `postMessage` targets, `import.meta.url`, stack traces, stylesheet URLs, error URLs) must come back clean.

## 7. Looking like a real browser on the wire

The engine presents a profile rather than doing whatever its library defaults to: the TLS handshake as a specific Chrome build does it, the same HTTP/2 settings, the same header order and casing, client hints consistent with the user agent the sandbox reports, and the same connection reuse behaviour. Profiles are versioned data, pinned to a Chrome release, and checked in CI by an external service that fingerprints us — not by our own opinion of ourselves.

## 8. Security

| Risk | Mitigation |
|---|---|
| XSS in proxied content reaches our code | our code runs in a worker with no DOM; no `eval`; strict CSP on the shell |
| One page attacks another's session | per-session origin, per-tab storage, nothing shared across sessions |
| Cookie theft | cookies stay in the browser; the engine does not keep a second jar |
| SSRF (#168) | resolve, check against an egress allowlist, dial by IP, block private and metadata ranges, re-check after redirects |
| Relay used as an open proxy | per-session quotas, per-IP limits, port allowlist, a destination-host allowlist (draft 02 §13) — a deployment that serves the public runs one, and an empty allowlist is an open proxy that only a demo uses — and abuse signals in the protocol |
| Relay is compromised | TLS is terminated in the browser, so the relay can only drop traffic, not read or alter it |
| Cache poisoning | cache key includes session, profile and rewriting version |

## 9. What it costs

Per session, the server holds one socket, two buffers, and a counter. There is no per-byte server CPU beyond the kernel copying bytes. That is why this design is cheap: all the expensive work — parsing, rewriting, TLS, HTTP — happens on the user's machine, and the part that scales with users is almost free.

The things that would actually cost money: a remote browser (§5, optional, off by default), and egress bandwidth. Nothing else in this design does.

### Capacity: the numbers behind "a fat pipe"

Bandwidth is the binding constraint, not CPU, and the arithmetic is unforgiving.

- 10 Gbps saturated is **1.25 GB/s**, or **3.2 PB/month**.
- One browsing user averages maybe 2–5 Mbps. So 10 Gbps is roughly **2,000–5,000 concurrent users**, or ~1,000 1080p streams.
- At transit prices (a few dollars per Mbps/month for a 10G commit) that is a few thousand dollars a month. At cloud egress prices (per GB) the same traffic is **hundreds of thousands** a month. Same pipe, two very different businesses, and it decides where the relay runs.

CPU is the second constraint, and it is a relay-implementation constraint rather than a protocol one:

- The reference relay is Node, single-threaded. Measured on loopback: ~0.55–0.9 Gbps for one stream in one process, forwarding 64 KiB frames.
- So 10 Gbps of relay needs roughly **12–18 processes** behind `SO_REUSEPORT`, or a faster forwarder.
- Because the wire format has one implementation per language, a production relay written in Rust could reuse the `wtp` crate directly — the same codec, the same vectors, no second implementation to keep honest.

Two things do not scale with bandwidth and are worth not confusing with it: latency (one relay hop, reduced by pooling origin connections) and per-connection memory (bounded by the window sizes in the protocol, which is why they are configurable).

## 10. Build order

Each step is gated by the test corpus, not by a demo.

1. **Corpus and attribution.** 50 origins, an assertion per channel, three engines, run against every transport. Nothing else starts first.
2. **Protocol, relay, reference client.** Measure against Wisp on a lossy link. No rewriting yet — this step proves the data path.
3. **Router and rewriter skeleton.** Documents, CSS, modules, `fetch`. First real page load.
4. **Sandbox with the behaviour suite.** Patched APIs pass browser-behaviour assertions before any site work.
5. **Channel checklist sweep**, in the order the corpus says hurts.
6. **Engine swap.** Our TLS and HTTP behind the same seam, with fingerprint profiles checked in CI.
7. **Optional extras.** Site-quirk table, forward-only fallback, and — only if we decide we want it — the remote browser.

## 11. Non-goals

- A VPN. This is an application-layer proxy, not a device tunnel.
- A scraping API.
- Being faster than native browsing. The goal is to be indistinguishable, and then faster where the design allows.

## 12. Open questions

- **What is a session?** A tab, a browser profile, or a login identity? It decides storage separation and the URL layout, and changing it later is a rewrite.
- **Do we support the origin-bound sites at all** (logins, captchas, DRM), or refuse them and say so? Default in this doc is refuse; the alternative is the optional browser in §5.
- **Who owns the cookie jar**, the sandbox or the engine? The sandbox should, but the engine needs enough of a view to reuse connections.
- **Does WebCrypto beat software AES** for the record layer? If it does, the engine has to be built async from the start.
- **How are site quirks governed?** A per-site patch table is a supply chain. Versioned, reviewed, revocable.
