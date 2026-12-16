// A headless browser over the DevTools protocol, with no dependencies: launch
// Chrome or Edge, open a page, evaluate in it, and poll until it says something.
//
// Shared by the two browser gates — `test.mjs` (the service worker over the
// WebSocket carrier) and `test-webtransport.mjs` (the same worker, and the
// WebTransport carrier, over QUIC).

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findBrowser() {
  const candidates = [
    process.env.CHROME,
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean);
  return candidates.find((c) => fs.existsSync(c)) ?? null;
}

export async function launchBrowser() {
  const exe = findBrowser();
  if (!exe) throw new Error("no Chrome or Edge found; set CHROME=/path/to/chrome");
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "wayfarer-browser-"));
  const child = spawn(
    exe,
    [
      "--headless=new",
      // CI runners restrict unprivileged user namespaces, so Chrome's own
      // sandbox cannot start there; locally we keep it.
      ...(process.env.CI ? ["--no-sandbox"] : []),
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--disable-background-networking",
      "--disable-component-update",
      `--user-data-dir=${profile}`,
      "--remote-debugging-port=0",
      "about:blank",
    ],
    { stdio: "ignore" },
  );
  const portFile = path.join(profile, "DevToolsActivePort");
  const deadline = Date.now() + 20_000;
  while (!fs.existsSync(portFile)) {
    if (Date.now() > deadline) {
      child.kill();
      throw new Error("browser did not open a debugging port");
    }
    await sleep(100);
  }
  const port = Number(fs.readFileSync(portFile, "utf8").split(/\r?\n/)[0]);
  for (;;) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (res.ok) break;
    } catch {}
    if (Date.now() > deadline) {
      child.kill();
      throw new Error("browser debugging endpoint unreachable");
    }
    await sleep(100);
  }
  return {
    child,
    port,
    profile,
    exe,
    async close() {
      child.kill();
      await sleep(300);
      try {
        fs.rmSync(profile, { recursive: true, force: true });
      } catch {}
    },
  };
}

export async function openPage(browser, url) {
  const created = await fetch(
    `http://127.0.0.1:${browser.port}/json/new?${encodeURIComponent(url)}`,
    { method: "PUT" },
  );
  if (!created.ok) throw new Error(`/json/new returned ${created.status}`);
  const info = await created.json();
  const ws = new WebSocket(info.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", () => reject(new Error("CDP connect failed")), { once: true });
  });
  let nextId = 1;
  const pending = new Map();
  const consoleLines = [];
  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
      return;
    }
    if (msg.method === "Runtime.consoleAPICalled") {
      const text = msg.params.args.map((a) => a.value ?? a.description ?? "").join(" ");
      consoleLines.push(`[console.${msg.params.type}] ${text}`);
    }
    if (msg.method === "Runtime.exceptionThrown") {
      consoleLines.push(`[exception] ${msg.params.exceptionDetails.text}`);
    }
  });
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    }
    return r.result.value;
  };
  await send("Runtime.enable");
  return { send, evaluate, consoleLines, close: () => ws.close() };
}

export async function poll(page, expression, accept, ms = 20_000) {
  const deadline = Date.now() + ms;
  let last;
  let lastError = null;
  for (;;) {
    // An iframe mid-navigation can make a probe throw; that is transient, not
    // a verdict, so keep polling until the deadline.
    try {
      last = await page.evaluate(expression);
      lastError = null;
      if (accept(last)) return last;
    } catch (err) {
      lastError = err.message;
    }
    if (Date.now() > deadline) {
      throw new Error(
        `timed out; last value: ${JSON.stringify(last)}` +
          (lastError ? `; last error: ${lastError}` : "") +
          `; console: ${page.consoleLines.join(" | ")}`,
      );
    }
    await sleep(150);
  }
}
