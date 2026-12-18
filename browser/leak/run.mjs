// Does a page the service worker is carrying ever see the harvester?
//
//   node browser/leak/run.mjs                  # the instrument check (today)
//   node browser/leak/run.mjs --expect=clean   # the claim, for when a sandbox exists
//   node browser/leak/run.mjs --sizes=0,2162688
//
// One browser, one origin, three passes per document size over the same corpus
// (`corpus.js`), which reads 33 surfaces from inside a page: location and its
// ancestor forms, the document's own URL, referrer and base, relative URLs
// resolved through an anchor, a form and a submit button, CSSOM, both stack
// flavours, a module URL, a worker global, fetch's resolved and rejected URLs,
// performance entries, and postMessage's origin as both ends see it.
//
//   proxied  the page through /sw/<token>/ — the subject under test
//   direct   the same page straight from its origin — the baseline, and the
//            negative control with the plant off
//   planted  the baseline with one surface patched by the runner to expose the
//            prefix — the control with the plant on, which must FAIL and name it
//
// The proxied pass is judged one of two ways:
//
//   exposed  the instrument check. Every surface must show the harvester,
//            because a surface that comes back clean is a case that never
//            looked. It runs with the origin sandbox stood down — the flag is
//            set by the runner before the document exists, so the corpus is
//            still not told it is being measured — because a sandbox that has
//            closed a surface cannot be asked whether that surface is observable.
//            This is what CI runs on every push: no surface may stop being read.
//
//   clean    the claim. No surface names the harvester and every surface agrees
//            with a direct load of the same page, with the sandbox in place.
//
// A size is not a detail. The worker holds a response body whole up to
// BODY_CAP (2 MiB) and streams it past that, and until #162 the sandbox tag was
// spliced into the held body only — so every large document ran with no sandbox
// at all. Each size is measured, not assumed, and the corpus reads every surface
// at two positions in the document: `early`, in the first chunks, and `late`,
// behind padding the origin splices in so the probe is past the cap. A surface
// that only fails in the first chunk says nothing about a document that is
// streamed.

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRelay } from "../../relay/src/relay.mjs";
import { launchBrowser, openPage, poll } from "../cdp.mjs";
import { startServer } from "../serve.mjs";
import { documentOf, startOrigin } from "./origin.mjs";
import { judge, describe, summarize, REQUIRED, PHASES } from "./oracle.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));

const flag = (name, fallback) => {
  const inline = process.argv.find((arg) => arg.startsWith(`${name}=`));
  if (inline) return inline.slice(name.length + 1);
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : fallback;
};
// `exposed` is the instrument check (the tree today); `clean` is the claim.
const EXPECT = flag("--expect", "exposed");
if (EXPECT !== "exposed" && EXPECT !== "clean") {
  console.error(`--expect takes "exposed" or "clean", not "${EXPECT}"`);
  process.exit(2);
}
// The worker's own limit, restated here only to label a size in the log: the
// measurement is the document's byte count against the behaviour, not this
// constant against a guess about it. The cap is inclusive, so exactly BODY_CAP is
// held whole — and the byte past it is held whole too, because `readBody` stops
// buffering only when the body is still unfinished in the read that crosses the
// cap. Measured here: 2 097 153 bytes held, 2 162 688 streamed. The sizes below
// straddle the boundary with room rather than sit on it, because a size does not
// by itself say which path it took.
const BODY_CAP = 2 * 1024 * 1024;
// 2 MiB − 64 KiB, 2 MiB + 64 KiB, and 8 MiB: one document held whole, one
// streamed by a hair, and one streamed with room to spare. 0 is the small
// document the gate grew up on, kept so a regression there is still visible.
const DEFAULT_SIZES = "0,2031616,2162688,8388608";
const SIZES = flag("--sizes", DEFAULT_SIZES)
  .split(",")
  .map((entry) => Number(entry.trim()))
  .filter((size) => Number.isFinite(size) && size >= 0);
if (SIZES.length === 0) {
  console.error(`--sizes takes a comma-separated list of document sizes in bytes`);
  process.exit(2);
}
// The full 66-row table is the single-size run's; several sizes would bury the
// failures it exists to show.
const TABLE = SIZES.length === 1 || process.argv.includes("--table");

if (!fs.existsSync(path.join(HERE, "..", "wtp.wasm"))) {
  console.error("fetch the translator first: node browser/fetch-wtp.mjs");
  process.exit(2);
}

// The instrument pass asks the sandbox to stand down: it is the only way to show
// that every surface is still observable under the proxy, and it can only be set
// before the document exists. It is not a hole in the sandbox — a page can strip
// every patch out of its own realm — and the corpus never sees it.
const STAND_DOWN = "window.__wayfarerNoSandbox = true;";

// The plant: one getter on one document, installed by the runner before any of
// the page's own code runs. Deliberately not in `corpus.js` — the corpus must not
// be able to know it is being tested.
const plant = (url) =>
  `Object.defineProperty(document, "URL", {
     configurable: true,
     get() { return ${JSON.stringify(url)}; },
   });`;

