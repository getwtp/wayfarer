# Security

Wayfarer is a transport and a relay, so the interesting bugs are in parsing,
flow control and the relay's dialling policy — not in page content. v1 does no
rewriting and no sandboxing, so classic proxied-XSS bugs are out of scope by
construction.

## Reporting

Report privately through GitHub's [private vulnerability
reporting](https://github.com/sectersion/wayfarer/security/advisories/new), or
email the maintainer if you cannot use GitHub. Please do not open a public issue
for anything exploitable.

This is a one-person project with no bounty. Expect an acknowledgement within a
week and a fix or a considered "won't fix" with reasoning.

## In scope

- Frame decoding in `translator/src/frame.rs` and `relay/src/protocol.mjs`:
  out-of-bounds reads, integer overflow in varints, oversized frames, panics or
  aborts reachable from peer bytes.
- Flow-control accounting: credit that can be driven past zero, windows that
  grow without a `WINDOW` frame, deadlocks reachable by a malicious peer.
- The relay's dialling policy: bypassing the private-address check (including
  via DNS answers, IPv6 forms, or a `CONNECT` `ip` option), the port allow-list,
  or the session byte quota.
- Memory exhaustion: any way to make the relay or the translator allocate
  unboundedly from peer-controlled input, including many streams, many frames
  per message, or a slow reader.
- The C ABI (`waf_*`): a guest that can corrupt the translator's memory, escape
  its buffers, or read another client's state.
- TLS in [getwtp/http](https://github.com/getwtp/http)'s `src/tls.rs`: certificate or hostname verification bypass.

## Out of scope

- Denial of service by volume against a relay you do not control; the relay is a
  dialer and rate limiting is deployment policy, not protocol.
- Anything requiring the client to trust a malicious relay when the client is
  the one that chose it. With TLS in the client the relay cannot read plaintext;
  without it (the v1 browser path is `http` only) it can, and that is documented.
- Bugs in the third-party Wisp implementation used only as a benchmark baseline
  (`bench/`).
- The absence of features v1 explicitly does not have: rewriting, sandboxing,
  UDP, resumption. See [docs/v1-scope.md](docs/v1-scope.md).

## Threat model

[docs/design/000-stack.md](docs/design/000-stack.md) describes what the relay is
trusted with and what it must never learn;
[docs/protocol/draft-01.md §14](docs/protocol/draft-01.md) covers the wire-level
considerations.
