// The destination-name policy (draft 02 §6.3, §13) in the reference relay:
// the same rules as posthouse's `src/host.rs`, asserted the same way — the
// refusal on the wire, with its code and the reason that names the list, and
// the echo of a real origin for an admission.

import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import http from "node:http";
import * as P from "../src/protocol.mjs";
import { createRelay } from "../src/relay.mjs";
import { HostPolicy, parseRule } from "../src/hosts.mjs";
import { TestClient, startRelay } from "./client.mjs";

async function echoServer() {
  const server = net.createServer((socket) => {
    socket.on("data", (d) => socket.write(d));
    socket.on("end", () => socket.end());
  });
  await new Promise((r) => server.listen(0, r));
  return { server, port: server.address().port };
}

async function harness(relayOpts = {}) {
  const relay = createRelay({ allowPorts: null, allowPrivate: true, ...relayOpts });
  const { server, port } = await startRelay(relay, http);
  return { relay, server, port };
}

/// A CONNECT the policy refuses: the code, the reason and a session that is
/// still there afterwards.
async function refused(h, host, echoPort) {
  const client = await TestClient.connect(h.port);
  const id = client.open(host, echoPort);
  const reset = await client.next((f) => f.stream === id && f.type === P.T.RESET);
  const { code, reason } = P.decodeReset(reset.payload);
  client.send(P.pingFrame(Buffer.from("alive")));
  await client.next((f) => f.type === P.T.PONG);
  client.close();
  return { code, reason };
}

/// A CONNECT the policy admits, proved by an echo.
async function admitted(h, host, echoPort) {
  const client = await TestClient.connect(h.port);
  const id = client.open(host, echoPort);
  client.write(id, Buffer.from("through"));
  const back = await client.collect(id, 7);
  assert.equal(back.toString(), "through", `${host} was refused instead of dialled`);
  client.close();
}

test("a suffix entry admits its own domain and nothing that ends with it", async () => {
  const echo = await echoServer();
  const h = await harness({ allowHosts: ["localhost"] });
  const boundary = new HostPolicy({ allow: ["example.com"] });
  assert.equal(boundary.judge("example.com"), null);
  assert.equal(boundary.judge("sub.example.com"), null);
  assert.equal(boundary.judge("notexample.com").reason, "host not in allow-hosts");

  const { code, reason } = await refused(h, "notlocalhost", echo.port);
  assert.equal(code, P.CODE.BLOCKED_BY_POLICY);
  assert.equal(reason, "host not in allow-hosts");
  await admitted(h, "localhost", echo.port);

  h.server.close();
  echo.server.close();
});

test("case and one trailing dot do not change the match", () => {
  const upper = new HostPolicy({ allow: ["Example.INValid."] });
  assert.equal(upper.judge("sub.example.invalid"), null);
  const plain = new HostPolicy({ allow: ["example.invalid"] });
  assert.equal(plain.judge("Sub.Example.INVALID."), null);
});

test("the denylist wins over the allowlist", () => {
  const both = new HostPolicy({ allow: ["example.invalid"], deny: ["secret.example.invalid"] });
  assert.equal(both.judge("secret.example.invalid").reason, "blocked by deny-hosts");
  assert.equal(both.judge("other.example.invalid"), null);
});

test("a wildcard entry admits subdomains and not the apex", () => {
  const sub = new HostPolicy({ allow: ["*.example.invalid"] });
  assert.equal(sub.judge("a.example.invalid"), null);
  assert.equal(sub.judge("example.invalid").reason, "host not in allow-hosts");
});

test("an address literal is refused when an allowlist is set, and passes without one", () => {
  assert.equal(new HostPolicy({ allow: ["example.invalid"] }).judge("127.0.0.1").reason, "host not in allow-hosts");
  assert.equal(new HostPolicy().judge("127.0.0.1"), null);
});

test("an empty allowlist is today's relay, and a denylist still bites", async () => {
  const echo = await echoServer();
  const h = await harness();
  await admitted(h, "localhost", echo.port);
  h.server.close();

  const blocked = await harness({ denyHosts: ["localhost"] });
  const { reason } = await refused(blocked, "localhost", echo.port);
  assert.equal(reason, "blocked by deny-hosts");
  blocked.server.close();
  echo.server.close();
});

test("a policy that cannot be read throws instead of narrowing the list", () => {
  for (const bad of ["", "  ", "*", "*.*", "example.*.com", "1.2.3.4", "::1", "a b", "..", "."]) {
    assert.throws(() => parseRule(bad), `--allow-hosts=${JSON.stringify(bad)} must not parse`);
    assert.throws(() => new HostPolicy({ deny: [bad] }));
  }
});
