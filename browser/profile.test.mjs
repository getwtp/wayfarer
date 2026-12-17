// A browser gate must not leave its Chrome profile in the temp directory.
//
// On Windows the profile directory stays open after the browser process exits,
// so a removal that runs right after the kill hits EPERM; the old `close()`
// swallowed that and left the profile behind, ten megabytes per run, once in
// every five to ten runs on DESKTOP-OKF8SI2.
//
// Every run gets a temp directory of its own, so a profile another run left
// cannot be mistaken for this one's, and a failure names the run and prints
// what that run said.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CHILD = path.join(HERE, "profile-child.mjs");

function run(args, tmp, extraEnv) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CHILD, ...args], {
      env: { ...process.env, TMP: tmp, TEMP: tmp, TMPDIR: tmp, ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("exit", (code) => resolve({ code, stdout, stderr }));
  });
}

function profilesIn(dir) {
  return fs.readdirSync(dir).filter((n) => n.startsWith("wayfarer-browser-"));
}

// The scratch root is removed the same way a profile is: to a deadline, not on
// the first attempt. A loaded machine can hold the directory a moment longer
// than the last child took to exit, and a cleanup error would fail the test for
// a reason that is not the test's.
async function withScratch(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wayfarer-profile-"));
  try {
    return await fn(root);
  } finally {
    const deadline = Date.now() + 30_000;
    for (;;) {
      try {
        fs.rmSync(root, { recursive: true, force: true });
        break;
      } catch (err) {
        if (err.code === "ENOENT" || Date.now() > deadline) throw err;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  }
}

// One run in a temp directory nothing else shares, checked for a profile.
async function oneRun(root, name, args, extraEnv = {}) {
  const tmp = path.join(root, name);
  fs.mkdirSync(tmp);
  const { code, stdout, stderr } = await run(args, tmp, extraEnv);
  const profile = /^profile (.+)$/m.exec(stdout)?.[1]?.trim();
  const left = profilesIn(tmp);
  return { code, stdout, stderr, tmp, profile, left };
}

test("a gate that passes leaves no profile in the temp directory", async () => {
  await withScratch(async (root) => {
    // Three runs, because the leak was a race: one clean run proves little.
    for (let i = 0; i < 3; i++) {
      const r = await oneRun(root, `pass-${i}`, []);
      // Both streams: a gate that could not start a browser exits nonzero with
      // nothing on stdout, and reporting stdout alone made that read as a leak.
      assert.equal(r.code, 0, `exit ${r.code}\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
      assert.ok(r.profile?.startsWith(r.tmp), `no profile path under the temp directory: ${r.stdout}`);
      assert.match(r.stdout, /^removed true /m, r.stdout);
      assert.equal(fs.existsSync(r.profile), false, `profile left behind: ${r.profile}`);
      assert.deepEqual(r.left, [], `run ${i} left ${r.left.join(", ")}: ${r.stdout}`);
    }
  });
});

test("a gate that fails an assertion leaves no profile either", async () => {
  await withScratch(async (root) => {
    const r = await oneRun(root, "fail", ["fail"]);
    assert.equal(r.code, 1, `exit ${r.code}\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
    assert.match(r.stdout, /^FAIL  /m, r.stdout);
    assert.deepEqual(r.left, [], `left ${r.left.join(", ")}: ${r.stdout}`);
  });
});

test("a browser that never opens a debugging port leaves no profile", async () => {
  await withScratch(async (root) => {
    // Node cannot accept Chrome's flags, so the launch times out — the path
    // that used to kill the child and throw without touching the profile.
    const r = await oneRun(root, "wedge", [], { CHROME: process.execPath });
    assert.notEqual(r.code, 0, r.stderr);
    assert.match(r.stderr, /did not open a debugging port/, r.stderr);
    assert.deepEqual(r.left, [], `left ${r.left.join(", ")}: ${r.stderr}`);
  });
});
