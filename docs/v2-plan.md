# v2 plan

Status: proposed plan, 2026-12-15. Builds on the frozen [v1 scope](v1-scope.md), the
[v1 protocol](protocol/draft-01.md), the [stack design](design/000-stack.md), and the
[v1 bring-up plan](design/001-bring-up.md).

v1 is closed, so the work here is open but not yet a contract. Track A waits on draft 02 (A0,
issue 8). Track B starts where the corpus points: the corpus and the prefix pass (issues 7 and 6).

v2 is the release that finishes the transport the v1 scope deliberately left reserved, and
then makes real pages work on roots the transport gives it. It has two tracks that ship
under one version label:

1. **WTP 2 — transport.** A QUIC/WebTransport carrier, real UDP and datagrams, priorities,
   multipath, session and stream resumption, per-destination pacing, and a production relay
   in Rust.
2. **Proxy 2 — product.** The router, rewriter, sandbox, channel sweep and HTTP/2–3 engine
   that turn the proven pipe into a proxy pages can use. Product work starts on v1 and
   does not wait for transport v2; only HTTP/3 and WebTransport pages depend on it.

The rules from `AGENTS.md` still hold: v2 is a contract, spec and vectors come before both
implementations, every wire change has a test and a vector, and the relay never learns HTTP
or page content.

## What v2 is not

- Not a remote browser or pixel streamer. Still v3 or never.
- Not a workaround for OAuth, CAPTCHA, WebAuthn or DRM. Those sites are refused clearly;
  a forward-only path remains allowed.
- Not caching, a CDN, accounts, billing, dashboards or deployment tooling.
- Not a protobuf/IDL rewrite of control frames. TLV is sufficient and the data path stays
  raw bytes. Revisit only if control-only frames become unmanageable.
- Not an HTTP-parsing relay. Connection coalescing does not exist in the relay because it
  would require HTTP knowledge.

---

## Track A — WTP 2

### A1. Versioning and compatibility

WTP 2 bumps the negotiated `version` in `HELLO` to `2`. The preface stays the fixed 8-byte
magic `WFAR/1\r\n`; changing the preface would make v1 close before `HELLO` version
negotiation and remove graceful downgrade. Draft 02 will document the preface as fixed
magic and keep version selection entirely in `HELLO`.

- A v2 endpoint offers version 2, accepts the highest version the peer also offers, and
  behaves exactly as v1 when version 1 is selected.
- A v2 client talking to a v1 server gets the server's `HELLO` version 1 and sends no
  v2-only frame. A v1 client talking to a v2 server gets version 1 and sees a v1 peer.
- Capability-gated features are used only after both sides advertise them. A feature that
  must be understood is advertised with the `required` flag; a peer that does not
  understand it gets `ERROR`/`NO_COMMON_CAPABILITY`.
- A v1 peer that receives `DATAGRAM` or `CONNECT` with `proto = 2` still gets
  `RESET`/`BLOCKED_BY_POLICY` and the connection survives, as draft 01 requires.

Wire additions for draft 02 (exact byte layouts land in the draft before code):

| Area | v2 change |
|---|---|
| `DATAGRAM` (`0x07`) | Payload is one datagram, raw bytes, stream id identifies the UDP association. Allowed only on an unreliable-datagram carrier. No fragmentation, retransmission, ordering or `WINDOW` accounting. |
| `CONNECT` (`0x02`) | `proto = 2` opens a connected UDP association to `host:port` (after policy and address checks). Reuses `ip`, `weight`, `parent` and `tag` options. |
| `RESUME` / `RESUMED` | New control frames at the next free ids to reconcile retained streams on a resumed session. Both sides exchange receive offsets, `FIN` state and reset state before retransmitting. |
| Capabilities | `carrier` may repeat to advertise supported carriers; `datagram-reliability` defines best-effort datagram support; `session-resume` gets concrete semantics; add `stream-resume` as a separate capability so the two rollout steps can be negotiated independently; `priority = 1` means weights and parent dependencies are honored. |
| Limits | `max_datagram` defaults to 1200 in v2 and is clamped to the carrier's available datagram payload after frame overhead. `max_streams` and flow-control windows remain per negotiated connection/carrier; session quotas span carriers. |

Source of truth order for every row: draft-02 → `spec/vectors.json` → `wtp` and
`relay/src/protocol.mjs`. No implementation lands a row alone.

