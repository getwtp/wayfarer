// One carrier: a single WebSocket with its own HELLO, windows, PING state and
// lifetime (draft 02 §1, §8.2). It carries frames for the streams pinned to it
// and hands everything stream-scoped to its session's stream table.
//
// Draft 01 says two HELLOs are exchanged and nothing else may be sent until
// then. The relay answers the client's HELLO rather than speaking first: the
// version the answer settles decides the caps encoding (§3.4), so it cannot be
// written before the client's offer is read.

import {
  PREFACE,
  VERSION_V2,
  T,
  CODE,
  ProtocolError,
  decodeMessage,
  decodeHelloHeader,
  decodeCaps,
  helloFrame,
  pongFrame,
  goawayFrame,
  errorFrame,
  resetFrame,
} from "./protocol.mjs";
import { selectVersion, offerCapsVersion, checkCaps, serverCaps } from "./negotiate.mjs";
import { CarrierSchedule, DEFAULT_BURST, DEFAULT_QUANTUM } from "./schedule.mjs";

export class Carrier {
  constructor({ ws, ip, config, sessions, log }) {
    this.ws = ws;
    this.ip = ip;
    this.config = config;
    this.sessions = sessions;
    this.log = log;
    this.session = null;
    this.version = null;
    this.limits = null;
    this.hellod = false;
    this.greeted = false;
    this.closed = false;
    this.idle = null;
    // §7.1: `RESUME` is the first frame after `HELLO` on a session that
    // negotiated `stream-resume`, and it is once per carrier.
    this.resumeSeen = false;
    // Per carrier, because every carrier has its own HELLO (§8.2, §11).
    this.sendWindow = 0;
    this.recvWindow = config.initSessionWindow;
    this.recvConsumed = 0;
    this.streamCount = 0;
    this.lastStreamId = 0;
    // draft 02 §3.5: the sender that advertises `priority = 1` is the sender
    // that schedules by weight and parent, so the rotation lives here.
    this.schedule = new CarrierSchedule(this, {
      burstBytes: config.burstBytes ?? DEFAULT_BURST,
      quantum: config.quantumBytes ?? DEFAULT_QUANTUM,
    });
  }

