# Security

Wayfarer is a transport and a relay, so the interesting bugs are in parsing,
flow control and the relay's dialling policy — not in page content. v1 does no
sandboxing, so classic proxied-XSS bugs are out of scope by construction.

## Reporting

Report privately through GitHub's [private vulnerability
reporting](https://github.com/getwtp/wayfarer/security/advisories/new) on
`getwtp/wayfarer` — the proxy, the reference relay and the specification all
live there. A bug inside one of the libraries can also be filed on that
repository's own advisory page ([translator](https://github.com/getwtp/translator),
[wtls](https://github.com/getwtp/wtls), [http](https://github.com/getwtp/http),
[rewriter](https://github.com/getwtp/rewriter)); we watch both, and a report to
the wrong door is still a report. Please do not open a public issue for anything
exploitable.

This is a one-person project with no bounty. Expect an acknowledgement within a
week and a fix or a considered "won't fix" with reasoning.

## Who owns which surface

Five of these components are their own repositories since v1.1.0. A report is
only actionable if it names the component, so this table is the map from a
symptom to the code that has to change:

| Surface | Component | Repository |
|---|---|---|
| The wire format: frames, flow control, error codes | [draft 01](docs/protocol/draft-01.md) and [`spec/vectors.json`](spec/vectors.json) | [getwtp/wayfarer](https://github.com/getwtp/wayfarer) |
| Frame decoding, credit accounting, session and stream state, the `waf_*` C ABI | crate `wtp` (`wtp.wasm`) | [getwtp/translator](https://github.com/getwtp/translator) |
| Dialling policy, private-address and port gates, quotas, queue caps, idle timeouts, the WebSocket carrier | `relay/` | [getwtp/wayfarer](https://github.com/getwtp/wayfarer) |
| TLS 1.3 on the browser path: certificate and chain validation, hostname matching, the record layer, OCSP | crate `wtls` (`wtls.wasm`, `wts_*` ABI) | [getwtp/wtls](https://github.com/getwtp/wtls) |
| TLS 1.3 and HTTP/1.1 in the native client: response framing, size limits, the `wayfarer fetch` binary | crate `wayfarer-http` | [getwtp/http](https://github.com/getwtp/http) |
| The service worker, the cookie jar for target origins, `Location`/`Refresh` mapping | `browser/` | [getwtp/wayfarer](https://github.com/getwtp/wayfarer) |
| URL mapping in a response body, and the WASM boundary the worker calls through | crate `rewriter` | [getwtp/rewriter](https://github.com/getwtp/rewriter) |
| The C reference client and its Node host | `c/` | [getwtp/wayfarer](https://github.com/getwtp/wayfarer) |
| The vector file both implementations are checked against | `spec/vectors.json` | [getwtp/wayfarer](https://github.com/getwtp/wayfarer), vendored and parity-checked in `getwtp/translator` |

## In scope

- Frame decoding in `getwtp/translator`'s `src/frame.rs` and
  `relay/src/protocol.mjs`: out-of-bounds reads, integer overflow in varints,
  oversized frames, panics or aborts reachable from peer bytes.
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
- TLS 1.3 in [getwtp/wtls](https://github.com/getwtp/wtls) — the browser path's
  client — and in [getwtp/http](https://github.com/getwtp/http)'s `src/tls.rs`:
  certificate or hostname verification bypass, a forged or replayed stapled OCSP
  response, a record layer that leaks plaintext.
- A response body the worker feeds to [getwtp/rewriter](https://github.com/getwtp/rewriter):
  a crafted attribute, `url()` or raw-text end tag that corrupts the output or
  escapes the buffer bounds.

## Out of scope

- Denial of service by volume against a relay you do not control; the relay is a
  dialer and rate limiting is deployment policy, not protocol.
- Anything requiring the client to trust a malicious relay when the client is
  the one that chose it. With TLS in the client the relay cannot read plaintext;
  the C reference client speaks `http` only, so for it the relay can, and that
  is documented.
- Bugs in the third-party Wisp implementation used only as a benchmark baseline
  (`bench/`).
- The absence of features v1 explicitly does not have: sandboxing, UDP,
  resumption. See [docs/v1-scope.md](docs/v1-scope.md).

## Threat model

[docs/design/000-stack.md](docs/design/000-stack.md) describes what the relay is
trusted with and what it must never learn;
[docs/protocol/draft-01.md §14](docs/protocol/draft-01.md) covers the wire-level
considerations. [docs/guide/threat-model.md](docs/guide/threat-model.md) states the
same thing for the person deciding whether to use a relay: what an operator sees,
what TLS through the relay protects, and what is refused.
