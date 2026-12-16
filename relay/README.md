# relay

WTP relay: WebSocket carriers in, TCP sockets out, bytes forwarded, nothing parsed.

```sh
npm install
npm test          # 64 tests: protocol vectors, echo, flow control, policy,
                  # v2 negotiation and multi-carrier sessions
node src/relay.mjs 8081
```

A client offers a version in `HELLO`: `2` settles v2 and `1` settles v1, and a
v1 peer sees exactly the v1 relay. In v2 the connection is a carrier of a
session — a second WebSocket can attach with the token the previous `HELLO`
issued and the session keeps its stream id space across both, while each carrier
keeps its own `HELLO`, windows and lifetime (draft 02 §2, §8). Datagrams, UDP
associations and `RESUME` are not built yet and are not advertised.

Client hello goes over `ws://host:8081/` with subprotocol `wayfarer-transport`.
