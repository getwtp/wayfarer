# 002 — Translator API

Status: v1 interface, 2026-12-15. Scope: [v1-scope](../v1-scope.md). Wire format: [draft-01](../protocol/draft-01.md). Phase guards over this surface: [007](007-phase-guards.md).

The translator is one Rust crate compiled to WASM, with three faces over one core. Nothing above it should ever touch a frame.

## Shape decision: a state machine, not a runtime

No async runtime, no tokio, no task spawning inside the WASM. The core is a synchronous state machine that the host drives:

```rust
core.on_bytes(&incoming);          // frames arrived
core.poll(now_ms) -> Emit;         // what to send, what is readable, what closed
```

Why: a runtime inside WASM means a second scheduler fighting the browser's event loop, plus a reactor we can't test natively. A state machine can be tested in plain Rust with no browser, no sockets and no clock. The host owns time and I/O; the core owns protocol state. That is also what makes the same crate work in a browser, in a WASI runtime, and in a unit test.

## Face 1 — the core (`wtp`)

What the proxy is written against.

```rust
pub struct Client { /* connection, streams, windows */ }

impl Client {
    pub fn new(config: Config) -> Self;

    // driven by the host
    pub fn on_bytes(&mut self, bytes: &[u8]) -> Result<()>;
    pub fn poll(&mut self, now_ms: u64) -> Output;

    // streams
    pub fn open(&mut self, host: &str, port: u16, opts: ConnectOpts) -> Result<StreamId>;
    pub fn write(&mut self, id: StreamId, data: &[u8]) -> Result<usize>;
    pub fn read(&mut self, id: StreamId, out: &mut [u8]) -> Result<usize>;
    pub fn fin(&mut self, id: StreamId) -> Result<()>;
    pub fn reset(&mut self, id: StreamId, code: Code) -> Result<()>;

    // resolution, as its own operation
    pub fn resolve(&mut self, host: &str) -> Result<ResolveId>;
    pub fn take_resolved(&mut self) -> Option<Resolved>;
}

pub struct Output {
    pub to_send: SmallVec<[u8; 4096]>,   // frames, already coalesced
    pub readable: SmallVec<[StreamId; 8]>, // streams that now have bytes or a FIN
    pub closed: SmallVec<(StreamId, Code)>,
    pub pings: SmallVec<[u64; 2]>,
}
```

`Output` is the only thing the host has to understand: "send these bytes", "these streams are readable now", "these died". `SmallVec` because the common case is zero or one of each and this is called on every frame.

Deliberate non-features in v1: no `Stream` object with an async `Read`, no callbacks, no `impl Future`. Async is the host's business — a JS promise, a WASI poll, or a blocking loop in a test.

## Face 2 — the socket layer (`wtp-sock`)

A POSIX-shaped façade for code that expects sockets — including compiled-to-WASM programs.

```rust
pub struct Socket { fd: i32, id: StreamId }

pub fn socket(domain: i32, ty: i32, proto: i32) -> i32;   // SOCK_DGRAM -> ENOTSUP in v1
pub fn connect(fd: i32, host: &str, port: u16) -> i32;
pub fn send(fd: i32, buf: &[u8]) -> isize;                // EAGAIN when out of credit
pub fn recv(fd: i32, buf: &mut [u8]) -> isize;
pub fn shutdown(fd: i32, how: i32) -> i32;                // SHUT_WR -> FIN, SHUT_RD -> local discard
pub fn close(fd: i32) -> i32;
pub fn poll(fds: &mut [PollFd], timeout_ms: i32) -> i32;  // readiness from the core's Output
pub fn getaddrinfo(host: &str) -> Result<Vec<Addr>>;      // RESOLVE
pub fn last_error(fd: i32) -> i32;
```

Blocking is expressed as `EAGAIN` plus readiness, never as a spin. A shim that blocks inside WASM deadlocks the host event loop, and that is the difference between a usable socket API and a demo.

## Face 3 — the C ABI exported from WASM

What a clang-compiled program links against. Flat, integer-only, no Rust types
across the boundary, no callbacks. [`c/waf.h`](../../c/waf.h) is the declaration
and this is the same list, in the order a host uses it: every symbol below is
exported by the pinned `wtp.wasm`.

