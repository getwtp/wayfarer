// Which stream's bytes go out next on one carrier.
//
// draft 01 §9 makes `weight` advisory; draft 02 §3.5 turns it into `priority = 1`
// — the sender schedules by `weight` and never serves a stream ahead of a live
// parent. This module is that sender for the reference relay.
//
// Two levels of deficit round-robin. Destinations first, so the streams heading
// to one resolved `(address, port)` share one budget instead of each taking a
// full share of the carrier; then the streams within a destination, each getting
// `weight` bytes of service per round. Nothing here parses what it forwards, and
// no two streams ever share a socket.
//
// The carrier also holds a bounded number of bytes ahead of the socket. Without
// that bound one bulk stream fills the WebSocket buffer and a 1 KiB response
// queued behind it waits for the whole buffer to drain: bench/README.md measures
// 21–24 s before this module and the numbers after it.

/// Bytes a stream may have in the WebSocket ahead of the socket's own drain.
export const DEFAULT_BURST = 1 << 20;
/// Bytes of service one unit of `weight` earns per round. Small enough that a
/// round over many streams stays near the carrier's burst window, large enough
/// that a weight-16 stream's turn is a useful stretch of bytes.
export const DEFAULT_QUANTUM = 1024;

import { dataFrame } from "./protocol.mjs";

const keyOf = (stream) => stream.destKey;

export class CarrierSchedule {
  constructor(carrier, { burstBytes = DEFAULT_BURST, quantum = DEFAULT_QUANTUM } = {}) {
    this.carrier = carrier;
    this.burstBytes = burstBytes;
    this.quantum = quantum;
    this.dests = new Map();
    this.ring = [];
    this.cursor = 0;
    this.current = null;
    this.timer = null;
    this.pumping = false;
    this.paused = false;
  }

  /// A stream has bytes waiting: put it in its destination's rotation and send
  /// whatever the burst window allows.
  ready(stream) {
    if (stream.scheduled) return this.pump();
    const key = keyOf(stream);
    let dest = this.dests.get(key);
    if (!dest) {
      dest = { key, streams: [], cursor: 0 };
      this.dests.set(key, dest);
      this.ring.push(key);
    }
    dest.streams.push(stream);
    stream.scheduled = dest;
    this.pump();
  }

  /// The socket settled on a resolved destination: move the stream to the group
  /// for the address it actually reached, so two names for one address share one
  /// budget.
  rebind(stream, destKey) {
    if (!stream.scheduled || stream.destKey === destKey) {
      stream.destKey = destKey;
      return;
    }
    this.forget(stream);
    stream.destKey = destKey;
    if (stream.pendingBytes > 0) this.ready(stream);
  }

  /// The stream is gone: drop it from its destination.
  forget(stream) {
    if (this.current === stream) this.current = null;
    const dest = stream.scheduled;
    if (!dest) return;
    const at = dest.streams.indexOf(stream);
    if (at >= 0) dest.streams.splice(at, 1);
    if (dest.cursor >= dest.streams.length) dest.cursor = 0;
    stream.scheduled = null;
    if (dest.streams.length === 0) {
      this.dests.delete(dest.key);
      const i = this.ring.indexOf(dest.key);
      if (i >= 0) this.ring.splice(i, 1);
      if (this.cursor >= this.ring.length) this.cursor = 0;
    }
    this.settle(stream);
  }

  /// Sends as much as the burst window and the credit allow, in rotation order.
  pump() {
    if (this.pumping) return;
    this.pumping = true;
    this.paused = false;
    try {
      for (;;) {
        const room = this.carrier.burstRoom(this.burstBytes);
        if (room <= 0) {
          this.paused = true;
          return;
        }
        const stream = this.next();
        if (!stream) return;
        const sent = this.emit(stream, room);
        if (sent === 0) this.settle(stream);
        else if (stream.pendingBytes === 0) this.forget(stream);
      }
    } finally {
      this.pumping = false;
      this.arm();
    }
  }

  /// The next stream to write for. A stream's turn lasts until its deficit is
  /// spent, which is what makes the shares follow the weights; only then does
  /// the rotation move on.
  next() {
    for (;;) {
      if (this.current) {
        if (this.current.deficit > 0 && this.servable(this.current)) return this.current;
        this.current = null;
      }
      const stream = this.turn();
      if (!stream) return null;
      this.current = stream;
    }
  }

  /// One turn of the rotation: the next destination with a servable stream, and
  /// that stream's deficit topped up by its weight.
  turn() {
    if (this.ring.length === 0) return null;
    for (let i = 0; i < this.ring.length; i++) {
      const dest = this.dests.get(this.ring[this.cursor]);
      this.cursor = (this.cursor + 1) % this.ring.length;
      if (!dest) continue;
      const stream = this.turnIn(dest);
      if (stream) return stream;
    }
    return null;
  }

  turnIn(dest) {
    for (let i = 0; i < dest.streams.length; i++) {
      const stream = dest.streams[dest.cursor];
      dest.cursor = (dest.cursor + 1) % dest.streams.length;
      if (!this.servable(stream)) continue;
      stream.deficit += stream.weight * this.quantum;
      return stream;
    }
    return null;
  }

  /// Can this stream send right now? It needs queued bytes, credit on both
  /// ledgers, and no live parent still to be served.
  servable(stream) {
    if (stream.pendingBytes <= 0 || stream.pending.length === 0) return false;
    if (stream.sendWindow <= 0 || this.carrier.sendWindow <= 0) return false;
    const parent = stream.parent;
    if (parent !== null && parent !== undefined) {
      const live = this.carrier.session?.streams.streams.get(parent);
      if (live && live.pendingBytes > 0) return false;
    }
    return true;
  }

  /// Writes one frame for `stream`, bounded by its deficit, the credit on both
  /// ledgers, the frame size and the room left in the burst window.
  emit(stream, room) {
    const chunk = stream.pending[0];
    const allowed = Math.min(
      stream.sendWindow,
      this.carrier.sendWindow,
      this.carrier.config.maxFrame,
      stream.deficit,
      room,
      chunk.length,
    );
    if (allowed <= 0) return 0;
    const piece = allowed === chunk.length ? chunk : chunk.subarray(0, allowed);
    this.carrier.send(dataFrame(stream.id, piece));
    this.carrier.session.bytesOut += allowed;
    stream.bytesIn += allowed;
    stream.sendWindow -= allowed;
    this.carrier.sendWindow -= allowed;
    stream.deficit -= allowed;
    stream.pendingBytes -= allowed;
    stream.pending.shift();
    if (allowed !== chunk.length) stream.pending.unshift(chunk.subarray(allowed));
    // draft 02 §7.4: what a carrier took is what a resume may have to send
    // again, so it is retained until the client confirms it.
    this.carrier.session.streams.resumption.recordSent(stream, piece, allowed);
    return allowed;
  }

  /// After a stream's queue empties or it cannot send: un-pause its origin and
  /// let the stream table decide about `FIN`.
  settle(stream) {
    this.carrier.session?.streams.settle(stream);
  }

  /// The burst window is a byte budget, so a carrier that hit it needs to be
  /// poked again once the socket has drained something.
  arm() {
    if (!this.paused || this.timer) return;
    if (this.carrier.ws.bufferedAmount === 0) {
      this.paused = false;
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      this.pump();
    }, 1);
    this.timer.unref?.();
  }

  stop() {
    clearTimeout(this.timer);
    this.timer = null;
  }

  get queued() {
    let n = 0;
    for (const dest of this.dests.values()) n += dest.streams.length;
    return n;
  }
}
