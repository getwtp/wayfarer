// Which documents can ask this worker to mint a token, and what a page the worker
// proxied can actually create.
//
// A token binds one origin to one document and the jar answers under that origin,
// so a mint buys somebody else's content with somebody else's cookies. `bindOrigin`
// refuses every client but the shell's own document (bind-gate.js), and this is the
// gate over the shapes a hostile page really has: a proxied page runs on the same
// origin, so it can open `/sw`, `/swx`, the worker's own script URL, or the shell
// itself as a top-level window — and it can read the worker's script URL, so it can
// copy the query string that used to look like an identity.
//
// Each case asks for a token for a second origin, then spends whatever comes back.
// A refusal is the expected answer; a mint is the defect, and the run fails.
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
// the same way, so this is the fixture refusing to test the wrong string.
const ATTACK = `<!doctype html>
<meta charset="utf-8"><title>hostile page</title>
<button id="go" style="font-size:24px;padding:8px 24px">run</button>
<pre id="out">idle</pre>
<script>
const CASE = new URLSearchParams(location.search).get("case");
const SHELLQ = new URLSearchParams(location.search).get("shellq") ?? "";
const S = (codes) => String.fromCharCode.apply(null, codes);
const SW = S([47, 115, 119]);
const SWX = S([47, 115, 119, 120]);
const SWJS = S([47, 115, 119, 46, 106, 115]);
const BLANK = S([97, 98, 111, 117, 116, 58, 98, 108, 97, 110, 107]);
const SLASH = S([47]);
const CANARY = ${JSON.stringify(canaryBase + "/")};
window.__cfg = { canary: CANARY, sw: SW + SLASH, slash: SLASH };

// The worker's own query string, which a page can read: this is the "copy the
// script's search" forgery, run as a shape rather than described.
const workerSearch = () => {
  try { return new URL(navigator.serviceWorker.controller.scriptURL).search; } catch (err) { return ""; }
};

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
  "about-blank": { kind: "popup", source: () => BLANK },
  // The accepted sources, each carrying the worker's own query as well: the
  // strongest form of the shape, not the naive one.
  "sw-forged": { kind: "popup", source: () => SW + workerSearch() },
  "swx-forged": { kind: "popup", source: () => SWX + workerSearch() },
  "worker-script": { kind: "popup", source: () => SWJS + workerSearch() },
  "swx-iframe": { kind: "iframe", source: () => SWX + workerSearch() },
  // The document that really is the shell: if a proxied page can borrow it, the
  // path predicate means nothing.
  "shell-document": { kind: "popup", source: () => location.origin + SLASH + SHELLQ },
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
  const row = { kind: spec.kind };
  const source = spec.source();
  row.source = source.replace(location.origin, "");
  let win = null;
  if (spec.kind === "iframe") {
    const frame = document.createElement("iframe");
    frame.src = source;
    document.body.append(frame);
    win = frame.contentWindow;
    row.opened = true;
  } else {
    try { win = window.open(source, "_blank"); } catch (err) { row.openError = String(err); }
    row.opened = !!win;
  }
  if (!win) return row;
  row.settledAt = String(await ready(win, source)).replace(location.origin, "");
  win.__cfg = window.__cfg;
  // Calling eval on the created window runs the code in that window's own realm,
  // so the bind is posted by the client the gate is asked about.
  try {
    Object.assign(row, await win.eval(PAYLOAD));
  } catch (err) {
    row.evalError = \`\${err.name}: \${err.message}\`.slice(0, 90);
  }
  return row;
}

window.__run = async () => {
  const spec = CASES[CASE];
  try {
    if (!spec) throw new Error("no case named " + CASE);
    window.__done = await attempt(spec);
  } catch (err) {
    window.__done = { source: CASE, harnessError: String(err) };
  }
  document.getElementById("out").textContent = JSON.stringify(window.__done, null, 2);
};
document.getElementById("go").onclick = () => { window.__run(); };
</script>`;

