// Draft 02 §2, §3 and §8 from the relay's side: version negotiation, the caps
// flag byte, and a session that spans several WebSocket carriers.
//
// The v1 client in client.mjs is the v1 peer throughout: anything asserted here
// about version 1 must also be what relay.test.mjs already sees.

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

async function harness(opts = {}) {
  const relay = createRelay({ allowPorts: null, allowPrivate: true, ...opts });
  const { server, port } = await startRelay(relay, http);
  return { relay, server, port };
}

const closeAll = async (...closers) => {
  for (const c of closers) {
    try {
      c.close?.();
    } catch {}
  }
};

const waitClosed = (client) =>
  client.closed ? Promise.resolve() : new Promise((r) => client.ws.once("close", r));

const WS_CARRIER_CAP = [{ id: P.CAPS.CARRIER, value: Buffer.from([1]) }];

// --- version selection (§2) ----------------------------------------------

test("v2 client: version 2 settles, caps are v2-encoded and a token is issued", async () => {
  const h = await harness();
  const client = await TestClient.connectV2(h.port);

  assert.equal(client.serverHello.version, 2);
  assert.equal(client.serverHello.session.length, 16, "a session-resume token is 16 bytes");
  assert.equal(client.serverHello.maxDatagram, 0, "no datagram carrier is built yet");

  const ids = client.serverHello.caps.map((c) => c.id);
  assert.ok(ids.includes(P.CAPS.CARRIER), "the relay advertises the ws carrier");
  assert.ok(ids.includes(P.CAPS.RESOLVE), "resolve stays advertised");
  assert.ok(ids.includes(P.CAPS.SESSION_RESUME), "a session outlives its carriers");
  assert.ok(!ids.includes(P.CAPS.STREAM_RESUME), "RESUME is not implemented, so not offered");

  // §3.4: the answer that settles 2 is written with v2 caps. Re-encoding those
  // caps as v2 must reproduce the wire exactly; as v1 it would not.
  const wire = P.decodeHelloHeader(Buffer.from(client.serverHelloHex, "hex"));
  assert.equal(P.encodeCaps(client.serverHello.caps, 2).toString("hex"), wire.caps.toString("hex"));

  client.close();
  h.server.close();
});

test("v1 client: version 1 settles, caps stay v1-encoded and no v2 frame is sent", async () => {
  const echo = await echoServer();
  const h = await harness();
  const client = await TestClient.connect(h.port, { version: 1 });

  assert.equal(client.serverHello.version, 1);
  assert.equal(client.serverHello.session.length, 0, "v1 is one connection, one session");

  // The v1 caps encoding has no flags byte (§3.1), so the v1 encoding is the
  // one that reproduces the wire; reading those bytes as v2 would garble them.
  const wire = P.decodeHelloHeader(Buffer.from(client.serverHelloHex, "hex"));
  assert.equal(P.encodeCaps(client.serverHello.caps, 1).toString("hex"), wire.caps.toString("hex"));

  // A downgraded session still carries bytes, and still refuses the two v1
  // reserved features per draft 01 §2.2 — without ever sending a v2 frame.
  const id = client.open("127.0.0.1", echo.port);
  client.write(id, Buffer.from("still here"));
  assert.equal((await client.collect(id, 10, 2000)).toString(), "still here");

  client.send(
    P.encodeFrame({
      type: P.T.CONNECT,
      stream: client.nextId++,
      payload: P.connectPayload({ proto: 2, host: "127.0.0.1", port: echo.port }),
    }),
  );
  client.send(P.encodeFrame({ type: P.T.DATAGRAM, stream: id, payload: Buffer.from("x") }));
  const resets = [];
  for (let i = 0; i < 2; i++) {
    resets.push(await client.next((f) => f.type === P.T.RESET, 2000));
  }
  for (const reset of resets) {
    assert.equal(P.decodeReset(reset.payload).code, P.CODE.BLOCKED_BY_POLICY);
  }

  const v2Only = [P.T.RESUME, P.T.RESUMED];
  assert.deepEqual(
    [...client.seen].filter((t) => v2Only.includes(t)),
    [],
    `a downgraded session sent ${[...client.seen].join(",")}`,
  );
  assert.ok(!client.seen.has(P.T.DATAGRAM), "the relay never sends a datagram on ws");
  assert.ok(!client.closed, "the refusals keep the connection alive");

  client.close();
  h.server.close();
  echo.server.close();
});

