// Who may ask the worker to mint a token.
//
// Minting is the one call that turns this worker from a proxy into an open one:
// a token binds one origin to one document, and the jar answers under the origin
// the token names, so a token for somebody else's origin is that origin's
// content — with its cookies — handed to a page the worker was merely carrying.
//
// The check used to accept any client that was `top-level` and whose URL was not
// under /sw/. A page the worker proxied runs on the same origin and can write
// /sw/ URLs, so it opened `/sw` or `/swx` as a top-level window — neither path is
// under /sw/ — and minted a token for any origin it named. Measured, not argued:
// browser/mint-gate.mjs, which spends the token against a second origin and reads
// the cookie the jar held for it.
//
// The identity that closes it is the shell's own document, declared in the
// worker's script URL when the shell registers (`/sw.js?relay=…&shell=/`), and
// only a top-level client at that path may mint. `/sw`, `/swx` and `about:blank`
// fail by construction rather than by enumeration, and copying the query string
// does not help: the path has to be the shell's.
//
// A path cannot stop the last shape on its own — a proxied page opening the shell
// document and scripting it, which is ordinary same-origin scripting. That is why
// the shell is served with `Cross-Origin-Opener-Policy: same-origin`: measured in
// Chrome, the opener's `eval` and `document` both throw SecurityError and the
// shell's client cannot be borrowed. browser/serve.mjs sets it for the harness; a
// host with its own shell has to set it there too.
//
// The two refusals name a phase and never an origin, like the token refusals: the
// worker was not told which document is its shell, or this client is not it.

export const SHELL_PARAM = "shell";

// Where a shell's own document may live: an absolute path on this origin, and
// never inside the prefix it is supposed to be asking permission for.
const PROXIED = "/sw/";

/** The shell path the worker was configured with, or why it has none. */
export function shellOf(workerHref) {
  let url;
  try {
    url = new URL(String(workerHref));
  } catch {
    return { ok: false, phase: "no-shell" };
  }
  const shell = url.searchParams.get(SHELL_PARAM);
  if (!shell || !shell.startsWith("/") || shell.startsWith("//")) return { ok: false, phase: "no-shell" };
  if (shell === "/sw" || shell.startsWith(PROXIED)) return { ok: false, phase: "no-shell" };
  return { ok: true, path: shell };
}

/**
 * Whether this client may be minted for, and which refusal if it may not.
 *
 * `source` is the `Client` the message came from: a URL and a frame type, no
 * secret. Everything it can claim, a page on this origin can also claim — which
 * is why the path is the shell's and the shell is not scriptable.
 */
export function mayMint(source, workerHref) {
  const shell = shellOf(workerHref);
  if (!shell.ok) return shell;
  if (!source || typeof source.url !== "string") return { ok: false, phase: "not-the-shell" };
  if (source.frameType !== "top-level") return { ok: false, phase: "not-the-shell" };
  let asked;
  try {
    asked = new URL(source.url);
  } catch {
    return { ok: false, phase: "not-the-shell" };
  }
  if (asked.pathname !== shell.path) return { ok: false, phase: "not-the-shell" };
  return { ok: true };
}
