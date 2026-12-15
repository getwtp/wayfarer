# How it works

One page, no jargon.

## The problem

A browser page cannot open a TCP socket. That single restriction is why web proxies exist: without a socket, a page cannot talk to a server that does not send CORS headers, and it cannot do its own TLS.

Wayfarer gives a program a working socket anyway, by moving the socket somewhere else.

## The three pieces

```
 your code
    │  socket calls, or the wtp API
    ▼
 translator (WASM)        ← speaks WTP, keeps the stream table and the credit
    │  WTP frames in a WebSocket message
    ▼
 relay (server)           ← opens the real TCP connection, forwards bytes
    │  TCP
    ▼
 the actual server
```

1. **Translator** — Rust, compiled to WASM. It turns "open a connection to example.com:443" into WTP frames. It never touches the network. It keeps one job: protocol state.
2. **Relay** — a small server. It opens the real socket and copies bytes in both directions. It cannot read what it forwards, because TLS is terminated in the translator, not in the relay.
3. **Everything above** — TLS, HTTP, and eventually a proxy. Those live in the same WASM or next to it, and they only ever see a socket.

## Why a custom protocol

A WebSocket is a single ordered stream. That is not a socket: one WebSocket can only carry one connection, and any protocol on top of it has to say *which* of many logical connections a byte belongs to.

WTP does that. One WebSocket carries many streams, each with its own id, its own byte-level credit in both directions, and an explicit end-of-stream per direction. The details that matter:

- **Credit is in bytes.** A sender that writes in small chunks gets the same pipe as one that writes in large chunks.
- **Both directions are flow-controlled.** The peer's download cannot flood the reader.
- **Half-close exists.** "I am done sending, keep reading" is expressible, which HTTP needs.
- **Nothing is retransmitted.** The WebSocket already guarantees delivery; adding a second reliability layer would double every retransmission and lie to the layer above.

## The shape of the code

```rust
let mut c = Client::new(Config::default());
let id = c.open("example.com", 443, ConnectOpts::default())?;   // CONNECT frame
c.write(id, b"GET / HTTP/1.1\r\n\r\n")?;                        // DATA frames, bounded by credit
let out = c.take_output();                                      // -> the WebSocket
// ... the host receives bytes ...
c.on_bytes(&received)?;                                         // frames in
let mut buf = [0u8; 4096];
let n = c.read(id, &mut buf)?;                                  // 0 = end of stream
```

The host owns the WebSocket, the clock and the event loop. The core owns protocol state. That split is why every behaviour can be tested natively, with no browser and no network.

## What is deliberately missing in v1

UDP and datagrams, QUIC, session resumption, HTTP/2, and everything about rewriting web pages. The frame ids and the handshake are designed to grow into them without breaking a v1 peer, but none of them are built. See [v1 scope](../v1-scope.md).

## Where the hard parts will be

Not in the protocol. In TLS and HTTP above it — handshakes, chunked encoding, connection reuse, servers that send technically invalid responses — and then in the browser layer, where a page has to believe it is somewhere it is not. The protocol's job is to make those layers possible and then get out of the way.
