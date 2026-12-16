// Draft 02 §12's interop matrix, with the shipped client: the Rust core compiled
// to WASM (`browser/wtp.wasm`, driven through `c/waf.h`) against the shipped
// relay. The two halves of A1 were built separately — the crate at v1.5.0 and the
// relay's v2 negotiation — so this is the file that proves they agree.
//
// One test per line of §12:
//
//   v2 client ↔ v2 relay   settles 2, bytes flow, a misbound frame is a stream fault
//   v1 client ↔ v2 relay   settles 1 and is a v1 peer in every respect
//   v2 client ↔ v1 relay   downgrades, sends nothing v2-only, finishes a stream
//   unknown capability     `required` ends the connection, optional is ignored
//
// The v1 client is `./client.mjs`, the relay's own v1 peer: the wasm ABI has no
// v1-only build, because a client always offers the newest version it speaks.

import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import http from "node:http";
import * as P from "../src/protocol.mjs";
import { createRelay } from "../src/relay.mjs";
import { TestClient, startRelay } from "./client.mjs";
import { loadCore, connectWasm } from "./wasm-driver.mjs";

const core = await loadCore();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

/// The frames the wasm client received, decoded. The relay's preface is the
/// first bytes of the first message it sent.
function inboundFrames(driver) {
  const frames = [];
  driver.inc.forEach((chunk, i) => {
    let body = chunk;
    if (i === 0) {
      assert.ok(body.subarray(0, P.PREFACE.length).equals(P.PREFACE), "the relay's preface is first");
      body = body.subarray(P.PREFACE.length);
    }
    frames.push(...P.decodeMessage(body));
  });
  return frames;
}

/// The frames the wasm client sent, decoded. Same rule, its side.
function outboundFrames(driver) {
  const frames = [];
  driver.out.forEach((chunk, i) => {
    let body = chunk;
    if (i === 0) {
      assert.ok(body.subarray(0, P.PREFACE.length).equals(P.PREFACE), "the client's preface is first");
      body = body.subarray(P.PREFACE.length);
    }
    frames.push(...P.decodeMessage(body));
  });
  return frames;
}

/// Waits for a frame the wasm client received, without consuming anything: the
/// client's own reads go through the same bytes.
async function sniff(driver, pred, what, ms = 3000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const frame = inboundFrames(driver).find(pred);
    if (frame) return frame;
    if (driver.closed) break;
    await sleep(5);
  }
  throw new Error(`the relay never sent ${what}`);
}

const waitClosed = (client) =>
  client.closed ? Promise.resolve() : new Promise((r) => client.ws.once("close", r));

const helloOf = (frames) => {
  const frame = frames.find((f) => f.type === P.T.HELLO);
  assert.ok(frame, "a HELLO was exchanged");
  return P.decodeHelloHeader(frame.payload);
};

/// v1.5.0's offer: version 2, v1-encoded caps (§3.4), `carrier = 1` and
/// `priority = 1`. The same entries are what a second carrier of that session
/// must present, because `carrier` and `priority` are session-scoped (§3.5).
const OFFER_CAPS = [
  { id: P.CAPS.CARRIER, value: Buffer.from([1]) },
  { id: P.CAPS.PRIORITY, value: Buffer.from([1]) },
];
const OFFER_CAPS_HEX = P.encodeCaps(OFFER_CAPS, P.VERSION).toString("hex");

// --- v2 client ↔ v2 relay (§12 rows 4 and 5) -------------------------------

test("v2 client, v2 relay: version 2 settles and bytes round-trip", async () => {
  const echo = await echoServer();
  const h = await harness();
  const d = await connectWasm(h.port, core, { sniff: true });
  try {
    await d.ready();

    const offer = helloOf(outboundFrames(d));
    assert.equal(offer.version, P.VERSION_V2, "the shipped client offers the newest version it speaks");
    assert.equal(offer.caps.toString("hex"), OFFER_CAPS_HEX, "§3.4: the offer is v1-encoded caps");

    const settled = helloOf(inboundFrames(d));
    assert.equal(settled.version, P.VERSION_V2, "§2.2: a v2 server answers a v2 client with 2");
    assert.equal(settled.session.length, 16, "the answer carries a session token");
    const caps = P.decodeHello(
      inboundFrames(d).find((f) => f.type === P.T.HELLO).payload,
      P.VERSION_V2,
    ).caps;
    assert.ok(caps.some((c) => c.id === P.CAPS.CARRIER), "the relay advertises the ws carrier");
    assert.ok(caps.some((c) => c.id === P.CAPS.SESSION_RESUME), "and a session outliving its carriers");
    assert.ok(!caps.some((c) => c.id === P.CAPS.STREAM_RESUME), "and never a feature it does not serve");

    // A stream opens on the carrier and a whole window's worth comes back
    // byte-identical.
    const payload = Buffer.alloc(64 * 1024);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 97) % 251;
    const id = d.open("127.0.0.1", echo.port);
    const [, back] = await Promise.all([d.write(id, payload), d.read(id, payload.length)]);
    assert.ok(back.equals(payload), `${back.length} of ${payload.length} bytes came back intact`);

    const connect = outboundFrames(d).find((f) => f.type === P.T.CONNECT);
    assert.equal(P.decodeConnect(connect.payload).proto, 1, "a TCP stream, not an association");
  } finally {
    d.close();
    h.server.close();
    echo.server.close();
  }
});

