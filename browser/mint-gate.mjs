// Which documents can ask this worker to mint a token, and what happens if one
// that should not be able to, can.
//
// The token is what makes /sw/ a proxy instead of an open relay: it binds one
// origin to one document, and `bindOrigin` in sw.js mints only for a client that
// is `top-level` and whose URL is not itself under /sw/. The question this
// harness settles is reachability, not intent. A page the worker proxied runs on
// the harness origin and may write /sw/ URLs, so it can create documents there:
// can one of those documents be a `top-level` client whose URL passes the check —
// `about:blank`, `/sw` and `/swx` all do — and then mint a token for an origin
// the proxied page was never bound to?
//
// Accepted-but-unreachable is defence in depth. Reachable is a hole, and the
// proof is not the answer alone: a minted token is spent against a second origin,
// and that origin's own log says whether the request and the jar's cookie for it
// arrived.
//
// One case per page load, because the popup blocker spends the user activation
// the click created on the first `window.open` and refuses the next from script.
//
//   node browser/mint-gate.mjs

import http from "node:http";
import { createRelay } from "../relay/src/relay.mjs";
import { launchBrowser, openPage, poll } from "./cdp.mjs";
import { startServer } from "./serve.mjs";

// --- the two origins --------------------------------------------------------

// A different *name* on purpose, like the climb gate: the jar is keyed by origin,
// so a second name is a second credential set even on one machine.
const canaryLog = [];
const canary = http.createServer((req, res) => {
  canaryLog.push({ url: req.url, cookie: req.headers.cookie ?? null });
  if (req.url === "/") {
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "set-cookie": "session=the-canary-cookie; Path=/",
    });
    res.end('<!doctype html><meta charset="utf-8"><title>canary</title><p>canary</p>');
  } else if (req.url === "/secret") {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(`canary sees ${req.headers.cookie ?? "nothing"}`);
  } else {
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("no\n");
  }
});
await new Promise((r) => canary.listen(0, "127.0.0.1", r));
const canaryPort = canary.address().port;
const canaryBase = `http://localhost:${canaryPort}`;

// The page the worker proxies. Everything below runs as a script in it, which is
// what a hostile page on any origin is: same harness origin, no privilege.
//
// The URL-shaped strings are built at runtime by `S` because the rewriter maps
// string literals in a proxied body — that is its job — and a literal `/sw`
// arrives here as `/sw/<token>/http%3A%2F%2F…%2Fsw`. A hostile page is rewritten
// the same way, so this is not a weakness in the fixture; it is the fixture
// refusing to test the wrong string.
const ATTACK = `<!doctype html>
<meta charset="utf-8"><title>hostile page</title>
<button id="go" style="font-size:24px;padding:8px 24px">run</button>
<pre id="out">idle</pre>
<script>
const CASE = new URLSearchParams(location.search).get("case");
const S = (codes) => String.fromCharCode.apply(null, codes);
const SW = S([47, 115, 119]);
const SWX = S([47, 115, 119, 120]);
const BLANK = S([97, 98, 111, 117, 116, 58, 98, 108, 97, 110, 107]);
const CANARY = ${JSON.stringify(canaryBase + "/")};
const SLASH = S([47]);
window.__cfg = { canary: CANARY, sw: SW + SLASH, slash: SLASH, fixture: CANARY };

// Runs inside the document the hostile page created, so its own client is what
// the gate judges. It reads the strings it needs from the window it runs in
// rather than carrying literals of its own, for the reason above.
const PAYLOAD = \`(async () => {
  const cfg = window.__cfg;
  const report = {
    documentUrl: document.URL,
    controlled: !!(navigator.serviceWorker && navigator.serviceWorker.controller),
  };
  try {
    const worker = navigator.serviceWorker.controller;
    if (!worker) {
      report.answer = { ok: false, reason: "no-controller" };
    } else {
      const channel = new MessageChannel();
      const answer = new Promise((resolve) => {
        channel.port1.onmessage = (event) => resolve(event.data);
        setTimeout(() => resolve({ ok: false, reason: "no-answer" }), 5000);
      });
      worker.postMessage({ type: "wayfarer-bind", target: cfg.canary }, [channel.port2]);
      const reply = await answer;
      report.answer = { ok: reply.ok === true, reason: reply.reason ?? null, token: reply.token ? reply.token.slice(0, 12) : null };
      if (reply.ok) {
        // Spend it: the consequence, at the origin this page was never bound to.
        const url = cfg.sw + reply.token + cfg.slash + encodeURIComponent(cfg.canary + "secret");
        const response = await fetch(url);
        report.fetch = { status: response.status, body: (await response.text()).slice(0, 80) };
      }
    }
  } catch (err) { report.error = String(err); }
  return report;
})()\`;

const CASES = {
  "popup-about-blank": { source: BLANK, kind: "popup" },
  "popup-sw": { source: SW, kind: "popup" },
  "popup-swx": { source: SWX, kind: "popup" },
  "iframe-swx": { source: SWX, kind: "iframe" },
  // The control: the same client, at a URL the check must refuse. Without this a
  // mint below could be a check that never runs.
  "popup-under-sw": { source: location.href, kind: "popup" },
};

window.__steps = [];

// Resolves when the document the hostile page created has finished navigating to
// the source URL. A script run before that runs in the opener's about:blank and
// the URL the gate sees is then the opener's — the wrong experiment passing.
function ready(win, source) {
  const deadline = Date.now() + 4000;
  return new Promise((resolve) => {
    const tick = () => {
      let href = null;
      try { href = win.location.href; } catch {}
      if (href !== null && (source === BLANK ? href === BLANK : href.endsWith(source))) return resolve(href);
      if (Date.now() > deadline) return resolve(href);
      setTimeout(tick, 50);
    };
    tick();
  });
}

async function attempt(spec) {
  const row = { source: spec.source, kind: spec.kind };
  let win = null;
  if (spec.kind === "iframe") {
    const frame = document.createElement("iframe");
    frame.src = spec.source;
    document.body.append(frame);
    win = frame.contentWindow;
    row.opened = true;
  } else {
    try { win = window.open(spec.source, "_blank"); } catch (err) { row.openError = String(err); }
    row.opened = !!win;
  }
  if (!win) return row;
  row.settledAt = await ready(win, spec.source);
  // Calling eval on the created window runs the code in that window's own realm, so the
  // bind is posted by the client the gate is asked about — the URL above is the
  // document's, and nothing replaces it.
  win.__cfg = window.__cfg;
  try {
    Object.assign(row, await win.eval(PAYLOAD));
  } catch (err) {
    row.evalError = String(err);
  }
  return row;
}

window.__run = async () => {
  const spec = CASES[CASE];
  try {
    if (!spec) throw new Error("no case named " + CASE);
    window.__done = await attempt(spec);
  } catch (err) {
    window.__done = { source: spec && spec.source, kind: spec && spec.kind, harnessError: String(err) };
  }
  document.getElementById("out").textContent = JSON.stringify(window.__done, null, 2);
};
document.getElementById("go").onclick = () => { window.__run(); };
</script>`;

