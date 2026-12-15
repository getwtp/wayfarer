// End-to-end: the clang-compiled C HTTP client, the Rust translator in WASM,
// and the Node relay, against a real HTTP server and a real page.
//
//   node c/build.mjs
//   (cd relay && npm run build:wasm)
//   node c/test.mjs

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { createRelay } from "../relay/src/relay.mjs";
import { run, WTP_WASM, C_WASM } from "./host.mjs";

if (!fs.existsSync(C_WASM) || !fs.existsSync(WTP_WASM)) {
  console.error("build first: node c/build.mjs && (cd relay && npm run build:wasm)");
  process.exit(2);
}

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    const note = await fn();
    passed++;
    console.log(`PASS  ${name}${note ? `  (${note})` : ""}`);
  } catch (err) {
    failed++;
    console.log(`FAIL  ${name}  (${err.message})`);
  }
}

function splitResponse(buf) {
  const at = buf.indexOf("\r\n\r\n");
  if (at < 0) throw new Error("response has no header terminator");
  return { head: buf.subarray(0, at).toString("latin1"), body: buf.subarray(at + 4) };
}

function pattern(length, seed) {
  const buf = Buffer.alloc(length);
  let x = seed >>> 0;
  for (let i = 0; i < length; i++) {
    x = (x * 1664525 + 1013904223) >>> 0;
    buf[i] = x >>> 24;
  }
  return buf;
}

const hello = Buffer.from("hello from the origin\n");
const large = pattern(600_000, 7);
const chunkParts = [pattern(1000, 1), pattern(1000, 2), pattern(123, 3), pattern(4096, 4), pattern(77, 5)];
const chunks = Buffer.concat(chunkParts);

const origin = http.createServer((req, res) => {
  if (req.url === "/large") {
    res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": String(large.length) });
    res.end(large);
    return;
  }
  if (req.url === "/chunked") {
    res.writeHead(200, { "Content-Type": "text/plain", "Transfer-Encoding": "chunked" });
    for (const part of chunkParts) res.write(part);
    res.end();
    return;
  }
  if (req.url === "/missing") {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("no such thing\n");
    return;
  }
  res.writeHead(200, { "Content-Type": "text/plain", "Content-Length": String(hello.length) });
  res.end(hello);
});
await new Promise((r) => origin.listen(0, "127.0.0.1", r));
const originPort = origin.address().port;

function startRelay(opts) {
  const relay = createRelay(opts);
  const server = http.createServer((req, res) => {
    res.writeHead(200);
    res.end("relay");
  });
  server.on("upgrade", relay.handleUpgrade);
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port })),
  );
}

const local = await startRelay({ allowPorts: null, allowPrivate: true });
const localRelay = `127.0.0.1:${local.port}`;
const base = `http://127.0.0.1:${originPort}`;

await test("c client: GET / returns 200 and the origin's body", async () => {
  const { head, body } = splitResponse(await run(`${base}/`, { relay: localRelay }));
  assert.ok(head.startsWith("HTTP/1.1 200"), head.split("\r\n")[0]);
  assert.ok(body.equals(hello), "body differs from what the origin sent");
  return `${body.length} bytes`;
});

await test("c client: 600 KB body is byte-identical past several windows", async () => {
  const started = Date.now();
  const { head, body } = splitResponse(await run(`${base}/large`, { relay: localRelay }));
  assert.ok(head.startsWith("HTTP/1.1 200"), head.split("\r\n")[0]);
  assert.ok(body.equals(large), `body differs (${body.length} of ${large.length} bytes)`);
  return `${body.length} bytes in ${Date.now() - started} ms`;
});

await test("c client: chunked response is reassembled without the framing", async () => {
  const { head, body } = splitResponse(await run(`${base}/chunked`, { relay: localRelay }));
  assert.match(head, /transfer-encoding:\s*chunked/i);
  assert.ok(body.equals(chunks), `body differs (${body.length} of ${chunks.length} bytes)`);
  return `${body.length} bytes`;
});

await test("c client: a 404 is a response, not an error", async () => {
  const { head, body } = splitResponse(await run(`${base}/missing`, { relay: localRelay }));
  assert.ok(head.startsWith("HTTP/1.1 404"), head.split("\r\n")[0]);
  assert.ok(body.equals(Buffer.from("no such thing\n")), "404 body differs");
  return head.split("\r\n")[0];
});

await test("c client: https is refused with a clear error", async () => {
  await assert.rejects(run("https://example.com/", { relay: localRelay }), /http:\/\//);
});

await test("c client: a real page (http://example.com/) through the default relay", async () => {
  const publicRelay = await startRelay({});
  try {
    const started = Date.now();
    const { head, body } = splitResponse(await run("http://example.com/", { relay: `127.0.0.1:${publicRelay.port}` }));
    assert.ok(head.startsWith("HTTP/1.1 200"), head.split("\r\n")[0]);
    assert.match(body.toString("utf8"), /<\/html>/i);
    return `${body.length} bytes in ${Date.now() - started} ms`;
  } finally {
    publicRelay.server.close();
  }
});

local.server.close();
origin.close();

console.log(`\n${passed}/${passed + failed} passed`);
process.exit(failed === 0 ? 0 : 1);
