// The environment a proxied page runs in. Two halves, and they disagree on
// purpose: the page sees the engine's own `navigator` and storage, because it
// runs in the harness's JavaScript world, while the target sees the worker's
// User-Agent, because the worker rebuilds that header. Both are asserted, so a
// change to either is visible instead of silent — a page that lies about its
// engine and an origin that cannot branch on it are different bugs.

import { page, text } from "../fixtures.mjs";

export default {
  id: "environment-apis",
  channels: ["environment"],
  settle: { fact: "storage" },
  page: () => ({
    "/": page(
      "corpus environment",
      `<p data-wf="ua">pending</p><p data-wf="cores">pending</p>
       <p data-wf="subtle">pending</p><p data-wf="storage">pending</p>
       <script>
         const post = (key, value) => {
           document.querySelector('[data-wf="' + key + '"]').textContent = String(value);
           window.__wf = { ...(window.__wf || {}), [key]: value };
         };
         (async () => {
           post("ua", navigator.userAgent);
           window.__wf.cores = navigator.hardwareConcurrency ?? 0;
           post("subtle", crypto && crypto.subtle ? "yes" : "no");
           localStorage.setItem("corpus-probe", "round-trip");
           post("storage", localStorage.getItem("corpus-probe"));
           await fetch("echo");
         })();
       </script>`,
    ),
    "/echo": text("text/plain", "echo"),
  }),
  assertions: [
    // The page runs in the real engine, not a shim of one.
    { check: "element-matches", key: "ua", pattern: "(Chrome|Firefox|Safari)/" },
    { check: "marker-at-least", key: "cores", value: 1 },
    { check: "element-text", key: "subtle", value: "yes" },
    { check: "element-text", key: "storage", value: "round-trip" },
    // The target cannot branch on the page's engine: it sees the worker's
    // User-Agent. This is the attribution hook the corpus itself relies on.
    { check: "origin-header", path: "/echo", header: "user-agent", matches: "^wayfarer-browser/0\\.1$" },
  ],
};
