// The pinned release asset, and the name map its release publishes beside it.
//
// A wasm release publishes `<module>.names.json` next to `<module>.wasm`: the
// function index space of that exact binary, so a trap that reports
// `wasm-function[1701]` can be answered without rebuilding the release tree.
// Both are fetched through the one pinned tag this file is handed, over the
// download path these scripts already used, and the map is written where the
// shell reads the wasm from.
//
// A tag published before releases carried maps has none. That is not an error:
// a build must not fail on an older pin, so the wasm stands alone and one line
// says so. A map that does not describe the bytes it sits beside is refused.

import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

import { describesModule } from "./wasm-names.js";

const RELEASES = "https://github.com/getwtp";

const kib = (bytes) => `${(bytes / 1024).toFixed(1)} KiB`;

export const digestOf = (bytes) => createHash("sha256").update(bytes).digest("hex");

export async function fetchPinned({ repo, version, asset, pin = null, dir, force = false }) {
  const wasmPath = path.join(dir, asset);
  const mapAsset = asset.replace(/\.wasm$/, ".names.json");
  const mapPath = path.join(dir, mapAsset);
  const tag = `${RELEASES}/${repo}/releases/download/${version}`;

  const kept = fs.existsSync(wasmPath) && !force;
  let bytes;
  if (kept) {
    bytes = fs.readFileSync(wasmPath);
    console.log(`${asset} present (${version})`);
  } else {
    bytes = await download(`${tag}/${asset}`, `${repo} ${version}`);
    const digest = digestOf(bytes);
    if (pin && (bytes.length !== pin.bytes || digest !== pin.sha256)) {
      console.error(
        `${repo} ${version}: the asset is not the pinned one — ${bytes.length} bytes, sha256 ${digest}; pinned ${pin.bytes} bytes, sha256 ${pin.sha256}`,
      );
      process.exit(1);
    }
    if (!pin) console.log(`${repo} ${version}: no pin recorded here — fetched ${bytes.length} bytes, sha256 ${digest}`);
    fs.writeFileSync(wasmPath, bytes);
    console.log(`${asset} ${kib(bytes.length)} from ${version}${pin ? `, sha256 ${digest}` : ""}`);
  }

  await keepNameMap({ tag, version, asset, mapAsset, mapPath, digest: digestOf(bytes), force });
  return bytes;
}

async function keepNameMap({ tag, version, asset, mapAsset, mapPath, digest, force }) {
  if (!force && fs.existsSync(mapPath)) {
    let existing = null;
    try {
      existing = JSON.parse(fs.readFileSync(mapPath, "utf8"));
    } catch {
      existing = null;
    }
    if (existing?.sha256?.toLowerCase() === digest) {
      console.log(`${mapAsset} present (${version})`);
      return;
    }
    console.log(`${mapAsset} does not describe ${asset} on disk; fetching the one for ${version}`);
  }

  const response = await fetch(`${tag}/${mapAsset}`).catch((error) => {
    // A local build with the wasm already in place must not need the network
    // for a map it cannot reach.
    fs.rmSync(mapPath, { force: true });
    console.log(`${version}: ${mapAsset} could not be fetched (${error.message}); ${asset} stands alone`);
    return null;
  });
  if (response === null) return;
  if (!response.ok) {
    fs.rmSync(mapPath, { force: true });
    console.log(
      `${version}: no ${mapAsset} beside ${asset} (${response.status}); ${asset} stands alone`,
    );
    return;
  }

  const text = await response.text();
  let map;
  try {
    map = JSON.parse(text);
  } catch {
    map = null;
  }
  const verdict = describesModule(map, asset, digest);
  if (!verdict.ok) {
    fs.rmSync(mapPath, { force: true });
    console.error(`${version}: refusing ${mapAsset} — ${verdict.message}`);
    process.exit(1);
  }

  fs.writeFileSync(mapPath, `${text.trimEnd()}\n`);
  console.log(`${mapAsset} ${kib(text.length)} from ${version}, ${verdict.message}`);
}

async function download(url, who) {
  const response = await fetch(url);
  if (!response.ok) {
    console.error(`${who}: ${response.status} from ${url}`);
    process.exit(1);
  }
  return new Uint8Array(await response.arrayBuffer());
}
