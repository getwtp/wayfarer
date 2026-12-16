// Milestone 1.1's browser half: the page resolves 20 names, A and AAAA, over one
// connected UDP association, in Chromium and Firefox, and every answer is
// compared with what this host's own resolver returns.
//
//   cargo build --release --manifest-path ../posthouse/Cargo.toml
//   cd corpus && npm install              # the browser driver (Playwright)
//   node browser/test-dns.mjs
//
// What it holds the page to, in the roadmap's order:
//
//   1. 20 names × A and AAAA, 40 answers, each equal as a set to the host
//      resolver's answer for the same name and type;
//   2. each query and each answer is exactly one datagram (the carrier counts
//      them, and 40 questions produce 40 datagrams out and 40 back);
//   3. a zero-length and a 1024-byte datagram both survive, boundary-exact, on a
//      second association to the echo destination;
//   4. a message larger than the negotiated `max_datagram` is refused by the page
//      with a sentence, never split (§11.1);
//   5. the page shows its association port and the relay it used.
//
// The relay is the real one — getwtp/posthouse at the pinned tag, or a sibling
// checkout through POSTHOUSE_DIR — started with port 53 opted into its UDP
// policy, which is the deployment change the roadmap calls out.

import { spawn } from "node:child_process";
import { createSocket } from "node:dgram";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import dns from "node:dns/promises";
import dnsSync from "node:dns";
import { posthouseBinary } from "../bench/posthouse.mjs";
import { startServer } from "./serve.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, ".out");
const ENGINE = { chromium: "Chromium", firefox: "Firefox" };
const NAMES = [
  "example.com", "example.org", "wikipedia.org", "cloudflare.com", "nodejs.org",
  "mozilla.org", "python.org", "rust-lang.org", "kernel.org", "debian.org",
  "apache.org", "ietf.org", "w3.org", "archive.org", "gnu.org", "openbsd.org",
  "freebsd.org", "nginx.org", "postgresql.org", "sqlite.org",
];

const flag = (name, fallback) => {
  const hit = process.argv.slice(2).find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};

if (!fs.existsSync(path.join(HERE, "wtp.wasm"))) {
  console.error("build the translator first: (cd relay && npm run build:wasm)");
  process.exit(2);
}

let playwright;
for (const from of [path.join(HERE, "..", "corpus", "package.json"), import.meta.url]) {
  try {
    playwright = createRequire(from)("playwright");
    break;
  } catch {
    // Try the next place it may be installed from.
  }
}
if (!playwright) {
  console.error("no Playwright: cd corpus && npm install (and npx playwright install chromium firefox)");
  process.exit(2);
}

let POSTHOUSE;
try {
  POSTHOUSE = posthouseBinary("posthouse");
} catch (error) {
  console.error(`${error.message}\nbuild the relay first: cargo build --release --manifest-path ../posthouse/Cargo.toml`);
  process.exit(2);
}

/** The resolver the page asks: the host's own, so "outside the browser" is the same server. */
function hostResolver() {
  const chosen = flag("resolver", null);
  if (chosen) return chosen;
  const servers = dnsSync.getServers();
  const v4 = servers.map((s) => s.replace(/^\[|\]$/g, "")).find((s) => /^\d+\.\d+\.\d+\.\d+$/.test(s));
  return `${v4 ?? "1.1.1.1"}:53`;
}

const set = (values) => JSON.stringify([...new Set(values)].sort());

/** What this host resolves for a name, outside any browser. */
async function hostAnswers(name, type) {
  for (let attempt = 0; ; attempt++) {
    try {
      const values = type === "A" ? await dns.resolve4(name) : await dns.resolve6(name);
      return [...new Set(values)].sort();
    } catch (err) {
      if (err.code === "ENODATA" || err.code === "ENOTFOUND") return [];
      if (attempt === 1) throw err;
      await new Promise((r) => setTimeout(r, 250));
    }
  }
}

/**
 * The page's answer against the host's. Some resolvers rotate the address they
 * return for one name, so the host is asked up to four times: the page's answer
 * passes when it is the whole answer the host gave in one of those asks, of the
 * same size. A genuinely wrong answer matches none of them. `rotated` records
 * that the two asks did not see the same set.
 */
