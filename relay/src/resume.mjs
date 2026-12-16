// Stream resumption for one session: the replay ledger, §8.4's retained table,
// and the `RESUME`/`RESUMED` handshake (draft 02 §7).
//
// The forwarding path in `streams.mjs` moves bytes; this module is what makes
// them survivable. Two offsets per stream, both counted from its start and never
// renumbered (§8.5):
//
// - `recvOffset` — bytes the client sent, in order, which is where it must
//   resume sending from after a gap;
// - `sentOffset` — the high-water mark of bytes this side handed to a carrier;
// - `consumedOffset` — the bytes the client's `WINDOW` has confirmed it took, so
//   the front of the replay buffer is what a `RESUME` may still ask for.
//
// The buffer is bounded by flow-control credit, because a sender cannot put more
// on the wire than the peer granted; the retained table is bounded by §8.4's
// count and byte caps, oldest first, so a peer that opens streams and drops its
// carrier cannot make the relay hold state for streams it will never reclaim.

import {
  CODE,
  decodeResume,
  duplicateStream,
  resumedFrame,
  resetFrame,
  RESUME_FIN_RECEIVED,
  RESUME_FIN_SENT,
  RESUME_RESET,
} from "./protocol.mjs";

export class Resumption {
  constructor(table) {
    this.table = table;
    this.session = table.session;
    this.config = table.config;
  }

  /// §7.4: a `WINDOW` increment is the client confirming it consumed that many
  /// bytes, so they never go out again — trim the buffer's front. Only what is
  /// actually buffered is taken, so credit granted ahead cannot make a resume
  /// ask for bytes this side already released.
  confirm(stream, len) {
    let left = Math.min(len, stream.replayBytes);
    const take = left;
    while (left > 0) {
      const front = stream.replay[0];
      if (front.length <= left) {
        left -= front.length;
        stream.replay.shift();
      } else {
        stream.replay[0] = front.subarray(left);
        left = 0;
      }
    }
    stream.replayBytes -= take;
    stream.consumedOffset += take;
  }

  /// §7.4: what a carrier took is retained until the client confirms it. Bytes
  /// that are already a retransmission are not counted twice.
  recordSent(stream, piece, replayed) {
    const again = Math.min(replayed, stream.replayed);
    stream.replayed -= again;
    if (piece.length > again) {
      const fresh = piece.subarray(again);
      stream.replay.push(fresh);
      stream.replayBytes += fresh.length;
      stream.sentOffset += fresh.length;
    }
  }

  /// A carrier is gone. With `stream-resume` every stream pinned to it is
  /// retained (§7.5): it keeps its socket, its id, its offsets and the bytes a
  /// resume may need, waits for a `RESUME` that claims it, and is bounded by
  /// §8.4's budgets. Without it a stream is pinned for life (§8.3), so losing
  /// the carrier is losing the stream.
  release(carrier) {
    for (const stream of [...this.table.streams.values()]) {
      if (stream.carrier !== carrier) continue;
      if (this.session.streamResume) {
        stream.carrier = null;
        // Queued retransmissions are redundant: the replay buffer is
        // authoritative and re-derives them from whatever offset the next
        // `RESUME` reports. Keeping them would send the same bytes twice.
        this.dropReplayed(stream);
        // Stop reading the origin: what it would hand over is bounded by the
        // queue and by credit a dead carrier will never grant again (§8.1).
        // The kernel holds the rest until the stream has a carrier.
        stream.socket?.pause();
        carrier.schedule.forget(stream);
      } else {
        stream.socket?.destroy();
        this.table.drop(stream);
      }
    }
    this.trim();
  }

  /// Drops the bytes at the front of `pending` that are a retransmission. They
  /// are still in `replay`, which is where the next `RESUME` takes them from.
  dropReplayed(stream) {
    let left = stream.replayed;
    while (left > 0 && stream.pending.length > 0) {
      const front = stream.pending[0];
      if (front.length <= left) {
        left -= front.length;
        stream.pending.shift();
        stream.pendingBytes -= front.length;
      } else {
        stream.pending[0] = front.subarray(left);
        stream.pendingBytes -= left;
        left = 0;
      }
    }
    stream.replayed = 0;
  }

  /// §8.4: the retained table is bounded in count and bytes, and the oldest
  /// goes first when either is reached. Ids are monotonic for a session (§8.5),
  /// so the lowest id is the oldest stream. An evicted stream is simply absent
  /// from `RESUMED`; the client resets it locally and the wire says nothing.
  trim() {
    const countCap = Math.max(1, this.config.retainedStreams);
    const byteCap = this.config.retainedByteCap;
    const unbound = [...this.table.streams.values()]
      .filter((stream) => stream.carrier === null)
      .sort((a, b) => a.id - b.id);
    let held = unbound.length;
    let bytes = unbound.reduce(
      (n, s) => n + s.replayBytes + s.pendingBytes - Math.min(s.replayed, s.pendingBytes),
      0,
    );
    for (const stream of unbound) {
      if (held <= countCap && bytes <= byteCap) break;
      held -= 1;
      bytes -= stream.replayBytes + stream.pendingBytes - Math.min(stream.replayed, stream.pendingBytes);
      stream.socket?.destroy();
      this.table.streams.delete(stream.id);
      this.config.log("retained evicted", { id: stream.id });
    }
  }

