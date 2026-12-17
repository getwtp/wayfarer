// The shape of a proxied URL: /sw/<token>/<target>.
//
// The token is the worker's permission for one origin and one document. It goes
// in the path, in front of the target, so that everything relative inside a
// proxied page resolves back through the same permission — and so that the
// request line the origin sees is the target's path and nothing else. A worker
// that forwarded this URL's path instead of the target's would hand the origin
// the token, which is why the request-line test builds a real token and asserts
// it does not appear.
//
// The target the shell writes is one percent-encoded segment, which is what makes
// `..` useless to a page: from /sw/<token>/<one segment> a relative URL can only
// move within /sw/<token>/, and /sw/<token>/../x is /sw/x — a token nobody
// issued. The redirection a page can still attempt (`//host/x`, a dot-heavy
// path, a raw absolute URL) is resolved here and then refused unless the origin
// it lands on is the origin the token is bound to.
//
// Three refusals, three names: a token this worker never issued, one it issued
// that has gone quiet, and one whose encoded origin is not the origin its id is
// bound to. They answer different questions — re-bind, re-bind, and do not do
// that again — and none of them names an origin, so a refusal is not a way to
// ask which origins are bound.

import { PREFIX } from "./rewrite.js";

export const PHASE_HEADER = "x-wayfarer-phase";

const SENTENCES = {
  "token-unknown": "the proxy token is not one this worker issued; bind this origin again",
  "token-expired": "the proxy token expired after an hour without a request; bind this origin again",
  "token-mismatch": "the proxy token is bound to a different origin",
};

export function refusal(phase) {
  const sentence = SENTENCES[phase] ?? SENTENCES["token-unknown"];
  return new Response(`wayfarer: ${phase}: ${sentence}\n`, {
    status: 403,
    headers: { "content-type": "text/plain; charset=utf-8", [PHASE_HEADER]: phase },
  });
}

const ABSOLUTE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

/**
 * Decodes a proxied URL into its target, or says why it will not.
 *
 * `outside` is not a refusal: it is a request the worker does not own.
 * `token-*` is answered with `refusal`; `bad-url` and `bad-scheme` keep the 400
 * they have always been.
 */
export function targetFor(pathname, search, tokens) {
  if (!pathname.startsWith(PREFIX)) return { ok: false, phase: "outside" };
  const rest = pathname.slice(PREFIX.length);
  const cut = rest.indexOf("/");
  if (cut <= 0) return { ok: false, phase: "token-unknown" };
  const token = rest.slice(0, cut);
  const verdict = tokens.verify(token);
  if (!verdict.ok) return verdict;

  let tail;
  try {
    // Decoded exactly once: a literal % in a target has to be escaped once more
    // by whoever built the URL, or it would decode twice.
    tail = decodeURIComponent(rest.slice(cut + 1));
  } catch {
    return { ok: false, phase: "bad-url" };
  }
  if (tail === "") tail = "/";

  let target;
  try {
    if (ABSOLUTE.test(tail)) {
      target = new URL(tail);
      if (search && !tail.includes("?")) target.search = search;
    } else {
      // A URL the page left relative — including a protocol-relative one, which
      // the browser would have resolved against the document. Resolved against
      // the document the token was minted for, which cannot change the origin;
      // the scheme-relative form lands on another origin and is refused below.
      target = new URL(tail + search, verdict.base);
    }
  } catch {
    return { ok: false, phase: "bad-url" };
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    return { ok: false, phase: "bad-scheme", scheme: target.protocol };
  }
  // The token named one origin; the URL lands on another. This is the request
  // that would turn a page's own permission into everyone's.
  if (target.origin !== verdict.origin) return { ok: false, phase: "token-mismatch" };

  return {
    ok: true,
    target,
    token,
    // What a URL on this origin is mapped back into: the token travels with it,
    // so a rewritten link is still one this page may follow.
    prefix: `${PREFIX}${token}/`,
    expires: verdict.expires,
  };
}