```c
/* A client. Handle 0 means it could not be created. */
int32_t  waf_client_new(uint32_t max_streams, uint32_t init_stream_window,
                        uint32_t init_session_window, uint32_t max_frame,
                        const uint8_t *token, uint32_t token_len);
void     waf_client_free(uint32_t handle);

/* The same with a flags word: bit 0 (WAF_FLAG_DATAGRAMS) asks for datagrams —
   carrier 3, carrier 4 and datagram-reliability — and bit 1
   (WAF_FLAG_WEBTRANSPORT) asks for carrier 3 alone. */
int32_t  waf_client_new_flags(uint32_t max_streams, uint32_t init_stream_window,
                        uint32_t init_session_window, uint32_t max_frame,
                        const uint8_t *token, uint32_t token_len, uint32_t flags);

/* 1 once both HELLOs have been exchanged; the last connection-level code. */
int32_t  waf_ready(uint32_t handle);
uint32_t waf_last_error(uint32_t handle);

/* A stream. waf_open returns its id or a negative code. */
int32_t  waf_open(uint32_t handle, const char *host, uint32_t host_len, uint16_t port);
int32_t  waf_write(uint32_t handle, uint32_t stream, const uint8_t *buf, uint32_t len);
int32_t  waf_read(uint32_t handle, uint32_t stream, uint8_t *buf, uint32_t len);
int32_t  waf_fin(uint32_t handle, uint32_t stream);
int32_t  waf_reset(uint32_t handle, uint32_t stream, uint32_t code);

/* A UDP association — an open stream whose frames are DATAGRAM (§6.5). */
int32_t  waf_open_udp(uint32_t handle, const char *host, uint32_t host_len, uint16_t port);
int32_t  waf_send_datagram(uint32_t handle, uint32_t stream, const uint8_t *buf, uint32_t len);
int32_t  waf_datagram_len(uint32_t handle, uint32_t stream);   /* bytes, for sizing buf */
int32_t  waf_recv_datagram(uint32_t handle, uint32_t stream, uint8_t *buf, uint32_t cap);

/* Resolution: ask, then take the answers that arrived. */
int32_t  waf_resolve(uint32_t handle, const char *host, uint32_t len);
int32_t  waf_resolved_pending(uint32_t handle);
int32_t  waf_resolved_len(uint32_t handle);      /* bytes, for sizing dst */
int32_t  waf_take_resolved(uint32_t handle, uint8_t *dst, uint32_t cap);

/* The host's two calls into the core: carrier bytes in, frames out. */
int32_t  waf_on_bytes(uint32_t handle, const uint8_t *buf, uint32_t len);
int32_t  waf_take_output(uint32_t handle, uint8_t *dst, uint32_t cap);

/* Events the core keeps queued: readiness, closed streams, resolutions. */
int32_t  waf_poll(uint32_t handle, uint8_t *dst, uint32_t cap);        /* readable ids, u32 each */
int32_t  waf_readable_pending(uint32_t handle);
int32_t  waf_closed_pending(uint32_t handle);
int32_t  waf_take_closed(uint32_t handle, uint8_t *dst, uint32_t cap);
```

`waf_poll`, `waf_take_closed` and `waf_take_resolved` copy only whole records
and leave what does not fit queued, so the `*_pending` and `waf_resolved_len`
calls size the buffer first. A closed record is
`stream:u32 | code:u16` (6 bytes, little-endian); a resolution record is
`id:u32 | status:u8 | count:u8` followed by `count` entries of
`family:u8 | len:u8 | addr[len]`, where family is 4 (A) or 6 (AAAA) and status is
0 ok, 1 not found, 2 refused, 3 timeout.

`waf_alloc` and `waf_dealloc` hand out buffers inside the module's own memory,
which is how a host gets a `len` from `waf_take_output` without guessing a cap.

The host supplies the two symbols the translator does not own — `host_emit` for
bytes to the carrier and `host_out` for application output — and nothing else.
Return values are byte counts, `0` at end of stream, or negative: `-11`
(`WAF_WOULD_BLOCK`) means "no data right now", `-22` (`WAF_INVALID`) a bad
argument, and any other negative is the WTP code that caused it.

