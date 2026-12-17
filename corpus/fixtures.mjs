// Synthetic origins for the channel corpus.
//
// One local HTTP server per case, with a request log that tells traffic the
// worker carried apart from traffic that escaped to the origin directly. The
// worker stamps its own User-Agent, so the origin is the witness: nothing in
// the service worker or the relay has to cooperate with the test.

import http from "node:http";
import crypto from "node:crypto";

const WORKER_UA = /wayfarer-browser/;

export async function startOrigin() {
  const log = [];
  let routes = {};
  let sockets = {};
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    log.push({
      method: req.method,
      path: url.pathname + url.search,
      via: WORKER_UA.test(req.headers["user-agent"] ?? "") ? "worker" : "direct",
      headers: req.headers,
    });
    const handler = routes[url.pathname];
    if (!handler) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("no route\n");
      return;
    }
    const entry = log[log.length - 1];
    try {
      handler(req, res, url, entry);
    } catch (err) {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end(String(err && err.stack));
    }
  });
  // A socket is its own channel, and a service worker never sees it: the
  // handshake is logged like any other request so a case can say which side of
  // the prefix it arrived on.
  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    log.push({
      method: "UPGRADE",
      path: url.pathname + url.search,
      via: WORKER_UA.test(req.headers["user-agent"] ?? "") ? "worker" : "direct",
      headers: req.headers,
    });
    const handler = sockets[url.pathname];
    if (!handler) {
      socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
      return;
    }
    handler(req, socket, head);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: server.address().port,
    log,
    setRoutes(map) {
      routes = map;
    },
    setSockets(map) {
      sockets = map;
    },
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(resolve);
      }),
  };
}

// --- what a route can be beyond text and json ------------------------------

export const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");

/**
 * A fixed-length body with real Range support. A media element and a resuming
 * download both ask in ranges, so the fixture has to answer them the way an
 * origin does — 206 with the slice and the range it actually sent.
 */
export const file = (bytes, type) => (req, res) => {
  const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
  if (!range) {
    res.writeHead(200, {
      "content-type": type,
      "content-length": bytes.length,
      "accept-ranges": "bytes",
      "cache-control": "no-store",
    });
    res.end(bytes);
    return;
  }
  const start = Number(range[1]);
  const end = range[2] === "" ? bytes.length - 1 : Math.min(Number(range[2]), bytes.length - 1);
  if (start >= bytes.length || start > end) {
    res.writeHead(416, { "content-range": `bytes */${bytes.length}` });
    res.end();
    return;
  }
  const slice = bytes.subarray(start, end + 1);
  res.writeHead(206, {
    "content-type": type,
    "content-range": `bytes ${start}-${end}/${bytes.length}`,
    "content-length": slice.length,
    "accept-ranges": "bytes",
    "cache-control": "no-store",
  });
  res.end(slice);
};

/**
 * A WebSocket echo, hand-rolled so the corpus keeps one dependency. Frames are
 * small and unmasked on the way back; a close or a ping is answered in kind.
 */
export const webSocketEcho = () => (_req, socket) => {
  const accept = crypto
    .createHash("sha1")
    .update(`${_req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest("base64");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  let buffer = Buffer.alloc(0);
  socket.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      const frame = readFrame(buffer);
      if (!frame) return;
      buffer = buffer.subarray(frame.consumed);
      if (frame.opcode === 0x8) {
        socket.end();
        return;
      }
      if (frame.opcode === 0x9) {
        socket.write(writeFrame(0xa, frame.payload));
        continue;
      }
      if (frame.opcode === 0x1) socket.write(writeFrame(0x1, frame.payload));
    }
  });
  socket.on("error", () => {});
};

function readFrame(buffer) {
  if (buffer.length < 2) return null;
  const opcode = buffer[0] & 0x0f;
  const masked = (buffer[1] & 0x80) !== 0;
  let length = buffer[1] & 0x7f;
  let at = 2;
  if (length === 126) {
    if (buffer.length < 4) return null;
    length = buffer.readUInt16BE(2);
    at = 4;
  }
  const maskAt = at;
  if (masked) at += 4;
  if (buffer.length < at + length) return null;
  const payload = Buffer.from(buffer.subarray(at, at + length));
  if (masked) {
    for (let i = 0; i < payload.length; i++) payload[i] ^= buffer[maskAt + (i % 4)];
  }
  return { opcode, payload, consumed: at + length };
}

function writeFrame(opcode, payload) {
  if (payload.length < 126) return Buffer.concat([Buffer.from([0x80 | opcode, payload.length]), payload]);
  const head = Buffer.alloc(4);
  head[0] = 0x80 | opcode;
  head[1] = 126;
  head.writeUInt16BE(payload.length, 2);
  return Buffer.concat([head, payload]);
}

export const page = (title, body, head = "") => (req, res) => {
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(
    `<!doctype html><meta charset="utf-8"><title>${title}</title>${head}<body>${body}</body>`,
  );
};

export const text = (type, body, status = 200) => (req, res) => {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
  res.end(body);
};

export const json = (value) => text("application/json", JSON.stringify(value));
