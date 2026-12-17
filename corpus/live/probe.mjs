// One real origin, measured through the real worker and the real relay.
//
// The probe returns evidence, never verdicts: what the worker answered, what the
// page rendered, every request and whether it went through the prefix, and the
// failures the engine reported. Attribution runs over that afterwards.
//
// A reachable origin is loaded as a document in the harness's frame. An endpoint
// — SSE, a playlist, a binary — is fetched from the harness page instead, where
// the assertions are status, bytes and chunk timing rather than the DOM.

import { PREFIX } from "../../browser/rewrite.js";
import { harnessUrl, settleFrame } from "../harness.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const MAX_TEXT = 300;

export function modeFor(origin) {
  return origin.available === "endpoint" ? "bytes" : "document";
}

function parse(url) {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

function scopeOf(url, target, harnessBase) {
  const parsed = parse(url);
  if (!parsed) return "other";
  if (parsed.pathname.startsWith(PREFIX)) return "worker";
  if (harnessBase && url.startsWith(harnessBase)) return "harness";
  if (parsed.origin === target.origin) return "origin";
  if (parsed.protocol === "data:" || parsed.protocol === "blob:") return "inline";
  return "third-party";
}

const short = (url) => url.split("?")[0].slice(0, 200);

async function record(response, target, harnessBase) {
  const url = response.url();
  let main = false;
  try {
    const frame = response.frame();
    main = Boolean(frame) && frame === frame.page().mainFrame();
  } catch {
    main = false;
  }
  const entry = {
    url: short(url),
    scope: scopeOf(url, target, harnessBase),
    main,
    resourceType: response.request().resourceType(),
    status: response.status(),
    type: (response.headers()["content-type"] ?? "").split(";")[0].trim(),
    bytes: Number(response.headers()["content-length"] ?? 0) || null,
  };
  // The worker's own refusals are text/plain bodies under the prefix, and their
  // wording is the only thing that says which component failed.
  if (entry.scope === "worker" && entry.status >= 400) {
    // Raced: a body that never finishes must not hold the whole run hostage.
    entry.body = await Promise.race([
      response
        .text()
        .then((text) => text.slice(0, MAX_TEXT))
        .catch(() => null),
      sleep(3000).then(() => null),
    ]);
  }
  return entry;
}

export async function probe(browser, origin, ctx) {
  const target = parse(origin.url);
  const evidence = {
    mode: modeFor(origin),
    navigation: "ok",
    origin,
    top: null,
    bytes: null,
    snapshot: null,
    ua: null,
    requests: [],
    failures: [],
    console: [],
    errors: [],
    workerErrors: [],
    elapsedMs: 0,
  };
  const context = await browser.newContext();
  const page = await context.newPage();
  const pending = [];
  const started = Date.now();
  page.on("console", (m) => {
    if (evidence.console.length < 100) evidence.console.push(`${m.type()}: ${m.text()}`);
  });
  page.on("pageerror", (err) => {
    if (evidence.errors.length < 20) evidence.errors.push(`exception: ${err.message}`);
  });
  page.on("requestfailed", (request) => {
    evidence.failures.push({
      url: short(request.url()),
      error: request.failure()?.errorText ?? "failed",
      scope: scopeOf(request.url(), target, ctx.harnessBase),
    });
  });
  page.on("response", (response) => pending.push(record(response, target, ctx.harnessBase)));

  try {
    if (evidence.mode === "bytes") await probeBytes(page, evidence, origin, ctx);
    else await probeDocument(page, evidence, origin, ctx);
  } catch (err) {
    evidence.errors.push(err.message);
  } finally {
    evidence.requests = await Promise.all(pending);
    evidence.elapsedMs = Date.now() - started;
    await context.close().catch(() => {});
  }

  evidence.workerErrors = evidence.requests
    .filter((r) => r.scope === "worker" && r.status >= 400)
    .map((r) => ({ status: r.status, body: r.body ?? "" }));
  evidence.top = documentOf(evidence);
  return evidence;
}

async function probeDocument(page, evidence, origin, ctx) {
  // The harness first, only to register the worker: the page under test is then
  // loaded top-level, because a page that sends X-Frame-Options is still the
  // origin's page and refusing to render it inside our frame would be the
  // harness's fault, not the stack's.
  await page.goto(harnessUrl(ctx.harnessBase, { relay: ctx.relay, frame: false }), {
    waitUntil: "domcontentloaded",
    timeout: ctx.timeout,
  });
  await page
    .waitForFunction(() => window.harnessReady === true, null, { timeout: ctx.timeout })
    .catch((err) => {
      evidence.navigation = "failed";
      evidence.errors.push(`the worker never registered: ${err.message}`);
    });
  if (evidence.navigation === "failed") return;

  const deadline = Date.now() + ctx.timeout;
  const token = await page
    .evaluate((target) => window.bindProxy(target).then((bound) => (bound.ok ? bound.token : null)), origin.url)
    .catch(() => null);
  if (!token) {
    evidence.navigation = "failed";
    evidence.errors.push("the worker refused to bind the origin");
    return;
  }
  try {
    await page.goto(`${ctx.harnessBase}${PREFIX}${token}/${encodeURIComponent(origin.url)}`, {
      waitUntil: "domcontentloaded",
      timeout: ctx.timeout,
    });
  } catch (err) {
    evidence.navigation = "failed";
    evidence.timedOut = /timeout/i.test(err.message);
    evidence.errors.push(err.message);
    return;
  }
  const frame = page.mainFrame();
  evidence.snapshot = await settleFrame(frame, null, deadline);
  evidence.frameUrl = frame.url();
  evidence.ua = await Promise.race([
    frame.evaluate(() => navigator.userAgent).catch(() => null),
    sleep(2000).then(() => null),
  ]);
  // Subresources keep arriving after the load event, and escape is what the
  // containment check is for.
  await sleep(ctx.settleMs);
}

async function probeBytes(page, evidence, origin, ctx) {
  const url = harnessUrl(ctx.harnessBase, { relay: ctx.relay, frame: false });
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: ctx.timeout });
  await page.waitForFunction(() => window.harnessReady === true, null, { timeout: ctx.timeout });
  const token = await page
    .evaluate((target) => window.bindProxy(target).then((bound) => (bound.ok ? bound.token : null)), origin.url)
    .catch(() => null);
  if (!token) {
    evidence.bytes = { status: 0, type: "", count: 0, chunks: 0, firstMs: null, totalMs: 0, aborted: false, sample: "" };
    evidence.errors.push("the worker refused to bind the origin for the byte probe");
    return;
  }
  evidence.bytes = await page.evaluate(readThroughWorker, {
    target: origin.url,
    prefix: `${PREFIX}${token}/`,
    limitMs: Math.min(ctx.timeout, 8000),
    maxBytes: 65_536,
  });
}

