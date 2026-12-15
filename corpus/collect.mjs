// The one page-side probe the corpus has. It returns facts, never verdicts:
// element text for anything a fixture marked with data-wf, plus the generic
// evidence (title, body text, images, resources, cookies) that a real page
// offers when we cannot annotate it at all.
//
// It runs inside the frame the worker is serving, and it is serialised by
// Playwright, so it must not close over anything.

export function collect() {
  const facts = {};
  for (const el of document.querySelectorAll("[data-wf]")) {
    facts[el.getAttribute("data-wf")] = (el.textContent ?? "").trim();
  }
  const markers = window.__wf && typeof window.__wf === "object" ? window.__wf : {};
  const images = [...document.images].map((img) => ({
    src: img.currentSrc || img.src,
    ok: img.complete && img.naturalWidth > 0,
  }));
  const resources = performance
    .getEntriesByType("resource")
    .map((entry) => ({
      name: entry.name,
      start: Math.round(entry.startTime),
      ms: Math.round(entry.duration),
    }));
  return {
    url: location.href,
    title: document.title,
    ready: document.readyState,
    text: (document.body?.textContent ?? "").trim().slice(0, 400),
    background: getComputedStyle(document.body).backgroundColor,
    facts,
    markers,
    images,
    resources,
    cookie: document.cookie,
  };
}
