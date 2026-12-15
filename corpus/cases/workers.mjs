// A worker script served through the worker prefix. The script URL is
// relative, so it stays inside the scope; the interesting question is whether
// a worker can be started from a response the service worker produced.

import { page, text } from "../fixtures.mjs";

export default {
  id: "worker-echo",
  channels: ["workers"],
  settle: { marker: "worker" },
  page: () => ({
    "/": page(
      "corpus workers",
      `<p data-wf="worker">pending</p>
       <script>
         const worker = new Worker("w.js");
         worker.onmessage = (event) => {
           document.querySelector('[data-wf="worker"]').textContent = String(event.data);
           window.__wf = { worker: event.data };
         };
         worker.onerror = (event) => {
           document.querySelector('[data-wf="worker"]').textContent = "error: " + event.message;
           window.__wf = { worker: "error" };
         };
         worker.postMessage("ping");
       </script>`,
    ),
    "/w.js": text(
      "text/javascript",
      `onmessage = (event) => { postMessage(event.data === "ping" ? "pong" : "bad"); };`,
    ),
  }),
  assertions: [
    { check: "element-text", key: "worker", value: "pong" },
    { check: "origin-saw", path: "/w.js", via: "worker" },
  ],
};
