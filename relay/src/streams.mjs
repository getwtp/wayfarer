// The stream table and its forwarding, for one session.
//
// A v1 session is one carrier, so this is exactly draft 01's per-connection
// stream table. In v2 the table belongs to the session (§8.1) and every stream
// is pinned to the carrier its CONNECT arrived on (§8.3), which is the only
// difference the handlers below make: a stream-scoped frame from another
// carrier is refused rather than processed.

import net from "node:net";
import dns from "node:dns/promises";
import {
  CODE,
  ProtocolError,
  decodeConnect,
  decodeReset,
  decodeWindow,
  dataFrame,
  windowFrame,
  finFrame,
  resetFrame,
  encodeResolved,
  overCeiling,
} from "./protocol.mjs";
import { Resumption } from "./resume.mjs";
import { blockReason } from "./address.mjs";

/// The resolver a socket uses when the destination is a name. Every address
/// the resolver returns is judged here and only the ones that pass are handed
/// back, so the address that gets dialled is one the gate allowed — including
/// when the socket would have fallen back to a second address.
export function guardedLookup(log) {
  return (hostname, options, callback) => {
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
  };
}

export class StreamTable {
  constructor(session, config) {
    this.session = session;
    this.config = config;
    this.streams = new Map();
    // §8.5: one monotonic id sequence for the whole session, above the highest
    // id already used, and never reused — not across carriers, not after a reset.
    this.lastStreamId = 0;
    // §7's replay ledgers, §8.4's retained table and the handshake: one
    // responsibility, one module, so the forwarding path below stays readable.
    this.resumption = new Resumption(this);
  }

  /// The stream a frame names, or null once the fault is answered. `unknown` is
  /// draft 01's tolerance toward an id that does not exist; `misbound` is
  /// §8.3's refusal to let a carrier that is not carrying a stream touch it.
  owner(carrier, id, { unknown }) {
    const stream = this.streams.get(id);
    if (!stream) {
      if (unknown) carrier.send(resetFrame(id, CODE.INVALID_STREAM, "unknown stream"));
      return null;
    }
    // §8.3: a stream is pinned to one carrier. A frame from any other carrier,
    // or for a stream waiting on a resume, is refused and the session survives.
    // The `RESET` goes to the carrier carrying the stream, which for a stream
    // with no carrier left is the one that sent the offending frame.
    if (stream.carrier !== carrier) {
      this.abort(stream, CODE.PROTOCOL_VIOLATION, "wrong carrier", stream.carrier ?? carrier);
      return null;
    }
    return stream;
  }