The datagram calls landed with the `v1.7.0` pin and take the export count from
24 to 29. A datagram is the one thing here that can be lost without a code:
`waf_send_datagram` answers `0` for one that never went out — over the peer's
`max_datagram`, or on a carrier that agreed none — because §5.2 makes a loss the
association's business and not an error the host has to handle.
`waf_recv_datagram` answers the datagram's length and consumes it only when `cap`
holds all of it, so a host that guessed a buffer size too small gets the length
back and the datagram still waiting; `waf_datagram_len` is the call that sizes it
first. A client that was not created with `WAF_FLAG_DATAGRAMS` answers
`-0x0104` (`BLOCKED_BY_POLICY`) from `waf_open_udp` and `waf_send_datagram`
before a `CONNECT` or a frame goes out, and sends the same `HELLO` bytes it
always did. That is what lets a host ask for carrier `3` on its own
(`WAF_FLAG_WEBTRANSPORT`): it carries WebTransport, offers no `4` and no
`datagram-reliability`, advertises `max_datagram = 0`, and every datagram call
is refused rather than silently dropping the datagram.

Why the host passes both bits, to different sessions: the capability is
negotiated per session, not per process — §3.5.2 of
[draft 02](../protocol/draft-02.md) gates what a relay attaches or routes on the
`HELLO` that session sent — so the honest word describes the session. The
service-worker session that carries HTTP over WebTransport asks for
`WAF_FLAG_WEBTRANSPORT` and offers `1, 3`: nothing in that path opens an
association, and a `4` there would promise a channel the session never reads
(§5.2 loses it silently). The DNS session (`browser/dns.js`) asks for
`WAF_FLAG_DATAGRAMS` and offers `1, 3, 4`, because it opens a connected UDP
association and moves `DATAGRAM` frames over it. §3.5.1 makes a `4` without a
`3` ignored and never makes `3` require `4`, so both offers are the draft's own
shape; two values in one host is the split doing its job, not inconsistency.
Before `1.9.0` one bit meant both things, so a host had to claim `4` to be
allowed `3` — the promise getwtp/translator#40 filed and #41 made honest, which
wayfarer#100 then adopted here.

Two exports are additive and landed with the `v1.3.0` pin:
`waf_pending_output_len`, which sizes the `waf_take_output` buffer, and
`waf_peer_error`, which copies the `ERROR`/`GOAWAY` the peer sent — its code,
retry-after and reason — as one record. Both are declared in `c/waf.h`; a host
that pins an older tag has neither.

## A second carrier, and a stream that names one

Status: ratified for getwtp/translator#46, in `1.10.0`, and carried unchanged by
the pin today, `v1.10.1` (sha256 `2489dcc5…`, 212,759 bytes). A host that pins
`v1.9.0` has neither `waf_attach` nor any way to name a carrier on open; the
exports below land together with the rest of resumption's host-side surface.
`1.10.0` is the release that implements the carrier-scoped open,
`waf_close_carrier` effective on the primary, and
`waf_carrier_ready` answering 0 for a closed carrier.

A session that survives its primary carrier is worth exactly what the host can
still do with it. After the loss that resumption exists for, the host can finish
the streams it had and open nothing new: `waf_open` is the only open export and
it queues `CONNECT` on the primary, so the next stream is allocated, its
`CONNECT` goes into a carrier nobody reads, and the read times out on a session
that is otherwise healthy. Nothing in the protocol requires that carrier to be
the primary — §8.3 pins a stream to whichever carrier its `CONNECT` went out on
— so the choice is the ABI's to expose, and today the ABI exposes none.
Retention (§7.6) buys back the streams that were open; this buys back the ones
that come next.

### The carrier calls

Beside the exports above:

```c
/* A carrier attached to this session: what it is, how it is fed, when it is ready. */
int32_t  waf_attach(uint32_t handle, uint32_t flags);
int32_t  waf_close_carrier(uint32_t handle, uint32_t carrier);
int32_t  waf_carrier_ready(uint32_t handle, uint32_t carrier);
int32_t  waf_carrier_awaiting_resumed(uint32_t handle, uint32_t carrier);
int32_t  waf_on_carrier_bytes(uint32_t handle, uint32_t carrier,
                              const uint8_t *buf, uint32_t len);
int32_t  waf_carrier_pending_len(uint32_t handle, uint32_t carrier);
int32_t  waf_take_carrier_output(uint32_t handle, uint32_t carrier,
                              uint8_t *dst, uint32_t cap);
```

