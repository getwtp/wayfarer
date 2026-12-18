// The body pass the worker runs comes from its own repository — getwtp/rewriter
// — as a pinned release asset, with its name map beside it.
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
// fetch rather than a page. The map that names a trap is checked the same way:
// its sha256 has to be the module's.

import path from "node:path";
import { fileURLToPath } from "node:url";

import { fetchPinned } from "./release-asset.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

// The pin, per release: tag, asset size, asset sha256. v0.2.1 is 1c9a89f.
const PIN = {
  "v0.2.0": { bytes: 75607, sha256: "62d5c77cca4751115e93fff6703c17f5b3fac9312148aa57426941e7a529ad1c" },
  "v0.2.1": { bytes: 79099, sha256: "1f06fabce8449542da19e17bcc645008ea08b852c1e3171157302aa7569990d9" },
};

const version = process.env.REWRITER_VERSION ?? "v0.2.1";

await fetchPinned({
  repo: "rewriter",
  version,
  asset: "rewriter.wasm",
  pin: PIN[version] ?? null,
  dir: HERE,
  force: process.argv.includes("--force"),
});