### A2. Session, carriers and multipath

Split what v1 calls a connection into two concepts in the core and both relays:

- **Session** — authenticated identity, quota counters, the single-use session token chain,
  retained streams for resumption, and the session-wide stream id space. The client
  allocates stream ids monotonically for the session; ids are never reused.
- **Carrier** — one attached transport connection with its own `HELLO`, flow-control
  windows, ping state and lifetime. A carrier transports frames for the streams bound to
  it. Carriers available in v2:
  - `ws` (capability value 1): the v1 reliable ordered WebSocket carrier, frames
    coalesced as today.
  - `webtransport` (values 3 and 4): WebTransport over HTTP/3. A carrier has one reliable
    control stream for stream-0 frames, one reliable WebTransport stream per WTP stream
    for that stream's data and stream-scoped frames, and unreliable WebTransport
    datagrams for `DATAGRAM` frames. The per-stream stream begins with the WTP stream id
    varint and then carries normal WTP frames for that stream. Loss on one QUIC stream no
    longer stalls frames for unrelated WTP streams.
  - Raw TCP (value 2) remains reserved and unbuilt in v2.

Binding rules:

- `CONNECT` is sent on the chosen carrier's control channel and pins the stream to that
  carrier for its whole life. Frames for a stream arriving on another carrier are rejected
  and reset; the session survives.
- `WINDOW` for a stream belongs on the stream's carrier. Stream-0/control frames are
  carrier-scoped unless explicitly the session token exchange.
- A client may attach several carriers to one session (for example one WebSocket plus one
  WebTransport, or two WebTransport connections). A client chooses the carrier per
  `open()`. The relay caps carriers per session and shares session quotas across them.
- `GOAWAY` drains the carrier it arrives on. The session ends when its last carrier closes
  or its token expires. Stream resumption is the only way a live stream changes carrier.
- Each `HELLO` response rotates the session token. Tokens are single-use, short-lived,
  bound to the authenticated identity and consumed atomically. A token chain lets the
  client attach the next carrier using the token issued on the previous one; reusing an
  old token fails closed.

The core gains a session/carrier split rather than a second protocol. Keep modules small
per `AGENTS.md`: session state, stream table and replay buffers separate from carrier
state, framing and messages. The host owns carrier I/O; the core tells the host which
carrier each outbound frame belongs to. The `waf_*` calls the host drives that through
are [the translator API](design/002-translator-api.md).

### A3. UDP and datagrams

- `CONNECT proto = 2` creates one connected UDP association per stream. The relay checks
  the port policy and resolved address, opens a connected UDP socket, and forwards only
  datagrams to and from that destination. WebRTC candidates, a DNS server and a QUIC
  origin are each one association; an unconnected listener is not v2.
- Datagram boundaries are preserved always. A datagram larger than the effective
  `max_datagram` is dropped, never fragmented. Loss, duplication by the path, and reordering
  are tolerated and never reported as errors.
- Datagrams are only allowed on carriers with real unreliable datagram support
  (WebTransport datagrams). On a WebSocket-only session `CONNECT proto = 2` and
  `DATAGRAM` are refused exactly as v1 refuses them: `RESET` with `BLOCKED_BY_POLICY`,
  connection alive.
- UDP has no `WINDOW` accounting. Amplification and abuse are bounded by relay policy:
  default UDP port allowlist (443, configurable; WebRTC deployments opt in to a range
  explicitly), egress address checks against private, loopback, link-local and metadata
  ranges, per-datagram size minimum/maximum, per-stream and per-session datagram rate and
  burst limits, and a maximum number of UDP associations. Inbound overload is dropped;
  a flooding peer gets its association `RESET` with `THROTTLED` and a retry hint.
- `DATA` on a UDP stream and `DATAGRAM` on a TCP stream reset that stream with
  `PROTOCOL_VIOLATION`; they do not kill the session. Idle associations close on a
  configurable UDP idle timeout.

### A4. Priorities and per-destination pacing

- Honor the `weight` and `parent` options that draft 01 already defines. The scheduler is
  weighted deficit round-robin over bounded per-stream queues; a stream with a parent is
  not served ahead of a live parent. Bounded queues mean priority cannot grow memory.
- The relay advertises `priority = 1` when it implements the scheduler; ignoring weights
  keeps the advisory declaration. The client API exposes weight and parent on `open()`.
