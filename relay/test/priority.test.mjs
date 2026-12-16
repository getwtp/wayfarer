// draft 01 §9 and draft 02 §3.5: `weight` and `parent` are scheduled by, and the
// relay says so in `caps` only because it does.
//
// These are measurements of what the relay actually puts on the wire, not of
// intent: how many bytes each stream got, and which stream's bytes came first.

import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import http from "node:http";
import * as P from "../src/protocol.mjs";
import { createRelay } from "../src/relay.mjs";
import { TestClient, startRelay } from "./client.mjs";

async function harness(relayOpts = {}) {
  const relay = createRelay({ allowPorts: null, allowPrivate: true, ...relayOpts });
  const { server, port } = await startRelay(relay, http);
  return { relay, server, port };
}

/// An origin that writes `bytes` and ends. The delay is what makes a measurement
/// possible: both streams have their bytes queued at the relay before the first
/// one is served, so the split is the scheduler's choice and not the order the
/// origins happened to answer in.
async function firehose(bytes, delayMs = 120) {
  const server = net.createServer((socket) => {
    setTimeout(() => {
      let sent = 0;
      while (sent < bytes) {
        const n = Math.min(16 * 1024, bytes - sent);
        sent += n;
        if (!socket.write(Buffer.alloc(n, 9))) break;
      }
      socket.end();
    }, delayMs);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, port: server.address().port };
}

function connectWith(client, host, port, id, opts) {
  client.nextId = Math.max(client.nextId, id + 1);
  client.send(
    P.encodeFrame({
      type: P.T.CONNECT,
      stream: id,
      payload: P.connectPayload({ host, port, opts }),
    }),
  );
  return id;
}

const weightOption = (weight) => ({ id: P.OPTS.WEIGHT, value: Buffer.from([weight]) });
const parentOption = (parent) => ({ id: P.OPTS.PARENT, value: Buffer.from([parent]) });

test("weight decides whose bytes go out first when the carrier window is scarce", async (t) => {
  const origin = await firehose(1 << 20);
  const h = await harness();
  t.after(() => {
    h.server.close();
    origin.server.close();
  });
  // No session credit at all to start with, so both streams have their bytes
  // queued before the first one is served: the split below is the scheduler's
  // choice, not the order the two origins happened to answer in.
  const client = await TestClient.connect(h.port, {
    initStreamWindow: 1 << 16,
    initSessionWindow: 0,
  });
  t.after(() => client.close());

  const light = connectWith(client, "127.0.0.1", origin.port, 1, [weightOption(1)]);
  const heavy = connectWith(client, "127.0.0.1", origin.port, 3, [weightOption(8)]);
  await new Promise((r) => setTimeout(r, 300));
  client.grant(0, 8192);

  const bytes = new Map([
    [light, 0],
    [heavy, 0],
  ]);
  const deadline = Date.now() + 3000;
  let total = 0;
  while (Date.now() < deadline && total < 8192) {
    let frame;
    try {
      frame = await client.next((f) => f.type === P.T.DATA, 300);
    } catch {
      break;
    }
    bytes.set(frame.stream, (bytes.get(frame.stream) ?? 0) + frame.payload.length);
    total += frame.payload.length;
  }

  assert.ok(total >= 8192, `the carrier window was spent (${total} bytes served)`);
  const one = bytes.get(light);
  const eight = bytes.get(heavy);
  assert.ok(
    eight > one * 3,
    `weight 8 got ${eight} bytes and weight 1 got ${one} of the same window`,
  );
});

test("a stream is not served ahead of its live parent", async (t) => {
  const parentOrigin = await firehose(32 * 1024);
  const childOrigin = await firehose(1 << 20);
  const h = await harness();
  t.after(() => {
    h.server.close();
    parentOrigin.server.close();
    childOrigin.server.close();
  });
  const client = await TestClient.connect(h.port, {
    initStreamWindow: 1 << 16,
    initSessionWindow: 8192,
  });

  // The parent goes first only because of `parent`, not because of its weight:
  // the child asks for the highest weight there is.
  const parent = connectWith(client, "127.0.0.1", parentOrigin.port, 1, [weightOption(1)]);
  const child = connectWith(client, "127.0.0.1", childOrigin.port, 3, [
    weightOption(255),
    parentOption(parent),
  ]);

  t.after(() => client.close());
  const seen = [];
  const deadline = Date.now() + 3000;
  let total = 0;
  while (Date.now() < deadline && total < 32 * 1024) {
    let frame;
    try {
      frame = await client.next((f) => f.type === P.T.DATA, 200);
    } catch {
      break;
    }
    seen.push(frame.stream);
    total += frame.payload.length;
    // Grant as we go: the parent's 32 KiB is more than one carrier window.
    client.grant(0, frame.payload.length);
  }

  assert.ok(total >= 32 * 1024, `the parent's bytes were served (${total})`);
  assert.ok(
    seen.every((id) => id === parent),
    `the child's bytes never precede the parent's: saw streams ${[...new Set(seen)]}`,
  );
  assert.ok(!seen.includes(child), "the child waits while the parent has bytes");
});

test("a parent that is gone does not hold its children back", async (t) => {
  const childOrigin = await firehose(64 * 1024);
  const h = await harness();
  t.after(() => {
    h.server.close();
    childOrigin.server.close();
  });
  const client = await TestClient.connect(h.port, { initStreamWindow: 1 << 16 });

  // Stream 1 is never opened, so the parent it names has never existed.
  const child = connectWith(client, "127.0.0.1", childOrigin.port, 3, [parentOption(1)]);
  t.after(() => client.close());
  const received = await client.collect(child, 64 * 1024, 3000);
  assert.equal(received.length, 64 * 1024);
});

test("the relay advertises priority = 1 exactly when it schedules", async () => {
  const scheduling = await harness({ priority: true });
  const client = await TestClient.connect(scheduling.port);
  const caps = client.serverHello.caps ?? [];
  assert.ok(
    caps.some((c) => c.id === P.CAPS.PRIORITY && c.value[0] === 1),
    "a relay that schedules says so",
  );
  client.close();
  scheduling.server.close();

  const advisory = await harness({ priority: false });
  const plain = await TestClient.connect(advisory.port);
  const plainCaps = plain.serverHello.caps ?? [];
  assert.ok(
    !plainCaps.some((c) => c.id === P.CAPS.PRIORITY),
    "a relay that does not schedule advertises nothing it does not do",
  );
  plain.close();
  advisory.server.close();
});

test("a malformed parent option is refused by the codec, not guessed at", () => {
  const payload = P.connectPayload({
    host: "127.0.0.1",
    port: 443,
    opts: [{ id: P.OPTS.PARENT, value: Buffer.from([0x80]) }],
  });
  assert.throws(() => P.decodeConnect(payload), /parent/);
});

test("weight and parent survive the CONNECT codec", () => {
  const payload = P.connectPayload({
    host: "example.test",
    port: 443,
    opts: [weightOption(255), parentOption(7)],
  });
  const decoded = P.decodeConnect(payload);
  assert.equal(decoded.weight, 255);
  assert.equal(decoded.parent, 7);
  assert.equal(P.decodeConnect(P.connectPayload({ host: "example.test", port: 443 })).parent, null);
});
