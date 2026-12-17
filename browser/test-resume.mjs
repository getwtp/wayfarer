// The drop-and-resume gate, in a browser.
//
//   cargo build --release --manifest-path ../posthouse/Cargo.toml
//   POSTHOUSE_DIR=posthouse node browser/test-resume.mjs
//   POSTHOUSE_DIR=posthouse node browser/test-resume.mjs --stream-resume=off
//
// What it proves, in the order it happens:
//
//   1. the session negotiates `session-resume` and `stream-resume`, read out of
//      the capability exchange on both sides — the pinned wasm's own `HELLO`
//      offers both, and the relay's `HELLO` settles both. A session that never
//      negotiated resumption finishes every transfer it is given, so nothing
//      about the transfer itself can stand in for this;
//   2. a carrier is cut mid-transfer from the middle of the path, so neither the
//      browser's close nor the relay's disconnect is something either half asked
//      for: the client's socket and the relay's socket are destroyed together;
//   3. the host attaches a recovery carrier, puts `HELLO` then `RESUME` on it,
//      and the relay answers exactly one `RESUMED`;
//   4. the same stream finishes, byte-identically at the offset both ends
//      counted, with no `RESET` across the seam.
//
// The driver is a real headless Chrome page (`resume.html`), the client is
// `browser/wtp.js` over the pinned `browser/wtp.wasm`, and the relay is the real
// `posthouse`, built from the tag CI checks out.
//
// `--stream-resume=off` is the control, and its own assertion: the same gate is
// run against a relay that never advertises `stream-resume`, and it must fail on
// the negotiation assertion — not on a timeout, not on the bytes, and never
// silently pass. What follows that failure is the shape that would hide a
// downgrade: the very same session still moves the whole payload.
//
// A browser that cannot start is infrastructure, not a resumption failure: it has
// its own message ("harness: …") and its own exit code, and the launch alone is
// retried twice. Nothing around the drop-and-resume assertion is ever retried —
// the race it hunts would become a pass.

import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { posthouseBinary } from "../bench/posthouse.mjs";
import { launchBrowser, openPage, poll } from "./cdp.mjs";
import { startServer } from "./serve.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");
const WASM = process.env.WTP_WASM ?? path.join(HERE, "wtp.wasm");

const CONTROL = process.argv.includes("--stream-resume=off");
const SIZE = 1 << 20;
const DROP_AFTER = 300_000;
const RELAY_DEADLINE_MS = 20_000;
const LEG_DEADLINE_MS = 40_000;
const CAP = { SESSION_RESUME: 0x06, STREAM_RESUME: 0x07 };
const FRAME = { HELLO: 0x01, RESET: 0x04, RESUMED: 0x10 };

/** Exit 2: the harness could not start, and the red is not the seam's. */
function harness(what) {
  console.error(`harness: ${what}`);
  process.exit(2);
}

const payload = () => Uint8Array.from({ length: SIZE }, (_, i) => (i * 97 + 13) & 0xff);

function deadline(promise, ms, what) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms waiting for ${what}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

/**
 * One origin, one deterministic megabyte. The count on this end is half of the
 * byte proof; the page's copy of the payload is the other half.
 */
async function origin() {
  const data = payload();
  const state = { written: 0, connections: 0 };
  const server = net.createServer((socket) => {
    state.connections += 1;
    socket.on("error", () => {});
    let off = 0;
    const pump = () => {
      while (off < data.length) {
        const chunk = data.subarray(off, Math.min(off + 65_536, data.length));
        off += chunk.length;
        if (socket.destroyed) return;
        state.written += chunk.length;
        if (!socket.write(chunk)) {
          socket.once("drain", pump);
          return;
        }
      }
      socket.end();
    };
    pump();
  });
  const port = await listen(server);
  return { port, state, close: () => server.close() };
}

/** The real relay, at the tag CI checks out, with the flag the control asks for. */
async function relay(args = []) {
  const binary = posthouseBinary("posthouse");
  const child = spawn(binary, ["--port=0", "--allow-private", "--ports=any", ...args], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  return new Promise((resolve, reject) => {
    let buffered = "";
    const timer = setTimeout(() => reject(new Error("posthouse did not start")), RELAY_DEADLINE_MS);
    child.stdout.on("data", (chunk) => {
      buffered += chunk.toString();
      const m = buffered.match(/listening on 127\.0\.0\.1:(\d+)/);
      if (!m) return;
      clearTimeout(timer);
      resolve({ child, port: Number(m[1]), stop: () => child.kill() });
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`posthouse exited ${code}`));
    });
  });
}

/**
 * The path between the browser and the relay, as a byte-level TCP proxy. The drop
 * happens here: both of its sockets are destroyed at once, so neither side sees a
 * close frame or a FIN it sent — the carrier is simply gone.
 */
