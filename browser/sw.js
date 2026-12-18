// The service worker: the browser's side of the proxy.
//
// It owns the network. A request under /sw/<token>/<absolute target url> is
// decoded back to a target the token is bound to, carried over a WTP stream
// through the relay — raw for http://, wrapped in TLS 1.3 from wtls.wasm for
// https:// — and answered with the origin's response, streamed. Nothing in this
// file reads a page: the URLs that point at the target are mapped instead of
// copied — Location and Refresh here, and a body by the rewriter crate, which
// rewrite.js calls. A page whose subresources are relative works as-is: relative
// URLs resolve inside /sw/<token>/, straight back here.
//
// The token is what makes this a proxy rather than a hole. A page the worker
// proxied runs on the harness origin, so /sw/... is a URL it is allowed to
// write; the token is what says which origin it may reach, and it is minted only
// for a top-level client that is not itself proxied (token.js, proxy-url.js).

import { RelaySession } from "./wtp.js";
import { decoderFor, bodyType, readBody, concatAll } from "./body.js";
import { createJar } from "./jar.js";
import { plainChannel, secureChannel } from "./channel.js";
import { HOP_BY_HOP, REQUEST_CAP, isCarryable, notCarried, readRequest, requestHead, tooLarge } from "./request.js";
import { PREFIX, mapUrl, mapRefresh, mapBody, openStream } from "./rewrite.js";
import { BIND, BOUND, TTL_MS, createTokens } from "./token.js";
import { targetFor, refusal } from "./proxy-url.js";
import { findHeadEnd, headLines, isFieldValue } from "./head.js";
import { mayMint } from "./bind-gate.js";
import { attachSandbox } from "./sandbox/attach.js";

const params = new URL(self.location.href).searchParams;
const RELAY = params.get("relay") ?? "ws://127.0.0.1:8081";
// The carrier the page asked for: the v1 WebSocket by default, or a WebTransport
// connection named by its url and the digest of the certificate the relay
// printed (draft 02 §3.5.1).
const session = new RelaySession(RELAY, "/wtp.wasm", {
  carrier: params.get("carrier") ?? "websocket",
  wtUrl: params.get("wt"),
  wtHash: params.get("wt-hash"),
  // Breadcrumbs around the ABI, off unless the worker itself was registered
  // with `?crumbs=1`. The switch lives in the registration, which a page cannot
  // write, so a proxied page can neither turn it on nor read whether it is on.
  crumbs: params.get("crumbs") === "1",
});
const encoder = new TextEncoder();
const jar = createJar();
const tokens = createTokens();
// The origin sandbox: the tag a proxied document starts with, and the channel its
// `document.cookie` talks over. It owns its own listeners and reads nothing here.
const sandbox = attachSandbox({ scope: self, jar, tokens });

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("message", (event) => {
  const data = event.data;
  if (!data || data.type !== BIND) return;
  const answer = bindOrigin(event.source, data.target ?? data.origin, data.ttl);
  const port = event.ports && event.ports[0];
  if (port) port.postMessage(answer);
  else event.source?.postMessage(answer);
});

// Only the shell asks. A proxied page shares this origin and can create `/sw` and
// `/swx` clients — neither of them under /sw/ — so "not under the prefix" is not
// an identity: bind-gate.js decides which document is the shell, and answers with
// a phase rather than a yes.
function bindOrigin(source, target, ttl) {
  const gate = mayMint(source, self.location.href);
  if (!gate.ok) return { type: BOUND, ok: false, reason: gate.phase };
  let wanted;
  try {
    wanted = new URL(String(target));
  } catch {
    return { type: BOUND, ok: false, reason: "bad-origin" };
  }
  if (wanted.protocol !== "http:" && wanted.protocol !== "https:") {
    return { type: BOUND, ok: false, reason: "bad-origin" };
  }
  // A shell may ask for a shorter window than the default — that is how the
  // expiry answer is reachable in a test instead of an hour later. It can only
  // shorten its own token, and it cannot ask at all from under /sw/.
  const minted = tokens.mint(wanted, Number.isFinite(ttl) ? Math.max(1000, Math.min(ttl, TTL_MS)) : undefined);
  return {
    type: BOUND,
    ok: true,
    token: minted.token,
    origin: minted.origin,
    expires: minted.expires,
  };
}

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (!url.pathname.startsWith(PREFIX)) return;
  event.respondWith(proxy(event.request));
});

