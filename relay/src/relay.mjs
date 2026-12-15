// WTP v1 relay. Accepts a WebSocket, speaks the protocol, dials TCP, forwards bytes.
// It never parses HTTP and cannot read what it forwards. Spec: docs/protocol/draft-01.md

import net from "node:net";
import dns from "node:dns/promises";
import { pathToFileURL } from "node:url";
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
import { blockReason } from "./address.mjs";

export function createRelay({
  allowPorts = [443, 80],
  allowPrivate = false,
  maxStreams = DEFAULTS.maxStreams,
  initStreamWindow = DEFAULTS.initStreamWindow,
  initSessionWindow = DEFAULTS.initSessionWindow,
  maxFrame = DEFAULTS.maxFrame,
  connectTimeoutMs = 10_000,
  idleTimeoutMs = 60_000,
  maxPendingBytes = 4 << 20,
  maxConnectionsPerIp = 32,
  sessionByteLimit = 0,
  log = () => {},
} = {}) {
  const wss = new WebSocketServer({
    noServer: true,
    handleProtocols: (protocols) =>
      protocols.has("wayfarer-transport") ? "wayfarer-transport" : false,
    // Clients may coalesce many frames into one message, so this is not maxFrame.
    maxPayload: Math.max(maxFrame * 32, 1 << 20),
  });

  const sessions = new Set();
  const perIp = new Map();

  wss.on("connection", (ws, req) => {
    const ip = req.socket.remoteAddress ?? "unknown";
    const session = new Session(ws, ip);
    sessions.add(session);
    perIp.set(ip, (perIp.get(ip) ?? 0) + 1);
    ws.on("close", () => {
      sessions.delete(session);
      const left = (perIp.get(ip) ?? 1) - 1;
      if (left <= 0) perIp.delete(ip);
      else perIp.set(ip, left);
    });
    session.start();
  });

  function handleUpgrade(req, socket, head) {
    const ip = socket.remoteAddress ?? "unknown";
    if ((perIp.get(ip) ?? 0) >= maxConnectionsPerIp) {
      socket.write("HTTP/1.1 429 Too Many Requests\r\nconnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  }

  /// Per-stream state, for diagnosing a stall. Not used in production paths.
  function debug() {
    const out = [];
    for (const s of sessions) {
      for (const st of s.streams.values()) {
        out.push({
          id: st.id,
          pending: st.pendingBytes,
          sendWindow: st.sendWindow,
          recvWindow: st.recvWindow,
          paused: st.paused,
          backpressured: st.backpressured,
          finSent: st.finSent,
          finRecv: st.finReceived,
        });
      }
    }
    const first = [...sessions][0];
    return {
      sessionSendWindow: first?.sessionSendWindow ?? 0,
      sessionRecvWindow: first?.sessionRecvWindow ?? 0,
      sessionRecvConsumed: first?.sessionRecvConsumed ?? 0,
      streams: out,
    };
  }

  function stats() {
    let streams = 0;
    let pendingBytes = 0;
    let bytesIn = 0;
    let bytesOut = 0;
    for (const s of sessions) {
      streams += s.streams.size;
      bytesIn += s.bytesIn;
      bytesOut += s.bytesOut;
      for (const stream of s.streams.values()) pendingBytes += stream.pendingBytes;
    }
    return { sessions: sessions.size, streams, pendingBytes, bytesIn, bytesOut };
  }

  /// The resolver a socket uses when the destination is a name. Every address
  /// the resolver returns is judged here and only the ones that pass are handed
  /// back, so the address that gets dialled is one the gate allowed — including
  /// when the socket would have fallen back to a second address.
  function guardedLookup(hostname, options, callback) {
    dns.lookup(hostname, { family: options?.family ?? 0, all: true }).then(
      (addresses) => {
        const allowed = [];
        let refused = null;
        for (const entry of addresses) {
          const why = blockReason(entry.address);
          if (why) refused ??= { address: entry.address, why };
          else allowed.push(entry);
        }
        if (allowed.length === 0) {
          log("blocked", { hostname, address: refused?.address, reason: refused?.why });
          return callback(
            Object.assign(new Error(`blocked destination ${hostname}`), {
              code: "EBLOCKED",
              reason: refused?.why ?? "no address",
            }),
          );
        }
        if (options?.all) return callback(null, allowed);
        callback(null, allowed[0].address, allowed[0].family);
      },
      (err) => callback(err),
    );
  }

  class Session {
    constructor(ws, ip) {
      this.ws = ws;
      this.ip = ip;
      this.bytesIn = 0;
      this.bytesOut = 0;
      this.streams = new Map();
      this.sessionSendWindow = 0;
      this.sessionRecvWindow = initSessionWindow;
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
      // Draft 01 §6: the id is consumed by CONNECT whether the stream opens or
      // not, so every rejection below spends it and a peer cannot recycle an
      // id the client still believes is dead.
      this.lastStreamId = id;
      if (this.streams.size >= maxStreams) {
        return this.send(resetFrame(id, CODE.STREAM_LIMIT, "too many streams"));
      }
      if (req.proto !== 1) {
        return this.send(resetFrame(id, CODE.BLOCKED_BY_POLICY, "v1 supports tcp only"));
      }
      if (allowPorts && !allowPorts.includes(req.port)) {
        return this.send(resetFrame(id, CODE.BLOCKED_BY_POLICY, `port ${req.port}`));
      }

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
        originEnded: false,
        backpressured: false,
        paused: false,
        pendingBytes: 0,
        bytesIn: 0,
        bytesOut: 0,
      };
      this.streams.set(id, stream);

      // A client-supplied address wins: the relay must not resolve what the
      // client already resolved.
      const target = req.ip ?? req.host;
      const literal = net.isIP(target) !== 0;
      if (!allowPrivate && literal) {
        const why = blockReason(target);
        if (why) {
          this.streams.delete(id);
          log("blocked", { id, address: target, reason: why });
          return this.send(resetFrame(id, CODE.BLOCKED_BY_POLICY, why));
        }
      }

      let socket;
      try {
        socket = net.connect({
          host: target,
          port: req.port,
          // Names are resolved and judged before a socket exists: the lookup
          // below drops every address the gate refuses, so the socket is never
          // offered one, whichever address it would have fallen back to.
          ...(allowPrivate || literal ? {} : { lookup: guardedLookup }),
        });
      } catch (err) {
        this.streams.delete(id);
        return this.send(resetFrame(id, CODE.DEST_INVALID, err.code || "bad destination"));
      }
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
        stream.pendingBytes += chunk.length;
        stream.bytesOut += chunk.length;
        this.flush(stream);
        // The client may be slower than the origin. Cap what we hold for it and
        // stop reading the socket until the queue drains; flow control alone
        // bounds the wire, not our memory.
        if (stream.pendingBytes > maxPendingBytes && !stream.paused) {
          stream.paused = true;
          socket.pause();
        }
      });
      socket.on("end", () => {
        stream.originEnded = true;
        this.finish(stream);
      });
      socket.on("error", (err) => {
        this.send(resetFrame(id, socketErrorCode(err), err.reason ?? err.code ?? "socket error"));
        this.streams.delete(id);
      });
      socket.on("close", () => {
        stream.originEnded = true;
        this.finish(stream);
      });
    }

    onData(f) {
      const stream = this.streams.get(f.stream);
      if (!stream) return this.send(resetFrame(f.stream, CODE.INVALID_STREAM, "unknown stream"));
      if (stream.finReceived) throw new ProtocolError("DATA after FIN");

      const len = f.payload.length;
      if (len > stream.recvWindow) {
        return this.fail(CODE.FLOW_CONTROL_ERROR, "stream window exceeded");
      }
      if (len > this.sessionRecvWindow) {
        return this.fail(CODE.FLOW_CONTROL_ERROR, "session window exceeded");
      }
      stream.recvWindow -= len;
      stream.recvConsumed += len;
      this.sessionRecvWindow -= len;
      this.sessionRecvConsumed += len;
      this.grantSession();
      this.bytesIn += len;
      if (sessionByteLimit > 0 && this.bytesIn > sessionByteLimit) {
        return this.fail(CODE.THROTTLED, "retry-after=60 session quota exceeded");
      }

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

    /// Connection-level credit, in bytes, on stream 0.
    grantSession() {
      const half = Math.max(1, Math.floor(this.sessionRecvWindow / 2));
      if (this.sessionRecvConsumed >= half) {
        this.send(windowFrame(0, this.sessionRecvConsumed));
        this.sessionRecvWindow += this.sessionRecvConsumed;
        this.sessionRecvConsumed = 0;
      }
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
        stream.pendingBytes -= take;
        stream.bytesIn += take;
        this.bytesOut += take;
        if (take === chunk.length) stream.pending.shift();
        else stream.pending[0] = chunk.subarray(take);
      }
      if (stream.paused && stream.pendingBytes <= maxPendingBytes / 2) {
        stream.paused = false;
        stream.socket?.resume();
      }
      this.finish(stream);
    }

    /// The origin is done and everything it sent has left the queue: now, and
    /// only now, the peer may see end of stream. Sending FIN when the origin
    /// ends truncates any response larger than the client's window, and the
    /// bytes left in the queue would arrive after FIN, which is illegal.
    finish(stream) {
      if (!stream.originEnded || stream.finSent || stream.pendingBytes > 0) return;
      if (this.streams.get(stream.id) !== stream) return;
      stream.finSent = true;
      this.send(finFrame(stream.id));
      if (stream.finReceived) this.streams.delete(stream.id);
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

  return { wss, handleUpgrade, stats, debug };
}

/// A socket error becomes a WTP code: a destination the gate refused keeps its
/// policy code, a name that did not resolve is a DNS failure, and the rest are
/// dial failures.
function socketErrorCode(err) {
  if (err.code === "EBLOCKED") return CODE.BLOCKED_BY_POLICY;
  if (err.code === "ENOTFOUND" || err.code === "EAI_AGAIN" || err.code === "EAI_FAIL") {
    return CODE.DNS_FAILURE;
  }
  if (err.code === "ECONNREFUSED") return CODE.DEST_REFUSED;
  return CODE.DEST_UNREACHABLE;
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
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const http = (await import("node:http")).default;
  const argv = process.argv.slice(2);
  const port = Number(argv.find((a) => /^\d+$/.test(a)) ?? 8081);
  const allowPrivate = argv.includes("--allow-private");
  const portsFlag = argv.find((a) => a.startsWith("--ports="));
  const allowPorts = portsFlag
    ? portsFlag.slice("--ports=".length).split(",").map(Number)
    : [443, 80];
  const relay = createRelay({ allowPrivate, allowPorts, log: (k, v) => console.log(k, v) });
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("wayfarer relay\n");
  });
  server.on("upgrade", relay.handleUpgrade);
  server.listen(port, () =>
    console.log(`relay listening on :${port} ports=${allowPorts.join(",")} private=${allowPrivate}`),
  );
}
