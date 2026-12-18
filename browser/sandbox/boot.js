// What a page under /sw/ sees about itself.
//
// The worker injects this script first in every proxied HTML document, so it runs
// before any page script. It reads the one thing the browser will not let a page
// patch — its own `location` — works out the URL the document believes it is on,
// and then makes every other surface agree with that URL and with nothing else.
//
// Three rules decide what is here:
//
//   The believed URL is derived, never told. This script is handed no prefix and
//   no origin; it parses `location.href`, which it cannot change, so a page that
//   reads this file learns nothing a page could not already read.
//
//   A patch is a pure view. Every getter below closes over the believed URL and
//   the cookie snapshot and nothing mutable, so a page that saves a descriptor,
//   patches over it and puts it back gets the sandbox working again — and a second
//   copy of this script, loaded again by a page or by the worker, finds its own
//   marker and stands down rather than wrapping twice.
//
//   What cannot be patched is not pretended. `location` and `document.location`
//   are `[LegacyUnforgeable]`, so no page-side code can replace them; `import.meta`
//   is syntax, and a worker global's own location is unforgeable too. Those are
//   named in docs/design/008-origin-sandbox.md as an architecture problem, because
//   they are one: a document on the proxy origin cannot deny what origin it has.
//
// It is a classic script on purpose. A module is deferred, and a deferred patch
// arrives after the page's own code has already read the surfaces it was meant to
// answer for.

