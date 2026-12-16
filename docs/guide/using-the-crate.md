# Using the crate

`wtp` is the protocol core. You give it bytes from the carrier, it tells you what to send and what is readable. It has no sockets, no clock and no async runtime.

The crate lives in [getwtp/translator](https://github.com/getwtp/translator), beside this tree rather than inside it, and is not on crates.io yet, so the dependency is a git tag:

```toml
[dependencies]
wtp = { git = "https://github.com/getwtp/translator", tag = "v1.2.0" }
```

`v1.2.0` is the tag this tree's relay, C client and browser path are tested against, so bump it here and in your own crate together.

## The smallest program that works

```rust
use wtp::{Client, Config, ConnectOpts};

let mut c = Client::new(Config::default());

// The client queues its preface and HELLO immediately.
let hello = c.take_output();          // send this over the WebSocket

// ... wait for the relay's hello, then feed it in ...
c.on_bytes(&from_relay)?;
assert!(c.is_ready());                // both HELLOs exchanged

let id = c.open("example.com", 443, ConnectOpts::default())?;
c.write(id, b"GET / HTTP/1.1\r\nHost: example.com\r\n\r\n")?;

let wire = c.take_output();           // preface is already gone; these are frames
```

`Client::new` does not need a host: one WebSocket is one connection to one relay, and it can open any number of streams to any hosts.

## The loop

Every host — a browser, a test, a WASI runtime — runs the same loop:

```rust
loop {
    // 1. send whatever the core produced
    let out = c.take_output();
    if !out.is_empty() {
        carrier.send(out);
    }

    // 2. wait for either carrier input or something to do
    let bytes = carrier.recv().await?;   // blocking read, WebSocket message, poll(), ...
    c.on_bytes(&bytes)?;

    // 3. act on what became readable
    for id in c.poll().readable {
        let mut buf = [0u8; 16 * 1024];
        match c.read(id, &mut buf) {
            Ok(0) => { /* end of stream */ }
            Ok(n) => handle(&buf[..n]),
            Err(e) if e.message == "would block" => {}
            Err(e) => return Err(e.into()),
        }
    }
}
```

`poll()` drains: `to_send`, `readable`, `closed`, `resolved`. You do not need both `poll()` and `take_output()`; use `poll()` in a loop, `take_output()` when you only care about bytes.

## Writing: credit, not buffering

```rust
let mut written = 0;
while written < data.len() {
    let n = c.write(id, &data[written..])?;
    if n == 0 {
        // out of credit: send what we have, wait for a WINDOW, try again
        carrier.send(c.take_output());
        wait_for_credit(&mut c, &mut carrier)?;
        continue;
    }
    written += n;
}
```

`write` returns how many bytes it accepted. It never silently buffers, so an application cannot pin unbounded memory inside the translator. Map `0` to `EAGAIN` in a socket shim, and to "back off" anywhere else.

## Reading: three answers

`read` returns:

- `Ok(n > 0)` — n bytes copied into the buffer.
- `Ok(0)` — the peer finished sending; this is a clean end of stream.
- `Err(would_block)` — nothing yet. Not an error; try later.

Anything else is a real failure, usually carrying a WTP code.

```rust
let mut buf = [0u8; 8192];
match c.read(id, &mut buf) {
    Ok(0) => println!("done"),
    Ok(n) => process(&buf[..n]),
    Err(e) if e.code == 0 => { /* would block */ }
    Err(e) => eprintln!("stream failed: {e}"),
}
```

Window updates are automatic: once half the granted window has been consumed, `read` queues a `WINDOW` frame for you. You never compute credit by hand.

## Closing

```rust
c.fin(id)?;        // "I am done sending"; the peer may keep sending
c.reset(id, wtp::code::THROTTLED)?;   // abort now
```

`fin` is a half-close, which is what HTTP/1.1 request bodies need. `reset` is a hard abort with a code. A stream that has been reset must not be used again.

## Name resolution

```rust
let req = c.resolve("example.com")?;
// later, when RESOLVED arrives:
for r in c.poll().resolved {
    for (family, bytes) in r.addrs {
        // family 4 -> 4 bytes, family 6 -> 16 bytes
        let ip = bytes;
        let id = c.open("example.com", 443, ConnectOpts { ip: Some(ip), ..Default::default() })?;
    }
}
```

Passing `ip` tells the relay not to resolve again, which keeps CDN geo-selection and the user's DNS policy correct. It is optional; omitting it means the relay resolves.

## Tuning

```rust
Config {
    max_streams: 256,           // how many streams we allow at once
    init_stream_window: 262_144, // bytes the peer may send per stream before topping up
    init_session_window: 8_388_608,
    max_frame: 65_536,          // largest frame we will accept
    token: b"optional-auth".to_vec(),
}
```

Windows are a memory/throughput trade: each open stream can pin up to its window in the receive buffer. A proxy browser wants many streams and moderate windows; a bulk transfer wants few streams and large ones.

## Errors

`wtp::Error` carries a WTP code and a static message.

- `code != 0` — this is a wire code (`wtp::code::*`) and is meaningful to log.
- `code == 0` — local condition, currently only `would_block`.

`connection_error()` returns the code from a peer `GOAWAY`/`ERROR`, if one arrived. Once it is set, the connection is finished; open a new one.

## Testing

The core is a pure state machine, so tests need no network:

```rust
let mut c = Client::new(Config::default());
c.on_bytes(&server_hello_bytes()).unwrap();
let id = c.open("example.com", 443, ConnectOpts::default()).unwrap();
assert_eq!(c.write(id, &[0u8; 100]).unwrap(), 10);   // if the peer granted 10
```

If your test needs a socket, you are testing the host, not the core — and the host belongs in a different test.

## Three mistakes that cost real time

1. **Sending `CONNECT` before the handshake.** `open` returns `PROTOCOL_VIOLATION` until `is_ready()`. Wait for the relay's `HELLO`.
2. **Treating `would_block` as an error.** It is the normal path when a peer is slow.
3. **Attaching the carrier's message handler after the connection opens.** The relay sends its preface and `HELLO` the instant the socket opens; a handler attached afterwards silently drops them and the handshake hangs forever. Attach first, connect second.