- Add a relay-side per-destination pacing layer grouped by resolved `(address, port)`.
  It does not parse HTTP and does not pool or coalesce streams into shared sockets; it
  shares aggregate pacing budget across the streams heading to one destination. Measure
  coupling and fairness before choosing adaptive parameters; keep the Node reference
  simple and implement the production controller in the Rust relay.

### A5. Resumption

Session resumption and stream resumption ship separately behind their own capabilities.

**Session resumption (`session-resume`)**

- The relay issues a short-lived opaque session token in `HELLO`; the client presents it
  on a new carrier. Validated tokens restore the session's identity, quotas and carrier
  membership; tokens rotate on every `HELLO`, are single-use and are atomically consumed.
- Invalid, expired or replayed tokens never grant old state. The relay starts a fresh
  session and gives the client no oracle about why; the client falls back to fresh streams.
- Retention is bounded in time and memory: configurable token lifetime and grace window,
  a maximum retained stream count and a byte cap bounded by negotiated windows. When a
  budget is hit, the oldest retained streams are dropped and reported as reset on resume.

**Stream resumption (`stream-resume`)**

- When both sides advertise the capability, each direction tracks a byte offset per stream,
  retains sent-unconsumed bytes in a bounded replay buffer, and keeps `FIN`/`RESET` state.
  The buffer is bounded by flow-control credit, because a sender cannot spend more than
  the peer granted.
- On a resumed session the client sends `RESUME` with its per-stream receive offsets and
  half-close state; the relay compares with its retained table and answers `RESUMED` with
  surviving streams, its own offsets and any streams that died. Streams absent from the
  answer are reset locally. New `CONNECT`s wait until the handshake completes.
- Each side retransmits only bytes past the receiver's reported offset, under fresh
  carrier windows. Stream ids remain the session's ids and are never reused. Duplicate or
  impossible offsets are a protocol error on that stream, never a silent overlap.
- A carrier that is still alive when a resumed token is used is fenced: resumed streams
  move atomically to the new carrier and the old carrier is drained or closed so both
  cannot write the same stream.
- Streams whose origin socket ended during the gap are retained as `FIN`/`RESET` state, not
  as open sockets. Anything beyond the grace window is gone.

This is deliberately harder than reconnecting. The gate is a mid-transfer carrier drop
with a byte-identical result, plus replay, expiry and memory-bound tests; if the memory
gate fails, ship session resumption and keep stream resumption off. Ordering is
load-bearing for the reason [phase guards](design/007-phase-guards.md) sets out: `RESUME`,
`RESUMED` and a new `CONNECT` are each well formed whenever they arrive, and legal only
after the message before them.

### A6. Rust production relay

The Node relay stays the readable reference implementation of every frame and vector, and
gains v2 frames plus WS and UDP carriers. The production relay is a new Rust crate using
the same `wtp` wire codec and golden vectors, with a native server state machine in the
Rust core (not a second Rust protocol implementation), and:

- WebSocket and WebTransport/QUIC carriers, UDP associations, priorities, pacing,
  resumption and carrier binding;
- the same policy enforcement as the Node relay: port allowlists, egress checks, quotas,
  connection caps, idle timeouts, datagram caps;
- measured throughput and bounded per-session memory, not assumed numbers.

New data-path dependencies (async runtime, QUIC/WebTransport, transport TLS) are a design
decision recorded in the crate's README with the feature they buy and the fallback if they
are unavailable. The absolute 10 Gbps target is a deployment target across workers, not a
single-process claim; the gate is a measured multiple over the Node reference per core
and bounded memory under the existing soak.

### Track A milestones and gates