async function proxy(request) {
  const url = new URL(request.url);
  const parsed = targetFor(url.pathname, url.search, tokens);
  if (!parsed.ok) {
    if (parsed.phase === "bad-url") return new Response("wayfarer: bad proxy path\n", { status: 400 });
    if (parsed.phase === "bad-scheme") {
      return new Response(`wayfarer: ${parsed.scheme} is not proxied\n`, { status: 400 });
    }
    return refusal(parsed.phase);
  }
  const { target, prefix, token } = parsed;
  if (!isCarryable(request.method)) return notCarried(request.method);
  // Where the document is, for the URLs it leaves relative. Only a navigation
  // moves it: an image request must not become the base for the next relative
  // URL on the page.
  if (request.mode === "navigate") tokens.navigate(token, target);
  const secure = target.protocol === "https:";
  const port = Number(target.port || (secure ? 443 : 80));

  // A body is held whole and bounded before a stream is opened, so an origin
  // never sees a request whose length the worker cannot honour.
  // Read a clone, not the request itself: a browser that re-issues a POST to
  // follow a 307 re-sends the request it handed the worker, and WebKit will not
  // re-send a body whose stream this code has already read. The clone leaves the
  // original untouched, so the second leg still has its bytes.
  const carried =
    request.method === "GET" || request.method === "HEAD"
      ? { bytes: null, tooLarge: false }
      : await readRequest(request.clone());
  if (carried.tooLarge) return tooLarge(REQUEST_CAP);

  let channel;
  try {
    await session.ready();
    const stream = session.open(target.hostname, port);
    channel = secure
      ? await secureChannel(session, stream, target.hostname)
      : plainChannel(session, stream);
  } catch (err) {
    return new Response(`wayfarer: ${err.message}\n`, { status: 502 });
  }

  try {
    const body = carried.bytes ?? new Uint8Array(0);
    const head = requestHead(request, target, {
      // The jar answers for the origin the token is bound to — which is this
      // target's origin only because the check above said so.
      cookie: jar.headerFor(target.origin, target.pathname),
      length: body.length,
    });
    await channel.write(encoder.encode(head));
    if (body.length > 0) await channel.write(body);
    const { status, statusText, headers, framing, cookies, first } = await readHead(channel, target, prefix);
    jar.store(target.origin, cookies);
    // A HEAD response is the head it just read and nothing else: closing here
    // is what keeps the origin from holding a stream open for a body no page
    // asked for.
    if (request.method === "HEAD") {
      channel.close();
      return new Response(null, { status, statusText, headers });
    }
    if (status === 204 || status === 304) {
      channel.close();
      return new Response(null, { status, statusText });
    }
    const type = status === 200 ? bodyType(headers) : null;
    if (type) {
      const body = await readBody(channel, framing, first);
      if (body.done) {
        // A pass that cannot run — an unbuilt rewriter.wasm, or a body it
        // refuses — serves the origin's bytes instead of failing the page. The
        // reason is the rewriter's own code, so it names the fix: a bad origin
        // and a full buffer used to look the same from here.
        const mapped = await mapBody(type, concatAll(body.queue), target, prefix).catch((err) => {
          console.warn(`${target}: ${err.message}`);
          return null;
        });
        if (mapped) {
          // A document is sandboxed; a stylesheet or a JSON body is not. The tag
          // goes in as bytes, after the doctype, before anything the page wrote.
          const body = request.mode === "navigate" && type === "html" ? sandbox.enter(mapped, target) : mapped;
          // The bytes are ours now, so the origin's validators no longer
          // describe them.
          headers.delete("etag");
          headers.delete("content-md5");
          headers.set("content-length", String(body.length));
          return new Response(body, { status, statusText, headers });
        }
      } else {
        // Past the buffer: the same grammar runs over the stream, so a body
        // bigger than BODY_CAP is mapped instead of being passed through. The
        // length is ours now and the origin's validators no longer describe
        // these bytes, so both leave the response.
        const pass = await openStream(type, target, prefix).catch((err) => {
          console.warn(`${target}: ${err.message}`);
          return null;
        });
        if (pass) {
          headers.delete("etag");
          headers.delete("content-md5");
          headers.delete("content-length");
          return new Response(sandboxed(rewrittenBody(channel, framing, first, body, pass, target), request, type, target), {
            status,
            statusText,
            headers,
          });
        }
      }
      return new Response(sandboxed(streamBody(channel, framing, first, body), request, type, target), {
        status,
        statusText,
        headers,
      });
    }
    return new Response(sandboxed(streamBody(channel, framing, first), request, type, target), { status, statusText, headers });
  } catch (err) {
    channel.close();
    return new Response(`wayfarer: ${err.message}\n`, { status: 502 });
  }
}


// A body too big to hold is streamed, so it cannot be spliced; the tag is put in
// front of the stream instead. The rule is the same one the buffered path
// follows � a proxied document is sandboxed, a stylesheet or a JSON body is not.
function sandboxed(bytes, request, type, target) {
  return request.mode === "navigate" && type === "html" ? sandbox.stream(bytes, target) : bytes;
}