async function link(targetPort) {
  const pairs = new Set();
  const server = net.createServer((client) => {
    const upstream = net.connect(targetPort, "127.0.0.1");
    const pair = { client, upstream };
    pairs.add(pair);
    client.on("error", () => {});
    upstream.on("error", () => {});
    client.pipe(upstream);
    upstream.pipe(client);
    const done = () => {
      if (!pairs.delete(pair)) return;
      client.destroy();
      upstream.destroy();
    };
    client.on("close", done);
    upstream.on("close", done);
  });
  const port = await listen(server);
  return {
    port,
    get connections() {
      return pairs.size;
    },
    drop() {
      for (const pair of pairs) {
        pair.client.destroy();
        pair.upstream.destroy();
      }
      pairs.clear();
    },
    close: () => server.close(),
  };
}

/** Two attempts, on the launch alone: a browser that cannot start is infra. */
async function launch() {
  let last = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      return await launchBrowser();
    } catch (err) {
      last = err;
      console.error(`launch attempt ${attempt} of 2: ${err.message}`);
    }
  }
  const text = String(last?.message ?? last);
  return harness(
    /debugging port|debugging endpoint/i.test(text)
      ? `browser did not open a debugging port (${text})`
      : `browser did not launch (${text})`,
  );
}

/** The seam a failed gate broke, in the page's own words. */
function seamOf(error) {
  const text = String(error?.message ?? error);
  return text.replace(/^Error:\s*/, "").split("\n")[0];
}

function require(condition, what) {
  if (!condition) throw new Error(what);
}

async function gate({ originServer, relayServer, wire, base, browser }) {
  const ws = `ws://127.0.0.1:${wire.port}/`;
  const page = await openPage(browser, `${base}/resume.html?relay=${encodeURIComponent(ws)}`);
  await poll(page, "typeof window.resume === 'object'", (ready) => ready === true);

  const offered = await page.evaluate("window.resume.offered()");
  for (const id of [CAP.SESSION_RESUME, CAP.STREAM_RESUME]) {
    require(
      offered.caps.includes(id),
      `negotiation: the pinned wasm's HELLO offers caps [${offered.caps.join(",")}] with flags ` +
        `0x${offered.flags.toString(16)} — ${id === CAP.SESSION_RESUME ? "session-resume" : "stream-resume"} absent`,
    );
  }

  const started = await deadline(
    page.evaluate(
      `window.resume.start({ relay: ${JSON.stringify(ws)}, host: "127.0.0.1", port: ${originServer.port} })`,
    ),
    LEG_DEADLINE_MS,
    "the page's first leg",
  );
  require(
    started.before >= DROP_AFTER,
    `drop: only ${started.before} B were in hand when the carrier was cut`,
  );

  // The reader holds off while the relay keeps writing, so the seam is met by a
  // client that is behind — the case §7.4 governs, and the one that tells a
  // client which adopted the fresh receive window from one that kept its old
  // depletion.
  await page.evaluate("window.resume.behind(800)");

  wire.drop();

  const report = await deadline(
    page.evaluate("window.resume.finish()"),
    LEG_DEADLINE_MS,
    "the page's second leg",
  );

  require(
    report.capsCarrier.includes(CAP.SESSION_RESUME) && report.capsCarrier.includes(CAP.STREAM_RESUME),
    `negotiation: the relay's HELLO on the recovery carrier ${report.carrier} advertised ` +
      `[${report.capsCarrier.join(",")}] — resumption absent`,
  );
  require(report.canResume, `negotiation: the host will not resume on carrier ${report.carrier}`);
  require(
    report.firstOut[0] === FRAME.HELLO,
    `reattach: the recovery carrier opened with frame ${report.firstOut[0]}, not a HELLO`,
  );
  require(
    report.firstOut[1] === 0x0f,
    `reattach: the recovery carrier put frame 0x${report.firstOut[1].toString(16)} after its HELLO, not a RESUME`,
  );
  require(
    report.resumed === 1,
    `resume: the relay answered ${report.resumed} RESUMED on carrier ${report.carrier}, not one`,
  );
  require(report.resets === 0, `resume: ${report.resets} RESET across the seam`);
  require(
    originServer.state.written === SIZE,
    `bytes: the origin wrote ${originServer.state.written} of ${SIZE} B`,
  );
  require(
    report.total === SIZE && report.identical,
    `bytes: the client received ${report.total} of ${SIZE} B` +
      `${report.identical ? "" : " and the payload diverges from the origin's"}`,
  );
  require(
    wire.connections === 1,
    `reattach: ${wire.connections} connections through the cut path, not one — the resume went around it`,
  );

  page.close();
  return `resumed at ${report.before} B on carrier ${report.carrier}, ` +
    `caps [${report.capsCarrier.join(",")}], ${report.total} B identical, ` +
    `origin wrote ${originServer.state.written} B (${report.ms} ms after the cut)`;
}

