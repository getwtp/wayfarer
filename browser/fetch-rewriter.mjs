// The body pass the worker runs comes from its own repository — getwtp/rewriter
// — as a pinned release asset.
//
//   node browser/fetch-rewriter.mjs                  # downloads if absent
//   node browser/fetch-rewriter.mjs --force          # after a version bump
//   REWRITER_VERSION=v0.2.0 node browser/fetch-rewriter.mjs --force

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const VERSION = process.env.REWRITER_VERSION ?? "v0.2.0";
const OUT = path.join(HERE, "rewriter.wasm");
const URL = `https://github.com/getwtp/rewriter/releases/download/${VERSION}/rewriter.wasm`;

if (fs.existsSync(OUT) && !process.argv.includes("--force")) {
  console.log(`rewriter.wasm present (${VERSION})`);
  process.exit(0);
}

const response = await fetch(URL);
if (!response.ok) {
  console.error(`rewriter ${VERSION}: ${response.status} from ${URL}`);
  process.exit(1);
}
const bytes = new Uint8Array(await response.arrayBuffer());
fs.writeFileSync(OUT, bytes);
console.log(`rewriter.wasm ${(bytes.length / 1024).toFixed(1)} KiB from ${VERSION}`);
