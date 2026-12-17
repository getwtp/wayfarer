// The WTP core comes from its own repository — getwtp/translator — as a pinned
// release asset. Every host in this tree loads that file: the service worker,
// the C client's host, the relay's integration and soak tests, and the bench
// driver.
//
//   node browser/fetch-wtp.mjs                  // downloads browser/wtp.wasm if absent
//   node browser/fetch-wtp.mjs --force          // after a version bump
//   WTP_VERSION=v1.11.2 node browser/fetch-wtp.mjs --force

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const VERSION = process.env.WTP_VERSION ?? "v1.11.2";
const OUT = path.join(HERE, "wtp.wasm");
const URL = `https://github.com/getwtp/translator/releases/download/${VERSION}/wtp.wasm`;

if (fs.existsSync(OUT) && !process.argv.includes("--force")) {
  console.log(`wtp.wasm present (${VERSION})`);
  process.exit(0);
}

const response = await fetch(URL);
if (!response.ok) {
  console.error(`translator ${VERSION}: ${response.status} from ${URL}`);
  process.exit(1);
}
const bytes = new Uint8Array(await response.arrayBuffer());
fs.writeFileSync(OUT, bytes);
console.log(`wtp.wasm ${(bytes.length / 1024).toFixed(1)} KiB from ${VERSION}`);
