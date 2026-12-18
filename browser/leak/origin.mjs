// The origin the leak corpus runs on.
//
// A name, not 127.0.0.1: the harness is on 127.0.0.1, so no string in a site URL
// can be a prefix of the harvester's and a hit test cannot be fooled by two ports
// that happen to share digits. Bound to every interface because `localhost` may
// resolve to either family and the relay dials the name it was given.
//
// `?size=N` answers `/leak/page.html` as a document of exactly N bytes, by
// expanding the padding marker in page.html. The worker holds a body whole up to
// BODY_CAP (2 MiB) and streams it past that, so the size is the only lever that
// chooses the path a document takes through the worker — and it has to be a size
// this server counts, not one the markup happens to reach.

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

const FILES = {
  "/leak/corpus.js": ["corpus.js", "text/javascript; charset=utf-8"],
  "/leak/worker.js": ["worker.js", "text/javascript; charset=utf-8"],
};

const STYLE = "body { background-color: rgb(1, 2, 3); }";

// The document every size is cut from. The marker is where the padding goes, so
// it lands between the `early` probes and the `late` ones and nothing else moves.
const TEMPLATE = fs.readFileSync(path.join(HERE, "page.html"), "utf8");
const MARKER = "<!--pad-->";
const OPEN = "<!--";
const CLOSE = "-->";

const documents = new Map();

/** The page as a document of exactly `size` bytes, or the template if it is longer. */
export function documentOf(size) {
  const wanted = Number.isFinite(size) && size > 0 ? Math.floor(size) : 0;
  const held = documents.get(wanted);
  if (held) return held;
  const at = TEMPLATE.indexOf(MARKER);
  if (at < 0) throw new Error("page.html has no <!--pad--> marker, so no size can be cut from it");
  const room = wanted - (TEMPLATE.length - MARKER.length) - OPEN.length - CLOSE.length;
  const pad = room > 0 ? "x".repeat(room) : "";
  const out = TEMPLATE.slice(0, at) + OPEN + pad + CLOSE + TEMPLATE.slice(at + MARKER.length);
  const bytes = Buffer.from(out, "utf8");
  documents.set(wanted, bytes);
  return bytes;
}

export async function startOrigin() {
  const log = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    const pathname = url.pathname;
    log.push(pathname);
    if (pathname === "/leak/page.html") {
      const size = Number(url.searchParams.get("size") ?? 0) || 0;
      const bytes = documentOf(size);
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-length": String(bytes.length),
      });
      res.end(bytes);
      return;
    }
    const entry = FILES[pathname];
    if (entry) {
      fs.readFile(path.join(HERE, entry[0]), (err, bytes) => {
        if (err) {
          res.writeHead(500, { "content-type": "text/plain" });
          res.end(`missing ${entry[0]}\n`);
          return;
        }
        res.writeHead(200, { "content-type": entry[1], "cache-control": "no-store" });
        res.end(bytes);
      });
      return;
    }
    if (pathname === "/leak/style.css") {
      res.writeHead(200, { "content-type": "text/css", "cache-control": "no-store" });
      res.end(STYLE);
      return;
    }
    if (pathname === "/leak/api") {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ answer: 42 }));
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("no\n");
  });
  await new Promise((resolve) => server.listen(0, resolve));
  return { server, port: server.address().port, base: `http://localhost:${server.address().port}`, log };
}
