// The DNS-over-UDP demo: one page, one connected UDP association to a resolver,
// one datagram per query and one per answer (§5, §6).
//
// What this file owns is the exchange and the page's account of it. The wire is
// in `dns-wire.js`, the datagrams are the host's (`wtp.js`) and the carrier's
// (`wt.js`), and the dial — the association's destination and port — is the
// relay's to police (§6.3). Nothing below retries, reorders or splits: a lost
// datagram is lost, and the page says so when one is.

import { A, AAAA, buildQuery, parseResponse } from "./dns-wire.js";
import { RelaySession } from "./wtp.js";

const ANSWER_TIMEOUT = 4000;
const NAMES = [
  "example.com",
  "example.org",
  "wikipedia.org",
  "cloudflare.com",
  "nodejs.org",
  "mozilla.org",
  "python.org",
  "rust-lang.org",
  "kernel.org",
  "debian.org",
  "apache.org",
  "ietf.org",
  "w3.org",
  "archive.org",
  "gnu.org",
  "openbsd.org",
  "freebsd.org",
  "nginx.org",
  "postgresql.org",
  "sqlite.org",
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Rejects with a sentence rather than letting a page wait forever. */
async function withDeadline(promise, ms, what) {
  let timer;
  const alarm = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer for ${what} within ${ms} ms — a datagram WTP never promised is not retried (§5.2)`)), ms);
  });
  try {
    return await Promise.race([promise, alarm]);
  } finally {
    clearTimeout(timer);
  }
}

export class DnsDemo {
  /**
   * `options`: `relay` (the WebSocket address, for the probe's account of the
   * carrier), `wt` and `wtHash` (the WebTransport endpoint and its pinned
   * certificate), `resolver` as `host:port`, and `echo` as `host:port` for the
   * boundary demonstration, when one is configured.
   */
  constructor(options) {
    this.options = options;
    this.session = null;
    this.association = 0;
    this.resolver = splitHostPort(options.resolver);
    this.echo = options.echo ? splitHostPort(options.echo) : null;
    this.queries = 0;
    this.answers = 0;
    this.nextId = 1;
  }

  /** The relay's carrier, and the association to the resolver. Idempotent, and
   * idempotent on the handshake: two callers wait on one open, not on a half. */
  open() {
    if (!this.opening) {
      this.opening = this.#open().catch((err) => {
        this.opening = null;
        throw err;
      });
    }
    return this.opening;
  }

  async #open() {
    this.session = new RelaySession(this.options.relay, "/wtp.wasm", {
      carrier: "webtransport",
      // This session opens an association and moves datagrams, so it offers
      // carrier `4` and its channel (translator#40: the carrier and the channel
      // are separate claims, and this is the one host in `browser/` that makes
      // the second).
      datagrams: true,
      wtUrl: this.options.wt,
      wtHash: this.options.wtHash,
    });
    await this.session.ready();
    this.association = this.session.openUdp(this.resolver.host, this.resolver.port);
    return this;
  }

  /** What the page prints about itself: the carrier, the relay, the port. */
  describe() {
    return {
      relay: this.session?.options.wtUrl ?? this.options.wt,
      relayUrl: this.session?.relayUrl ?? this.options.relay,
      carrier: this.session?.options.carrier,
      association: { host: this.resolver.host, port: this.resolver.port, stream: this.association },
      maxDatagram: this.session?.datagramLimit() ?? 0,
      peerMaxDatagram: this.session?.transport?.peerMaxDatagram ?? 0,
      sent: this.session?.transport?.datagramsSent ?? 0,
      received: this.session?.transport?.datagramsReceived ?? 0,
      queries: this.queries,
      answers: this.answers,
    };
  }

  /**
   * One question, one datagram out, one datagram back: the association is one
   * socket, so the query's own id is what pairs an answer with it.
   */
  async resolve(name, typeName = "A") {
    await this.open();
    const type = typeName === "AAAA" ? AAAA : A;
    const id = this.nextId++ & 0xffff;
    const query = buildQuery(name, type, id, { udpSize: this.session.datagramLimit() });
    const sent = this.session.sendDatagram(this.association, query);
    if (!sent.sent) {
      throw new Error(
        `a ${query.length}-byte question is over this association's max_datagram of ${sent.limit} bytes, so it was not sent: §11.1 has no fragmentation`,
      );
    }
    this.queries += 1;
    const reply = await withDeadline(this.session.recvDatagram(this.association), ANSWER_TIMEOUT, `${name} ${typeName}`);
    this.answers += 1;
    const parsed = parseResponse(reply);
    if (parsed.id !== id) throw new Error(`answer id ${parsed.id} does not match query id ${id}`);
    if (!parsed.response) throw new Error("the reply is not a response");
    return { name, type: typeName, bytes: reply.length, rcode: parsed.rcode, truncated: parsed.truncated, addresses: parsed.addresses };
  }

  /** A and AAAA for every name, one at a time, in the order given. */
  async resolveAll(names = NAMES) {
    const rows = [];
    for (const name of names) {
      for (const type of ["A", "AAAA"]) {
        try {
          const row = await this.resolve(name, type);
          rows.push(row);
          this.#report(row);
        } catch (err) {
          rows.push({ name, type, error: err.message });
          this.#report({ name, type, error: err.message });
        }
      }
    }
    return rows;
  }

  /**
   * §5.1's two edge sizes, over a second association to an echo destination: a
   * zero-length datagram is a real datagram, and a 1024-byte one arrives whole.
   * Neither may be dropped for being empty, and neither may be joined.
   */
  async boundaries() {
    if (!this.echo) throw new Error("no echo destination was configured, so the boundary sizes cannot be shown");
    await this.open();
    const association = this.session.openUdp(this.echo.host, this.echo.port);
    const echo = async (payload) => {
      const sent = this.session.sendDatagram(association, payload);
      if (!sent.sent) throw new Error(`a ${payload.length}-byte datagram was refused against a ${sent.limit}-byte limit`);
      const reply = await withDeadline(this.session.recvDatagram(association), ANSWER_TIMEOUT, `an echo of ${payload.length} bytes`);
      const same = reply.length === payload.length && reply.every((byte, i) => byte === payload[i]);
      return { size: payload.length, echoed: reply.length, identical: same };
    };
    try {
      await sleep(50);
      const zero = await echo(new Uint8Array(0));
      const big = new Uint8Array(1024);
      for (let i = 0; i < big.length; i++) big[i] = i & 0xff;
      const kilobyte = await echo(big);
      return { zero, kilobyte };
    } finally {
      this.session.closeStream(association);
    }
  }

  /**
   * §11.1, on the sending side: a genuine DNS message that is one byte over what
   * the association agreed is refused with a sentence, never split and never
   * sent. The message is a real question with an EDNS(0) padding option, so the
   * size being refused is a size DNS itself can produce.
   */
  async oversize() {
    await this.open();
    const limit = this.session.datagramLimit();
    const base = buildQuery("example.com", A, 1, { udpSize: limit });
    const query = buildQuery("example.com", A, 1, { udpSize: limit, pad: limit + 100 - base.length });
    const sent = this.session.sendDatagram(this.association, query);
    const sentence = sent.sent
      ? `${query.length} bytes went out`
      : `a ${query.length}-byte DNS message is larger than this association's max_datagram of ${sent.limit} bytes, so the page refused to send it: §11.1 forbids splitting a datagram (§5.2 has no fragmentation to fall back on)`;
    return { limit, length: query.length, sent: sent.sent, sentence };
  }

  /** The shortest way to show a person the whole thing. */
  async run(names = NAMES) {
    await this.open();
    const rows = await this.resolveAll(names);
    const boundary = this.echo ? await this.boundaries().catch((err) => ({ error: err.message })) : null;
    const over = await this.oversize().catch((err) => ({ error: err.message }));
    return { rows, boundary, oversize: over, describe: this.describe() };
  }

  close() {
    this.session?.transport?.close?.();
  }

  #report(row) {
    document.dispatchEvent(new CustomEvent("dns-row", { detail: row }));
  }
}

export function splitHostPort(value, fallbackPort = 53) {
  if (!value) throw new Error("an address is `host:port`");
  if (value.startsWith("[")) {
    const end = value.indexOf("]");
    return { host: value.slice(1, end), port: Number(value.slice(end + 2) || fallbackPort) };
  }
  const at = value.lastIndexOf(":");
  if (at < 0) return { host: value, port: fallbackPort };
  return { host: value.slice(0, at), port: Number(value.slice(at + 1)) };
}

export { NAMES };