  /// §7.1: a client that sends no `RESUME` retains nothing. Its waiting streams
  /// are dropped here rather than kept until the grace window ends.
  dropUnbound() {
    for (const stream of [...this.table.streams.values()]) {
      if (stream.carrier !== null) continue;
      stream.socket?.destroy();
      this.table.streams.delete(stream.id);
    }
  }

  get hasUnbound() {
    for (const stream of this.table.streams.values()) if (stream.carrier === null) return true;
    return false;
  }

  /// §7.4: the bytes a resume may still have to send, from `offset` (which is
  /// at or above `consumedOffset`), as chunks shared with the replay buffer.
  replayFrom(stream, offset) {
    let skip = offset - stream.consumedOffset;
    if (skip < 0) return null;
    const out = [];
    for (const chunk of stream.replay) {
      if (skip >= chunk.length) {
        skip -= chunk.length;
        continue;
      }
      out.push(skip === 0 ? chunk : chunk.subarray(skip));
      skip = 0;
    }
    return out;
  }

  /// §7.2, §7.3: the client's half of the handshake, reconciled with this
  /// session's table, and `RESUMED` written before a retransmitted byte.
  resume(carrier, payload) {
    const entries = decodeResume(payload);
    // §7.5: fence first, so no named stream can be written by two carriers.
    this.session.fence(carrier, entries.map((entry) => entry.stream));

    const duplicate = duplicateStream(entries);
    const answer = [];
    const resumed = [];
    for (const entry of entries) {
      // §7.4: a stream named twice in one frame is that stream's fault.
      if (entry.stream === duplicate) {
        this.refuse(carrier, entry.stream, CODE.PROTOCOL_VIOLATION, "stream named twice");
        continue;
      }
      const stream = this.table.streams.get(entry.stream);
      // Absent from `RESUMED`: the client resets it locally. An id this relay
      // never had, an eviction and a stream it forgot all look the same here.
      if (!stream || stream.carrier !== null) continue;
      if (entry.recvOffset > stream.sentOffset) {
        // §7.4: it cannot have received what was never sent.
        this.refuse(carrier, entry.stream, CODE.PROTOCOL_VIOLATION, "resume past sent");
        continue;
      }
      if (entry.recvOffset < stream.consumedOffset) {
        // §7.4: the bytes it asks for are gone. A relay limit, and the code
        // says so rather than blaming the peer.
        this.refuse(carrier, entry.stream, CODE.INTERNAL, "replay buffer released");
        continue;
      }
      if (carrier.streamCount >= carrier.limits.maxStreams) {
        this.refuse(carrier, entry.stream, CODE.STREAM_LIMIT, "carrier stream limit");
        continue;
      }
      this.rebind(stream, carrier, entry);
      resumed.push(stream);
      answer.push({
        stream: stream.id,
        recvOffset: stream.recvOffset,
        sentOffset: stream.sentOffset,
        flags:
          (stream.finReceived ? RESUME_FIN_RECEIVED : 0) |
          (stream.finSent ? RESUME_FIN_SENT : 0) |
          (stream.resetCode !== null ? RESUME_RESET : 0),
        code: stream.resetCode ?? 0,
      });
    }

    // §7.4: a stream the client did not name is one it has forgotten, and one
    // this relay drops. Saying nothing about it is the whole message.
    this.dropUnbound();

    // The answer goes out before any retransmitted byte: the client cannot
    // interpret the data until it knows where the streams stand.
    carrier.send(resumedFrame(answer));
    for (const stream of resumed) this.table.flush(stream);
    return answer;
  }

  /// One retained stream becomes this carrier's, with this carrier's windows
  /// (§7.4, §9.4), and gets back exactly the bytes above the client's offset.
  rebind(stream, carrier, entry) {
    stream.carrier = carrier;
    carrier.streamCount++;
    stream.sendWindow = carrier.limits.initStreamWindow;
    stream.recvWindow = this.config.initStreamWindow;
    stream.recvConsumed = 0;
    stream.deficit = 0;
    stream.scheduled = null;
    // §7.4: only bytes at or above the offset the client reported, queued ahead
    // of everything it has not seen yet. `replayed` marks them so the send path
    // does not count them as bytes this carrier took for the first time.
    const missed = this.replayFrom(stream, entry.recvOffset) ?? [];
    if (missed.length > 0) {
      stream.pending.unshift(...missed);
      const total = missed.reduce((n, chunk) => n + chunk.length, 0);
      stream.replayed += total;
      stream.pendingBytes += total;
    }
    // A `FIN` the client did not report receiving goes out again once the queue
    // drains; one it did receive is not repeated.
    if (stream.finSent && !(entry.flags & RESUME_FIN_RECEIVED)) stream.finSent = false;
    stream.socket?.resume();
  }

  /// Refuses one stream named in a `RESUME` and ends it. `RESUMED` omits it, so
  /// the answer and the `RESET` agree.
  refuse(carrier, id, code, reason) {
    this.config.log("resume refused", { id, code, reason });
    carrier.send(resetFrame(id, code, reason));
    const stream = this.table.streams.get(id);
    if (stream) {
      stream.socket?.destroy();
      this.table.streams.delete(id);
    }
  }
}
