// Unit tests for the live tier's pure half: the checks, the attribution rules,
// the manifest write-back, and the reachability preflight. No browser, no
// network beyond loopback.
//
//   node --test corpus/live.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { liveChecks } from "./live/checks.mjs";
import { attribute } from "./live/attribute.mjs";
import { fill, loadManifest, writeManifest } from "./live/manifest.mjs";
import { reachable } from "./live/reachable.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MANIFEST = path.join(HERE, "origins.json");

const evidence = (over = {}) => ({
  mode: "document",
  origin: { id: "x", channels: ["documents"], expect: "load" },
  top: { scope: "worker", status: 200, type: "text/html", bytes: 4096 },
  snapshot: { title: "a page", text: "lots of text here" },
  requests: [],
  failures: [],
  console: [],
  errors: [],
  workerErrors: [],
  ...over,
});

test("contained fails on a subresource that went to the target origin directly", () => {
  const e = evidence({ requests: [{ scope: "worker", url: "/sw/a" }, { scope: "origin", url: "https://x/a.css" }] });
  const result = liveChecks.contained({}, e);
  assert.equal(result.ok, false);
  assert.deepEqual(result.got.examples, ["https://x/a.css"]);
});

test("contained passes on cross-origin traffic, and still reports it", () => {
  const e = evidence({ requests: [{ scope: "third-party", url: "https://cdn/x.js" }] });
  const result = liveChecks.contained({}, e);
  assert.equal(result.ok, true);
  assert.equal(result.got.thirdParty, 1);
});

test("rendered rejects an empty page and the worker's own error page", () => {
  assert.equal(liveChecks.rendered({}, evidence({ snapshot: { title: "", text: "" } })).ok, false);
  assert.equal(liveChecks.rendered({}, evidence({ snapshot: { title: "", text: "wayfarer: stream reset" } })).ok, false);
  assert.equal(liveChecks.rendered({}, evidence({ snapshot: { title: "t", text: "" } })).ok, true);
});

test("a TLS alert from the origin is the engine seam", () => {
  const owner = attribute({ check: "document-status" }, evidence({ workerErrors: [{ status: 502, body: "wayfarer: the server sent an alert" }] }));
  assert.equal(owner.owner, "engine");
});

test("a WTP stream error is the transport", () => {
  const owner = attribute({ check: "document-status" }, evidence({ workerErrors: [{ status: 502, body: "wayfarer: waf_read: -515" }] }));
  assert.equal(owner.owner, "transport");
});

test("a worker refusal of the target is routing", () => {
  const owner = attribute({ check: "document-carried" }, evidence({ workerErrors: [{ status: 400, body: "wayfarer: ftp: is not proxied" }] }));
  assert.equal(owner.owner, "routing");
});

test("an escaped subresource is routing, and a refusal expectation is origin-bound", () => {
  const escaped = evidence({ requests: [{ scope: "origin", url: "https://x/a.css" }] });
  assert.equal(attribute({ check: "contained" }, escaped).owner, "routing");
  const refusal = evidence({ origin: { id: "x", channels: ["origin-bound"], expect: "refusal" } });
  assert.equal(attribute({ check: "rendered", got: {} }, refusal).owner, "origin-bound");
});

test("an empty 200 stub is a bot wall, not a lost page", () => {
  const stub = evidence({ top: { scope: "worker", status: 200, type: "text/html", bytes: 240 }, snapshot: { title: "", text: "" } });
  assert.equal(attribute({ check: "rendered" }, stub).owner, "origin-bound");
});

test("evidence with no signature leaves the failure unattributed", () => {
  assert.equal(attribute({ check: "rendered", got: {} }, evidence({ snapshot: null })), null);
});

test("the manifest write-back replaces observed and nothing else", () => {
  const before = fs.readFileSync(MANIFEST, "utf8");
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wayfarer-corpus-")), "origins.json");
  fs.writeFileSync(tmp, before);

  // A manifest written back unchanged is byte-identical: no reformat, ever.
  writeManifest(loadManifest(tmp), tmp);
  assert.equal(fs.readFileSync(tmp, "utf8"), before);

  const result = {
    id: "doc-mdn",
    engine: "chromium",
    state: "regression",
    loaded: true,
    contained: false,
    owner: { owner: "routing", why: "a subresource escaped" },
    assertions: [{ check: "contained", state: "regression", got: { sameSite: 1 } }],
  };
  writeManifest(fill(loadManifest(tmp), [result]).manifest, tmp);
  const after = fs.readFileSync(tmp, "utf8");
  assert.equal(before.split("\n").length, after.split("\n").length, "no line changed shape");

  const byId = (text) =>
    Object.fromEntries(JSON.parse(text).origins.map((origin) => [origin.id, origin]));
  const was = byId(before);
  for (const [id, origin] of Object.entries(byId(after))) {
    if (id !== "doc-mdn") {
      assert.deepEqual(origin, was[id], `${id} untouched`);
      continue;
    }
    const { observed, ...rest } = origin;
    const { observed: _before, ...beforeRest } = was[id];
    assert.deepEqual(rest, beforeRest, "only observed may change");
    assert.ok(observed.some((entry) => entry.owner === "routing"), "the failure is recorded");
  }
  assert.doesNotMatch(after, /"evidence"/);
});

test("reachability asks the network, and loopback answers", async () => {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const hit = await reachable(`http://127.0.0.1:${port}/`, 2000);
  server.close();
  assert.equal(hit.ok, true);
  const miss = await reachable("http://127.0.0.1:1/", 2000);
  assert.equal(miss.ok, false);
  assert.equal((await reachable("mailto:x@y.z")).ok, false);
});
