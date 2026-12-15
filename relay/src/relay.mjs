// WTP v1 relay. Accepts a WebSocket, speaks the protocol, dials TCP, forwards bytes.
// It never parses HTTP and cannot read what it forwards. Spec: docs/protocol/draft-01.md

import net from "node:net";
import dns from "node:dns/promises";
import { WebSocketServer } from "ws";
import {
  PREFACE,
  VERSION,
  T,
  CODE,
  DEFAULTS,
  ProtocolError,
  encodeFrame,
  decodeMessage,
  helloFrame,
  decodeHello,
  decodeConnect,
  dataFrame,
  windowFrame,
  finFrame,
  resetFrame,
  pongFrame,
  goawayFrame,
  errorFrame,
  encodeResolved,
  decodeReset,
  decodeWindow,
} from "./protocol.mjs";

const PRIVATE_V4 = [
  ["10.0.0.0", 8],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["0.0.0.0", 8],
];

function isPrivateV4(addr) {
  const n = addr.split(".").reduce((acc, o) => acc * 256 + Number(o), 0);
  return PRIVATE_V4.some(([base, bits]) => {
    const b = base.split(".").reduce((acc, o) => acc * 256 + Number(o), 0);
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return (n & mask) === (b & mask);
  });
}

function isPrivateV6(addr) {
  const a = addr.toLowerCase();
  return a === "::1" || a.startsWith("fc") || a.startsWith("fd") || a.startsWith("fe80");
}