`waf_attach` returns the carrier's id; the host never chooses it. Ids start at
1, and 1 is the primary. The host presents no token — the core builds it from
the session it already holds (§7.6) — which is why this is an attach and not a
token setter. `WAF_FLAG_RESUME` (`0x4`) on `waf_client_new_flags` says the host
can resume at all; `WAF_ATTACH_RESUME` (`0x1`) on `waf_attach` says this carrier
is a recovery, and zero is the capacity attach that joins the session and fences
nothing (§7.5).

`waf_on_carrier_bytes`, `waf_carrier_pending_len` and `waf_take_carrier_output`
are `waf_on_bytes` and `waf_take_output` with the carrier named. A host with one
carrier keeps using the primary pair; the primary's id is an ordinary carrier
id, so neither spelling is special.

**`0` is the primary, in every carrier argument.** One host already needs that
spelling: `browser/wtp.js` sends bytes and takes output for the primary with no
carrier at all, and the one carrier call it makes on a loss is
`waf_close_carrier(handle, 0)`. Ids start at `1`, so that call answers `0` and
closes nothing — the primary can never be retired from the core, which is the
same silence this issue is about, one call over. The rule for every argument
that names a carrier: `0` means the primary, `1` is that same carrier by its
explicit id, and any other value must be a carrier the session holds or the
call is refused with the code below. `0` is a sentinel, not an id: no carrier is
ever created with it, and passing it says "the primary" rather than naming a
carrier.

`waf_carrier_awaiting_resumed` is 1 between the relay's `HELLO` and its
`RESUMED` (§7.1). No stream may be opened on that carrier until it clears: a
`CONNECT` sent before `RESUMED` is a `PROTOCOL_VIOLATION` at the relay and
spends an id, so the client refuses it locally with the same code.

### Naming a carrier on open

One new export:

```c
int32_t  waf_open_on(uint32_t handle, uint32_t carrier,
                     const char *host, uint32_t host_len, uint16_t port);
```

`carrier` 0 means the default — the primary — so `waf_open_on(handle, 0, ...)`
is `waf_open`, and a host that does not care which carrier it has writes 0. It
takes no scheduling options: `waf_open_ex` stays the primary's form, and a named
carrier with `weight` and `parent` is not part of this addition.

A new export rather than a parameter on `waf_open`: the ABI is a contract,
[`c/waf.h`](../../c/waf.h) and every host built against it call the four-argument
form, and C has no default arguments that would let a fifth appear behind it.
`waf_open_ex` is the precedent — an option added as a second symbol, never as a
changed `waf_open` — and a seventh parameter there would break the same hosts one
symbol later. The "carrier id defaulting to primary" the issue offers is
therefore `carrier = 0` on a new symbol, and no existing signature moves.

**When to name one.** A host names a carrier only in the two situations
resumption creates, and takes the default otherwise:

- **Capacity.** After an attach with `WAF_ATTACH_RESUME` clear, open on the new
  carrier as soon as `waf_carrier_ready` is 1. It joined the session, nothing was
  fenced, and it takes new streams immediately.
- **Recovery.** After an attach with `WAF_ATTACH_RESUME` set, open on it once
  `waf_carrier_awaiting_resumed` clears — and not on the carrier the streams came
  off, which §7.5 fenced shut for exactly those streams.

A host that holds one carrier passes 0 and notices nothing.

**The error a host sees.** An id the session never issued, or one it has
retired, is not a carrier it can act on: `waf_open_on` answers `-22`
(`WAF_INVALID`) and sends nothing. That replaces
the behaviour that produced this issue, stated so it is not re-invented: today
the same call returns a stream id, queues the `CONNECT` into the dead carrier's
buffer, and strands the read until it times out on a session that is otherwise
healthy — carrier `2`'s whole wire traffic in #46's measurement was two
`HELLO`s. An id and a timeout become a code.

A host that sees it treats the id as spent: the carrier it named is gone, so it
attaches again — capacity or recovery, whichever the loss was — and retries on
the new id with a new stream id, never the old one (§8.5). A carrier draining
after `GOAWAY` answers `-0x0104` (`BLOCKED_BY_POLICY`), which
is the same advice with the carrier still alive long enough to drain; a recovery
carrier still awaiting `RESUMED` answers the `PROTOCOL_VIOLATION` the relay
would have answered, and the host waits for `RESUMED` before opening there.

