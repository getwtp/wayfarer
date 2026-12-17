// Status codes, streaming, and the request headers the worker rebuilds.

import { page, text, json } from "../fixtures.mjs";

export default [
  {
    id: "fetch-status-codes",
    channels: ["fetch"],
    settle: { fact: "missing" },
    page: () => ({
      "/": page(
        "corpus fetch",
        `<p data-wf="api">pending</p><p data-wf="missing">pending</p>
         <script>
           const facts = {};
           const done = () => {
             for (const key of ["api", "missing"]) {
               document.querySelector('[data-wf="' + key + '"]').textContent = facts[key] ?? "none";
             }
             window.__wf = facts;
           };
           Promise.all([
             fetch("api").then((r) => r.json()).then((b) => { facts.api = String(b.answer); }),
             fetch("missing").then((r) => { facts.missing = String(r.status); }),
           ]).then(done);
         </script>`,
      ),
      "/api": json({ answer: 42 }),
    }),
    assertions: [
      { check: "element-text", key: "api", value: "42" },
      { check: "element-text", key: "missing", value: "404" },
      { check: "origin-saw", path: "/missing", via: "worker" },
    ],
  },

  {
    id: "streaming-chunked",
    channels: ["streaming"],
    settle: { marker: "chunks" },
    page: () => ({
      "/": page(
        "corpus streaming",
        `<p data-wf="chunks">pending</p><p data-wf="text">pending</p>
         <script>
           (async () => {
             const started = performance.now();
             const response = await fetch("stream");
             const reader = response.body.getReader();
             const decoder = new TextDecoder();
             const times = [];
             let text = "";
             for (;;) {
               const { done, value } = await reader.read();
               if (done) break;
               times.push(Math.round(performance.now() - started));
               text += decoder.decode(value, { stream: true });
             }
             // The marker the corpus settles on has to be the last thing set:
             // setting it first let a fast settle read __wf before it existed,
             // which failed the case with "the document did not run".
             document.querySelector('[data-wf="chunks"]').textContent = String(times.length);
             document.querySelector('[data-wf="text"]').textContent = text;
             window.__wf = {
               chunks: times.length,
               first: times[0] ?? 0,
               last: times[times.length - 1] ?? 0,
               text,
             };
           })();
         </script>`,
      ),
      "/stream": (req, res) => {
        res.writeHead(200, {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "no-store",
        });
        let sent = 0;
        const timer = setInterval(() => {
          sent++;
          res.write(`chunk-${sent}\n`);
          if (sent === 3) {
            clearInterval(timer);
            res.end();
          }
        }, 150);
      },
    }),
    assertions: [
      { check: "marker-at-least", key: "chunks", value: 2 },
      { check: "marker-gap-at-least", from: "first", to: "last", ms: 150 },
      { check: "element-matches", key: "chunks", pattern: "^[23]$" },
      // Chunk framing is the worker's decoder, so the reassembled body has to
      // be exactly what the origin wrote � one chunk per line, in order.
      { check: "element-text", key: "text", value: "chunk-1\nchunk-2\nchunk-3" },
    ],
  },

  {
    id: "range-request",
    channels: ["downloads"],
    settle: { marker: "rangeStatus" },
    page: () => ({
      "/": page(
        "corpus range",
        `<p data-wf="rangeStatus">pending</p>
         <script>
           fetch("data", { headers: { Range: "bytes=0-4" } }).then((r) => {
             document.querySelector('[data-wf="rangeStatus"]').textContent = String(r.status);
             window.__wf = { rangeStatus: r.status };
           });
         </script>`,
      ),
      "/data": (req, res) => {
        const body = "0123456789";
        if (req.headers.range) {
          res.writeHead(206, {
            "content-type": "text/plain",
            "content-range": `bytes 0-4/${body.length}`,
            "content-length": 5,
          });
          res.end(body.slice(0, 5));
        } else {
          res.writeHead(200, { "content-type": "text/plain", "content-length": body.length });
          res.end(body);
        }
      },
    }),
    assertions: [
      { check: "origin-header", path: "/data", header: "range", matches: "^bytes=0-4$" },
      { check: "element-text", key: "rangeStatus", value: "206" },
    ],
  },
];
