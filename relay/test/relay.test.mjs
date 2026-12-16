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

test("a response bigger than the window arrives whole and FIN comes last", async () => {
  // The origin answers with everything at once. When the response is larger
  // than the client's window the relay has to hold the tail until credit comes
  // back, and it may only send FIN once the tail is on the wire: FIN when the
  // origin ends truncates the body, and bytes after FIN are a protocol error.
  const body = Buffer.alloc(300_000);
  for (let i = 0; i < body.length; i++) body[i] = i % 251;
  const origin = net.createServer((socket) => {
    socket.once("data", () => socket.end(body));
  });
  await new Promise((r) => origin.listen(0, "127.0.0.1", r));
  const h = await harness();
  const client = await TestClient.connect(h.port, { initStreamWindow: 65_536 });
  const id = client.open("127.0.0.1", origin.address().port);
  client.write(id, Buffer.from("GET / HTTP/1.1\r\n\r\n"));

  const got = [];
  for (;;) {
    const frame = await client.next(
      (f) => f.stream === id && (f.type === P.T.DATA || f.type === P.T.FIN),
      3000,
    );
    if (frame.type === P.T.FIN) break;
    got.push(frame.payload);
    client.grant(id, frame.payload.length);
  }
  const received = Buffer.concat(got);
  assert.equal(received.length, body.length, `received ${received.length} of ${body.length} before FIN`);
  assert.ok(received.equals(body), "body differs from what the origin sent");

  client.close();
  h.server.close();
  origin.close();
});