export function createRelay({
  allowPorts = [443, 80],
  allowPrivate = false,
  maxStreams = DEFAULTS.maxStreams,
  initStreamWindow = DEFAULTS.initStreamWindow,
  initSessionWindow = DEFAULTS.initSessionWindow,
  maxFrame = DEFAULTS.maxFrame,
  connectTimeoutMs = 10_000,
  idleTimeoutMs = 60_000,
  log = () => {},
} = {}) {
  const wss = new WebSocketServer({
    noServer: true,
    handleProtocols: (protocols) =>
      protocols.has("wayfarer-transport") ? "wayfarer-transport" : false,
    maxPayload: maxFrame * 4,
  });

  wss.on("connection", (ws) => new Session(ws).start());

  function handleUpgrade(req, socket, head) {
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  }

  class Session {
    constructor(ws) {
      this.ws = ws;
      this.streams = new Map();
      this.sessionSendWindow = 0;
      this.sessionRecvConsumed = 0;
      this.hellod = false;
      this.lastStreamId = 0;
      this.closed = false;
      this.idle = null;
    }

    start() {
      this.ws.binaryType = "arraybuffer";
      this.ws.on("message", (data, isBinary) => {
        if (!isBinary) return this.fail(CODE.PROTOCOL_VIOLATION, "text frame");
        this.touch();
        try {
          this.onMessage(Buffer.from(data));
        } catch (err) {
          if (err instanceof ProtocolError) this.fail(err.code, err.message);
          else {
            log("internal", err);
            this.fail(CODE.INTERNAL, err.message);
          }
        }
      });
      this.ws.on("close", () => this.cleanup());
      this.ws.on("error", () => this.cleanup());
      this.touch();

      this.send(
        Buffer.concat([
          PREFACE,
          helloFrame({
            version: VERSION,
            maxStreams,
            initStreamWindow,
            initSessionWindow,
            maxFrame,
            maxDatagram: 0,
            caps: [
              { id: 0x0001, value: Buffer.from([1]) },
              { id: 0x0004, value: Buffer.alloc(0) },
            ],
          }),
        ]),
      );
    }

    touch() {
      clearTimeout(this.idle);
      this.idle = setTimeout(() => {
        this.send(goawayFrame(this.lastStreamId, CODE.THROTTLED, "idle timeout"));
        this.ws.close();
      }, idleTimeoutMs);
      this.idle.unref?.();
    }

    send(buf) {
      if (this.ws.readyState === 1) this.ws.send(buf);
    }

    onMessage(buf) {
      let frames;
      if (!this.hellod) {
        if (buf.length < PREFACE.length) throw new ProtocolError("short preface");
        if (!buf.subarray(0, PREFACE.length).equals(PREFACE)) {
          throw new ProtocolError("bad preface");
        }
        frames = decodeMessage(buf.subarray(PREFACE.length), maxFrame);
      } else {
        frames = decodeMessage(buf, maxFrame);
      }

      for (const f of frames) {
        if (!this.hellod) {
          if (f.type !== T.HELLO) throw new ProtocolError("expected HELLO");
          this.onHello(f.payload);
          continue;
        }
        this.onFrame(f);
      }
    }

    onHello(payload) {
      const h = decodeHello(payload);
      if (h.version < VERSION) {
        this.fail(CODE.UNSUPPORTED_VERSION, `supported: ${VERSION}`);
        return;
      }
      this.client = h;
      this.sessionSendWindow = h.initSessionWindow;
      this.hellod = true;
    }

    onFrame(f) {
      switch (f.type) {
        case T.CONNECT:
          return this.onConnect(f);
        case T.DATA:
          return this.onData(f);
        case T.WINDOW:
          return this.onWindow(f);
        case T.FIN:
          return this.onFin(f.stream);
        case T.RESET:
          return this.onReset(f.stream, decodeReset(f.payload));
        case T.PING:
          return this.send(pongFrame(f.payload));
        case T.PONG:
          return;
        case T.RESOLVE:
          return this.onResolve(f.payload);
        case T.GOAWAY:
          return this.shutdown("peer goaway");
        case T.DATAGRAM:
          return this.send(resetFrame(f.stream, CODE.BLOCKED_BY_POLICY, "v1 has no datagrams"));
        default:
          return; // unknown frames are ignored by design
      }
    }

    onConnect(f) {
      const req = decodeConnect(f.payload);
      const id = f.stream;
      if (id === 0) throw new ProtocolError("CONNECT on stream 0");
      if (id <= this.lastStreamId) throw new ProtocolError("stream id reused", CODE.INVALID_STREAM);
      if (this.streams.size >= maxStreams) {
        return this.send(resetFrame(id, CODE.STREAM_LIMIT, "too many streams"));
      }
      if (req.proto !== 1) {
        return this.send(resetFrame(id, CODE.BLOCKED_BY_POLICY, "v1 supports tcp only"));
      }
      if (allowPorts && !allowPorts.includes(req.port)) {
        return this.send(resetFrame(id, CODE.BLOCKED_BY_POLICY, `port ${req.port}`));
      }
      this.lastStreamId = id;

      const stream = {
        id,
        socket: null,
        pending: [],
        sendWindow: this.client.initStreamWindow,
        recvWindow: initStreamWindow,
        recvConsumed: 0,
        sendConsumed: 0,
        connected: false,
        finSent: false,
        finReceived: false,
        backpressured: false,
        queuedBytes: 0,
      };
      this.streams.set(id, stream);

      const socket = net.connect({ host: req.host, port: req.port });
      stream.socket = socket;
      socket.setNoDelay(true);
      socket.setTimeout(connectTimeoutMs, () => {
        stream.socket.destroy();
        this.send(resetFrame(id, CODE.DEST_TIMEOUT, "connect timeout"));
        this.streams.delete(id);
      });

      socket.on("connect", () => {
        socket.setTimeout(0);
        stream.connected = true;
        this.flush(stream);
      });
      socket.on("data", (chunk) => {
        stream.pending.push(chunk);
        this.flush(stream);
      });
      socket.on("end", () => {
        if (!stream.finSent) {
          stream.finSent = true;
          this.send(finFrame(id));
        }
      });
      socket.on("error", (err) => {
        const code = err.code === "ECONNREFUSED" ? CODE.DEST_REFUSED : CODE.DEST_UNREACHABLE;
        this.send(resetFrame(id, code, err.code || "socket error"));
        this.streams.delete(id);
      });
      socket.on("close", () => {
        if (stream.finSent) this.streams.delete(id);
        else {
          stream.finSent = true;
          this.send(finFrame(id));
          this.streams.delete(id);
        }
      });

      if (!allowPrivate) {
        const check = (addr) => {
          const bad = addr.includes(":") ? isPrivateV6(addr) : isPrivateV4(addr);
          if (bad) {
            socket.destroy();
            this.streams.delete(id);
            this.send(resetFrame(id, CODE.BLOCKED_BY_POLICY, "private address"));
            return false;
          }
          return true;
        };
        stream.checkAddress = check;
      }
    }

    onData(f) {
      const stream = this.streams.get(f.stream);
      if (!stream) return this.send(resetFrame(f.stream, CODE.INVALID_STREAM, "unknown stream"));
      if (stream.finReceived) throw new ProtocolError("DATA after FIN");

      const len = f.payload.length;
      if (len > stream.recvWindow) {
        return this.fail(CODE.FLOW_CONTROL_ERROR, "stream window exceeded");
      }
      stream.recvWindow -= len;
      stream.recvConsumed += len;
      this.sessionRecvConsumed += len;

      if (stream.socket && !stream.socket.destroyed) {
        const ok = stream.socket.write(f.payload);
        if (!ok) {
          stream.backpressured = true;
          log("backpressure", { id: stream.id, consumed: stream.recvConsumed });
          stream.socket.once("drain", () => {
            stream.backpressured = false;
            log("drain", { id: stream.id });
            this.grant(stream);
          });
        }
      } else {
        stream.pending.push(f.payload);
      }

      this.grant(stream);
      if (f.flags & 0x01) this.onFin(f.stream);
    }

    grant(stream) {
      if (stream.backpressured) return;
      // Half of what is *left*, never half of everything ever granted: a
      // cumulative threshold outgrows what the peer can hold and deadlocks both
      // ends. See docs/guide/testing.md.
      const half = Math.max(1, Math.floor(stream.recvWindow / 2));
      if (stream.recvConsumed >= half) {
        log("grant", { id: stream.id, inc: stream.recvConsumed });
        this.send(windowFrame(stream.id, stream.recvConsumed));
        stream.recvWindow += stream.recvConsumed;
        stream.recvConsumed = 0;
      }
    }

    onWindow(f) {
      if (f.stream === 0) {
        this.sessionSendWindow += decodeWindow(f.payload);
        for (const s of this.streams.values()) this.flush(s);
        return;
      }
      const stream = this.streams.get(f.stream);
      if (!stream) return;
      stream.sendWindow += decodeWindow(f.payload);
      this.flush(stream);
    }

    flush(stream) {
      while (stream.pending.length > 0) {
        const allowed = Math.min(stream.sendWindow, this.sessionSendWindow, maxFrame);
        if (allowed <= 0) return;
        const chunk = stream.pending[0];
        const take = Math.min(allowed, chunk.length);
        const piece = take === chunk.length ? chunk : chunk.subarray(0, take);
        this.send(dataFrame(stream.id, piece));
        stream.sendWindow -= take;
        this.sessionSendWindow -= take;
        if (take === chunk.length) stream.pending.shift();
        else stream.pending[0] = chunk.subarray(take);
      }
    }

    onFin(streamId) {
      const stream = this.streams.get(streamId);
      if (!stream) return;
      stream.finReceived = true;
      if (stream.socket && !stream.socket.destroyed) stream.socket.end();
      if (stream.finSent) this.streams.delete(streamId);
    }

    onReset(streamId, { code, reason }) {
      const stream = this.streams.get(streamId);
      if (!stream) return;
      stream.socket?.destroy();
      this.streams.delete(streamId);
      log("stream reset", { streamId, code, reason });
    }

    async onResolve(payload) {
      const id = payload.readUInt32LE(0);
      const host = payload.subarray(6).toString("utf8");
      try {
        const addrs = await dns.lookup(host, { all: true });
        this.send(
          encodeResolved({
            id,
            status: 0,
            entries: addrs.slice(0, 8).map((a) => ({
              family: a.family === 6 ? 6 : 4,
              ttl: 60,
              addr: a.family === 6 ? ipv6ToBytes(a.address) : a.address.split(".").map(Number),
            })),
          }),
        );
      } catch {
        this.send(encodeResolved({ id, status: 1 }));
      }
    }

    fail(code, reason) {
      log("fatal", { code, reason });
      this.send(errorFrame(code, reason || ""));
      this.ws.close();
    }

    shutdown(reason) {
      this.send(goawayFrame(this.lastStreamId, CODE.PROTOCOL_VIOLATION, reason));
      this.ws.close();
    }

    cleanup() {
      if (this.closed) return;
      this.closed = true;
      clearTimeout(this.idle);
      for (const s of this.streams.values()) s.socket?.destroy();
      this.streams.clear();
    }
  }

  return { wss, handleUpgrade };
}

function ipv6ToBytes(addr) {
  const [head, tail] = addr.split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const fill = new Array(8 - h.length - t.length).fill("0");
  const groups = [...h, ...fill, ...t];
  const out = Buffer.alloc(16);
  groups.forEach((g, i) => out.writeUInt16BE(parseInt(g || "0", 16), i * 2));
  return out;
}

// CLI: node src/relay.mjs [port]
if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, "/")}`) {
  const http = (await import("node:http")).default;
  const port = Number(process.argv[2] || 8081);
  const relay = createRelay({ log: (k, v) => console.log(k, v) });
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("wayfarer relay\n");
  });
  server.on("upgrade", relay.handleUpgrade);
  server.listen(port, () => console.log(`relay listening on :${port}`));
}
