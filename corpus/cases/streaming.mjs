// Streaming, from the two directions a page uses it: a server that keeps
// sending (SSE, where the client is an EventSource the engine drives) and a
// client that stops reading (an aborted fetch, where the only witness that the
// abort reached the origin is the origin's own socket closing).

import { page } from "../fixtures.mjs";

export default [
  {
    id: "sse-events",
    channels: ["streaming"],
    settle: { fact: "events" },
    page: () => ({
      "/": page(
        "corpus sse",
        `<p data-wf="events">pending</p><p data-wf="errors">pending</p>
         <script>
           const facts = { events: 0, errors: 0 };
           const times = [];
           const source = new EventSource("events");
           const post = () => {
             for (const key of Object.keys(facts)) {
               document.querySelector('[data-wf="' + key + '"]').textContent = String(facts[key]);
             }
             window.__wf = { ...facts, first: times[0] ?? 0, last: times[times.length - 1] ?? 0 };
           };
           source.onmessage = (event) => {
             facts.events += 1;
             times.push(Math.round(performance.now()));
             if (facts.events >= 3) {
               source.close();
               post();
             }
           };
           source.onerror = () => {
             // An EventSource errors when the server closes the stream after
             // the last event; that is the source finishing, not a failure, so
             // only count an error while nothing has arrived.
             if (facts.events === 0) {
               facts.errors += 1;
               post();
             }
           };
         </script>`,
      ),
      "/events": (req, res) => {
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-store",
          connection: "keep-alive",
        });
        let sent = 0;
        const timer = setInterval(() => {
          sent += 1;
          res.write(`data: event-${sent}\n\n`);
          if (sent === 3) {
            clearInterval(timer);
            res.end();
          }
        }, 150);
        res.on("close", () => clearInterval(timer));
      },
    }),
    assertions: [
      { check: "element-text", key: "events", value: "3" },
      { check: "element-text", key: "errors", value: "0" },
      { check: "marker-gap-at-least", from: "first", to: "last", ms: 250 },
      { check: "origin-saw", path: "/events", via: "worker" },
    ],
  },

  {
    id: "fetch-abort",
    channels: ["fetch"],
    settle: { fact: "abort" },
    page: () => ({
      "/": page(
        "corpus abort",
        `<p data-wf="abort">pending</p><p data-wf="chunk">pending</p>
         <script>
           const post = (key, value) => {
             document.querySelector('[data-wf="' + key + '"]').textContent = String(value);
             window.__wf = { ...(window.__wf || {}), [key]: value };
           };
           (async () => {
             const controller = new AbortController();
             const response = await fetch("endless", { signal: controller.signal });
             const reader = response.body.getReader();
             const first = await reader.read();
             post("chunk", new TextDecoder().decode(first.value).trim());
             controller.abort();
             post("abort", "aborted-is-" + controller.signal.aborted);
           })();
         </script>`,
      ),
      // A body that never ends by itself: the only reason the origin sees its
      // socket close is that the abort travelled back through the worker.
      "/endless": (req, res, _url, entry) => {
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
        res.write("first\n");
        const timer = setInterval(() => res.write("more\n"), 100);
        res.on("close", () => {
          clearInterval(timer);
          entry.closed = true;
        });
      },
    }),
    assertions: [
      { check: "element-text", key: "abort", value: "aborted-is-true" },
      { check: "element-text", key: "chunk", value: "first" },
      { check: "origin-saw", path: "/endless", via: "worker" },
      { check: "origin-closed", path: "/endless" },
    ],
  },
];
