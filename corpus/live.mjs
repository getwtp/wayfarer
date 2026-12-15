// The live tier: fifty real origins through the worker, one row each.
//
// This is tier 2 of the corpus. It measures what the stack carries today, not
// what it should: no rewriter, no sandbox, no HTTP/2. A failure that cannot be
// attributed fails the run, because the point of the tier is a work list with an
// owner per line, in the order the outside world produced it.

import { liveChecks } from "./live/checks.mjs";
import { attribute } from "./live/attribute.mjs";
import { probe, modeFor } from "./live/probe.mjs";
import { reachable } from "./live/reachable.mjs";

export async function runLive(browser, engine, origins, ctx) {
  const results = [];
  for (const origin of origins) results.push(await measure(browser, engine, origin, ctx));
  return results;
}

// Assertions are data, with a default per shape of origin: a document is held to
// what a document has to do, an endpoint to status, bytes and a first byte. An
// origin may carry its own `assertions` array in the manifest once a run has
// taught us what its channel actually has to prove.
function assertionsFor(origin, evidence) {
  if (Array.isArray(origin.assertions) && origin.assertions.length > 0) return origin.assertions;
  if (origin.available === "endpoint") {
    return [{ check: "status-ok" }, { check: "bytes-at-least" }, { check: "first-byte" }];
  }
  const html = /html/i.test(evidence.top?.type ?? "");
  return html
    ? [
        { check: "document-carried" },
        { check: "document-status" },
        { check: "rendered" },
        { check: "contained" },
      ]
    : [
        { check: "document-carried" },
        { check: "document-status" },
        { check: "bytes-at-least" },
        { check: "contained" },
      ];
}

function verdictsFor(assertions, evidence) {
  return assertions.map((assertion) => {
    const check = liveChecks[assertion.check];
    if (!check) throw new Error(`unknown check: ${assertion.check}`);
    const result = check(assertion, evidence);
    if (result.ok) return { ...assertion, state: "pass", ...result };
    const owner = attribute(assertion, evidence);
    return { ...assertion, state: owner ? "regression" : "unattributed", owner, ...result };
  });
}

async function measure(browser, engine, origin, ctx) {
  const base = {
    tier: "live",
    engine,
    id: origin.id,
    url: origin.url,
    channels: origin.channels,
    expects: origin.check,
    mode: modeFor(origin),
  };

  // A site that answers no TCP connection from this machine says nothing about
  // the stack. It is a manifest question, and an honest run says so.
  const direct = await reachable(origin.url, ctx.connectMs);
  if (!direct.ok) {
    return { ...base, state: "unreachable", assertions: [], note: direct.error, evidence: { reachable: direct } };
  }

  const evidence = await probe(browser, origin, ctx);
  const measured = { ...base, elapsedMs: evidence.elapsedMs, evidence };

  if (origin.expect === "refusal") {
    return {
      ...measured,
      state: "refusal",
      assertions: [],
      owner: {
        owner: "origin-bound",
        why: "the manifest expects a refusal, and this run measured what the page does today",
      },
    };
  }

  const assertions = verdictsFor(assertionsFor(origin, evidence), evidence);
  const failing = assertions.filter((a) => a.state !== "pass");
  const contained = assertions.find((a) => a.check === "contained");
  const loadChecks = assertions.filter((a) => a.check !== "contained");
  const state = failing.length === 0 ? "pass" : failing.every((a) => a.owner) ? "regression" : "unattributed";
  return {
    ...measured,
    state,
    assertions,
    owner: failing.find((a) => a.owner)?.owner ?? null,
    loaded: loadChecks.length > 0 && loadChecks.every((a) => a.state === "pass"),
    contained: contained ? contained.ok : null,
  };
}

/** The baseline this tier exists to record: pages that need no rewriting at all. */
export function baseline(results) {
  const counts = {
    origins: results.length,
    loaded: 0,
    contained: 0,
    clean: 0,
    refusal: 0,
    unreachable: 0,
    unattributed: 0,
    regression: 0,
    pass: 0,
  };
  const owners = {};
  const channels = {};
  for (const result of results) {
    for (const channel of result.channels ?? []) {
      const row = (channels[channel] ??= { origins: 0, failing: 0 });
      row.origins++;
      if (result.state === "regression" || result.state === "unattributed") row.failing++;
    }
    if (result.state === "unreachable") counts.unreachable++;
    else if (result.state === "refusal") counts.refusal++;
    else {
      if (result.loaded) counts.loaded++;
      if (result.contained) counts.contained++;
      if (result.loaded && result.contained) counts.clean++;
      if (result.state === "pass") counts.pass++;
      if (result.state === "regression") counts.regression++;
      if (result.state === "unattributed") counts.unattributed++;
    }
    if (result.state === "regression" && result.owner?.owner) {
      owners[result.owner.owner] = (owners[result.owner.owner] ?? 0) + 1;
    }
  }
  return {
    ...counts,
    owners,
    channels: Object.fromEntries(
      Object.entries(channels).sort((a, b) => b[1].failing - a[1].failing || a[0].localeCompare(b[0])),
    ),
  };
}
