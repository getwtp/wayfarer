import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { WebSocket } from 'ws';
import { createRelay } from './src/relay.mjs';

const bytes = fs.readFileSync(new URL('../translator/target/wasm32-unknown-unknown/release/wtp.wasm', import.meta.url));
const { instance } = await WebAssembly.instantiate(bytes, {});
const e = instance.exports;
const BUF = 1 << 20;

const echo = net.createServer((s) => { s.on('data', d => s.write(d)); });
await new Promise(r => echo.listen(0, '127.0.0.1', r));
const echoPort = echo.address().port;

const relay = createRelay({ allowPorts: null, allowPrivate: true, log: (...a) => console.log('RELAY', ...a) });
const server = http.createServer((q, s) => s.end('x'));
server.on('upgrade', relay.handleUpgrade);
await new Promise(r => server.listen(0, '127.0.0.1', r));

const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/`, 'wayfarer-transport');
ws.binaryType = 'nodebuffer';
const buffered = [];
const buffering = (d) => buffered.push(Buffer.from(d));
ws.on('message', buffering);
await new Promise(r => ws.once('open', r));
ws.off('message', buffering);

const h = e.waf_client_new(256, 262144, 8388608, 65536, 0, 0);
const buf = e.waf_alloc(BUF);
const inp = e.waf_alloc(BUF);
let msgCount = 0;
const pump = () => { for (;;) { const n = e.waf_take_output(h, buf, BUF); if (n <= 0) break; ws.send(Buffer.from(new Uint8Array(e.memory.buffer, buf, n))); } };
const waiters = new Map();
function dm() {
  for (;;) {
    const n = e.waf_poll(h, buf, 4096); if (n <= 0) break;
    const view = new DataView(e.memory.buffer);
    for (let i = 0; i < n; i++) { const id = view.getUint32(buf + i*4, true); const l = waiters.get(id); waiters.delete(id); for (const w of l ?? []) w(); }
  }
}
ws.on('message', (data) => { const b = Buffer.from(data); msgCount++; new Uint8Array(e.memory.buffer).set(b, inp); e.waf_on_bytes(h, inp, b.length); pump(); dm(); });
for (const b of buffered) { msgCount++; new Uint8Array(e.memory.buffer).set(b, inp); e.waf_on_bytes(h, inp, b.length); pump(); dm(); }
pump();

while (e.waf_ready(h) !== 1) await new Promise(r => setTimeout(r, 2));
const host = Buffer.from('127.0.0.1');
new Uint8Array(e.memory.buffer).set(host, inp);
const id = e.waf_open(h, inp, host.length, echoPort);
pump();
console.log('stream', id, 'echo port', echoPort);

const SIZE = 1024 * 1024;
const payload = Buffer.alloc(SIZE, 7);
let off = 0, stalls = 0;
const t0 = Date.now();
const reader = (async () => {
  let got = 0;
  while (got < SIZE) {
    const n = e.waf_read(h, id, buf, BUF);
    if (n > 0) { got += n; pump(); continue; }
    if (n === 0) break;
    await new Promise(r => { const l = waiters.get(id) ?? []; l.push(r); waiters.set(id, l); });
  }
  return got;
})();
const writer = (async () => {
  while (off < SIZE) {
    const chunk = payload.subarray(off, off + 65536);
    new Uint8Array(e.memory.buffer).set(chunk, inp);
    const n = e.waf_write(h, id, inp, chunk.length);
    if (n < 0) throw new Error('write ' + n);
    if (n === 0) { stalls++; if (stalls % 50 === 0) console.log('stall', stalls, 'off', off, 'msgs', msgCount); await new Promise(r => setTimeout(r, 2)); continue; }
    off += n; pump();
  }
  return off;
})();
const [w, r] = await Promise.all([writer, reader]);
console.log('written', w, 'read', r, 'stalls', stalls, 'msgs', msgCount, 'ms', Date.now() - t0);
process.exit(0);
