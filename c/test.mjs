// End-to-end: the clang-compiled C HTTP client, the Rust translator in WASM,
// and the Node relay, against a real HTTP server and a real page.
//
//   node c/build.mjs
//   (cd relay && npm run build:wasm)
//   node c/test.mjs

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { createRelay } from "../relay/src/relay.mjs";
import {
  run,
  describe,
  E_BAD_URL,
  E_MALFORMED,
  E_TRUNCATED,
  WTP_WASM,
  C_WASM,
} from "./host.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const relayRequire = createRequire(new URL("../relay/package.json", import.meta.url));
const { WebSocketServer } = relayRequire("ws");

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

// ---------------------------------------------------------------------------
// Defect reproducers: framing that no HTTP server would send, but a hostile or
// broken origin can. Each of these failed on the code before the fix.

// A raw origin answers with exactly the bytes it is handed, so a test can put
// a framing mistake in front of the client that a real server would not make.
const interim = (status, extra = "") => `HTTP/1.1 ${status}\r\n${extra}\r\n`;
const ok200 = "HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhello";

const rawScripts = {
  "/cl-wrap": (s) => s.end("HTTP/1.1 200 OK\r\nContent-Length: 4294967296\r\n\r\nhello"),
  "/cl-wrap-plus-one": (s) => s.end("HTTP/1.1 200 OK\r\nContent-Length: 4294967297\r\n\r\nhello"),
  "/cl-negative": (s) => s.end("HTTP/1.1 200 OK\r\nContent-Length: -1\r\n\r\nhello"),
  "/cl-empty": (s) => s.end("HTTP/1.1 200 OK\r\nContent-Length: \r\n\r\nhello"),
  "/cl-hex": (s) => s.end("HTTP/1.1 200 OK\r\nContent-Length: 0x5\r\n\r\nhello"),
  "/cl-conflict": (s) => s.end("HTTP/1.1 200 OK\r\nContent-Length: 5\r\nContent-Length: 6\r\n\r\nhello"),
  // A length this client's counter cannot hold: 2^64 does not fit a uint64_t,
  // so it is the first value that must still be refused.
  "/cl-overflow": (s) => s.end("HTTP/1.1 200 OK\r\nContent-Length: 18446744073709551616\r\n\r\nhello"),
  // A length past 4 GiB beside the framing that really ends the message.
  "/cl-huge-chunked": (s) =>
    s.end("HTTP/1.1 200 OK\r\nContent-Length: 4294967297\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n"),
  // A clean close that is simply short: nothing to blame on the peer.
  "/clean-short": (s) => s.end("HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nhello"),
  "/interim": (s) => s.end(interim("103 Early Hints", "Link: </a.css>; rel=preload\r\n") + ok200),
  "/interim-cl0": (s) => s.end(interim("103 Early Hints", "Content-Length: 0\r\n") + ok200),
  "/interim-split": (s) => {
    s.write(interim("100 Continue"));
    setTimeout(() => s.end(ok200), 20);
  },
  "/interim-chain": (s) => {
    let out = "";
    for (let i = 0; i < 60; i++) out += interim("103 Early Hints", `X-Note: ${i}\r\n`);
    s.end(out + ok200);
  },
  "/interim-flood": (s) => {
    let out = "";
    for (let i = 0; i < 260; i++) out += interim("103 Early Hints", `X-Note: ${i}\r\n`);
    s.end(out + ok200);
  },
};

const rawOrigin = net.createServer((sock) => {
  let head = "";
  sock.on("error", () => {});
  sock.on("data", (d) => {
    head += d.toString("latin1");
    if (head.length > 16384) return sock.destroy();
    if (head.indexOf("\r\n\r\n") < 0) return;
    const script = rawScripts[head.split(" ")[1]];
    if (script) script(sock);
    else sock.destroy();
  });
});
await new Promise((r) => rawOrigin.listen(0, "127.0.0.1", r));
const rawBase = `http://127.0.0.1:${rawOrigin.address().port}`;

await test("c client: a Content-Length that is not a plain number is refused", async () => {
  for (const route of ["/cl-negative", "/cl-empty", "/cl-hex"]) {
    await assert.rejects(
      run(`${rawBase}${route}`, { relay: localRelay }),
      (err) => err.code === E_MALFORMED && /cannot parse/.test(err.message),
      `${route} was not refused`,
    );
  }
  return "negative, empty and hexadecimal";
});

