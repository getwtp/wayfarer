// A proxied document's parsing mode, at every size the worker treats differently.
//
//   node browser/sandbox/compat.mjs
//
// The worker holds a body whole up to BODY_CAP and streams it past that, and both
// paths put the sandbox tag somewhere. Where it goes decides how the browser parses
// the document: a start tag before the doctype is quirks mode, which changes
// box-sizing, table layout and line-height on every page larger than the buffer,
// and nothing in the page says why. So the gate asks the framed document its own
// `document.compatMode` — the browser's answer, not ours — and not the byte order
// of the tag.
//
// The sizes are on the byte, because the cap is inclusive: exactly 2 MiB is still
// held whole. A byte past it is held whole too — a body that completes in the read
// that crosses the cap never streams, and 2 097 153 bytes measured held here — so
// the streamed proof is a size (8 MiB) that cannot finish in that read, and every
// case reads which path the worker took from its own behaviour: the held path
// restates `content-length` and the streamed one drops it. A size that was quietly
// held cannot then pass for proof about a streamed one.
//
// Two documents a size does not cover: one whose doctype is split across the
// worker's first read (the origin writes `<!doc`, lets it land, then the rest) and
// one with no doctype at all, which must stay in quirks mode because that is what
// the origin asked for.

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRelay } from "../../relay/src/relay.mjs";
import { launchBrowser, openPage, poll } from "../cdp.mjs";
import { startServer } from "../serve.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

// The worker's own limit (browser/body.js), inclusive: a body of exactly this many
// bytes is held whole. Past it, a body streams only if it is still unfinished in the
// read that crosses the cap — 2 097 153 bytes is still held whole, and the smallest
// body that streamed in a sweep here was 2 109 441 — so each case says which path it
// exists to prove, and the run measures it.
const BODY_CAP = 2 * 1024 * 1024;

const CASES = [
  { slug: "1k", name: "1 KiB", bytes: 1024, path: "held" },
  { slug: "cap", name: "2 MiB, the cap itself", bytes: BODY_CAP, path: "held" },
  { slug: "cap1", name: "2 MiB + 1, one byte past the cap", bytes: BODY_CAP + 1 },
  { slug: "8m", name: "8 MiB", bytes: 8 * 1024 * 1024, path: "streamed" },
  { slug: "split", name: "8 MiB, doctype split across two writes", bytes: 8 * 1024 * 1024, split: 5, path: "streamed" },
  { slug: "plain-small", name: "no doctype, 1 KiB", bytes: 1024, doctype: false, path: "held" },
  { slug: "plain-large", name: "no doctype, 8 MiB", bytes: 8 * 1024 * 1024, doctype: false, path: "streamed" },
];


const OPEN = "<!doctype html>";
const HEAD = '<meta charset="utf-8"><title>compat</title>';
const TAIL = '<body><p data-wf="end">end</p></body>';

/** The case's document, exactly `bytes` long, padded inside a comment. */
function documentOf(item) {
  const head = (item.doctype === false ? "" : OPEN) + HEAD;
  const pad = item.bytes - Buffer.byteLength(head + TAIL) - Buffer.byteLength("<!---->");
  if (pad < 0) throw new Error(`${item.name} is too small to hold the markup`);
  return Buffer.from(`${head}<!--${"x".repeat(pad)}-->${TAIL}`, "utf8");
}

function startOrigin() {
  const log = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const item = CASES.find((entry) => url.pathname === `/${entry.slug}`);
    if (!item) {
      res.writeHead(404).end();
      return;
    }
    const bytes = documentOf(item);
    log.push({ path: url.pathname, bytes: bytes.length });
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "content-length": String(bytes.length),
      "cache-control": "no-store",
    });
    if (item.split) {
      // A boundary inside the doctype: the worker must carry the first few bytes
      // until the rest of it arrives, rather than splicing the tag in front.
      res.write(bytes.subarray(0, item.split));
      setTimeout(() => res.end(bytes.subarray(item.split)), 250);
      return;
    }
    res.end(bytes);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () =>
      resolve({ server, port: server.address().port, log }),
    );
  });
}

const relay = createRelay({ allowPorts: null, allowPrivate: true });
const relayServer = http.createServer((_req, res) => res.end("relay"));
relayServer.on("upgrade", relay.handleUpgrade);
await new Promise((resolve) => relayServer.listen(0, "127.0.0.1", resolve));
const relayPort = relayServer.address().port;

