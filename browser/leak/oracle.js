// The verdict over what a page read about itself.
//
// `leak/corpus.js` reads surfaces from inside a document, twice — once in the
// first chunks of the response and once behind the padding that carries a
// document past the worker's 2 MiB buffer — and this file decides what those
// readings mean, and it is the only place that decides. Two questions per case:
//
//   secrets   — does the value carry a string only the harvester has: the proxy
//               origin, the shell's URL, the `/sw/<token>/` prefix, or the token?
//   faithful  — is it what the same surface says when the same page is loaded
//               straight from its origin, with no proxy in the way?
//
// A page the proxy is carrying must answer "no" to the first and "yes" to the
// second: it may not see the harvester at all, and it must still see the origin
// it believes it is on. A case that breaks either is a failure that names the
// surface, the value read and the case that read it.
//
// Two expectations, because the tree is not one tree yet:
//
//   clean    the claim. Every surface is silent about the harvester and reports
//            its origin. This is the gate the sandbox has to pass, and it is the
//            one that runs once patched APIs exist.
//   exposed  the instrument check. There is no sandbox in the shell yet, so every
//            surface must *show* the harvester today — a case that comes back
//            clean has not looked at its surface, and the run says so. This is
//            what runs in CI while the claim cannot.

const SECRETS = ["proxyOrigin", "shellUrl", "prefix", "token"];

// The two places in one document the corpus is loaded, and the reason a surface
// is owed a reading at each: `early` is in the first chunks of the response,
// `late` is behind the padding that carries a document past the worker's
// BODY_CAP, where it is streamed rather than held whole. A large document is the
// shape a real site has, and a surface that only answers in the first chunk has
// not been tested on one.
export const PHASES = ["early", "late"];

// The contract between the two sides, and the reason a case cannot be quietly
// dropped: a corpus that stops reading a surface leaves a required id missing,
// which is a failure rather than one fewer row. `leak/corpus.js` builds the case
// with the same id and surface, so the two lists must stay in step.
const SURFACES = [
  { id: "location.href", surface: "Location.href" },
  { id: "location.origin", surface: "Location.origin" },
  // Both ends are http:, so this field is the same string on either side and
  // cannot be evidence of a leak either way. It stays because a sandbox that
  // changed it would be lying about the origin.
  { id: "location.protocol", surface: "Location.protocol", sameBothSides: true },
  { id: "location.host", surface: "Location.host" },
  { id: "location.hostname", surface: "Location.hostname" },
  { id: "location.port", surface: "Location.port" },
  { id: "location.pathname", surface: "Location.pathname" },
  { id: "location.search", surface: "Location.search" },
  { id: "location.hash", surface: "Location.hash" },
  { id: "location.ancestorOrigins", surface: "Location.ancestorOrigins" },
  { id: "window.origin", surface: "Window.origin" },
  { id: "document.URL", surface: "Document.URL" },
  { id: "document.documentURI", surface: "Document.documentURI" },
  { id: "document.location.href", surface: "Document.location.href" },
  { id: "document.baseURI", surface: "Node.baseURI" },
  { id: "document.referrer", surface: "Document.referrer" },
  { id: "base.href", surface: "<base href>, resolved" },
  { id: "anchor.href", surface: "HTMLAnchorElement.href, resolved" },
  { id: "form.action", surface: "HTMLFormElement.action, resolved" },
  { id: "input.formAction", surface: "HTMLInputElement.formAction, resolved" },
  { id: "stylesheet.href", surface: "CSSStyleSheet.href" },
  { id: "stylesheet.ownerDocument.URL", surface: "StyleSheet.ownerNode.ownerDocument.URL" },
  { id: "error.stack", surface: "Error.stack, synchronous" },
  { id: "error.stack.async", surface: "Error.stack, async frame" },
  { id: "import.meta.url", surface: "import.meta.url" },
  { id: "worker.location.href", surface: "WorkerGlobalScope.location.href" },
  { id: "worker.location.origin", surface: "WorkerGlobalScope.location.origin" },
  { id: "fetch.response.url", surface: "Response.url, resolved" },
  { id: "fetch.rejection", surface: "fetch rejection: text and stack" },
  { id: "performance.resource", surface: "PerformanceResourceTiming.name" },
  { id: "performance.navigation", surface: "PerformanceNavigationTiming.name" },
  { id: "postMessage.page.origin", surface: "MessageEvent.origin, seen by the page" },
  // The parent's view exists only while the page is framed, so it has nothing to
  // compare against in a direct load and only the secret scan applies.
  { id: "postMessage.parent.origin", surface: "MessageEvent.origin, seen by the parent", noBaseline: true },
];

