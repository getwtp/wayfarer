// A download that stops and resumes. The point is not that a Range header
// arrives — `range-request` already says that — but that the second half starts
// where the first stopped and the two halves together hash to the origin's
// whole file. Without the hash, a resume that silently restarts at zero still
// looks like a success.

import crypto from "node:crypto";
import { page, file } from "../fixtures.mjs";

const BODY = Buffer.from(Array.from({ length: 1000 }, (_, i) => 97 + (i % 26)));
const HASH = crypto.createHash("sha256").update(BODY).digest("hex");

export default {
  id: "range-resume",
  channels: ["downloads"],
  settle: { fact: "resumeHash" },
  page: () => ({
    "/": page(
      "corpus resume",
      `<p data-wf="resumeStatus">pending</p><p data-wf="resumeLength">pending</p>
       <p data-wf="resumeHash">pending</p>
       <script>
         const post = (key, value) => {
           document.querySelector('[data-wf="' + key + '"]').textContent = String(value);
           window.__wf = { ...(window.__wf || {}), [key]: value };
         };
         (async () => {
           const head = await fetch("data", { headers: { Range: "bytes=0-99" } });
           const first = new Uint8Array(await head.arrayBuffer());
           const tail = await fetch("data", { headers: { Range: "bytes=" + first.length + "-999" } });
           const second = new Uint8Array(await tail.arrayBuffer());
           post("resumeStatus", head.status + "/" + tail.status);

           const whole = new Uint8Array(first.length + second.length);
           whole.set(first, 0);
           whole.set(second, first.length);
           post("resumeLength", whole.length);
           const digest = await crypto.subtle.digest("SHA-256", whole);
           post("resumeHash", [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join(""));
         })();
       </script>`,
    ),
    "/data": file(BODY, "application/octet-stream"),
  }),
  assertions: [
    { check: "element-text", key: "resumeStatus", value: "206/206" },
    { check: "element-text", key: "resumeLength", value: "1000" },
    { check: "element-text", key: "resumeHash", value: HASH },
    // The last request the origin saw for the file is the resumed one, and it
    // asks for exactly the part that was missing.
    { check: "origin-header", path: "/data", header: "range", matches: "^bytes=100-999$" },
    { check: "origin-saw", path: "/data", via: "worker" },
  ],
};
