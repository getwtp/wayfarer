// The page's side of the bind handshake with the worker.
//
// A page asks for a token for the document it is about to open, as a whole URL:
// the token binds the origin and remembers the document, which is what lets the
// page's relative URLs resolve back through the same permission. The worker mints
// only if the asking client is the shell — top-level, and not itself under /sw/ —
// so the answer is either a token or a reason. Both shells use this (the harness page here and
// demo-proxy's chrome), so there is one implementation of the handshake and one
// place to change it.

import { BIND, BOUND } from "./token.js";

export async function bindOrigin(target, { container = navigator.serviceWorker, timeout = 5000, ttl } = {}) {
  let wanted;
  try {
    wanted = new URL(target, location.href).href;
  } catch {
    return { ok: false, reason: "bad-origin" };
  }
  const ready = await container.ready.catch(() => null);
  const worker = container.controller ?? ready?.active;
  if (!worker) return { ok: false, reason: "no-worker" };
  const channel = new MessageChannel();
  const answer = new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ ok: false, reason: "no-answer" }), timeout);
    channel.port1.onmessage = (event) => {
      clearTimeout(timer);
      resolve(event.data && typeof event.data === "object" ? event.data : { ok: false, reason: "no-answer" });
    };
  });
  worker.postMessage({ type: BIND, target: wanted, ttl }, [channel.port2]);
  const reply = await answer;
  if (reply.type !== BOUND) return { ok: false, reason: "no-answer" };
  return reply;
}
