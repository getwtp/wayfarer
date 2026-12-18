// A channel is one request's byte path: plaintext in, plaintext out, whatever
// carrier is underneath. The worker speaks HTTP/1.1 to a channel and never
// learns whether that channel is a socket or TLS over one.

import { Tls } from "./tls.js";

const HANDSHAKING = 0;
const ESTABLISHED = 1;

const EMPTY = new Uint8Array(0);

/** A WTP stream with nothing on top of it: the http:// case. */
export function plainChannel(session, stream) {
  return {
    secure: false,
    write: (bytes) => session.write(stream, bytes),
    read: () => session.read(stream),
    close: () => session.closeStream(stream),
  };
}

/**
 * A WTP stream with TLS 1.3 on top: the https:// case. The handshake runs here,
 * because the worker is the host that owns the carrier.
 */
export async function secureChannel(session, stream, host) {
  const tls = await Tls.open(host);
  const send = async () => {
    for (;;) {
      const out = tls.take();
      if (out.length === 0) return;
      await session.write(stream, out);
    }
  };

  // A handshake that fails is not a channel: the handle's allocation and the
  // stream it was running on both belong to a connection that never opened,
  // and a page that leaves them behind spends one of the relay's stream slots
  // and 16 KiB of the TLS module's heap on every failed attempt. Six of those
  // and the next page waits behind slots nobody holds.
  try {
    await send();
    while (tls.state === HANDSHAKING) {
      const cipher = await session.read(stream);
      if (cipher.length === 0) throw new Error("the stream closed during the TLS handshake");
      tls.feed(cipher);
      await send();
    }
    if (tls.state !== ESTABLISHED) throw new Error(tls.error());
  } catch (err) {
    tls.close();
    tls.free();
    session.closeStream(stream);
    throw err;
  }

  // Two closers reach one channel — the body reader's own and the fetch
  // handler's — and the TLS handle behind it frees once.
  let closed = false;

  return {
    secure: true,
    async write(bytes) {
      tls.write(bytes);
      await send();
    },
    async read() {
      for (;;) {
        const plain = tls.read();
        if (plain.length > 0) return plain;
        const cipher = await session.read(stream);
        if (cipher.length === 0) return EMPTY;
        tls.feed(cipher);
      }
    },
    close() {
      if (closed) return;
      closed = true;
      tls.close();
      send().catch(() => {});
      tls.free();
      session.closeStream(stream);
    },
  };
}
