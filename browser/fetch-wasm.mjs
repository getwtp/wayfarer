// One command for every wasm this tree loads, so no entry point can forget one.
//
//   node browser/fetch-wasm.mjs
//
// Each artifact is a pinned release asset of its own repository:
// getwtp/translator, getwtp/wtls, getwtp/rewriter.

for (const name of ["wtp", "wtls", "rewriter"]) await import(`./fetch-${name}.mjs`);
