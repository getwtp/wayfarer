# Fetching a URL

`wayfarer` is the client: TLS and HTTP/1.1 on top of WTP, driven from a terminal. It is the
`wayfarer` binary of [getwtp/http](https://github.com/getwtp/http), one layer above this tree's
relay and below the product.

```sh
# terminal 1 — a relay that will dial port 443
cd relay && node src/relay.mjs 8081

# terminal 2 — fetch through it
cargo install --git https://github.com/getwtp/http    # once; installs `wayfarer`
wayfarer fetch https://example.com --body
```

```
https://example.com 200 OK
  Content-Type: text/html; charset=utf-8
  Transfer-Encoding: chunked
  Content-Encoding: gzip
  body: 577 bytes, connect 3ms, tls 67ms, ttfb 94ms, total 94ms
<!doctype html>...
```

## Options

| Flag | Meaning |
|---|---|
| `--relay host:port` | relay to use, default `127.0.0.1:8081` |
| `--body` | write the response body to stdout |
| `--out <path>` | write the response body to a file |

## What the timings mean

- **connect** — WebSocket to the relay plus the WTP handshake.
- **tls** — the TLS handshake with the destination, which happens in this process. The relay never sees it.
- **ttfb** — time to the first body byte, measured from the start.
- **total** — everything, including redirects.

## Relay flags, for local work

```sh
node src/relay.mjs 8081 --allow-private --ports=443,80,8080
```

`--allow-private` permits destinations in private address space. It exists for
local testing and must stay off in production: without the check, a relay is an
SSRF gadget.

## What this proves, and what it does not

Proven end to end: the relay dials, WTP moves bytes, TLS and HTTP/1.1 run in the
client, gzip and chunked bodies decode, redirects are followed, and the bytes
match `curl --compressed` exactly (checked on `example.com` and on a 4 MB
download from Cloudflare).

Not proven yet: HTTP/2, connection reuse, or any of it running inside WASM. The
TLS layer currently uses `rustls` natively; moving it into the browser is a
separate build with a different crypto backend (see doc 001).

## Measured, on this machine

| Case | Result |
|---|---|
| `example.com`, cold | 87–95 ms total, versus 73–92 ms for `curl` direct |
| 4 MB download | 499–576 ms, versus 512–723 ms for `curl` direct, byte-identical |
| Body integrity | identical to `curl --compressed` in both cases |

The extra first-byte latency is one round trip: the relay has to dial the
origin, so a cold fetch costs an extra hop. That is the trade for not putting
the destination's TLS in the relay, and it goes away for repeat requests once
the relay pools origin connections.
