// The live tier's report: one row per origin, the baseline at the end, and the
// channels ranked by how many of their origins failed — the order B3 wants its
// work in.

import fs from "node:fs";
import path from "node:path";
import { baseline } from "./live.mjs";

const LABEL = {
  pass: "PASS",
  regression: "REGRESSION",
  unattributed: "UNATTRIBUTED",
  refusal: "REFUSAL",
  unreachable: "UNREACHABLE",
};

function thirdParty(result) {
  const contained = (result.assertions ?? []).find((a) => a.check === "contained");
  const got = contained?.got;
  return got && typeof got === "object" ? (got.thirdParty ?? 0) : 0;
}

function row(result) {
  const owner = result.owner ? `  (${result.owner.owner}: ${result.owner.why})` : "";
  const head = `${result.engine}  live  ${result.id.padEnd(26)}${(LABEL[result.state] ?? result.state).padEnd(12)}`;
  const failed = (result.assertions ?? []).filter((a) => a.state !== "pass");
  if (failed.length === 0) {
    if (result.state === "unreachable") return [`${head}${result.note ?? "not reachable"}`];
    if (result.state === "refusal") return [`${head}measured, not asserted${owner}`];
    if (result.state === "pass") {
      const direct = thirdParty(result);
      const kept = result.contained === null ? "loaded" : result.contained ? "loaded and contained" : "loaded, escaped";
      return [`${head}${kept}${direct ? `  (direct third-party ${direct})` : ""}`];
    }
    return [`${head}loaded`];
  }
  return [
    `${head}${owner}`,
    ...failed.map((a) => {
      const who = a.owner ? `  (${a.owner.owner}: ${a.owner.why})` : "  (no owner)";
      const got = typeof a.got === "string" ? a.got : JSON.stringify(a.got);
      return `    ${a.state.toUpperCase().padEnd(12)}${a.check}${a.owner ? who : ""}  got ${String(got).slice(0, 160)}`;
    }),
  ];
}

function ownerLine(owners) {
  const parts = Object.entries(owners).map(([owner, count]) => `${owner} ${count}`);
  return parts.length > 0 ? parts.join(" · ") : "none";
}

function channelLine(channels) {
  return Object.entries(channels)
    .map(([name, row]) => `${name} ${row.failing}/${row.origins}`)
    .join(" · ");
}

export function reportLive(results, { out }) {
  const counts = baseline(results);
  for (const result of results) for (const line of row(result)) console.log(line);

  console.log(`\nlive: ${counts.origins} origins`);
  console.log(`  loaded                ${counts.loaded}`);
  console.log(`  loaded and contained  ${counts.clean}`);
  console.log(`  attributed failures   ${counts.regression}   ${ownerLine(counts.owners)}`);
  console.log(`  origin-bound          ${counts.refusal}`);
  console.log(`  unreachable           ${counts.unreachable}`);
  console.log(`  unattributed          ${counts.unattributed}`);
  console.log(`baseline: ${counts.clean} of ${counts.origins} origins loaded with no rewriting`);
  console.log(`ranked channels (failing / origins):\n  ${channelLine(counts.channels)}`);

  fs.mkdirSync(out, { recursive: true });
  const file = path.join(out, "live-report.json");
  fs.writeFileSync(
    file,
    JSON.stringify({ tier: "live", created: new Date().toISOString(), baseline: counts, results }, null, 2),
  );
  console.log(`report: ${path.relative(process.cwd(), file)}`);
  return counts.unattributed === 0;
}
