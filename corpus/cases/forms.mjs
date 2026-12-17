// Forms: the channels that need a request body. A real form submission (the
// browser navigates the frame and the origin answers with the document), the
// three shapes a page posts — JSON, multipart, and a body past the worker's
// bound — and the redirect after a POST, which is one case of its own because
// WebKit drops the body on a redirect the service worker answered.
//
// The redirect case is scoped to the engines whose browser re-sends that body
// (`engines` + `why`); the run prints a SKIP with the reason on WebKit rather
// than an assertion that quietly means less there.

import { page, text } from "../fixtures.mjs";

// The bound the worker states in browser/request.js. It is repeated here on
// purpose: a case that imported it could not fail when the bound moved.
const REQUEST_CAP = 1024 * 1024;

const readBody = (req) =>
  new Promise((resolve) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString()));
  });

const form = `<form method="post" action="submit">
  <input name="who" value="corpus">
  <button type="submit">send</button>
</form>
<script>document.querySelector("form").submit();</script>`;

const landed = (body) =>
  `<!doctype html><meta charset="utf-8"><title>corpus form landed</title>` +
  `<body><p data-wf="landed">${body}</p></body>`;

export default [
  {
    id: "form-post",
    channels: ["forms"],
    settle: { fact: "landed" },
    page: () => ({
      "/": page("corpus form", form),
      // The origin answers the submission with the document the browser lands
      // on, echoing the bytes it read: a POST that arrived empty is visible in
      // the page, not only in the origin's log.
      "/submit": async (req, res) => {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        res.end(landed(await readBody(req)));
      },
    }),
    assertions: [
      { check: "element-text", key: "landed", value: "who=corpus" },
      { check: "origin-method", path: "/submit", method: "POST", via: "worker" },
      { check: "origin-header", path: "/submit", header: "content-type", matches: "^application/x-www-form-urlencoded" },
    ],
  },

  {
    id: "post-redirect-307",
    channels: ["forms"],
    engines: ["chromium", "firefox"],
    why: "WebKit drops the body of a POST it re-sends to follow a redirect answered by a service worker (the first leg arrives with the body, the second with content-length 0)",
    settle: { fact: "landed" },
    page: () => ({
      "/": page("corpus form redirect", form),
      // A 307 keeps the method and the body: the browser comes back with POST
      // and the same bytes, which is the only way the second leg proves the
      // first carried a body at all.
      "/submit": async (req, res, _url, entry) => {
        entry.body = await readBody(req);
        res.writeHead(307, { location: "/done", "content-length": 0 });
        res.end();
      },
      "/done": async (req, res) => {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        res.end(landed(await readBody(req)));
      },
    }),
    assertions: [
      { check: "element-text", key: "landed", value: "who=corpus" },
      { check: "origin-method", path: "/submit", method: "POST", via: "worker" },
      // The redirect was followed as a POST, with the body still on it.
      { check: "origin-method", path: "/done", method: "POST", via: "worker" },
    ],
  },

  {
    id: "post-json",
    channels: ["forms"],
    settle: { fact: "answer" },
    page: () => ({
      "/": page(
        "corpus post json",
        `<p data-wf="answer">pending</p>
         <script>
           fetch("api", {
             method: "POST",
             headers: { "content-type": "application/json" },
             body: JSON.stringify({ question: 40 }),
           })
             .then((r) => r.json())
             .then((value) => {
               document.querySelector('[data-wf="answer"]').textContent = String(value.answer);
               window.__wf = { answer: value.answer };
             });
         </script>`,
      ),
      "/api": async (req, res) => {
        const body = JSON.parse(await readBody(req));
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify({ answer: body.question + 2 }));
      },
    }),
    assertions: [
      { check: "element-text", key: "answer", value: "42" },
      { check: "origin-method", path: "/api", method: "POST", via: "worker" },
      // The body is only JSON upstream if the type travelled with it.
      { check: "origin-header", path: "/api", header: "content-type", matches: "^application/json" },
    ],
  },

  {
    id: "post-multipart",
    channels: ["forms"],
    settle: { fact: "seen" },
    page: () => ({
      "/": page(
        "corpus post multipart",
        `<p data-wf="seen">pending</p>
         <script>
           const form = new FormData();
           form.set("field", "corpus");
           form.set("file", new File(["file-content"], "note.txt", { type: "text/plain" }));
           fetch("upload", { method: "POST", body: form })
             .then((r) => r.json())
             .then((value) => {
               const seen = value.hasField + "/" + value.hasFile + "/" + value.length;
               document.querySelector('[data-wf="seen"]').textContent = seen;
               window.__wf = { seen };
             });
         </script>`,
      ),
      "/upload": async (req, res) => {
        const body = await readBody(req);
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(
          JSON.stringify({
            hasField: body.includes("corpus") ? "yes" : "no",
            hasFile: body.includes("file-content") ? "yes" : "no",
            length: body.length > 200 ? "whole" : "short",
          }),
        );
      },
    }),
    assertions: [
      { check: "element-text", key: "seen", value: "yes/yes/whole" },
      { check: "origin-method", path: "/upload", method: "POST", via: "worker" },
      { check: "origin-header", path: "/upload", header: "content-type", matches: "^multipart/form-data; boundary=" },
    ],
  },

  {
    id: "post-over-bound",
    channels: ["forms"],
    settle: { fact: "refusal" },
    page: () => ({
      "/": page(
        "corpus post bound",
        `<p data-wf="refusal">pending</p>
         <script>
           fetch("big", { method: "POST", body: new Uint8Array(${REQUEST_CAP + 1}) })
             .then(async (r) => {
               const refusal = r.status + " " + (await r.text()).trim();
               document.querySelector('[data-wf="refusal"]').textContent = refusal;
               window.__wf = { refusal };
             });
         </script>`,
      ),
      "/big": text("text/plain", "should never be reached"),
    }),
    assertions: [
      // A body past the bound is refused at the page, with the number, and the
      // origin is not asked to accept half of it.
      { check: "element-text", key: "refusal", value: `413 wayfarer: request body over ${REQUEST_CAP} bytes` },
      { check: "origin-never-saw", path: "/big" },
    ],
  },
];