const relay = createRelay({ allowPorts: null, allowPrivate: true });
const relayServer = http.createServer((req, res) => {
  res.writeHead(200);
  res.end("relay");
});
relayServer.on("upgrade", relay.handleUpgrade);
await new Promise((resolve) => relayServer.listen(0, "127.0.0.1", resolve));
const relayPort = relayServer.address().port;

const origin = await startOrigin();
const harness = await startServer(0);
const harnessBase = `http://127.0.0.1:${harness.port}`;

const browser = await launchBrowser();
console.log(`origin-leak harness — ${REQUIRED.length} cases (${PHASES.join(" + ")}), expectation ${EXPECT}`);
console.log(`  browser  ${browser.exe}`);
console.log(`  origin   ${origin.base}`);
console.log(`  harness  ${harnessBase}`);
console.log(`  relay    ws://127.0.0.1:${relayPort}`);
console.log(`  sizes    ${SIZES.join(", ")} bytes\n`);

const problems = [];
const fail = (size, message) => problems.push({ size, message });

/** Both phases report into one document, so the parent's view is one per phase. */
const readingsOf = (reports) =>
  reports.flatMap((report) => [
    ...(Array.isArray(report.cases) ? report.cases : []),
    {
      id: report.phase ? `${report.phase}:postMessage.parent.origin` : "postMessage.parent.origin",
      value: report.parentSaw ?? null,
    },
  ]);

// A phase that never reported is not silence: waiting for the count is what
// keeps a corpus that stopped looking from passing as a quiet document.
const READY = `(() => {
  if (window.__leakError) return { error: window.__leakError };
  const reports = window.__leakReports;
  return reports && reports.length >= ${PHASES.length} ? { reports } : null;
})()`;

async function readReports(page, what) {
  const found = await poll(page, READY, (value) => value !== null);
  if (found.error) throw new Error(`${what}: ${found.error}`);
  return found.reports;
}

function show(label, judged, expectation) {
  console.log(`${label}  (${expectation})`);
  console.log(`  ${summarize(judged, expectation)}`);
  if (TABLE) {
    for (const row of judged.table) {
      const named = row.secrets.map((hit) => hit.name).join(", ") || "—";
      const value = String(row.value ?? "null").replace(/\n/g, " ⏎ ");
      console.log(`    ${row.id.padEnd(34)} ${named.padEnd(30)} ${value.length > 92 ? `${value.slice(0, 92)}…` : value}`);
    }
  }
  for (const failure of judged.failures) console.log(describe(failure).replace(/^/gm, "  "));
  console.log("");
  return judged.failures;
}

/** The surfaces a size fails on, by name and phase, in a stable order. */
const surfacesOf = (failures) => [...new Set(failures.map((failure) => `${failure.row.id} (${failure.kind})`))];