/**
 * The control. The same gate against a relay started with `--stream-resume=off`
 * must fail, and must fail on the negotiation assertion. That the session is
 * otherwise healthy — a transfer with no resumption still moves the payload — is
 * the shape that would hide a silent downgrade, so it is checked too.
 */
async function control({ originServer, wire, base, browser }) {
  const ws = `ws://127.0.0.1:${wire.port}/`;
  const page = await openPage(browser, `${base}/resume.html?relay=${encodeURIComponent(ws)}`);
  await poll(page, "typeof window.resume === 'object'", (ready) => ready === true);

  let failure = null;
  try {
    await deadline(
      page.evaluate(
        `window.resume.start({ relay: ${JSON.stringify(ws)}, host: "127.0.0.1", port: ${originServer.port} })`,
      ),
      LEG_DEADLINE_MS,
      "the page's first leg",
    );
  } catch (err) {
    failure = seamOf(err);
  }
  await page.evaluate("window.resume.stop().catch(() => 'stopped')").catch(() => {});

  require(
    failure !== null,
    "negotiation: the gate passed against a relay started with --stream-resume=off — the guard is not a guard",
  );
  require(
    /^negotiation:/.test(failure),
    `negotiation: the run failed, but not on the resume assertion: ${failure}`,
  );
  require(
    /stream-resume/.test(failure),
    `negotiation: the run failed without naming stream-resume: ${failure}`,
  );

  const plain = await deadline(
    page.evaluate(
      `window.resume.download({ relay: ${JSON.stringify(ws)}, host: "127.0.0.1", port: ${originServer.port} })`,
    ),
    LEG_DEADLINE_MS,
    "a transfer with no resumption",
  );
  require(
    plain.total === SIZE && plain.identical,
    `bytes: a session with no resumption moved ${plain.total} of ${SIZE} B — the relay itself is broken`,
  );
  require(
    plain.canResume === false,
    "negotiation: a session with no stream-resume reported that it could resume",
  );

  page.close();
  return `${failure}; the same session still moved ${plain.total} B with no resumption`;
}

if (!fs.existsSync(WASM)) {
  harness(`no ${WASM}: run node browser/fetch-wtp.mjs (the pinned release asset)`);
}
{
  const { instance } = await WebAssembly.instantiate(fs.readFileSync(WASM), {});
  for (const name of ["waf_attach", "waf_open_on"]) {
    if (typeof instance.exports[name] !== "function") {
      harness(
        `the pinned ${path.basename(WASM)} has no ${name}: the drop-and-resume gate needs the ` +
          `v1.10.0 asset, so this red is the pin in browser/fetch-wtp.mjs, not the seam`,
      );
    }
  }
}

const originServer = await origin();
let relayServer;
let wire;
let harnessServer;
let browser;
let exit = 1;
const started = Date.now();

try {
  relayServer = await relay(CONTROL ? ["--stream-resume=off"] : []);
  wire = await link(relayServer.port);
  harnessServer = await startServer(0);
  const base = `http://127.0.0.1:${harnessServer.port}`;
  browser = await launch();

  console.log(`browser: ${browser.exe}`);
  console.log(
    `posthouse: ws :${relayServer.port} via the link :${wire.port}` +
      `${CONTROL ? ", started with --stream-resume=off" : ""}`,
  );

  const note = CONTROL
    ? await control({ originServer, relayServer, wire, base, browser })
    : await gate({ originServer, relayServer, wire, base, browser });
  const name = CONTROL
    ? "the guard fails on a relay that never advertises stream-resume"
    : "a carrier cut mid-stream, a RESUMED, and the bytes identical across the seam";
  console.log(`ok   ${name}\n     ${note} (${Date.now() - started} ms)`);
  exit = 0;
} catch (error) {
  const name = CONTROL
    ? "the guard fails on a relay that never advertises stream-resume"
    : "a carrier cut mid-stream, a RESUMED, and the bytes identical across the seam";
  console.error(`FAIL ${name}\n     seam: ${seamOf(error)}`);
  if (error?.stack) console.error(String(error.stack).split("\n").slice(1, 4).join("\n"));
  exit = 1;
} finally {
  if (browser) {
    const outcome = await browser.close().catch(() => null);
    if (outcome && !outcome.removed) console.error(`harness: browser profile left at ${outcome.profile}`);
  }
  if (wire) wire.close();
  if (relayServer) relayServer.stop();
  if (harnessServer) harnessServer.server.close();
  originServer.close();
}

process.exit(exit);