// Serialised by Playwright, so it must not close over anything.
async function readThroughWorker({ target, prefix, limitMs, maxBytes }) {
  const started = performance.now();
  const out = { status: 0, type: "", count: 0, chunks: 0, firstMs: null, totalMs: 0, aborted: false, sample: "" };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), limitMs);
  const decoder = new TextDecoder();
  try {
    const response = await fetch(prefix + encodeURIComponent(target), { signal: controller.signal, cache: "no-store" });
    out.status = response.status;
    out.type = (response.headers.get("content-type") ?? "").split(";")[0].trim();
    const reader = response.body?.getReader();
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      if (out.firstMs === null) out.firstMs = performance.now() - started;
      out.chunks++;
      out.count += value.byteLength;
      if (out.sample.length < 256 && /^text\/|json/.test(out.type)) {
        out.sample += decoder.decode(value, { stream: true }).slice(0, 256 - out.sample.length);
      }
      if (out.count >= maxBytes) {
        await reader.cancel();
        break;
      }
    }
  } catch (err) {
    out.aborted = err.name === "AbortError";
    if (!out.aborted) out.error = String(err && err.message);
  } finally {
    clearTimeout(timer);
    out.totalMs = performance.now() - started;
  }
  return out;
}

// The frame's final document: the response behind the URL the frame ended on, so
// a redirect's 302 is not mistaken for the page.
function documentOf(evidence) {
  // Only the main frame's documents: a page can navigate a child frame, and that
  // is not the page.
  const docs = evidence.requests.filter(
    (r) =>
      r.main &&
      r.resourceType === "document" &&
      (r.scope === "worker" || r.scope === "origin" || r.scope === "third-party"),
  );
  if (docs.length === 0) return null;
  const carried = docs.filter((r) => r.scope === "worker");
  // A redirect chain leaves several documents behind; the page is the one that
  // did not redirect.
  const answered = carried.filter((r) => r.status < 400);
  return answered[answered.length - 1] ?? carried[carried.length - 1] ?? docs[docs.length - 1];
}