await test("c client: a Content-Length past 4 GiB is counted, not refused", async () => {
  for (const route of ["/cl-wrap", "/cl-wrap-plus-one"]) {
    const err = await run(`${rawBase}${route}`, { relay: localRelay }).then(
      () => null,
      (e) => e,
    );
    assert.ok(err, `${route} resolved as a complete body`);
    assert.equal(err.code, E_TRUNCATED, `${route}: ${describe(err.code)}`);
    assert.ok(
      err.output.includes(Buffer.from("hello")),
      `${route}: the bytes the origin sent did not come through`,
    );
  }
  return "2^32 and 2^32 + 1 counted; 5 of the claimed bytes delivered, the rest reported short";
});

await test("c client: a Content-Length past 2^64 is still refused, not wrapped", async () => {
  await assert.rejects(
    run(`${rawBase}/cl-overflow`, { relay: localRelay }),
    (err) => err.code === E_MALFORMED && /cannot parse/.test(err.message),
    "2^64 was accepted",
  );
  return "2^64 cannot wrap into a length this client would count";
});

await test("c client: a length past 4 GiB does not decide where the body ends", async () => {
  const { head, body } = splitResponse(await run(`${rawBase}/cl-huge-chunked`, { relay: localRelay }));
  assert.ok(head.startsWith("HTTP/1.1 200"), head.split("\r\n")[0]);
  assert.ok(body.equals(Buffer.from("hello")), `body was ${JSON.stringify(body.toString())}`);
  return "chunked framing ends the body; Content-Length: 4294967297 is only a claim";
});

await test("c client: a clean close invents no peer reason", async () => {
  const err = await run(`${rawBase}/clean-short`, { relay: localRelay }).then(
    () => null,
    (e) => e,
  );
  assert.ok(err, "a short body resolved as complete");
  assert.equal(err.code, E_TRUNCATED, describe(err.code));
  assert.equal(err.stderr, "", `a clean close printed ${JSON.stringify(err.stderr)}`);
  return "short body reported, no reason attributed to the peer";
});

await test("c client: two Content-Length headers that disagree are refused", async () => {
  await assert.rejects(
    run(`${rawBase}/cl-conflict`, { relay: localRelay }),
    (err) => err.code === E_MALFORMED,
  );
});

await test("c client: an interim 1xx head is skipped and the real response is the answer", async () => {
  for (const route of ["/interim", "/interim-cl0", "/interim-split"]) {
    const { head, body } = splitResponse(await run(`${rawBase}${route}`, { relay: localRelay }));
    assert.ok(head.startsWith("HTTP/1.1 200"), `${route} answered ${head.split("\r\n")[0]}`);
    assert.ok(body.equals(Buffer.from("hello")), `${route} body was ${JSON.stringify(body.toString())}`);
  }
  return "103, 103 with Content-Length: 0, split 100";
});

await test("c client: a chain of interim heads is bounded by the header budget", async () => {
  const { head, body } = splitResponse(await run(`${rawBase}/interim-chain`, { relay: localRelay }));
  assert.ok(head.startsWith("HTTP/1.1 200"), head.split("\r\n")[0]);
  assert.ok(body.equals(Buffer.from("hello")));
  await assert.rejects(
    run(`${rawBase}/interim-flood`, { relay: localRelay }),
    (err) => err.code === E_MALFORMED,
    "a flood of interim heads was free",
  );
  return "60 heads inside 8192, 260 refused";
});

// The C client compiled to WASM against a mock ABI, so a chosen protocol error
// reaches it without a relay: this is the number space the host names, tested
// where the two sides meet.
async function mockAbi(overrides) {
  let c = null;
  const said = [];
  // A mock that has to hand the program a record writes it with this, after
  // the instance exists; a plain object of overrides needs no writer.
  const put = (ptr, buf) => new Uint8Array(c.memory.buffer).set(buf, ptr);
  const imports = {
    waf: {
      waf_client_new: () => 1,
      waf_client_free: () => {},
      waf_ready: () => 1,
      waf_open: () => 1,
      waf_write: (h, s, ptr, len) => len,
      waf_read: () => -11,
      waf_fin: () => 0,
      waf_reset: () => 0,
      waf_take_output: () => 0,
      waf_take_closed: () => 0,
      waf_peer_error: () => -2,
      ...(typeof overrides === "function" ? overrides(put) : overrides),
    },
    host: {
      host_emit: () => 0,
      host_out: () => 0,
      host_err: (ptr, len) => {
        said.push(Buffer.from(new Uint8Array(c.memory.buffer).subarray(ptr, ptr + len)));
        return len;
      },
    },
  };
  const { instance } = await WebAssembly.instantiate(fs.readFileSync(C_WASM), imports);
  c = instance.exports;
  const url = Buffer.from("http://example.com/");
  new Uint8Array(c.memory.buffer).set(url, c.wayfetch_url_buf());
  return { code: c.wayfetch_begin(url.length), stderr: Buffer.concat(said).toString("utf8") };
}

