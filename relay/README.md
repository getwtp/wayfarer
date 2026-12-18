# relay

WTP relay: WebSocket carriers in, TCP sockets out, bytes forwarded, nothing parsed.

```sh
npm install
npm test          # protocol vectors, echo, flow control, policy, v2
                  # negotiation, multi-carrier sessions and resumption
node src/relay.mjs 8081
```

A client offers a version in `HELLO`: `2` settles v2 and `1` settles v1, and a
v1 peer sees exactly the v1 relay. In v2 the connection is a carrier of a
session — a second WebSocket can attach with the token the previous `HELLO`
issued and the session keeps its stream id space across both, while each carrier
keeps its own `HELLO`, windows and lifetime (draft 02 §2, §8). With
`stream-resume` negotiated, a carrier that dies mid-transfer no longer takes its
streams with it: `RESUME`/`RESUMED` reconcile per-stream offsets and the relay
retransmits only what the client missed, under the new carrier's windows. A
carrier still alive when its token is used is fenced — closed without `GOAWAY`.
Datagrams and UDP associations are not built here and are not advertised.

Client hello goes over `ws://host:8081/` with subprotocol `wayfarer-transport`.

## Policy

Ports 443 and 80 are allowlisted and private addresses are refused by default.
A relay that serves a named set of origins runs with a host allowlist, and one
that does not is an open proxy on those ports — the startup line says which:

```sh
node src/relay.mjs 8081 --allow-hosts=a.example,sub.b.example --deny-hosts=evil.a.example
```

Entries match as a suffix on a label boundary (`example.com` admits
`sub.example.com`, never `notexample.com`), case-insensitively, with one
trailing dot tolerated; `*.example.com` admits subdomains and not the apex. The
denylist wins. A refused name is `RESET`/`BLOCKED_BY_POLICY` with a reason
naming the list, and the session survives (draft 02 §6.4, §13). `posthouse` is
the same policy, in Rust; `posthouse/test/interop.mjs` asserts both relays give
the same answer to the same `CONNECT`.

**`--allow-hosts`, `--deny-hosts` and the `--policy-*` flags need relay v1.3.0 or
later.** On an older pin — `v1.2.0` included — they are parsed by nobody, and a
reader who pins an older relay and copies these docs gets silence, not an error:
the relay starts, serves anything the port policy allows, and prints a clean
startup line that never mentions hosts.

### The policy card

A deployment that serves strangers can publish the policy it enforces at a URL
nobody needs an account for: a read-only `GET /policy` on its own listener,
generated from the configuration above. It reports the ports, the destination
names, the caps, the retention, whether refused destinations are logged, and —
from a file, so no rebuild is needed — the operator's name and abuse address.
The surface and the schema are
[docs/design/009-policy-card.md](../docs/design/009-policy-card.md).

```sh
node src/relay.mjs 8081 --allow-hosts=a.example \
  --policy-port=8788 --policy-file=/etc/wayfarer/policy.json
curl -sS http://127.0.0.1:8788/policy | jq .
```

`--policy-file` is a declaration, not a second configuration:

```json
{
  "operator": { "name": "Example", "abuse": "abuse@example.com" },
  "logging": { "retention": "30 days" }
}
```

`--log-destinations=off` turns the refusal log off, and the flag wins over the
file whichever order they appear in. The listener is off unless
`--policy-port` is given; it binds before the relay starts serving, and a bind
failure exits non-zero. The card holds no connection, no destination and no
token, and it is immutable for the process's life.

## Carrier defaults

A stream is **pinned** to the carrier that carried its `CONNECT`, for life; the
relay never moves a live stream between carriers outside `RESUME`/`RESUMED`
(draft 02 §8.3, §16.1). A client that wants more capacity attaches a second
carrier with the token the previous `HELLO` issued and opens new streams on it;
the relay keeps one carrier by default and caps how many one session may hold.
This is measured, not assumed: with 64 streams at 1% loss one stalled stream cost
its neighbours −1.7% and a second carrier halved the time (1.94×). Raw numbers in
[`bench/README.md`](../bench/README.md).
