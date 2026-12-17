// The host for the clang-compiled C client.
//
// Two WASM modules, two memories:
//   wayfetch.wasm  (C)          URLs, HTTP, output. Imports `waf_*`.
//   wtp.wasm       (Rust)       the protocol. Exports `waf_*`.
//
// This file bridges them. Every `waf_*` the C program imports becomes a call
// into the translator with the bytes copied across the two memories; the two
// carrier hooks the C program calls (`host_emit`, `host_out`) become WebSocket
// sends and collected output. The C program is a step machine: each call runs
// until it needs more bytes, so the host simply feeds it and steps again.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
// The pinned release asset, downloaded by browser/fetch-wtp.mjs.
export const WTP_WASM = path.join(ROOT, "browser", "wtp.wasm");
export const C_WASM = path.join(HERE, "build", "wayfetch.wasm");
const SCRATCH = 1 << 20;
const URL_CAP = 512;

// The C client's own outcomes (c/wayfetch.c), deliberately outside the WTP
// code space so a peer's -1 can never read as a bad URL.
export const E_BAD_URL = -0x10001;
export const E_NO_CLIENT = -0x10002;
export const E_MALFORMED = -0x10003;
export const E_TRUNCATED = -0x10004;
// This host's own.
export const E_TIMEOUT = -0x20001;
export const E_CARRIER = -0x20002;

// wtp::code (translator/src/lib.rs), negated by the ABI. A host that only maps
// its own numbers reports a peer's protocol error as one of its own outcomes.
const WTP = new Map([
  [0x0001, "the peer broke the protocol (PROTOCOL_VIOLATION)"],
  [0x0002, "the peer speaks a version this client cannot (UNSUPPORTED_VERSION)"],
  [0x0003, "the peer broke flow control (FLOW_CONTROL_ERROR)"],
  [0x0004, "the peer sent a frame larger than this client accepts (FRAME_TOO_LARGE)"],
  [0x0005, "the peer exceeded the stream limit (STREAM_LIMIT)"],
  [0x0006, "the peer named a stream that does not exist (INVALID_STREAM)"],
  [0x0007, "the peer reported an internal error (INTERNAL)"],
  [0x0008, "the peer shares no capability with this client (NO_COMMON_CAPABILITY)"],
  [0x0101, "the relay refused this request as unauthorized (UNAUTHORIZED)"],
  [0x0102, "the relay's quota for this session is spent (QUOTA_EXCEEDED)"],
  [0x0103, "the relay is throttling this session (THROTTLED)"],
  [0x0104, "the relay's policy refused this request (BLOCKED_BY_POLICY)"],
  [0x0201, "the destination is unreachable (DEST_UNREACHABLE)"],
  [0x0202, "the destination refused the connection (DEST_REFUSED)"],
  [0x0203, "the destination timed out (DEST_TIMEOUT)"],
  [0x0204, "the destination address is not valid (DEST_INVALID)"],
  [0x0205, "the destination's name did not resolve (DNS_FAILURE)"],
]);

export function describe(code) {
  switch (code) {
    case E_BAD_URL:
      return "unusable URL (only http:// is supported: TLS is not linked into this build)";
    case E_NO_CLIENT:
      return "translator refused to create a client";
    case E_MALFORMED:
      return "the origin sent a response this client cannot parse";
    case E_TRUNCATED:
      return "the stream ended before the response was complete";
    case E_TIMEOUT:
      return "timed out waiting for the response";
    case E_CARRIER:
      return "the carrier failed: it closed early, or sent a message this host cannot hold";
    case -22:
      return "the translator refused an argument (invalid)";
    default: {
      const peer = WTP.get(-code);
      return peer ?? `failed with code ${code}`;
    }
  }
}

/**
 * Fetches `url` through the relay and resolves with the raw response bytes:
 * status line, headers, blank line, decoded body (as `curl -i` prints it).
 * The buffer carries whatever the client printed on stderr as `.stderr`,
 * which on a failure is where the peer's own reason lands.
 */