**Retired is not the same as never issued.** A call that would act on a carrier
refuses `-22`; a call that reads what is there answers `0` when there is
nothing. `waf_carrier_pending_len`, `waf_take_carrier_output` and
`waf_on_carrier_bytes` answer `0` for a carrier this session has retired —
nothing is queued for it, and a close racing an in-flight transport message must
not become an error on a session that is healthy — while an id that was never
issued is `-22` on all three, and on `waf_open_on`. Erroring the read path would
let a host's own close race look like a programming error, and would contradict
the batch's test that a closed carrier has nothing pending.

### Which carriers a host can name

No export is needed to list them, because the list is the host's own. Every id
comes from the client's creation or from `waf_attach`'s return value; the core
never allocates an id the host was not given, and only the host retires one with
`waf_close_carrier` — transport loss is the host's to observe, because it owns
the socket. Naming a carrier therefore presumes nothing the host does not
already hold, and an id it never received gets the refusal above, not a queue.

What the core must answer per id, it already does: `waf_carrier_ready` for "its
`HELLO` has been answered", `waf_carrier_awaiting_resumed` for "not yet open to
new streams", and the refusal codes for "not usable at all". Readiness is not
liveness, and the gap is a defect in the batch rather than an observation: a
closed carrier keeps its `hello_recv`, so `waf_carrier_ready` must answer 0 for
a carrier that is closed or no longer held, and a test must show it. Readiness
mistaken for liveness is the same failure as the `waf_close_carrier(handle, 0)`
no-op. With the answer, a host whose transport died asks readiness, gets 0, and
knows the id is spent.

A list export would be convenience, not capability: `waf_carrier_count` and
`waf_take_carriers`, following `waf_closed_pending`/`waf_take_closed`, would be
two more exports to keep stable for information the host already has. It is
deliberately not proposed; if a host asks, it is two symbols and one record
format.

### Compatibility

A host built against `waf_open` observes nothing new. With `WAF_FLAG_RESUME`
clear it sends the `HELLO` that `1.9.0` sends and opens on the primary as it
always did, and `waf_open` keeps that meaning even in a host that opted in — an
old call never silently changes target. Two of the additions cannot reach a host
that does not call them: new symbols, and a new flags bit. The third is the
`0`-is-primary rule, and it changes one call that today answers `0` and does
nothing — `waf_close_carrier(handle, 0)` — which no host could have relied on for
anything but a no-op.

For a host that opts in, what changes is the shape of failure: an open that used
to return an id and then time out returns a code instead, and the id is not
spent.

### What it rides

The next minor, `1.10.0`, beside the carrier exports already on `main` and in no
release yet: `waf_attach`, `waf_close_carrier` and the per-carrier I/O. The ABI
on `main` has 36 exports today — the 29 a `1.9.0` host can call plus those
seven — and this adds one, `waf_open_on`, for 37; no enumeration export, so the
count moves by one. The batch also carries `waf_carrier_ready`'s closed-carrier
answer and the JS host's primary retirement, the latter with a test that the
primary is actually retired after a loss — the `0` sentinel makes
`browser/wtp.js`'s `waf_close_carrier(handle, 0)` reach the core, and a call
that silently did nothing is exactly what stays broken under a passing suite.
translator#45's window adoption is client behaviour behind these same exports
and does not gate the ABI, but the resume harness needs both before its recovery
case can pass.

UDP associations are outside this addition: `waf_open_udp` keeps the primary.

## Picking a session up on another host

Status: ratified for getwtp/translator#58, in `1.11.0`. A host that pins
`v1.10.1` has none of these five additions; every other repository stays on that
pin on purpose, and `demo-transfer` names the release that retires the
divergence.

Retention (§7.6) survives a carrier. It does not survive a *host*: the session
the core holds is memory in one program, and a second tab, a second browser or a
second machine has none of it. Handed a token, the arriving host can already
join the session — `waf_client_new_flags` takes one — and then its `RESUME` names
nothing, because the entries it sends are the streams *it* holds and `on_resumed`
answers `PROTOCOL_VIOLATION` to an id it never listed. §7.4 makes that the
stream's end: an id absent from `RESUME` is not retained. Every stream the
departed host had dies at the handoff, which is the gap this batch closes.

