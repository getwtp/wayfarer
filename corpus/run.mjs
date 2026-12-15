// The corpus runner. One case per channel, through the real service worker and
// the real relay, on whichever engines are installed:
//
//   node corpus/run.mjs --engines=chromium
//   node corpus/run.mjs --engines=chromium,firefox,webkit --case=streaming-chunked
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
import { collect } from "./collect.mjs";
import { checks } from "./checks.mjs";
import { attribute } from "./attribute.mjs";
import cases from "./cases/index.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, ".out");
const ENGINES = { chromium, firefox, webkit };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const settled = (value) => value !== undefined && value !== null && value !== "" && value !== "pending";

const arg = (name, fallback) => {
  const hit = process.argv.slice(2).find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};

async function waitForFrame(page, deadline) {
  let status = "starting…";
  for (;;) {
    status = await page.evaluate(() => document.getElementById("status")?.textContent ?? "");
    if (/^failed:/.test(status)) throw new Error(status);
    const frame = page.frames().find((f) => f.url().includes("/sw/"));
    if (frame) return frame;
    if (Date.now() > deadline) throw new Error(`no worker frame; harness status: ${status}`);
    await sleep(100);
  }
}

async function settleSnapshot(frame, settle, deadline) {
  let snapshot;
  for (;;) {
    try {
      snapshot = await frame.evaluate(collect);
    } catch {
      snapshot = null;
    }
    if (snapshot && snapshot.ready === "complete") {
      if (!settle) return snapshot;
      // "pending" is the placeholder a fixture page starts with, so it means
      // "the page has not finished" rather than "the page is done saying this".
      if (settle.fact && settled(snapshot.facts[settle.fact])) return snapshot;
      if (settle.marker && snapshot.markers[settle.marker] !== undefined) return snapshot;
    }
    if (Date.now() > deadline) {
      if (!snapshot) throw new Error("the worker frame never answered");
      return snapshot;
    }
    await sleep(150);
  }
}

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
  const browserContext = await browser.newContext();
  const page = await browserContext.newPage();
  const consoleLines = [];
  page.on("console", (m) => consoleLines.push(`${m.type()}: ${m.text()}`));
  page.on("pageerror", (e) => consoleLines.push(`exception: ${e.message}`));
  const timeout = Date.now() + context.timeout;

  try {
    const target = `http://127.0.0.1:${origin.port}/`;
    const url =
      `${context.harnessBase}/?relay=${encodeURIComponent(`ws://127.0.0.1:${context.relayPort}`)}` +
      `&target=${encodeURIComponent(target)}`;
    await page.goto(url, { waitUntil: "domcontentloaded" });
    const frame = await waitForFrame(page, timeout);
    const snapshot = await settleSnapshot(frame, testCase.settle, timeout);
    const evidence = { snapshot, origin: origin.log, console: consoleLines };
    const assertions = testCase.assertions.map((a) => verdict(a, evidence));
    const failed = assertions.some((a) => a.state === "regression" || a.state === "unattributed");
    if (failed) {
      fs.mkdirSync(OUT, { recursive: true });
      await page.screenshot({ path: path.join(OUT, `${engine}-${testCase.id}.png`), fullPage: true });
    }
    return { engine, id: testCase.id, channels: testCase.channels, assertions, evidence, console: consoleLines };
  } catch (err) {
    return {
      engine,
      id: testCase.id,
      channels: testCase.channels,
      error: err.message,
      assertions: [{ check: "run", state: "error", got: err.message }],
      console: consoleLines,
    };
  } finally {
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
  const counts = { pass: 0, gap: 0, fixed: 0, regression: 0, unattributed: 0, error: 0 };
  for (const result of results) {
    console.log(`\n${result.engine}  ${result.id}`);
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

async function main() {
  const engines = arg("engines", "chromium").split(",").filter(Boolean);
  const only = arg("case", null);
  const timeout = Number(arg("timeout", 30000));
  const selected = only ? cases.filter((c) => c.id === only) : cases;
  if (selected.length === 0) throw new Error(`no case matches --case=${only}`);

  const relay = createRelay({ allowPorts: null, allowPrivate: true });
  const relayServer = http.createServer((_req, res) => {
    res.writeHead(200);
    res.end("relay");
  });
  relayServer.on("upgrade", relay.handleUpgrade);
  await new Promise((resolve) => relayServer.listen(0, "127.0.0.1", resolve));
  const harness = await startServer(0);
  const context = {
    harnessBase: `http://127.0.0.1:${harness.port}`,
    relayPort: relayServer.address().port,
    timeout,
  };

  const results = [];
  try {
    for (const name of engines) {
      if (!ENGINES[name]) throw new Error(`unknown engine: ${name}`);
      const browser = await ENGINES[name].launch();
      console.log(`\n${name} ${browser.version()}`);
      try {
        for (const testCase of selected) results.push(await runCase(browser, name, testCase, context));
      } finally {
        await browser.close();
      }
    }
  } finally {
    harness.server.close();
    relayServer.close();
  }
  return report(results);
}

main().then(
  (ok) => process.exit(ok ? 0 : 1),
  (err) => {
    console.error(`corpus: ${err.message}`);
    process.exit(2);
  },
);
