// WTP relay. Accepts WebSocket carriers, speaks the protocol, dials TCP,
// forwards bytes. It never parses HTTP and cannot read what it forwards.
// Spec: docs/protocol/draft-01.md (v1) and docs/protocol/draft-02.md (v2).
//
// This file is the wiring: the server, the per-IP cap, and the counters. The
// protocol state lives in carrier.mjs (one connection), session.mjs (the
// identity across carriers) and streams.mjs (the stream table).

import { pathToFileURL } from "node:url";
import { WebSocketServer } from "ws";
import { DEFAULTS, VERSION_V2 } from "./protocol.mjs";
import { Sessions } from "./session.mjs";
import { Carrier } from "./carrier.mjs";
import { guardedLookup } from "./streams.mjs";
import { HostPolicy } from "./hosts.mjs";

export function createRelay({
  allowPorts = [443, 80],
  allowPrivate = false,
  // Draft 02 §6.3, §13: the destination names this relay serves. Both empty is
  // today's relay — any public host on an allowed port — and the startup line
  // says so, because that is an open proxy.
  allowHosts = [],
  denyHosts = [],
  maxStreams = DEFAULTS.maxStreams,
  initStreamWindow = DEFAULTS.initStreamWindow,
  initSessionWindow = DEFAULTS.initSessionWindow,
  maxFrame = DEFAULTS.maxFrame,
  connectTimeoutMs = 10_000,
  idleTimeoutMs = 60_000,
  maxPendingBytes = 4 << 20,
  // §9 and draft 02 §3.5: bytes one carrier may hold in the WebSocket ahead of
  // the socket's own drain, the service one unit of weight earns per round, and
  // whether this relay schedules by them at all (which is what it advertises).
  burstBytes = 1 << 20,
  quantumBytes = 1024,
  priority = true,
  maxConnectionsPerIp = 32,
  sessionByteLimit = 0,
  // §2.2: the newest version this relay speaks. A build that only knows v1
  // answers every client with 1 and is a v1 peer for the rest of the connection.
  maxVersion = VERSION_V2,
  // Draft 02 policy, not negotiated (§13, §8.1): how many carriers one session
  // may hold, and how long it outlives its last one waiting for a reattach.
  maxCarriersPerSession = 4,
  sessionGraceMs = 30_000,
  // §3.5.2 and §8.4: whether a session outlives its carriers at all, and
  // whether a stream survives one. Both default on, matching posthouse; turning
  // either off removes the capability as well as the behaviour, so a peer never
  // reads a promise the relay does not keep.
  sessionResume = true,
  streamResume = true,
  // §8.4's budgets for what a resume may still claim: a count, and bytes sized
  // by what the negotiated windows could ever put there (see `retainedByteCap`).
  retainedStreams = 64,
  retainedBytes = 1 << 23,
  log = () => {},
} = {}) {
  const config = {
    allowPorts,
    allowPrivate,
    hosts: new HostPolicy({ allow: allowHosts, deny: denyHosts }),
    maxStreams,
    initStreamWindow,
    initSessionWindow,
    maxFrame,
    connectTimeoutMs,
    idleTimeoutMs,
    maxPendingBytes,
    burstBytes,
    quantumBytes,
    priority,
    sessionByteLimit,
    maxVersion,
    maxCarriersPerSession,
    sessionGraceMs,
    sessionResume,
    streamResume,
    retainedStreams,
    retainedBytes,
    // §8.4: a cap above what the windows could ever retain cannot bind, and one
    // below it is the relay choosing to forget sooner. Same rule as posthouse.
    retainedByteCap: Math.min(
      retainedBytes,
      Math.max(1, maxStreams) * Math.max(0, initStreamWindow),
    ),
    log,
    lookup: guardedLookup(log),
  };

  const wss = new WebSocketServer({
    noServer: true,
    handleProtocols: (protocols) =>
      protocols.has("wayfarer-transport") ? "wayfarer-transport" : false,
    // Clients may coalesce many frames into one message, so this is not maxFrame.
    maxPayload: Math.max(maxFrame * 32, 1 << 20),
  });

  const sessions = new Sessions(config);
  const carriers = new Set();
  const perIp = new Map();

  wss.on("connection", (ws, req) => {
    const ip = req.socket.remoteAddress ?? "unknown";
    const carrier = new Carrier({ ws, ip, config, sessions, log });
    carriers.add(carrier);
    perIp.set(ip, (perIp.get(ip) ?? 0) + 1);
    ws.on("close", () => {
      carriers.delete(carrier);
      const left = (perIp.get(ip) ?? 1) - 1;
      if (left <= 0) perIp.delete(ip);
      else perIp.set(ip, left);
    });
    carrier.start();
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
    const streams = [];
    const carrierState = [];
    for (const session of sessions) {
      for (const stream of session.streams.streams.values()) {
        streams.push({
          id: stream.id,
          pending: stream.pendingBytes,
          sendWindow: stream.sendWindow,
          recvWindow: stream.recvWindow,
          paused: stream.paused,
          backpressured: stream.backpressured,
          finSent: stream.finSent,
          finRecv: stream.finReceived,
        });
      }
      for (const carrier of session.carriers) {
        carrierState.push({
          version: carrier.version,
          sendWindow: carrier.sendWindow,
          recvWindow: carrier.recvWindow,
          recvConsumed: carrier.recvConsumed,
          streams: carrier.streamCount,
        });
      }
    }
    const first = [...sessions].find((s) => s.carriers.size > 0) ?? [...sessions][0];
    const carrier = first ? [...first.carriers][0] : null;
    return {
      sessionSendWindow: carrier?.sendWindow ?? 0,
      sessionRecvWindow: carrier?.recvWindow ?? 0,
      sessionRecvConsumed: carrier?.recvConsumed ?? 0,
      carriers: carrierState,
      streams,
    };
  }

  function stats() {
    let streams = 0;
    let pendingBytes = 0;
    let bytesIn = 0;
    let bytesOut = 0;
    for (const session of sessions) {
      streams += session.streams.size;
      bytesIn += session.bytesIn;
      bytesOut += session.bytesOut;
      for (const stream of session.streams.streams.values()) {
        pendingBytes += stream.pendingBytes;
      }
    }
    return { sessions: sessions.size, carriers: carriers.size, streams, pendingBytes, bytesIn, bytesOut };
  }

  return { wss, handleUpgrade, stats, debug };
}

// CLI: node src/relay.mjs [port]
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const http = (await import("node:http")).default;
  const argv = process.argv.slice(2);
  const port = Number(argv.find((a) => /^\d+$/.test(a)) ?? 8081);
  const allowPrivate = argv.includes("--allow-private");
  const portsFlag = argv.find((a) => a.startsWith("--ports="));
  const allowPorts = portsFlag
    ? portsFlag.slice("--ports=".length) === "any"
      ? null
      : portsFlag.slice("--ports=".length).split(",").map(Number)
    : [443, 80];
  // §6.3, §13. `any` is the explicit spelling of no allowlist, the way
  // `--ports=any` is; absent is the same relay, and the line below says which.
  const list = (name) => {
    const found = argv.find((a) => a.startsWith(`--${name}=`));
    if (!found) return [];
    const value = found.slice(name.length + 3);
    if (value.trim().toLowerCase() === "any") return [];
    return value.split(",").map((entry) => entry.trim()).filter(Boolean);
  };
  const allowHosts = list("allow-hosts");
  const denyHosts = list("deny-hosts");
  const relay = createRelay({
    allowPrivate,
    allowPorts,
    allowHosts,
    denyHosts,
    log: (k, v) => console.log(k, v),
  });
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("wayfarer relay\n");
  });
  server.on("upgrade", relay.handleUpgrade);
  server.listen(port, () =>
    console.log(
      `relay listening on :${port} ports=${allowPorts ? allowPorts.join(",") : "any"} private=${allowPrivate} allow_hosts=${allowHosts.length ? allowHosts.join(",") : "any"} deny_hosts=${denyHosts.length}${allowHosts.length ? "" : " (an open proxy: any public host on an allowed port)"}`,
    ),
  );
}