```c
/* What the departing host reads out, and what the arriving host does with it. */
int32_t  waf_session_token(uint32_t handle, uint8_t *dst, uint32_t cap);
int32_t  waf_stream_offsets(uint32_t handle, uint32_t stream, uint8_t *dst);
int32_t  waf_resume_adopt(uint32_t handle, uint32_t carrier, uint32_t stream,
                          uint32_t recv_offset, uint32_t sent_offset,
                          uint32_t flags);
/* And the two things that make the arriving host's first carrier a recovery. */
#define  WAF_FLAG_PRIMARY_RESUME 0x8
uint32_t waf_client_new_session(uint32_t max_streams, uint32_t init_stream_window,
                                uint32_t init_session_window, uint32_t max_frame,
                                const uint8_t *session_ptr, uint32_t session_len,
                                const uint8_t *token_ptr, uint32_t token_len,
                                uint32_t flags);
```

### Two tokens, two fields, no substitutes

A `HELLO` carries two tokens and they mean different things:

| field | what it is | who reads it |
|---|---|---|
| `session` | the §8.4 chain token, single-use, sixteen bytes | the relay joins **this session** by it, or starts a new one when it is empty |
| `token` | the §8.1 credential, up to 256 bytes | the relay authenticates the client by it |

`waf_client_new_flags` can only carry the second, so a host that was *handed* a
session could not say so: its `HELLO` looked like a new session with no
credential, and the relay obliged — `RESUMED` then named no streams while the
departed host's stream was still retained. That is why a fifth export exists
rather than a flag on the fourth. `waf_client_new_session` takes both, seeds the
chain once (§8.4's token is single-use, so a second seed would fork it), and
answers `0` for a session token that is empty or past sixteen bytes.

Two rules come with it, both learned by getting them wrong:

- **A carrier that presents a session token writes the version-2 caps encoding.**
  §3.4 keys the encoding on what the frame settles, and a token settles version 2
  by itself — the relay decides which encoding to parse from the token's presence
  (`posthouse`'s `negotiate::offer_encoding`). A v1-encoded offer carrying a token
  is not parseable where it lands.
- **An offer that cannot be built is an error, never an empty `HELLO`.** A
  `HELLO` with no payload reads on the wire as a session that said nothing, so a
  host waits out its own timeout instead of being told what is wrong. The core
  refuses to queue it and reports the refusal as the session's end, naming the
  bound.

`WAF_FLAG_PRIMARY_RESUME` on `waf_client_new_flags` is the shape a host that is
*picking a session up* actually has: it was handed a token and a stream id, and
it holds one transport rather than two. With that bit the first carrier offers
both resume capabilities and sends `RESUME` as the first frame after the relay's
`HELLO`; the bit implies `WAF_FLAG_RESUME`. Attaching a second carrier instead is
not equivalent, and the relay says why: §7.4 ends the retained streams the moment
a resume-capable session receives any other frame first, so a capacity carrier
would have to stay silent through the whole handshake for the handoff to survive.

`waf_session_token` copies the token this client would present on its next
carrier (§8.4) and **does not spend it**: the chain is the session's, `attach`
still takes it, and a host that only wants to show it changes nothing. A buffer
with no room answers the token's length, so a host sizes its own. §4.1's
256-byte bound is the most it can be.

`waf_stream_offsets` writes a stream's two offsets as `sent` then `received`,
each a little-endian `u32`, for an id this session holds — `-2`
(`WAF_MISSING`) for one it does not. These are the numbers the departing host
puts in the handoff; they are the core's, not the page's, which is the whole
point of asking for them.

`waf_resume_adopt` seeds a stream this handle has **never held** into its table,
pinned to `carrier`, so the `RESUME` that carrier sends names it. `carrier` is
the recovery carrier — the one `WAF_FLAG_PRIMARY_RESUME` made of the primary, or
one attached with `WAF_ATTACH_RESUME` — and the call comes *before* that
carrier's `HELLO` is fed, because `RESUME` is composed the moment it arrives
(§7.1). Adopting on the primary therefore happens before the session has settled
its version, which is allowed: a session that has not settled yet takes an
adoption, and if the relay then answers version 1, no `RESUME` was legal and the
adopted id ends with `INVALID_STREAM` by name. `flags` carries the end state the
other host saw, as `RESUME` entries do (§7.2): `0x01` `FIN_RECEIVED`, `0x02`
`FIN_SENT`.

### Adoption asks, and `RESUMED` answers

The two offsets are the departing host's *claim*. Nothing here verifies them,
because nothing here can: §7.3 makes `RESUMED` the answer, and the relay is the
side that knows what it still holds. So the authority is unchanged. An id
`RESUMED` omits ends the stream with `INVALID_STREAM`, exactly as it ends one
the host listed itself, and a host that adopts an id the relay has since evicted
learns it the same way it learns a budget eviction. `waf_carrier_awaiting_resumed`
is still the only thing that says the carrier may be used, and it clears on
`RESUMED` alone.

### An adopted stream has no replay buffer, and says so

Resumption inside one host works because the core kept the bytes it sent. An
adopted stream was never sent from here, so there is nothing to replay, and the
core does not pretend otherwise: its replay base starts at the offset the host
says it sent. That turns both directions of a bad handoff into a named failure
instead of a short or duplicated file.

| the relay says | what happens |
|---|---|
| it received fewer bytes than the host says it sent | `RESET` with `INTERNAL` on that stream — the bytes it asks for never existed here (§7.4) |
| it sent fewer bytes than the host says it received | `RESET` with `PROTOCOL_VIOLATION` — the offset is impossible (§7.4) |
| it does not name the id at all | `INVALID_STREAM` by name: the stream is gone |

A host that hands a session over is therefore never able to finish a file that
is short without being told; it can finish one that is *long*, because asking
for an earlier offset is a legal re-request the relay replays, and the file's own
length and digest are what catch that.

### Refusals

`waf_resume_adopt` answers `0`, or:

- `-22` (`WAF_INVALID`): an id **this session already holds** — adoption never
  replaces a stream — the `RESET` bit (`0x04`, a reset stream is not resumable),
  an unknown flag bit, an id outside `1..2^31-1`, a carrier this session does not
  hold, or a handle this module does not have.
- `-0x0104` (`BLOCKED_BY_POLICY`): this client will never send `RESUME` — it was
  created without `WAF_FLAG_RESUME`, or its session settled on version 1, which
  §2.3 gives neither a second carrier nor a resume.

### Compatibility

All three are new symbols, so a host built against `v1.10.1` is untouched — it
cannot reach them, and no existing export changes behaviour. The export count
goes 38 → 41.

## Face 4 — the JS wrapper

Thin. It owns the WebSocket, base64-free byte handling, and turns readiness into promises.

```ts
const wtp = await WtpClient.create({ url, token });
const s = wtp.open("example.com", 443);
await s.write(bytes);          // resolves when credit allowed it to be queued
for await (const chunk of s.read()) { /* ... */ }
await s.fin();
```

The wrapper is ~200 lines and contains no protocol logic. If it ever needs to know what a frame is, something has leaked.

## What the crate is not

- Not a TLS library. TLS sits above it (`rustls`, later BoringSSL).
- Not an HTTP client. HTTP sits above TLS.
- Not a protocol *server*. The relay implements the same frames in TypeScript; the shared source of truth is the spec plus the test vectors, and both sides are checked against the same vector file.
- Not a retry layer. Reliability is the carrier's job; `wtp` never retransmits.

## Testing plan

- Native unit tests for the core: no browser, no socket, fake clock, byte-exact assertions on emitted frames.
- Golden vectors: the same JSON file of frames drives the Rust tests and the Node relay tests, so the two implementations cannot drift silently.
- Fuzz the decoder natively with `cargo-fuzz` before it ever runs in a browser.
- One integration test: native Rust core + relay + local echo server, asserting the same 100 KB byte-exactness the relay tests already assert.

## Where it plugs in

```
proxy (TLS, HTTP)  →  wtp (core)  →  host adapter  →  WebSocket  →  relay
                          ↑
                    wtp-sock / waf_* (for compiled programs)
```

The host adapter is the only platform-specific code: WebSocket in a browser, a TCP or pipe transport in a WASI-ish runtime. The core never knows which.
