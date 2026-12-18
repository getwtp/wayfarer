// The worker's half of the origin sandbox.
//
// Two jobs, both bounded by the same rule: a proxied document is one origin and
// one tab. The first is the script tag `sandbox/boot.js` starts every proxied HTML
// navigation with, carrying the document's cookie snapshot as base64url bytes in
// an attribute — bytes, not JSON, because the snapshot is page data. The second is
// the channel that page's `document.cookie` talks over: writes go into the jar the
// worker already keeps, and reads come back as the jar's own answer.
//
// Which origin a channel speaks for is decided here, from the client's URL and the
// token in it. A page that opens its own port and names someone else's origin is
// answered for the origin its own URL is bound to — the page's claim is never read.
//
// This module registers its own listeners; it does not touch navigation, sessions
// or the bind handshake, which belong to sw.js.

import { targetFor } from "../proxy-url.js";

const CHANNEL = "wayfarer-sandbox";
const SCRIPT = "/sandbox/boot.js";
// A cookie string is bounded at 4 KiB by every browser; a write past this is not
// a cookie and is dropped rather than carried into a `Cookie:` line later.
const WRITE_CAP = 4096;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function base64(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function view(jar, origin, path) {
  return encoder.encode(jar.headerFor(origin, path) ?? "");
}

// The document a message came from, and the origin its own URL is bound to.
function bound(client, tokens) {
  if (!client || typeof client.url !== "string") return null;
  let url;
  try {
    url = new URL(client.url);
  } catch {
    return null;
  }
  const parsed = targetFor(url.pathname, url.search, tokens);
  if (!parsed.ok) return null;
  return { origin: parsed.target.origin, path: parsed.target.pathname || "/" };
}

export function attachSandbox({ scope, jar, tokens }) {
  scope.addEventListener("message", (event) => {
    const data = event.data;
    if (!data || data.type !== CHANNEL) return;
    const port = event.ports && event.ports[0];
    if (!port) return;
    const where = bound(event.source, tokens);
    // A client this worker is not carrying gets nothing: the channel answers only
    // for a document under a token this worker issued.
    if (!where) return;
    port.onmessage = (message) => answer(port, where, message.data);
    port.postMessage({ cookies: view(jar, where.origin, where.path) });
  });

  function answer(port, where, data) {
    if (!data || typeof data !== "object") return;
    if (data.op === "set") {
      const bytes = data.cookie;
      if (ArrayBuffer.isView(bytes) && bytes.byteLength > 0 && bytes.byteLength <= WRITE_CAP) {
        jar.store(where.origin, [decoder.decode(bytes)]);
      }
      port.postMessage({ id: data.id, cookies: view(jar, where.origin, where.path) });
      return;
    }
    port.postMessage({ id: data.id, cookies: view(jar, where.origin, where.path) });
  }

  /**
   * The mapped document with the sandbox's own script first in it.
   *
   * The insertion is after the doctype, so the parser's mode is unchanged, and
   * the tag is a classic script, so it runs before anything the page wrote. The
   * bytes are spliced, not decoded and re-encoded: this is the origin's document.
   */
  function enter(bytes, target) {
    const tag = lead(target);
    const at = insertAt(bytes, false);
    const out = new Uint8Array(bytes.length + tag.length);
    out.set(bytes.subarray(0, at), 0);
    out.set(tag, at);
    out.set(bytes.subarray(at), at + tag.length);
    return out;
  }

  /** The tag on its own, which is what a body too big to hold is opened with. */
  function lead(target) {
    const cookie = jar.headerFor(target.origin, target.pathname || "/") ?? "";
    return encoder.encode(
      `<script src="${SCRIPT}" data-cookies="${base64(encoder.encode(cookie))}"></script>`,
    );
  }

  /**
   * The same tag, in front of a body that is being streamed: a document past
   * BODY_CAP is never held whole, so its leading bytes are held instead, until
   * the doctype's end is known (often a chunk later), and the tag goes exactly
   * where `enter` puts it. A start tag before the doctype is what puts the
   * parser in quirks mode, and a streamed document is no exception.
   */
  function stream(bytes, target) {
    const tag = lead(target);
    const reader = bytes.getReader();
    let head = new Uint8Array(0);
    let ended = false;
    let placed = false;

    const place = (controller, at) => {
      placed = true;
      if (at > 0) controller.enqueue(head.subarray(0, at));
      controller.enqueue(tag);
      if (at < head.length) controller.enqueue(head.subarray(at));
      head = null;
    };

    return new ReadableStream({
      async pull(controller) {
        while (!placed) {
          const at = insertAt(head, !ended);
          if (at >= 0) {
            place(controller, at);
            return;
          }
          const { value, done } = await reader.read();
          if (done) ended = true;
          else head = concat(head, value);
        }
        const { value, done } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      },
      cancel(reason) {
        return reader.cancel(reason);
      },
    });
  }

  return { enter, lead, stream };
}

const SPACE = new Set([0x09, 0x0a, 0x0c, 0x0d, 0x20]);
// How far a streamed document's leading bytes are held while the doctype is
// still arriving, so the carry is bounded: every doctype and every run of
// leading whitespace a parser would honour is far inside this, and a body that
// has not named a doctype by here has none.
const HEAD_CAP = 4096;

/**
 * Where the document's own content starts: after a doctype, or after a BOM.
 * `-1` means these bytes do not decide it yet: more may still arrive, which is
 * what a stream says and a held body does not.
 */
function insertAt(bytes, more) {
  let at = 0;
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) at = 3;
  else if (more && bytes.length < 3 && bytes[0] === 0xef) return -1;
  let probe = at;
  while (probe < bytes.length && SPACE.has(bytes[probe])) probe++;
  if (probe === bytes.length) return more && bytes.length < HEAD_CAP ? -1 : at;
  for (let i = 0; i < DOCTYPE.length; i++) {
    if (probe + i === bytes.length) return more && bytes.length < HEAD_CAP ? -1 : at;
    if ((bytes[probe + i] | 0x20) !== DOCTYPE[i]) return at;
  }
  // Past `<!doctype`: the insertion is after its closing `>`.
  let scan = probe + DOCTYPE.length;
  while (scan < bytes.length && bytes[scan] !== 0x3e) scan++;
  if (scan < bytes.length) return scan + 1;
  return more && bytes.length < HEAD_CAP ? -1 : at;
}

const DOCTYPE = [..."<!doctype"].map((character) => character.charCodeAt(0));

function concat(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}
