// Cookie and storage isolation per tab and per site, and the sandbox's own
// survival, in one headless browser.
//
//   node browser/sandbox/test.mjs
//   node browser/sandbox/test.mjs --sizes=0,2162688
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
// Every one of those runs at every size, because size is what chooses the path a
// document takes through the worker: a body is held whole while it fits in 2 MiB
// — the cap is inclusive — and streams once it is still unfinished when a read
// takes it past the cap. That is a read away from the cap, not a byte: 2 MiB + 1
// is still held whole (measured), and 2 MiB + 64 KiB streams. Until #162 the tag
// was spliced into the held body only. A cookie assertion that has only ever run
// in a small document says nothing about the shape a real site has, and the
// probe's own markup sits behind the padding, so nothing it reads is in the first
// chunk.
//
// The probe page is served by two real origins (sandbox/origin.mjs), so "another
// site" is two origins and not a string. Each size gets a fresh pair, because the
// worker's cookie jar outlives a page and a cookie from one size's site would
// otherwise show up in the next.

import http from "node:http";
import { createRelay } from "../../relay/src/relay.mjs";
import { launchBrowser, openPage, poll } from "../cdp.mjs";
import { startServer } from "../serve.mjs";
import { pageFor, startOrigins } from "./origin.mjs";

const flag = (name, fallback) => {
  const inline = process.argv.find((arg) => arg.startsWith(`${name}=`));
  if (inline) return inline.slice(name.length + 1);
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : fallback;
};

// The worker's own limit, restated only to label a size in the log.
const BODY_CAP = 2 * 1024 * 1024;
// 0 is the small document this suite grew up on; 2 MiB + 64 KiB is the same probe
// past the buffer, where the worker streams it instead.
const SIZES = flag("--sizes", "0,2162688")
  .split(",")
  .map((entry) => Number(entry.trim()))
  .filter((size) => Number.isFinite(size) && size >= 0);
if (SIZES.length === 0) {
  console.error("--sizes takes a comma-separated list of document sizes in bytes");
  process.exit(2);
}

const results = [];
let label = "";
const check = (name, ok, detail = "") => {
  const titled = label ? `${label}: ${name}` : name;
  results.push({ name: titled, ok: Boolean(ok), detail });
  console.log(`${ok ? "  ok  " : "  FAIL"}  ${titled}${detail ? `  — ${detail}` : ""}`);
};

const relay = createRelay({ allowPorts: null, allowPrivate: true });
const relayServer = http.createServer((req, res) => {
  res.writeHead(200);
  res.end("relay");
});
relayServer.on("upgrade", relay.handleUpgrade);
await new Promise((resolve) => relayServer.listen(0, "127.0.0.1", resolve));
const relayPort = relayServer.address().port;

const harness = await startServer(0);
const harnessBase = `http://127.0.0.1:${harness.port}`;

const browser = await launchBrowser();
console.log(`sandbox isolation — cookies, storage, patching, at ${SIZES.join(", ")} bytes`);
console.log(`  browser  ${browser.exe}`);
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

/**
 * Which path the worker took, read from its own behaviour: the held-whole path
 * re-states `content-length`, the streamed one drops it. Without this a "large"
 * size that the worker happened to hold would pass every check below while
 * saying nothing about a streamed document.
 */
async function pathOf(page) {
  // The framed URL, not the site's: it is the harness origin's own, so the
  // response is readable and the request goes through the worker like any other.
  const seen = await page.evaluate(`(async () => {
    const response = await fetch(window.__subject.frame).catch(() => null);
    return response ? { contentLength: response.headers.get("content-length"), bytes: (await response.text()).length } : null;
  })()`);
  return seen ? { streamed: seen.contentLength === null, bytes: seen.bytes } : null;
}

async function isolate(size) {
  const [alpha, beta] = await startOrigins();
  const subjectOf = (origin) => `${origin.base}/probe.html?size=${size}`;
  label = `${size} bytes`;
  console.log(`--- ${size} bytes${size > BODY_CAP ? ", past BODY_CAP — streamed" : ", held whole"}`);
  try {
    // --- one tab on alpha: the cookie reaches alpha, and only alpha -----------

    const tabA = await open(subjectOf(alpha));

    const documentLoad = alpha.log.find((entry) => entry.path === "/probe.html");
    check("the document request carries no cookie before one is set", documentLoad?.cookie === null, JSON.stringify(documentLoad ?? null));

    const served = pageFor(alpha.name, size).length;
    const path = await pathOf(tabA);
    check(
      "the page took the path its size demands",
      path !== null && path.streamed === size > BODY_CAP,
      `${served} bytes served, ${path === null ? "no response" : `${path.streamed ? "streamed" : "held whole"}, ${path.bytes} received`}`,
    );

    await probe(tabA, `setCookie("sid=alpha; Path=/")`);
    const settled = await poll(
      tabA,
      `document.querySelector("iframe").contentWindow.probe.cookie()`,
      (value) => typeof value === "string" && value.includes("sid=alpha"),
      10_000,
    ).catch(() => "");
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

    // --- the browser's own jar: nothing of the site's, and the instrument works -----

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
    label = "";
    for (const origin of [alpha, beta]) await new Promise((resolve) => origin.server.close(resolve));
  }
}

try {
  for (const size of SIZES) await isolate(size);
} finally {
  const outcome = await browser.close();
  if (!outcome.removed) check("the browser profile was removed", false, outcome.profile);
  await new Promise((resolve) => relayServer.close(resolve));
  await new Promise((resolve) => harness.server.close(resolve));
}

const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length > 0) {
  console.log("FAILED");
  for (const result of failed) console.log(`  ${result.name}${result.detail ? ` — ${result.detail}` : ""}`);
  process.exit(1);
}
console.log(`PASS — cookies reach their own site, storage is per tab and site, patching survives, at ${SIZES.join(", ")} bytes`);
