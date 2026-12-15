// Synthetic origins for the channel corpus.
//
// One local HTTP server per case, with a request log that tells traffic the
// worker carried apart from traffic that escaped to the origin directly. The
// worker stamps its own User-Agent, so the origin is the witness: nothing in
// the service worker or the relay has to cooperate with the test.

import http from "node:http";

const WORKER_UA = /wayfarer-browser/;

export async function startOrigin() {
  const log = [];
  let routes = {};
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    log.push({
      method: req.method,
      path: url.pathname + url.search,
      via: WORKER_UA.test(req.headers["user-agent"] ?? "") ? "worker" : "direct",
      headers: req.headers,
    });
    const handler = routes[url.pathname];
    if (!handler) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("no route\n");
      return;
    }
    try {
      handler(req, res, url);
    } catch (err) {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end(String(err && err.stack));
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: server.address().port,
    log,
    setRoutes(map) {
      routes = map;
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

export const page = (title, body, head = "") => (req, res) => {
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(
    `<!doctype html><meta charset="utf-8"><title>${title}</title>${head}<body>${body}</body>`,
  );
};

export const text = (type, body, status = 200) => (req, res) => {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
  res.end(body);
};

export const json = (value) => text("application/json", JSON.stringify(value));