  connect(carrier, f) {
    const req = decodeConnect(f.payload);
    const id = f.stream;
    if (id === 0) throw new ProtocolError("CONNECT on stream 0");
    if (id <= this.lastStreamId) throw new ProtocolError("stream id reused", CODE.INVALID_STREAM);
    // Draft 01 §6: the id is consumed by CONNECT whether the stream opens or
    // not, so every rejection below spends it and a peer cannot recycle an
    // id the client still believes is dead.
    this.lastStreamId = id;
    carrier.lastStreamId = id;
    if (carrier.streamCount >= carrier.limits.maxStreams) {
      return carrier.send(resetFrame(id, CODE.STREAM_LIMIT, "too many streams"));
    }
    if (req.proto !== 1) {
      const why = this.session.version === 1 ? "v1 supports tcp only" : "no datagram support";
      return carrier.send(resetFrame(id, CODE.BLOCKED_BY_POLICY, why));
    }
    // Draft 02 §6.3, §13: the destination-name policy, judged on the name as
    // asked and before it is resolved — an `ip` option only chooses the address
    // of a name this admits.
    const refusal = this.config.hosts.judge(req.host);
    if (refusal) {
      this.config.log("blocked", { id, host: req.host, policy: refusal.policy });
      return carrier.send(resetFrame(id, CODE.BLOCKED_BY_POLICY, refusal.reason));
    }
    if (this.config.allowPorts && !this.config.allowPorts.includes(req.port)) {
      return carrier.send(resetFrame(id, CODE.BLOCKED_BY_POLICY, `port ${req.port}`));
    }

    const stream = {
      id,
      carrier,
      socket: null,
      // draft 02 §3.5: the client's scheduling metadata, honoured from the
      // moment this stream has bytes to send.
      weight: Math.max(1, req.weight ?? 16),
      parent: req.parent ?? null,
      // The pacing group until the dial settles it: the destination as asked
      // for, so a stream has a group from the first byte it queues.
      destKey: `${req.ip ?? req.host}:${req.port}`,
      deficit: 0,
      scheduled: null,
      pending: [],
      sendWindow: carrier.limits.initStreamWindow,
      recvWindow: this.config.initStreamWindow,
      recvConsumed: 0,
      sendConsumed: 0,
      // Draft 02 §7.2, §7.4: two offsets per stream, counted from its start and
      // never renumbered. `sentOffset` is the high-water mark of bytes this
      // relay has put on a carrier; `replay` holds those bytes from
      // `consumedOffset` up, so a resume can send again exactly what the client
      // missed without touching the origin socket.
      recvOffset: 0,
      sentOffset: 0,
      consumedOffset: 0,
      replay: [],
      replayBytes: 0,
      // Bytes at the front of `pending` that are a retransmission, already in
      // `replay` and already counted in `sentOffset`.
      replayed: 0,
      resetCode: null,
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
    this.add(stream);

    // A client-supplied address wins: the relay must not resolve what the
    // client already resolved.
    const target = req.ip ?? req.host;
    const literal = net.isIP(target) !== 0;
    if (!this.config.allowPrivate && literal) {
      const why = blockReason(target);
      if (why) {
        this.drop(stream);
        this.config.log("blocked", { id, address: target, reason: why });
        return carrier.send(resetFrame(id, CODE.BLOCKED_BY_POLICY, why));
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
        ...(this.config.allowPrivate || literal ? {} : { lookup: this.config.lookup }),
      });
    } catch (err) {
      this.drop(stream);
      return carrier.send(resetFrame(id, CODE.DEST_INVALID, err.code || "bad destination"));
    }
    stream.socket = socket;
    socket.setNoDelay(true);
    socket.setTimeout(this.config.connectTimeoutMs, () => {
      stream.socket.destroy();
      carrier.send(resetFrame(id, CODE.DEST_TIMEOUT, "connect timeout"));
      this.drop(stream);
    });

    socket.on("connect", () => {
      socket.setTimeout(0);
      stream.connected = true;
      // The pacing group is the resolved destination, not the name the client
      // asked for: two names that land on one address share one budget.
      carrier.schedule.rebind(stream, `${socket.remoteAddress}:${req.port}`);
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
      if (stream.pendingBytes > this.config.maxPendingBytes && !stream.paused) {
        stream.paused = true;
        socket.pause();
      }
    });
    socket.on("end", () => {
      stream.originEnded = true;
      this.finish(stream);
    });
    socket.on("error", (err) => {
      carrier.send(resetFrame(id, socketErrorCode(err), err.reason ?? err.code ?? "socket error"));
      this.drop(stream);
    });
    socket.on("close", () => {
      stream.originEnded = true;
      this.finish(stream);
    });
  }

  data(carrier, f) {
    const stream = this.owner(carrier, f.stream, { unknown: true });
    if (!stream) return;
    if (stream.finReceived) throw new ProtocolError("DATA after FIN");

    const len = f.payload.length;
    if (len > stream.recvWindow) {
      carrier.fail(CODE.FLOW_CONTROL_ERROR, "stream window exceeded");
      return;
    }
    if (len > carrier.recvWindow) {
      carrier.fail(CODE.FLOW_CONTROL_ERROR, "session window exceeded");
      return;
    }
    stream.recvWindow -= len;
    stream.recvConsumed += len;
    stream.recvOffset += len;
    carrier.recvWindow -= len;
    carrier.recvConsumed += len;
    this.grantCarrier(carrier);
    this.session.bytesIn += len;
    if (this.config.sessionByteLimit > 0 && this.session.bytesIn > this.config.sessionByteLimit) {
      carrier.fail(CODE.THROTTLED, "retry-after=60 session quota exceeded");
      return;
    }

    if (stream.socket && !stream.socket.destroyed) {
      const ok = stream.socket.write(f.payload);
      if (!ok) {
        stream.backpressured = true;
        this.config.log("backpressure", { id: stream.id, consumed: stream.recvConsumed });
        stream.socket.once("drain", () => {
          stream.backpressured = false;
          this.config.log("drain", { id: stream.id });
          this.grant(stream);
        });
      }
    } else {
      stream.pending.push(f.payload);
    }

    this.grant(stream);
    if (f.flags & 0x01) this.fin(carrier, f.stream);
  }

  /// Connection-level credit, in bytes, on stream 0 of one carrier (§9.1).
  grantCarrier(carrier) {
    const half = Math.max(1, Math.floor(carrier.recvWindow / 2));
    if (carrier.recvConsumed >= half) {
      carrier.send(windowFrame(0, carrier.recvConsumed));
      carrier.recvWindow += carrier.recvConsumed;
      carrier.recvConsumed = 0;
    }
  }

  grant(stream) {
    if (stream.backpressured) return;
    // Half of what is *left*, never half of everything ever granted: a
    // cumulative threshold outgrows what the peer can hold and deadlocks both
    // ends. See docs/guide/testing.md.
    const half = Math.max(1, Math.floor(stream.recvWindow / 2));
    if (stream.recvConsumed >= half) {
      this.config.log("grant", { id: stream.id, inc: stream.recvConsumed });
      stream.carrier.send(windowFrame(stream.id, stream.recvConsumed));
      stream.recvWindow += stream.recvConsumed;
      stream.recvConsumed = 0;
    }
  }