  /// How many more bytes may be written into the WebSocket before its own buffer
  /// is full enough to cost another stream latency: the burst window (§9).
  burstRoom(cap) {
    return cap - this.ws.bufferedAmount;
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
          this.log("internal", err);
          this.fail(CODE.INTERNAL, err.message);
        }
      }
    });
    this.ws.on("close", () => this.cleanup());
    this.ws.on("error", () => this.cleanup());
    this.touch();
  }

  touch() {
    clearTimeout(this.idle);
    this.idle = setTimeout(() => {
      this.send(goawayFrame(this.lastStreamId, CODE.THROTTLED, "idle timeout"));
      this.ws.close();
    }, this.config.idleTimeoutMs);
    this.idle.unref?.();
  }

  send(buf) {
    if (this.ws.readyState !== 1) return;
    // §2.1: the preface is the first bytes of the stream, inside the first
    // binary message — and an ERROR before any HELLO is still the first one.
    if (!this.greeted) {
      buf = Buffer.concat([PREFACE, buf]);
      this.greeted = true;
    }
    this.ws.send(buf);
  }

  onMessage(buf) {
    let frames;
    if (!this.hellod) {
      if (buf.length < PREFACE.length) throw new ProtocolError("short preface");
      if (!buf.subarray(0, PREFACE.length).equals(PREFACE)) {
        throw new ProtocolError("bad preface");
      }
      frames = decodeMessage(buf.subarray(PREFACE.length), this.config.maxFrame);
    } else {
      frames = decodeMessage(buf, this.config.maxFrame);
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
    const header = decodeHelloHeader(payload);
    const version = selectVersion(header.version, this.config.maxVersion);
    // §2.3: version 1 is one connection, one session, one carrier, so a v1
    // HELLO cannot carry a token that would attach a second one.
    if (version < VERSION_V2 && header.session.length > 0) {
      throw new ProtocolError("a session token needs version 2");
    }
    // §3.4: a client's version-offering HELLO is plain v1 TLVs; a carrier
    // attaching to a session it already knows is version 2 writes v2 caps, and
    // the token it presents is how this relay knows which it is looking at.
    const caps = decodeCaps(header.caps, offerCapsVersion(header));
    checkCaps(caps);

    // §8.4: an unusable token grants no old state and no oracle. The HELLO is
    // answered normally and a fresh session is started in its place. The token
    // is only spent by a join that succeeds, so a carrier refused for its
    // capabilities leaves the chain the client holds intact.
    const resumed = version >= VERSION_V2 ? this.sessions.lookup(header.session, this.ip) : null;
    const session = resumed ?? this.sessions.create({ ip: this.ip, version });
    try {
      session.join(this, { version, caps });
    } catch (err) {
      if (!resumed) session.end();
      if (err instanceof ProtocolError) return this.fail(err.code, err.message);
      throw err;
    }

    this.session = session;
    this.version = version;
    this.hellod = true;
    // §4.1 and §11: the effective value is the minimum of both sides' for this
    // carrier. No datagram carrier exists in this build, so `max_datagram` is 0.
    this.limits = {
      maxStreams: Math.min(header.maxStreams, this.config.maxStreams),
      initStreamWindow: Math.min(header.initStreamWindow, this.config.initStreamWindow),
      maxFrame: this.config.maxFrame,
      maxDatagram: 0,
    };
    this.sendWindow = header.initSessionWindow;

    this.send(
      helloFrame({
          version,
          session: session.token ?? Buffer.alloc(0),
          maxStreams: this.config.maxStreams,
          initStreamWindow: this.config.initStreamWindow,
          initSessionWindow: this.config.initSessionWindow,
          maxFrame: this.config.maxFrame,
          maxDatagram: 0,
          caps: serverCaps(version, {
            priority: this.config.priority,
            sessionResume: this.config.sessionResume,
            streamResume: this.config.streamResume,
          }),
          // §3.4: the caps encoding follows the version this frame settles.
        capsVersion: version,
      }),
    );
  }

  onFrame(f) {
    const v2 = this.version >= VERSION_V2;
    // §7.1: on a session that negotiated `stream-resume`, `RESUME` is the first
    // frame after `HELLO`. A client that sends anything else either finished
    // its handshake already or never meant to keep a session, and either way
    // nothing waits for it: a new `CONNECT` is refused, and any stream still
    // waiting for a resume is dropped.
    if (this.session.streamResume && !this.resumeSeen && f.type !== T.RESUME) {
      if (f.type === T.CONNECT && this.session.hasUnbound) {
        // §7.4: a new stream waits for `RESUMED`; its id is consumed.
        if (f.stream > this.session.streams.lastStreamId) {
          this.session.streams.lastStreamId = f.stream;
        }
        return this.send(resetFrame(f.stream, CODE.PROTOCOL_VIOLATION, "CONNECT before RESUME"));
      }
      if (this.session.hasUnbound) this.session.dropUnbound();
    }
    switch (f.type) {
      case T.CONNECT:
        return this.session.streams.connect(this, f);
      case T.DATA:
        return this.session.streams.data(this, f);
      case T.WINDOW:
        return this.session.streams.window(this, f);
      case T.FIN:
        return this.session.streams.fin(this, f.stream);
      case T.RESET:
        return this.session.streams.reset(this, f.stream, f.payload);
      case T.PING:
        return this.send(pongFrame(f.payload));
      case T.PONG:
        return;
      case T.RESOLVE:
        return this.session.streams.resolve(this, f.payload);
      case T.GOAWAY:
        // §8.6: GOAWAY drains the carrier it arrives on, not the session.
        return this.shutdown("peer goaway");
      case T.DATAGRAM:
        // §5.3: a datagram is never legal on a ws carrier, whatever the caps
        // say, so the carrier check comes first and the answer is the same on
        // both versions: RESET the stream and keep the connection (§2.4).
        return this.send(
          resetFrame(
            f.stream,
            CODE.BLOCKED_BY_POLICY,
            v2 ? "no datagram carrier" : "v1 has no datagrams",
          ),
        );
      case T.RESUME:
        // §7.4: only once both sides advertised stream-resume. A v1 peer does
        // not know the id and ignores it (§4).
        if (v2) {
          if (!this.session.streamResume) {
            return this.fail(CODE.PROTOCOL_VIOLATION, "RESUME without stream-resume");
          }
          if (this.resumeSeen) {
            // §7.4: once per carrier.
            return this.fail(CODE.PROTOCOL_VIOLATION, "second RESUME");
          }
          this.resumeSeen = true;
          return this.session.streams.resume(this, f.payload);
        }
        return;
      default:
        // Unknown frames are ignored by design, and RESUMED from a client is
        // not a frame a client sends.
        return;
    }
  }

  fail(code, reason) {
    this.log("fatal", { code, reason });
    this.send(errorFrame(code, reason || ""));
    this.ws.close();
  }

  shutdown(reason) {
    this.send(goawayFrame(this.lastStreamId, CODE.PROTOCOL_VIOLATION, reason));
    this.ws.close();
  }

  /// §7.5: this carrier is fenced because a token was used while it was still
  /// alive. It is closed abruptly — a transport close, never `GOAWAY`, whose
  /// implicit reset would kill the streams that are about to move — and
  /// everything it held is released in the same step, before the resume answers.
  fence() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.idle);
    this.schedule.stop();
    this.ws.terminate();
    const session = this.session;
    this.session = null;
    session?.detach(this);
  }

  close() {
    this.ws.close();
  }

  cleanup() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.idle);
    this.schedule.stop();
    this.session?.detach(this);
  }
}
