// The corpus runner. Two tiers, one entry point:
//
//   node corpus/run.mjs --engines=chromium
//   node corpus/run.mjs --engines=chromium,firefox,webkit --case=streaming-chunked
//   node corpus/run.mjs --live --engines=chromium        # fifty real origins
//   node corpus/run.mjs --live --origin=doc-gnu --engines=chromium
//
// The synthetic tier measures pages we wrote, on every pull request. The live
// tier measures the outside world, on a schedule, and never gates a merge. Both
// report with a tier on every row, because a live failure is not a fixture.
//
// Four verdicts, and they are not interchangeable:
//
//   PASS        a check passed with nothing known about it
//   GAP         a check failed exactly as the case said it would, with an owner
//   FIXED       a check the case called broken now passes — delete the marker
//   REGRESSION  a check failed and nobody owns it, which fails the run

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, firefox, webkit } from "playwright";
import { createRelay } from "../relay/src/relay.mjs";
import { startServer } from "../browser/serve.mjs";
import { startOrigin } from "./fixtures.mjs";
import { harnessUrl, waitForFrame, settleFrame } from "./harness.mjs";
import { checks } from "./checks.mjs";
import { attribute } from "./attribute.mjs";
import cases from "./cases/index.mjs";
import { runLive } from "./live.mjs";
import { reportLive } from "./live-report.mjs";
import { loadManifest, chooseOrigins, fill, writeManifest } from "./live/manifest.mjs";
import { freeSafePort } from "./ports.mjs";
import { startRssSampler } from "./rss.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, ".out");
const ENGINES = { chromium, firefox, webkit };

const arg = (name, fallback) => {
  const hit = process.argv.slice(2).find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};

const flag = (name) => process.argv.slice(2).includes(`--${name}`);

function verdict(assertion, evidence) {
  const check = checks[assertion.check];
  if (!check) throw new Error(`unknown check: ${assertion.check}`);
  const result = check(assertion, evidence);
  const known = assertion.known ?? null;
  if (result.ok && !known) return { ...assertion, state: "pass", ...result };
  if (result.ok && known) return { ...assertion, state: "fixed", known, ...result };
  if (known) return { ...assertion, state: "gap", owner: known, ...result };
  const owner = attribute(assertion, evidence);
  return { ...assertion, state: owner ? "regression" : "unattributed", owner, ...result };
}

async function runCase(browser, engine, testCase, context) {
  const origin = await startOrigin();
  origin.setRoutes(testCase.page(origin.port));
  if (testCase.sockets) origin.setSockets(testCase.sockets(origin.port));
  const browserContext = await browser.newContext();
  const page = await browserContext.newPage();
  const consoleLines = [];
  page.on("console", (m) => consoleLines.push(`${m.type()}: ${m.text()}`));
  page.on("pageerror", (e) => consoleLines.push(`exception: ${e.message}`));
  const timeout = Date.now() + context.timeout;
  // Cases that ask for a memory figure get the whole process tree sampled for
  // their duration; the rest pay nothing.
  const sampler = testCase.memory ? startRssSampler() : null;

  try {
    const target = `http://127.0.0.1:${origin.port}/`;
    const url = harnessUrl(context.harnessBase, { relay: context.relay, target });
    await page.goto(url, { waitUntil: "domcontentloaded" });
    const frame = await waitForFrame(page, timeout);
    const snapshot = await settleFrame(frame, testCase.settle, timeout);
    const memory = sampler ? sampler.stop() : null;
    const evidence = { snapshot, origin: origin.log, console: consoleLines, memory };
    const assertions = testCase.assertions.map((a) => verdict(a, evidence));
    const failed = assertions.some((a) => a.state === "regression" || a.state === "unattributed");
    if (failed) {
      fs.mkdirSync(OUT, { recursive: true });
      await page.screenshot({ path: path.join(OUT, `${engine}-${testCase.id}.png`), fullPage: true });
    }
    return {
      tier: "synthetic",
      engine,
      id: testCase.id,
      channels: testCase.channels,
      assertions,
      evidence,
      console: consoleLines,
    };
  } catch (err) {
    return {
      tier: "synthetic",
      engine,
      id: testCase.id,
      channels: testCase.channels,
      error: err.message,
      assertions: [{ check: "run", state: "error", got: err.message }],
      console: consoleLines,
    };
  } finally {
    if (sampler) sampler.stop();
    await browserContext.close();
    await origin.close();
  }
}

function line(result, assertion) {
  const label = assertion.state.toUpperCase().padEnd(11);
  const who = assertion.owner ? `  (${assertion.owner.owner}: ${assertion.owner.why})` : "";
  const got = assertion.state === "pass" || assertion.state === "gap" ? "" : `  got ${JSON.stringify(assertion.got)}`;
  return `  ${label}${result.id}  ${assertion.check}${who}${got}`;
}