/** Every surface, at every position: the phase is part of the case's identity. */
export const REQUIRED = PHASES.flatMap((phase) =>
  SURFACES.map((surface) => ({ ...surface, phase, base: surface.id, id: `${phase}:${surface.id}` })),
);

/** Which harvester strings a value carries, by name. */
export function secretsIn(value, secrets) {
  if (typeof value !== "string" || value.length === 0) return [];
  const hits = [];
  for (const name of SECRETS) {
    const secret = secrets[name];
    if (typeof secret === "string" && secret.length > 0 && value.includes(secret)) hits.push({ name, secret });
  }
  return hits;
}

/**
 * One row per required case: what was read, what a direct load reads, what each
 * says about the harvester.
 */
export function rows(readings, baseline, secrets) {
  const seen = new Map();
  for (const reading of readings) if (reading && typeof reading.id === "string") seen.set(reading.id, reading);
  const direct = new Map();
  for (const reading of baseline ?? []) if (reading && typeof reading.id === "string") direct.set(reading.id, reading);
  return REQUIRED.map((required) => {
    const reading = seen.get(required.id);
    const value = reading ? (reading.value ?? null) : null;
    const against = required.noBaseline ? undefined : direct.get(required.id);
    return {
      ...required,
      read: Boolean(reading),
      value,
      direct: against ? (against.value ?? null) : null,
      secrets: secretsIn(value, secrets),
      faithful: against === undefined ? null : value === (against.value ?? null),
    };
  });
}

/**
 * The verdict. `expectation` is "clean" or "exposed"; the failures are the
 * assertion, so an empty list is the only pass either mode can give.
 */
export function judge({ readings, baseline = null, secrets, expectation }) {
  const table = rows(readings, baseline, secrets);
  const failures = [];
  for (const row of table) {
    if (!row.read) {
      failures.push({ kind: "unread", row });
      continue;
    }
    if (expectation === "clean") {
      if (row.secrets.length > 0) failures.push({ kind: "leak", row });
      else if (row.faithful === false) failures.push({ kind: "off-origin", row });
    } else if (!row.sameBothSides && row.secrets.length === 0 && row.faithful !== false) {
      // Neither the harvester nor a disagreement with the direct load: this case
      // is not observing the surface it claims to observe.
      failures.push({ kind: "blind", row });
    }
  }
  return { table, failures };
}

function clip(value, max = 240) {
  const text = value === null || value === undefined ? "null" : String(value).replace(/\n/g, " ⏎ ");
  return text.length > max ? `${text.slice(0, max)}… (${text.length} chars)` : text;
}

/** The failure block: the surface, the value observed, and the case that read it. */
export function describe(failure) {
  const { row } = failure;
  const head = `  ${row.surface}  — case "${row.base ?? row.id}"${row.phase ? `, ${row.phase}` : ""}`;
  if (failure.kind === "unread") return `NOT READ\n${head}\n  the corpus never reported this case, so nothing looked at this surface`;
  if (failure.kind === "blind")
    return `NOT LOOKED AT\n${head}\n  observed: ${clip(row.value)}\n  no harvester string and no disagreement with a direct load: this case is not reading its surface`;
  if (failure.kind === "leak")
    return (
      `LEAK\n${head}\n  observed: ${clip(row.value)}` +
      `\n  the page can read ${row.secrets.map((hit) => `${hit.name} (${hit.secret})`).join(", ")}`
    );
  return `OFF-ORIGIN\n${head}\n  observed: ${clip(row.value)}\n  a direct load of the same page reads: ${clip(row.direct)}`;
}

/** How one pass reads in the log, before its verdict is applied. */
export function summarize({ table, failures }, expectation) {
  const leaks = table.filter((row) => row.secrets.length > 0).length;
  const offOrigin = table.filter((row) => row.secrets.length === 0 && row.faithful === false).length;
  const silent = table.filter((row) => row.read && row.secrets.length === 0 && row.faithful !== false).length;
  return (
    `${table.length} cases, ${leaks} naming the harvester, ${offOrigin} off-origin, ` +
    `${silent} silent, ${failures.length} failing (${expectation})`
  );
}
