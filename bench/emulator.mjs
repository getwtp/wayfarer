// A lossy, latent link between a client and a relay, modelled at TCP's level.
//
// It is a TCP proxy whose two directions each behave like a TCP sender over a
// bad path: writes are cut into MTU-sized packets, held for a propagation
// delay, a fraction of the packets are lost, and the bytes in flight are capped
// by a congestion window that halves on loss and grows by one MTU per round
// trip. A lost packet is retransmitted one round trip later when other packets
// are still in flight (TCP's fast retransmit), and after the retransmit timeout
// when it was alone (tail loss). Delivery is in order: everything behind a lost
// packet waits for it.
//
// Both protocols ride an emulated link with the same parameters, so whatever
// difference the benchmark shows belongs to the protocols, not to the path.

import net from "node:net";

export function createLossyLink({
  targetPort,
  targetHost = "127.0.0.1",
  delayMs = 20,
  loss = 0,
  rtoMs = 200,
  mtu = 1400,
  initialCwnd = 10,
  maxCwnd = 64,
  rand = Math.random,
} = {}) {
  const now = () => performance.now();
  const minCwnd = 4 * mtu;

  class Pipe {
    constructor() {
      this.dest = null;
      this.source = null;
      this.pending = Buffer.alloc(0);
      this.queue = [];
      this.inFlight = 0;
      this.cwnd = initialCwnd * mtu;
      this.maxCwnd = maxCwnd * mtu;
      this.delivered = 0;
      this.lastDelivery = 0;
      this.timer = null;
      this.ended = false;
      this.finished = false;
      this.paused = false;
    }

    push(chunk) {
      this.pending = this.pending.length === 0 ? chunk : Buffer.concat([this.pending, chunk]);
      this.#send();
      if (!this.paused && this.pending.length > 1 << 20) {
        this.paused = true;
        this.source?.pause();
      }
    }

    end() {
      this.ended = true;
      this.#send();
      this.#finishIfDone();
    }

    #send() {
      while (this.pending.length > 0 && this.inFlight < this.cwnd) {
        const room = Math.min(mtu, this.cwnd - this.inFlight);
        const take = Math.min(room, this.pending.length);
        const bytes = Buffer.from(this.pending.subarray(0, take));
        this.pending = this.pending.subarray(take);

        const alone = this.inFlight - take <= 0 && this.queue.length === 0;
        const retransmit = alone ? rtoMs : 2 * delayMs + 10;
        let extra = 0;
        let lost = false;
        for (let tries = 0; tries < 4 && rand() < loss; tries++) {
          lost = true;
          extra += retransmit;
        }
        if (lost) this.cwnd = Math.max(minCwnd, Math.floor(this.cwnd / 2));

        const readyAt = now() + delayMs + extra;
        const deliveryAt = Math.max(readyAt, this.lastDelivery);
        this.lastDelivery = deliveryAt;
        this.queue.push({ bytes, deliveryAt });
        this.inFlight += take;
      }
      this.#arm();
    }

    #arm() {
      if (this.timer || this.queue.length === 0) return;
      const wait = Math.max(0, this.queue[0].deliveryAt - now());
      this.timer = setTimeout(() => {
        this.timer = null;
        this.#deliver();
      }, wait);
    }

    #deliver() {
      const t = now() + 0.5;
      while (this.queue.length > 0 && this.queue[0].deliveryAt <= t) {
        const packet = this.queue.shift();
        this.inFlight -= packet.bytes.length;
        this.delivered += packet.bytes.length;
        if (this.delivered >= this.cwnd && this.cwnd < this.maxCwnd) {
          this.cwnd = Math.min(this.maxCwnd, this.cwnd + mtu);
          this.delivered = 0;
        }
        if (!this.dest.destroyed) this.dest.write(packet.bytes);
      }
      if (this.paused && this.pending.length < 1 << 19) {
        this.paused = false;
        this.source?.resume();
      }
      this.#send();
      this.#finishIfDone();
      this.#arm();
    }

    #finishIfDone() {
      if (this.finished) return;
      if (this.ended && this.pending.length === 0 && this.queue.length === 0) {
        this.finished = true;
        this.dest.end();
      }
    }
  }

  const server = net.createServer((client) => {
    const upstream = net.connect(targetPort, targetHost);
    const toServer = new Pipe();
    const toClient = new Pipe();
    toServer.dest = upstream;
    toServer.source = client;
    toClient.dest = client;
    toClient.source = upstream;

    client.on("data", (d) => toServer.push(d));
    upstream.on("data", (d) => toClient.push(d));
    client.on("end", () => toServer.end());
    upstream.on("end", () => toClient.end());
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        port: server.address().port,
        server,
        close() {
          server.close();
        },
      });
    });
  });
}
