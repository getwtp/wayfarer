// A browser gate must not leave its Chrome profile in the temp directory.
//
// On Windows the profile directory stays open for a few hundred milliseconds
// after the browser process exits, so a removal that runs right after the kill
// hits EPERM; the old `close()` swallowed that and left the profile behind, ten
// megabytes per run, once in every five to ten runs on DESKTOP-OKF8SI2.
//
// Each run gets a temp directory of its own, so a profile another run — or
// another job on the same machine — left in the shared temp directory cannot be
// mistaken for ours.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CHILD = path.join(HERE, "profile-child.mjs");

function run(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CHILD, ...args], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("exit", (code) => resolve({ code, stdout, stderr }));
  });
}

function scratch() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "wayfarer-profile-"));
}

function profilesIn(dir) {
  return fs.readdirSync(dir).filter((n) => n.startsWith("wayfarer-browser-"));
}

async function withScratch(kind) {
  const tmp = scratch();
  try {
    return await kind({ TMP: tmp, TEMP: tmp, TMPDIR: tmp }, tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test("a gate that passes leaves no profile in the temp directory", async () => {
  await withScratch(async (env, tmp) => {
    // Three runs, because the leak was a race: one clean run proves little.
    for (let i = 0; i < 3; i++) {
      const { code, stdout } = await run([], env);
      assert.equal(code, 0, stdout);
      const profile = /^profile (.+)$/m.exec(stdout)?.[1]?.trim();
      assert.ok(profile?.startsWith(tmp), `no profile path under the temp directory: ${stdout}`);
      assert.match(stdout, new RegExp(`^removed true `, "m"), stdout);
      assert.equal(fs.existsSync(profile), false, `profile left behind: ${profile}`);
      assert.deepEqual(profilesIn(tmp), []);
    }
  });
});

test("a gate that fails an assertion leaves no profile either", async () => {
  await withScratch(async (env, tmp) => {
    const { code, stdout } = await run(["fail"], env);
    assert.equal(code, 1, stdout);
    assert.match(stdout, /^FAIL  /m, stdout);
    assert.equal(profilesIn(tmp).length, 0, `profiles left behind: ${profilesIn(tmp)}`);
  });
});

test("a browser that never opens a debugging port leaves no profile", async () => {
  await withScratch(async (env, tmp) => {
    // Node cannot accept Chrome's flags, so the launch times out — the path
    // that used to kill the child and throw without touching the profile.
    const { code, stderr } = await run([], { ...env, CHROME: process.execPath });
    assert.notEqual(code, 0, stderr);
    assert.match(stderr, /did not open a debugging port/, stderr);
    assert.equal(profilesIn(tmp).length, 0, `profiles left behind: ${profilesIn(tmp)}`);
  });
});