export async function run(url, { relay = "127.0.0.1:8081", timeoutMs = 15_000 } = {}) {
  for (const file of [C_WASM, WTP_WASM]) {
    if (!fs.existsSync(file)) {
      throw new Error(`missing ${file}: run c/build.mjs and relay's npm run build:wasm`);
    }
  }
  const urlBytes = Buffer.from(url, "utf8");
  if (urlBytes.length === 0 || urlBytes.length >= URL_CAP) {
    throw Object.assign(new Error(`wayfetch: ${describe(E_BAD_URL)}`), { code: E_BAD_URL });
  }

  const core = (await WebAssembly.instantiate(fs.readFileSync(WTP_WASM), {})).instance.exports;
  const coreIn = core.waf_alloc(SCRATCH);
  const coreOut = core.waf_alloc(SCRATCH);
  let c = null;
  let handle = 0;
  let ws = null;
  const output = [];
  const diagnostics = [];
  const coreBytes = () => new Uint8Array(core.memory.buffer);
  const cBytes = () => new Uint8Array(c.memory.buffer);

  // Copy C bytes at `ptr` into translator memory; returns the core pointer.
  const put = (ptr, len) => {
    if (len > SCRATCH) throw new Error("C passed more bytes than the host scratch holds");
    coreBytes().set(cBytes().subarray(ptr, ptr + len), coreIn);
    return coreIn;
  };
  const get = (ptr, from, len) => cBytes().set(coreBytes().subarray(from, from + len), ptr);

  const waf = {
    waf_client_new: (ms, sw, sess, mf, token, tokenLen) => {
      handle = core.waf_client_new(ms, sw, sess, mf, tokenLen ? put(token, tokenLen) : 0, tokenLen);
      return handle;
    },
    waf_client_free: (h) => core.waf_client_free(h),
    waf_ready: (h) => core.waf_ready(h),
    waf_last_error: (h) => core.waf_last_error(h),
    waf_open: (h, host, hostLen, port) => core.waf_open(h, put(host, hostLen), hostLen, port),
    waf_write: (h, s, ptr, len) => core.waf_write(h, s, put(ptr, len), len),
    waf_read: (h, s, ptr, len) => {
      const n = core.waf_read(h, s, coreOut, len);
      if (n > 0) get(ptr, coreOut, n);
      return n;
    },
    waf_fin: (h, s) => core.waf_fin(h, s),
    waf_reset: (h, s, code) => core.waf_reset(h, s, code),
    waf_resolve: (h, host, len) => core.waf_resolve(h, put(host, len), len),
    waf_take_output: (h, dst, cap) => {
      const n = core.waf_take_output(h, coreOut, cap);
      if (n > 0) get(dst, coreOut, n);
      return n;
    },
    waf_poll: (h, dst, cap) => {
      const n = core.waf_poll(h, coreOut, cap);
      if (n > 0) get(dst, coreOut, n * 4);
      return n;
    },
    waf_readable_pending: (h) => core.waf_readable_pending(h),
    waf_closed_pending: (h) => core.waf_closed_pending(h),
    waf_take_closed: (h, dst, cap) => {
      const n = core.waf_take_closed(h, coreOut, cap);
      if (n > 0) get(dst, coreOut, n * 6);
      return n;
    },
    waf_resolved_pending: (h) => core.waf_resolved_pending(h),
    waf_resolved_len: (h) => core.waf_resolved_len(h),
    waf_take_resolved: (h, dst, cap) => {
      const len = core.waf_resolved_len(h);
      const n = core.waf_take_resolved(h, coreOut, cap);
      if (len > 0) get(dst, coreOut, Math.min(len, cap));
      return n;
    },
    waf_peer_error: (h, stream, dst, cap) => {
      const len = core.waf_peer_error(h, stream, coreOut, cap);
      if (cap > 0 && len > 0) get(dst, coreOut, Math.min(len, cap));
      return len;
    },
  };

  const host = {
    host_emit: (ptr, len) => {
      ws.send(cBytes().subarray(ptr, ptr + len));
      return len;
    },
    host_out: (ptr, len) => {
      output.push(Buffer.from(cBytes().subarray(ptr, ptr + len)));
      return len;
    },
    // Diagnostics, never response bytes: the peer's own reason for a stream it
    // closed travels here so the body on stdout stays the body.
    host_err: (ptr, len) => {
      diagnostics.push(Buffer.from(cBytes().subarray(ptr, ptr + len)));
      return len;
    },
  };

  c = (await WebAssembly.instantiate(fs.readFileSync(C_WASM), { waf, host })).instance.exports;

  ws = new WebSocket(`ws://${relay}/`, "wayfarer-transport");
  ws.binaryType = "arraybuffer";
  return new Promise((resolve, reject) => {
    let settled = false;
    let deliver = null;
    const early = [];
    const timer = setTimeout(() => settle(E_TIMEOUT), timeoutMs);

    function settle(code) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {}
      const stderr = Buffer.concat(diagnostics).toString("utf8");
      if (code) {
        reject(
          Object.assign(new Error(`wayfetch: ${describe(code)}`), {
            code,
            output: Buffer.concat(output),
            stderr,
          }),
        );
      } else {
        // The response bytes, with whatever the client said on stderr beside them.
        resolve(Object.assign(Buffer.concat(output), { stderr }));
      }
    }

    function step() {
      if (settled) return;
      const r = c.wayfetch_step();
      if (r === 0) settle(0);
      else if (r < 0) settle(r);
    }

    function feed(bytes) {
      // One carrier message must fit the scratch this host copies it into: a
      // message past it would write outside [coreIn, coreIn + SCRATCH) or be
      // parsed from the host's own memory, and a throw here has no caller.
      if (bytes.length > SCRATCH) return settle(E_CARRIER);
      coreBytes().set(bytes, coreIn);
      const r = core.waf_on_bytes(handle, coreIn, bytes.length);
      if (r !== 0) settle(r);
      else step();
    }

    ws.addEventListener("message", (ev) => {
      const bytes = Buffer.from(ev.data);
      if (deliver) deliver(bytes);
      else early.push(bytes);
    });
    ws.addEventListener("error", () => settle(E_CARRIER));
    ws.addEventListener("close", () => settle(E_CARRIER));
    ws.addEventListener("open", () => {
      deliver = feed;
      const r = c.wayfetch_begin(urlBytes.length);
      if (r === 0) settle(0);
      else if (r < 0) settle(r);
      for (const bytes of early) feed(bytes);
    });
    cBytes().set(urlBytes, c.wayfetch_url_buf());
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const flag = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args.splice(i, 2)[1] : null;
  };
  const relay = flag("--relay") ?? "127.0.0.1:8081";
  const out = flag("--out");
  const bodyOnly = args.includes("--body");
  const url = args.find((a) => !a.startsWith("--"));
  if (!url) {
    console.error("usage: node c/host.mjs <http://url> [--relay host:port] [--body] [--out path]");
    process.exit(2);
  }
  try {
    let response = await run(url, { relay });
    if (bodyOnly) {
      const split = response.indexOf("\r\n\r\n");
      if (split >= 0) response = response.subarray(split + 4);
    }
    if (response.stderr) process.stderr.write(response.stderr);
    if (out) fs.writeFileSync(out, response);
    else process.stdout.write(response);
  } catch (err) {
    if (err.stderr) process.stderr.write(err.stderr);
    console.error(err.message);
    process.exit(1);
  }
}
