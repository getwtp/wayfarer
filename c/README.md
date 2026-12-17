# wayfetch — the C HTTP client

A hand-written HTTP/1.1 client in C, compiled with clang to WASM and linked
against the `waf_*` C ABI. It is the proof that the translator is a networking
layer and not a private detail of our own Rust proxy: this program knows
nothing about WebSockets, frames or flow control. It calls something that
behaves like sockets, and bytes come back.

It is **not** part of the proxy. It has no TLS (TLS sits above WTP and is not
linked into this module), so it speaks `http://` only, GET only.

## Files

| File | What |
|---|---|
| `waf.h` | The C ABI as a program sees it: `waf_open`, `waf_write`, `waf_read`, `waf_fin`, and the rest of `translator/src/abi.rs`. On WASM these are imports. |
| `wayfetch.c` | The client: URL in, request out, response printed. A step machine, because WASM cannot block. |
| `http.c` / `http.h` | Response parsing: status line, headers, `Content-Length`, close-delimited and chunked bodies. |
| `url.c` / `url.h` | `http://host[:port]/path` parsing. |
| `mem.c` | `memcpy`, `memset`, `memcmp` — there is no libc in a freestanding module. |
| `host.mjs` | The Node host: bridges `waf_*` to the translator module, carries frames over the WebSocket, collects output. |
| `build.mjs` | Finds clang and wasm-ld, compiles, links, checks the exports. |
| `test.mjs` | End-to-end: local HTTP and scripted-origin servers, the relay, a mock ABI, and a real page. |
| `fuzz/` | libFuzzer targets for `http.c` and `url.c` built with ASAN+UBSAN, the host stubs they link against, and `bounds.mjs`, which asserts the exact limits those targets defend. |

## How it runs

Two WASM modules, each with its own memory:

```
wayfetch.wasm (C)  --imports waf_*-->  host.mjs  --calls-->  wtp.wasm (Rust translator)
      ^                                   |                        |
      |  host_emit / out / err            | waf_on_bytes           | waf_open, waf_write, ...
      +-----------------------------------+------------------------+
                                          |
                                     WebSocket -> relay -> TCP
```

The C module imports `waf_*`, not links against it: the host translates each
call into the translator's export, copying the bytes between the two memories.
In a browser the same two modules could be linked into one; the C source would
not change. That is the point of a flat integer ABI.

The program is stepped, not blocking. `wayfetch_begin(len)` parses the URL and
creates the client; each `wayfetch_step()` runs until it needs more bytes
(`1`), finishes (`0`), or fails (negative). The host feeds incoming WebSocket
bytes to the translator, then steps the C program. The C program pumps frames
out through `waf_take_output` and `host_emit` before it returns.

Two details the C program gets right because the protocol requires them:

- It waits for the handshake (`waf_ready`) before opening a stream; the core
  refuses `CONNECT` before both `HELLO`s.
- It does not half-close the stream after the request. Some edges (Cloudflare
  among them) drop the connection instead of answering if the client sends
  `FIN` before the response. The stream is closed once the response is done.

## Build and run

```sh
node c/build.mjs                     # needs clang with wasm32 + wasm-ld
(cd relay && npm run build:wasm)     # the translator

cd relay && node src/relay.mjs 8081  # in one terminal
node c/host.mjs http://example.com/ --relay 127.0.0.1:8081 --body
```

`build.mjs` looks for `clang` on `PATH`, in `C:/Program Files/LLVM/bin`, and in
`~/.capy/work/tools/clang+llvm-*/bin`; set `CLANG` / `WASM_LD` to override.

## Test

```sh
node c/test.mjs
node c/fuzz/bounds.mjs    # the head budget, one-byte chunked reads, the chunk cap
```

The fuzz targets build natively; `c/fuzz/README.md` has the two clang commands.

Twenty-two checks: a small `Content-Length` body, a 600 KB body (past several
windows), a chunked body, a 404, `https` refused with a clear error,
`http://example.com/` through a relay with default policy, and fifteen framing
cases a hostile or broken origin can send: a `Content-Length` that is not a
plain number, that is past `2^64 - 1`, or that is repeated with two values; a
length past 4 GiB, which the 64-bit counter counts rather than refusing, and
which does not decide where a chunked body ends; interim `1xx` heads (`103`,
`100`, a chain inside the 8192-byte head budget and one past it); a WTP error
code reported as the peer's failure rather than as a verdict on the URL, and
the peer's own reason for a stream it closed, printed as `waf.h`'s record,
from a real relay refusal and from a mock; and carrier messages the translator
or the host must refuse.
