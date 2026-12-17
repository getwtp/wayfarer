// Peak resident memory of the browser process tree, measured from the driver.
//
// A case that asks for a memory figure is the case that streams a body larger
// than the worker's buffer, and the question is whether the figure moved with
// the body. The tree is every process descended from this one: the browsers the
// harness launches are children of the driver, and their own helpers are
// grandchildren.
//
// Linux reads /proc; Windows asks CIM for the same map. Any other platform
// reports no figure rather than a wrong one, and the check says so instead of
// passing quietly.

import fs from "node:fs";
import { execFile } from "node:child_process";

const PAGE = 4096;

function linuxTree() {
  const parent = new Map();
  const rss = new Map();
  for (const name of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    let stat;
    let statm;
    try {
      stat = fs.readFileSync(`/proc/${name}/stat`, "utf8");
      statm = fs.readFileSync(`/proc/${name}/statm`, "utf8");
    } catch {
      continue; // the process ended between the listing and the read
    }
    const close = stat.lastIndexOf(")");
    if (close < 0) continue;
    const ppid = Number(stat.slice(close + 2).split(" ")[1]);
    parent.set(Number(name), ppid);
    rss.set(Number(name), Number(statm.split(" ")[1]) * PAGE);
  }
  const inside = new Set([process.pid]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const [pid, ppid] of parent) {
      if (!inside.has(pid) && inside.has(ppid)) {
        inside.add(pid);
        grew = true;
      }
    }
  }
  let total = 0;
  for (const pid of inside) total += rss.get(pid) ?? 0;
  return total;
}

function windowsTree() {
  const command = [
    "$items = Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,WorkingSetSize",
    `$ids = @(${process.pid})`,
    "do { $add = @($items | Where-Object { $ids -contains $_.ParentProcessId -and $ids -notcontains $_.ProcessId } | ForEach-Object { $_.ProcessId }); $ids += $add } while ($add.Count -gt 0)",
    "($items | Where-Object { $ids -contains $_.ProcessId } | Measure-Object WorkingSetSize -Sum).Sum",
  ].join("; ");
  return new Promise((resolve) => {
    execFile(
      "powershell",
      ["-NoProfile", "-NonInteractive", "-Command", command],
      { windowsHide: true },
      (_err, stdout) => resolve(Number(String(stdout).trim()) || 0),
    );
  });
}

const supported = process.platform === "linux" || process.platform === "win32";

async function treeRss() {
  if (process.platform === "linux") return linuxTree();
  if (process.platform === "win32") return windowsTree();
  return null;
}

const mib = (bytes) => Math.round((bytes / (1024 * 1024)) * 10) / 10;

/**
 * Samples the tree until `stop()`. The baseline is the first sample, taken
 * before the case navigates; the figure is the peak delta over it, which is the
 * memory the body cost rather than the browser's resting size.
 */
export function startRssSampler(intervalMs = 150) {
  if (!supported) return { stop: () => null };
  let baseline = null;
  let peak = 0;
  let running = false;
  const sample = async () => {
    if (running) return;
    running = true;
    try {
      const bytes = await treeRss();
      if (bytes === null) return;
      if (baseline === null) baseline = bytes;
      if (bytes > peak) peak = bytes;
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => {
    sample().catch(() => {});
  }, intervalMs);
  return {
    stop() {
      clearInterval(timer);
      if (baseline === null || peak === 0) return null;
      return {
        host: process.env.HOSTNAME ?? null,
        baselineMiB: mib(baseline),
        peakMiB: mib(peak),
        deltaMiB: mib(peak - baseline),
      };
    },
  };
}