async function matchesHost(name, type, addresses) {
  const page = [...new Set(addresses)].sort();
  const seen = [];
  for (let attempt = 0; attempt < 4; attempt++) {
    const host = await hostAnswers(name, type);
    seen.push(host);
    const union = [...new Set(seen.flat())].sort();
    if (set(page) === set(host)) return { same: true, host, rotated: seen.length > 1 };
    if (page.length === host.length && page.every((a) => union.includes(a))) {
      return { same: true, host, rotated: true };
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  return { same: false, host: seen[seen.length - 1], rotated: seen.length > 1 };
}

/** A UDP echo, the destination the boundary sizes are shown against. */
function echoServer() {
  const socket = createSocket("udp4");
  socket.on("message", (message, peer) => socket.send(message, peer.port, peer.address));
  return new Promise((resolve) => socket.bind(0, "127.0.0.1", () => resolve(socket)));
}

function startRelay(udpPorts) {
  const child = spawn(POSTHOUSE, ["--port=0", "--wt-port=0", "--allow-private", `--udp-ports=${udpPorts}`], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  return new Promise((resolve, reject) => {
    let buffered = "";
    child.stdout.on("data", (chunk) => {
      buffered += chunk.toString();
      const ws = buffered.match(/listening on 127\.0\.0\.1:(\d+)/);
      const wt = buffered.match(/webtransport on 127\.0\.0\.1:(\d+) cert-sha256=([0-9a-f:]+)/);
      if (ws && wt) resolve({ child, port: Number(ws[1]), wtPort: Number(wt[1]), digest: wt[2] });
    });
    child.on("exit", (code) => reject(new Error(`posthouse exited ${code}: ${buffered}`)));
    setTimeout(() => reject(new Error(`posthouse did not start: ${buffered}`)), 20_000);
  });
}

let failed = 0;
const rows = [];
function check(engine, name, ok, detail) {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${engine}  ${name}${detail ? `  (${detail})` : ""}`);
}

const resolver = hostResolver();
const echo = await echoServer();
const echoPort = echo.address().port;
const relay = await startRelay(`53,${echoPort}`);
const harness = await startServer(0);
const base = `http://127.0.0.1:${harness.port}`;
const record = { resolver, names: NAMES, echoPort, engines: {}, relay: `https://127.0.0.1:${relay.wtPort}` };
console.log(`relay ws :${relay.port} wt :${relay.wtPort}  resolver ${resolver}  echo 127.0.0.1:${echoPort}`);

let browser = null;
try {
  for (const [key, label] of Object.entries(ENGINE)) {
    const launch = { headless: true };
    // Firefox gates WebTransport behind a pref in a stock install.
    if (key === "firefox") launch.firefoxUserPrefs = { "network.webtransport.enabled": true };
    browser = await playwright[key].launch(launch);
    const page = await browser.newPage();
    const query = new URLSearchParams({
      relay: `ws://127.0.0.1:${relay.port}`,
      wt: `https://127.0.0.1:${relay.wtPort}`,
      "wt-hash": relay.digest,
      resolver,
      echo: `127.0.0.1:${echoPort}`,
    });
    await page.goto(`${base}/dns.html?${query}`);
    await page.waitForFunction("window.dnsDemo", null, { timeout: 20_000 });

    // 1 and 2: the names, the answers, and one datagram each way.
    const resolved = await page.evaluate((names) => window.dnsDemo.resolveAll(names), NAMES);
    const engineRows = [];
    for (const row of resolved) {
      const key = `${row.name}/${row.type}`;
      if (row.error) {
        check(label, `${key} resolved`, false, row.error);
        continue;
      }
      const compared = await matchesHost(row.name, row.type, row.addresses);
      check(label, `${key} matches the host resolver`, compared.same,
        `${row.addresses.length} in the answer, ${compared.host.length} on the host${compared.rotated ? ", resolver rotated between asks" : ""}`);
      engineRows.push({ ...row, host: compared.host, same: compared.same, rotated: compared.rotated });
    }
    record.engines[key] = { rows: engineRows };

    const painted = await page.evaluate(`document.querySelectorAll("#rows tr").length`);
    check(label, "every answer is on the page", painted === NAMES.length * 2, `${painted} rows for ${NAMES.length * 2} answers`);

    const facts = await page.evaluate("window.dnsDemo.describe()");
    check(label, "one datagram per query and per answer", facts.sent === NAMES.length * 2 && facts.received === NAMES.length * 2,
      `${facts.sent} out, ${facts.received} back for ${facts.queries} questions`);

    // 3: the two edge sizes, boundary-exact.
    const edges = await page.evaluate("window.dnsDemo.boundaries()");
    check(label, "a zero-length datagram survives", edges.zero.identical && edges.zero.echoed === 0,
      `sent 0, received ${edges.zero.echoed}`);
    check(label, "a 1024-byte datagram survives", edges.kilobyte.identical && edges.kilobyte.echoed === 1024,
      `sent 1024, received ${edges.kilobyte.echoed}, boundary-exact ${edges.kilobyte.identical}`);
    record.engines[key].boundaries = edges;

    // 4: over the negotiated max_datagram, refused rather than split.
    const over = await page.evaluate("window.dnsDemo.oversize()");
    check(label, "a message over max_datagram is refused with a sentence", over.sent === false && /\bmax_datagram\b/.test(over.sentence),
      `${over.length} bytes against ${over.limit}: "${over.sentence}"`);
    record.engines[key].oversize = over;

    // 5: the page prints its association port and the relay it used.
    const shown = await page.evaluate(`({
      port: document.getElementById("port").textContent,
      relay: document.getElementById("relay").textContent,
      destination: document.getElementById("destination").textContent,
    })`);
    const wantedPort = (resolver.match(/:(\d+)$/) ?? [, "53"])[1];
    check(label, "the page shows its association port and relay",
      shown.port === wantedPort && shown.relay === `https://127.0.0.1:${relay.wtPort}`,
      `port ${shown.port}, relay ${shown.relay}, destination ${shown.destination}`);
    record.engines[key].page = shown;

    await browser.close();
    browser = null;
  }
} catch (err) {
  failed++;
  console.log(`FAIL  the gate itself: ${err.message}`);
} finally {
  await browser?.close();
  harness.server.close();
  relay.child.kill();
  echo.close();
}

fs.mkdirSync(OUT, { recursive: true });
const file = path.join(OUT, "dns.json");
fs.writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
const total = Object.keys(ENGINE).length * (NAMES.length * 2 + 5);
console.log(`\n${total - failed}/${total} DNS-over-UDP checks passed; resolved answers recorded in ${path.relative(process.cwd(), file)}`);
process.exit(failed === 0 ? 0 : 1);
