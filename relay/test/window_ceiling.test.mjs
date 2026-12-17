// §7's ceiling is every window's: "if the sum of a window and its increments
// would exceed 2^31−1, the receiver MUST `RESET` the stream with
// `FLOW_CONTROL_ERROR`." The reference relay took whatever a `WINDOW` named —
// `sendWindow += increment` on a JavaScript number, which has no width to
// overflow — so one frame could widen a stream past the wire's maximum. These
// tests are the rule, in both directions: over the ceiling is a stream fault and
// the carrier keeps serving, exactly at it is credit.

import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import http from "node:http";
import * as P from "../src/protocol.mjs";
import { createRelay } from "../src/relay.mjs";
import { TestClient, startRelay } from "./client.mjs";

/// The largest increment a `WINDOW` can carry, which is also the frame that
/// used to take a 256 KiB stream to 4 GiB.
const PAST_THE_CEILING = 0xffffffff;

async function echoServer() {
  const server = net.createServer((socket) => {
    socket.on("data", (d) => socket.write(d));
    socket.on("end", () => socket.end());
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, port: server.address().port };
}

/// An origin that writes `body` the moment it is asked for anything.
async function bodyServer(body) {
  const server = net.createServer((socket) => {
    socket.once("data", () => socket.end(body));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, port: server.address().port };
}

async function harness(relayOpts = {}) {
  const relay = createRelay({ allowPorts: null, allowPrivate: true, ...relayOpts });
  const { server, port } = await startRelay(relay, http);
  return { relay, server, port };
}

/// Reads `want` bytes of a stream, granting each payload back as a client that
/// is reading does. Each grant returns the window to where it already was, so
/// the loop never asks for credit it has not spent.
async function drain(client, id, want) {
  const chunks = [];
  let got = 0;
  while (got < want) {
    const frame = await client.next(
      (f) => f.stream === id && (f.type === P.T.DATA || f.type === P.T.FIN),
      5000,
    );
    if (frame.type === P.T.FIN) break;
    chunks.push(frame.payload);
    got += frame.payload.length;
    client.grant(id, frame.payload.length);
  }
  return Buffer.concat(chunks);
}

test("a window past the ceiling resets that stream and nothing else", async () => {
  const echo = await echoServer();
  const h = await harness();
  const client = await TestClient.connect(h.port);

  const id = client.open("127.0.0.1", echo.port);
  client.write(id, Buffer.alloc(1024, 0x33));
  assert.equal((await drain(client, id, 1024)).length, 1024, "the stream flows before the grant");

  client.grant(id, PAST_THE_CEILING);
  const refusal = await client.next((f) => f.stream === id && f.type === P.T.RESET);
  assert.equal(
    P.decodeReset(refusal.payload).code,
    P.CODE.FLOW_CONTROL_ERROR,
    "a window past 2^31-1 is a flow-control error",
  );
  assert.ok(!client.seen.has(P.T.ERROR), "the carrier is not a casualty of one stream's grant");
  assert.equal(client.endReason, null, "no ERROR or GOAWAY closed the session");

  // The carrier and the session still serve: another stream on it echoes.
  const again = client.open("127.0.0.1", echo.port);
  client.write(again, Buffer.alloc(512, 0x44));
  const back = await drain(client, again, 512);
  assert.equal(back.length, 512, "a second stream on the same carrier is unaffected");
  assert.ok(back.equals(Buffer.alloc(512, 0x44)), "and its bytes are its own");

  client.close();
  h.server.close();
  echo.server.close();
});

test("a window exactly at the ceiling is still credit", async () => {
  // The positive control: without it a relay that refused every `WINDOW` would
  // pass the test above. The body is larger than the client's 4 KiB start, so
  // the transfer can only finish if the grant to exactly 2^31−1 is honoured.
  const body = Buffer.alloc(12 * 1024);
  for (let i = 0; i < body.length; i++) body[i] = i % 251;
  const origin = await bodyServer(body);
  const h = await harness();
  const client = await TestClient.connect(h.port, { initStreamWindow: 4096 });
  const id = client.open("127.0.0.1", origin.port);
  client.write(id, Buffer.from("go"));

  client.grant(id, P.WINDOW_CEILING - 4096);
  const got = await drain(client, id, body.length);
  assert.equal(got.length, body.length, "the transfer completes on a grant at the ceiling");
  assert.ok(got.equals(body), "byte-identical, not just the right length");

  client.close();
  h.server.close();
  origin.server.close();
});

test("a window past the ceiling on stream 0 is the carrier's fault", async () => {
  // Stream 0 cannot be reset, so §7's overflow is an `ERROR` here — the same
  // arm the production relay has. What must not happen is the alternative: a
  // session window silently widened to 4 GiB.
  const echo = await echoServer();
  const h = await harness();
  const client = await TestClient.connect(h.port);

  client.grant(0, PAST_THE_CEILING);
  const error = await client.next((f) => f.type === P.T.ERROR);
  assert.equal(
    P.decodeError(error.payload).code,
    P.CODE.FLOW_CONTROL_ERROR,
    "a session window past the ceiling is a flow-control error",
  );
  await new Promise((r) => client.ws.once("close", r));

  client.close();
  h.server.close();
  echo.server.close();
});
