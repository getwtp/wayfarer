// The browser path's TLS comes from its own repository now — getwtp/wtls — as a
// pinned release asset, not as a crate built from this tree.
//
//   node browser/fetch-wtls.mjs            # downloads browser/wtls.wasm if absent
//   node browser/fetch-wtls.mjs --force    # after a version bump
//   WTLS_VERSION=v0.2.0 node browser/fetch-wtls.mjs --force
//
// The tag is the pin. Bumping it is a commit that says what changed upstream.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const VERSION = process.env.WTLS_VERSION ?? "v0.1.3";
const OUT = path.join(HERE, "wtls.wasm");
const URL = `https://github.com/getwtp/wtls/releases/download/${VERSION}/wtls.wasm`;

if (fs.existsSync(OUT) && !process.argv.includes("--force")) {
  console.log(`wtls.wasm present (${VERSION})`);
  process.exit(0);
}

const response = await fetch(URL);
if (!response.ok) {
  console.error(`wtls ${VERSION}: ${response.status} from ${URL}`);
  process.exit(1);
}
const bytes = new Uint8Array(await response.arrayBuffer());
fs.writeFileSync(OUT, bytes);
console.log(`wtls.wasm ${(bytes.length / 1024).toFixed(1)} KiB from ${VERSION}`);
