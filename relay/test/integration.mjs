// End-to-end: the real Rust core compiled to WASM, talking WTP over a real
// WebSocket to the real relay, which dials a real TCP server.
//
// Nothing here is mocked. If this passes, the three components work together.
//
//   node test/integration.mjs      (after: npm run build:wasm)

import http from "node:http";
import net from "node:net";
import { createRelay } from "../src/relay.mjs";
import { loadCore, connectWasm } from "./wasm-driver.mjs";

async function listen(server) {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return server.address().port;
}

async function startRelay() {
  const relay = createRelay({
    allowPorts: null,
    allowPrivate: true,
    log: process.env.DBG ? (k, v) => console.log("  [relay]", k, JSON.stringify(v)) : () => {},
  });
  const server = http.createServer((req, res) => {
    res.writeHead(200);
    res.end("relay");
  });
  server.on("upgrade", relay.handleUpgrade);
  const port = await listen(server);
  return { server, port };
}

const connect = (port, core) => connectWasm(port, core);

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

async function main() {
  const core = await loadCore();
  const relay = await startRelay();

  // --- A: byte-exact echo through relay ---
  {
    const echo = net.createServer((socket) => {
      socket.on("data", (d) => socket.write(d));
      socket.on("end", () => socket.end());
    });
    const echoPort = await listen(echo);

    const d = await connect(relay.port, core);
    await d.ready();
    const id = d.open("127.0.0.1", echoPort);

    const payload = Buffer.alloc(100_000);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 37) % 251;

    const t0 = Date.now();
    await d.write(id, payload);
    const back = await d.read(id, payload.length);
    const ms = Date.now() - t0;

    check(
      "echo: 100 KB round trip is byte-identical",
      back.length === payload.length && back.equals(payload),
      `${back.length} bytes in ${ms} ms`,
    );

    // Same stream, a second round: proves the stream survives and credit refills.
    const second = Buffer.from("after the first transfer");
    await d.write(id, second);
    const back2 = await d.read(id, second.length);
    check("echo: same stream reused after 100 KB", back2.equals(second));

    d.fin(id);
    d.ws.close();
    echo.close();
  }

  // --- B: real HTTP over the same pipe ---
  {
    const body = "hello from wayfarer\n";
    const web = http.createServer((req, res) => {
      res.writeHead(200, {
        "content-type": "text/plain",
        "content-length": Buffer.byteLength(body),
        connection: "close",
      });
      res.end(body);
    });
    const webPort = await listen(web);

    const d = await connect(relay.port, core);
    await d.ready();
    const id = d.open("127.0.0.1", webPort);

    const request = `GET / HTTP/1.1\r\nHost: 127.0.0.1:${webPort}\r\nConnection: close\r\n\r\n`;
    await d.write(id, request);
    d.fin(id);

    const response = (await d.read(id)).toString("utf8");
    check(
      "http: GET / returns 200 with the server's body",
      response.startsWith("HTTP/1.1 200") && response.endsWith(body),
      `${response.length} bytes`,
    );

    d.ws.close();
    web.close();
  }

  // --- C: many streams at once ---
  {
    const echo = net.createServer((socket) => {
      socket.on("data", (d) => socket.write(d));
    });
    const echoPort = await listen(echo);

    const d = await connect(relay.port, core);
    await d.ready();

    const N = 32;
    const SIZE = 4096;
    const payloads = [];
    const ids = [];
    for (let i = 0; i < N; i++) {
      const p = Buffer.alloc(SIZE, i + 1);
      payloads.push(p);
      ids.push(d.open("127.0.0.1", echoPort));
    }

    const t0 = Date.now();
    await Promise.all(ids.map((id, i) => d.write(id, payloads[i])));
    const got = await Promise.all(ids.map((id) => d.read(id, SIZE)));
    const ms = Date.now() - t0;

    const allOk = got.every((g, i) => g.equals(payloads[i]));
    check(
      "concurrency: 32 streams, 4 KB each, interleaved and intact",
      allOk,
      `${N * SIZE} bytes in ${ms} ms`,
    );

    d.ws.close();
    echo.close();
  }

  // --- D: throughput on one stream ---
  {
    const echo = net.createServer((socket) => {
      socket.on("data", (d) => socket.write(d));
    });
    const echoPort = await listen(echo);

    const d = await connect(relay.port, core);
    await d.ready();
    const id = d.open("127.0.0.1", echoPort);

    const size = 4 * 1024 * 1024;
    const payload = Buffer.alloc(size);
    for (let i = 0; i < size; i++) payload[i] = (i * 131) % 253;

    // Write and read concurrently. A peer that writes a whole buffer before
    // reading anything will stall at its own window, exactly as TCP would.
    const t0 = Date.now();
    const [, back] = await Promise.all([d.write(id, payload), d.read(id, size)]);
    const ms = Date.now() - t0;
    const mbps = ((size / 1024 / 1024) * 2) / (ms / 1000);

    check(
      "throughput: 4 MB round trip",
      back.equals(payload),
      `${mbps.toFixed(1)} MB/s both directions, ${ms} ms`,
    );

    d.ws.close();
    echo.close();
  }

  relay.server.close();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  if (failed.length) process.exit(1);
  process.exit(0);
}

main().catch((err) => {
  console.error("integration failed:", err);
  process.exit(1);
});