test("v2 client, v2 relay: a frame on the wrong carrier resets that stream only", async () => {
  const echo = await echoServer();
  const h = await harness();
  const d = await connectWasm(h.port, core, { sniff: true });
  const other = [];
  try {
    await d.ready();
    const token = helloOf(inboundFrames(d)).session;
    assert.equal(token.length, 16);

    // The wasm client holds the stream: it opens it on its own carrier and the
    // echo comes back, so the pin is real before anything misbehaves.
    const id = d.open("127.0.0.1", echo.port);
    await d.write(id, Buffer.from("mine"));
    assert.equal((await d.read(id, 4)).toString(), "mine");

    // A second carrier joins the same session with the token the relay issued.
    const b = await TestClient.connectV2(h.port, { session: token, caps: OFFER_CAPS });
    other.push(b);
    assert.equal(b.serverHello.version, P.VERSION_V2, "the second carrier is version 2 too");

    // §8.3: the stream is pinned to the carrier its CONNECT arrived on, so a
    // frame for it from the other carrier is refused.
    b.send(P.dataFrame(id, Buffer.from("not yours")));
    const reset = await sniff(d, (f) => f.type === P.T.RESET && f.stream === id, "the RESET");
    const { code, reason } = P.decodeReset(reset.payload);
    assert.equal(code, P.CODE.PROTOCOL_VIOLATION);
    assert.match(reason, /carrier/);

    // The session survives: the second carrier opens a stream of its own and
    // the bytes come back, and the carrier the stream was pinned to never closed.
    const fresh = b.open("127.0.0.1", echo.port, id + 1);
    b.write(fresh, Buffer.from("b lives"));
    assert.equal((await b.collect(fresh, 7)).toString(), "b lives");
    assert.equal(d.ws.readyState, 1, "the carrier the stream was pinned to stayed up");
  } finally {
    for (const c of other) c.close();
    d.close();
    h.server.close();
    echo.server.close();
  }
});

// --- v1 client ↔ v2 relay (§12 row 2) --------------------------------------

test("v1 client, v2 relay: version 1 settles and the peer is v1 in every respect", async () => {
  const echo = await echoServer();
  const h = await harness();
  const client = await TestClient.connect(h.port, { version: P.VERSION });
  try {
    assert.equal(client.serverHello.version, P.VERSION, "§2.2: a v2 server answers a v1 client with 1");
    assert.equal(client.serverHello.session.length, 0, "v1 is one connection, one session, no token");

    // §3.1: the v1 encoding is what a v1 peer sees, so re-encoding as v1 must
    // reproduce the wire and re-encoding as v2 must not.
    const wire = P.decodeHelloHeader(Buffer.from(client.serverHelloHex, "hex"));
    assert.equal(
      P.encodeCaps(client.serverHello.caps, P.VERSION).toString("hex"),
      wire.caps.toString("hex"),
    );
    assert.notEqual(
      P.encodeCaps(client.serverHello.caps, P.VERSION_V2).toString("hex"),
      wire.caps.toString("hex"),
    );

    const id = client.open("127.0.0.1", echo.port);
    client.write(id, Buffer.from("a v1 peer"));
    assert.equal((await client.collect(id, 9)).toString(), "a v1 peer");

    // The two v1 reserved features are refused exactly as v1 refuses them: a
    // `RESET` on the stream, `BLOCKED_BY_POLICY`, and the connection survives.
    const udp = client.nextId++;
    client.send(
      P.encodeFrame({
        type: P.T.CONNECT,
        stream: udp,
        payload: P.connectPayload({ proto: 2, host: "127.0.0.1", port: echo.port }),
      }),
    );
    client.send(P.encodeFrame({ type: P.T.DATAGRAM, stream: id, payload: Buffer.from("x") }));
    const resets = await Promise.all([
      client.next((f) => f.type === P.T.RESET && f.stream === udp),
      client.next((f) => f.type === P.T.RESET && f.stream === id),
    ]);
    for (const reset of resets) {
      assert.equal(P.decodeReset(reset.payload).code, P.CODE.BLOCKED_BY_POLICY);
    }

    // Still a working peer, and never told about a v2 frame.
    client.write(id, Buffer.from("still here"));
    assert.equal((await client.collect(id, 10)).toString(), "still here");
    const v2Only = [P.T.DATAGRAM, P.T.RESUME, P.T.RESUMED];
    assert.deepEqual(
      [...client.seen].filter((t) => v2Only.includes(t)),
      [],
      `the relay sent ${[...client.seen].join(", ")}`,
    );
    assert.ok(!client.closed, "the refusals never kill the connection");
  } finally {
    client.close();
    h.server.close();
    echo.server.close();
  }
});

