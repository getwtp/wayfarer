// The capability a proxied URL carries: which origin this worker may reach on
// its behalf, where that document lives, and proof that this worker issued it.
//
// A page the worker proxied runs on the harness origin, so `/sw/...` is a URL it
// may write. Without a token the worker maps any target such a page names and
// attaches that target's stored cookie — an open proxy that carries credentials.
// The token binds one origin to one id, and a request for any other origin is
// refused before a cookie is looked up.
//
// The table is in memory on purpose. Page script on the shell origin can read
// IndexedDB and localStorage, so a token signed with a key parked there would be
// forgeable by exactly the pages this is built to stop. The price is named: when
// the browser stops the worker, every token it issued is gone and the shell binds
// its origins again, which is what an `unknown` phase tells it to do.
//
// A token is `wt1_<32 hex>.<base64url(origin)>`. The origin is in the text so a
// tampered token is recognisable, and the worker's own record is what decides:
// the encoded origin has to be the one inside that id, or the answer is a
// mismatch rather than a target somebody chose.
//
// `base` is the document this token was minted for. A URL a page leaves relative
// arrives as `/sw/<token>/img.png`, and it is resolved against the document the
// token was minted for — which is also how a relative URL is kept on the one
// origin the token binds.

export const TTL_MS = 60 * 60 * 1000;
export const MAX_TOKENS = 256;
// The handshake a shell runs before it opens a document (bind.js is the page's
// half of it).
export const BIND = "wayfarer-bind";
export const BOUND = "wayfarer-bound";
const PREFIX = "wt1_";

function hex(bytes) {
  let out = "";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
}

function encode(text) {
  let binary = "";
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decode(text) {
  const base = text.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base + "=".repeat((4 - (base.length % 4)) % 4));
  return new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)));
}

export function createTokens(now = () => Date.now()) {
  const issued = new Map();

  function recycle(at) {
    for (const [id, record] of issued) if (record.expires <= at) issued.delete(id);
    while (issued.size >= MAX_TOKENS) issued.delete(issued.keys().next().value);
  }

  // One document, one token: the shell asks for the target it is about to open,
  // and the token remembers where that document is so the URLs it leaves
  // relative have something to resolve against.
  function mint(target, ttl = TTL_MS) {
    const at = now();
    recycle(at);
    const url = new URL(String(target));
    const origin = url.origin;
    const id = hex(crypto.getRandomValues(new Uint8Array(16)));
    const token = `${PREFIX}${id}.${encode(origin)}`;
    issued.set(id, { origin, base: url.href, token, expires: at + ttl });
    return { token, origin, base: url.href, expires: at + ttl };
  }

  // Three questions, three answers. An unknown id is a token this worker never
  // issued (or one it forgot when the browser stopped it); an expired one was
  // issued and has gone quiet; a mismatch is a token whose encoded origin is not
  // the origin its id was bound to. None of them names an origin, so a refusal
  // is not an oracle for which origins are bound.
  function verify(text) {
    if (typeof text !== "string" || !text.startsWith(PREFIX)) return { ok: false, phase: "token-unknown" };
    const dot = text.indexOf(".");
    if (dot < 0) return { ok: false, phase: "token-unknown" };
    const id = text.slice(PREFIX.length, dot);
    const record = issued.get(id);
    if (!record) return { ok: false, phase: "token-unknown" };
    let origin;
    try {
      origin = decode(text.slice(dot + 1));
    } catch {
      return { ok: false, phase: "token-mismatch" };
    }
    if (origin !== record.origin) return { ok: false, phase: "token-mismatch" };
    const at = now();
    if (record.expires <= at) {
      issued.delete(id);
      return { ok: false, phase: "token-expired" };
    }
    // A token in use does not age out from under a page loading its images: the
    // window closes an hour after the last request, not an hour after the bind.
    record.expires = at + TTL_MS;
    return { ok: true, origin, base: record.base, token: record.token, expires: record.expires };
  }

  // The document moved inside its origin. The next relative URL a page leaves
  // resolves against where the document is now, not where it was opened.
  function navigate(text, target) {
    const id = text.slice(PREFIX.length, text.indexOf("."));
    const record = issued.get(id);
    if (record && record.origin === target.origin) record.base = target.href;
  }

  return { mint, verify, navigate, size: () => issued.size };
}
