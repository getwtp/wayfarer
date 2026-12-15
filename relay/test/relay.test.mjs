import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import http from "node:http";
import * as P from "../src/protocol.mjs";
import { createRelay } from "../src/relay.mjs";
import { TestClient, startRelay } from "./client.mjs";

async function echoServer() {
  const server = net.createServer((socket) => {
    socket.on("data", (d) => socket.write(d));
    socket.on("end", () => socket.end());
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, port: server.address().port };
}

async function harness(relayOpts = {}) {
  const relay = createRelay({ allowPorts: null, allowPrivate: true, ...relayOpts });
  const { server, port } = await startRelay(relay, http);
  return { relay, server, port };
}

test("handshake returns a server HELLO with the client's limits honoured", async () => {
  const echo = await echoServer();
  const h = await harness();
  const client = await TestClient.connect(h.port);
  assert.equal(client.serverHello.version, 1);
  assert.ok(client.serverHello.maxStreams > 0);
  client.close();
  h.server.close();
  echo.server.close();
});

test("relay forwards a payload byte-for-byte and closes both directions", async () => {
  const echo = await echoServer();
  const h = await harness();
  const client = await TestClient.connect(h.port);
  const id = client.open("127.0.0.1", echo.port);

  const payload = Buffer.alloc(100_000);
  for (let i = 0; i < payload.length; i++) payload[i] = i % 251;
  client.write(id, payload);

  const back = await client.collect(id, payload.length, 5000);
  assert.equal(back.length, payload.length);
  assert.ok(back.equals(payload), "echoed bytes must be identical");

  client.fin(id);
  const fin = await client.next((f) => f.stream === id && f.type === P.T.FIN, 3000);
  assert.equal(fin.type, P.T.FIN);

  client.close();
  h.server.close();
  echo.server.close();
});

test("server honours the client's stream window and resumes on WINDOW", async () => {
  const echo = await echoServer();
  const h = await harness();
  const client = await TestClient.connect(h.port, { initStreamWindow: 4 });
  const id = client.open("127.0.0.1", echo.port);

  client.write(id, Buffer.from("0123456789"));

  const first = await client.next((f) => f.stream === id && f.type === P.T.DATA);
  assert.equal(first.payload.length, 4, "cannot exceed the granted window");

  await assert.rejects(
    client.next((f) => f.stream === id && f.type === P.T.DATA, 300),
    /timeout/,
    "no further data until credit is granted",
  );

  client.grant(id, 6);
  const rest = await client.collect(id, 6, 2000);
  assert.equal(rest.toString(), "456789");

  client.close();
  h.server.close();
  echo.server.close();
});

test("a bad preface kills the connection with ERROR and no crash", async () => {
  const echo = await echoServer();
  const h = await harness();
  const client = await TestClient.connect(h.port);
  client.send(Buffer.from("NOPE/9\r\n"));
  const err = await client.next((f) => f.type === P.T.ERROR, 2000);
  const { code } = P.decodeError(err.payload);
  assert.equal(code, P.CODE.PROTOCOL_VIOLATION);
  client.close();
  h.server.close();
  echo.server.close();
});

test("udp is rejected in v1 rather than half-supported", async () => {
  const echo = await echoServer();
  const h = await harness();
  const client = await TestClient.connect(h.port);
  const id = 1;
  client.send(
    P.encodeFrame({
      type: P.T.CONNECT,
      stream: id,
      payload: P.connectPayload({ proto: 2, host: "127.0.0.1", port: echo.port }),
    }),
  );
  const reset = await client.next((f) => f.stream === id && f.type === P.T.RESET, 2000);
  const { code } = P.decodeReset(reset.payload);
  assert.equal(code, P.CODE.BLOCKED_BY_POLICY);
  client.close();
  h.server.close();
  echo.server.close();
});

test("RESOLVE returns addresses the client can then dial", async () => {
  const echo = await echoServer();
  const h = await harness();
  const client = await TestClient.connect(h.port);
  client.send(
    P.encodeFrame({
      type: P.T.RESOLVE,
      payload: P.resolvePayload({ id: 7, host: "localhost" }),
    }),
  );
  const res = await client.next((f) => f.type === P.T.RESOLVED, 2000);
  assert.equal(res.payload.readUInt32LE(0), 7);
  assert.equal(res.payload[4], 0, "status ok");
  assert.ok(res.payload[5] > 0, "at least one address");
  client.close();
  h.server.close();
  echo.server.close();
});
