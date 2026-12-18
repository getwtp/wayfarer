// The policy card (docs/design/009-policy-card.md): the schema, the endpoint,
// the unset/off distinction, and the two orders a flag and a policy file may
// take. Every assertion here is something the document promises a stranger.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildCard, parseDeclaration, startPolicyServer } from "../src/policy.mjs";
import { createRelay } from "../src/relay.mjs";
import { TestClient, startRelay } from "./client.mjs";

const RELAY = fileURLToPath(new URL("../src/relay.mjs", import.meta.url));

// The documented schema, asserted rather than described: exact key sets, the
// value/source pair everywhere, and the consistency rules the JSON Schema
// cannot state.
function assertCard(card) {
  const keys = (object, expected, where) => {
    assert.equal(
      Object.keys(object).sort().join(","),
      [...expected].sort().join(","),
      `${where} has the documented members`,
    );
  };
  const source = (value, where) =>
    assert.ok(
      value === "default" || value === "configured",
      `${where}.source is default or configured`,
    );
  const num = (entry, where) => {
    assert.equal(typeof entry.value, "number", `${where}.value is a number`);
    assert.ok(Number.isInteger(entry.value) && entry.value >= 0, `${where}.value is a u32`);
    source(entry.source, where);
  };
  const declared = (entry, where) => {
    assert.equal(typeof entry.value, "string", `${where}.value is a string`);
    assert.ok(entry.value.length > 0, `${where}.value is not empty`);
    assert.ok(
      entry.source === "configured" || entry.source === "unset",
      `${where}.source is configured or unset`,
    );
    if (entry.source === "unset") assert.equal(entry.value, "unset", `${where} reports unset`);
  };
  const portPolicy = (ports, where, policies) => {
    keys(ports, ["policy", "allowed", "source"], where);
    assert.ok(policies.includes(ports.policy), `${where}.policy is one of ${policies}`);
    if (ports.policy === "list") {
      assert.ok(Array.isArray(ports.allowed) && ports.allowed.length > 0, `${where} lists ports`);
      for (const port of ports.allowed) assert.ok(Number.isInteger(port), `${where} port is a u16`);
    } else {
      assert.equal(ports.allowed, null, `${where}.allowed is null when not a list`);
    }
    source(ports.source, where);
  };

  keys(
    card,
    ["schema", "relay", "ports", "hosts", "private_ranges", "limits", "datagrams", "retention", "logging", "operator"],
    "card",
  );
  assert.equal(card.schema, 1);

  keys(card.relay, ["software", "version", "commit"], "relay");
  assert.ok(card.relay.software.length > 0);
  assert.ok(card.relay.version.length > 0);
  assert.match(card.relay.commit, /^([0-9a-f]{40}|unset)$/);

  keys(card.ports, ["tcp", "udp"], "ports");
  portPolicy(card.ports.tcp, "ports.tcp", ["list", "any"]);
  portPolicy(card.ports.udp, "ports.udp", ["list", "any", "off"]);

  keys(card.hosts, ["policy", "allow", "deny", "source"], "hosts");
  assert.ok(card.hosts.policy === "allowlist" || card.hosts.policy === "open");
  if (card.hosts.policy === "open") assert.equal(card.hosts.allow, null);
  else assert.ok(Array.isArray(card.hosts.allow) && card.hosts.allow.length > 0);
  assert.ok(Array.isArray(card.hosts.deny));
  source(card.hosts.source, "hosts");

  keys(card.private_ranges, ["policy", "source"], "private_ranges");
  assert.ok(["refused", "allowed"].includes(card.private_ranges.policy));
  source(card.private_ranges.source, "private_ranges");

  keys(
    card.limits,
    ["connections_per_ip", "carriers_per_session", "streams_per_carrier", "stream_window_bytes", "session_window_bytes", "session_byte_limit"],
    "limits",
  );
  for (const field of ["connections_per_ip", "carriers_per_session", "streams_per_carrier", "stream_window_bytes", "session_window_bytes"]) {
    num(card.limits[field], `limits.${field}`);
  }
  if (card.limits.session_byte_limit.value === "off") {
    source(card.limits.session_byte_limit.source, "limits.session_byte_limit");
  } else {
    num(card.limits.session_byte_limit, "limits.session_byte_limit");
  }

  keys(card.datagrams, ["policy", "source", "limits"], "datagrams");
  assert.ok(["on", "off"].includes(card.datagrams.policy));
  source(card.datagrams.source, "datagrams");
  if (card.datagrams.policy === "off") assert.equal(card.datagrams.limits, null);
  else {
    keys(
      card.datagrams.limits,
      ["max_datagram_bytes", "associations_per_session", "in_rate_per_s", "in_burst", "session_rate_per_s", "session_burst", "out_rate_per_s", "out_burst", "idle_timeout_ms"],
      "datagrams.limits",
    );
    for (const field of Object.keys(card.datagrams.limits)) num(card.datagrams.limits[field], `datagrams.limits.${field}`);
  }

  keys(card.retention, ["session_grace_ms", "retained_streams", "retained_bytes"], "retention");
  for (const field of Object.keys(card.retention)) num(card.retention[field], `retention.${field}`);

  keys(card.logging, ["destinations", "retention"], "logging");
  assert.ok(["on", "off"].includes(card.logging.destinations.value));
  source(card.logging.destinations.source, "logging.destinations");
  declared(card.logging.retention, "logging.retention");
  if (card.logging.destinations.value === "off") {
    assert.equal(card.logging.retention.value, "none", "nothing is retained when nothing is written");
  }

  keys(card.operator, ["name", "abuse", "notes"], "operator");
  for (const field of Object.keys(card.operator)) declared(card.operator[field], `operator.${field}`);
}

