// The body pass the worker runs comes from its own repository — getwtp/rewriter
// — as a pinned release asset.
//
//   node browser/fetch-rewriter.mjs                  # downloads if absent
//   node browser/fetch-rewriter.mjs --force          # after a version bump
//   REWRITER_VERSION=v0.2.0 node browser/fetch-rewriter.mjs --force
//
// The tag is the pin, and the digest is what the pin means: a release asset can
// be replaced under its tag, and this file is where a tab's body pass comes
// from. v0.2.1 is the release where a response body could steer the pass across
// origins — `/a/../../evil.example/x` was emitted inside the prefix as written,
// and a browser collapsing the dot segments read `evil.example` as the path the
// worker then decoded. The bytes are checked here, so a wrong one fails the
// fetch rather than a page.

import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const VERSION = process.env.REWRITER_VERSION ?? "v0.2.1";
const OUT = path.join(HERE, "rewriter.wasm");
const URL = `https://github.com/getwtp/rewriter/releases/download/${VERSION}/rewriter.wasm`;

// The pin, per release: tag, asset size, asset sha256. v0.2.1 is 1c9a89f.
const PIN = {
  "v0.2.0": { bytes: 75607, sha256: "62d5c77cca4751115e93fff6703c17f5b3fac9312148aa57426941e7a529ad1c" },
  "v0.2.1": { bytes: 79099, sha256: "1f06fabce8449542da19e17bcc645008ea08b852c1e3171157302aa7569990d9" },
};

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
const digest = createHash("sha256").update(bytes).digest("hex");
const pin = PIN[VERSION];
if (pin) {
  if (bytes.length !== pin.bytes || digest !== pin.sha256) {
    console.error(
      `rewriter ${VERSION}: the asset is not the pinned one — ${bytes.length} bytes, sha256 ${digest}; pinned ${pin.bytes} bytes, sha256 ${pin.sha256}`,
    );
    process.exit(1);
  }
} else {
  console.log(`rewriter ${VERSION}: no pin recorded here — fetched ${bytes.length} bytes, sha256 ${digest}`);
}
fs.writeFileSync(OUT, bytes);
console.log(`rewriter.wasm ${(bytes.length / 1024).toFixed(1)} KiB from ${VERSION}, sha256 ${digest}`);