test("a v1 HELLO cannot carry a session token", async () => {
  const h = await harness();
  const client = await TestClient.open(h.port, {
    version: 1,
    session: Buffer.alloc(16, 9),
  });
  const err = await client.next((f) => f.type === P.T.ERROR, 2000);
  assert.equal(P.decodeError(err.payload).code, P.CODE.PROTOCOL_VIOLATION);
  await waitClosed(client);
  h.server.close();
});

// --- capabilities (§3) ---------------------------------------------------

test("a v2 carrier must advertise the transport it arrives on", async () => {
  const h = await harness();
  const client = await TestClient.open(h.port, { version: P.VERSION_V2, caps: [] });
  const err = await client.next((f) => f.type === P.T.ERROR, 2000);
  assert.equal(P.decodeError(err.payload).code, P.CODE.PROTOCOL_VIOLATION);
  await waitClosed(client);
  h.server.close();
});

test("an unknown capability marked required fails the carrier, not the session", async () => {
  const echo = await echoServer();
  const h = await harness();
  const a = await TestClient.connectV2(h.port);
  const id = a.open("127.0.0.1", echo.port);
  a.write(id, Buffer.from("alive"));

  const b = await TestClient.open(h.port, {
    version: P.VERSION_V2,
    session: a.token,
    capsVersion: P.VERSION_V2,
    caps: [...WS_CARRIER_CAP, { id: 0x7f, required: true, value: Buffer.alloc(0) }],
  });
  const err = await b.next((f) => f.type === P.T.ERROR, 2000);
  const { code, reason } = P.decodeError(err.payload);
  assert.equal(code, P.CODE.NO_COMMON_CAPABILITY, "§3.3 makes this fatal to the connection");
  assert.match(reason, /7f/, "the reason names the unknown id");

  assert.equal((await a.collect(id, 5, 2000)).toString(), "alive", "the session survives");

  a.close();
  b.close();
  h.server.close();
  echo.server.close();
});

test("an unknown optional capability is ignored", async () => {
  const echo = await echoServer();
  const h = await harness();
  const a = await TestClient.connectV2(h.port);
  const b = await TestClient.connectV2(h.port, {
    session: a.token,
    capsVersion: P.VERSION_V2,
    caps: [...WS_CARRIER_CAP, { id: 0x7e, required: false, value: Buffer.from([1, 2]) }],
  });
  assert.equal(b.serverHello.version, 2);
  const id = b.open("127.0.0.1", echo.port);
  b.write(id, Buffer.from("optional"));
  assert.equal((await b.collect(id, 8, 2000)).toString(), "optional");

  a.close();
  b.close();
  h.server.close();
  echo.server.close();
});

test("a carrier whose session capabilities differ is refused; the session lives on", async () => {
  const echo = await echoServer();
  const h = await harness();
  const a = await TestClient.connectV2(h.port);
  const id = a.open("127.0.0.1", echo.port);
  a.write(id, Buffer.from("intact"));

  const b = await TestClient.open(h.port, {
    version: P.VERSION_V2,
    session: a.token,
    capsVersion: P.VERSION_V2,
    // `priority` is session-scoped, and the first carrier did not say 1.
    caps: [...WS_CARRIER_CAP, { id: P.CAPS.PRIORITY, value: Buffer.from([1]) }],
  });
  const err = await b.next((f) => f.type === P.T.ERROR, 2000);
  assert.equal(P.decodeError(err.payload).code, P.CODE.PROTOCOL_VIOLATION);

  assert.equal((await a.collect(id, 6, 2000)).toString(), "intact", "the session is untouched");

  a.close();
  b.close();
  h.server.close();
  echo.server.close();
});

