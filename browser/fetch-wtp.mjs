// The WTP core comes from its own repository — getwtp/translator — as a pinned
// release asset. Every host in this tree loads that file: the service worker,
// the C client's host, the relay's integration and soak tests, and the bench
// driver. The release also publishes wtp.names.json beside it, so a trap in the
// shipped module can be named where it happens.
//
//   node browser/fetch-wtp.mjs                  // downloads browser/wtp.wasm if absent
//   node browser/fetch-wtp.mjs --force          // after a version bump
//   WTP_VERSION=v1.11.2 node browser/fetch-wtp.mjs --force
//
// A pin from before releases published maps has no wtp.names.json: the wasm is
// fetched alone and that is reported, not failed.

import path from "node:path";
import { fileURLToPath } from "node:url";

import { fetchPinned } from "./release-asset.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

await fetchPinned({
  repo: "translator",
  version: process.env.WTP_VERSION ?? "v1.11.2",
  asset: "wtp.wasm",
  dir: HERE,
  force: process.argv.includes("--force"),
});