// waf.h's two record layouts, built the way the translator builds them.
const closedRecord = (stream, code) => {
  const rec = Buffer.alloc(6);
  rec.writeUInt32LE(stream, 0);
  rec.writeUInt16LE(code, 4);
  return rec;
};
const peerRecord = (code, retryAfter, reason) => {
  const text = Buffer.from(reason, "utf8");
  const rec = Buffer.alloc(8 + text.length);
  rec.writeUInt16LE(code, 0);
  rec.writeUInt32LE(retryAfter, 2);
  rec.writeUInt16LE(text.length, 6);
  text.copy(rec, 8);
  return rec;
};

await test("c client: a WTP code names the peer's failure, not the URL", async () => {
  const { code: protocol } = await mockAbi({ waf_read: () => -0x0001 });
  assert.notEqual(protocol, E_BAD_URL, "a protocol violation reported as an unusable URL");
  assert.match(describe(protocol), /PROTOCOL_VIOLATION/);

  const { code: frame } = await mockAbi({ waf_read: () => -0x0004 });
  assert.notEqual(frame, E_BAD_URL);
  assert.notEqual(frame, E_MALFORMED);
  assert.match(describe(frame), /FRAME_TOO_LARGE/);

  const { code: opened } = await mockAbi({ waf_open: () => -0x0104 });
  assert.match(describe(opened), /BLOCKED_BY_POLICY/);
  return "PROTOCOL_VIOLATION, FRAME_TOO_LARGE, BLOCKED_BY_POLICY";
});

await test("c client: the peer's record is read as waf.h shapes it", async () => {
  const reason = "slow down; retry-after=30";
  const record = peerRecord(0x0103, 30, reason);
  const { code, stderr } = await mockAbi((put) => {
    let queued = true;
    return {
      waf_read: () => -0x0103,
      waf_take_closed: (h, dst, cap) => {
        if (!queued || cap < 6) return 0;
        queued = false;
        put(dst, closedRecord(1, 0x0103));
        return 1;
      },
      waf_peer_error: (h, stream, dst, cap) => {
        assert.equal(stream, 1, "the id waf_take_closed reported");
        if (cap >= record.length) put(dst, record);
        return record.length;
      },
    };
  });
  assert.equal(code, -0x0103, describe(code));
  assert.match(stderr, /the peer gave a reason: code 0x0103/, stderr);
  assert.match(stderr, /retry-after 30s/, stderr);
  assert.ok(stderr.includes(`reason "${reason}"`), stderr);
  return stderr.trim();
});

await test("c client: a hostile reason is printed as text, not as instructions", async () => {
  const reason = Buffer.from([0x1b, 0x5b, 0x32, 0x4a, 0x22, 0x00, 0x41]); // ESC[2J " NUL A
  const record = peerRecord(0x0104, 0xffffffff, "");
  record.writeUInt16LE(reason.length, 6);
  const { stderr } = await mockAbi((put) => {
    let queued = true;
    return {
      waf_read: () => -0x0104,
      waf_take_closed: (h, dst, cap) => {
        if (!queued || cap < 6) return 0;
        queued = false;
        put(dst, closedRecord(1, 0x0104));
        return 1;
      },
      waf_peer_error: (h, stream, dst, cap) => {
        const whole = Buffer.concat([record.subarray(0, 8), reason]);
        if (cap >= whole.length) put(dst, whole);
        return whole.length;
      },
    };
  });
  assert.match(stderr, /retry-after none/, stderr);
  assert.ok(stderr.includes('reason "\\x1b[2J\\"\\x00A"'), stderr);
  assert.equal(stderr.includes("\u001b"), false, "a control byte reached the terminal");
  return stderr.trim();
});

const policy = await startRelay({ allowPorts: [80], allowPrivate: true });
await test("c client: a relay policy refusal names the policy", async () => {
  try {
    await assert.rejects(
      run(`${base}/`, { relay: `127.0.0.1:${policy.port}` }),
      (err) => /policy/i.test(err.message),
    );
  } finally {
    policy.server.close();
  }
});

