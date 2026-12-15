// A page whose subresources are relative: the case v1 already passes. It is
// here as the baseline, so a later channel failure has something to be compared
// against.
//
// Every URL is relative on purpose. A root-absolute URL leaves the worker's
// prefix, which is a routing gap with its own case, not a channel failure.

import { page, text, json } from "../fixtures.mjs";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

export default {
  id: "documents-relative",
  channels: ["documents"],
  settle: { fact: "api" },
  page: () => ({
    "/": page(
      "corpus documents",
      `<h1 data-wf="heading">documents</h1>
       <img id="pixel" src="pixel.png" alt="">
       <p data-wf="api">pending</p>
       <script src="app.js"></script>`,
      `<link rel="stylesheet" href="style.css">`,
    ),
    "/style.css": text("text/css", "body { background-color: rgb(1, 2, 3); }"),
    "/pixel.png": (req, res) => {
      res.writeHead(200, { "content-type": "image/png", "content-length": PNG.length });
      res.end(PNG);
    },
    "/app.js": text(
      "text/javascript",
      `fetch("api")
        .then((r) => r.json())
        .then((body) => {
          document.querySelector('[data-wf="api"]').textContent = String(body.answer);
          window.__wf = { api: body.answer };
        });`,
    ),
    "/api": json({ answer: 42 }),
  }),
  assertions: [
    { check: "title-matches", pattern: "^corpus documents$" },
    { check: "element-text", key: "heading", value: "documents" },
    { check: "element-text", key: "api", value: "42" },
    { check: "background-color", value: "rgb(1, 2, 3)" },
    { check: "images-loaded" },
    { check: "origin-saw", path: "/style.css", via: "worker" },
    { check: "origin-saw", path: "/pixel.png", via: "worker" },
    { check: "origin-saw", path: "/api", via: "worker" },
  ],
};
