# The policy card

A deployment's policy, published at a URL a stranger can fetch without an account.
The [threat model](../guide/threat-model.md) says what the software is capable of;
this card says what *this* deployment does — which ports it dials, which names it
serves, what it remembers — so "we do not log that" is a check rather than a
promise, and an abuse address is a fact rather than a claim in a README.

This note is the contract. It is owned here because the relay policy it exposes
is owned here (draft 02 §13), and the two implementations — the Node reference
relay in `relay/` and the Rust relay, `getwtp/posthouse` — are held to this
document and to the same schema.

## The surface

One listener of its own, off unless asked for:

```sh
relay --policy-port=8788 --policy-host=127.0.0.1 --policy-file=/etc/relay/policy.json
```

**The `--policy-*` flags need relay v1.3.0 or later.** On an older pin — `v1.2.0`
included — they are parsed by nobody: the relay starts and publishes no card, so
a deployment that believes it has one has none, and a reader who pins an older
relay and copies this page gets silence, not an error.

- **`GET /policy`** returns the card. **`HEAD`** returns its headers. Every other
  method is `405` with `allow: GET, HEAD`; every other path is `404`. There is no
  query parameter, no form, no writable path and no authentication: the card is
  public by design, because a promise nobody can check is not a promise.
- **Content negotiation.** `Accept` containing `text/html` gets a human-readable
  rendering; everything else gets JSON. Both renderings describe exactly the same
  fields — the HTML adds prose, never a fact the JSON does not carry.
- **Headers.** `cache-control: no-store`, `access-control-allow-origin: *` (so a
  page can read the card it is being asked to trust), `x-content-type-options:
  nosniff`, and `content-type` per rendering.
- **Generated at startup, from the relay's own configuration.** The card is
  assembled from the values the relay actually enforces, not from a text file the
  operator wrote by hand and not from defaults inferred at request time. Two
  requests in one run return the same bytes.
- **Nothing per-connection.** No source address, no destination, no count, no
  token, no session id, no uptime, no byte total. The listener is separate from
  the carrier listener precisely so that a request cannot reach relay state; the
  card is immutable once the process starts, and both implementations assert that
  a live connection changes nothing in it.
- **A card that cannot bind stops the relay.** The policy port is bound before
  the carrier listener serves anything; failing to bind exits non-zero instead of
  running with the card silently missing. An operator who asked for a published
  policy must hear that it is not published.

`--policy-file` is the only input the software cannot derive: a JSON declaration
of who operates the deployment, where abuse is reported, and how long the
operator keeps its own logs. It carries no relay policy — ports, hosts and limits
come from the flags the relay enforces, so the file can never describe a posture
the relay does not have.

## The schema

Schema version `1`. Every value is an object with `value` and `source`:

- `"source": "default"` — the operator did not configure this; the software's
  default is in force.
- `"source": "configured"` — the operator configured this, by flag, file or
  programmatic option.
- `"source": "unset"`, `"value": "unset"` — there is no value at all. This is
  used for the operator block and for a log retention nobody declared. A reader
  must be able to tell "off" from "unset": `"off"` is a choice, `"unset"` is the
  absence of one, and the card never turns the second into the first.

`null` means *not applicable to this build*: the reference relay has no UDP
carrier, so its UDP port policy is `off` with `allowed: null` and its datagram
limits are `null`. `null` is never used where `"unset"` is required.