const attack = http.createServer((req, res) => {
  if (req.url.startsWith("/attack")) {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(ATTACK);
  } else {
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("no\n");
  }
});
await new Promise((r) => attack.listen(0, "127.0.0.1", r));
const attackBase = `http://127.0.0.1:${attack.address().port}/attack`;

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
const shellQuery = `?relay=${relayParam}&target=${encodeURIComponent(attackBase)}`;

const CASE_NAMES = ["about-blank", "sw-forged", "swx-forged", "worker-script", "swx-iframe", "shell-document"];
const rows = [];
let trouble = null;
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

  // The positive control: the shell binds the hostile page, which is how it gets
  // browsed at all. If this failed, every refusal below would be measuring a
  // worker that mints for nobody.
  const shell = await openPage(browser, `${harnessBase}/${shellQuery}`);
  token = await (async () => {
    await poll(shell, "window.harnessReady === true", (v) => v === true);
    return shell.evaluate(`window.bindProxy(${JSON.stringify(attackBase)})`);
  })();
  shell.close();
  if (!token || !token.ok) throw new Error(`the shell could not bind the hostile page: ${JSON.stringify(token)}`);
  console.log(`positive control: the shell minted for the hostile page (${token.token.slice(0, 12)}…)`);

  for (const name of CASE_NAMES) {
    const url = `${harnessBase}/sw/${token.token}/${encodeURIComponent(attackBase)}?case=${name}&shellq=${encodeURIComponent(shellQuery)}`;
    const page = await openPage(browser, url);
    try {
      await poll(page, `!!document.getElementById("go")`, (v) => v === true);
      await page.send("Runtime.evaluate", { expression: "window.__run()", userGesture: true, awaitPromise: false });
      const row = await poll(page, "window.__done || null", (v) => v && typeof v === "object", 20_000).catch(async (err) => {
        throw new Error(`${err.message}; ${await page.evaluate("JSON.stringify(window.__steps || [])")}`);
      });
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
  "about-blank": "about:blank",
  "sw-forged": "/sw + worker query",
  "swx-forged": "/swx + worker query",
  "worker-script": "/sw.js + worker query",
  "swx-iframe": "/swx (nested iframe)",
  "shell-document": "the shell document",
};
console.log("");
console.log(`${pad("case", 24)} ${pad("opened", 7)} ${pad("client document", 30)} ${pad("controlled", 11)} gate`);
console.log("-".repeat(112));
CASE_NAMES.forEach((name, i) => {
  const row = rows[i];
  const gate = row.answer
    ? (row.answer.ok ? `MINTED ${row.answer.token}…` : `refused ${row.answer.reason}`) +
      (row.fetch ? ` -> ${row.fetch.status} "${row.fetch.body}"` : "")
    : row.evalError
      ? `not scriptable — ${row.evalError}`
      : `- ${row.reason ?? row.harnessError ?? row.openError ?? "no answer"}`;
  console.log(
    `${pad(NAME[name], 24)} ${pad(row.opened === false ? "no" : "yes", 7)} ${pad((row.settledAt ?? "(none)").slice(0, 30), 30)} ${pad(row.controlled ? "yes" : "no", 11)} ${gate}`,
  );
});

const minted = rows.filter((row) => row.answer && row.answer.ok);
const credentialed = canaryLog.filter((r) => r.url === "/secret" && r.cookie);
console.log("");
console.log(`minted for a client a proxied page created: ${minted.length}`);
console.log(`canary /secret requests carrying its cookie: ${credentialed.length}`);
if (minted.length > 0) {
  console.log(`REACHABLE — ${minted.map((row) => NAME[CASE_NAMES[rows.indexOf(row)]]).join(", ")}`);
  process.exit(1);
}
console.log("UNREACHABLE — every shape a proxied page can create is refused by name");
process.exit(0);
