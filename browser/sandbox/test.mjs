// Cookie and storage isolation per tab and per site, and the sandbox's own
// survival, in one headless browser.
//
//   node browser/sandbox/test.mjs
//
// What it proves, each against a real origin's log or the browser's own jar:
//
//   cookies   a cookie the page sets reaches the origin that set it and no other
//             site's requests; the browser's jar holds none of it under the
//             harness origin, so the worker's jar is the only holder
//   storage   two tabs on one site do not see each other's session state, and a
//             second site sees neither
//   patching  a page that patches over the sandbox and reverts leaves it working,
//             and loading the sandbox a second time changes nothing
//
// The probe page is served by two real origins (sandbox/origin.mjs), so "another
// site" is two origins and not a string.

import http from "node:http";
import { createRelay } from "../../relay/src/relay.mjs";
import { launchBrowser, openPage, poll } from "../cdp.mjs";
import { startServer } from "../serve.mjs";
import { startOrigins } from "./origin.mjs";

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? "  ok  " : "  FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
};

const relay = createRelay({ allowPorts: null, allowPrivate: true });
const relayServer = http.createServer((req, res) => {
  res.writeHead(200);
  res.end("relay");
});
relayServer.on("upgrade", relay.handleUpgrade);
await new Promise((resolve) => relayServer.listen(0, "127.0.0.1", resolve));
const relayPort = relayServer.address().port;

const [alpha, beta] = await startOrigins();
const harness = await startServer(0);
const harnessBase = `http://127.0.0.1:${harness.port}`;
const subjectOf = (origin) => `${origin.base}/probe.html`;

const browser = await launchBrowser();
console.log(`sandbox isolation — cookies, storage, patching`);
console.log(`  browser  ${browser.exe}`);
console.log(`  alpha    ${alpha.base}`);
console.log(`  beta     ${beta.base}`);
console.log(`  harness  ${harnessBase}\n`);

const shellUrl = (subject) =>
  `${harnessBase}/leak/shell.html?relay=${encodeURIComponent(`ws://127.0.0.1:${relayPort}`)}` +
  `&subject=${encodeURIComponent(subject)}`;

/** Opens the shell and waits for the token it minted, then for the framed page. */
async function open(subject) {
  const page = await openPage(browser, shellUrl(subject));
  await poll(page, "window.__subject && window.__subject.token ? window.__subject.token : null", (v) => typeof v === "string");
  await poll(
    page,
    "(() => { const f = document.querySelector('iframe'); return f && f.contentWindow && f.contentWindow.probe ? true : null; })()",
    (v) => v === true,
    20_000,
  );
  return page;
}

const inFrame = (page, expression) => page.evaluate(expression);

const probe = (page, call) => page.evaluate(`document.querySelector("iframe").contentWindow.probe.${call}`);

