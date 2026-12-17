// A launch that fails says it failed at the launch, and says why.
//
// On 2026-12-17 two CI jobs went red on this and reported it as something else:
// `profile.test.mjs` failed "a gate that passes leaves no profile" when the gate
// could not start Chrome at all, and the reader of that assertion goes looking
// for a leak in the profile code. The launch is retried once, because the cause
// this code sees most on a hosted runner is a loaded machine rather than a
// breakage — and only the launch is retried, never anything a caller asserts.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { launchBrowser } from "./cdp.mjs";

// `CHROME` names the executable, and the launch passes browser flags to it, so
// the fake below is a shell script: `node` itself is the cheapest browser that
// refuses to start, and a script can count its own invocations.
async function withChrome(exe, fn) {
  const saved = process.env.CHROME;
  process.env.CHROME = exe;
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env.CHROME;
    else process.env.CHROME = saved;
  }
}

test("a browser that never starts is reported as two failed launches, with what it printed", async () => {
  // Node rejects the flags and exits at once, which is the shape of a browser
  // that dies rather than one that hangs: the failure has to arrive without
  // waiting out the deadline, and it has to carry the reason.
  await withChrome(process.execPath, async () => {
    const started = Date.now();
    await assert.rejects(launchBrowser, (err) => {
      assert.match(err.message, /the launch failed, not the gate/);
      assert.match(err.message, /after 2 launches/);
      assert.match(err.message, /attempt 1: the browser exited with code \d+/, err.message);
      assert.match(err.message, /attempt 2: /, err.message);
      assert.match(err.message, /it printed .+/, err.message);
      return true;
    });
    assert.ok(Date.now() - started < 10_000, `took ${Date.now() - started} ms`);
  });
});

test("a launch that fails once is retried on a fresh profile", { skip: process.platform === "win32" }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wayfarer-launch-"));
  const runs = path.join(root, "runs");
  const args = path.join(root, "args");
  const fake = path.join(root, "fake-chrome.sh");
  // The first invocation dies on purpose. Every later one opens the port file in
  // the profile it was handed and answers the version endpoint — all this code
  // asks of a browser — and closes itself once that answer has been read twice,
  // so `close()` does not have to wait out its kill deadline.
  fs.writeFileSync(
    fake,
    `#!/bin/sh
printf '%s\\n' "$@" >> '${args}'
n=$(cat '${runs}' 2>/dev/null || echo 0)
n=$((n + 1))
echo "$n" > '${runs}'
if [ "$n" -eq 1 ]; then echo "dying on purpose" >&2; exit 3; fi
profile=$(printf '%s\\n' "$@" | sed -n 's/^--user-data-dir=//p')
printf '%s\\n\\n' 39123 > "$profile/DevToolsActivePort"
exec node -e '
const http = require("node:http");
let served = 0;
const server = http.createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ webSocketDebuggerUrl: "ws://127.0.0.1:1/devtools/browser/x" }));
  if (++served === 2) server.close(() => process.exit(0));
});
server.listen(Number(process.argv[1]), "127.0.0.1");
' 39123
`,
    { mode: 0o755 },
  );

  await withChrome(fake, async () => {
    const browser = await launchBrowser();
    try {
      assert.equal(browser.port, 39123);
      assert.equal(fs.readFileSync(runs, "utf8").trim(), "2", "the launch was attempted twice");
      const profiles = fs
        .readFileSync(args, "utf8")
        .split("\n")
        .filter((line) => line.startsWith("--user-data-dir="));
      assert.equal(profiles.length, 2, "two launches, one profile each");
      assert.notEqual(profiles[0], profiles[1], "the retry got a profile of its own");
    } finally {
      await browser.close();
    }
  });
});
