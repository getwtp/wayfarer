// Everything that decides whether a request stays inside the worker prefix:
// root-absolute URLs, redirects and cookies. Root-absolute URLs and a redirect
// were the rewriter's first two requirements; both are mapped now, so these
// cases guard the pass instead of recording it.

import { page, text } from "../fixtures.mjs";

// A real 1x1 PNG: an image check on a body the browser cannot decode proves
// nothing about routing.
const PIXEL = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

const png = (req, res) => {
  res.writeHead(200, { "content-type": "image/png", "content-length": PIXEL.length });
  res.end(PIXEL);
};

export default [
  {
    id: "root-absolute-url",
    channels: ["documents"],
    settle: null,
    page: (port) => ({
      "/": page(
        "corpus root-absolute",
        `<img id="rel" src="rel.png" alt="">
         <img id="abs" src="http://127.0.0.1:${port}/abs.png" alt="">`,
      ),
      "/rel.png": png,
      "/abs.png": png,
    }),
    assertions: [
      { check: "origin-saw", path: "/rel.png", via: "worker" },
      { check: "origin-saw", path: "/abs.png", via: "worker" },
      { check: "images-loaded" },
    ],
  },

  {
    id: "stylesheet-root-absolute-url",
    channels: ["documents"],
    settle: { fact: "url" },
    page: () => ({
      "/": page(
        "corpus stylesheet root-absolute",
        `<p data-wf="url">pending</p>
         <script>
           fetch("style.css")
             .then((r) => r.text())
             .then((css) => {
               const at = css.indexOf("url(") + 4;
               const url = css.slice(at, css.indexOf(")", at));
               document.querySelector('[data-wf="url"]').textContent = url;
               window.__wf = { url };
             });
         </script>`,
        `<link rel="stylesheet" href="style.css">`,
      ),
      // A CSS body is its own pass: a url() there escapes the prefix the way
      // an attribute does. The page reports the url() it was served, which is
      // the mapping itself; whether the engine then fetches the image is the
      // engine's business, so this case does not depend on it.
      "/style.css": text(
        "text/css",
        "body { background-color: rgb(4, 5, 6); background-image: url(/bg.png); }",
      ),
      "/bg.png": png,
    }),
    assertions: [
      { check: "background-color", value: "rgb(4, 5, 6)" },
      { check: "element-matches", key: "url", pattern: "^/sw/http://127[.]0[.]0[.]1:" },
    ],
  },

  {
    id: "redirect-relative",
    channels: ["routing"],
    settle: { fact: "landed" },
    page: () => ({
      "/": page(
        "corpus redirect relative",
        `<p data-wf="landed">pending</p>
         <script>
           fetch("a").then((r) => r.text()).then((body) => {
             document.querySelector('[data-wf="landed"]').textContent = body.trim();
             window.__wf = { landed: body.trim() };
           });
         </script>`,
      ),
      "/a": (req, res) => {
        res.writeHead(302, { location: "b", "content-length": 0 });
        res.end();
      },
      "/b": text("text/plain", "redirect-landed"),
    }),
    assertions: [
      { check: "element-text", key: "landed", value: "redirect-landed" },
      { check: "origin-saw", path: "/b", via: "worker" },
    ],
  },

  {
    id: "redirect-root-absolute",
    channels: ["routing"],
    settle: { fact: "landed" },
    page: () => ({
      "/": page(
        "corpus redirect absolute",
        `<p data-wf="landed">pending</p>
         <script>
           fetch("a").then((r) => r.text()).then((body) => {
             document.querySelector('[data-wf="landed"]').textContent = body.trim();
             window.__wf = { landed: body.trim() };
           });
         </script>`,
      ),
      "/a": (req, res) => {
        res.writeHead(302, { location: "/b", "content-length": 0 });
        res.end();
      },
      "/b": text("text/plain", "redirect-landed"),
    }),
    assertions: [
      { check: "element-text", key: "landed", value: "redirect-landed" },
    ],
  },

  {
    id: "set-cookie-roundtrip",
    channels: ["cookies"],
    settle: { fact: "second" },
    page: () => ({
      "/": page(
        "corpus cookies",
        `<p data-wf="first">pending</p><p data-wf="second">pending</p>
         <script>
           // Two requests in order: the first is what sets the cookie, the second
           // is the only proof the jar handed it back. The page cannot see the
           // target origin's cookies itself — it lives on the harness origin, and
           // that separation is the point.
           (async () => {
             const first = (await (await fetch("whoami")).text()).trim();
             const second = (await (await fetch("whoami")).text()).trim();
             document.querySelector('[data-wf="first"]').textContent = first;
             document.querySelector('[data-wf="second"]').textContent = second;
             window.__wf = { first, second };
           })();
         </script>`,
      ),
      "/whoami": (req, res) => {
        res.writeHead(200, {
          "content-type": "text/plain",
          "set-cookie": "sid=abc; Path=/; SameSite=Lax",
          "cache-control": "no-store",
        });
        res.end(req.headers.cookie ?? "no-cookie");
      },
    }),
    assertions: [
      { check: "element-text", key: "first", value: "no-cookie" },
      { check: "element-text", key: "second", value: "sid=abc" },
      { check: "origin-header", path: "/whoami", header: "cookie", matches: "sid=abc" },
    ],
  },
];
