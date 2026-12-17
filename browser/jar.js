// A cookie jar for the worker.
//
// The pages the worker serves live on the harness origin, so the browser's own
// jar is the wrong one: a target origin's cookie must never look like a harness
// cookie, and a harness cookie must never go upstream. This jar holds target
// origins' cookies, keyed by hostname, and nothing else.
//
// Keyed by origin, not hostname: the caller is the worker, the origin is the one
// its token is bound to, and two ports on one host are two sites with two
// credential sets. A jar keyed by host hands the cookie of :8080 to :9090.
//
// Scope is deliberate: name, value, Path, Domain (same-site only), Max-Age or
// Expires, and Secure. `HttpOnly` is recorded and ignored because there is no
// page script on the target origin to hide a cookie from yet, and `SameSite` is
// not modelled because every request here goes to the origin the page already
// came from. `Secure` is recorded but not enforced: this build cannot speak TLS
// to an origin, so requiring it would silently drop most real cookies. That
// trade belongs to the cookie model, not to this module, and is named here
// rather than hidden.

const MAX_PER_HOST = 64;
const MAX_BYTES = 8 * 1024;

const keyOf = (cookie) => `${cookie.name}\u0000${cookie.path}`;

// A field value may carry no control byte: below 0x20 one is a line terminator or
// a header boundary wherever the value lands, and a cookie's name and value are
// what the next request's `Cookie:` line is built from. HTAB stays, because a
// field value may legally contain one.
const CONTROL = /[\u0000-\u0008\u000a-\u001f\u007f]/;
const isFieldValue = (value) => typeof value === "string" && !CONTROL.test(value);

function pathMatches(cookiePath, requestPath) {
  if (cookiePath === "/") return true;
  if (requestPath === cookiePath) return true;
  const prefix = cookiePath.endsWith("/") ? cookiePath : `${cookiePath}/`;
  return requestPath.startsWith(prefix);
}

export function createJar(now = () => Date.now()) {
  const hosts = new Map();

  function parse(header, host) {
    const [pair, ...attrs] = header.split(";").map((part) => part.trim());
    const at = pair.indexOf("=");
    if (at <= 0) return null;
    const name = pair.slice(0, at);
    const value = pair.slice(at + 1);
    // A control byte in either half — a bare LF most of all — makes this field
    // unusable rather than part of the value: the name and value are what the
    // next request's `Cookie:` line is built from, and a line terminator in one
    // of them ends that line early at the origin.
    if (!isFieldValue(name) || !isFieldValue(value)) return null;
    const cookie = {
      name,
      value,
      path: "/",
      expires: null,
      secure: false,
    };
    for (const attr of attrs) {
      const split = attr.indexOf("=");
      const name = (split < 0 ? attr : attr.slice(0, split)).toLowerCase();
      const value = split < 0 ? "" : attr.slice(split + 1);
      if (name === "path" && value.startsWith("/")) {
        cookie.path = value;
      } else if (name === "domain" && value) {
        const domain = value.replace(/^\./, "").toLowerCase();
        if (host !== domain && !host.endsWith(`.${domain}`)) return null;
      } else if (name === "max-age" && /^-?\d+$/.test(value)) {
        cookie.expires = now() + Number(value) * 1000;
      } else if (name === "expires" && cookie.expires === null) {
        const when = Date.parse(value);
        if (!Number.isNaN(when)) cookie.expires = when;
      } else if (name === "secure") {
        cookie.secure = true;
      }
    }
    return cookie;
  }

  function trim(jar) {
    while (jar.size > MAX_PER_HOST) jar.delete(jar.keys().next().value);
    let bytes = 0;
    for (const cookie of jar.values()) bytes += cookie.name.length + cookie.value.length;
    while (bytes > MAX_BYTES && jar.size > 0) {
      const first = jar.keys().next().value;
      const cookie = jar.get(first);
      bytes -= cookie.name.length + cookie.value.length;
      jar.delete(first);
    }
  }

  const hostOf = (origin) => new URL(origin).hostname.toLowerCase();

  return {
    store(origin, headers) {
      if (!headers || headers.length === 0) return;
      const jar = hosts.get(origin) ?? new Map();
      for (const header of headers) {
        const cookie = parse(header, hostOf(origin));
        if (!cookie) continue;
        const key = keyOf(cookie);
        if (cookie.expires !== null && cookie.expires <= now()) {
          jar.delete(key);
          continue;
        }
        jar.set(key, cookie);
      }
      trim(jar);
      hosts.set(origin, jar);
    },

    headerFor(origin, path) {
      const jar = hosts.get(origin);
      if (!jar) return null;
      const live = [];
      for (const [key, cookie] of jar) {
        if (cookie.expires !== null && cookie.expires <= now()) {
          jar.delete(key);
          continue;
        }
        if (pathMatches(cookie.path, path)) live.push(cookie);
      }
      if (live.length === 0) return null;
      live.sort((a, b) => b.path.length - a.path.length);
      return live.map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
    },

    size(origin) {
      return hosts.get(origin)?.size ?? 0;
    },
  };
}
