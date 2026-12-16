// One session: an identity, its quota counters, its token chain, its
// session-wide stream id space, and the carriers attached to it (draft 02 §8.1).
//
// In v1 a connection is all of these at once. In v2 the carriers come and go
// and the session outlives them for a bounded window, so the state that used to
// live on the socket lives here. What stays on a carrier is its own HELLO, its
// windows, its PING state and its lifetime (§8.2).

import crypto from "node:crypto";
import { VERSION_V2, CODE, ProtocolError } from "./protocol.mjs";
import { advertisedCarriers, sessionCapsKey, WS_CARRIER } from "./negotiate.mjs";
import { StreamTable } from "./streams.mjs";

/// The live sessions and the token chain that lets a carrier find its own
/// (§8.4). A token is single-use: the attach rotates it in the same synchronous
/// step that a carrier joins (`Session.join` → `rotateToken`), so a second
/// carrier presenting the same token can only ever start a fresh session. A
/// carrier that fails its handshake leaves the token untouched.
export class Sessions {
  constructor(config) {
    this.config = config;
    this.sessions = new Set();
    this.tokens = new Map();
  }

  create({ ip, version }) {
    const session = new Session({ ip, version, sessions: this, config: this.config });
    this.sessions.add(session);
    return session;
  }

  lookup(token) {
    if (!token || token.length === 0) return null;
    return this.tokens.get(token.toString("hex")) ?? null;
  }

  register(token, session) {
    this.tokens.set(token.toString("hex"), session);
  }

  unregister(token) {
    if (token) this.tokens.delete(token.toString("hex"));
  }

  forget(session) {
    this.sessions.delete(session);
  }

  get size() {
    return this.sessions.size;
  }

  [Symbol.iterator]() {
    return this.sessions[Symbol.iterator]();
  }
}

export class Session {
  constructor({ ip, version, sessions, config }) {
    this.ip = ip;
    this.version = version;
    this.sessions = sessions;
    this.config = config;
    this.bytesIn = 0;
    this.bytesOut = 0;
    this.carriers = new Set();
    this.streams = new StreamTable(this, config);
    this.capsKey = null;
    this.token = null;
    this.grace = null;
    this.closed = false;
  }

  /// §8.2: every carrier has its own version, yet a session whose carriers
  /// negotiate different versions is not a session. §3.5: a session-scoped
  /// capability must carry the same value on every carrier. §3.5.1: the
  /// transport a HELLO arrives on must be in the list its sender advertises.
  ///
  /// Every refusal here is this carrier's alone: it fails its handshake with
  /// `ERROR` and never joins, and the session carries on untouched.
  join(carrier, { version, caps }) {
    if (version !== this.version) {
      throw new ProtocolError("carrier version differs from the session", CODE.PROTOCOL_VIOLATION);
    }
    if (this.carriers.size >= this.config.maxCarriersPerSession) {
      throw new ProtocolError("too many carriers for this session", CODE.BLOCKED_BY_POLICY);
    }
    if (this.version >= VERSION_V2) {
      if (!advertisedCarriers(caps).includes(WS_CARRIER)) {
        throw new ProtocolError("ws is not in the offered carriers", CODE.PROTOCOL_VIOLATION);
      }
      const key = sessionCapsKey(caps);
      if (this.capsKey === null) this.capsKey = key;
      else if (key !== this.capsKey) {
        throw new ProtocolError("carrier capabilities differ from the session's", CODE.PROTOCOL_VIOLATION);
      }
    }
    if (this.grace) {
      clearTimeout(this.grace);
      this.grace = null;
    }
    this.carriers.add(carrier);
    if (this.version >= VERSION_V2) this.rotateToken();
  }

  /// §8.4: every HELLO response issues a fresh token and invalidates the one
  /// presented, so the chain moves forward and a replay is worth nothing.
  rotateToken() {
    const token = crypto.randomBytes(16);
    this.sessions.unregister(this.token);
    this.token = token;
    this.sessions.register(token, this);
    return token;
  }

  detach(carrier) {
    if (!this.carriers.delete(carrier)) return;
    this.streams.dropCarrier(carrier);
    if (this.closed) return;
    if (this.carriers.size === 0) this.armGrace();
  }

  /// §8.4: the session exists while at least one carrier is attached or until
  /// its token expires, so a lost carrier leaves a window to reattach in.
  armGrace() {
    clearTimeout(this.grace);
    this.grace = setTimeout(() => this.end(), this.config.sessionGraceMs);
    this.grace.unref?.();
  }

  end() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.grace);
    this.grace = null;
    this.sessions.unregister(this.token);
    this.token = null;
    for (const carrier of [...this.carriers]) carrier.close();
    this.carriers.clear();
    this.streams.destroy();
    this.sessions.forget(this);
  }
}
