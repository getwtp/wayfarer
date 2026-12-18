// The closing summary, which is the only part of a red run most people read.
//
// A run that failed used to close with `263 passed, 1 failing` and nothing else,
// so a red corpus job named no case — the case and its check had been printed
// two hundred lines earlier, in a burst that scrolls out of the log reader's
// window. Every assertion here drives the real printer with a fixture that fails
// on purpose, so what is proven is the output, not a helper's return value.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { countsLine, failingLines, report, tally } from "./report.mjs";

function capture() {
  const lines = [];
  return { lines, log: (text) => lines.push(text) };
}

function scratch() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "wayfarer-corpus-report-"));
}

function assertions(...states) {
  return states.map(([check, state, got]) => ({ check, state, got }));
}

/** One failing case, one passing case, one skip: the shape a red run has. */
const RED = [
  {
    tier: "synthetic",
    engine: "firefox",
    id: "fetch-abort",
    assertions: assertions(["origin-closed", "regression", false], ["body", "pass"]),
  },
  {
    tier: "synthetic",
    engine: "chromium",
    id: "worker-echo",
    assertions: assertions(["echo", "pass"]),
  },
  {
    tier: "synthetic",
    engine: "webkit",
    id: "media-playback",
    assertions: [],
    skipped: "WebKit's media loader does not send its requests through a service worker",
  },
];

test("a red run names the failing case, its engine, its kind and its checks", (t) => {
  const out = scratch();
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  const { lines, log } = capture();

  const ok = report(RED, { out, log });

  assert.equal(ok, false, "a failing case must fail the run");
  const counts = lines.findIndex((line) => line.includes("2 passed, 0 known gaps"));
  assert.notEqual(counts, -1, lines.join("\n"));
  assert.equal(lines[counts], "\n2 passed, 0 known gaps, 0 fixed, 1 failing");
  assert.equal(lines[counts + 1], "  failing: firefox  synthetic  fetch-abort  origin-closed");
  assert.match(lines[counts + 2], /^report: /, "the report path stays the last line");
  assert.ok(fs.existsSync(path.join(out, "report.json")));
});

test("every failing case is named, with every check that broke it", () => {
  const results = [
    {
      tier: "synthetic",
      engine: "webkit",
      id: "media-segment",
      assertions: assertions(["status", "unattributed"], ["content-length", "regression", 0], ["type", "pass"]),
    },
    {
      tier: "synthetic",
      engine: "chromium",
      id: "js-string-url",
      assertions: assertions(["run", "error", "Target page, context or browser has been closed"]),
    },
  ];
  const { failing, failingChecks } = tally(results);
  assert.equal(failingChecks, 3);
  assert.deepEqual(failingLines(failing), [
    "  failing: webkit  synthetic  media-segment  status, content-length",
    "  failing: chromium  synthetic  js-string-url  run",
  ]);
});

test("a green run prints the counts and no failing line", (t) => {
  const out = scratch();
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  const { lines, log } = capture();
  const results = [
    { tier: "synthetic", engine: "chromium", id: "head-request", assertions: assertions(["status", "pass"]) },
    { tier: "synthetic", engine: "chromium", id: "known", assertions: assertions(["x", "gap"]) },
  ];
  const ok = report(results, { out, log });
  assert.equal(ok, true);
  assert.ok(lines.includes("\n1 passed, 1 known gaps, 0 fixed, 0 failing"), lines.join("\n"));
  assert.ok(!lines.some((line) => line.includes("failing:")), "no failing line on a green run");
});

test("a declared gap and a stale fixed marker are counted but never called a failure", () => {
  const { counts, failingChecks } = tally([
    { tier: "synthetic", engine: "webkit", id: "a", assertions: assertions(["x", "gap"], ["y", "fixed"]) },
  ]);
  assert.equal(counts.gap, 1);
  assert.equal(counts.fixed, 1);
  assert.equal(failingChecks, 0);
  assert.equal(countsLine(counts, failingChecks), "0 passed, 1 known gaps, 1 fixed, 0 failing");
});