function request(port, { path: route = "/policy", method = "GET", headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: route, method, headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () =>
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }),
      );
    });
    req.on("error", reject);
    req.end();
  });
}

function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function waitForCard(port, deadline = Date.now() + 10_000) {
  for (;;) {
    try {
      const res = await request(port);
      if (res.status === 200) return JSON.parse(res.body);
    } catch {
      // not listening yet
    }
    if (Date.now() > deadline) throw new Error(`policy card on :${port} never answered`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

function writePolicyFile(contents) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wayfarer-policy-"));
  const file = path.join(dir, "policy.json");
  fs.writeFileSync(file, JSON.stringify(contents));
  return file;
}

test("the card matches the documented schema, with defaults marked as defaults", () => {
  const relay = createRelay();
  const card = buildCard({ config: relay.config, sources: relay.sources });
  assertCard(card);
  assert.equal(card.relay.software, "wayfarer-relay");
  assert.equal(card.ports.tcp.policy, "list");
  assert.deepEqual(card.ports.tcp.allowed, [443, 80]);
  assert.equal(card.ports.tcp.source, "default");
  assert.equal(card.ports.udp.policy, "off");
  assert.equal(card.hosts.policy, "open");
  assert.equal(card.private_ranges.policy, "refused");
  assert.equal(card.datagrams.policy, "off");
  assert.equal(card.limits.session_byte_limit.value, "off");
  assert.equal(card.logging.destinations.value, "on");
});

test("a value the operator did not set is unset, never a fabricated default", () => {
  const relay = createRelay();
  const card = buildCard({ config: relay.config, sources: relay.sources });
  assert.deepEqual(card.operator, {
    name: { value: "unset", source: "unset" },
    abuse: { value: "unset", source: "unset" },
    notes: { value: "unset", source: "unset" },
  });
  assert.deepEqual(card.logging.retention, { value: "unset", source: "unset" });

  const off = buildCard({
    config: relay.config,
    sources: relay.sources,
    logging: "off",
    loggingSource: "configured",
  });
  assert.deepEqual(off.logging.retention, { value: "none", source: "configured" });
});

test("GET /policy is the JSON, a browser gets the same facts as HTML", async () => {
  const relay = createRelay({ allowPorts: [443], allowHosts: ["example.com"], denyHosts: ["evil.example"] });
  const card = buildCard({
    config: relay.config,
    sources: relay.sources,
    declaration: { operator: { name: "Example <Operator>", abuse: "abuse@example.com" } },
    logging: "on",
    loggingSource: "configured",
  });
  assertCard(card);
  const server = await startPolicyServer(card, { port: 0 });
  const { port } = server.address();
  try {
    const json = await request(port, { headers: { accept: "application/json" } });
    assert.equal(json.status, 200);
    assert.match(json.headers["content-type"], /application\/json/);
    assert.equal(json.headers["cache-control"], "no-store");
    assert.equal(json.headers["access-control-allow-origin"], "*");
    assert.deepEqual(JSON.parse(json.body), card);

    const html = await request(port, { headers: { accept: "text/html,application/xhtml+xml" } });
    assert.equal(html.status, 200);
    assert.match(html.headers["content-type"], /text\/html/);
    assert.match(html.body, /^<!doctype html>/);
    assert.match(html.body, /Example &lt;Operator&gt;/);
    assert.match(html.body, /abuse@example\.com/);
    assert.match(html.body, /example\.com/);
    assert.doesNotMatch(html.body, /<script/i);

    const head = await request(port, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(head.body, "");

    const post = await request(port, { method: "POST" });
    assert.equal(post.status, 405);
    assert.equal(post.headers.allow, "GET, HEAD");

    for (const route of ["/", "/stats", "/sessions", "/debug", "/connections", "/policy/extra"]) {
      const miss = await request(port, { path: route });
      assert.equal(miss.status, 404, `${route} serves nothing`);
    }
  } finally {
    server.close();
  }
});

test("a live connection does not change one byte of the card", async () => {
  const relay = createRelay({ allowPorts: null, allowPrivate: true });
  const h = await startRelay(relay, http);
  const card = buildCard({ config: relay.config, sources: relay.sources });
  const server = await startPolicyServer(card, { port: 0 });
  const { port } = server.address();
  try {
    const before = (await request(port)).body;
    const client = await TestClient.connect(h.port);
    await new Promise((r) => setTimeout(r, 50));
    const after = (await request(port)).body;
    client.close();
    assert.equal(after, before, "the card holds nothing about a connection");
    assert.doesNotMatch(after, new RegExp(`127\\.0\\.0\\.1|${h.port}`));
  } finally {
    server.close();
    h.server.close();
  }
});

test("a policy port that cannot bind is a startup failure, not a silent absence", async () => {
  const relay = createRelay();
  const card = buildCard({ config: relay.config, sources: relay.sources });
  const holder = net.createServer();
  await new Promise((resolve) => holder.listen(0, "127.0.0.1", resolve));
  const { port } = holder.address();
  try {
    await assert.rejects(startPolicyServer(card, { port }), /EADDRINUSE/);
  } finally {
    holder.close();
  }
});

test("the policy file's members are checked, and a typo stops the relay", () => {
  const parsed = parseDeclaration(
    JSON.stringify({
      operator: { name: "Example", abuse: "abuse@example.com" },
      logging: { destinations: "off", retention: "30 days" },
    }),
  );
  assert.equal(parsed.operator.abuse, "abuse@example.com");
  assert.throws(() => parseDeclaration('{"operatr":{}}'), /unknown key/);
  assert.throws(() => parseDeclaration('{"operator":{"abuse":42}}'), /non-empty string/);
  assert.throws(() => parseDeclaration('{"logging":{"destinations":"sometimes"}}'), /"on" or "off"/);
  assert.throws(() => parseDeclaration("not json"), /not JSON/);
});

test("the flag wins over the policy file whichever order they appear in", async () => {
  const file = writePolicyFile({
    operator: { name: "Policy File Operator", abuse: "abuse@file.example" },
    logging: { destinations: "off", retention: "7 days" },
  });
  const relayPort = await freePort();
  const policyPort = await freePort();

  // The file alone: logging is off, so its retention is none.
  const alone = spawn(process.execPath, [RELAY, String(relayPort), `--policy-port=${policyPort}`, `--policy-file=${file}`]);
  try {
    const card = await waitForCard(policyPort);
    assert.equal(card.logging.destinations.value, "off");
    assert.equal(card.logging.destinations.source, "configured");
    assert.equal(card.logging.retention.value, "none");
    assert.equal(card.operator.abuse.value, "abuse@file.example");
  } finally {
    alone.kill();
  }

  // The flag before the file, then after it: the flag is what the relay
  // enforces and what the card reports both ways.
  for (const order of ["before", "after"]) {
    const port = await freePort();
    const args = [RELAY, String(relayPort), `--policy-port=${port}`];
    const flag = ["--log-destinations=on"];
    if (order === "before") args.push(...flag, `--policy-file=${file}`);
    else args.push(`--policy-file=${file}`, ...flag);
    const child = spawn(process.execPath, args);
    try {
      const card = await waitForCard(port);
      assert.equal(card.logging.destinations.value, "on", `flag ${order} the file`);
      assert.equal(card.logging.destinations.source, "configured");
      assert.equal(card.logging.retention.value, "7 days");
      assert.equal(card.operator.name.value, "Policy File Operator");
    } finally {
      child.kill();
    }
  }
});