```json
{
  "schema": 1,
  "relay": {
    "software": "posthouse",
    "version": "0.1.5",
    "commit": "930fbd6a4c0e5b1f3e2d9a8b7c6d5e4f3a2b1c0d"
  },
  "ports": {
    "tcp": { "policy": "list", "allowed": [443, 80], "source": "default" },
    "udp": { "policy": "list", "allowed": [443], "source": "default" }
  },
  "hosts": {
    "policy": "allowlist",
    "allow": ["www.wikipedia.org", "*.gov.uk"],
    "deny": ["evil.example"],
    "source": "configured"
  },
  "private_ranges": { "policy": "refused", "source": "default" },
  "limits": {
    "connections_per_ip": { "value": 32, "source": "default" },
    "carriers_per_session": { "value": 4, "source": "default" },
    "streams_per_carrier": { "value": 256, "source": "default" },
    "stream_window_bytes": { "value": 262144, "source": "default" },
    "session_window_bytes": { "value": 8388608, "source": "default" },
    "session_byte_limit": { "value": "off", "source": "default" }
  },
  "datagrams": {
    "policy": "on",
    "source": "default",
    "limits": {
      "max_datagram_bytes": { "value": 1200, "source": "default" },
      "associations_per_session": { "value": 32, "source": "default" },
      "in_rate_per_s": { "value": 400, "source": "default" },
      "in_burst": { "value": 400, "source": "default" },
      "session_rate_per_s": { "value": 2000, "source": "default" },
      "session_burst": { "value": 2000, "source": "default" },
      "out_rate_per_s": { "value": 800, "source": "default" },
      "out_burst": { "value": 800, "source": "default" },
      "idle_timeout_ms": { "value": 60000, "source": "default" }
    }
  },
  "retention": {
    "session_grace_ms": { "value": 30000, "source": "default" },
    "retained_streams": { "value": 64, "source": "default" },
    "retained_bytes": { "value": 8388608, "source": "default" }
  },
  "logging": {
    "destinations": { "value": "on", "source": "configured" },
    "retention": { "value": "30 days", "source": "configured" }
  },
  "operator": {
    "name": { "value": "Oliver Bigbee", "source": "configured" },
    "abuse": { "value": "abuse@example.com", "source": "configured" },
    "notes": { "value": "unset", "source": "unset" }
  }
}
```

### Fields

| Field | Values | What it means |
|---|---|---|
| `schema` | `1` | The version of this document the card conforms to. |
| `relay.software` | string | `posthouse` for the Rust relay, `wayfarer-relay` for the Node reference. |
| `relay.version` | string | The release or crate version the binary was built from. |
| `relay.commit` | 40-hex string or `"unset"` | The commit the binary was built from. `unset` when the build had no checkout to ask. |
| `ports.tcp.policy` | `list`, `any` | `list`: only `allowed` may be named by a `CONNECT`. `any`: every port. |
| `ports.tcp.allowed` | `[u16]` or `null` | The allowlist, or `null` when `policy` is `any`. |
| `ports.udp.policy` | `list`, `any`, `off` | The UDP association port policy. `off` means this deployment carries no UDP. |
| `ports.udp.allowed` | `[u16]` or `null` | The UDP allowlist, or `null` when `any`/`off`. |
| `hosts.policy` | `allowlist`, `open` | `open` is the open-proxy posture: any public host on an allowed port. |
| `hosts.allow` | `[string]` or `null` | The names served, as the operator wrote them; `null` when `open`. |
| `hosts.deny` | `[string]` | The names refused before the allowlist is consulted. |
| `private_ranges.policy` | `refused`, `allowed` | Whether loopback, RFC 1918, link-local, metadata and the rest may be dialled. |
| `limits.connections_per_ip` | u32 | Live carriers one source address may hold. |
| `limits.carriers_per_session` | u32 | Carriers one session may hold at once. |
| `limits.streams_per_carrier` | u32 | Streams one carrier may hold at once. |
| `limits.stream_window_bytes` | u32 | Credit the relay grants one stream. |
| `limits.session_window_bytes` | u32 | Credit the relay grants one carrier. |
| `limits.session_byte_limit` | u64 or `"off"` | Bytes one session may upload before `THROTTLED`; `off` when no quota is enforced. |
| `datagrams.policy` | `on`, `off` | Whether `CONNECT proto = 2` and `DATAGRAM` are served at all. |
| `datagrams.limits` | object or `null` | The caps below, or `null` when `policy` is `off`. |
| `datagrams.limits.max_datagram_bytes` | u16 | Largest `DATAGRAM` payload accepted. |
| `datagrams.limits.associations_per_session` | u32 | Live UDP associations one session may hold. |
| `datagrams.limits.in_rate_per_s`, `.in_burst` | u32 | Datagrams one association may send per second, and its burst. |
| `datagrams.limits.session_rate_per_s`, `.session_burst` | u32 | The same across every association of one session. |
| `datagrams.limits.out_rate_per_s`, `.out_burst` | u32 | Datagrams the relay will send one association. |
| `datagrams.limits.idle_timeout_ms` | u64 | Silent association lifetime. |
| `retention.session_grace_ms` | u64 | How long a session outlives its last carrier waiting for a reattach. |
| `retention.retained_streams` | u32 | Streams one session may keep for a resume. |
| `retention.retained_bytes` | u64 | Bytes those streams may retain, after the clamp to what the windows could hold. |
| `logging.destinations` | `on`, `off` | `on` is **refused destinations only** — never a forwarded byte, never an accepted destination, never a source address. `off` is nothing. |
| `logging.retention` | string or `"unset"` | How long the operator keeps that log. `none` when `destinations` is `off`; `unset` when logging is on and the operator has not said. |
| `operator.name` | string or `"unset"` | Who runs the deployment. |
| `operator.abuse` | string or `"unset"` | Where an abuse report goes. Published because open signup without a published address is not open, it is unaccountable. |
| `operator.notes` | string or `"unset"` | Anything else the operator wants a reader to know. |