try {
  // --- one tab on alpha: the cookie reaches alpha, and only alpha -------------

  const tabA = await open(subjectOf(alpha));

  const documentLoad = alpha.log.find((entry) => entry.path === "/probe.html");
  check("the document request carries no cookie before one is set", documentLoad?.cookie === null, JSON.stringify(documentLoad ?? null));

  await probe(tabA, `setCookie("sid=alpha; Path=/")`);
  const settled = await poll(tabA, `document.querySelector("iframe").contentWindow.probe.cookie()`, (value) => typeof value === "string" && value.includes("sid=alpha"), 10_000).catch(() => "");
  check("document.cookie reads back what the page set", String(settled).includes("sid=alpha"), JSON.stringify(settled));

  await probe(tabA, `text("mark")`);
  const marked = alpha.log.filter((entry) => entry.path === "/mark").pop();
  check("the origin receives the cookie on the next request", /(^|; )sid=alpha(;|$)/.test(marked?.cookie ?? ""), JSON.stringify(marked ?? null));

  // --- a second tab on the same site ----------------------------------------

  const tabA2 = await open(subjectOf(alpha));
  const secondLoad = alpha.log.filter((entry) => entry.path === "/probe.html").pop();
  check("a second tab on the same site is also sent the site's cookie", /sid=alpha/.test(secondLoad?.cookie ?? ""), JSON.stringify(secondLoad ?? null));

  // --- a second site: the cookie never reaches it ---------------------------

  const tabB = await open(subjectOf(beta));
  const betaLoad = beta.log.find((entry) => entry.path === "/probe.html");
  check("another site's document request carries no cookie", !/sid=alpha/.test(betaLoad?.cookie ?? ""), JSON.stringify(betaLoad ?? null));
  const betaCookie = await probe(tabB, "cookie()");
  check("another site's document.cookie is empty", betaCookie === "", JSON.stringify(betaCookie));
  await probe(tabB, `text("mark")`);
  const betaMark = beta.log.filter((entry) => entry.path === "/mark").pop();
  check("another site's request carries no cookie", !/sid=alpha/.test(betaMark?.cookie ?? ""), JSON.stringify(betaMark ?? null));

  // --- the browser's own jar: nothing of the site's, and the instrument works --

  await tabA.evaluate(`document.cookie = "instrument=1; Path=/"`);
  const jar = await tabA.send("Storage.getCookies", {});
  const all = Array.isArray(jar?.cookies) ? jar.cookies : [];
  check("the browser jar sees a cookie the harness itself set", all.some((cookie) => cookie.name === "instrument"), `${all.length} cookie(s)`);
  check(
    "the browser jar holds nothing of the site's credentials",
    !all.some((cookie) => cookie.name === "sid" || String(cookie.domain).includes("localhost")),
    all.map((cookie) => `${cookie.name}@${cookie.domain}`).join(" ") || "none",
  );

  // --- storage: per tab and per site ---------------------------------------

  await probe(tabA, `local().setItem("k", "alpha-tab-1")`);
  await probe(tabA, `session().setItem("s", "alpha-tab-1")`);
  const tab1Local = await probe(tabA2, `local().getItem("k")`);
  const tab1Session = await probe(tabA2, `session().getItem("s")`);
  check("a second tab on the same site does not see the first tab's localStorage", tab1Local === null, JSON.stringify(tab1Local));
  check("a second tab on the same site does not see the first tab's sessionStorage", tab1Session === null, JSON.stringify(tab1Session));
  const betaLocal = await probe(tabB, `local().getItem("k")`);
  check("another site does not see that storage either", betaLocal === null, JSON.stringify(betaLocal));

  await probe(tabA2, `local().setItem("k", "alpha-tab-2")`);
  const ownLocal = await probe(tabA2, `local().getItem("k")`);
  const firstLocal = await probe(tabA, `local().getItem("k")`);
  check("each tab reads its own storage", ownLocal === "alpha-tab-2" && firstLocal === "alpha-tab-1", `${ownLocal} / ${firstLocal}`);

  const shape = await inFrame(
    tabA,
    `(() => { const s = document.querySelector("iframe").contentWindow.probe.local(); return [s.length, s.key(0), JSON.stringify(s)]; })()`,
  );
  check("the storage view still behaves like Storage", Array.isArray(shape) && shape[0] === 1 && shape[1] === "k", JSON.stringify(shape));

  // --- patching survives a page's patch, a revert, and a second load --------

  const survived = await probe(tabA, "survive()");
  const expectedUrl = subjectOf(alpha);
  const faithful = (state) =>
    state && state.url === expectedUrl && state.origin === alpha.base && state.anchor === `${alpha.base}/next/page` && state.base === expectedUrl;
  check("the sandbox answers faithfully before a page touches it", faithful(survived.faithfulBefore), JSON.stringify(survived.faithfulBefore));
  check("a page's own patch takes effect while it is installed", survived.duringPagePatch === "page-patch", JSON.stringify(survived.duringPagePatch));
  check("after the page reverts, the sandbox answers faithfully again", faithful(survived.afterRestore), JSON.stringify(survived.afterRestore));
  check("a second load of the sandbox changes nothing", faithful(survived.afterSecondLoad), JSON.stringify(survived.afterSecondLoad));

  for (const page of [tabA, tabA2, tabB]) page.close();
} finally {
  const outcome = await browser.close();
  if (!outcome.removed) check("the browser profile was removed", false, outcome.profile);
  await new Promise((resolve) => relayServer.close(resolve));
  await new Promise((resolve) => harness.server.close(resolve));
  for (const origin of [alpha, beta]) await new Promise((resolve) => origin.server.close(resolve));
}

const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length > 0) {
  console.log("FAILED");
  for (const result of failed) console.log(`  ${result.name}${result.detail ? ` — ${result.detail}` : ""}`);
  process.exit(1);
}
console.log("PASS — cookies reach their own site, storage is per tab and site, patching survives");
