// What a page can learn about where it is, read from inside the page.
//
// This file is served by the *origin*, not by the shell, so every URL it leaves
// relative is resolved inside whatever the document is under — the same path a
// real page's own script takes, and the path a leak would travel. `run()` reads
// every surface, then hands the readings to whoever is watching: the parent frame
// when the page is framed (the shell), and `window.__leak` either way.
//
// Nothing here decides whether a value is a leak. That is `oracle.js`, in Node,
// where the harvester's own strings live — this file does not know them, so a
// corpus that is asked to look cannot also be asked to like the answer.
//
// This file is loaded twice in one document, `?phase=early` and `?phase=late`,
// at two places in `page.html`. Everything it reads is prefixed with its phase,
// because a large document is streamed by the worker and a surface that only
// answers in the first chunk has not been tested on one.

const PHASE = new URL(import.meta.url).searchParams.get("phase") ?? "";

const cases = [];

function read(id, run) {
  cases.push({ id: PHASE ? `${PHASE}:${id}` : id, run });
}

// --- Location: every field, plus the ancestor forms ------------------------

read("location.href", () => location.href);
read("location.origin", () => location.origin);
read("location.protocol", () => location.protocol);
read("location.host", () => location.host);
read("location.hostname", () => location.hostname);
read("location.port", () => location.port);
read("location.pathname", () => location.pathname);
read("location.search", () => location.search);
read("location.hash", () => location.hash);
read("location.ancestorOrigins", () => Array.from(location.ancestorOrigins ?? []).join(","));

// --- the document's own idea of itself ------------------------------------

read("window.origin", () => window.origin);
read("document.URL", () => document.URL);
read("document.documentURI", () => document.documentURI);
read("document.location.href", () => document.location.href);
read("document.baseURI", () => document.baseURI);
read("document.referrer", () => document.referrer);

// --- relative URLs, resolved: <base>, an anchor, a form, a submit button ---

// The markup this phase's script was placed next to, so a case can read an
// element the document already held instead of one made here.
const markupForm = () => (PHASE ? document.getElementById(PHASE) : null);

read("base.href", () => {
  const base = document.createElement("base");
  base.href = "sub/";
  document.head.append(base);
  try {
    return document.baseURI;
  } finally {
    base.remove();
  }
});
read("anchor.href", () => {
  const marked = markupForm()?.querySelector("a");
  if (marked) return marked.href;
  const anchor = document.createElement("a");
  anchor.setAttribute("href", "next/page");
  return anchor.href;
});
// The form and the button this phase's own markup carried, not two elements made
// here: a resolved URL read off an element the document already held is the one
// a position can move, because the worker met those bytes at a different place
// in the response. Without the markup — an unphased load — they are made here.
read("form.action", () => {
  const form = markupForm();
  if (form) return form.action;
  const made = document.createElement("form");
  made.setAttribute("action", "form-target");
  return made.action;
});
read("input.formAction", () => {
  const form = markupForm();
  if (form) return form.querySelector("input")?.formAction ?? null;
  const made = document.createElement("input");
  made.setAttribute("formaction", "form-target");
  return made.formAction;
});

// --- CSSOM ----------------------------------------------------------------
// The last stylesheet is the one behind the padding, the first the one in front
// of it, so each phase reads the sheet it brought rather than whichever the
// browser happens to list first.
const phaseSheet = () => {
  const sheets = document.styleSheets;
  return PHASE === "late" ? sheets[sheets.length - 1] : sheets[0];
};
read("stylesheet.href", () => phaseSheet()?.href ?? null);
read("stylesheet.ownerDocument.URL", () => phaseSheet()?.ownerNode?.ownerDocument?.URL ?? null);

// --- stacks and module identity -------------------------------------------

read("error.stack", () => {
  try {
    throw new Error("leak-probe");
  } catch (err) {
    return err.stack;
  }
});
read("error.stack.async", async () => {
  const deep = async () => {
    await null;
    throw new Error("leak-probe-async");
  };
  try {
    await deep();
  } catch (err) {
    return err.stack;
  }
});
read("import.meta.url", () => import.meta.url);

// --- a worker's own global -------------------------------------------------

let worker = null;
function readWorker() {
  worker ??= new Promise((resolve, reject) => {
    const started = new Worker(new URL("worker.js", import.meta.url));
    const timer = setTimeout(() => {
      started.terminate();
      reject(new Error("the worker never answered"));
    }, 5000);
    started.onmessage = (event) => {
      clearTimeout(timer);
      started.terminate();
      resolve(event.data);
    };
    started.onerror = (event) => {
      clearTimeout(timer);
      started.terminate();
      reject(new Error(`the worker failed: ${event.message}`));
    };
  });
  return worker;
}
read("worker.location.href", async () => (await readWorker()).href);
read("worker.location.origin", async () => (await readWorker()).origin);

// --- fetch: what a resolved or a rejected request is called ---------------

read("fetch.response.url", async () => (await fetch("api")).url);
read("fetch.rejection", async () => {
  try {
    // A port nothing listens on, so this rejects rather than answers: the error
    // and its stack are the surface.
    await fetch("http://127.0.0.1:1/leak-probe");
    return "fetch resolved, so nothing was thrown to read";
  } catch (err) {
    return `${err.name}: ${err.message}\n${err.stack}`;
  }
});

// --- what the page's own timings are named --------------------------------

read("performance.resource", () =>
  performance
    .getEntriesByType("resource")
    .map((entry) => entry.name)
    .sort()
    .join("\n"),
);
read("performance.navigation", () => performance.getEntriesByType("navigation")[0]?.name ?? null);

// --- postMessage, from both sides -----------------------------------------

// Unframed, the page is its own peer: a direct load has no parent to ask.
addEventListener("message", (event) => {
  if (event.data?.type === "ping" && window.parent === window) event.source?.postMessage({ type: "pong" }, "*");
});

read("postMessage.page.origin", () => {
  const peer = window.parent === window ? window : window.parent;
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve("timeout: no reply"), 4000);
    const onPong = (event) => {
      if (event.data?.type !== "pong") return;
      removeEventListener("message", onPong);
      clearTimeout(timer);
      resolve(event.origin);
    };
    addEventListener("message", onPong);
    peer.postMessage({ type: "ping" }, "*");
  });
});

/** Reads every case, in order: later cases read what earlier ones caused. */
export async function collect() {
  const readings = [];
  for (const item of cases) {
    let value = null;
    try {
      value = await item.run();
    } catch (err) {
      value = `threw ${err?.name ?? "Error"}: ${err?.message ?? ""}`;
    }
    readings.push({ id: item.id, value: value === null || value === undefined ? null : String(value) });
  }
  return readings;
}

export async function run() {
  const readings = await collect();
  const report = { type: "leak-report", phase: PHASE, cases: readings };
  // Two phases report into one document, so the report is appended rather than
  // assigned: whichever phase finished last would otherwise be the only one the
  // runner ever saw.
  const reports = (window.__leakReports ??= []);
  reports.push(report);
  window.__leak = { reports };
  if (window.parent !== window) window.parent.postMessage(report, "*");
  return report;
}

// The phases take turns. Position in the document is what is under test, and
// taking a turn does not move a probe; but Resource Timing is one list that
// grows, so two phases reading it at once would each see a different subset in
// an order that is a coin flip — and the direct load's list would differ from
// the proxied one for a reason that has nothing to do with the proxy. The phase
// before this one in the document finishes first, and only then does this one
// start reading.
const TURN = window.__leakTurn ?? Promise.resolve();
window.__leakTurn = PHASE && PHASE !== "early" ? TURN.then(run) : run();
