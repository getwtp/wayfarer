# Using the C ABI: a C HTTP client in WASM

The translator exports a flat C ABI (`translator/src/abi.rs`, declared for C in
[`c/waf.h`](../../c/waf.h)). This guide is about the program that proves it is
usable: `wayfetch`, a hand-written HTTP/1.1 client in C, compiled with clang to
WASM, fetching through the real relay. It is the v1 gate called "dual use".

If a compiled program can use this, anything compiled to WASM can. If it needs
to know what a WTP frame is, the boundary is wrong.

## What the C program sees

Only integers and pointers:

```c
int32_t waf_client_new(uint32_t max_streams, uint32_t init_stream_window,
                       uint32_t init_session_window, uint32_t max_frame,
                       const uint8_t *token, uint32_t token_len);
int32_t waf_open(uint32_t handle, const char *host, uint32_t host_len, uint16_t port);
int32_t waf_write(uint32_t handle, uint32_t stream, const uint8_t *buf, uint32_t len);
int32_t waf_read(uint32_t handle, uint32_t stream, uint8_t *buf, uint32_t len);
int32_t waf_fin(uint32_t handle, uint32_t stream);
int32_t waf_reset(uint32_t handle, uint32_t stream, uint32_t code);
int32_t waf_take_output(uint32_t handle, uint8_t *dst, uint32_t cap);
```

Return values are byte counts, `0` at end of stream, or negative: `-11` means
"no data right now, come back" (EAGAIN); any other negative is a WTP error code
or `-22` for a bad argument. There are no callbacks and no Rust types across the
line.

The host provides three hooks the ABI does not own:

```c
int32_t host_emit(const uint8_t *buf, uint32_t len);   // bytes to the carrier
int32_t host_out(const uint8_t *buf, uint32_t len);    // application output
int32_t host_err(const uint8_t *buf, uint32_t len);    // diagnostics: stderr
```

## The shape of a program: steps, not a blocking loop

WASM cannot suspend in the middle of a call. A C program that loops "read until
I have a response" would block the host's event loop, and the bytes it waits
for could never arrive. So the client is a state machine with two entry points:

- `wayfetch_begin(url_len)` — parse the URL, create the client. Returns `1` if
  the host must feed bytes and call again.
- `wayfetch_step()` — advance as far as possible. `1` = need more bytes, `0` =
  done, negative = failed.

Each step writes what it can (`waf_write`), reads what is there (`waf_read`),
and pumps outbound frames (`waf_take_output` → `host_emit`) before returning `1`.
The host's loop is then trivial: hand incoming carrier bytes to
`waf_on_bytes`, call `wayfetch_step()`, repeat.

## The host bridges two modules

`c/wayfetch.wasm` (C) and `translator/.../wtp.wasm` (Rust) are separate modules
with separate memories. The C module imports `waf_*`; `c/host.mjs` fulfils each
import by copying the bytes across and calling the translator's export. Only the
host holds both memories, so pointer translation has exactly one home.

In a browser the two modules would instead be linked into one and share
memory; the C code would not change. That is what a flat ABI with no callbacks
buys.

## The client itself

`wayfetch` knows URLs, requests and responses:

- `GET <path> HTTP/1.1`, `Host`, `User-Agent: wayfetch/0.1`, `Accept: */*`,
  `Connection: close`.
- Headers are printed the moment the blank line arrives, so streaming is
  visible: first byte long before last.
- An interim `1xx` head (`100 Continue`, `103 Early Hints`) is skipped and
  never printed: the answer is the head the request was for. The whole chain
  of heads shares the 8192-byte budget, so an unbounded run of them is not
  free.
- Bodies: `Content-Length`, connection-close, and `Transfer-Encoding: chunked`
  (framing removed). A truncated body is an error, not a short read, and a
  `Content-Length` that is not a plain decimal, that is past `2^64 - 1`, or
  that is repeated with two different values is a malformed response. The
  counter is 64 bits, so a length past 4 GiB is counted and streamed rather
  than refused; when chunked framing is present it decides where the body
  ends and the length is only a claim.
- When a stream ends because the peer ended it, the peer's own reason is
  printed on stderr, as the one record `waf.h` documents: the code, its
  retry-after hint, and the reason text, which is quoted and escaped so a
  relay cannot hand the terminal an instruction of its own. A clean close has
  no record and prints nothing.
- `http://` only. `https://` is refused with a clear message: TLS sits above WTP
  and is not linked into this module.

Two behaviours are deliberate and were bugs before they were decisions:

1. **Wait for the handshake.** `waf_open` before both `HELLO`s are exchanged
   returns `PROTOCOL_VIOLATION`. The client opens its stream from the first
   step, after `waf_ready`.
2. **No `FIN` after the request.** Half-closing as soon as the request is out
   makes some edges (Cloudflare among them) drop the connection instead of
   answering; the client instead closes the stream once the response is done.

## Build and run

```sh
node c/build.mjs                     # clang -> wasm32-unknown-unknown, wasm-ld
(cd relay && npm run build:wasm)     # the translator

cd relay && node src/relay.mjs 8081
node c/host.mjs http://example.com/ --relay 127.0.0.1:8081 --body
```

`node c/host.mjs` prints status line, headers and body like `curl -i`; `--body`
prints only the body, `--out file` writes it to a file, `--relay host:port`
chooses the relay (default `127.0.0.1:8081`).

`build.mjs` finds clang on `PATH`, in `C:/Program Files/LLVM/bin`, and in
`~/.capy/work/tools/clang+llvm-*/bin`; `CLANG` and `WASM_LD` override.

## Test

```sh
node c/test.mjs
```

| Check | Proves |
|---|---|
| `GET /` with `Content-Length` | the happy path, byte for byte |
| 600 KB body | flow control across many windows through a program that only sees `waf_read`/`waf_write` |
| chunked response | framing is the client's job and it does it |
| 404 | an HTTP error is a response, not a failure |
| `https` refusal | the unsupported scheme fails loudly and says why |
| `http://example.com/` | a real page through a relay with default policy |
| malformed `Content-Length` | a non-numeric, past-`2^64`, or duplicated length is refused, never read as a complete body |
| a length past 4 GiB | counted, not refused: the bytes delivered come through and the rest is reported short |
| a length past 4 GiB with chunked framing | the framing ends the body; the claimed length does not |
| the peer's reason | a relay's policy refusal prints the relay's own words, code and retry hint |
| interim `1xx` heads | `103` and `100` are skipped, a split head included; a chain past 8192 bytes is refused |
| WTP error codes | the peer's code is named as such, never printed as the client's verdict on the URL |
| carrier bounds | a message past the host scratch is a carrier failure, not a dead process |

Two relay bugs surfaced the moment this client fetched its first real page,
and both are fixed with regression tests in `relay/test/relay.test.mjs`:

- the relay sent `FIN` as soon as the origin ended, even with unsent bytes in
  its queue, truncating any response larger than the client's window;
- a paused origin socket was never resumed once the queue drained.