const origin = await startOrigin();
const harness = await startServer(0);
const harnessBase = `http://127.0.0.1:${harness.port}`;
const shellUrl = (subject) =>
  `${harnessBase}/leak/shell.html?relay=${encodeURIComponent(`ws://127.0.0.1:${relayPort}`)}` +
  `&subject=${encodeURIComponent(subject)}`;

const browser = await launchBrowser();
// Which streamed path is measured: with the rewriter's wasm present the pass
// rewrites the body as it streams, and without it the body streams unrewritten.
// The doctype's placement has to hold either way, and the log says which ran.
const rewriter = fs.existsSync(path.join(HERE, "..", "rewriter.wasm"));

console.log("compat mode — a proxied document's parsing mode at every path it takes");
console.log(`  browser   ${browser.exe}`);
console.log(`  origin    http://127.0.0.1:${origin.port}`);
console.log(`  harness   ${harnessBase}`);
console.log(`  body cap  ${BODY_CAP} bytes, held up to and including it`);
console.log(`  rewriter  ${rewriter ? "present, the streamed body is rewritten" : "absent, the streamed body passes through"}\n`);

// The framed document, once it is the document and not the empty one an iframe
// starts as: an about:blank frame is complete from the first tick, so identity is
// the marker only the proxied document carries.
const FRAME = `(() => {
  const frame = document.querySelector("iframe");
  const document_ = frame && frame.contentDocument;
  if (!window.__subject || !document_ || document_.readyState !== "complete") return null;
  if (!document_.querySelector("p[data-wf=\\"end\\"]")) return null;
  return { compatMode: document_.compatMode, status: document_.readyState };
})()`;

const results = [];
const started = Date.now();
try {
  for (const item of CASES) {
    const began = Date.now();
    const page = await openPage(browser, shellUrl(`http://127.0.0.1:${origin.port}/${item.slug}`));
    try {
      const framed = await poll(page, FRAME, (value) => value !== null, 120_000);
      // The path is read from the worker's own behaviour and not inferred from the
      // size: the held path re-states `content-length`, the streamed one drops it.
      const taken = await page.evaluate(`(async () => {
        const response = await fetch(window.__subject.frame);
        await response.body?.cancel();
        return { contentLength: response.headers.get("content-length") };
      })()`);
      results.push({
        name: item.name,
        bytes: item.bytes,
        streamed: taken.contentLength === null,
        expected: item.path ?? null,
        compatMode: framed.compatMode,
        expectedMode: item.doctype === false ? "BackCompat" : "CSS1Compat",
        ms: Date.now() - began,
      });
    } finally {
      page.close();
    }
  }
} finally {
  const outcome = await browser.close();
  if (!outcome.removed) console.log(`  browser profile left at ${outcome.profile}`);
  await new Promise((resolve) => relayServer.close(resolve));
  await new Promise((resolve) => origin.server.close(resolve));
  await new Promise((resolve) => harness.server.close(resolve));
}
const wallMs = Date.now() - started;

console.log(`  ${"document".padEnd(46)} ${"bytes".padStart(9)}  ${"path".padEnd(8)}  mode        ms`);
for (const row of results) {
  console.log(
    `  ${row.name.padEnd(46)} ${String(row.bytes).padStart(9)}  ` +
      `${(row.streamed ? "streamed" : "held").padEnd(8)}  ` +
      `${row.compatMode.padEnd(11)} ${String(row.ms).padStart(5)}`,
  );
}
console.log("");

const problems = [];
for (const row of results) {
  if (row.expected && row.streamed !== (row.expected === "streamed")) {
    problems.push(
      `${row.name}: the worker took the ${row.streamed ? "streamed" : "held"} path, and this case exists to prove ` +
        `the ${row.expected} one: the size no longer lands where it says it does`,
    );
  }
  if (row.compatMode !== row.expectedMode) {
    problems.push(`${row.name}: ${row.compatMode}, expected ${row.expectedMode}`);
  }
}
for (const item of CASES) {
  if (!origin.log.some((entry) => entry.path === `/${item.slug}`)) {
    problems.push(`${item.name}: the origin never served it, so nothing was proxied`);
  }
}

console.log(`wall time ${(wallMs / 1000).toFixed(1)} s over ${results.length} documents`);
if (problems.length > 0) {
  console.log(`FAILED — ${problems.length} problem(s)`);
  for (const problem of problems) console.log(`  ${problem}`);
  process.exit(1);
}
console.log(`PASS — ${results.length} documents, ${results.filter((row) => row.streamed).length} streamed, every one parsed as its origin asked`);
process.exit(0);
