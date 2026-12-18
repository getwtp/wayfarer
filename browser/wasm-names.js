// Name a trap. A release module is published stripped, so a trap reports a
// function index and stops there — `RuntimeError: unreachable at
// wasm-function[1701]` — and the index alone says nothing about what ran.
//
// Every wasm release publishes `<module>.names.json` beside `<module>.wasm`:
// the index space of that exact binary, taken from the same compiler run, with
// the index a trap reports as its key. `fetch-*.mjs` fetches it and
// `describesModule` is the check that it is the map of the bytes beside it.
//
//   resolveName(map, 1701)  -> { found: true, name: "__rustc::__rust_abort", … }
//
// Resolution never guesses. An index the build did not name comes back
// `found: false` with the reason — "unnamed" and "outside the module" are
// different answers — so a reader can tell "we do not know" from a name.

export function resolveName(map, index) {
  if (!Number.isInteger(index) || index < 0) {
    return { found: false, name: null, message: `index ${index} is not a function index` };
  }
  const name = map.names[index];
  if (name !== undefined) return { found: true, name, message: `${index} -> ${name}` };
  if (index >= map.functions) {
    return {
      found: false,
      name: null,
      message: `index ${index} is outside ${map.module}, which has ${map.functions} functions`,
    };
  }
  return { found: false, name: null, message: `function ${index} of ${map.module} is unnamed` };
}

// The map's own claim about the bytes it describes: the module's name and the
// sha256 of the published wasm. A map that fails this is not a map of this
// module, however well-formed it looks, and answering from it would be a
// confidently wrong name.
export function describesModule(map, module, sha256) {
  if (!map || typeof map !== "object") return { ok: false, message: "the map is not an object" };
  if (map.module !== module) {
    return { ok: false, message: `the map describes ${map.module}, not ${module}` };
  }
  if (typeof map.sha256 !== "string" || map.sha256.toLowerCase() !== String(sha256).toLowerCase()) {
    return {
      ok: false,
      message: `the map is for a module with sha256 ${map.sha256}, and ${module} is ${sha256}`,
    };
  }
  if (!map.names || typeof map.names !== "object" || !Number.isInteger(map.functions)) {
    return { ok: false, message: `the map for ${module} carries no function index space` };
  }
  return {
    ok: true,
    message: `${map.module} sha256 ${map.sha256}, ${map.named} of ${map.functions} functions named`,
  };
}
