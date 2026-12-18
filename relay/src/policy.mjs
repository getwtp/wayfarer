// The policy card (docs/design/009-policy-card.md): what this deployment does,
// assembled from the configuration the relay enforces and never from prose.
//
// Read-only, no authentication and nothing per-connection: the card is built
// once, at startup, and a request cannot reach relay state. A value the
// operator did not configure keeps its source, so "off" (a choice) stays
// distinct from "unset" (the absence of one).

import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";

const { version: VERSION } = createRequire(import.meta.url)("../package.json");

export const SCHEMA = 1;
export const SOFTWARE = "wayfarer-relay";

const TOP_KEYS = new Set(["operator", "logging"]);
const OPERATOR_KEYS = new Set(["name", "abuse", "notes"]);
const LOGGING_KEYS = new Set(["destinations", "retention"]);

function fail(where, message) {
  throw new Error(`${where}: ${message}`);
}

function text(value, where) {
  if (typeof value !== "string" || value.trim() === "") {
    fail(where, "a non-empty string is required");
  }
  return value;
}

// An operator's declaration: only what the software cannot know. Unknown keys
// are errors, not ignored: a typo in this file would publish a card that is
// not the deployment.
export function parseDeclaration(source) {
  let parsed;
  try {
    parsed = JSON.parse(source);
  } catch (err) {
    fail("policy file", `not JSON: ${err.message}`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    fail("policy file", "not an object");
  }
  for (const key of Object.keys(parsed)) {
    if (!TOP_KEYS.has(key)) fail("policy file", `unknown key ${JSON.stringify(key)}`);
  }
  if (parsed.operator !== undefined) {
    const operator = parsed.operator;
    if (operator === null || typeof operator !== "object" || Array.isArray(operator)) {
      fail("policy file", "operator is not an object");
    }
    for (const key of Object.keys(operator)) {
      if (!OPERATOR_KEYS.has(key)) fail("policy file", `unknown operator key ${JSON.stringify(key)}`);
      text(operator[key], `policy file operator.${key}`);
    }
  }
  if (parsed.logging !== undefined) {
    const logging = parsed.logging;
    if (logging === null || typeof logging !== "object" || Array.isArray(logging)) {
      fail("policy file", "logging is not an object");
    }
    for (const key of Object.keys(logging)) {
      if (!LOGGING_KEYS.has(key)) fail("policy file", `unknown logging key ${JSON.stringify(key)}`);
    }
    if (logging.destinations !== undefined && !["on", "off"].includes(logging.destinations)) {
      fail("policy file", 'logging.destinations is "on" or "off"');
    }
    if (logging.retention !== undefined) text(logging.retention, "policy file logging.retention");
  }
  return parsed;
}

export function readDeclaration(path) {
  let source;
  try {
    source = fs.readFileSync(path, "utf8");
  } catch (err) {
    fail(`policy file ${path}`, err.message);
  }
  return parseDeclaration(source);
}

const number = (value, source) => ({ value, source });
const declared = (value) =>
  value === undefined ? { value: "unset", source: "unset" } : { value, source: "configured" };

// The card, from the relay's effective configuration. `sources` says which
// fields the operator configured; `logging` is the resolved posture (a CLI flag
// wins over the policy file) and `declaration` is the operator's own block.
export function buildCard({
  config,
  sources = {},
  declaration = {},
  logging = "on",
  loggingSource = "default",
  commit = "unset",
}) {
  const src = (field) => sources[field] ?? "default";
  const limit = (field, value) => number(value, src(field));

  const hosts = config.hosts.entries();
  const operator = declaration.operator ?? {};
  const logRetention = declaration.logging?.retention;

  return {
    schema: SCHEMA,
    relay: { software: SOFTWARE, version: VERSION, commit },
    ports: {
      tcp:
        config.allowPorts === null
          ? { policy: "any", allowed: null, source: src("ports.tcp") }
          : { policy: "list", allowed: [...config.allowPorts], source: src("ports.tcp") },
      // The reference relay has no UDP carrier: off is its default posture,
      // not an operator choice, and its limits are not applicable.
      udp: { policy: "off", allowed: null, source: "default" },
    },
    hosts: {
      policy: hosts.allow === null ? "open" : "allowlist",
      allow: hosts.allow,
      deny: hosts.deny,
      source: src("hosts"),
    },
    private_ranges: {
      policy: config.allowPrivate ? "allowed" : "refused",
      source: src("private_ranges"),
    },
    limits: {
      connections_per_ip: limit("connections_per_ip", config.maxConnectionsPerIp),
      carriers_per_session: limit("carriers_per_session", config.maxCarriersPerSession),
      streams_per_carrier: limit("streams_per_carrier", config.maxStreams),
      stream_window_bytes: limit("stream_window_bytes", config.initStreamWindow),
      session_window_bytes: limit("session_window_bytes", config.initSessionWindow),
      session_byte_limit:
        config.sessionByteLimit === 0
          ? { value: "off", source: src("session_byte_limit") }
          : limit("session_byte_limit", config.sessionByteLimit),
    },
    datagrams: { policy: "off", source: "default", limits: null },
    retention: {
      session_grace_ms: limit("session_grace_ms", config.sessionGraceMs),
      retained_streams: limit("retained_streams", config.retainedStreams),
      retained_bytes: limit("retained_bytes", config.retainedByteCap),
    },
    logging: {
      destinations: { value: logging, source: loggingSource },
      // Nothing is retained when nothing is written; otherwise only the
      // operator can say for how long, and "unset" is not "none".
      retention:
        logging === "off"
          ? { value: "none", source: loggingSource }
          : declared(logRetention),
    },
    operator: {
      name: declared(operator.name),
      abuse: declared(operator.abuse),
      notes: declared(operator.notes),
    },
  };
}

const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (value) => String(value).replace(/[&<>"']/g, (c) => ESCAPES[c]);

function shown(entry, html) {
  if (entry.value === "unset") return "<b>unset</b>";
  const value = html ? esc(entry.value) : String(entry.value);
  return entry.source === "default" ? `${value} <span class="default">(default)</span>` : value;
}

function list(entries, html) {
  if (entries === null) return "<b>any public host on an allowed port — an open proxy</b>";
  if (entries.length === 0) return "<b>none</b>";
  return html ? entries.map(esc).join("<br>") : entries.join(", ");
}

// The browser rendering: the same fields as the JSON, plus prose. No script and
// no external asset, so the page works from any viewer.
export function renderHtml(card) {
  const row = (name, value) => `<tr><th>${esc(name)}</th><td>${value}</td></tr>`;
  const tcp = card.ports.tcp;
  const udp = card.ports.udp;
  const logging = card.logging.destinations.value === "on";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Policy card — ${esc(card.relay.software)} ${esc(card.relay.version)}</title>
<style>
:root { color-scheme: light dark; }
body { font: 16px/1.5 system-ui, sans-serif; max-width: 46rem; margin: 2rem auto; padding: 0 1rem; }
h1 { font-size: 1.4rem; margin-bottom: 0.2rem; }
p.lede { color: #666; margin-top: 0; }
table { border-collapse: collapse; width: 100%; margin: 1rem 0; }
th, td { text-align: left; vertical-align: top; padding: 0.35rem 0.6rem; border-top: 1px solid #9993; }
th { width: 38%; font-weight: 600; }
.default { color: #777; font-size: 0.9em; }
h2 { font-size: 1.05rem; margin-top: 1.8rem; }
footer { color: #666; font-size: 0.9rem; margin-top: 2rem; border-top: 1px solid #9993; padding-top: 1rem; }
</style>
</head>
<body>
<h1>Policy card</h1>
<p class="lede">${esc(card.relay.software)} ${esc(card.relay.version)}, built from <code>${esc(card.relay.commit)}</code>. Generated from this relay's configuration; it holds nothing about any connection.</p>

<h2>What it serves</h2>
<table>
${row("TCP ports", tcp.policy === "any" ? "<b>any port</b>" : list(tcp.allowed.map(String), true))}
${row("UDP ports", udp.policy === "off" ? "off — this build carries no UDP" : udp.policy === "any" ? "<b>any port</b>" : list(udp.allowed.map(String), true))}
${row("Destination names", card.hosts.policy === "open" ? "<b>open proxy</b> — any public host on an allowed port" : list(card.hosts.allow, true))}
${row("Refused names", list(card.hosts.deny, true))}
${row("Private ranges", card.private_ranges.policy)}
</table>

<h2>Limits</h2>
<table>
${row("Connections per source address", shown(card.limits.connections_per_ip, true))}
${row("Carriers per session", shown(card.limits.carriers_per_session, true))}
${row("Streams per carrier", shown(card.limits.streams_per_carrier, true))}
${row("Stream window", `${shown(card.limits.stream_window_bytes, true)} bytes`)}
${row("Session window", `${shown(card.limits.session_window_bytes, true)} bytes`)}
${row("Session byte quota", card.limits.session_byte_limit.value === "off" ? "<b>off</b>" : `${shown(card.limits.session_byte_limit, true)} bytes`)}
</table>

<h2>Datagrams</h2>
<table>
${row("UDP associations", card.datagrams.policy === "off" ? "off — this build carries no UDP" : "on")}
</table>

<h2>What a resume keeps</h2>
<table>
${row("Session grace", `${shown(card.retention.session_grace_ms, true)} ms`)}
${row("Retained streams", shown(card.retention.retained_streams, true))}
${row("Retained bytes", `${shown(card.retention.retained_bytes, true)} bytes`)}
</table>

<h2>Logging</h2>
<table>
${row("Refused destinations", logging ? "<b>on</b> — the name, port and refusing list, to stderr" : "<b>off</b> — nothing is written")}
${row("Retention", shown(card.logging.retention, true))}
</table>

<h2>Operator</h2>
<table>
${row("Name", shown(card.operator.name, true))}
${row("Abuse", shown(card.operator.abuse, true))}
${row("Notes", shown(card.operator.notes, true))}
</table>

<footer>
Read-only and unauthenticated by design. "unset" means the operator has not
said; "off" means they chose nothing. The same document is at this path as JSON.
</footer>
</body>
</html>
`;
}

const HEADERS = {
  "cache-control": "no-store",
  "access-control-allow-origin": "*",
  "x-content-type-options": "nosniff",
};

function reply(res, status, head, type, body, extra = {}) {
  res.writeHead(status, { "content-type": type, ...HEADERS, ...extra });
  res.end(head ? undefined : body);
}

// `GET /policy`, and `HEAD`, on any other path and method nothing.
export function policyHandler(card) {
  const json = `${JSON.stringify(card, null, 2)}\n`;
  const html = renderHtml(card);
  return (req, res) => {
    const head = req.method === "HEAD";
    const path = (req.url ?? "/").split("?")[0];
    if (path !== "/policy") {
      reply(res, 404, head, "text/plain; charset=utf-8", "not found\n");
      return;
    }
    if (req.method !== "GET" && !head) {
      reply(res, 405, false, "text/plain; charset=utf-8", "method not allowed\n", {
        allow: "GET, HEAD",
      });
      return;
    }
    const accept = String(req.headers.accept ?? "");
    const wantsHtml = /\btext\/html\b/i.test(accept) && !/\bapplication\/json\b/i.test(accept);
    if (wantsHtml) reply(res, 200, head, "text/html; charset=utf-8", html);
    else reply(res, 200, head, "application/json; charset=utf-8", json);
  };
}

// Binds the card's own listener. A rejected promise is a startup failure: an
// operator who asked for a published policy must hear that it is not published.
export function startPolicyServer(card, { host = "127.0.0.1", port = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(policyHandler(card));
    server.requestTimeout = 5_000;
    server.headersTimeout = 5_000;
    server.keepAliveTimeout = 1_000;
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve(server);
    });
  });
}
