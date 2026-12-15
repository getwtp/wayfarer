// The two things every corpus probe needs from the harness page: the URL shape
// it agrees with the worker on, and the frame the worker is serving inside.
//
// Shared by the synthetic tier (../run.mjs) and the live tier (live/probe.mjs)
// so a run cannot disagree with itself about what "the page" means.

import { collect } from "./collect.mjs";
import { PREFIX } from "../browser/rewrite.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const settledValue = (v) => v !== undefined && v !== null && v !== "" && v !== "pending";

export function harnessUrl(base, { relay, target, frame = true }) {
  const params = new URLSearchParams();
  if (relay) params.set("relay", relay);
  if (target) params.set("target", target);
  if (!frame) params.set("frame", "0");
  return `${base}/?${params}`;
}

/** Resolves with the frame the worker is serving, or throws by the deadline. */
export async function waitForFrame(page, deadline) {
  let status = "starting…";
  for (;;) {
    status = await Promise.race([
      page.evaluate(() => document.getElementById("status")?.textContent ?? ""),
      sleep(2000).then(() => ""),
    ]);
    if (/^failed:/.test(status)) throw new Error(status);
    const frame = page.frames().find((f) => f.url().includes(PREFIX));
    if (frame) return frame;
    if (Date.now() > deadline) throw new Error(`no worker frame; harness status: ${status}`);
    await sleep(100);
  }
}

/**
 * Waits for a complete document, and for a settle fact when the case names one.
 *
 * The probe is raced against a timer because a frame that is navigating, or a
 * worker stream that never answers, leaves evaluate() pending: without the race
 * the deadline below is never reached and the run hangs instead of failing.
 */
export async function settleFrame(frame, settle, deadline) {
  let snapshot;
  for (;;) {
    snapshot = await Promise.race([
      frame.evaluate(collect).catch(() => null),
      sleep(2000).then(() => null),
    ]);
    if (snapshot && snapshot.ready === "complete") {
      if (!settle) return snapshot;
      // "pending" is the placeholder a fixture page starts with, so it means
      // "the page has not finished" rather than "the page is done saying this".
      if (settle.fact && settledValue(snapshot.facts[settle.fact])) return snapshot;
      if (settle.marker && snapshot.markers[settle.marker] !== undefined) return snapshot;
    }
    if (Date.now() > deadline) {
      if (!snapshot) throw new Error("the worker frame never answered");
      return snapshot;
    }
    await sleep(150);
  }
}