test("a RESUME without stream-resume is a protocol violation on a v2 carrier", async () => {
  const h = await harness();
  const client = await TestClient.connectV2(h.port);
  client.send(P.resumeFrame([]));
  const err = await client.next((f) => f.type === P.T.ERROR, 2000);
  assert.equal(P.decodeError(err.payload).code, P.CODE.PROTOCOL_VIOLATION);
  await waitClosed(client);
  h.server.close();
});

// --- session and carriers (§8) -------------------------------------------

test("a second carrier attaches with the token and the token rotates", async () => {
  const echo = await echoServer();
  const h = await harness();
  const a = await TestClient.connectV2(h.port);
  const first = a.token;
  const id = a.open("127.0.0.1", echo.port);
  a.write(id, Buffer.from("one"));
  await a.collect(id, 3, 2000);

  const b = await TestClient.connectV2(h.port, { session: first });
  assert.equal(b.serverHello.version, 2);
  assert.notEqual(b.token.toString("hex"), first.toString("hex"), "§8.4 rotates on every HELLO");

  // The consumed token is worth nothing: presenting it starts a fresh session,
  // where stream id 1 is free again.
  const c = await TestClient.connectV2(h.port, { session: first });
  const fresh = c.open("127.0.0.1", echo.port);
  c.write(fresh, Buffer.from("fresh"));
  assert.equal((await c.collect(fresh, 5, 2000)).toString(), "fresh");

  a.close();
  b.close();
  c.close();
  h.server.close();
  echo.server.close();
});

test("stream ids are session-wide: a spent id on a second carrier is INVALID_STREAM", async () => {
  const echo = await echoServer();
  const h = await harness();
  const a = await TestClient.connectV2(h.port);
  const b = await TestClient.connectV2(h.port, { session: a.token });
  a.open("127.0.0.1", echo.port); // id 1

  b.send(
    P.encodeFrame({
      type: P.T.CONNECT,
      stream: 1,
      payload: P.connectPayload({ host: "127.0.0.1", port: echo.port }),
    }),
  );
  const err = await b.next((f) => f.type === P.T.ERROR, 2000);
  assert.equal(P.decodeError(err.payload).code, P.CODE.INVALID_STREAM);

  a.close();
  b.close();
  h.server.close();
  echo.server.close();
});

test("a stream pinned to one carrier is reset when another carrier touches it", async () => {
  const echo = await echoServer();
  const h = await harness();
  const a = await TestClient.connectV2(h.port);
  const b = await TestClient.connectV2(h.port, { session: a.token });

  const id = a.open("127.0.0.1", echo.port);
  a.write(id, Buffer.from("mine"));
  assert.equal((await a.collect(id, 4, 2000)).toString(), "mine");

  b.send(P.dataFrame(id, Buffer.from("not yours")));
  const reset = await a.next((f) => f.stream === id && f.type === P.T.RESET, 2000);
  const { code, reason } = P.decodeReset(reset.payload);
  assert.equal(code, P.CODE.PROTOCOL_VIOLATION);
  assert.match(reason, /carrier/);

  // §8.3: the session survives, and both carriers still serve new streams.
  // Ids are the session's (§8.5), so both carriers continue one sequence.
  const second = b.open("127.0.0.1", echo.port, 2);
  b.write(second, Buffer.from("b lives"));
  assert.equal((await b.collect(second, 7, 2000)).toString(), "b lives");
  const third = a.open("127.0.0.1", echo.port, 3);
  a.write(third, Buffer.from("a lives"));
  assert.equal((await a.collect(third, 7, 2000)).toString(), "a lives");

  a.close();
  b.close();
  h.server.close();
  echo.server.close();
});

test("a WINDOW on the wrong carrier is refused like any other stream frame", async () => {
  const echo = await echoServer();
  const h = await harness();
  const a = await TestClient.connectV2(h.port);
  const b = await TestClient.connectV2(h.port, { session: a.token });
  const id = a.open("127.0.0.1", echo.port);

  b.send(P.windowFrame(id, 1024));
  const reset = await a.next((f) => f.stream === id && f.type === P.T.RESET, 2000);
  assert.equal(P.decodeReset(reset.payload).code, P.CODE.PROTOCOL_VIOLATION);

  a.close();
  b.close();
  h.server.close();
  echo.server.close();
});