  window(carrier, f) {
    const increment = decodeWindow(f.payload);
    if (f.stream === 0) {
      // §7's ceiling is every window's, the session's included. Stream 0 cannot
      // be reset, so the same overflow is the carrier's fault here — never a
      // silent widening of a window the peer could then fill.
      if (overCeiling(carrier.sendWindow, increment)) {
        return carrier.fail(CODE.FLOW_CONTROL_ERROR, "session window overflow");
      }
      carrier.sendWindow += increment;
      for (const s of this.streams.values()) if (s.carrier === carrier) this.flush(s);
      return;
    }
    // §8.3: a stream's credit is granted on the carrier carrying it, and a
    // WINDOW on any other carrier is refused exactly like the rest.
    const stream = this.owner(carrier, f.stream, { unknown: false });
    if (!stream) return;
    if (overCeiling(stream.sendWindow, increment)) {
      return this.abort(stream, CODE.FLOW_CONTROL_ERROR, "stream window overflow");
    }
    stream.sendWindow += increment;
    // §7.4: a `WINDOW` increment is the client confirming it consumed that many
    // bytes, so they never go out again — trim the replay buffer's front.
    this.resumption.confirm(stream, increment);
    this.flush(stream);
  }

  /// Queued bytes leave through the carrier's rotation, not from here: which
  /// stream's bytes go out first is a scheduling decision (§9), and this is
  /// where they become available for one.
  flush(stream) {
    if (!stream.carrier) return;
    if (stream.pendingBytes > 0) stream.carrier.schedule.ready(stream);
    else this.settle(stream);
  }

  /// A stream the rotation has emptied, or cannot serve right now: let its
  /// origin run again if the queue drained, and end it if the origin is done.
  settle(stream) {
    // §7.5: a stream with no carrier is waiting for a resume, not draining; it
    // is not parked on room a dead carrier will never give back.
    if (!stream.carrier) return;
    if (stream.paused && stream.pendingBytes <= this.config.maxPendingBytes / 2) {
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
    if (!stream.carrier) return;
    if (!stream.originEnded || stream.finSent || stream.pendingBytes > 0) return;
    if (this.streams.get(stream.id) !== stream) return;
    stream.finSent = true;
    stream.carrier.send(finFrame(stream.id));
    if (stream.finReceived) this.drop(stream);
  }

  fin(carrier, id) {
    const stream = this.owner(carrier, id, { unknown: false });
    if (!stream) return;
    stream.finReceived = true;
    if (stream.socket && !stream.socket.destroyed) stream.socket.end();
    if (stream.finSent) this.drop(stream);
  }

  reset(carrier, id, payload) {
    const stream = this.owner(carrier, id, { unknown: false });
    if (!stream) return;
    const { code, reason } = decodeReset(payload);
    this.config.log("stream reset", { streamId: id, code, reason });
    this.abort(stream, null);
  }

  /// End one stream from the relay's side. `code` sends a RESET on the carrier
  /// that carried the offending frame; a peer's RESET is answered with nothing
  /// (draft 01 §4.4).
  abort(stream, code, reason = "", carrier = stream.carrier) {
    stream.socket?.destroy();
    this.drop(stream);
    if (code !== null && carrier) carrier.send(resetFrame(stream.id, code, reason));
  }

  async resolve(carrier, payload) {
    const id = payload.readUInt32LE(0);
    const host = payload.subarray(6).toString("utf8");
    try {
      const addrs = await dns.lookup(host, { all: true });
      carrier.send(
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
      carrier.send(encodeResolved({ id, status: 1 }));
    }
  }

  get size() {
    return this.streams.size;
  }

  add(stream) {
    this.streams.set(stream.id, stream);
    stream.carrier.streamCount++;
  }

  drop(stream) {
    if (this.streams.get(stream.id) !== stream) return;
    this.streams.delete(stream.id);
    const carrier = stream.carrier;
    stream.carrier = null;
    if (carrier) {
      carrier.streamCount--;
      carrier.schedule.forget(stream);
    }
  }

  /// A carrier is gone: with `stream-resume` (§7.5) its streams are retained
  /// rather than lost, and §8.4's budgets are applied in the same step.
  release(carrier) {
    this.resumption.release(carrier);
  }

  /// §7.1: a client that sends no `RESUME` retains nothing.
  dropUnbound() {
    this.resumption.dropUnbound();
  }

  get hasUnbound() {
    return this.resumption.hasUnbound;
  }

  /// §7.2, §7.3: the `RESUME` handshake, reconciled with this table.
  resume(carrier, payload) {
    return this.resumption.resume(carrier, payload);
  }

  destroy() {
    for (const stream of this.streams.values()) stream.socket?.destroy();
    this.streams.clear();
  }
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