| Milestone | Scope | Pass/fail gate |
|---|---|---|
| A0 — spec and vectors | Draft 02 wire decisions; golden vectors for datagram, UDP `CONNECT`, v2 capabilities, v2 downgrade, resume handshake, carrier misbinding, framing limits. | Both implementations decode every vector; a v1 peer still passes every v1 vector and rejection case. |
| A1 — compatibility core | Version 2 negotiation, session/carrier split, fixed preface, v2/v1 downgrade, v2 frame codecs in Rust and Node. | Full v2↔v1 interop matrix passes; downgraded v2 sends no v2-only frame; all v1 suites stay green. |
| A2 — WebTransport/QUIC carrier | Control stream, per-stream QUIC streams, WebTransport datagrams, carrier abstraction, browser and Rust clients. | A headless WebTransport page transfers data; one stalled WTP stream leaves unrelated streams unaffected under emulated loss; v1 rejection path still passes. The gate moves more than one session window of total in-flight data (16 MiB through the 8 MiB window, as 64 × 256 KiB and as 16 × 1 MiB with one stalled), so a carrier that never returns session credit cannot pass it. |
| A3 — UDP and datagrams | Connected UDP associations, `DATAGRAM`, unreliable-carrier restriction, port and address policy, amplification caps. | Datagram echo is boundary-exact; missing/reordered datagrams never error; oversize is dropped; a v1 relay rejects `proto = 2`/`DATAGRAM` without killing the session; caps hold under flood. |
| A4 — priorities and pacing | `weight` and `parent` parsing/scheduling, bounded queues, per-destination pacing. | Weighted fairness and parent ordering measured; one stalled stream does not slow neighbours; destination pacing benchmark improves over the unstyled relay without increasing peak memory. |
| A5 — multipath and resumption | Multiple carriers per session, token rotation/single use, session resume, `RESUME`/`RESUMED`, replay buffers, fencing. | Carrier drop mid-transfer resumes byte-identically; replay/expiry/fencing tests fail closed; memory stays under the session cap; multipath streams stay pinned and a lost carrier only affects its own streams unless resumed. |
| A6 — Rust relay | Native server state machine, QUIC/WebTransport server, policy parity, CI interop and soak. | Rust↔Node interop passes on shared vectors and real transfers; 1 GiB byte-identical and 100-stream soak pass on the Rust relay; throughput beats the Node reference per core as measured on the CI bench host. |

After A1, A2, A3, A4 and A5, run the carrier-coupling measurement from draft 01 §16/§17
before freezing binding rules: how much one stalled stream costs the other 63 under loss,
and how much a second carrier recovers. The numbers decide defaults and whether WebTransport
stream-per-WTP-stream is always on or opt-in; they do not reopen the wire format.

Track A shipped on 2026-12-17: [the Track A retrospective](track-a-retrospective.md) records what
its gates taught, what is still open, and what the next track should do differently.

---

## Track B — Proxy 2

Track B makes real pages work without rewriting the relay. The components and channel
checklist are already defined in [the stack design](design/000-stack.md); v2 turns them
into shipped, tested pieces. The service worker and Rust client from v1 are the starting
point; the rewriter and sandbox are new.

### B1. Corpus and attribution first

Before the rewriter grows, build the compatibility corpus and failure attribution:
50 origins, an assertion per channel, runs on Chromium, Firefox and WebKit where the
engine is available in CI or the local harness, and a failure attributed to rewriter,
sandbox, network/engine or origin-bound site. A site failure without an owner is not
actionable and does not enter the v2 gate.

Built: both tiers run, and the live tier recorded its first baseline — 34 of 51 origins
load with no rewriting, 43 load at all, and the five failures name an owner. The ranked
channel list it prints (`documents`, `spread`, `cookies`, `forms`, `sockets` first) is the
order B3 should be worked in.

### B2. Router, rewriter and sandbox

Landed first: the prefix-mapping pass in [`rewriter/`](../rewriter/) (HTML attributes and CSS
`url()`), which took the corpus from two known gaps to none. It is the narrow end of the rewriter:
the sandbox, the JS and JSON passes, the grammar corpus at scale and streaming are still ahead.

**Order inside B2, decided 2026-12-17: sandbox first, and the origin-leak harness before
either.** Two reasons. An origin leak cannot be repaired after the fact — a site that learns
the proxy origin refuses or fingerprints the client, and nothing ever tells us how many did —
and every channel written before the harness exists is written against an API surface the
harness will later change.

Built: the harness is `browser/leak/` — 33 surfaces read from inside a page under the prefix,
and three passes in one browser: the page through the prefix, the same page straight from its
origin, and that baseline with one surface patched by the runner to expose the prefix, which
the harness has to catch and name. The `origin-leak` CI job runs it on every push. It judges
the proxied pass `exposed`: every surface must show the proxy origin, so a surface that comes
back clean is a case that never looked. The claim itself is `--expect=clean`.

Built since: the origin sandbox — one injected classic script that closes 19 of the 33
surfaces, cookie and storage isolation per tab and per site, and a suite for patching that
survives a page's own patch and a revert. The `exposed` pass stands the sandbox down so
every surface is still measured on every push.

