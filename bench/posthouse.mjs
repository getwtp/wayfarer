// Where the Rust relay is, now that it is its own repository (getwtp/posthouse).
//
// A checkout of the contract alone has no binary. `POSTHOUSE_BIN` names one (its
// siblings, `posthouse-client` and `posthouse-wt-client`, are looked for beside
// it); `POSTHOUSE_DIR` names a checkout; without either, the fallbacks are the
// sibling checkout `../posthouse` and the `posthouse/` directory the CI job
// checks the pinned tag out into.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const EXE = process.platform === "win32" ? ".exe" : "";

export function posthouseRoot() {
  const candidates = process.env.POSTHOUSE_DIR
    ? [process.env.POSTHOUSE_DIR]
    : [path.join(ROOT, "..", "posthouse"), path.join(ROOT, "posthouse")];
  return candidates.find((dir) => fs.existsSync(path.join(dir, "Cargo.toml")));
}

/// The path to one of this relay's binaries.
export function posthouseBinary(name = "posthouse") {
  const dirs = [];
  if (process.env.POSTHOUSE_BIN) dirs.push(path.dirname(process.env.POSTHOUSE_BIN));
  const root = posthouseRoot();
  if (root) dirs.push(path.join(root, "target", "release"), path.join(root, "target", "debug"));
  for (const dir of dirs) {
    const candidate = path.join(dir, `${name}${EXE}`);
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(
    `no ${name}: build it (cargo build --release in getwtp/posthouse), ` +
      `or set POSTHOUSE_DIR to that checkout or POSTHOUSE_BIN to the binary`,
  );
}
