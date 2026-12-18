// Does a page the service worker is carrying ever see the harvester?
//
//   node browser/leak/run.mjs                  # the instrument check (today)
//   node browser/leak/run.mjs --expect=clean   # the claim, for when a sandbox exists
//
// One browser, one origin, three passes over the same corpus (`corpus.js`), which
// reads 34 surfaces from inside a page: location and its ancestor forms, the
// document's own URL, referrer and base, relative URLs resolved through an
// anchor, a form and a submit button, CSSOM, both stack flavours, a module URL, a
// worker global, fetch's resolved and rejected URLs, performance entries, and
// postMessage's origin as both ends see it.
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

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRelay } from "../../relay/src/relay.mjs";
import { launchBrowser, openPage, poll } from "../cdp.mjs";
import { startServer } from "../serve.mjs";
import { startOrigin } from "./origin.mjs";
import { judge, describe, summarize, REQUIRED } from "./oracle.js";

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
// A query and a fragment on purpose: their absence inside the prefix is a
// disagreement with the direct load even where no harvester string appears.
const subjectUrl = `${origin.base}/leak/page.html?leak=1#leak-hash`;
const shellUrl =
  `${harnessBase}/leak/shell.html?relay=${encodeURIComponent(`ws://127.0.0.1:${relayPort}`)}` +
  `&subject=${encodeURIComponent(subjectUrl)}`;

const browser = await launchBrowser();
console.log(`origin-leak harness — ${REQUIRED.length} cases, expectation ${EXPECT}`);
console.log(`  browser  ${browser.exe}`);
console.log(`  origin   ${origin.base}`);
console.log(`  harness  ${harnessBase}`);
console.log(`  relay    ws://127.0.0.1:${relayPort}\n`);

const problems = [];
const fail = (message) => problems.push(message);

/** Only the parent can read this one, so the runner puts it in: null when unframed. */
const readingsOf = (report) => [
  ...(Array.isArray(report?.cases) ? report.cases : []),
  { id: "postMessage.parent.origin", value: report?.parentSaw ?? null },
];

async function readReport(page, what) {
  const report = await poll(
    page,
    "(window.__leak ?? null) || (window.__leakError ? { error: window.__leakError } : null)",
    (value) => value !== null && typeof value === "object",
  );
  if (report.error) throw new Error(`${what}: ${report.error}`);
  return report;
}

function show(label, judged, expectation, table = false) {
  console.log(`${label}  (${expectation})`);
  console.log(`  ${summarize(judged, expectation)}`);
  if (table) {
    for (const row of judged.table) {
      const named = row.secrets.map((hit) => hit.name).join(", ") || "—";
      const value = String(row.value ?? "null").replace(/\n/g, " ⏎ ");
      console.log(`    ${row.id.padEnd(28)} ${named.padEnd(30)} ${value.length > 92 ? `${value.slice(0, 92)}…` : value}`);
    }
  }
  for (const failure of judged.failures) console.log(describe(failure).replace(/^/gm, "  "));
  console.log("");
  return judged.failures;
}

let readings = {};
let secrets = null;
try {
  // --- the subject: the page under the prefix --------------------------------
  const page = await openPage(browser, shellUrl, EXPECT === "exposed" ? { inject: STAND_DOWN } : {});
  try {
    const report = await readReport(page, "the proxied page never reported");
    const subject = await page.evaluate("window.__subject ?? null");
    if (!subject?.token) throw new Error("the shell never reported the token it minted");
    secrets = {
      proxyOrigin: harnessBase,
      shellUrl,
      prefix: `/sw/${subject.token}/`,
      token: subject.token,
    };
    readings.proxied = readingsOf(report);
    if (!origin.log.includes("/leak/page.html")) fail("the origin never served the page, so nothing was proxied");
    console.log(`token  ${secrets.token}`);
    console.log(`prefix ${secrets.prefix}\n`);
  } finally {
    page.close();
  }

  // --- the baseline, which is also the control with the plant off ------------
  const direct = await openPage(browser, subjectUrl);
  try {
    readings.direct = readingsOf(await readReport(direct, "the direct page never reported"));
  } finally {
    direct.close();
  }

  // --- the control with the plant on: the harness must catch it -------------
  const planted = await openPage(browser, subjectUrl, { inject: plant(secrets.prefix) });
  try {
    readings.planted = readingsOf(await readReport(planted, "the planted page never reported"));
  } finally {
    planted.close();
  }
} finally {
  const outcome = await browser.close();
  if (!outcome.removed) fail(`the browser profile was left at ${outcome.profile}`);
  await new Promise((resolve) => relayServer.close(resolve));
  await new Promise((resolve) => origin.server.close(resolve));
  await new Promise((resolve) => harness.server.close(resolve));
}

if (readings.proxied && readings.direct) {
  const proxied = judge({ readings: readings.proxied, baseline: readings.direct, secrets, expectation: EXPECT });
  const judged = show("pass 1 — proxied", proxied, EXPECT, true);
  for (const failure of judged) {
    fail(
      EXPECT === "clean"
        ? `${failure.row.id}: ${failure.kind}`
        : `${failure.row.id} never showed the harvester, so this case is not reading its surface`,
    );
  }
}

if (readings.direct) {
  const direct = judge({ readings: readings.direct, secrets: secrets ?? {}, expectation: "clean" });
  for (const failure of show("pass 2 — direct", direct, "clean")) {
    fail(`false positive in a direct load: ${failure.row.id} (${failure.kind})`);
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
  if (fromPlant.some((failure) => failure.row.id === "document.URL")) {
    console.log(`  caught by ${fromPlant.length} surface(s), naming each surface, value and case:`);
    for (const failure of fromPlant) console.log(describe(failure).replace(/^/gm, "  "));
  } else {
    console.log(`  THE PLANT WAS NOT CAUGHT — nothing here says the other ${REQUIRED.length - 1} cases are looking`);
  }
  for (const failure of others) console.log(describe(failure).replace(/^/gm, "  "));
  console.log("");
  if (!fromPlant.some((failure) => failure.row.id === "document.URL")) {
    fail("the planted leak went unreported, so this run cannot pass by not looking");
  }
  if (others.length > 0) fail(`the planted pass reported ${others.length} failure(s) the plant does not explain`);
}

if (problems.length > 0) {
  console.log(`FAILED — ${problems.length} problem(s)`);
  for (const message of problems) console.log(`  ${message}`);
  process.exit(1);
}
console.log(`PASS — ${REQUIRED.length} cases, ${EXPECT} expectation, planted leak caught`);
process.exit(0);