function report(results) {
  const counts = { pass: 0, gap: 0, fixed: 0, regression: 0, unattributed: 0, error: 0, skipped: 0 };
  for (const result of results) {
    console.log(`\n${result.engine}  ${result.tier}  ${result.id}`);
    if (result.skipped) {
      counts.skipped++;
      console.log(`  SKIP       ${result.id}  (${result.skipped})`);
      continue;
    }
    for (const assertion of result.assertions) {
      counts[assertion.state]++;
      if (assertion.state !== "pass") console.log(line(result, assertion));
    }
    if (result.assertions.every((a) => a.state === "pass")) console.log("  PASS       all checks");
  }
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, "report.json"), JSON.stringify(results, null, 2));
  console.log(
    `\n${counts.pass} passed, ${counts.gap} known gaps, ${counts.fixed} fixed, ` +
      `${counts.regression + counts.unattributed + counts.error} failing`,
  );
  console.log(`report: ${path.relative(process.cwd(), path.join(OUT, "report.json"))}`);
  return counts.regression + counts.unattributed + counts.error === 0;
}

async function runSynthetic(engines, selected, context) {
  const results = [];
  for (const name of engines) {
    if (!ENGINES[name]) throw new Error(`unknown engine: ${name}`);
    const browser = await ENGINES[name].launch();
    console.log(`\n${name} ${browser.version()}`);
    try {
      for (const testCase of selected) {
        // A case may name the engines whose platform can express it. The skip is
        // a row in the report with its reason, never a silent absence.
        if (testCase.engines && !testCase.engines.includes(name)) {
          results.push({
            tier: "synthetic",
            engine: name,
            id: testCase.id,
            channels: testCase.channels,
            assertions: [],
            skipped: testCase.why,
          });
          continue;
        }
        results.push(await runCase(browser, name, testCase, context));
      }
    } finally {
      await browser.close();
    }
  }
  return report(results);
}

async function runLiveTier(engines, only, write, context) {
  const manifest = loadManifest();
  const origins = chooseOrigins(manifest, only);
  const results = [];
  for (const name of engines) {
    if (!ENGINES[name]) throw new Error(`unknown engine: ${name}`);
    const browser = await ENGINES[name].launch();
    console.log(`\n${name} ${browser.version()}`);
    try {
      results.push(...(await runLive(browser, name, origins, context)));
    } finally {
      await browser.close();
    }
  }
  const ok = reportLive(results, { out: OUT });
  const filled = fill(manifest, results).manifest;
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, "origins.json"), `${JSON.stringify(filled, null, 2)}\n`);
  if (write) writeManifest(filled);
  return ok;
}

async function withHarness(fn, { timeout, settleMs, connectMs }) {
  const relay = createRelay({ allowPorts: null, allowPrivate: true });
  const relayServer = http.createServer((_req, res) => {
    res.writeHead(200);
    res.end("relay");
  });
  relayServer.on("upgrade", relay.handleUpgrade);
  const relayPort = await freeSafePort();
  await new Promise((resolve) => relayServer.listen(relayPort, "127.0.0.1", resolve));
  const harness = await startServer(await freeSafePort());
  const context = {
    harnessBase: `http://127.0.0.1:${harness.port}`,
    relay: `ws://127.0.0.1:${relayServer.address().port}`,
    timeout,
    settleMs,
    connectMs,
  };
  try {
    return await fn(context);
  } finally {
    harness.server.close();
    relayServer.close();
  }
}

async function main() {
  const engines = arg("engines", "chromium").split(",").filter(Boolean);
  const timeout = Number(arg("timeout", 30000));
  const settleMs = Number(arg("settle", 1500));
  const connectMs = Number(arg("connect", 5000));
  const liveTier = flag("live");
  const write = !flag("no-write");

  // The memory gate is its own tier: it streams gigabytes and takes minutes, so
  // it never rides on a pull request. Its numbers are printed by the gate.
  if (flag("memory")) {
    const { runMemory } = await import("./memory.mjs");
    return runMemory({
      bytes: arg("bytes", String(2 * 1024 * 1024 * 1024)),
      seconds: arg("seconds", "120"),
      engine: engines[0],
    });
  }

  if (liveTier) {
    const only = arg("origin", null);
    return withHarness((context) => runLiveTier(engines, only, write, context), { timeout, settleMs, connectMs });
  }

  const only = arg("case", null);
  const selected = only ? cases.filter((c) => c.id === only) : cases;
  if (selected.length === 0) throw new Error(`no case matches --case=${only}`);
  return withHarness((context) => runSynthetic(engines, selected, context), { timeout, settleMs, connectMs });
}

main().then(
  (ok) => process.exit(ok ? 0 : 1),
  (err) => {
    console.error(`corpus: ${err.message}`);
    process.exit(2);
  },
);
