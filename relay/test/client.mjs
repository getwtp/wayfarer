// Minimal test client. Not the translator — just enough WTP to drive the relay in tests.

import WebSocket from "ws";
import * as P from "../src/protocol.mjs";

export class TestClient {
  constructor(ws) {
    this.ws = ws;
    this.frames = [];
    this.seen = new Set();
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
    this.seen.add(frame.type);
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
    const client = await TestClient.open(port, hello);
    const serverHello = await client.next((f) => f.type === P.T.HELLO);
    // §3.4: the server's caps are version-2 encoded exactly when it settles 2.
    const header = P.decodeHelloHeader(serverHello.payload);
    client.serverHello = P.decodeHello(serverHello.payload, header.version >= 2 ? 2 : 1);
    client.serverHelloHex = serverHello.payload.toString("hex");
    return client;
  }

  /// Connect and send the offer, without waiting for the answer — for the
  /// handshakes that are supposed to end in `ERROR`.
  static async open(port, hello = {}) {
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
    const offer = {
      version: hello.version ?? P.VERSION,
      session: hello.session ?? Buffer.alloc(0),
      // Draft 02 §3.4: a client that does not yet know the selected version
      // writes v1 caps. `capsVersion` exists so a test can send the wire it
      // wants to prove is handled either way.
      capsVersion: hello.capsVersion ?? P.VERSION,
      caps: hello.caps ?? [],
      maxStreams: hello.maxStreams ?? 64,
      initStreamWindow: hello.initStreamWindow ?? P.DEFAULTS.initStreamWindow,
      initSessionWindow: hello.initSessionWindow ?? P.DEFAULTS.initSessionWindow,
      maxFrame: hello.maxFrame ?? P.DEFAULTS.maxFrame,
    };
    client.offer = offer;
    client.send(Buffer.concat([P.PREFACE, P.helloFrame(offer)]));
    return client;
  }

  /// A version-2 client: offers 2, advertises the ws carrier, and writes the
  /// caps encoding §3.4 requires for the HELLO it is sending.
  static async connectV2(port, hello = {}) {
    const session = hello.session ?? Buffer.alloc(0);
    return TestClient.connect(port, {
      version: P.VERSION_V2,
      capsVersion: session.length > 0 ? P.VERSION_V2 : P.VERSION,
      caps: [{ id: P.CAPS.CARRIER, value: Buffer.from([1]) }],
      ...hello,
    });
  }

  /// The token to attach the next carrier of this session with (§8.4).
  get token() {
    return this.serverHello?.session ?? Buffer.alloc(0);
  }

  open(host, port, id = this.nextId++) {
    this.nextId = Math.max(this.nextId, id + 1);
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

  /// §7.2: the client's half of the reattach handshake.
  resume(entries) {
    this.send(P.resumeFrame(entries));
  }

  /// Waits for `RESUMED` and returns its entries (§7.3).
  async resumed(ms = 2000) {
    const frame = await this.next((f) => f.type === P.T.RESUMED, ms);
    return P.decodeResume(frame.payload);
  }

  /// §7.5: a carrier that dies rather than closes — what a resume is for. No
  /// close frame, so the relay sees a transport loss like any network drop.
  drop() {
    this.ws.terminate();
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
