// A headless browser over the DevTools protocol, with no dependencies: launch
// Chrome or Edge, open a page, evaluate in it, and poll until it says something.
//
// Shared by the two browser gates — `test.mjs` (the service worker over the
// WebSocket carrier) and `test-webtransport.mjs` (the same worker, and the
// WebTransport carrier, over QUIC).

import { spawn, spawnSync } from "node:child_process";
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

// `child.kill()` terminates the browser process alone; its renderer, utility
// and GPU children keep the profile directory open for seconds afterwards, which
// is what makes the removal fail on Windows. Take the whole tree: the process
// group on POSIX (the browser is spawned as its own group leader), and
// `taskkill /T` on Windows.
function killTree(child) {
  if (!child.pid) return;
  if (process.platform === "win32") {
    const r = spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    if (r.status === 0) return;
    child.kill();
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

/**
 * The processes still holding a profile open, by command line.
 *
 * A fixed "wait for the child to exit" is what made this flaky: on a loaded
 * machine the browser's own helpers outlive the process this code spawned, and
 * the profile stays locked behind them. Asking the OS which processes name the
 * profile is the tree, rather than a guess at how long it takes to go.
 */
async function profileHolders(profile) {
  // A PowerShell single-quoted string keeps backslashes literal, so the path is
  // used as it is.
  const needle = profile;
  const run = (command, args) =>
    new Promise((resolve) => {
      const child = spawn(command, args, { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.on("exit", () => resolve(out));
      child.on("error", () => resolve(""));
    });

  if (process.platform === "win32") {
    const script =
      `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*` +
      needle +
      `*' } | Select-Object -ExpandProperty ProcessId`;
    const out = await run("powershell", ["-NoProfile", "-NonInteractive", "-Command", script]);
    return out
      .split(/\r?\n/)
      .map((line) => Number(line.trim()))
      .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid);
  }
  const out = await run("ps", ["-eo", "pid=,args="]);
  return out
    .split("\n")
    .filter((line) => line.includes(profile))
    .map((line) => Number(line.trim().split(/\s+/)[0]))
    .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid);
}

/** Kills whatever still names the profile, and says how many that was. */
async function releaseProfile(profile) {
  const holders = await profileHolders(profile);
  for (const pid of holders) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  return holders.length;
}

function waitForExit(child, ms) {
  if (child.exitCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

// Even with the tree gone, Windows refuses the delete with EPERM for a moment
// while the last handle closes, and an error swallowed here leaves ten
// megabytes in %TEMP% for good. The budget is a deadline, not a list of sleeps:
// under load a lock can outlast any short schedule, and the honest thing is to
// keep asking the OS who holds the profile and stop when the answer is nobody.
const PROFILE_RELEASE_MS = 30_000;

async function removeProfile(profile) {
  const deadline = Date.now() + PROFILE_RELEASE_MS;
  let last = null;
  let attempts = 0;
  for (;;) {
    try {
      fs.rmSync(profile, { recursive: true, force: true });
      return { removed: true, profile };
    } catch (err) {
      if (err.code === "ENOENT") return { removed: true, profile };
      last = err;
    }
    if (Date.now() > deadline) break;
    attempts += 1;
    // Ask the OS who still names the profile once, then let the removal retry
    // on its own: a query under load costs seconds, and repeating it starves
    // the very handles it is waiting for. The tree was taken by killTree; this
    // sweep is for the helper that outlived it.
    if (attempts === 1) await releaseProfile(profile);
    await sleep(100);
  }
  console.warn(`browser profile left at ${profile} (${last?.code ?? "unknown"})`);
  return { removed: false, profile };
}

// A launch that never came up still owns a profile; take it with us.
async function abandon(child, profile) {
  killTree(child);
  await waitForExit(child, 5_000);
  const { removed } = await removeProfile(profile);
  return removed ? "profile removed" : `profile left at ${profile}`;
}
/**
 * Asks the browser to close over the protocol before anything is killed.
 *
 * A killed browser leaves its handles to the OS, and a starved machine can hold
 * the profile past any deadline — which is exactly what made a loaded runner
 * fail "no profile left behind". `Browser.close` is the protocol's own shutdown
 * and releases them in order.
 */
async function askToClose(port, ms = 5_000) {
  try {
    const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
    const ws = new WebSocket(version.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout")), ms);
      ws.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener("error", () => { clearTimeout(timer); reject(new Error("error")); }, { once: true });
    });
    ws.send(JSON.stringify({ id: 1, method: "Browser.close" }));
    ws.close();
    return true;
  } catch {
    return false;
  }
}

// The launch, and only the launch, is retried. The failure this code sees most
// on a hosted runner is a browser that starts, cannot get a process in time and
// exits — a loaded machine, not a wrong page — and one fresh profile is enough
// to tell that from a real breakage. Nothing a caller asserts is retried.
const LAUNCH_ATTEMPTS = 2;
const LAUNCH_TIMEOUT_MS = 20_000;

function browserArgs(profile) {
  return [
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
  ];
}

// The browser's last few lines, so a launch that died of a missing library says
// so. `stdio: "ignore"` used to throw that away and leave only "it did not open
// a port", which names the symptom and hides the cause.
function lastWords(stderr) {
  const lines = stderr.split(/\r?\n/).filter((line) => line.trim());
  return lines.length ? lines.slice(-3).join(" | ") : "it printed nothing";
}

async function launchOnce(exe) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "wayfarer-browser-"));
  const child = spawn(exe, browserArgs(profile), {
    stdio: ["ignore", "ignore", "pipe"],
    // On POSIX the browser leads its own process group, so killing the group
    // takes the renderers with it rather than leaving them to notice.
    detached: process.platform !== "win32",
  });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  let exited = null;
  child.once("exit", (code, signal) => (exited = { code, signal }));
  const failed = async (why) =>
    `${why}; ${await abandon(child, profile)}; it printed ${lastWords(stderr)}`;
  const portFile = path.join(profile, "DevToolsActivePort");
  const deadline = Date.now() + LAUNCH_TIMEOUT_MS;
  // A browser that dies says why in under a second, and waiting out the whole
  // deadline for it would put the cause 20 s away from the failure.
  while (!fs.existsSync(portFile)) {
    if (exited) {
      const how = exited.code === null ? `on signal ${exited.signal}` : `with code ${exited.code}`;
      return { failure: await failed(`the browser exited ${how}`) };
    }
    if (Date.now() > deadline) {
      return { failure: await failed(`no debugging port after ${LAUNCH_TIMEOUT_MS / 1000} s`) };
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
      return { failure: await failed(`port ${port} never answered`) };
    }
    await sleep(100);
  }
  let closed = false;
  let outcome = null;
  const browser = {
    child,
    port,
    profile,
    exe,
    // Settles once the browser process has exited and its profile is gone;
    // the result says which, so a caller can tell a warning from a leak.
    async close() {
      if (closed) return outcome;
      closed = true;
      // Graceful first, then the tree: a browser that was asked to close has
      // released its profile by the time it exits, which is the deterministic
      // teardown; the kill is the fallback for a browser that did not answer.
      await askToClose(port);
      if (!(await waitForExit(child, 10_000))) {
        killTree(child);
        await waitForExit(child, 5_000);
      }
      outcome = await removeProfile(profile);
      return outcome;
    },
  };
  return { browser };
}