**The limit, measured.** 32 of the 33 surfaces leaked before the sandbox and 14 leak after
it. Every surface a patch can reach now agrees with a direct load: `error.stack` is
byte-identical, every resource and navigation timing entry names the believed origin, and a
getter saved from a descriptor and called again returns the mapped value. The 14 that remain
are named with owners in [design/008](design/008-origin-sandbox.md), and they are two
different problems that this plan keeps apart.

*Twelve are `location`, and `location` is unforgeable.* Its attributes are
`[LegacyUnforgeable]` — own, non-configurable accessors on the instance — so
`Object.defineProperty(location, "href", …)` throws `Cannot redefine property: href`, and
nothing a page can execute replaces them. The twelve, exactly: `location.href`, `.origin`,
`.host`, `.hostname`, `.port`, `.pathname`, `.search`, `.hash`, `.ancestorOrigins`,
`document.location.href`, and inside a worker `location.href` and `location.origin`. A
worker global's `location` is unforgeable in the same way, and a blob worker only trades the
prefix for a `blob:` URL that still names the proxy origin.

This is one fact about browsers rather than twelve defects: a document served on the proxy
origin cannot deny what origin it has, and a site that inspects `location` can tell it is
proxied. The consequence is a fingerprinting limit, not a silent-failure one — sites that
are origin-bound are already refused by policy rather than served broken, so no page reaches
a state where a check on `location` quietly fails it. Closing the twelve means serving the
document *at* the believed origin, which is a browser-level network layer (an extension, a
CDP-level fetch override, an embedded engine) or per-origin host mapping with local TLS. It
is not reachable by patching from inside the page.

*Two sit outside the page's realm and are not counted with the twelve.* `postMessage` origin
as the parent sees it: the observer is the other realm, our shell is on the proxy origin, so
the page cannot patch its parent's view of itself. And `import.meta.url`: it is bound to the
module record, with no accessor to patch and no object to shadow, so the only way in is
rewriting the module's own bytes — the rewriter's source pass (below), which is scheduled
work. When that pass lands the 14 fall to 13.

- **Router**: service-worker request classification, URL mapping with history/reload,
  routing to the engine and per-tab cache key (session, profile, rewrite version).
- **Rewriter** (`Rust → WASM`): grammar-level HTML, CSS, JS and JSON rewrites; a grammar
  test corpus in CI before any page sees a change; never parse network responses in the
  sandbox. The JS pass owns `import.meta.url`: it is syntax bound to the module record, so
  a source-level rewrite of the module's own bytes is the only surface the rewriter closes
  for the sandbox (see the limit above), and it is scheduled here rather than left to the
  API patching.
- **Sandbox**: patched browser APIs with a behaviour-assertion suite, cookies and storage
  isolated per tab/site, all values passed between contexts as raw bytes, patching survives
  patching twice and restoring, and an origin-leak fuzz corpus over every surface a sandbox
  can reach (`location`, `document.URL`, `referrer`, `postMessage` targets, stack traces,
  error URLs) that comes back clean. The unforgeable set is not part of that claim — it stays
  enumerated in the limit above and measured by the harness on every push.

### B3. Channel sweep

Implement and test the checklist in stack §3 in the order the corpus ranks failures:
fetch/XHR and `AbortSignal`, streaming, WebSocket/SSE, workers/worklets, forms/POST and
redirects, uploads/downloads and ranges, media/MSE byte-exactness, cookies/storage,
CSP/COOP/COEP/SRI/CORS (rewrite, never strip), preload/prefetch/speculation/ping, and
environment values consistent with the claimed user agent. Media and real-time traffic is
forwarded, never terminated.

### B4. Engine and HTTP/2–3

Landed first: TLS 1.3 in [`wtls/`](../wtls/), written here rather than linked.
The plan assumed `rustls`; `rustls` with `ring` does not compile for
`wasm32-unknown-unknown` (no `SecureRandom`, no clock), ring's wasm feature makes
the module import wasm-bindgen glue, and the pure-Rust providers are pre-release.
So the protocol is ours and the primitives are RustCrypto, which also hands us
the ClientHello that the fingerprint profiles below need. Chain validation
against `webpki-roots` is in; what remains before a page loads over TLS is the
`wts_*` ABI and the worker channel that carries records over a WTP stream.

