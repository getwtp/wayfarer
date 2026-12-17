// The bounds the fuzzers defend, asserted exactly: the head budget at
// 8192/8193, chunked framing split one byte per read, and the chunk-size cap
// applied before the multiply. Driven through the built wayfetch.wasm with a
// mock ABI, so no relay is involved:
//
//   node c/build.mjs && node c/fuzz/bounds.mjs

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WASM = path.join(HERE, "..", "build", "wayfetch.wasm");
if (!fs.existsSync(WASM)) {
  console.error("build first: node c/build.mjs");
  process.exit(2);
}

const MALFORMED = -0x10003;

function drive(bytes, slice) {
  let c;
  let at = 0;
  const output = [];
  const memory = () => new Uint8Array(c.memory.buffer);
  const imports = {
    waf: {
      waf_client_new: () => 1,
      waf_client_free: () => {},
      waf_ready: () => 1,
      waf_open: () => 1,
      waf_write: (h, s, ptr, len) => len,
      waf_read: (h, s, ptr, len) => {
        if (at >= bytes.length) return 0;
        const n = Math.min(slice, len, bytes.length - at);
        memory().set(bytes.subarray(at, at + n), ptr);
        at += n;
        return n;
      },
      waf_fin: () => 0,
      waf_reset: () => 0,
      waf_take_output: () => 0,
      waf_take_closed: () => 0,
      waf_peer_error: () => -2,
    },
    host: {
      host_emit: () => 0,
      host_out: (ptr, len) => {
        output.push(Buffer.from(memory().subarray(ptr, ptr + len)));
        return len;
      },
      host_err: () => 0,
    },
  };
  return WebAssembly.instantiate(fs.readFileSync(WASM), imports).then(({ instance }) => {
    c = instance.exports;
    const url = Buffer.from("http://example.com/");
    memory().set(url, c.wayfetch_url_buf());
    let r = c.wayfetch_begin(url.length);
    for (let i = 0; i < 100_000 && r > 0; i++) r = c.wayfetch_step();
    const out = Buffer.concat(output);
    const split = out.indexOf("\r\n\r\n");
    return { code: r, head: split < 0 ? out.toString("latin1") : out.subarray(0, split).toString("latin1"), body: split < 0 ? Buffer.alloc(0) : out.subarray(split + 4) };
  });
}

function headOf(total) {
  const pad = total - "HTTP/1.1 200 OK\r\nContent-Length: 5\r\nX-Pad: \r\n\r\n".length;
  if (pad < 0) throw new Error("head too small");
  const head = `HTTP/1.1 200 OK\r\nContent-Length: 5\r\nX-Pad: ${"a".repeat(pad)}\r\n\r\n`;
  assert.equal(head.length, total);
  return Buffer.from(head + "hello");
}

const checks = [];
function check(name, ok, note) {
  checks.push({ name, ok, note });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  (${note})`);
}

let r = await drive(headOf(8192), 4096);
check("a head of exactly 8192 bytes is parsed", r.code === 0 && r.head.startsWith("HTTP/1.1 200") && r.body.equals(Buffer.from("hello")), `code ${r.code}, ${r.head.length} bytes of head`);

r = await drive(headOf(8193), 4096);
check("a head of 8193 bytes is refused", r.code === MALFORMED, `code ${r.code}`);

const chunked = Buffer.from("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4\r\nabcd\r\n3\r\nefg\r\n0\r\n\r\n");
r = await drive(chunked, 1);
check("a chunked body decodes one byte per read", r.code === 0 && r.body.equals(Buffer.from("abcdefg")), `code ${r.code}, body ${JSON.stringify(r.body.toString())}`);

r = await drive(Buffer.from("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nffffffff\r\n"), 4096);
check("a chunk size past the cap is refused before the multiply", r.code === MALFORMED, `code ${r.code}`);

const failed = checks.filter((c) => !c.ok).length;
console.log(`\n${checks.length - failed}/${checks.length} bounds hold`);
process.exit(failed === 0 ? 0 : 1);
