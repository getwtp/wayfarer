// The browser path's TLS comes from its own repository now — getwtp/wtls — as a
// pinned release asset, not as a crate built from this tree. The release also
// publishes wtls.names.json, the build's own answer for the function index a
// trap reports, so a trap in the shipped module can be named where it happens.
//
//   node browser/fetch-wtls.mjs            # downloads browser/wtls.wasm if absent
//   node browser/fetch-wtls.mjs --force    # after a version bump
//   WTLS_VERSION=v0.2.0 node browser/fetch-wtls.mjs --force
//
// The tag is the pin. Bumping it is a commit that says what changed upstream.
// A pin from before releases published maps has no wtls.names.json: the wasm is
// fetched alone and that is reported, not failed.

import path from "node:path";
import { fileURLToPath } from "node:url";

import { fetchPinned } from "./release-asset.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

await fetchPinned({
  repo: "wtls",
  version: process.env.WTLS_VERSION ?? "v0.1.3",
  asset: "wtls.wasm",
  dir: HERE,
  force: process.argv.includes("--force"),
});
