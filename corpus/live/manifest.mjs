// The manifest is the live tier's only input and its record book: a run reads
// each origin's URL and expectation, and writes back one observed entry per
// origin — what this engine saw, on this date, with the owner if it failed.
//
// `observed` is never written from belief: only from a run.

import fs from "node:fs";

const FILE = new URL("../origins.json", import.meta.url);

export function loadManifest(file = FILE) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

export function chooseOrigins(manifest, only) {
  const all = manifest.origins ?? [];
  if (!only) return all;
  const wanted = String(only).split(",").filter(Boolean);
  const selected = all.filter((origin) => wanted.includes(origin.id));
  const found = new Set(selected.map((origin) => origin.id));
  const missing = wanted.filter((id) => !found.has(id));
  if (missing.length > 0) throw new Error(`no origin matches --origin=${missing.join(",")}`);
  return selected;
}

function failureNote(result) {
  const failed = (result.assertions ?? []).filter((a) => a.state !== "pass");
  if (failed.length === 0) return null;
  const first = failed[0];
  const got = typeof first.got === "string" ? first.got : JSON.stringify(first.got);
  return `${first.check}: ${String(got).slice(0, 160)}`;
}

function entryFor(result) {
  return {
    date: new Date().toISOString().slice(0, 10),
    engine: result.engine,
    state: result.state,
    loaded: result.loaded ?? null,
    contained: result.contained ?? null,
    owner: result.owner?.owner ?? null,
    note: failureNote(result),
  };
}

function merge(existing, fresh) {
  const kept = existing.filter((e) => !fresh.some((f) => f.date === e.date && f.engine === e.engine));
  return [...kept, ...fresh];
}

export function fill(manifest, results) {
  const fresh = new Map();
  for (const result of results) {
    const list = fresh.get(result.id) ?? [];
    list.push(entryFor(result));
    fresh.set(result.id, list);
  }
  const filled = structuredClone(manifest);
  for (const origin of filled.origins ?? []) {
    const entries = fresh.get(origin.id);
    if (entries) origin.observed = merge(origin.observed ?? [], entries);
  }
  return { manifest: filled, origins: fresh.size };
}

// Values stay on one line, arrays with the comma and space the manifest is
// written with.
function inline(value) {
  if (Array.isArray(value)) return `[${value.map(inline).join(", ")}]`;
  if (value && typeof value === "object") {
    const pairs = Object.entries(value).map(([key, item]) => `${JSON.stringify(key)}: ${inline(item)}`);
    return `{ ${pairs.join(", ")} }`;
  }
  return JSON.stringify(value);
}

// The closing bracket of the array that starts at `from`, string-aware so a
// bracket inside a note cannot end it early.
function findEnd(text, from) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === "[") depth++;
    else if (c === "]") {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

// The write-back is surgical: only each origin's own observed value is replaced,
// so a run is a diff of observations and not a reformat of fifty origins.
function withObserved(text, origin) {
  const idAt = text.indexOf(`"id": ${JSON.stringify(origin.id)}`);
  if (idAt < 0) return text;
  const keyAt = text.indexOf('"observed":', idAt);
  if (keyAt < 0) return text;
  const start = text.indexOf("[", keyAt);
  if (start < 0) return text;
  const end = findEnd(text, start);
  if (end < 0) return text;
  return text.slice(0, start) + inline(origin.observed) + text.slice(end);
}

export function writeManifest(manifest, file = FILE) {
  let text = fs.readFileSync(file, "utf8");
  for (const origin of manifest.origins ?? []) text = withObserved(text, origin);
  fs.writeFileSync(file, text);
}
