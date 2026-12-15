// Live attribution: evidence in, exactly one owner out, using the table in
// docs/design/004-corpus-and-attribution.md — transport, engine, routing,
// environment, origin-bound.
//
// A failure with no owner fails the run. Rules are ordered because the first
// match is the owner: a page that never left the worker cannot have been hurt by
// the router, and an origin we intend to refuse is never the stack's fault.

const TLS = /wayfarer:[^\n]*(tls|handshake|certificate|\bcert\b|alpn|http\/?2|\bh2\b|ssl|sent an alert|handshake_failure|unsupported protocol)/i;
const TLS_FAILURE = /ERR_SSL|ERR_CERT|ERR_ALPN|ERR_INVALID_HTTP_RESPONSE/i;
const TRANSPORT = /wayfarer:[^\n]*(relay|socket|stream|reset|closed|connect|timeout|timed out)/i;
const TRANSPORT_FAILURE = /ERR_EMPTY_RESPONSE|ERR_CONNECTION_CLOSED|ERR_CONNECTION_RESET|ERR_CONNECTION_REFUSED|ERR_TIMED_OUT|ERR_NETWORK_IO_SUSPENDED/i;
const ROUTER = /wayfarer:[^\n]*(not proxied|bad proxy path|GET only)/i;
const WALL = /\b(captcha|recaptcha|are you a robot|verify (that )?you are human|sign in to continue|log in to continue|enable cookies and javascript)\b/i;

const workerText = (e) => (e.workerErrors ?? []).map((w) => w.body).join("\n");
const allText = (e) => [workerText(e), (e.errors ?? []).join("\n"), (e.console ?? []).join("\n")].join("\n");

const RULES = [
  {
    owner: "origin-bound",
    why: "the manifest expects this origin to be refused, and a refusal is the v2 answer",
    when: (a, e) => e.origin.expect === "refusal" || a.check === "refusal",
  },
  {
    owner: "origin-bound",
    why: "the page is a login, CAPTCHA, DRM or WebAuthn wall",
    when: (_a, e) => WALL.test(e.snapshot?.text ?? "") || (e.origin.channels ?? []).includes("origin-bound"),
  },
  {
    owner: "origin-bound",
    why: "the origin answered 200 with an empty stub document: a bot wall, not a page the stack lost",
    when: (a, e) =>
      a.check === "rendered" &&
      e.top?.status === 200 &&
      /html/i.test(e.top?.type ?? "") &&
      (e.top.bytes ?? 0) > 0 &&
      (e.top.bytes ?? 0) < 1024 &&
      (e.snapshot?.text ?? "").trim() === "",
  },
  {
    owner: "routing",
    why: "the worker refused the target or its path",
    when: (_a, e) => ROUTER.test(workerText(e)),
  },
  {
    owner: "engine",
    why: "TLS or HTTP/2 is what failed, which is the engine seam (B4)",
    when: (_a, e) =>
      TLS.test(allText(e)) || (e.failures ?? []).some((f) => TLS_FAILURE.test(f.error)),
  },
  {
    owner: "transport",
    why: "the WTP core reported a stream error, so the relay or the translator failed",
    when: (_a, e) => /waf_(read|write|open|on_bytes|take_output):/.test(workerText(e)),
  },
  {
    owner: "transport",
    why: "the relay or the WTP stream is what failed, not the origin",
    when: (_a, e) =>
      TRANSPORT.test(workerText(e)) || (e.failures ?? []).some((f) => TRANSPORT_FAILURE.test(f.error)),
  },
  {
    owner: "engine",
    why: "no response came back inside the deadline, on a request the worker carried",
    when: (_a, e) => e.timedOut === true,
  },
  {
    owner: "routing",
    why: "a subresource escaped the worker's scope and went to the origin directly",
    when: (_a, e) => (e.requests ?? []).some((r) => r.scope === "origin" || r.scope === "third-party"),
  },
  {
    owner: "environment",
    why: "the page ran and saw the wrong API, user agent or storage",
    when: (a, e) => a.check !== "contained" && (e.origin.channels ?? []).includes("environment"),
  },
];

export function attribute(assertion, evidence) {
  for (const rule of RULES) if (rule.when(assertion, evidence)) return { owner: rule.owner, why: rule.why };
  return null;
}
