# Threat model

Five minutes, for someone who can run a proxy and has never heard of WTP, deciding
whether to send traffic through a Wayfarer relay.

This page describes what the software in this repository does and what an operator
can configure. It is not legal advice and it makes no promise about any particular
deployment: a deployment's obligations are its operator's, and the only way to
know what a given relay does is what its operator tells you — or, on a deployment
that publishes one, its [policy card](../design/009-policy-card.md), a
machine-readable answer generated from the configuration the relay actually
enforces rather than from prose.

## Who runs the relay, and what they can see

Wayfarer is a relay, not a service. The project ships the software; nothing in this
repository runs a relay for you, so whoever gave you a relay URL is the operator,
and this section is about them.

The relay opens a TCP connection for every stream and copies bytes both ways. It
does not parse HTTP and cannot read a TLS session it is not a party to
([relay/README.md](../../relay/README.md)). It does have to know where each
connection goes: every stream opens with a `CONNECT` frame naming a host and a
port, judged before anything is dialled ([docs/protocol/draft-02.md](../protocol/draft-02.md)
§6.3, §13).

| The relay necessarily learns | The relay learns only if the protocol is plaintext | What the relay does not hold |
|---|---|---|
| the destination host and port of every stream | the bytes of the stream: requests, responses, and any password sent over them | the plaintext of a TLS session the client terminated |
| your source address | | credentials inside that session |
| when each stream opened and closed, and how many bytes went each way | | the page content of an `https://` response |
| the session token (below) | | |

