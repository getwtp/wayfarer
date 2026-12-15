// Builds the C HTTP client to WASM.
//
//   node c/build.mjs
//
// Needs clang with the wasm32 target and wasm-ld. Set CLANG / WASM_LD to point
// at them, or leave them on PATH or next to each other; the usual install
// locations are searched too because this machine keeps LLVM outside PATH.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BUILD = path.join(HERE, "build");
const SOURCES = ["wayfetch.c", "http.c", "url.c", "mem.c"];
const EXPORTS = ["wayfetch_begin", "wayfetch_step", "wayfetch_url_buf"];

function works(cmd, args) {
  const r = spawnSync(cmd, args, { stdio: "ignore" });
  return r.status === 0;
}

function pick(envName, names, args) {
  if (process.env[envName] && works(process.env[envName], args)) return process.env[envName];
  for (const name of names) if (works(name, args)) return name;
  return null;
}

function findClang() {
  const dirs = [
    "C:/Program Files/LLVM/bin",
    "C:/Program Files (x86)/LLVM/bin",
    path.join(os.homedir(), ".capy/work/tools"),
  ];
  const names = ["clang", "clang.exe", "clang.cmd"];
  const tools = path.join(os.homedir(), ".capy/work/tools");
  if (fs.existsSync(tools)) {
    for (const entry of fs.readdirSync(tools)) {
      if (entry.startsWith("clang+llvm-")) dirs.push(path.join(tools, entry, "bin"));
    }
  }
  const vs = "C:/Program Files/Microsoft Visual Studio";
  if (fs.existsSync(vs)) {
    for (const year of fs.readdirSync(vs)) {
      const llvm = path.join(vs, year);
      for (const edition of fs.existsSync(llvm) ? fs.readdirSync(llvm) : []) {
        dirs.push(path.join(llvm, edition, "VC/Tools/Llvm/x64/bin"));
      }
    }
  }
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (fs.existsSync(candidate) && works(candidate, ["--version"])) return candidate;
    }
  }
  return pick("CLANG", ["clang"], ["--version"]);
}

function findWasmLd(clang) {
  if (process.env.WASM_LD && works(process.env.WASM_LD, ["--version"])) return process.env.WASM_LD;
  const beside = path.join(path.dirname(clang), "wasm-ld.exe");
  if (fs.existsSync(beside)) return beside;
  const besideNoExt = path.join(path.dirname(clang), "wasm-ld");
  if (fs.existsSync(besideNoExt)) return besideNoExt;
  return pick("WASM_LD", ["wasm-ld", "wasm-ld.exe"], ["--version"]);
}

const clang = findClang();
if (!clang) {
  console.error("no clang found: install LLVM (https://releases.llvm.org) or set CLANG=/path/to/clang");
  process.exit(1);
}
const wasmLd = findWasmLd(clang);
if (!wasmLd) {
  console.error(`found ${clang} but no wasm-ld next to it: install lld or set WASM_LD`);
  process.exit(1);
}
console.log(`clang:   ${clang}`);
console.log(`wasm-ld: ${wasmLd}`);

fs.mkdirSync(BUILD, { recursive: true });
const objects = [];
for (const src of SOURCES) {
  const obj = path.join(BUILD, src.replace(/\.c$/, ".o"));
  const r = spawnSync(
    clang,
    [
      "--target=wasm32-unknown-unknown",
      "-O2",
      "-nostdlib",
      "-ffreestanding",
      "-Wall",
      "-Wextra",
      "-Werror",
      "-c",
      path.join(HERE, src),
      "-o",
      obj,
    ],
    { stdio: "inherit" },
  );
  if (r.status !== 0) process.exit(r.status ?? 1);
  objects.push(obj);
}

const wasmPath = path.join(BUILD, "wayfetch.wasm");
const link = spawnSync(
  wasmLd,
  [
    "--no-entry",
    "--allow-undefined",
    "--stack-first",
    "-z",
    "stack-size=131072",
    ...EXPORTS.map((name) => `--export=${name}`),
    ...objects,
    "-o",
    wasmPath,
  ],
  { stdio: "inherit" },
);
if (link.status !== 0) process.exit(link.status ?? 1);

const bytes = fs.readFileSync(wasmPath);
const module = new WebAssembly.Module(bytes);
const exports = WebAssembly.Module.exports(module).map((e) => e.name);
const missing = ["memory", ...EXPORTS].filter((name) => !exports.includes(name));
if (missing.length > 0) {
  console.error(`wayfetch.wasm is missing exports: ${missing.join(", ")}`);
  process.exit(1);
}
console.log(`built ${path.relative(process.cwd(), wasmPath)} (${bytes.length} bytes)`);
console.log(`exports: ${exports.join(", ")}`);
