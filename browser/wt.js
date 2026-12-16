// The browser's WebTransport carrier (capability value 3, draft 02 §3.5.1).
//
// One QUIC connection is one carrier (§8.2). Its first client-opened
// bidirectional stream is the control channel: the preface first, then stream-0
// frames. Every later client-opened stream begins with the WTP stream id as a
// varint and then carries that stream's frames, both ways. A stream the relay
// opened is never accepted, because in this direction every stream belongs to the
// client's own table.
//
// The host owns carrier I/O, and what it reads of a frame is its header: the one
// field that decides where the frame goes (`frames.js`). What a frame means stays
// the core's.

import { CONTROL_FRAMES, declareTransport, frameAt, PREFACE, writeVarint } from "./frames.js";

const HELLO = 0x01;

const EMPTY = new Uint8Array(0);

function concat(a, b) {
  if (a.length === 0) return b;
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function same(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * One WebTransport connection, spoken as a WTP carrier: control stream, one
 * stream per WTP stream, and the close of either side.
 */
export class WebTransportCarrier {
  /**
   * `hash` pins the relay's self-signed certificate (a SHA-256 digest, as
   * `posthouse` prints it); without it the browser verifies the certificate chain
   * the ordinary way.
   */
  constructor({ url, hash, onBytes, onClose, onError }) {
    this.url = url;
    this.hash = hash;
    this.onBytes = onBytes;
    this.onClose = onClose ?? (() => {});
    this.onError = onError ?? (() => {});
    this.streams = new Map();
    this.prefaceSent = false;
    this.offered = false;
    this.control = null;
    this.controlTail = Promise.resolve();
    this.quicStreams = 0;
    this.closed = false;
  }

  async open() {
    const options = this.hash
      ? { serverCertificateHashes: [{ algorithm: "sha-256", value: this.hash }] }
      : undefined;
    this.connection = new WebTransport(this.url, options);
    await this.connection.ready;
    const { readable, writable } = await this.connection.createBidirectionalStream();
    this.quicStreams = 1;
    this.control = writable.getWriter();
    this.#readControl(readable);
    this.connection.closed.then(
      () => this.#closed(),
      (err) => {
        this.onError(err);
        this.#closed();
      },
    );
  }

  #closed() {
    if (this.closed) return;
    this.closed = true;
    this.onClose();
  }

  /** One carrier message from the core: the preface, then whole frames. */
  send(bytes) {
    if (this.closed) return;
    let at = 0;
    if (!this.prefaceSent) {
      // §2.1: the preface is the first bytes of the control stream.
      if (bytes.length < PREFACE.length || !same(bytes.subarray(0, PREFACE.length), PREFACE)) {
        throw new Error("the core did not open the carrier with the WTP preface");
      }
      this.#writeControl(PREFACE);
      at = PREFACE.length;
      this.prefaceSent = true;
    }
    while (at < bytes.length) {
      const frame = frameAt(bytes, at);
      if (!frame) throw new Error("the core handed the carrier half a frame");
      let out = bytes.subarray(frame.start, frame.end);
      if (frame.type === HELLO && !this.offered) {
        out = declareTransport(out);
        this.offered = true;
      }
      this.#route(frame.type, frame.stream, out);
      at = frame.end;
    }
  }

  #writeControl(frame) {
    this.controlTail = this.controlTail
      .then(() => this.control.write(frame))
      .catch((err) => this.onError(err));
  }

  #route(kind, stream, frame) {
    if (stream === 0 || CONTROL_FRAMES.has(kind)) {
      this.#writeControl(frame);
      return;
    }
    const channel = this.#channel(stream);
    channel.tail = channel.tail
      .then(async () => {
        const writer = await channel.ready;
        await writer.write(frame);
      })
      .catch((err) => this.onError(err));
  }

  #channel(stream) {
    const existing = this.streams.get(stream);
    if (existing) return existing;
    const channel = { ready: null, tail: Promise.resolve() };
    channel.ready = (async () => {
      const { readable, writable } = await this.connection.createBidirectionalStream();
      this.quicStreams += 1;
      const writer = writable.getWriter();
      // §3.5.1: the stream id opens a per-stream stream, before any of its frames.
      await writer.write(writeVarint(stream));
      this.#readStream(stream, readable, channel, writer);
      return writer;
    })();
    channel.ready.catch((err) => this.onError(err));
    this.streams.set(stream, channel);
    return channel;
  }

  async #readControl(readable) {
    let buffer = EMPTY;
    let preface = true;
    try {
      for await (const chunk of readable) {
        buffer = concat(buffer, chunk);
        if (preface) {
          if (buffer.length < PREFACE.length) continue;
          if (!same(buffer.subarray(0, PREFACE.length), PREFACE)) {
            throw new Error("the relay's control stream did not open with the WTP preface");
          }
          // §2.1: the preface belongs to the carrier's stream and the core checks
          // it for itself, so it is handed on rather than consumed here.
          this.onBytes(buffer.subarray(0, PREFACE.length));
          buffer = buffer.subarray(PREFACE.length);
          preface = false;
        }
        buffer = this.#feed(buffer);
      }
    } catch (err) {
      this.onError(err);
    }
  }

  /**
   * One WTP stream's own channel, both directions. Its own `FIN` ends only the
   * sending half: a `WINDOW` for this stream can still follow on the same channel
   * (§8.3), so the channel outlives it and is closed when the relay ends its own
   * direction — or reset it.
   */
  async #readStream(stream, readable, channel, writer) {
    let buffer = EMPTY;
    try {
      for await (const chunk of readable) buffer = this.#feed(concat(buffer, chunk));
    } catch {
      // The relay reset this stream: the frames it wanted to say arrived as
      // `RESET` where it could send one, and the carrier stays up (§8.3).
    }
    channel.tail
      .then(() => writer.close())
      .catch(() => {})
      .then(() => {
        if (this.streams.get(stream) === channel) this.streams.delete(stream);
      });
  }

  /** Hands every whole frame to the core in the order it arrived. */
  #feed(buffer) {
    let at = 0;
    for (;;) {
      const frame = frameAt(buffer, at);
      if (!frame) break;
      this.onBytes(buffer.subarray(at, frame.end));
      at = frame.end;
    }
    return at === 0 ? buffer : buffer.subarray(at);
  }

  close() {
    this.closed = true;
    try {
      this.connection?.close();
    } catch {
      // Already closed by the relay.
    }
  }
}