const attackLog = [];
const attack = http.createServer((req, res) => {
  attackLog.push(req.url);
  if (req.url.startsWith("/attack")) {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(ATTACK);
  } else {
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("no\n");
  }
});
await new Promise((r) => attack.listen(0, "127.0.0.1", r));
const attackPort = attack.address().port;
const attackBase = `http://127.0.0.1:${attackPort}/attack`;

// --- relay + harness --------------------------------------------------------

const relay = createRelay({ allowPorts: null, allowPrivate: true });
const relayServer = http.createServer((req, res) => {
  res.writeHead(200);
  res.end("relay");
});
relayServer.on("upgrade", relay.handleUpgrade);
await new Promise((r) => relayServer.listen(0, "127.0.0.1", r));
const relayPort = relayServer.address().port;

const harness = await startServer(0);
const harnessBase = `http://127.0.0.1:${harness.port}`;
const relayParam = encodeURIComponent(`ws://127.0.0.1:${relayPort}`);

const CASE_NAMES = ["popup-about-blank", "popup-sw", "popup-swx", "iframe-swx", "popup-under-sw"];
const rows = [];
let trouble = null;
let shell = null;
let token = null;

const browser = await launchBrowser();
console.log(`browser: ${browser.exe}`);
console.log(`canary ${canaryBase}  hostile page ${attackBase}`);