test("a paused origin resumes once its queue drains", async () => {
  // A queue cap smaller than the response forces the relay to pause the origin
  // socket. Nothing resumes it automatically: the resume has to hang off the
  // queue draining, or the stream stalls for good.
  const body = Buffer.alloc(256 * 1024, 3);
  const origin = net.createServer((socket) => {
    socket.once("data", () => socket.end(body));
  });
  await new Promise((r) => origin.listen(0, "127.0.0.1", r));
  const h = await harness({ maxPendingBytes: 16 * 1024 });
  const client = await TestClient.connect(h.port, { initStreamWindow: 4096 });
  const id = client.open("127.0.0.1", origin.address().port);
  client.write(id, Buffer.from("GET / HTTP/1.1\r\n\r\n"));

  const got = [];
  for (;;) {
    const frame = await client.next(
      (f) => f.stream === id && (f.type === P.T.DATA || f.type === P.T.FIN),
      3000,
    );
    if (frame.type === P.T.FIN) break;
    got.push(frame.payload);
    if (got.length < 4) await new Promise((r) => setTimeout(r, 25));
    client.grant(id, frame.payload.length);
  }
  const received = Buffer.concat(got);
  assert.equal(received.length, body.length, `received ${received.length} of ${body.length}`);
  assert.ok(received.every((b) => b === 3), "body differs");

  client.close();
  h.server.close();
  origin.close();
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

test("a DATAGRAM in v1 is refused with RESET and the session survives", async () => {
  // Draft 01 §2.2 reserves the frame and forbids a v1 peer from sending it, and
  // §16 makes this exact rejection a required vector: RESET with
  // BLOCKED_BY_POLICY, the session still usable afterwards. Rejecting a reserved
  // feature must never cost the connection.
  const echo = await echoServer();
  const h = await harness();
  const client = await TestClient.connect(h.port);
  const id = client.open("127.0.0.1", echo.port);
  client.write(id, Buffer.from("before"));
  const first = await client.collect(id, 6, 2000);
  assert.equal(first.toString(), "before", "the stream carried bytes before the DATAGRAM");

  client.send(
    P.encodeFrame({
      type: P.T.DATAGRAM,
      stream: id,
      payload: Buffer.from([0, 0, 0x2a]),
    }),
  );
  const reset = await client.next((f) => f.stream === id && f.type === P.T.RESET, 2000);
  const { code } = P.decodeReset(reset.payload);
  assert.equal(code, P.CODE.BLOCKED_BY_POLICY, "0x0104 is the code the spec names");

  const other = client.open("127.0.0.1", echo.port);
  client.write(other, Buffer.from("after"));
  const second = await client.collect(other, 5, 2000);
  assert.equal(second.toString(), "after", "the session still carries a stream after the refusal");

  client.close();
  h.server.close();
  echo.server.close();
});

test("a frame over the negotiated max_frame is FRAME_TOO_LARGE and ends the session", async () => {
  // Draft 01 §3: a frame longer than the receiver's max_frame is a connection
  // error, not a stream one. The codec has a unit test for the length; this is
  // the relay answering with the code the spec names and closing afterwards.
  const h = await harness({ maxFrame: 1024 });
  const client = await TestClient.connect(h.port);
  assert.equal(client.serverHello.maxFrame, 1024);

  client.send(P.dataFrame(1, Buffer.alloc(2048)));
  const err = await client.next((f) => f.type === P.T.ERROR, 2000);
  assert.equal(P.decodeError(err.payload).code, P.CODE.FRAME_TOO_LARGE);

  if (!client.closed) await new Promise((resolve) => client.ws.once("close", resolve));
  assert.equal(client.closed, true, "the session is closed after the error");

  h.server.close();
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

// --- policy and limits ---------------------------------------------------

test("private destinations are blocked by default", async () => {
  const echo = await echoServer();
  const h = await harness({ allowPorts: null, allowPrivate: false });
  const client = await TestClient.connect(h.port);
  const id = client.open("127.0.0.1", echo.port);
  const reset = await client.next((f) => f.stream === id && f.type === P.T.RESET, 2000);
  const { code } = P.decodeReset(reset.payload);
  assert.equal(code, P.CODE.BLOCKED_BY_POLICY, "127.0.0.1 must be refused");
  client.close();
  h.server.close();
  echo.server.close();
});

test("a name that resolves to a private address is blocked too", async () => {
  const echo = await echoServer();
  const h = await harness({ allowPorts: null, allowPrivate: false });
  const client = await TestClient.connect(h.port);
  const id = client.open("localhost", echo.port);
  const reset = await client.next((f) => f.stream === id && f.type === P.T.RESET, 2000);
  const { code } = P.decodeReset(reset.payload);
  assert.equal(code, P.CODE.BLOCKED_BY_POLICY, "the check must run on the resolved address");
  client.close();
  h.server.close();
  echo.server.close();
});

test("an IPv4-mapped IPv6 destination is refused as the IPv4 address it carries", async () => {
  const echo = await echoServer();
  const h = await harness({ allowPorts: null, allowPrivate: false });
  const client = await TestClient.connect(h.port);
  const forms = ["::ffff:127.0.0.1", "::ffff:7f00:1", "0:0:0:0:0:ffff:127.0.0.1", "::127.0.0.1"];
  for (const host of forms) {
    const id = client.open(host, echo.port);
    const reset = await client.next((f) => f.stream === id && f.type === P.T.RESET, 2000);
    assert.equal(
      P.decodeReset(reset.payload).code,
      P.CODE.BLOCKED_BY_POLICY,
      `${host} must be refused as loopback`,
    );
  }
  client.close();
  h.server.close();
  echo.server.close();
});

test("reserved IPv4 destinations are refused", async () => {
  const echo = await echoServer();
  const h = await harness({ allowPorts: null, allowPrivate: false });
  const client = await TestClient.connect(h.port);
  for (const host of [
    "0.0.0.0",
    "10.1.2.3",
    "100.64.0.1",
    "127.0.0.2",
    "169.254.169.254",
    "172.16.0.1",
    "192.0.2.1",
    "192.168.1.1",
    "198.18.0.1",
    "224.0.0.1",
    "255.255.255.255",
  ]) {
    const id = client.open(host, echo.port);
    const reset = await client.next((f) => f.stream === id && f.type === P.T.RESET, 2000);
    assert.equal(P.decodeReset(reset.payload).code, P.CODE.BLOCKED_BY_POLICY, `${host} must be refused`);
  }
  client.close();
  h.server.close();
  echo.server.close();
});

test("reserved IPv6 destinations are refused", async () => {
  const echo = await echoServer();
  const h = await harness({ allowPorts: null, allowPrivate: false });
  const client = await TestClient.connect(h.port);
  for (const host of [
    "::",
    "::1",
    "100::1",
    "2001:db8::1",
    "fc00::1",
    "fd00::1",
    "fe80::1",
    "ff02::1",
    "64:ff9b::7f00:1",
  ]) {
    const id = client.open(host, echo.port);
    const reset = await client.next((f) => f.stream === id && f.type === P.T.RESET, 2000);
    assert.equal(P.decodeReset(reset.payload).code, P.CODE.BLOCKED_BY_POLICY, `${host} must be refused`);
  }
  client.close();
  h.server.close();
  echo.server.close();
});

test("a rejected CONNECT still consumes its stream id", async () => {
  let accepted = 0;
  const origin = net.createServer((socket) => {
    accepted++;
    socket.on("data", (d) => socket.write(d));
    socket.on("error", () => {});
  });
  await new Promise((r) => origin.listen(0, "127.0.0.1", r));
  const originPort = origin.address().port;

  const h = await harness({ allowPorts: [originPort] });
  const client = await TestClient.connect(h.port);

  const id = client.open("127.0.0.1", 9);
  const reset = await client.next((f) => f.stream === id && f.type === P.T.RESET, 2000);
  assert.equal(P.decodeReset(reset.payload).code, P.CODE.BLOCKED_BY_POLICY, "port 9 is not allowed");

  client.send(
    P.encodeFrame({
      type: P.T.CONNECT,
      stream: id,
      payload: P.connectPayload({ host: "127.0.0.1", port: originPort }),
    }),
  );
  const err = await client.next((f) => f.type === P.T.ERROR, 2000);
  assert.equal(P.decodeError(err.payload).code, P.CODE.INVALID_STREAM, "a spent id cannot be opened again");
  assert.equal(accepted, 0, "the relay must not dial for a reused stream id");

  client.close();
  h.server.close();
  origin.close();
});

test("frames coalesced into one message are all handled", async () => {
  const echo = await echoServer();
  const h = await harness();
  const client = await TestClient.connect(h.port);
  const id = client.open("127.0.0.1", echo.port);

  const parts = Array.from({ length: 40 }, (_, i) => `chunk-${i};`);
  const frames = parts.map((p) => P.dataFrame(id, Buffer.from(p)));
  client.send(Buffer.concat(frames));

  const expected = parts.join("");
  const back = await client.collect(id, expected.length, 3000);
  assert.equal(back.toString(), expected);

  client.close();
  h.server.close();
  echo.server.close();
});

test("the queue for a slow client stays bounded", async () => {
  const big = Buffer.alloc(2 * 1024 * 1024, 7);
  const sockets = new Set();
  const origin = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    socket.on("data", () => socket.write(big));
  });
  await new Promise((r) => origin.listen(0, "127.0.0.1", r));

  const h = await harness({ maxPendingBytes: 64 * 1024 });
  // A one-byte window means the relay can barely send anything, so without a
  // cap it would hold the origin's megabyte in memory.
  const client = await TestClient.connect(h.port, { initStreamWindow: 1 });
  const id = client.open("127.0.0.1", origin.address().port);
  client.write(id, Buffer.from("go"));

  await new Promise((r) => setTimeout(r, 250));
  const stats = h.relay.stats();
  assert.ok(stats.pendingBytes <= 128 * 1024, `queue grew to ${stats.pendingBytes} bytes`);

  client.close();
  h.server.close();
  for (const s of sockets) s.destroy();
  origin.close();
});

test("a stalled stream does not slow the others", async () => {
  // An origin that accepts and never reads. Its receive buffer fills, the
  // relay's queue for that stream hits the cap, and it stops earning credit:
  // the stream is stalled on purpose while the session carries on.
  const holes = [];
  const blackhole = net.createServer((socket) => {
    holes.push(socket);
    socket.pause();
  });
  await new Promise((r) => blackhole.listen(0, "127.0.0.1", r));
  const echo = await echoServer();
  const h = await harness();
  const client = await TestClient.connect(h.port);
  const stalled = client.open("127.0.0.1", blackhole.address().port);
  const live = client.open("127.0.0.1", echo.port);

  const CHUNK = 65536;
  let credit = client.serverHello.initStreamWindow;
  let lastGrant = Date.now();
  let pushed = 0;
  const drain = () => {
    for (let i = client.frames.length - 1; i >= 0; i--) {
      const f = client.frames[i];
      if (f.type === P.T.WINDOW && f.stream === stalled) {
        client.frames.splice(i, 1);
        credit += P.decodeWindow(f.payload);
        lastGrant = Date.now();
      }
    }
  };
  const pump = setInterval(() => {
    drain();
    while (credit >= CHUNK) {
      client.write(stalled, Buffer.alloc(CHUNK, 7));
      credit -= CHUNK;
      pushed += CHUNK;
    }
  }, 5);

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline && (credit >= CHUNK || Date.now() - lastGrant < 400)) {
    await new Promise((r) => setTimeout(r, 20));
  }
  drain();
  assert.ok(
    credit < CHUNK && pushed >= (client.serverHello.initStreamWindow ?? 0),
    `stalled stream did not stall: pushed ${pushed}, credit left ${credit}`,
  );

  const started = Date.now();
  for (let i = 0; i < 20; i++) {
    const payload = Buffer.alloc(4096, i);
    client.write(live, payload);
    const back = await client.collect(live, payload.length, 2000);
    assert.ok(back.equals(payload), `round trip ${i} was corrupted`);
  }
  const elapsed = Date.now() - started;

  const stats = h.relay.stats();
  assert.ok(
    stats.pendingBytes <= 4 * 1024 * 1024 + 8 * 1024 * 1024,
    `relay queued ${stats.pendingBytes} bytes for a stuck origin`,
  );
  assert.ok(elapsed < 2000, `20 round trips on the healthy stream took ${elapsed} ms`);

  clearInterval(pump);
  for (const s of holes) s.destroy();
  client.close();
  blackhole.close();
  echo.server.close();
  h.server.close();
});

test("an idle session is ended with GOAWAY and THROTTLED", async () => {
  const h = await harness({ idleTimeoutMs: 150 });
  const client = await TestClient.connect(h.port);
  const frame = await client.next((f) => f.type === P.T.GOAWAY, 3000);
  const goaway = P.decodeGoaway(frame.payload);
  assert.equal(frame.stream, 0);
  assert.equal(goaway.code, P.CODE.THROTTLED);
  assert.equal(goaway.reason, "idle timeout");
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(client.closed, "the relay closes the carrier after GOAWAY");
  h.server.close();
});

test("a GOAWAY from the client closes the session with GOAWAY", async () => {
  const h = await harness();
  const client = await TestClient.connect(h.port);
  client.send(P.goawayFrame(0, P.CODE.THROTTLED, "bye"));
  const frame = await client.next((f) => f.type === P.T.GOAWAY, 3000);
  const goaway = P.decodeGoaway(frame.payload);
  assert.equal(goaway.code, P.CODE.PROTOCOL_VIOLATION);
  h.server.close();
});

test("a session byte quota ends the session with THROTTLED", async () => {
  const echo = await echoServer();
  const h = await harness({ sessionByteLimit: 1024 });
  const client = await TestClient.connect(h.port);
  const id = client.open("127.0.0.1", echo.port);
  client.write(id, Buffer.alloc(4096, 1));
  const err = await client.next((f) => f.type === P.T.ERROR, 2000);
  const { code } = P.decodeError(err.payload);
  assert.equal(code, P.CODE.THROTTLED);
  client.close();
  h.server.close();
  echo.server.close();
});
