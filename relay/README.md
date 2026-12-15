# relay

WTP v1 relay: one WebSocket in, one TCP socket out, bytes forwarded, nothing parsed.

```sh
npm install
npm test          # 26 tests: protocol vectors, echo, flow control, policy
node src/relay.mjs 8081
```

Client hello goes over `ws://host:8081/` with subprotocol `wayfarer-transport`.
