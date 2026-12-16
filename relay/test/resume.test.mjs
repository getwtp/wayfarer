// Draft 02 §7 and §8 from the Node relay's side: `RESUME`/`RESUMED`, the
// retained table behind them, and every case that has to fail closed.
//
// The client here is the same minimal WTP client the other relay tests use, so
// what is asserted is the wire a real peer would see. A carrier that "dies" is
// terminated without a close frame, which is what a resume is for.

import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import http from "node:http";
import * as P from "../src/protocol.mjs";
import { createRelay } from "../src/relay.mjs";
import { TestClient, startRelay } from "./client.mjs";

const RESUME_CAPS = [
  { id: P.CAPS.CARRIER, value: Buffer.from([1]) },
  { id: P.CAPS.SESSION_RESUME, value: Buffer.alloc(0) },
  { id: P.CAPS.STREAM_RESUME, value: Buffer.alloc(0) },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/// Everything a failed test must still shut down, so one assertion does not
/// leave the suite hanging on a listening socket.
const cleanup = [];
test.after(() => {
  for (const server of cleanup) {
    try {
      server.close();
    } catch {}
  }
});

const pattern = (size) =>
  Buffer.from(Array.from({ length: size }, (_, i) => (i * 131 + 7) & 0xff));

async function echoServer() {
  const server = net.createServer((socket) => {
    socket.on("error", () => {});
    socket.on("data", (d) => {
      if (!socket.destroyed) socket.write(d);
    });
    socket.on("end", () => socket.end());
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  cleanup.push(server);
  return { server, port: server.address().port };
}

async function harness(opts = {}) {
  const relay = createRelay({
    allowPorts: null,
    allowPrivate: true,
    sessionGraceMs: 5_000,
    ...opts,
  });
  const { server, port } = await startRelay(relay, http);
  cleanup.push(server);
  return { relay, server, port };
}

/// Attaches a carrier to a session that already has its version settled, so the
/// `HELLO` writes version-2 caps (§3.4), and returns the client.
const attach = (port, session) =>
  TestClient.connectV2(port, { session, caps: RESUME_CAPS });

/// Reads `total` echoed bytes from `client`, checking every byte against
/// `expected` from `from` onwards, granting credit as a real client would.
async function readEcho(client, id, from, total, expected, ms = 5000) {
  let at = from;
  while (at < total) {
    const f = await client.next(
      (x) => x.stream === id && (x.type === P.T.DATA || x.type === P.T.FIN),
      ms,
    );
    if (f.type === P.T.FIN) break;
    const want = expected.subarray(at, at + f.payload.length);
    assert.ok(f.payload.equals(want), `byte ${at}: echoed payload differs`);
    at += f.payload.length;
    client.grant(id, f.payload.length);
  }
  return at;
}

const writeAll = (client, id, bytes, from = 0) => {
  const max = client.serverHello?.maxFrame ?? P.DEFAULTS.maxFrame;
  for (let o = from; o < bytes.length; o += max) {
    client.send(P.dataFrame(id, bytes.subarray(o, Math.min(o + max, bytes.length))));
  }
};

test("a carrier that dies mid-transfer resumes byte-identically", async () => {
  const echo = await echoServer();
  const h = await harness();
  const payload = pattern(384 * 1024);
  const total = payload.length;

  const a = await attach(h.port, Buffer.alloc(0));
  const id = a.open("127.0.0.1", echo.port);
  const first = 128 * 1024;
  writeAll(a, id, payload.subarray(0, first));
  assert.equal(await readEcho(a, id, 0, first, payload), first, "the first leg is intact");

  // §7.5: the carrier dies with streams pinned to it.
  a.drop();
  await sleep(50);

  const b = await attach(h.port, a.token);
  b.resume([{ stream: id, recvOffset: first, sentOffset: first, flags: 0, code: 0 }]);
  const answer = await b.resumed();
  assert.equal(answer.length, 1, "the stream survives the carrier");
  assert.equal(answer[0].stream, id, "a resumed stream keeps its id (§8.5)");
  assert.equal(answer[0].recvOffset, first, "the relay received everything sent in order");
  assert.ok(answer[0].sentOffset >= first, "and reports what it sent");

  // §7.4: only bytes at or above the offsets both sides reported go out.
  writeAll(b, id, payload.subarray(0, first), answer[0].recvOffset);
  writeAll(b, id, payload, first);
  assert.equal(await readEcho(b, id, first, total, payload), total, "no gap and no duplicate");

  a.close();
  b.close();
  h.server.close();
  echo.server.close();
});

test("an offset the relay cannot have sent is a stream fault, not a session fault", async () => {
  const echo = await echoServer();
  const h = await harness();
  const payload = pattern(16 * 1024);

  const a = await attach(h.port, Buffer.alloc(0));
  const id = a.open("127.0.0.1", echo.port);
  writeAll(a, id, payload);
  assert.equal(await readEcho(a, id, 0, payload.length, payload), payload.length);
  a.drop();
  await sleep(50);

  const b = await attach(h.port, a.token);
  b.resume([{ stream: id, recvOffset: 1_000_000, sentOffset: payload.length, flags: 0, code: 0 }]);
  const reset = await b.next((f) => f.stream === id && f.type === P.T.RESET);
  assert.equal(P.decodeReset(reset.payload).code, P.CODE.PROTOCOL_VIOLATION);
  assert.match(P.decodeReset(reset.payload).reason, /sent/);
  const answer = await b.resumed();
  assert.equal(answer.length, 0, "a refused stream is absent from RESUMED");

  // The session survives: a new stream opens on the same carrier. Ids are the
  // session's (§8.5), so it continues above the one already spent.
  const next = b.open("127.0.0.1", echo.port, 3);
  b.write(next, Buffer.from("alive"));
  assert.equal((await b.collect(next, 5, 2000)).toString(), "alive");

  a.close();
  b.close();
  h.server.close();
  echo.server.close();
});

test("an offset below the replay buffer is INTERNAL, and the code says whose limit it is", async () => {
  const echo = await echoServer();
  const h = await harness();
  const payload = pattern(16 * 1024);

  const a = await attach(h.port, Buffer.alloc(0));
  const id = a.open("127.0.0.1", echo.port);
  writeAll(a, id, payload);
  assert.equal(await readEcho(a, id, 0, payload.length, payload), payload.length);
  // The client confirmed every byte, so the relay released them (§7.4).
  a.grant(id, payload.length);
  await sleep(50);
  a.drop();
  await sleep(50);

  const b = await attach(h.port, a.token);
  b.resume([{ stream: id, recvOffset: 0, sentOffset: payload.length, flags: 0, code: 0 }]);
  const reset = await b.next((f) => f.stream === id && f.type === P.T.RESET);
  assert.equal(P.decodeReset(reset.payload).code, P.CODE.INTERNAL);
  assert.equal((await b.resumed()).length, 0);

  a.close();
  b.close();
  h.server.close();
  echo.server.close();
});

test("a stream named twice in one RESUME is that stream's fault", async () => {
  const echo = await echoServer();
  const h = await harness();
  const a = await attach(h.port, Buffer.alloc(0));
  const id = a.open("127.0.0.1", echo.port);
  a.write(id, Buffer.from("x"));
  assert.equal((await a.collect(id, 1)).toString(), "x");
  a.drop();
  await sleep(50);

  const b = await attach(h.port, a.token);
  b.resume([
    { stream: id, recvOffset: 0, sentOffset: 0, flags: 0, code: 0 },
    { stream: id, recvOffset: 0, sentOffset: 0, flags: 0, code: 0 },
  ]);
  const reset = await b.next((f) => f.stream === id && f.type === P.T.RESET);
  assert.equal(P.decodeReset(reset.payload).code, P.CODE.PROTOCOL_VIOLATION);
  assert.equal((await b.resumed()).length, 0, "and it is not resumed");

  a.close();
  b.close();
  h.server.close();
  echo.server.close();
});

test("a second RESUME on one carrier ends the carrier", async () => {
  const echo = await echoServer();
  const h = await harness();
  const a = await attach(h.port, Buffer.alloc(0));
  a.resume([]);
  assert.deepEqual(await a.resumed(), []);
  a.resume([]);
  const error = await a.next((f) => f.type === P.T.ERROR);
  assert.equal(P.decodeError(error.payload).code, P.CODE.PROTOCOL_VIOLATION);
  a.close();
  h.server.close();
  echo.server.close();
});

test("a CONNECT before RESUMED is refused and the client may then resume", async () => {
  const echo = await echoServer();
  const h = await harness();
  const payload = pattern(32 * 1024);

  const a = await attach(h.port, Buffer.alloc(0));
  const id = a.open("127.0.0.1", echo.port);
  writeAll(a, id, payload);
  assert.equal(await readEcho(a, id, 0, payload.length, payload), payload.length);
  a.drop();
  await sleep(50);

  const b = await attach(h.port, a.token);
  const early = b.open("127.0.0.1", echo.port);
  const reset = await b.next((f) => f.stream === early && f.type === P.T.RESET);
  assert.equal(P.decodeReset(reset.payload).code, P.CODE.PROTOCOL_VIOLATION);
  assert.match(P.decodeReset(reset.payload).reason, /RESUME/);

  b.resume([{ stream: id, recvOffset: payload.length, sentOffset: payload.length, flags: 0, code: 0 }]);
  const answer = await b.resumed();
  assert.equal(answer.length, 1, "the retained stream was still there");

  a.close();
  b.close();
  h.server.close();
  echo.server.close();
});

test("a missing RESUME drops the retained streams and the carrier proceeds", async () => {
  const echo = await echoServer();
  const h = await harness();
  const payload = pattern(8 * 1024);

  const a = await attach(h.port, Buffer.alloc(0));
  const id = a.open("127.0.0.1", echo.port);
  writeAll(a, id, payload);
  assert.equal(await readEcho(a, id, 0, payload.length, payload), payload.length);
  a.drop();
  await sleep(50);

  const b = await attach(h.port, a.token);
  b.send(P.pingFrame(Buffer.from("alive")));
  await b.next((f) => f.type === P.T.PONG);
  // §7.1: the streams nothing claimed are gone, and an empty RESUME says so.
  b.resume([]);
  assert.deepEqual(await b.resumed(), []);

  const next = b.open("127.0.0.1", echo.port, 3);
  b.write(next, Buffer.from("fresh"));
  assert.equal((await b.collect(next, 5, 2000)).toString(), "fresh");

  a.close();
  b.close();
  h.server.close();
  echo.server.close();
});

test("a carrier still alive when its token is used is fenced, not drained", async () => {
  const echo = await echoServer();
  const h = await harness();
  const payload = pattern(96 * 1024);

  const a = await attach(h.port, Buffer.alloc(0));
  const id = a.open("127.0.0.1", echo.port);
  // No WINDOW grants: the relay has a window's worth outstanding when the new
  // carrier arrives, which is precisely the case fencing exists for.
  writeAll(a, id, payload);
  await sleep(50);

  const b = await attach(h.port, a.token);
  const closed = new Promise((r) => a.ws.once("close", r));
  b.resume([{ stream: id, recvOffset: 0, sentOffset: payload.length, flags: 0, code: 0 }]);
  const answer = await b.resumed();
  assert.equal(answer.length, 1);
  await closed;
  // §7.5: closed, never `GOAWAY`, whose implicit reset would kill the stream.
  assert.equal(a.endReason, null, "no GOAWAY or ERROR on the fenced carrier");
  assert.equal(await readEcho(b, id, 0, payload.length, payload), payload.length);

  a.close();
  b.close();
  h.server.close();
  echo.server.close();
});

test("a replayed token starts a fresh session and grants no old state", async () => {
  const echo = await echoServer();
  const h = await harness();

  const a = await attach(h.port, Buffer.alloc(0));
  const id = a.open("127.0.0.1", echo.port);
  a.write(id, Buffer.from("first"));
  assert.equal((await a.collect(id, 5)).toString(), "first");
  const token = a.token;
  a.drop();
  await sleep(50);

  // The first attach spends the token and rotates it (§8.4).
  const b = await attach(h.port, token);
  assert.ok(!b.token.equals(token), "the token rotates");
  // The replay is worth nothing: a well-formed answer, no old streams, no
  // oracle about replay versus expiry.
  const c = await attach(h.port, token);
  assert.equal(c.serverHello.version, P.VERSION_V2);
  assert.equal(c.token.length, 16, "a fresh session is issued its own token");
  c.resume([]);
  assert.deepEqual(await c.resumed(), [], "a replayed token resumes nothing");

  a.close();
  b.close();
  c.close();
  h.server.close();
  echo.server.close();
});

test("a token whose grace window lapsed starts a fresh session", async () => {
  const echo = await echoServer();
  const h = await harness({ sessionGraceMs: 100 });
  const a = await attach(h.port, Buffer.alloc(0));
  const id = a.open("127.0.0.1", echo.port);
  a.write(id, Buffer.from("gone"));
  assert.equal((await a.collect(id, 4)).toString(), "gone");
  const token = a.token;
  a.drop();
  await sleep(250);

  const b = await attach(h.port, token);
  b.resume([]);
  assert.deepEqual(await b.resumed(), [], "expiry is a fresh session, silently");
  assert.equal(b.serverHello.version, P.VERSION_V2);

  a.close();
  b.close();
  h.server.close();
  echo.server.close();
});

test("the retained table is bounded and the oldest stream goes first", async () => {
  const echo = await echoServer();
  const h = await harness({ retainedStreams: 1 });
  const a = await attach(h.port, Buffer.alloc(0));
  const first = a.open("127.0.0.1", echo.port);
  const second = a.open("127.0.0.1", echo.port);
  a.write(first, Buffer.from("one"));
  a.write(second, Buffer.from("two"));
  assert.equal((await a.collect(first, 3)).toString(), "one");
  assert.equal((await a.collect(second, 3)).toString(), "two");
  a.drop();
  await sleep(50);

  const b = await attach(h.port, a.token);
  b.resume([
    { stream: first, recvOffset: 0, sentOffset: 0, flags: 0, code: 0 },
    { stream: second, recvOffset: 0, sentOffset: 0, flags: 0, code: 0 },
  ]);
  const answer = await b.resumed();
  assert.deepEqual(
    answer.map((e) => e.stream),
    [second],
    "§8.4: the count budget evicted the oldest stream",
  );

  a.close();
  b.close();
  h.server.close();
  echo.server.close();
});

test("with stream-resume off, nothing is advertised and nothing is retained", async () => {
  const echo = await echoServer();
  const h = await harness({ streamResume: false });
  const a = await attach(h.port, Buffer.alloc(0));
  const caps = a.serverHello.caps.map((c) => c.id);
  assert.ok(caps.includes(P.CAPS.SESSION_RESUME), "session resume still works");
  assert.ok(!caps.includes(P.CAPS.STREAM_RESUME), "a feature this build does not serve is not offered");

  const id = a.open("127.0.0.1", echo.port);
  a.write(id, Buffer.from("lost"));
  assert.equal((await a.collect(id, 4)).toString(), "lost");
  a.drop();
  await sleep(50);

  const b = await attach(h.port, a.token);
  // The feature was not negotiated, so even the frame is a carrier fault.
  b.resume([]);
  const error = await b.next((f) => f.type === P.T.ERROR);
  assert.equal(P.decodeError(error.payload).code, P.CODE.PROTOCOL_VIOLATION);

  a.close();
  b.close();
  h.server.close();
  echo.server.close();
});