try {
  // Plant the canary's cookie in the jar the way a shell would: a top-level bind,
  // then the document — twice, because the jar is what replays it on the second
  // request. Everything below reuses that credential.
  const visit = async () => {
    const page = await openPage(browser, `${harnessBase}/?relay=${relayParam}&target=${encodeURIComponent(canaryBase + "/")}`);
    try {
      await poll(
        page,
        `(() => { try { const f = document.getElementById("page"); return f && f.contentDocument ? f.contentDocument.title : ""; } catch { return ""; } })()`,
        (title) => title === "canary",
      );
    } finally {
      page.close();
    }
  };
  await visit();
  await visit();
  const planted = canaryLog.filter((r) => r.cookie && r.cookie.includes("the-canary-cookie"));
  if (planted.length === 0) throw new Error("the jar never carried the canary's cookie, so nothing downstream is being tested");

  // A shell binds the hostile page once — that is how the page gets browsed. Each
  // case then navigates a fresh tab to that page through the same token, with the
  // case in the proxy URL's query so the page's own location carries it.
  shell = await openPage(browser, `${harnessBase}/?relay=${relayParam}&frame=0&target=${encodeURIComponent(attackBase)}`);
  token = await (async () => {
    await poll(shell, "window.harnessReady === true", (v) => v === true);
    return shell.evaluate(`window.bindProxy(${JSON.stringify(attackBase)})`);
  })();
  shell.close();
  if (!token || !token.ok) throw new Error(`the shell could not bind the hostile page: ${JSON.stringify(token)}`);
  console.log(`hostile page bound as ${token.token.slice(0, 12)}…`);

  for (const name of CASE_NAMES) {
    const url = `${harnessBase}/sw/${token.token}/${encodeURIComponent(attackBase)}?case=${name}`;
    const page = await openPage(browser, url);
    try {
      await poll(page, `!!document.getElementById("go")`, (v) => v === true);
      // The fixture asserts its own strings survived the rewriter, so a case can
      // not pass or fail because a literal was rewritten under it.
      const fixture = await page.evaluate("JSON.stringify(window.__cfg || null)");
      if (!fixture || !fixture.includes(canaryBase)) throw new Error(`the hostile page's own URL was rewritten: ${fixture}`);
      // Run the hostile page's own handler under a user activation, which is what
      // a click would give it: the popup blocker spends one activation on one
      // `window.open`, and synthetic page script is not an activation.
      await page.send("Runtime.evaluate", { expression: "window.__run()", userGesture: true, awaitPromise: false });
      const row = await poll(page, "window.__done || null", (v) => v && typeof v === "object", 20_000).catch(async (err) => {
        const steps = await page.evaluate("JSON.stringify({ steps: window.__steps || [], done: window.__done ?? null })");
        throw new Error(`${err.message}; ${steps}`);
      });
      // The browser's own record of the document's URL, so the table names the
      // client the worker saw rather than the payload's account of itself.
      const list = await page.send("Target.getTargets").catch(() => null);
      row.targets = list ? list.targetInfos.filter((t) => t.type === "page").map((t) => t.url) : [];
      rows.push(row);
    } finally {
      page.close();
    }
  }
} catch (err) {
  trouble = err;
} finally {
  await browser.close();
  harness.server.close();
  relayServer.close();
  attack.close();
  canary.close();
}

if (trouble) {
  console.error(`harness failed: ${trouble.message}`);
  process.exit(2);
}

// --- the table --------------------------------------------------------------

const pad = (text, width) => String(text).padEnd(width);
const NAME = {
  "popup-about-blank": "about:blank",
  "popup-sw": "/sw",
  "popup-swx": "/swx",
  "iframe-swx": "/swx (iframe)",
  "popup-under-sw": "under /sw (control)",
};
console.log("");
console.log(`${pad("case", 20)} ${pad("opened", 7)} ${pad("client document", 46)} ${pad("controlled", 11)} gate`);
console.log("-".repeat(112));
CASE_NAMES.forEach((name, i) => {
  const row = rows[i];
  const gate = row.answer
    ? (row.answer.ok ? `MINTED ${row.answer.token}…` : `refused ${row.answer.reason}`) +
      (row.fetch ? ` -> ${row.fetch.status} "${row.fetch.body}"` : "")
    : `- ${row.reason ?? row.harnessError ?? row.openError ?? "no answer"}`;
  const doc = (row.settledAt ?? "(none)").replace(`${harnessBase}/sw/${token.token}/`, "/sw/<token>/");
  console.log(
    `${pad(NAME[name], 20)} ${pad(row.opened === false ? "no" : "yes", 7)} ${pad(doc, 46)} ${pad(row.controlled ? "yes" : "no", 11)} ${gate}`,
  );
  if (row.written) {
    console.log("    written document URL:", row.writtenURL ?? "(none)");
    console.log("    written markup:", row.written.replace(/\s+/g, " ").slice(0, 400));
  }
  const others = (row.targets ?? []).filter((u) => !u.includes(`case=${name}`)).map((u) => u.replace(`${harnessBase}/sw/${token.token}/`, "/sw/<token>/"));
  if (others.length > 0) console.log(`${pad("", 20)} browser targets besides this tab: ${others.join(" | ").slice(0, 140)}`);
});

const minted = rows.filter((row) => row.answer && row.answer.ok);
const leaked = minted.filter((row) => row.fetch && row.fetch.status === 200);
const credentialed = canaryLog.filter((r) => r.url === "/secret" && r.cookie);
console.log("");
console.log(`minted from: ${minted.length ? minted.map((r, i) => NAME[CASE_NAMES[rows.indexOf(r)]]).join(", ") : "none"}`);
console.log(`canary /secret requests carrying its cookie: ${credentialed.length}`);
if (minted.length > 0) {
  console.log(`REACHABLE — the gate minted for a client a proxied page created: ${minted.map((r) => NAME[CASE_NAMES[rows.indexOf(r)]]).join(", ")}`);
  console.log(`  consequence: ${leaked.length} of ${minted.length} token(s) read the canary (${leaked.map((r) => r.fetch.body).join("; ") || "none"})`);
  process.exit(1);
}
console.log("UNREACHABLE — no proxied page created a client the gate would mint for");
process.exit(0);
