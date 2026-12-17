// One minimal run of a browser gate, for `profile.test.mjs`: launch a browser,
// load a page, assert on it, and leave through the same try/finally the real
// gates use. The argument `fail` makes the assertion throw, the way a failing
// gate does.
//
// This is not a gate itself; run it only through the test.

import { launchBrowser, openPage, poll } from "./cdp.mjs";

const mode = process.argv[2] ?? "pass";

let failed = 0;
async function test(name, fn) {
  try {
    const note = await fn();
    console.log(`PASS  ${name}${note ? `  (${note})` : ""}`);
  } catch (err) {
    failed++;
    console.log(`FAIL  ${name}  (${err.message})`);
  }
}

const browser = await launchBrowser();
console.log(`profile ${browser.profile}`);

try {
  await test("a page in the browser", async () => {
    const page = await openPage(browser, "data:text/html,<title>wayfarer profile</title>");
    try {
      const title = await poll(
        page,
        "document.title",
        (t) => mode !== "fail" && t === "wayfarer profile",
        3_000,
      );
      return `title "${title}"`;
    } finally {
      page.close();
    }
  });
} finally {
  const { removed, profile } = await browser.close();
  console.log(`removed ${removed} ${profile}`);
}

console.log(`\n${failed === 0 ? 1 : 0}/1 passed`);
process.exit(failed === 0 ? 0 : 1);