(() => {
  "use strict";

  // The measurement switch: the origin-leak harness turns the sandbox off in its
  // `exposed` pass so every surface can still be shown to carry the proxy origin.
  // It is set before the document exists, from the runner, and it is not a
  // security boundary — a page can strip every getter below out of its own realm
  // anyway. The token is the boundary.
  if (window.__wayfarerNoSandbox === true) return;

  const ABSOLUTE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
  const MARKER = "/sw/";
  const PATCHED = "__wayfarerPatched";
  const CHANNEL = "wayfarer-sandbox";

  // --- the URL the document believes it is on -------------------------------

  let outer;
  try {
    outer = new URL(String(location.href));
  } catch {
    return;
  }
  if (!outer.pathname.startsWith(MARKER)) return;
  const rest = outer.pathname.slice(MARKER.length);
  const cut = rest.indexOf("/");
  if (cut <= 0) return;
  const prefix = MARKER + rest.slice(0, cut) + "/";

  let tail;
  try {
    tail = decodeURIComponent(rest.slice(cut + 1));
  } catch {
    return;
  }
  let believed;
  try {
    if (ABSOLUTE.test(tail)) {
      believed = new URL(tail);
      if (outer.search && !tail.includes("?")) believed.search = outer.search;
    } else {
      believed = new URL(tail + outer.search, String(location.href));
    }
    if (outer.hash) believed.hash = outer.hash;
  } catch {
    return;
  }

  const proxyOrigin = outer.origin;
  const siteOrigin = believed.origin;
  const believedHref = believed.href;
  const dog = proxyOrigin + prefix;

  // --- /sw/<token>/<target> back to the URL the page would have had ----------

  /**
   * The shape `proxy-url.js` decodes, mirrored: the tail is one percent-encoded
   * segment, absolute or relative to the document, and the mapping is the same
   * answer for the same URL.
   */
  function unmap(value) {
    if (typeof value !== "string" || !value.startsWith(dog)) return value;
    let proxied;
    try {
      proxied = new URL(value);
    } catch {
      return value;
    }
    let decoded;
    try {
      decoded = decodeURIComponent(proxied.pathname.slice(prefix.length));
    } catch {
      return value;
    }
    if (decoded === "") decoded = "/";
    let next;
    try {
      if (ABSOLUTE.test(decoded)) {
        next = new URL(decoded);
        if (proxied.search && !decoded.includes("?")) next.search = proxied.search;
      } else {
        next = new URL(decoded + proxied.search, believedHref);
      }
    } catch {
      return value;
    }
    if (proxied.hash) next.hash = proxied.hash;
    // Only the site's own origin is this sandbox's to speak for: anything else
    // under the prefix is a URL the token would refuse, and is left as written.
    return next.origin === siteOrigin ? next.href : value;
  }

  // The same mapping inside a string: a stack line ends the match at its `:line:`
  // suffix, because the segment's alphabet has no colon in it.
  const IN_TEXT = new RegExp(
    dog.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "[A-Za-z0-9\\-_.!~*'()%]*",
    "g",
  );
  const unmapText = (text) => String(text).replace(IN_TEXT, (match) => unmap(match));

  // --- installing, twice-safely ---------------------------------------------

  function ownerOf(object, key) {
    for (let at = object; at; at = Object.getPrototypeOf(at)) {
      const found = Object.getOwnPropertyDescriptor(at, key);
      if (found) return { owner: at, found };
    }
    return null;
  }

  /**
   * Replaces one accessor with a getter that reads the native one through `read`,
   * keeping the native setter unless `write` says otherwise.
   */
  function wrap(object, key, read, write) {
    const located = ownerOf(object, key);
    if (!located || typeof located.found.get !== "function") return false;
    if (located.found.get[PATCHED]) return true;
    const { owner, found } = located;
    const get = function () {
      return read(found.get.call(this), this);
    };
    Object.defineProperty(get, PATCHED, { value: true });
    const set = write ?? found.set;
    try {
      Object.defineProperty(owner, key, { configurable: true, enumerable: found.enumerable, get, set });
    } catch {
      return false;
    }
    return true;
  }

  // A page re-running this script (by hand, or because the worker injected it
  // again on a soft navigation) must not stack a second layer on the first: the
  // first layer is the one that already knows the believed URL.
  const first = ownerOf(Document.prototype, "URL");
  if (first && first.found.get && first.found.get[PATCHED]) return;

  const tag = document.currentScript;
  const bootUrl = tag && tag.src ? tag.src : "";

  // --- cookies, from the jar and back to it ---------------------------------

  const decoder = new TextDecoder();
  const encoder = new TextEncoder();

  let cookies = "";
  const snapshot = tag && tag.dataset ? tag.dataset.cookies : "";
  if (snapshot) {
    try {
      cookies = decoder.decode(bytesOf(atob(snapshot.replace(/-/g, "+").replace(/_/g, "/"))));
    } catch {
      cookies = "";
    }
  }

  function bytesOf(binary) {
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  }

  // The jar is in the worker and decides; this page holds a rendered view of it.
  // Reads are synchronous because `document.cookie` is, so a write reaches the jar
  // asynchronously and the view follows the jar's answer — the same lag a browser
  // has between a `Set-Cookie` and the next read.
  let port = null;
  let asked = 0;
  const waiting = new Map();

  function ask(message) {
    if (!port) return Promise.resolve(null);
    asked += 1;
    const id = asked;
    return new Promise((resolve) => {
      waiting.set(id, resolve);
      port.postMessage({ ...message, id });
    });
  }

  function connect() {
    const worker = navigator.serviceWorker && navigator.serviceWorker.controller;
    if (!worker) return;
    const channel = new MessageChannel();
    port = channel.port1;
    port.onmessage = (event) => {
      const answer = event.data;
      if (!answer || typeof answer !== "object") return;
      if (ArrayBuffer.isView(answer.cookies)) cookies = decoder.decode(answer.cookies);
      if (answer.id && waiting.has(answer.id)) {
        const done = waiting.get(answer.id);
        waiting.delete(answer.id);
        done(answer);
      }
    };
    worker.postMessage({ type: CHANNEL, op: "open" }, [channel.port2]);
  }

  // A write that sets nothing is not a write: `document.cookie = "x"` with no
  // "=" is dropped by every browser, and sending it would spend a round trip to
  // learn the view did not move.
  function writeCookie(value) {
    const text = String(value);
    if (!text.includes("=")) return;
    ask({ op: "set", cookie: encoder.encode(text) });
  }

  // --- per-document storage -------------------------------------------------

  // One map per document is one map per tab and per site: two tabs on the same
  // site are two documents, and a document is one origin. It is deliberately not
  // persisted — this is isolation, and what a page stores here it loses with the
  // tab, which is the priced half of "no site can read another's state".
  function storageFor() {
    const map = new Map();
    const api = {
      getItem(key) {
        const name = String(key);
        return map.has(name) ? map.get(name) : null;
      },
      setItem(key, value) {
        map.set(String(key), String(value));
      },
      removeItem(key) {
        map.delete(String(key));
      },
      clear() {
        map.clear();
      },
      key(index) {
        const at = Number(index);
        if (!Number.isInteger(at) || at < 0) return null;
        const keys = [...map.keys()];
        return at < keys.length ? keys[at] : null;
      },
    };
    Object.defineProperty(api, "length", { configurable: true, get: () => map.size });
    return new Proxy(api, {
      get(target, key) {
        if (typeof key !== "string" || key in target) return Reflect.get(target, key);
        return map.has(key) ? map.get(key) : undefined;
      },
      set(target, key, value) {
        if (typeof key !== "string" || key in target) return Reflect.set(target, key, value);
        map.set(key, String(value));
        return true;
      },
      has(target, key) {
        return typeof key === "string" && (key in target || map.has(key));
      },
      deleteProperty(target, key) {
        if (typeof key === "string") map.delete(key);
        return true;
      },
      ownKeys(target) {
        return [...map.keys(), ...Reflect.ownKeys(target)];
      },
      getOwnPropertyDescriptor(target, key) {
        if (typeof key === "string" && map.has(key)) {
          return { value: map.get(key), writable: true, enumerable: true, configurable: true };
        }
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
  }

  // --- stacks ---------------------------------------------------------------

  // V8 formats a stack through `Error.prepareStackTrace` when it is a function,
  // and `"    at " + site` is that formatting exactly (it carries the `async`
  // marker itself). Frames from this file are the sandbox's own — a wrapper of
  // `fetch` is not a frame of the page — so they are dropped, and every remaining
  // URL is mapped with the same function as everywhere else.
  const prepare = (error, sites) => {
    const head = String(error && error.name !== undefined ? error.name : "Error");
    const message = error && error.message !== undefined ? String(error.message) : "";
    const lines = [];
    for (const site of sites) {
      const file = typeof site.getFileName === "function" ? site.getFileName() : null;
      if (bootUrl && file === bootUrl) continue;
      lines.push("    at " + unmapText(String(site)));
    }
    return (message === "" ? head : head + ": " + message) + (lines.length ? "\n" + lines.join("\n") : "");
  };
  try {
    Object.defineProperty(Error, "prepareStackTrace", {
      configurable: true,
      writable: true,
      value: prepare,
    });
  } catch {
    // A page that has frozen Error keeps the native stacks: mapping is the only
    // thing lost, and a page that freezes it is asking for that.
  }

  // --- the surfaces ---------------------------------------------------------

  const constantUrl = (native) => (native === "" ? native : believedHref);

  wrap(Document.prototype, "URL", constantUrl);
  wrap(Document.prototype, "documentURI", constantUrl);
  wrap(Node.prototype, "baseURI", unmap);

  wrap(Document.prototype, "referrer", (value) => {
    if (!value) return value;
    if (value.startsWith(dog)) return unmap(value);
    // A referrer on the proxy origin that is not one of this site's own pages is
    // the shell's address, and a page here has no business learning it.
    return value.startsWith(proxyOrigin + "/") ? "" : value;
  });

  wrap(StyleSheet.prototype, "href", unmap);
  wrap(HTMLAnchorElement.prototype, "href", unmap);
  wrap(HTMLAreaElement.prototype, "href", unmap);
  wrap(HTMLFormElement.prototype, "action", unmap);
  wrap(HTMLInputElement.prototype, "formAction", unmap);
  wrap(HTMLButtonElement.prototype, "formAction", unmap);
  wrap(Response.prototype, "url", unmap);
  wrap(PerformanceEntry.prototype, "name", unmap);

  wrap(MessageEvent.prototype, "origin", (value) => (value === proxyOrigin ? siteOrigin : value));

  // `window.origin` is `[Replaceable]`, so an assignment must still take: this
  // keeps the native behaviour of "the page may shadow it".
  try {
    Object.defineProperty(window, "origin", {
      configurable: true,
      enumerable: true,
      get: () => siteOrigin,
      set: (value) => {
        Object.defineProperty(window, "origin", {
          configurable: true,
          enumerable: true,
          writable: true,
          value,
        });
      },
    });
  } catch {
    // Nothing to do: the value is a convenience, and the document's own URL is
    // the surface that matters.
  }

  wrap(Document.prototype, "cookie", () => cookies, function (value) {
    writeCookie(value);
  });

  // The sandbox's own script is not one of the page's resources. Hiding it here
  // keeps `PerformanceResourceTiming` a list of what the page asked for; the
  // entry itself would otherwise name the harness origin the page cannot see.
  for (const name of ["getEntries", "getEntriesByType", "getEntriesByName"]) {
    const native = Performance.prototype[name];
    if (typeof native !== "function") continue;
    const patched = function (...args) {
      const entries = native.apply(this, args);
      if (!bootUrl) return entries;
      // `entry.name` is the mapped getter, and an entry whose name it left alone
      // is one this script owns.
      return entries.filter((entry) => entry.name !== bootUrl);
    };
    Object.defineProperty(patched, PATCHED, { value: true });
    try {
      Object.defineProperty(Performance.prototype, name, {
        configurable: true,
        writable: true,
        value: patched,
      });
    } catch {
      // Measurements lose one row rather than the page losing its sandbox.
    }
  }

  for (const key of ["localStorage", "sessionStorage"]) {
    const storage = storageFor();
    try {
      Object.defineProperty(window, key, {
        configurable: true,
        enumerable: true,
        get: () => storage,
      });
    } catch {
      // A window that refuses the patch keeps the browser's per-origin storage:
      // the isolation gap is named in the design note rather than hidden.
    }
  }

  // A cookie the page's own request earns arrives with the response, so the view
  // is refreshed when a request finishes rather than only when the tab reloads.
  // Frames from this file are dropped from stacks, so a page's rejection reads
  // the same as it would with no sandbox in the way.
  const nativeFetch = window.fetch;
  if (typeof nativeFetch === "function") {
    const refresh = () => {
      ask({ op: "get" });
    };
    const fetchThrough = function (input, init) {
      const answer = nativeFetch(input, init);
      return answer.then(
        (response) => {
          refresh();
          return response;
        },
        (error) => {
          refresh();
          throw error;
        },
      );
    };
    try {
      Object.defineProperty(window, "fetch", {
        configurable: true,
        writable: true,
        value: fetchThrough,
      });
    } catch {
      // As above: the view then follows only document.cookie writes.
    }
  }

  const send = XMLHttpRequest.prototype.send;
  if (typeof send === "function") {
    const through = function (...args) {
      this.addEventListener("loadend", () => ask({ op: "get" }), { once: true });
      return send.apply(this, args);
    };
    try {
      Object.defineProperty(XMLHttpRequest.prototype, "send", {
        configurable: true,
        writable: true,
        value: through,
      });
    } catch {
      // Same trade as the two above.
    }
  }

  connect();

  // The tag stays out of the DOM: it is the worker's, not the page's, and a page
  // that lists `document.scripts` has no business seeing where the sandbox lives.
  if (tag && tag.parentNode) tag.parentNode.removeChild(tag);
})();