await test("c client: a stream the relay closed carries the relay's own reason", async () => {
  // The reference relay answers a port outside its policy with
  // RESET(BLOCKED_BY_POLICY, "port <n>"): a real peer error, not a mock one.
  const refusing = await startRelay({ allowPorts: [80], allowPrivate: true });
  try {
    const err = await run(`${base}/`, { relay: `127.0.0.1:${refusing.port}` }).then(
      () => null,
      (e) => e,
    );
    assert.ok(err, "a policy refusal resolved");
    assert.equal(err.code, -0x0104, describe(err.code));
    assert.match(
      err.stderr,
      /the peer gave a reason: code 0x0104/,
      `stderr was ${JSON.stringify(err.stderr)}`,
    );
    assert.match(err.stderr, /retry-after none/, err.stderr);
    assert.ok(
      err.stderr.includes(`reason "port ${originPort}"`),
      `the relay's words were ${JSON.stringify(err.stderr)}`,
    );

    // The same through the command line, which is what a person reads.
    const cli = await new Promise((resolve) => {
      const child = spawn(
        process.execPath,
        ["c/host.mjs", `${base}/`, "--relay", `127.0.0.1:${refusing.port}`],
        { cwd: ROOT },
      );
      let stderr = "";
      child.stderr.on("data", (d) => (stderr += d));
      child.on("close", (status) => resolve({ status, stderr }));
    });
    assert.equal(cli.status, 1, cli.stderr);
    assert.ok(
      cli.stderr.includes(`reason "port ${originPort}"`),
      `the command line printed ${JSON.stringify(cli.stderr)}`,
    );
    return err.stderr.trim();
  } finally {
    refusing.server.close();
  }
});

await test("c client: a dead destination names the destination", async () => {
  const closed = await new Promise((resolve) => {
    const probe = net.createServer();
    probe.listen(0, "127.0.0.1", () => {
      const port = probe.address().port;
      probe.close(() => resolve(port));
    });
  });
  await assert.rejects(
    run(`http://127.0.0.1:${closed}/`, { relay: localRelay }),
    (err) => /refus/i.test(err.message) && !/URL/i.test(err.message),
  );
});

async function stubCarrier(message) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  server.on("connection", (sock) => sock.send(message));
  return {
      relay: `127.0.0.1:${server.address().port}`,
      close: async () => {
        for (const client of server.clients) client.terminate();
        await new Promise((r) => server.close(r));
      },
    };
}

await test("c client: a carrier message the translator rejects keeps the peer's code", async () => {
  const stub = await stubCarrier(Buffer.alloc(1 << 20, 7));
  try {
    const err = await run("http://127.0.0.1:9/", { relay: stub.relay, timeoutMs: 5000 }).then(
      () => null,
      (e) => e,
    );
    assert.ok(err, "a carrier message of garbage resolved");
    assert.ok(err.code < 0, `code ${err.code} is not an error code (the sign was flipped)`);
    assert.match(err.message, /protocol|frame/i, err.message);
  } finally {
    await stub.close();
  }
});

await test("c client: a carrier message larger than the host scratch is refused, not fatal", async () => {
  const stub = await stubCarrier(Buffer.alloc(32 * 1024 * 1024));
  try {
    // A child process, because before the fix this throw is uncaught and takes
    // the whole process down; the suite has to outlive it to report it.
    const r = await new Promise((resolve) => {
      const child = spawn(
        process.execPath,
        ["c/host.mjs", "http://127.0.0.1:9/", "--relay", stub.relay],
        { cwd: ROOT },
      );
      let stderr = "";
      let stdout = "";
      const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
      child.stderr.on("data", (d) => (stderr += d));
      child.stdout.on("data", (d) => (stdout += d));
      child.on("close", (status) => {
        clearTimeout(timer);
        resolve({ status, stderr, stdout });
      });
    });
    assert.equal(r.status, 1, `exit ${r.status}: ${r.stderr}`);
    assert.doesNotMatch(r.stderr, /RangeError|out of bounds/, "the host died on an uncaught throw");
    assert.match(r.stderr, /carrier/i, r.stderr);
    return "a 32 MiB carrier message";
  } finally {
    await stub.close();
  }
});

rawOrigin.close();
local.server.close();
origin.close();

console.log(`\n${passed}/${passed + failed} passed`);
process.exit(failed === 0 ? 0 : 1);