**Logging.** The software stores nothing on its own. The relay library takes a
`log` callback that discards everything by default
([relay/src/relay.mjs](../../relay/src/relay.mjs), `createRelay`'s `log = () => {}`).
The reference command line wires that callback to `console.log`, so running
`node src/relay.mjs` prints refused destinations (the host and which list refused
it), stream resets and backpressure events to stdout
([relay/src/relay.mjs](../../relay/src/relay.mjs) CLI block,
[relay/src/streams.mjs](../../relay/src/streams.mjs)). There is no log file, no
database and no history: what is kept, and for how long, is whatever the operator's
stdout capture does, and nothing in the software answers "how long" for them.

**Nothing is per-account, because there are no accounts.** v1 ships no accounts,
profiles or billing ([README.md](../../README.md), "Not in v1"). The only identity
the relay holds is the source address, in an in-memory connection counter and on
the live session, and both are gone when the process restarts
([relay/src/relay.mjs](../../relay/src/relay.mjs),
[relay/src/session.mjs](../../relay/src/session.mjs)).

**The relay's resolver is a second party.** Destinations are resolved and then
checked before a socket exists, because the address that gets dialled has to be one
the private-address gate allowed ([relay/src/streams.mjs](../../relay/src/streams.mjs),
[relay/src/address.mjs](../../relay/src/address.mjs)). So the names you ask for are
also seen by whatever resolver the relay host uses, usually the hosting provider's.

## What end-to-end TLS through the relay protects, and what it does not

| Destination | What the operator carries |
|---|---|
| `https://` | TLS records. The handshake and the records are produced and consumed in the client: `wtls.wasm` inside the service worker for the browser ([browser.md](browser.md)), and `rustls` in the native client (`getwtp/http`). |
| `http://`, and IRC, SMTP or any other plaintext protocol on a deployment that has widened its port list | everything, in the clear. |

When the client terminates TLS, the relay is a forwarder and not a man in the
middle: it can drop, delay or refuse a connection and it can count the bytes, but
it cannot read or alter what it forwards ([docs/design/000-stack.md](../design/000-stack.md)
§8). This is the real difference from a hosted web proxy, which has to hold the
plaintext in order to rewrite the page.

The distinction is per-destination, and one session can carry both kinds of stream
at once. A reader who trusts the relay with an HTTPS bank page and not with an IRC
password is being consistent: for the second, the operator is carrying everything,
and carrying plaintext through a proxy is the same as handing the operator a copy.

End-to-end here means between your client and the origin. The origin still sees the
request, still sees the relay's address rather than yours, and still decides what to
serve.

Two sharp edges. The C reference client speaks `http` only, so through that client
the relay can read everything ([SECURITY.md](../../SECURITY.md), "Out of scope").
And the protection belongs to the client that does the TLS: if your client hands the
relay plaintext, the relay sees plaintext, whoever promised what.

## What the client reveals to us

- **The destinations it asks for** — host and port, for every stream, refused or not.
- **Whether the allowlist refused them.** A refusal is a `RESET`/`BLOCKED_BY_POLICY`
  naming the list that said no, and the session survives it
  ([relay/README.md](../../relay/README.md)). The operator learns both the question
  and the answer, which is worth knowing before you type a name into a deployment
  that should not serve it.
- **The session token.** Sixteen random bytes issued in `HELLO`, single-use,
  rotated on every `HELLO`, bound to the source address in the reference relay, and
  dead thirty seconds after its last carrier detaches
  ([relay/src/session.mjs](../../relay/src/session.mjs),
  [relay/src/relay.mjs](../../relay/src/relay.mjs) `sessionGraceMs`). It identifies
  a session; it is not an anonymity mechanism, and the source address is the
  identity that matters.
- **Timing and volume**: when you connected, to what, for how long, and how much
  moved.

What is not revealed: the plaintext of any TLS session, and any credential sent
inside one. Over `https://` the operator sees the destination, the size and the
shape of the traffic, and nothing inside it.

## What we refuse

These are the limits that make the thing honest, and they are all in one place:

1. **Names a deployment does not serve.** A relay runs with a host allowlist or
   without one, and an empty allowlist is an open proxy on the allowed ports — the
   startup line says which ([relay/README.md](../../relay/README.md),
   [relay/src/hosts.mjs](../../relay/src/hosts.mjs)). Entries match on a label
   boundary, the denylist wins, and a refused name is a `RESET` that names the list
   (draft 02 §6.4, §13).
2. **Ports 443 and 80 only, by default** ([relay/src/relay.mjs](../../relay/src/relay.mjs)).
   A deployment can widen the list explicitly; nothing else is reachable.
3. **Private and special-purpose addresses**, whether the client sent the literal
   or a name resolved to it: loopback, RFC 1918, link-local (including the cloud
   metadata address), multicast, documentation and benchmark blocks, and anything
   outside IPv6 global unicast ([relay/src/address.mjs](../../relay/src/address.mjs)).
   Every address a name resolves to is checked, and only allowed ones reach the
   socket.
4. **Address literals, whenever an allowlist is set.** An allowlist admits names, so
   a `CONNECT` naming an address is refused while one is configured
   ([relay/src/hosts.mjs](../../relay/src/hosts.mjs)).
5. **The proxy origin itself, as far as a browser allows.** Twelve surfaces are
   `location`, and `location` is `[LegacyUnforgeable]`: a document served on the
   proxy origin cannot deny what origin it has, so a site that reads `location.href`
   can tell it is proxied ([docs/design/008-origin-sandbox.md](../design/008-origin-sandbox.md)).
   The leak gate measures 33 surfaces; the sandbox closes 19 of them and 14 leak,
   of which those twelve are the `location` family, one is `import.meta.url` and one
   is `postMessage` origin as the parent sees it ([docs/v2-plan.md](../v2-plan.md),
   track B2). Without the sandbox 32 of the 33 leak. We do not claim a site cannot
   tell. Sites that are bound to their origin — logins, CAPTCHA, WebAuthn, DRM — are
   refused rather than served broken ([docs/v2-plan.md](../v2-plan.md), "What v2 is
   not").
6. **Workarounds for the above.** No OAuth, CAPTCHA, WebAuthn or DRM bypass exists,
   by scope ([docs/v1-scope.md](../v1-scope.md)).

The relay's flow-control limits are a separate thing, not policy: 256 streams per
carrier, a 256 KiB window per stream and 8 MiB per session
([relay/src/protocol.mjs](../../relay/src/protocol.mjs) `DEFAULTS`), a 4 MiB
per-stream queue cap, a 60-second idle timeout and a 10-second connect timeout
([relay/src/relay.mjs](../../relay/src/relay.mjs)).

## What you gain over a VPN or a hosted web proxy, and what you lose

**Gain.** Nothing to install on the machine: for the browser path the client is a
service worker, so a browser you do not control can still reach a name it otherwise
could not. TLS terminates on your machine, so the operator of the relay is a
forwarder rather than a terminator — a hosted web proxy must decrypt your traffic in
order to rewrite the page, and this one does not. The origin sees the relay's
address, not yours. And a program that was never allowed a socket gets one, either
through the browser path or through the C ABI ([docs/guide/c-client.md](c-client.md)).

**Lose.** It is narrower than a VPN: TCP only in the reference relay, ports 80 and
443 by default, and no device-wide tunnel — one client, one set of sockets. UDP
associations and datagrams are v2 work in the Rust relay, not in the relay in this
tree ([docs/v2-plan.md](../v2-plan.md), A3). It is not anonymity: the operator sees your
address and every destination, and the origin sees the relay. It does not hide the
proxy from a site that inspects `location`, and it does not make a site that refuses
proxies work. Whether a given site loads at all is measured, not promised — the
corpus keeps that count and attributes each failure
([docs/v2-plan.md](../v2-plan.md), track B1).

The honest summary: narrow, and mostly for a browser you do not control. If what you
want is a tunnel for every application on the machine, use a VPN; this is not one,
by design ([docs/design/000-stack.md](../design/000-stack.md) §11).

## Abuse

A deployment that serves strangers runs an allowlist, restricts ports, and sets
caps; the software's defaults are 32 connections per source address
([relay/src/relay.mjs](../../relay/src/relay.mjs) `maxConnectionsPerIp`), 4 carriers
per session, 256 streams per carrier, the windows above, and a per-session byte quota that
is **off by default and counts bytes the client uploads** — download volume is
bounded per stream in flight by the receive window, not by a cumulative cap
([relay/src/streams.mjs](../../relay/src/streams.mjs)). There is no global rate
limit and no egress quota in the reference relay; those belong in front of it.

A report of abuse goes to the operator of the relay that carried the traffic, and
the project has no power over a deployment it does not run. A report of a bug in
the software goes to [SECURITY.md](../../SECURITY.md)'s private reporting, which is
read; it is not a channel for traffic complaints.

## Before you serve strangers

Four things to configure, and one to know:

1. **An allowlist** (`--allow-hosts=`). Leave it empty and the startup line says the
   relay is an open proxy; that is a demo, not a deployment
   ([relay/README.md](../../relay/README.md)). The flag needs relay **v1.3.0** or
   later: on an older pin (`v1.2.0` included) it is silently ignored, and what a
   reader who pins that relay and copies this page gets is silence, not an error —
   a clean startup, and an open proxy.
2. **Caps**: `maxConnectionsPerIp`, `maxStreams`, and `sessionByteLimit` if you want
   a per-session ingest quota — knowing it counts uploads only, so put your egress
   cap in front of the relay.
3. **Logging retention.** Decide whether the CLI's stdout is kept at all; if it is,
   it is your record of refused destinations, and you should be able to say how long
   you keep it. The software keeps nothing.
4. **An abuse contact**, monitored, published next to the service you describe —
   and in the policy card's `operator.abuse` if you publish one
   ([design/009-policy-card.md](../design/009-policy-card.md)).
5. **Know that your resolver sees the names**, because the private-address gate
   requires resolving before dialling.

## Where these numbers come from

| Claim | Check |
|---|---|
| Ports 80 and 443, per-IP cap, timeouts, queue cap, session quota default, grace window | [relay/src/relay.mjs](../../relay/src/relay.mjs) `createRelay` defaults |
| Streams, windows and frame sizes | [relay/src/protocol.mjs](../../relay/src/protocol.mjs) `DEFAULTS` |
| Allowlist and denylist matching, address literals | [relay/src/hosts.mjs](../../relay/src/hosts.mjs) |
| Private and special-purpose ranges | [relay/src/address.mjs](../../relay/src/address.mjs) |
| Logged events and the default no-op logger | [relay/src/streams.mjs](../../relay/src/streams.mjs), [relay/src/relay.mjs](../../relay/src/relay.mjs) |
| Session token rotation and its address binding | [relay/src/session.mjs](../../relay/src/session.mjs) |
| What the operator carries for `https://` | [docs/guide/browser.md](browser.md), [SECURITY.md](../../SECURITY.md) |
| The 33 surfaces, the 14 that leak, the 12 `location` surfaces | [docs/design/008-origin-sandbox.md](../design/008-origin-sandbox.md), [docs/v2-plan.md](../v2-plan.md) |
| The Rust relay enforces the same policy | [relay/README.md](../../relay/README.md), [docs/v2-plan.md](../v2-plan.md) A6 |
