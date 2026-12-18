// What a run prints at the end — and what a red run has to name.
//
// The closing summary used to say `263 passed, 1 failing` and nothing else, so a
// red corpus job named no case: the case and its check were printed two hundred
// lines earlier, in a burst the log reader has to scroll back through. That cost
// a day on OLI-124, where a `fetch-abort` regression sat unattributed while three
// separate people guessed at the double free. The counts line is unchanged — other
// things quote it — and every failing case is now listed immediately after it, by
// engine, kind and checks, in the place a person looks last.

import fs from "node:fs";
import path from "node:path";

// The verdicts that fail a run. `gap` is a failure the case declared and owns, and
// `fixed` is a declaration that has gone stale; neither is news at the bottom.
const FAILING = new Set(["regression", "unattributed", "error"]);

/**
 * Every verdict, counted once, and every failing case with the checks that broke
 * it. A case that errored before its assertions ran carries a `run` assertion with
 * the message as its value, so it is named like any other.
 */
export function tally(results) {
  const counts = { pass: 0, gap: 0, fixed: 0, regression: 0, unattributed: 0, error: 0, skipped: 0 };
  const failing = [];
  for (const result of results) {
    if (result.skipped) {
      counts.skipped += 1;
      continue;
    }
    const broken = [];
    for (const assertion of result.assertions) {
      counts[assertion.state] += 1;
      if (FAILING.has(assertion.state)) broken.push(assertion.check);
    }
    if (broken.length > 0) {
      failing.push({ engine: result.engine, tier: result.tier, id: result.id, checks: broken });
    }
  }
  return { counts, failing, failingChecks: counts.regression + counts.unattributed + counts.error };
}

export function countsLine(counts, failingChecks) {
  return (
    `${counts.pass} passed, ${counts.gap} known gaps, ${counts.fixed} fixed, ` +
    `${failingChecks} failing`
  );
}

export function failingLines(failing) {
  return failing.map((entry) => `  failing: ${entry.engine}  ${entry.tier}  ${entry.id}  ${entry.checks.join(", ")}`);
}

function line(result, assertion) {
  const label = assertion.state.toUpperCase().padEnd(11);
  const who = assertion.owner ? `  (${assertion.owner.owner}: ${assertion.owner.why})` : "";
  const got = assertion.state === "pass" || assertion.state === "gap" ? "" : `  got ${JSON.stringify(assertion.got)}`;
  return `  ${label}${result.id}  ${assertion.check}${who}${got}`;
}

/** Prints a run's rows, writes its report, and closes with the counts and the names. */
export function report(results, { out, log = console.log }) {
  const { counts, failing, failingChecks } = tally(results);

  for (const result of results) {
    log(`\n${result.engine}  ${result.tier}  ${result.id}`);
    if (result.skipped) {
      log(`  SKIP       ${result.id}  (${result.skipped})`);
      continue;
    }
    for (const assertion of result.assertions) {
      if (assertion.state !== "pass") log(line(result, assertion));
    }
    if (result.assertions.every((a) => a.state === "pass")) log("  PASS       all checks");
  }

  fs.mkdirSync(out, { recursive: true });
  const json = path.join(out, "report.json");
  fs.writeFileSync(json, JSON.stringify(results, null, 2));
  log(`\n${countsLine(counts, failingChecks)}`);
  for (const entry of failingLines(failing)) log(entry);
  log(`report: ${path.relative(process.cwd(), json)}`);
  return failingChecks === 0;
}
