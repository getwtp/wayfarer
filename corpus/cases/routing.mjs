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

// A body bigger than the worker's 2 MiB buffer. One comment, so the pass is
// measured on a construct it copies through rather than on text it renders.
const BIG_BYTES = 16 * 1024 * 1024;

// The body the streaming bound has to be able to see: holding it would cost more
// than the bound the case sets, which is the only way that bound can fail for the
// reason it is named for. 128 MiB of comment, so the worker's 2 MiB cap puts it on
// the streaming pass and the image after it is still mapped there. Measured here,
// streaming costs ~300 MiB of browser RSS and holding would add ~256 MiB on top.
const HOLD_BYTES = 128 * 1024 * 1024;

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
      { check: "element-matches", key: "url", pattern: "^/sw/[^/]+/http://127[.]0[.]0[.]1:" },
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

  {
    // The class the live tier loses pages to: a request built in JavaScript from
    // a string literal. The literal is mapped by the JS pass, so the fetch stays
    // in the prefix; without it the request resolves against the harness and the
    // origin never sees it.
    id: "js-string-url",
    channels: ["routing", "documents"],
    settle: { fact: "text" },
    page: () => ({
      "/": page(
        "corpus js string",
        `<p data-wf="text">pending</p>
         <script>
           fetch("/api/js")
             .then((r) => r.text())
             .then((body) => {
               const text = body.trim();
               document.querySelector('[data-wf="text"]').textContent = text;
               window.__wf = { text };
             });
         </script>`,
      ),
      "/api/js": text("text/plain", "js-string-ok"),
    }),
    assertions: [
      { check: "element-text", key: "text", value: "js-string-ok" },
      { check: "origin-saw", path: "/api/js", via: "worker" },
    ],
  },

  {
    // The buffer's own boundary: a document past the worker's 2 MiB cap. The
    // bulk is one comment, so the pass copies it through rather than holding it,
    // and the image after it has to be mapped by the streaming scanner. Before
    // the streaming pass this body streamed unrewritten: the image left the
    // prefix, the harness answered it, and the origin never saw the request.
    id: "body-over-cap",
    channels: ["routing", "documents"],
    memory: true,
    settle: { fact: "src" },
    page: () => ({
      "/": (req, res) => {
        const body = Buffer.concat([
          Buffer.from('<!doctype html><meta charset="utf-8"><title>corpus body over cap</title>'),
          Buffer.from("<!--"),
          Buffer.alloc(BIG_BYTES, 0x78),
          Buffer.from("-->"),
          Buffer.from(
            '<body><img id="px" src="/pixel.png" alt=""><p data-wf="src">pending</p>' +
              '<script>const img = document.getElementById("px");' +
              'const src = img.getAttribute("src");' +
              'document.querySelector(\'[data-wf="src"]\').textContent = src;' +
              "window.__wf = { src };</script></body>",
          ),
        ]);
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "content-length": body.length,
          "cache-control": "no-store",
        });
        res.end(body);
      },
      "/pixel.png": png,
    }),
    assertions: [
      // The mapped attribute, as the document sees it.
      { check: "element-matches", key: "src", pattern: "^/sw/[^/]+/http://127[.]0[.]0[.]1:" },
      { check: "origin-saw", path: "/pixel.png", via: "worker" },
      { check: "images-loaded" },
      // The figure is the whole browser tree over the case's own baseline. It is
      // a runaway canary, not the streaming claim: at 16 MiB a held body costs
      // ~32 MiB, so no bound that the browser's own heap noise (200-300 MiB on a
      // runner) does not also cross could ever see holding here. What this catches
      // is a body landing somewhere it has no business being, by the hundred MiB.
      // The streaming claim is the 2 MiB split and corpus/stream-heap.mjs, and
      // the case that can see holding is body-over-cap-hold.
      { check: "rss-delta-under", mib: 512, bodyMib: 16 },
    ],
  },

  {
    // The bound this case sets can see holding, which the one above cannot: a
    // 128 MiB body costs ~300 MiB streamed and ~556 MiB held, and the bound is
    // 512 MiB, so the bound sits between the two. It is the streaming claim with a
    // test that could actually fail for it.
    //
    // Chromium only. RSS noise is the browser's, not the worker's, so three
    // engines at this body size would buy three noisy numbers rather than three
    // engines' worth of evidence.
    id: "body-over-cap-hold",
    channels: ["routing"],
    engines: ["chromium"],
    why: "the RSS bound is a per-engine figure and Chromium is the engine the memory sampler reads; a second engine at this body size buys noise, not evidence",
    memory: true,
    settle: { fact: "src" },
    page: () => ({
      "/": (req, res) => {
        const body = Buffer.concat([
          Buffer.from('<!doctype html><meta charset="utf-8"><title>corpus body that would be held</title>'),
          Buffer.from("<!--"),
          Buffer.alloc(HOLD_BYTES, 0x78),
          Buffer.from("-->"),
          Buffer.from(
            '<body><img id="px" src="/pixel.png" alt=""><p data-wf="src">pending</p>' +
              '<script>const img = document.getElementById("px");' +
              'const src = img.getAttribute("src");' +
              'document.querySelector(\'[data-wf="src"]\').textContent = src;' +
              "window.__wf = { src };</script></body>",
          ),
        ]);
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "content-length": body.length,
          "cache-control": "no-store",
        });
        res.end(body);
      },
      "/pixel.png": png,
    }),
    assertions: [
      { check: "element-matches", key: "src", pattern: "^/sw/[^/]+/http://127[.]0[.]0[.]1:" },
      { check: "origin-saw", path: "/pixel.png", via: "worker" },
      { check: "images-loaded" },
      { check: "rss-delta-under", mib: 512, bodyMib: 128 },
    ],
  },
];
