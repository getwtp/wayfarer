// Minimal test client. Not the translator — just enough WTP to drive the relay in tests.

import WebSocket from "ws";
import * as P from "../src/protocol.mjs";

export class TestClient {
  constructor(ws) {
    this.ws = ws;
    this.frames = [];
    this.waiters = [];
    this.byStream = new Map();
    this.nextId = 1;
    this.closed = false;
    this.endReason = null;

    this.onMessage = (data, isBinary) => this.handleMessage(data, isBinary);
    ws.on("message", this.onMessage);
    ws.on("close", () => {
      this.closed = true;
      for (const w of this.waiters.splice(0)) w.reject(new Error("closed"));
    });
  }

  handleMessage(data, isBinary) {
    if (!isBinary) return;
    let buf = Buffer.from(data);
    if (!this.prefaceDone) {
      if (!buf.subarray(0, P.PREFACE.length).equals(P.PREFACE)) throw new Error("bad server preface");
      buf = buf.subarray(P.PREFACE.length);
      this.prefaceDone = true;
    }
    for (const f of P.decodeMessage(buf)) this.dispatch(f);
  }

  dispatch(frame) {
    if (frame.type === P.T.ERROR) this.endReason = P.decodeError(frame.payload);
    if (frame.type === P.T.GOAWAY) this.endReason = P.decodeGoaway(frame.payload);
    const idx = this.waiters.findIndex((w) => w.pred(frame));
    if (idx >= 0) {
      const w = this.waiters.splice(idx, 1)[0];
      clearTimeout(w.timer);
      w.resolve(frame);
      return;
    }
    this.frames.push(frame);
  }

  next(pred, ms = 2000) {
    const idx = this.frames.findIndex(pred);
    if (idx >= 0) return Promise.resolve(this.frames.splice(idx, 1)[0]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = this.waiters.indexOf(entry);
        if (i >= 0) this.waiters.splice(i, 1);
        reject(new Error("timeout waiting for frame"));
      }, ms);
      const entry = { pred, resolve, reject, timer };
      this.waiters.push(entry);
    });
  }

  send(buf) {
    this.ws.send(buf);
  }

  static async connect(port, hello = {}) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/`, "wayfarer-transport");
    ws.binaryType = "nodebuffer";
    const buffered = [];
    const buffering = (data, isBinary) => buffered.push([data, isBinary]);
    ws.on("message", buffering);
    await new Promise((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });
    const client = new TestClient(ws);
    ws.off("message", buffering);
    for (const [data, isBinary] of buffered) client.handleMessage(data, isBinary);
    client.send(
      Buffer.concat([
        P.PREFACE,
        P.helloFrame({
          version: P.VERSION,
          maxStreams: 64,
          initStreamWindow: hello.initStreamWindow ?? P.DEFAULTS.initStreamWindow,
          initSessionWindow: hello.initSessionWindow ?? P.DEFAULTS.initSessionWindow,
          maxFrame: P.DEFAULTS.maxFrame,
        }),
      ]),
    );
    const serverHello = await client.next((f) => f.type === P.T.HELLO);
    client.serverHello = P.decodeHello(serverHello.payload);
    return client;
  }

  open(host, port) {
    const id = this.nextId++;
    this.send(P.encodeFrame({ type: P.T.CONNECT, stream: id, payload: P.connectPayload({ host, port }) }));
    return id;
  }

  write(id, bytes) {
    const buf = Buffer.from(bytes);
    const max = this.serverHello?.maxFrame ?? P.DEFAULTS.maxFrame;
    for (let o = 0; o < buf.length; o += max) {
      this.send(P.dataFrame(id, buf.subarray(o, Math.min(o + max, buf.length))));
    }
  }

  fin(id) {
    this.send(P.finFrame(id));
  }

  grant(id, bytes) {
    this.send(P.windowFrame(id, bytes));
  }

  async collect(id, total, ms = 3000) {
    const chunks = [];
    let got = 0;
    while (got < total) {
      const f = await this.next((x) => x.stream === id && (x.type === P.T.DATA || x.type === P.T.FIN), ms);
      if (f.type === P.T.DATA) {
        chunks.push(f.payload);
        got += f.payload.length;
      } else break;
    }
    return Buffer.concat(chunks);
  }

  close() {
    this.ws.close();
  }
}

export function startRelay(relay, http) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.writeHead(200);
      res.end("relay");
    });
    server.on("upgrade", relay.handleUpgrade);
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}
