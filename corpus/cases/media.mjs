// A media segment is the channel a proxy is most tempted to touch: it is large,
// it is asked for in ranges, and a body that arrives byte-different still
// decodes into something. Two cases, because the engines differ on one point
// that is not ours.
//
// `media-segment` runs everywhere: the segment is fetched in a range through the
// worker and the bytes are hashed against the origin's own hash of the file.
//
// `media-playback` runs where a media loader sends its own requests through a
// service worker — Chromium and Firefox here. WebKit's media loader does not:
// an element pointed at the prefix asks the harness server for the raw path and
// fails with `MEDIA_ERR_SRC_NOT_SUPPORTED` (code 4), and the same build refuses
// a blob URL. That is an engine limitation, so the case says so and is skipped
// there rather than weakened into "a video maybe played".
//
// Two encodings are offered because codec support differs by host; the engine
// picks with canPlayType, then the bytes it plays are the bytes that are hashed.

import crypto from "node:crypto";
import fs from "node:fs";
import { page, file } from "../fixtures.mjs";

const MP4 = fs.readFileSync(new URL("../media/clip.mp4", import.meta.url));
const WEBM = fs.readFileSync(new URL("../media/clip.webm", import.meta.url));
const HASH = {
  "seg.mp4": crypto.createHash("sha256").update(MP4).digest("hex"),
  "seg.webm": crypto.createHash("sha256").update(WEBM).digest("hex"),
};

const ROUTES = {
  "/seg.mp4": file(MP4, "video/mp4"),
  "/seg.webm": file(WEBM, "video/webm"),
};

const mediaSegment = {
  id: "media-segment",
  channels: ["media"],
  settle: { fact: "mediaHash" },
  page: () => ({
    "/": page(
      "corpus media segment",
      `<p data-wf="mediaFile">pending</p><p data-wf="mediaHash">pending</p>
       <p data-wf="mediaStatus">pending</p><p data-wf="mediaLength">pending</p>
       <script>
         const post = (key, value) => {
           document.querySelector('[data-wf="' + key + '"]').textContent = String(value);
           window.__wf = { ...(window.__wf || {}), [key]: value };
         };
         (async () => {
           const probe = document.createElement("video");
           const chosen = probe.canPlayType("video/webm") ? "seg.webm" : "seg.mp4";
           post("mediaFile", chosen);
           // As a player asks: a range from zero, through the worker.
           const ranged = await fetch(chosen, { headers: { Range: "bytes=0-" } });
           post("mediaStatus", ranged.status);
           const bytes = new Uint8Array(await ranged.arrayBuffer());
           post("mediaLength", bytes.length);
           const digest = await crypto.subtle.digest("SHA-256", bytes);
           post("mediaHash", [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join(""));
         })();
       </script>`,
    ),
    ...ROUTES,
  }),
  assertions: [
    { check: "element-text", key: "mediaStatus", value: "206" },
    { check: "element-matches", key: "mediaFile", pattern: "^seg[.](webm|mp4)$" },
    { check: "fact-table", from: "mediaFile", key: "mediaHash", map: HASH },
    { check: "origin-saw-matching", pattern: "^/seg[.](webm|mp4)$", via: "worker" },
  ],
};

const mediaPlayback = {
  id: "media-playback",
  channels: ["media"],
  engines: ["chromium", "firefox"],
  why: "WebKit's media loader does not send its requests through a service worker and refuses blob URLs, so a proxied segment cannot reach its element",
  settle: { fact: "mediaHash" },
  page: () => ({
    "/": page(
      "corpus media playback",
      `<p data-wf="media">pending</p><p data-wf="mediaFile">pending</p>
       <p data-wf="mediaTime">pending</p><p data-wf="mediaHash">pending</p>
       <script>
         const post = (key, value) => {
           document.querySelector('[data-wf="' + key + '"]').textContent = String(value);
           window.__wf = { ...(window.__wf || {}), [key]: value };
         };
         const until = (test, ms) =>
           new Promise((resolve) => {
             const deadline = performance.now() + ms;
             const poll = () => {
               if (test()) return resolve(true);
               if (performance.now() > deadline) return resolve(false);
               setTimeout(poll, 50);
             };
             poll();
           });
         (async () => {
           const video = document.createElement("video");
           video.muted = true;
           video.playsInline = true;
           video.preload = "auto";
           const chosen = video.canPlayType("video/webm") ? "seg.webm" : "seg.mp4";
           post("mediaFile", chosen);
           video.src = chosen;
           document.body.append(video);
           video.load();
           const ready = await until(() => video.readyState >= 3, 8000);
           post("media", ready ? "canplay" : "stalled:" + video.readyState);
           if (ready) {
             // Not awaited: WebKit aside, a promise that never settles with no
             // audio device must not hold the case open.
             video.play().catch(() => {});
             await new Promise((resolve) => setTimeout(resolve, 600));
           }
           post("mediaTime", Math.round(video.currentTime * 1000));
           const response = await fetch(chosen);
           const bytes = new Uint8Array(await response.arrayBuffer());
           const digest = await crypto.subtle.digest("SHA-256", bytes);
           post("mediaHash", [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join(""));
         })();
       </script>`,
    ),
    ...ROUTES,
  }),
  assertions: [
    { check: "element-text", key: "media", value: "canplay" },
    { check: "marker-at-least", key: "mediaTime", value: 300 },
    { check: "fact-table", from: "mediaFile", key: "mediaHash", map: HASH },
    { check: "origin-saw-matching", pattern: "^/seg[.](webm|mp4)$", via: "worker" },
  ],
};

export default [mediaSegment, mediaPlayback];
