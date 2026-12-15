// Attribution: evidence in, exactly one owner out.
//
// A case may declare that it already knows a check fails today, and who owns
// it. Everything else has to be blamed by these rules or the run fails: an
// unattributed failure is the one result the corpus refuses to record, because
// it is the one nobody can act on.

const RULES = [
  {
    owner: "routing",
    why: "a request left the worker's scope and went to the origin directly",
    when: (_a, e) => e.origin.some((r) => r.via === "direct"),
  },
  {
    owner: "sandbox",
    why: "the worker has no cookie jar: Set-Cookie on a constructed response never lands",
    when: (a) => a.check === "cookie-visible",
  },
  {
    owner: "sandbox",
    why: "no Cookie header goes upstream, because the jar never saw one",
    when: (a) => a.check === "origin-header" && a.header === "cookie",
  },
  {
    owner: "routing",
    why: "the worker rebuilds each request and drops its headers",
    when: (a) => a.check === "origin-header",
  },
  {
    owner: "transport",
    why: "the console reports a wayfarer stream or relay error",
    when: (_a, e) => e.console.some((line) => /wayfarer:|reset|stream/i.test(line)),
  },
  {
    owner: "engine",
    why: "the origin answered but the document did not run",
    when: (_a, e) => e.origin.some((r) => r.via === "worker"),
  },
];

export function attribute(assertion, evidence) {
  for (const rule of RULES) if (rule.when(assertion, evidence)) return { owner: rule.owner, why: rule.why };
  return null;
}
