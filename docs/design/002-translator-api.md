# 002 — Translator API

Status: v1 interface, 2026-12-15. Scope: [v1-scope](../v1-scope.md). Wire format: [draft-01](../protocol/draft-01.md).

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

What a clang-compiled program links against. Flat, integer-only, no Rust types across the boundary.

```c
int32_t waf_open(const char *host, uint32_t host_len, uint16_t port);
int32_t waf_send(int32_t sid, const uint8_t *buf, uint32_t len);
int32_t waf_recv(int32_t sid, uint8_t *buf, uint32_t len);
int32_t waf_fin(int32_t sid);
int32_t waf_reset(int32_t sid, uint32_t code);
int32_t waf_poll(uint8_t *out_ready, uint32_t cap, int32_t timeout_ms);
int32_t waf_resolve(const char *host, uint32_t len);
int32_t waf_last_error(void);

/* host -> library: the only two entry points the host needs */
int32_t waf_on_bytes(const uint8_t *buf, uint32_t len);
int32_t waf_poll_out(uint8_t *buf, uint32_t cap);   /* drain frames to send */
```

Return values are byte counts or negative errno. `waf_poll` fills a buffer of ready stream ids — no function pointers, no callbacks crossing the boundary, because callbacks into a WASM instance from a C caller are where dual-use schemes usually fall apart.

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