export async function launchBrowser() {
  const exe = findBrowser();
  if (!exe) throw new Error("no Chrome or Edge found; set CHROME=/path/to/chrome");
  const failures = [];
  for (let attempt = 1; attempt <= LAUNCH_ATTEMPTS; attempt++) {
    const { browser, failure } = await launchOnce(exe);
    if (browser) return browser;
    failures.push(`attempt ${attempt}: ${failure}`);
  }
  // The message has to say "launch", not "the assertion you were reading about
  // passed or failed": a timeout here once surfaced as a profile-leak failure.
  throw new Error(
    `browser did not open a debugging port after ${LAUNCH_ATTEMPTS} launches — the launch failed, not the gate: ` +
      failures.join("; then "),
  );
}

/**
 * Opens a page, and optionally plants a script in every document it creates.
 *
 * `inject` is the origin-leak harness's negative control: a script the *runner*
 * adds before the page's own code runs, so the corpus cannot know it is being
 * tested. The target starts at `about:blank` so the plant is in place before the
 * first navigation — a getter added after the document exists is too late for a
 * read at load time.
 */
export async function openPage(browser, url, { inject = null } = {}) {
  const created = await fetch(
    `http://127.0.0.1:${browser.port}/json/new?${encodeURIComponent(inject ? "about:blank" : url)}`,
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
  if (inject) {
    await send("Page.enable");
    await send("Page.addScriptToEvaluateOnNewDocument", { source: inject });
    await send("Page.navigate", { url });
  }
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