function concat(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

async function readHead(channel, target, prefix) {
  let buf = new Uint8Array(0);
  for (;;) {
    const chunk = await channel.read();
    if (chunk.length === 0) throw new Error("stream ended before the response headers");
    buf = concat(buf, chunk);
    const end = findHeadEnd(buf);
    if (end) {
      const text = new TextDecoder("latin1").decode(buf.subarray(0, end.at));
      return { ...parseHead(text, target, prefix), first: buf.subarray(end.at + end.skip) };
    }
    if (buf.length > 65_536) throw new Error("response headers too large");
  }
}

function parseHead(text, target, prefix) {
  const lines = headLines(text);
  const m = /^HTTP\/1\.[01] (\d{3})(?: (.*))?$/.exec(lines[0]);
  if (!m) throw new Error("bad status line");
  const status = Number(m[1]);
  const statusText = m[2] ?? "";
  const headers = new Headers();
  // Framing is read before hop-by-hop headers are dropped: transfer-encoding is
  // hop-by-hop on the wire but it is exactly what tells us how to read the body.
  const framing = { chunked: false, contentLength: null };
  // Set-Cookie belongs to the target origin's jar, never to the Response: the
  // browser would either ignore it or file it under the harness's origin.
  const cookies = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    // A field whose value carries a control byte has no meaning this worker can
    // carry: it is a line terminator somewhere, so it is dropped rather than
    // passed on in a shape the next hop reads differently.
    if (!isFieldValue(name) || !isFieldValue(value)) continue;
    if (name === "set-cookie") {
      cookies.push(value);
      continue;
    }
    if (name === "transfer-encoding" && value.toLowerCase().includes("chunked")) framing.chunked = true;
    if (name === "content-length" && /^\d+$/.test(value)) framing.contentLength = Number(value);
    if (HOP_BY_HOP.has(name)) continue;
    headers.append(name, value);
  }
  // A redirect is resolved by the browser against this harness origin, so a
  // root-absolute Location leaves /sw/ and lands on our own 404. Map URLs that
  // point at the target back inside the prefix; everything else stays as sent.
  const location = headers.get("location");
  if (location !== null) headers.set("location", mapUrl(location, target, prefix));
  const refresh = headers.get("refresh");
  if (refresh !== null) headers.set("refresh", mapRefresh(refresh, target, prefix));

  return { status, statusText, headers, framing, cookies };
}

// A body past the cap, rewritten as it streams. The pieces the worker already
// read are fed to the pass first, then every decoded piece on the wire. A pass
// that refuses mid-body is the one failure this path can have: what it has
// already emitted is mapped, so the rest is passed through unchanged and the
// reason is logged instead of serving half a mapped document silently.
function rewrittenBody(channel, framing, first, pre, pass, target) {
  const decoder = pre.decoder;
  const queue = [];
  let done = pre.done;
  let broken = false;
  let closed = false;

  const push = (piece) => {
    if (piece.length === 0) return;
    if (broken) {
      queue.push(piece);
      return;
    }
    try {
      const out = pass.push(piece);
      if (out.length > 0) queue.push(out);
    } catch (err) {
      broken = true;
      console.warn(`${target}: ${err.message}; the rest of the body is passed through`);
      queue.push(piece);
    }
  };

  const finish = () => {
    if (closed) return;
    closed = true;
    if (!broken) {
      try {
        const tail = pass.end();
        if (tail.length > 0) queue.push(tail);
      } catch (err) {
        console.warn(`${target}: ${err.message}; the tail was passed through`);
      }
    }
    const skipped = pass.skipped();
    if (skipped > 0) console.warn(`${target}: ${skipped} bytes were over the pass's carry and were not mapped`);
    pass.close();
    channel.close();
  };

  for (const piece of pre.queue) push(piece);
  if (pre.done) finish();

  return new ReadableStream({
    async pull(controller) {
      try {
        while (queue.length === 0 && !closed) {
          const bytes = await channel.read();
          if (bytes.length === 0) {
            decoder.end();
            finish();
            break;
          }
          const r = decoder.push(bytes);
          for (const piece of r.out) push(piece);
          if (r.done) finish();
        }
      } catch (err) {
        finish();
        controller.error(err);
        return;
      }
      if (queue.length > 0) controller.enqueue(queue.shift());
      if (closed && queue.length === 0) controller.close();
    },
    cancel() {
      finish();
    },
  });
}

function streamBody(channel, framing, first, pre) {
  const decoder = pre ? pre.decoder : decoderFor(framing);
  const queue = pre ? pre.queue : [];
  let done = pre ? pre.done : false;

  const finish = () => {
    if (done) return;
    done = true;
    channel.close();
  };
  const pushRaw = (bytes) => {
    if (done || bytes.length === 0) return;
    const r = decoder.push(bytes);
    for (const piece of r.out) if (piece.length > 0) queue.push(piece);
    if (r.done) finish();
  };

  if (!pre) pushRaw(first);

  return new ReadableStream({
    async pull(controller) {
      try {
        while (queue.length === 0 && !done) {
          const bytes = await channel.read();
          if (bytes.length === 0) {
            decoder.end();
            finish();
            break;
          }
          pushRaw(bytes);
        }
      } catch (err) {
        done = true;
        channel.close();
        controller.error(err);
        return;
      }
      if (queue.length > 0) controller.enqueue(queue.shift());
      if (done && queue.length === 0) controller.close();
    },
    cancel() {
      finish();
    },
  });
}