### The JSON Schema

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://wayfarer.dev/schema/policy-card-1.json",
  "title": "Wayfarer relay policy card",
  "type": "object",
  "additionalProperties": false,
  "required": ["schema", "relay", "ports", "hosts", "private_ranges",
               "limits", "datagrams", "retention", "logging", "operator"],
  "properties": {
    "schema": { "const": 1 },
    "relay": {
      "type": "object",
      "additionalProperties": false,
      "required": ["software", "version", "commit"],
      "properties": {
        "software": { "type": "string", "minLength": 1 },
        "version": { "type": "string", "minLength": 1 },
        "commit": { "type": "string", "pattern": "^([0-9a-f]{40}|unset)$" }
      }
    },
    "ports": {
      "type": "object",
      "additionalProperties": false,
      "required": ["tcp", "udp"],
      "properties": {
        "tcp": { "$ref": "#/$defs/tcpPorts" },
        "udp": { "$ref": "#/$defs/udpPorts" }
      }
    },
    "hosts": {
      "type": "object",
      "additionalProperties": false,
      "required": ["policy", "allow", "deny", "source"],
      "properties": {
        "policy": { "enum": ["allowlist", "open"] },
        "allow": {
          "oneOf": [
            { "type": "array", "items": { "type": "string" }, "minItems": 1 },
            { "type": "null" }
          ]
        },
        "deny": { "type": "array", "items": { "type": "string" } },
        "source": { "$ref": "#/$defs/source" }
      }
    },
    "private_ranges": {
      "type": "object",
      "additionalProperties": false,
      "required": ["policy", "source"],
      "properties": {
        "policy": { "enum": ["refused", "allowed"] },
        "source": { "$ref": "#/$defs/source" }
      }
    },
    "limits": {
      "type": "object",
      "additionalProperties": false,
      "required": ["connections_per_ip", "carriers_per_session",
                   "streams_per_carrier", "stream_window_bytes",
                   "session_window_bytes", "session_byte_limit"],
      "properties": {
        "connections_per_ip": { "$ref": "#/$defs/number" },
        "carriers_per_session": { "$ref": "#/$defs/number" },
        "streams_per_carrier": { "$ref": "#/$defs/number" },
        "stream_window_bytes": { "$ref": "#/$defs/number" },
        "session_window_bytes": { "$ref": "#/$defs/number" },
        "session_byte_limit": { "$ref": "#/$defs/numberOrOff" }
      }
    },
    "datagrams": {
      "type": "object",
      "additionalProperties": false,
      "required": ["policy", "source", "limits"],
      "properties": {
        "policy": { "enum": ["on", "off"] },
        "source": { "$ref": "#/$defs/source" },
        "limits": {
          "oneOf": [
            {
              "type": "object",
              "additionalProperties": false,
              "required": ["max_datagram_bytes", "associations_per_session",
                           "in_rate_per_s", "in_burst", "session_rate_per_s",
                           "session_burst", "out_rate_per_s", "out_burst",
                           "idle_timeout_ms"],
              "properties": {
                "max_datagram_bytes": { "$ref": "#/$defs/number" },
                "associations_per_session": { "$ref": "#/$defs/number" },
                "in_rate_per_s": { "$ref": "#/$defs/number" },
                "in_burst": { "$ref": "#/$defs/number" },
                "session_rate_per_s": { "$ref": "#/$defs/number" },
                "session_burst": { "$ref": "#/$defs/number" },
                "out_rate_per_s": { "$ref": "#/$defs/number" },
                "out_burst": { "$ref": "#/$defs/number" },
                "idle_timeout_ms": { "$ref": "#/$defs/number" }
              }
            },
            { "type": "null" }
          ]
        }
      }
    },
    "retention": {
      "type": "object",
      "additionalProperties": false,
      "required": ["session_grace_ms", "retained_streams", "retained_bytes"],
      "properties": {
        "session_grace_ms": { "$ref": "#/$defs/number" },
        "retained_streams": { "$ref": "#/$defs/number" },
        "retained_bytes": { "$ref": "#/$defs/number" }
      }
    },
    "logging": {
      "type": "object",
      "additionalProperties": false,
      "required": ["destinations", "retention"],
      "properties": {
        "destinations": { "$ref": "#/$defs/declared" },
        "retention": { "$ref": "#/$defs/declared" }
      }
    },
    "operator": {
      "type": "object",
      "additionalProperties": false,
      "required": ["name", "abuse", "notes"],
      "properties": {
        "name": { "$ref": "#/$defs/declared" },
        "abuse": { "$ref": "#/$defs/declared" },
        "notes": { "$ref": "#/$defs/declared" }
      }
    }
  },
  "$defs": {
    "source": { "enum": ["default", "configured"] },
    "number": {
      "type": "object",
      "additionalProperties": false,
      "required": ["value", "source"],
      "properties": {
        "value": { "type": "integer", "minimum": 0 },
        "source": { "$ref": "#/$defs/source" }
      }
    },
    "numberOrOff": {
      "type": "object",
      "additionalProperties": false,
      "required": ["value", "source"],
      "properties": {
        "value": {
          "oneOf": [
            { "type": "integer", "minimum": 1 },
            { "const": "off" }
          ]
        },
        "source": { "$ref": "#/$defs/source" }
      }
    },
    "declared": {
      "type": "object",
      "additionalProperties": false,
      "required": ["value", "source"],
      "properties": {
        "value": { "type": "string", "minLength": 1 },
        "source": { "enum": ["configured", "unset"] }
      }
    },
    "tcpPorts": {
      "type": "object",
      "additionalProperties": false,
      "required": ["policy", "allowed", "source"],
      "properties": {
        "policy": { "enum": ["list", "any"] },
        "allowed": {
          "oneOf": [
            { "type": "array", "items": { "type": "integer", "minimum": 1, "maximum": 65535 }, "minItems": 1 },
            { "type": "null" }
          ]
        },
        "source": { "$ref": "#/$defs/source" }
      }
    },
    "udpPorts": {
      "type": "object",
      "additionalProperties": false,
      "required": ["policy", "allowed", "source"],
      "properties": {
        "policy": { "enum": ["list", "any", "off"] },
        "allowed": {
          "oneOf": [
            { "type": "array", "items": { "type": "integer", "minimum": 1, "maximum": 65535 }, "minItems": 1 },
            { "type": "null" }
          ]
        },
        "source": { "$ref": "#/$defs/source" }
      }
    }
  }
}
```

Two consistency rules the schema cannot state, and both implementations test:

- `hosts.policy` is `open` exactly when `hosts.allow` is `null`, and `allowlist`
  exactly when it is a non-empty array.
- `datagrams.limits` is `null` exactly when `datagrams.policy` is `off`, and
  `logging.retention` is `none` whenever `logging.destinations` is `off`.

## The policy file

```json
{
  "operator": {
    "name": "Example Operator",
    "abuse": "abuse@example.com",
    "notes": "Signups are open; reports are answered within two days."
  },
  "logging": { "destinations": "on", "retention": "30 days" }
}
```

Every key and every member is optional; an absent member is `unset` on the card.
`logging.destinations` may also be set by the relay's own `--log-destinations`
flag, and the flag wins over the file whichever order the two appear on the
command line — the flag is what the relay enforces, so it is what the card
reports. `logging.retention` is a declaration the software cannot verify: it is
printed as given, and it is `unset` when absent. A file that cannot be read, or a
member that is not a string where the schema requires one, stops the relay
(exit 2): a policy declaration that silently half-loaded would publish a card
that is not the deployment.

The abuse address is the operator's, not the project's. A traffic complaint goes
there; a vulnerability report goes to `SECURITY.md`.

## Versioning

`schema` changes only on a removal, a rename or a change in a field's meaning.
Adding a field keeps the version, because every reader must ignore members it does
not know and every value is already nullable or source-tagged. A card is a
deployment's answer about itself; it is never a place to add a counter, a
metric or anything that moves while the process runs.

## What a reader may conclude

If `hosts.policy` is `open`, the deployment carries any public host on an allowed
port. If `logging.destinations` is `off`, the relay writes no destination it
refused. If `logging.retention` is `unset`, the operator keeps logs and has not
said for how long — treat it as unknown, not as none. If `operator.abuse` is
`unset`, there is no published way to report abuse, which is a fact about the
deployment worth weighing before sending it traffic.

The card cannot prove the relay honors it. What it does is make the claim
specific, comparable between deployments, and cheap to re-check: a skeptic runs
one `curl`, and a deployment that changes its posture changes the document.