async function measure(size) {
  const started = Date.now();
  const subjectUrl = `${origin.base}/leak/page.html?leak=1&size=${size}#leak-hash`;
  const shellUrl =
    `${harnessBase}/leak/shell.html?relay=${encodeURIComponent(`ws://127.0.0.1:${relayPort}`)}` +
    `&subject=${encodeURIComponent(subjectUrl)}`;
  const label = size > BODY_CAP ? `${size} bytes, past BODY_CAP — streamed` : `${size} bytes, held whole`;
  console.log(`--- ${label}`);
  const before = origin.log.length;
  const readings = {};
  let secrets = null;
  let taken = null;

  try {
    // --- the subject: the page under the prefix ------------------------------
    const page = await openPage(browser, shellUrl, EXPECT === "exposed" ? { inject: STAND_DOWN } : {});
    try {
      const reports = await readReports(page, "the proxied page never reported");
      const subject = await page.evaluate("window.__subject ?? null");
      if (!subject?.token) throw new Error("the shell never reported the token it minted");
      secrets = {
        proxyOrigin: harnessBase,
        shellUrl,
        prefix: `/sw/${subject.token}/`,
        token: subject.token,
      };
      readings.proxied = readingsOf(reports);
      const served = origin.log.slice(before).filter((entry) => entry === "/leak/page.html");
      if (served.length === 0) fail(size, "the origin never served the page, so nothing was proxied");
      console.log(`  token  ${secrets.token}`);
      console.log(`  prefix ${secrets.prefix}`);
      console.log(`  length ${documentOf(size).length} bytes served\n`);
      // Which path the document took, read from the worker's own behaviour and
      // not inferred from the number below: the held-whole path re-states
      // `content-length`, the streamed one drops it because the length is the
      // worker's now. Without this the run cannot say that a size past BODY_CAP
      // was actually streamed — and a size that was quietly held proves nothing
      // about a large document.
      const path = await page.evaluate(`(async () => {
        const response = await fetch(window.__subject.frame);
        const body = await response.text();
        return {
          contentLength: response.headers.get("content-length"),
          bytes: body.length,
          compatMode: document.querySelector("iframe")?.contentDocument?.compatMode ?? null,
        };
      })()`);
      taken = { streamed: path.contentLength === null, bytes: path.bytes, compatMode: path.compatMode, head: path.head, tail: path.tail };
      const expected = size > BODY_CAP;
      console.log(
        `  path   ${taken.streamed ? "streamed" : "held whole"} ` +
          `(${taken.bytes} bytes rewritten, ${taken.compatMode ?? "no document"})`,
      );
      if (taken.streamed !== expected) {
        fail(
          size,
          `the worker ${taken.streamed ? "streamed" : "held"} this document, but ${size} bytes against a ` +
            `${BODY_CAP}-byte buffer means it should have been ${expected ? "streamed" : "held"}: ` +
            `this size no longer straddles the boundary, so it says nothing about it`,
        );
      }
      console.log("");
    } finally {
      page.close();
    }

    // --- the baseline, which is also the control with the plant off ----------
    const direct = await openPage(browser, subjectUrl);
    try {
      readings.direct = readingsOf(await readReports(direct, "the direct page never reported"));
    } finally {
      direct.close();
    }

    // --- the control with the plant on: the harness must catch it ------------
    const planted = await openPage(browser, subjectUrl, { inject: plant(secrets.prefix) });
    try {
      readings.planted = readingsOf(await readReports(planted, "the planted page never reported"));
    } finally {
      planted.close();
    }
  } catch (err) {
    fail(size, `${err.message}`);
  }

  const failures = [];
  if (readings.proxied && readings.direct) {
    const proxied = judge({ readings: readings.proxied, baseline: readings.direct, secrets, expectation: EXPECT });
    for (const failure of show("pass 1 — proxied", proxied, EXPECT)) {
      failures.push(failure);
      fail(
        size,
        EXPECT === "clean"
          ? `${failure.row.id}: ${failure.kind}`
          : `${failure.row.id} never showed the harvester, so this case is not reading its surface`,
      );
    }
  }

  if (readings.direct) {
    const direct = judge({ readings: readings.direct, secrets: secrets ?? {}, expectation: "clean" });
    for (const failure of show("pass 2 — direct", direct, "clean")) {
      fail(size, `false positive in a direct load: ${failure.row.id} (${failure.kind})`);
    }
  }

  if (readings.planted) {
    const control = judge({
      readings: readings.planted,
      baseline: readings.direct,
      secrets: secrets ?? {},
      expectation: "clean",
    });
    const plantedValue = secrets?.prefix ?? "";
    // A failure caused by the plant is one whose observed value *is* the planted
    // one: `Document.URL` has two readers (the document's own URL and the
    // stylesheet's ownerDocument), and both must catch it.
    const fromPlant = control.failures.filter((failure) => failure.row.value === plantedValue);
    const others = control.failures.filter((failure) => failure.row.value !== plantedValue);
    console.log("pass 3 — planted  (the control)");
    console.log(`  Document.URL patched by the runner to answer ${JSON.stringify(plantedValue)}`);
    if (fromPlant.some((failure) => failure.row.base === "document.URL")) {
      console.log(`  caught by ${fromPlant.length} surface(s), naming each surface, value and case:`);
      for (const failure of fromPlant) console.log(describe(failure).replace(/^/gm, "  "));
    } else {
      console.log(`  THE PLANT WAS NOT CAUGHT — nothing here says the other ${REQUIRED.length - 1} cases are looking`);
    }
    for (const failure of others) console.log(describe(failure).replace(/^/gm, "  "));
    console.log("");
    if (!fromPlant.some((failure) => failure.row.base === "document.URL")) {
      fail(size, "the planted leak went unreported, so this run cannot pass by not looking");
    }
    if (others.length > 0) fail(size, `the planted pass reported ${others.length} failure(s) the plant does not explain`);
  }

  return { size, failures, taken, wall: Date.now() - started };
}

const measured = [];
try {
  for (const size of SIZES) measured.push(await measure(size));
} finally {
  const outcome = await browser.close();
  if (!outcome.removed) fail(null, `the browser profile was left at ${outcome.profile}`);
  await new Promise((resolve) => relayServer.close(resolve));
  await new Promise((resolve) => origin.server.close(resolve));
  await new Promise((resolve) => harness.server.close(resolve));
}

// The per-size answer, which is the point of running more than one size: a count
// alone cannot say whether a large document fails at the same surfaces.
console.log("summary");
for (const result of measured) {
  const path = result.taken ? (result.taken.streamed ? "streamed " : "held     ") : "no path  ";
  console.log(
    `  ${String(result.size).padStart(8)} bytes  ${String(documentOf(result.size).length).padStart(8)} served  ` +
      `${path} ${String(result.failures.length).padStart(3)} failing  ${(result.wall / 1000).toFixed(1)}s  ` +
      `${result.taken?.compatMode ?? ""}`,
  );
  for (const surface of surfacesOf(result.failures)) console.log(`      ${surface}`);
}
console.log("");

if (problems.length > 0) {
  console.log(`FAILED — ${problems.length} problem(s)`);
  for (const problem of problems) console.log(`  ${problem.size === null ? "" : `[${problem.size} bytes] `}${problem.message}`);
  process.exit(1);
}
console.log(`PASS — ${REQUIRED.length} cases at ${SIZES.join(", ")} bytes, ${EXPECT} expectation, planted leak caught`);
process.exit(0);
