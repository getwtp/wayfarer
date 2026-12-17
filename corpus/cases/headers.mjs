// Headers are the part of a response a proxy is most likely to lose quietly.
// Two of them can be checked from inside the page: COOP/COEP, which decide
// whether a document is cross-origin isolated, and Subresource Integrity, which
// fails to run a script unless its bytes are exactly what the origin hashed.

import crypto from "node:crypto";
import { page } from "../fixtures.mjs";

const SRI_BODY = `window.sriRan = "executed";`;
const good = crypto.createHash("sha256").update(SRI_BODY).digest("base64");
const bad = crypto.createHash("sha256").update(`${SRI_BODY} tampered`).digest("base64");

export default {
  id: "headers-coop-coep-sri",
  channels: ["headers"],
  settle: { fact: "done" },
  page: () => ({
    "/": page(
      "corpus headers",
      `<p data-wf="coop">pending</p><p data-wf="coep">pending</p>
       <p data-wf="sri">pending</p><p data-wf="tampered">pending</p>
       <p data-wf="done">pending</p>
       <script>
         (async () => {
           const facts = {};
           document.querySelector('[data-wf="done"]').textContent = "pending";
           const post = (key, value) => {
             facts[key] = String(value);
             document.querySelector('[data-wf="' + key + '"]').textContent = String(value);
             window.__wf = { ...facts };
           };
           const load = (integrity) =>
             new Promise((resolve) => {
               const script = document.createElement("script");
               script.src = "sri.js";
               script.integrity = "sha256-" + integrity;
               script.onload = () => resolve("ran");
               script.onerror = () => resolve("blocked");
               document.head.append(script);
             });

           // The bytes are the origin's, so the origin's hash has to verify.
           const sri = await load("${good}");
           if (sri === "ran" && window.sriRan !== "executed") {
             post("sri", "loaded-but-blocked");
           } else {
             post("sri", sri);
           }
           // The same script with a hash that does not describe it must not run.
           post("tampered", await load("${bad}"));

           const iso = await fetch("iso");
           post("coop", iso.headers.get("cross-origin-opener-policy") ?? "missing");
           post("coep", iso.headers.get("cross-origin-embedder-policy") ?? "missing");
           document.querySelector('[data-wf="done"]').textContent = "yes";
           window.__wf = { ...facts, done: "yes" };
         })();
       </script>`,
    ),
    "/sri.js": (req, res) => {
      res.writeHead(200, { "content-type": "text/javascript", "cache-control": "no-store" });
      res.end(SRI_BODY);
    },
    "/iso": (req, res) => {
      res.writeHead(200, {
        "content-type": "text/plain",
        "cross-origin-opener-policy": "same-origin",
        "cross-origin-embedder-policy": "require-corp",
        "cross-origin-resource-policy": "same-origin",
        "cache-control": "no-store",
      });
      res.end("isolated\n");
    },
  }),
  assertions: [
    { check: "element-text", key: "coop", value: "same-origin" },
    { check: "element-text", key: "coep", value: "require-corp" },
    { check: "element-text", key: "sri", value: "ran" },
    { check: "element-text", key: "tampered", value: "blocked" },
  ],
};
