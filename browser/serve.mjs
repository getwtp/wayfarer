// Serves the harness page, the service worker and the translator module on
// http://127.0.0.1:<port> — loopback is a secure context, so service workers
// are allowed without TLS.
//
//   node browser/serve.mjs [--port 8090]
//   open http://127.0.0.1:8090/?relay=127.0.0.1:8081&target=http://example.com/

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
// Downloaded from getwtp/translator by fetch-wtp.mjs.
const WASM = path.join(HERE, "wtp.wasm");
// Downloaded from getwtp/rewriter by fetch-rewriter.mjs.
const REWRITER = path.join(HERE, "rewriter.wasm");
// Downloaded from getwtp/wtls by fetch-wtls.mjs; the crate lives there now.
const WTLS = path.join(HERE, "wtls.wasm");

const FILES = {
  // The shell is the one document that may ask this worker for a token, so it is
  // the one document a page on this origin must not be able to script: a proxied
  // page is same-origin with it, and COOP is what leaves `window.open(shell)`
  // with a reference it cannot read. See bind-gate.js.
  "/": { file: path.join(HERE, "index.html"), type: "text/html; charset=utf-8", headers: { "cross-origin-opener-policy": "same-origin" } },
  "/index.html": { file: path.join(HERE, "index.html"), type: "text/html; charset=utf-8", headers: { "cross-origin-opener-policy": "same-origin" } },
  // The shell the origin-leak harness drives. Its own document, so the worker's
  // mint gate sees the shell it was registered for; same COOP for the same reason.
  "/leak/shell.html": { file: path.join(HERE, "leak", "shell.html"), type: "text/html; charset=utf-8", headers: { "cross-origin-opener-policy": "same-origin" } },
  "/probe.html": { file: path.join(HERE, "probe.html"), type: "text/html; charset=utf-8" },
  "/probe.js": { file: path.join(HERE, "probe.js"), type: "text/javascript; charset=utf-8" },
  "/resume.html": { file: path.join(HERE, "resume.html"), type: "text/html; charset=utf-8" },
  "/resume.js": { file: path.join(HERE, "resume.js"), type: "text/javascript; charset=utf-8" },
  "/dns.html": { file: path.join(HERE, "dns.html"), type: "text/html; charset=utf-8" },
  "/dns.js": { file: path.join(HERE, "dns.js"), type: "text/javascript; charset=utf-8" },
  "/dns-wire.js": { file: path.join(HERE, "dns-wire.js"), type: "text/javascript; charset=utf-8" },
  "/sw.js": { file: path.join(HERE, "sw.js"), type: "text/javascript; charset=utf-8" },
  "/wtp.js": { file: path.join(HERE, "wtp.js"), type: "text/javascript; charset=utf-8" },
  "/wt.js": { file: path.join(HERE, "wt.js"), type: "text/javascript; charset=utf-8" },
  "/frames.js": { file: path.join(HERE, "frames.js"), type: "text/javascript; charset=utf-8" },
  "/transport.js": { file: path.join(HERE, "transport.js"), type: "text/javascript; charset=utf-8" },
  "/body.js": { file: path.join(HERE, "body.js"), type: "text/javascript; charset=utf-8" },
  "/jar.js": { file: path.join(HERE, "jar.js"), type: "text/javascript; charset=utf-8" },
  "/rewrite.js": { file: path.join(HERE, "rewrite.js"), type: "text/javascript; charset=utf-8" },
  "/token.js": { file: path.join(HERE, "token.js"), type: "text/javascript; charset=utf-8" },
  "/head.js": { file: path.join(HERE, "head.js"), type: "text/javascript; charset=utf-8" },
  "/bind-gate.js": { file: path.join(HERE, "bind-gate.js"), type: "text/javascript; charset=utf-8" },
  "/proxy-url.js": { file: path.join(HERE, "proxy-url.js"), type: "text/javascript; charset=utf-8" },
  "/bind.js": { file: path.join(HERE, "bind.js"), type: "text/javascript; charset=utf-8" },
  // The origin sandbox's page half. Injected by the worker as a classic script, so
  // it must be served, not imported.
  "/sandbox/boot.js": { file: path.join(HERE, "sandbox", "boot.js"), type: "text/javascript; charset=utf-8" },
  "/sandbox/attach.js": { file: path.join(HERE, "sandbox", "attach.js"), type: "text/javascript; charset=utf-8" },
  "/request.js": { file: path.join(HERE, "request.js"), type: "text/javascript; charset=utf-8" },
  "/wtp.wasm": { file: WASM, type: "application/wasm" },
  "/rewriter.wasm": { file: REWRITER, type: "application/wasm" },
  "/wtls.wasm": { file: WTLS, type: "application/wasm" },
  "/tls.js": { file: path.join(HERE, "tls.js"), type: "text/javascript; charset=utf-8" },
  "/channel.js": { file: path.join(HERE, "channel.js"), type: "text/javascript; charset=utf-8" },
};

export function startServer(port = 0) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const entry = FILES[url.pathname];
    if (!entry) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found\n");
      return;
    }
    fs.readFile(entry.file, (err, bytes) => {
      if (err) {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end(`missing ${path.basename(entry.file)}: build the translator first (relay's npm run build:wasm)\n`);
        return;
      }
      res.writeHead(200, { "content-type": entry.type, "cache-control": "no-store", ...entry.headers });
      res.end(bytes);
    });
  });
  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const flag = (name, fallback) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : fallback;
  };
  const port = Number(flag("--port", 8090));
  const relay = flag("--relay", "127.0.0.1:8081");
  const target = flag("--target", "http://example.com/");
  const { port: actual } = await startServer(port);
  console.log(`harness: http://127.0.0.1:${actual}/?relay=${relay}&target=${encodeURIComponent(target)}`);
}