Move the proxy engine off HTTP/1.1-only and finish the seam already present in `client/`:

- HTTP/2 on the v1 WebSocket carrier; HTTP/3 and WebTransport destinations once WTP 2's
  UDP and WebTransport carrier pass A2/A3;
- TLS and HTTP behind the existing transport interface, with connection reuse and
  streaming behaviour tested first;
- browser-like fingerprint profiles as versioned data, checked against an external
  fingerprint check in CI where available. Keep the `rustls` fallback honest; BoringSSL in
  WASM is a profile milestone with a documented fallback if the build is not viable.

### B5. Product gates

| Gate | Pass condition |
|---|---|
| Corpus pages | The v2 page corpus loads through the service worker on all available browsers with every tracked channel asserted. |
| No origin leaks a sandbox can close | Zero leaks through every surface a sandbox can reach, with the unforgeable set enumerated and the harness asserting each of them stays measured. |
| Byte-exact and streaming | Media/ranged pieces hash identically; first byte arrives without waiting for the last on slow origins. |
| Bounded memory | A multi-gigabyte download and a long-lived page stay under the per-session ceiling. |
| Errors stay errors | Origin status codes, network failures and policy blocks are distinguishable in the sandbox with tests. |
| HTTP/3 path | A real HTTP/3/WebTransport destination works through the proxy over WTP 2 UDP. |

### Track B non-goals

OAuth/CAPTCHA/WebAuthn/DRM workarounds, remote browsers, site-specific patches without a
versioned/reviewed quirk process, caching/CDN behaviour, accounts and dashboards remain
out of v2 as listed in the v1 scope and stack design. The default for origin-bound sites
is a clear refusal, not a silent broken page.

---

## Work breakdown by area

| Path | v2 work |
|---|---|
| `spec/vectors.json` | v2 frames, capabilities, datagram/UDP, downgrade and resume vectors; kept the shared source of truth. |
| `translator/` | Session/carrier split, v2 client state, UDP/datagram API, resume and replay buffers, priority options, C ABI (`SOCK_DGRAM`, `sendto`, `recvfrom`) and JS face updates. Keep modules under the size rule. |
| `relay/` | Node reference: v2 codecs/vectors, WS + UDP carriers, policy caps, downgrade and rejection tests. |
| `getwtp/posthouse` (Rust crate, its own repository) | Native server using `wtp`, WebTransport/QUIC, production pacing, parity and soak tests. |
| `client/` | HTTP/2, then HTTP/3; engine seam and fingerprint profile data; streaming/ranged tests. |
| `browser/` | WebTransport/WebSocket carrier host, service-worker router, origin-leak harness. |
| `rewriter/` (new WASM crate) | HTML/CSS/JS/JSON rewrite passes and their grammar corpus. |
| `bench/` | Carrier coupling, WebTransport vs WebSocket loss trial, destination pacing and multipath comparisons. |
| `.github/workflows/ci.yml` | v1 suites plus vectors, v2 downgrade, WebTransport, UDP, resume/replay, Rust relay interop and product corpus checks. |

## Risks and revisit triggers

- **WebTransport serving in Node is not production-ready.** The Rust relay is the
  transport for QUIC/WebTransport; Node stays the reference for frames and the WebSocket/UDP
  carriers. If the Rust QUIC stack blocks A2, ship the WebSocket+UDP parts and keep the
  capability off rather than faking QUIC over TCP.
- **Stream resumption memory.** Replay buffers are window-bounded. If the memory gate fails,
  session resumption ships alone and stream resumption stays behind its capability.
- **Datagram maximum size.** Carrier limits differ. `max_datagram` is negotiated and
  clamped to what fits without fragmentation; disconnect between the 1200 default and a
  carrier limit is documented, never worked around by splitting datagrams.
- **WebRTC needs ports outside the default UDP allowlist.** That is a deployment policy
  opt-in with explicit caps, not a change to the default posture.
- **Priority and pacing complexity.** If measurements show negligible gain, keep the
  advisory path and do not complicate the hot path; the wire fields are already optional.
- **Rewriter compatibility.** Corpus-first and refusal-honest; no site patch enters without
  the quirk process, and no origin-bound site is assumed to work.
- **BoringSSL-in-WASM build risk.** Keep the seam; fall back to a `rustls` profile with
  GREASE best-effort and document the difference.
