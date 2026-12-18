# Writing a relay

A relay is the server half of WTP. It accepts a WebSocket, opens TCP connections, and forwards bytes. That is the whole job.

Reference implementation: [`relay/src/`](../../relay/src/) (Node) — `relay.mjs` for the wiring, `carrier.mjs` for one connection, `session.mjs` for what outlives it, `streams.mjs` for forwarding, `negotiate.mjs` for version and capability agreement. Read it alongside this guide.

## What a relay must never do

- Parse HTTP, TLS, or anything above the byte stream.
- Keep a copy of what it forwards.
- Trust the client about destinations.
- Grow memory without a bound.

If a relay needs to understand the payload, the design is wrong: TLS is terminated on the client, so the relay only ever sees ciphertext.

## The shape

```
WebSocket connects
  └─ exchange preface + HELLO                (one per side, nothing else before it)
  └─ version 2 selects caps encoding, a session token and per-carrier limits
       └─ CONNECT  ──▶ dial TCP ──▶ stream
            ├─ DATA (client) ──▶ socket.write
            ├─ DATA (socket) ──▶ DATA (client)
            ├─ WINDOW        ──▶ more credit
            ├─ FIN           ──▶ socket.end
            └─ RESET         ──▶ socket.destroy
```

## Ten rules that decide whether it works

1. **Send your preface and `HELLO` in the same message.** A v1 relay speaks first; a v2 relay answers the client's `HELLO`, because the version that answer settles decides the caps encoding (draft 02 §3.4) and it cannot be written before the offer is read. Either way the preface leads the first binary message, and a client that attaches its handler after `open` must buffer rather than wait for the relay to speak.
2. **Accept `DATA` right after `CONNECT`.** The spec allows the client to pipeline. Buffer into the socket only after it connects, up to the window.
3. **Charge credit per stream and per connection, in bytes.** A `DATA` frame larger than the remaining window is a flow-control error, not something to buffer anyway.
4. **Grant credit on consumption, not on receipt.** Send `WINDOW` when half the granted window has been consumed, and also when the client is blocked at zero.
5. **Honour backpressure.** If `socket.write` returns false, stop granting credit until `drain`. This is the difference between a relay that survives a slow consumer and one that eats memory.
6. **Never resolve what the client already resolved.** If `CONNECT` carries an `ip` option, dial that address.
7. **Check the address you are about to dial.** After resolution, reject private, loopback, link-local and metadata ranges, and re-check after redirects happen above you. This is the SSRF defence and it is not optional.
8. **Allowlist ports** (443 and 80 by default). An open relay that dials port 25 is a spam cannon with your name on it. A relay that serves a named set of origins should also **allowlist hosts** (draft 02 §13): judge the name the `CONNECT` asked for, before it is resolved, and refuse it with `RESET`/`BLOCKED_BY_POLICY` and a reason naming the list. A port allowlist alone still lets a stranger reach every origin on that port, which is what an abuse complaint names first.
9. **Report failures as `RESET` on the stream**, with a code from the spec, not as a connection `ERROR`. One bad destination must not kill the session.
10. **Bound everything**: stream count, frame size, window size, idle time. A peer that violates a limit gets `RESET` or `GOAWAY`, never unbounded memory.

## A minimal relay in pseudocode

```js
onConnection(ws) {
  send(PREFACE + helloFrame({ version: 1, limits... }));

  onMessage(msg) {
    if (!helloSent && msg starts with PREFACE) {
      frames = decode(msg.afterPreface);
      if (frames[0].type !== HELLO) return error(EXPECTED_HELLO);
      storePeerLimits(frames[0]);
      drop(frames[0]);
    }
    for (frame of frames) handle(frame);
  }

  handle(frame) {
    switch (frame.type) {
      case CONNECT: openStream(frame.stream, frame.host, frame.port);
      case DATA:    writeToSocket(frame.stream, frame.payload); grantCredit();
      case WINDOW:  addCredit(frame.stream, frame.increment); flush(frame.stream);
      case FIN:     endSocket(frame.stream);
      case RESET:   destroySocket(frame.stream);
      case PING:    send(PONG, frame.payload);
      case RESOLVE: lookup(frame.host).then(reply);
      default:      ignore;              // unknown frames are not errors
    }
  }
}
```

## Ordering gotchas, learned the hard way

- A client may send `HELLO` in the same WebSocket message as the preface. Strip the preface, then parse; do not assume one message per thing.
- A client may split a frame across messages. Buffer and parse until the buffer holds a whole frame, or reject a truncated frame as a protocol violation. The reference relay assumes one frame per message for simplicity; the Rust core handles partials. If you want a relay that survives real networks, handle partials.
- `WINDOW` for a closed stream is not an error. Ignore it.
- A `FIN` followed by more `DATA` is an error. Enforce it.
- Two streams can be open to the same host and port. Do not deduplicate them.

## Testing a new relay

You need a client. The simplest is `relay/test/client.mjs` in this repo: connect, send `HELLO`, `CONNECT` to a local echo server, send bytes, assert they come back identical.

Minimum acceptance:

- 100 KB echoed byte-for-byte through a local echo server.
- A client that grants a 4-byte window receives exactly 4 bytes and resumes on `WINDOW`.
- A bad preface gets `ERROR`/`PROTOCOL_VIOLATION` and the relay stays up.
- `CONNECT` with `proto = 2` gets `RESET`/`BLOCKED_BY_POLICY` in v1.
- `RESOLVE` returns addresses.
- A frame larger than the negotiated `max_frame` is rejected without a crash.

## Running the reference relay

```sh
cd relay && npm install
node src/relay.mjs 8081
# client connects to ws://127.0.0.1:8081/ with subprotocol wayfarer-transport
```

It allowlists ports 443 and 80 and refuses private addresses by default. Both are configurable in `createRelay(...)`, and both should stay on in production.

```sh
# Serve only two named origins: everything else is refused at CONNECT.
node src/relay.mjs 8081 --allow-hosts=a.example,b.example --deny-hosts=evil.a.example
```

`allowHosts`/`denyHosts` (or `--allow-hosts`/`--deny-hosts`) take names matched as a suffix on a label boundary, case-insensitively, with one trailing dot tolerated and `*.example.com` for subdomains only; the denylist wins. With no allowlist the relay is an open proxy on that port, which is what a demo runs.

These flags need relay **v1.3.0** or later: on an older pin (`v1.2.0`, the newest before it) they are parsed by nobody, and a reader who pins an older relay and copies this page gets silence, not an error — the relay starts as an open proxy on its ports and prints a startup line that never mentions hosts.
