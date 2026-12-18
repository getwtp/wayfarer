// The origin the leak corpus runs on.
//
// A name, not 127.0.0.1: the harness is on 127.0.0.1, so no string in a site URL
// can be a prefix of the harvester's and a hit test cannot be fooled by two ports
// that happen to share digits. Bound to every interface because `localhost` may
// resolve to either family and the relay dials the name it was given.

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

const FILES = {
  "/leak/page.html": ["page.html", "text/html; charset=utf-8"],
  "/leak/corpus.js": ["corpus.js", "text/javascript; charset=utf-8"],
  "/leak/worker.js": ["worker.js", "text/javascript; charset=utf-8"],
};

const STYLE = "body { background-color: rgb(1, 2, 3); }";

export async function startOrigin() {
  const log = [];
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, "http://localhost").pathname;
    log.push(pathname);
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