// --- v2 client ↔ v1 relay (§12 row 3) --------------------------------------

test("v2 client, v1 relay: the client downgrades and finishes a stream on v1", async () => {
  const echo = await echoServer();
  const h = await harness({ maxVersion: P.VERSION });
  const d = await connectWasm(h.port, core, { sniff: true });
  try {
    await d.ready();

    // It offered 2 and was answered 1 — that is the downgrade, on the wire.
    assert.equal(helloOf(outboundFrames(d)).version, P.VERSION_V2);
    const settled = helloOf(inboundFrames(d));
    assert.equal(settled.version, P.VERSION, "a v1 relay can only select 1");
    assert.equal(settled.session.length, 0, "and it issues no session token");

    // Assert on the bytes: more than one window's worth, both directions, on a
    // stream the downgraded client opened.
    const payload = Buffer.alloc(300_000);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 131) % 253;
    const id = d.open("127.0.0.1", echo.port);
    const [, back] = await Promise.all([d.write(id, payload), d.read(id, payload.length)]);
    assert.ok(back.equals(payload), `${back.length} of ${payload.length} bytes came back intact`);

    // The client half-closes, the origin answers with its own end, and the end
    // of stream has to reach the host: translator#31 was a client that retired a
    // half-closed stream without leaving the readiness event behind, so a host
    // that reads only when `waf_poll` says so waited on -11 forever while the
    // answer was already there. One announcement, one `waf_read` of 0, and the
    // stream is then unknown — never a second 0, never a second announcement.
    const announced = d.waitReadable(id);
    d.fin(id);
    await announced;
    assert.equal(d.e.waf_read(d.h, id, d.buf, 64), 0, "the end of stream is read as 0");
    assert.ok(d.e.waf_read(d.h, id, d.buf, 64) < 0, "the end of stream is reported once, not twice");
    await assert.rejects(
      () => d.waitReadable(id, 250),
      /not readable within/,
      "a stream whose end was taken is never announced again",
    );

    // §2.3: nothing v2-only may be sent to a peer that selected 1.
    const sent = outboundFrames(d);
    assert.deepEqual(
      sent.filter((f) => f.type === P.T.DATAGRAM || f.type === P.T.RESUME).map((f) => f.type),
      [],
      "no DATAGRAM and no RESUME",
    );
    assert.deepEqual(
      sent.filter((f) => f.type === P.T.CONNECT).map((f) => P.decodeConnect(f.payload).proto),
      [1],
      "every CONNECT is a TCP stream",
    );
  } finally {
    d.close();
    h.server.close();
    echo.server.close();
  }
});

// --- capabilities (§3.3, §12) ---------------------------------------------

test("an unknown capability marked required ends that connection with NO_COMMON_CAPABILITY", async () => {
  const echo = await echoServer();
  const h = await harness();
  const d = await connectWasm(h.port, core, { sniff: true });
  let refused = null;
  try {
    await d.ready();
    const token = helloOf(inboundFrames(d)).session;

    // §3.4: a carrier attaching to a session it knows is version 2 writes the
    // version-2 caps encoding, which is the only place `required` exists.
    refused = await TestClient.open(h.port, {
      version: P.VERSION_V2,
      session: token,
      capsVersion: P.VERSION_V2,
      caps: [...OFFER_CAPS, { id: 0x7f, required: true, value: Buffer.alloc(0) }],
    });
    const err = await refused.next((f) => f.type === P.T.ERROR);
    const { code, reason } = P.decodeError(err.payload);
    assert.equal(code, P.CODE.NO_COMMON_CAPABILITY);
    assert.match(reason, /7f/, "the reason names the unknown id");
    await waitClosed(refused);

    // Refused carrier only: the session's other carrier still carries bytes.
    const probe = Buffer.from("session intact");
    const id = d.open("127.0.0.1", echo.port);
    await d.write(id, probe);
    assert.equal((await d.read(id, probe.length)).toString(), "session intact");
  } finally {
    refused?.close();
    d.close();
    h.server.close();
    echo.server.close();
  }
});

test("the same unknown capability, not required, is ignored and the session proceeds", async () => {
  const echo = await echoServer();
  const h = await harness();
  const client = await TestClient.open(h.port, {
    version: P.VERSION_V2,
    caps: [...OFFER_CAPS, { id: 0x7f, required: false, value: Buffer.from([9]) }],
  });
  try {
    const hello = await client.next((f) => f.type === P.T.HELLO);
    assert.equal(P.decodeHelloHeader(hello.payload).version, P.VERSION_V2);
    assert.ok(!client.closed);

    const id = client.open("127.0.0.1", echo.port);
    client.write(id, Buffer.from("carried on"));
    assert.equal((await client.collect(id, 10)).toString(), "carried on");
  } finally {
    client.close();
    h.server.close();
    echo.server.close();
  }
});
