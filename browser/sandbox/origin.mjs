// The origins the isolation suite runs against.
//
// Two of them, on purpose: a cookie must reach the site that set it and no other,
// and "another site" has to be a real second origin (a different port is one) or
// the test proves nothing. Each server remembers what it was asked for and what
// `Cookie:` line arrived with it, so the assertion is made on the bytes the origin
// received, not on what the page believes.
//
// The page served here is the probe `sandbox/test.mjs` drives: it reads and writes
// the surfaces the sandbox owns, and nothing else. `?size=N` answers it as a
// document of exactly N bytes, with the probe's own markup behind the padding —
// past the worker's 2 MiB buffer a document is streamed rather than held whole,
// and a cookie or storage assertion that has only ever run in a small document
// has not been asked about the shape a real site has.

import http from "node:http";

const TEMPLATE = (name) => `<!doctype html>
<meta charset="utf-8" />
<title>sandbox probe — ${name}</title>
<link rel="icon" href="data:," />
<!--pad-->
<script type="module">
  const read = () => ({
    url: document.URL,
    base: document.baseURI,
    origin: window.origin,
    anchor: Object.assign(document.createElement("a"), { href: "next/page" }).href,
    referrer: document.referrer,
  });

  window.probe = {
    site: ${JSON.stringify(name)},
    cookie: () => document.cookie,
    setCookie: (value) => {
      document.cookie = value;
    },
    read,
    text: async (path) => (await fetch(path)).text(),
    local: () => localStorage,
    session: () => sessionStorage,

    // A page patching on top of the sandbox and then reverting must not leave the
    // sandbox broken: the saved descriptor is the sandbox's own, and it is put
    // back exactly as it was found.
    survive: async () => {
      const out = { faithfulBefore: read() };
      const saved = Object.getOwnPropertyDescriptor(Document.prototype, "URL");
      Object.defineProperty(Document.prototype, "URL", { configurable: true, get: () => "page-patch" });
      out.duringPagePatch = document.URL;
      Object.defineProperty(Document.prototype, "URL", saved);
      out.afterRestore = read();

      // Applied twice: the same script, loaded again by the page itself. Its
      // address is built rather than written, because a URL written as a string
      // literal in this document is a URL the rewriter maps — and this case is
      // about the sandbox surviving a second load, not about the rewriter.
      const sandboxUrl = new URL(["sandbox", "boot.js"].join("/"), location.origin + "/").href;
      await new Promise((done, fail) => {
        const script = document.createElement("script");
        script.src = sandboxUrl;
        script.onload = done;
        script.onerror = () => fail(new Error("the sandbox script did not load: " + script.src));
        document.head.append(script);
      });
      out.afterSecondLoad = read();
      return out;
    },
  };
</script>
<p>${name}</p>
`;

const MARKER = "<!--pad-->";
const OPEN = "<!--";
const CLOSE = "-->";

const pages = new Map();

/** The probe as a document of exactly `size` bytes, or the template if it is shorter. */
export function pageFor(name, size = 0) {
  const wanted = Number.isFinite(size) && size > 0 ? Math.floor(size) : 0;
  const key = `${name}/${wanted}`;
  const held = pages.get(key);
  if (held) return held;
  const template = TEMPLATE(name);
  const at = template.indexOf(MARKER);
  if (at < 0) throw new Error("the probe template has no padding marker");
  const room = wanted - (template.length - MARKER.length) - OPEN.length - CLOSE.length;
  const out = template.slice(0, at) + OPEN + (room > 0 ? "x".repeat(room) : "") + CLOSE + template.slice(at + MARKER.length);
  const bytes = Buffer.from(out, "utf8");
  pages.set(key, bytes);
  return bytes;
}

export async function startOrigin(name) {
  const log = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    log.push({ path: url.pathname, cookie: req.headers.cookie ?? null });
    if (url.pathname === "/probe.html" || url.pathname === "/") {
      const bytes = pageFor(name, Number(url.searchParams.get("size") ?? 0) || 0);
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-length": String(bytes.length),
      });
      res.end(bytes);
      return;
    }
    if (url.pathname === "/mark") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      res.end("ok");
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("no\n");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return { name, server, port, base: `http://localhost:${port}`, log };
}

export async function startOrigins(names = ["alpha", "beta"]) {
  const origins = [];
  for (const name of names) origins.push(await startOrigin(name));
  return origins;
}