test("policy still applies on whichever carrier the stream arrived on", async () => {
  const echo = await echoServer();
  const h = await harness({ allowPorts: null, allowPrivate: false });
  const a = await TestClient.connectV2(h.port);
  const b = await TestClient.connectV2(h.port, { session: a.token });

  const id = b.open("127.0.0.1", echo.port);
  const reset = await b.next((f) => f.stream === id && f.type === P.T.RESET, 2000);
  assert.equal(P.decodeReset(reset.payload).code, P.CODE.BLOCKED_BY_POLICY);

  a.close();
  b.close();
  h.server.close();
  echo.server.close();
});

test("GOAWAY drains only the carrier it arrives on", async () => {
  const echo = await echoServer();
  const h = await harness();
  const a = await TestClient.connectV2(h.port);
  const b = await TestClient.connectV2(h.port, { session: a.token });

  a.send(P.goawayFrame(0, P.CODE.THROTTLED, "bye"));
  const frame = await a.next((f) => f.type === P.T.GOAWAY, 2000);
  assert.equal(P.decodeGoaway(frame.payload).code, P.CODE.PROTOCOL_VIOLATION);
  await waitClosed(a);

  const id = b.open("127.0.0.1", echo.port);
  b.write(id, Buffer.from("still carried"));
  assert.equal((await b.collect(id, 13, 2000)).toString(), "still carried");

  b.close();
  h.server.close();
  echo.server.close();
});

test("the carrier cap per session is policy, and refusing one leaves the session alive", async () => {
  const echo = await echoServer();
  const h = await harness({ maxCarriersPerSession: 1 });
  const a = await TestClient.connectV2(h.port);
  const id = a.open("127.0.0.1", echo.port);
  a.write(id, Buffer.from("kept"));

  const b = await TestClient.open(h.port, {
    version: P.VERSION_V2,
    session: a.token,
    capsVersion: P.VERSION_V2,
    caps: WS_CARRIER_CAP,
  });
  const err = await b.next((f) => f.type === P.T.ERROR, 2000);
  assert.equal(P.decodeError(err.payload).code, P.CODE.BLOCKED_BY_POLICY);
  assert.equal((await a.collect(id, 4, 2000)).toString(), "kept");

  a.close();
  b.close();
  h.server.close();
  echo.server.close();
});

test("a session outlives its last carrier for the grace window, keeping its id space", async () => {
  const echo = await echoServer();
  const h = await harness({ sessionGraceMs: 5000 });
  const a = await TestClient.connectV2(h.port);
  const token = a.token;
  a.open("127.0.0.1", echo.port); // id 1, and its stream dies with the carrier
  a.close();
  await waitClosed(a);

  await new Promise((r) => setTimeout(r, 50));
  const b = await TestClient.connectV2(h.port, { session: token });
  b.send(
    P.encodeFrame({
      type: P.T.CONNECT,
      stream: 1,
      payload: P.connectPayload({ host: "127.0.0.1", port: echo.port }),
    }),
  );
  const err = await b.next((f) => f.type === P.T.ERROR, 2000);
  assert.equal(P.decodeError(err.payload).code, P.CODE.INVALID_STREAM, "same session, id already spent");

  b.close();
  h.server.close();
  echo.server.close();
});

test("a stale token is not an error: it starts a fresh session", async () => {
  const echo = await echoServer();
  const h = await harness();
  const stale = Buffer.alloc(16, 3);
  const client = await TestClient.connectV2(h.port, { session: stale });
  assert.equal(client.serverHello.version, 2, "§8.4: no oracle about why the token did not work");
  const id = client.open("127.0.0.1", echo.port);
  client.write(id, Buffer.from("fresh start"));
  assert.equal((await client.collect(id, 11, 2000)).toString(), "fresh start");

  client.close();
  h.server.close();
  echo.server.close();
});
