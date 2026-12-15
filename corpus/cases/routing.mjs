// Everything that decides whether a request stays inside the worker prefix:
// root-absolute URLs, redirects and cookies. These are the failures the
// rewriter exists to fix, so the baseline records them instead of hiding them.

import { page, text } from "../fixtures.mjs";

const png = (req, res) => {
  res.writeHead(200, { "content-type": "image/png", "content-length": 1 });
  res.end(Buffer.from([0]));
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
      { check: "origin-saw", path: "/abs.png", via: "direct" },
      {
        check: "images-loaded",
        known: { owner: "routing", why: "the absolute URL left the worker prefix and 404ed at the harness" },
      },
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
      {
        check: "element-text",
        key: "landed",
        value: "redirect-landed",
        known: { owner: "routing", why: "a root-absolute Location escapes the prefix and lands on the harness 404" },
      },
    ],
  },

  {
    id: "set-cookie-roundtrip",
    channels: ["cookies"],
    settle: { fact: "whoami" },
    page: () => ({
      "/": page(
        "corpus cookies",
        `<p data-wf="whoami">pending</p>
         <script>
           fetch("whoami").then((r) => r.text()).then((body) => {
             document.querySelector('[data-wf="whoami"]').textContent = body.trim();
             window.__wf = { whoami: body.trim() };
           });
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
      {
        check: "cookie-visible",
        name: "sid",
        known: { owner: "sandbox", why: "Set-Cookie on a response the worker constructs never reaches the jar" },
      },
      {
        check: "origin-header",
        path: "/whoami",
        header: "cookie",
        matches: "sid=abc",
        known: { owner: "sandbox", why: "nothing to send upstream: the jar never saw the cookie" },
      },
    ],
  },
];
