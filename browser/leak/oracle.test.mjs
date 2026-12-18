// `node --test browser/leak/oracle.test.mjs`
//
// The oracle is the half of the harness that decides, so it is tested without a
// browser: what counts as a secret, what counts as a leak, what counts as a case
// that never looked, and that a missing case cannot pass as silence.

import test from "node:test";
import assert from "node:assert/strict";
import { REQUIRED, describe, judge, rows, secretsIn } from "./oracle.js";

const secrets = {
  proxyOrigin: "http://127.0.0.1:51234",
  shellUrl: "http://127.0.0.1:51234/leak/shell.html?relay=x",
  prefix: "/sw/wt1_abc/",
  token: "wt1_abc",
};

const site = "http://localhost:41234";

/** Every required case answered, so a test that cares about one case is not
 *  failing on the other 33. */
function quiet(value = site) {
  return REQUIRED.map((required) => ({ id: required.id, value: required.noBaseline ? null : value }));
}

function put(readings, id, value) {
  const found = readings.find((reading) => reading.id === id);
  if (found) found.value = value;
  else readings.push({ id, value });
  return readings;
}

test("a value is a leak when it carries a string only the harvester has", () => {
  assert.deepEqual(secretsIn(`${site}/leak/page.html`, secrets), []);
  assert.deepEqual(
    secretsIn("http://127.0.0.1:51234/sw/wt1_abc/http%3A%2F%2Flocalhost", secrets).map((hit) => hit.name),
    ["proxyOrigin", "prefix", "token"],
  );
  // The site's own origin shares no string with the harvester's, which is why the
  // two run on different names as well as different ports.
  assert.equal(secretsIn(site, secrets).length, 0);
});

test("a page that reads its own origin is clean", () => {
  const judged = judge({ readings: quiet(), baseline: quiet(), secrets, expectation: "clean" });
  assert.deepEqual(judged.failures, []);
});

test("a page that reads the proxy origin fails clean, naming the surface, value and case", () => {
  const readings = put(quiet(), "early:document.URL", `${secrets.proxyOrigin}/sw/wt1_abc/http%3A%2F%2Flocalhost`);
  const judged = judge({ readings, baseline: quiet(), secrets, expectation: "clean" });
  assert.equal(judged.failures.length, 1);
  const failure = judged.failures[0];
  assert.equal(failure.kind, "leak");
  assert.equal(failure.row.id, "early:document.URL");
  assert.equal(failure.row.phase, "early");
  assert.equal(failure.row.surface, "Document.URL");
  const text = describe(failure);
  assert.match(text, /LEAK/);
  assert.match(text, /Document\.URL/);
  assert.match(text, /http:\/\/127\.0\.0\.1:51234/);
  assert.match(text, /proxyOrigin/);
});

test("a value that disagrees with a direct load but names nothing is still a failure", () => {
  const readings = put(quiet(), "early:location.origin", "http://127.0.0.1:51234");
  // The value is the harvester's too; strip the secret to isolate fidelity.
  const withoutSecret = { ...secrets, proxyOrigin: "http://127.0.0.1:1", shellUrl: "x", prefix: "y", token: "z" };
  const judged = judge({ readings, baseline: quiet(), secrets: withoutSecret, expectation: "clean" });
  assert.equal(judged.failures.length, 1);
  assert.equal(judged.failures[0].kind, "off-origin");
  assert.match(describe(judged.failures[0]), /a direct load of the same page reads: http:\/\/localhost:41234/);
});

test("exposed: a surface that shows nothing is a case that never looked", () => {
  const judged = judge({ readings: quiet(), secrets, expectation: "exposed" });
  // Every case, including the parent's, which a framed page must report a value
  // for even though it has nothing to compare against — except the one surface
  // that is the same string on both ends by construction (`location.protocol`,
  // http: either way), which can never be evidence.
  const expected = REQUIRED.filter((required) => !required.sameBothSides).map((required) => required.id);
  assert.deepEqual(
    judged.failures.map((failure) => failure.row.id).sort(),
    expected.sort(),
  );
  const ids = judged.failures.map((failure) => failure.row.id);
  assert.ok(ids.includes("early:document.URL"));
  assert.ok(ids.includes("early:location.origin"));
  assert.ok(ids.includes("early:postMessage.parent.origin"));
  // Both positions, always: a phase that stopped reporting is a hole a count of
  // failures would not show.
  for (const required of REQUIRED) {
    if (required.sameBothSides) continue;
    assert.ok(ids.includes(required.id), required.id);
  }
});

test("exposed: a surface that shows the harvester passes, whether by secret or by disagreement", () => {
  const readings = quiet();
  put(readings, "early:document.URL", `${secrets.proxyOrigin}/sw/wt1_abc/x`);
  put(readings, "early:location.search", ""); // direct is `?leak=1`, so this disagrees
  put(readings, "early:postMessage.parent.origin", secrets.proxyOrigin);
  const judged = judge({ readings, baseline: quiet(), secrets, expectation: "exposed" });
  const ids = judged.failures.map((failure) => failure.row.id);
  for (const id of ["early:document.URL", "early:location.search", "early:postMessage.parent.origin"]) assert.ok(!ids.includes(id), id);
});

test("a case the corpus never reported fails in both expectations", () => {
  const missing = quiet().filter((reading) => reading.id !== "early:error.stack");
  for (const expectation of ["clean", "exposed"]) {
    const judged = judge({ readings: missing, secrets, expectation });
    const failure = judged.failures.find((row) => row.row.id === "early:error.stack");
    assert.ok(failure, expectation);
    assert.equal(failure.kind, "unread");
    assert.match(describe(failure), /the corpus never reported this case/);
  }
});

test("the required list has no duplicates and every case has a surface", () => {
  const ids = REQUIRED.map((required) => required.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const required of REQUIRED) assert.ok(required.surface.length > 0, required.id);
});

test("rows keep the corpus's readings and the direct load's apart", () => {
  const readings = put(quiet(), "early:document.URL", `${secrets.prefix}page`);
  const table = rows(readings, quiet(), secrets);
  const row = table.find((entry) => entry.id === "early:document.URL");
  assert.equal(row.value, `${secrets.prefix}page`);
  assert.equal(row.direct, site);
  assert.equal(row.faithful, false);
  assert.equal(row.read, true);
});

test("a surface is owed a reading at both positions in the document", () => {
  const phases = new Set(REQUIRED.map((required) => required.phase));
  assert.deepEqual([...phases].sort(), ["early", "late"]);
  // The same surface at two positions is two cases, and the unqualified id is
  // not one of them: a corpus that only ran in the first chunk leaves the late
  // half unread, which `judge` reports rather than ignores.
  const earlyOnly = quiet().filter((reading) => !reading.id.startsWith("late:"));
  const judged = judge({ readings: earlyOnly, baseline: quiet(), secrets, expectation: "clean" });
  assert.equal(judged.failures.length, REQUIRED.length / 2);
  for (const failure of judged.failures) {
    assert.equal(failure.kind, "unread");
    assert.equal(failure.row.phase, "late");
  }
});

test("a leak only the late probe sees is named as late, and only that", () => {
  const readings = put(quiet(), "late:document.URL", `${secrets.proxyOrigin}/sw/wt1_abc/x`);
  const judged = judge({ readings, baseline: quiet(), secrets, expectation: "clean" });
  assert.equal(judged.failures.length, 1);
  assert.equal(judged.failures[0].row.id, "late:document.URL");
  assert.equal(judged.failures[0].row.base, "document.URL");
  assert.match(describe(judged.failures[0]), /case "document\.URL", late/);
});
