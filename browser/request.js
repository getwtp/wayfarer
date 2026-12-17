// The request half of the worker: which methods it carries, how much of a body
// it will hold, and the head it rebuilds for the target.
//
// A body is read whole before a stream is opened, because the channel speaks
// HTTP/1.1 with a length and nothing here can promise to finish a body it has
// stopped reading. The bound is therefore stated and refused, not truncated:
// a request that is too large fails at the page with a sentence, and the origin
// never sees a half-written request.

export const REQUEST_CAP = 1024 * 1024;

// Methods with a body that are worth carrying. CONNECT and TRACE are not
// requests a page can make through fetch, and a tunnel is not this path's job.
const CARRYABLE = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);

// Methods whose content-length is worth stating even when the body is empty, so
// an origin cannot read a zero-length POST as a request still to come.
const WITH_LENGTH = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export const isCarryable = (method) => CARRYABLE.has(method);

export const notCarried = (method) =>
  new Response(`wayfarer: ${method} cannot be carried\n`, { status: 405 });

export function tooLarge(cap = REQUEST_CAP) {
  return new Response(`wayfarer: request body over ${cap} bytes\n`, { status: 413 });
}

const EMPTY = new Uint8Array(0);

/**
 * Reads a request body, or refuses it once it passes `cap` bytes.
 *
 * The stream is cancelled on refusal so the browser stops producing into a body
 * nobody will send, and the caller gets `tooLarge` instead of a partial array.
 */
export async function readRequest(request, cap = REQUEST_CAP) {
  if (!request.body) return { bytes: EMPTY, tooLarge: false };
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > cap) {
      await reader.cancel().catch(() => {});
      return { bytes: null, tooLarge: true };
    }
    chunks.push(value);
  }
  return { bytes: concat(chunks), tooLarge: false };
}

function concat(chunks) {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

// The page's headers belong to the page's request. The worker rebuilds only the
// ones it is responsible for, and drops a few it cannot honour yet:
//   host, connection and the rest of hop-by-hop: rebuilt below or meaningless
//   user-agent: the corpus tells traffic the worker carried from traffic that
//     escaped to the origin by this exact value, so it stays ours
//   cookie: the jar supplies the target origin's; the harness's are never forwarded
//   accept-encoding: there is no decompressor here, so ask for identity and pass
//     the bytes through as they arrive
//   content-length: the worker knows the body it buffered, so it states that
//     number rather than trusting a length that described a different encoding
export const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const NOT_FORWARDED = new Set([...HOP_BY_HOP, "host", "user-agent", "cookie", "accept-encoding", "content-length"]);

export function requestHead(request, target, { cookie = null, length = 0 } = {}) {
  const lines = [
    `${request.method} ${target.pathname}${target.search} HTTP/1.1`,
    `Host: ${target.host}`,
    `User-Agent: wayfarer-browser/0.1`,
    `Connection: close`,
  ];
  if (cookie) lines.push(`Cookie: ${cookie}`);
  if (length > 0 || WITH_LENGTH.has(request.method)) lines.push(`Content-Length: ${length}`);
  for (const [name, value] of request.headers) {
    if (NOT_FORWARDED.has(name.toLowerCase())) continue;
    lines.push(`${name}: ${value}`);
  }
  return lines.join("\r\n") + "\r\n\r\n";
}
