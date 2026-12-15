// The service worker: the browser's side of the proxy.
//
// It owns the network. A request under /sw/<absolute target url> is decoded
// back to a target, carried over a WTP stream through the relay, and answered
// with the origin's response, streamed. Nothing in this file reads a page: the
// URLs that point at the target are mapped instead of copied — Location and
// Refresh here, and a body by the rewriter crate, which rewrite.js calls. A page
// whose subresources are relative works as-is: relative URLs resolve inside
// /sw/, straight back here.

import { RelaySession } from "./wtp.js";
import { decoderFor, bodyType, readBody, concatAll } from "./body.js";
import { createJar } from "./jar.js";
import { PREFIX, mapUrl, mapRefresh, mapBody } from "./rewrite.js";

const params = new URL(self.location.href).searchParams;
const RELAY = params.get("relay") ?? "ws://127.0.0.1:8081";
const session = new RelaySession(RELAY, "/wtp.wasm");
const encoder = new TextEncoder();
const jar = createJar();

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (!url.pathname.startsWith(PREFIX)) return;
  event.respondWith(proxy(event.request, url));
});

async function proxy(request, url) {
  if (request.method !== "GET") {
    return new Response("wayfarer: GET only\n", { status: 405 });
  }
  let target;
  try {
    target = new URL(decodeURIComponent(url.pathname.slice(PREFIX.length)) + url.search);
  } catch {
    return new Response("wayfarer: bad proxy path\n", { status: 400 });
  }
  if (target.protocol !== "http:") {
    return new Response("wayfarer: only http:// is proxied (TLS is not linked into this build)\n", {
      status: 400,
    });
  }

  let stream;
  try {
    await session.ready();
    stream = session.open(target.hostname, Number(target.port || 80));
  } catch (err) {
    return new Response(`wayfarer: ${err.message}\n`, { status: 502 });
  }

  try {
    const head = requestHead(request, target);
    await session.write(stream, encoder.encode(head));
    const { status, statusText, headers, framing, cookies, first } = await readHead(session, stream, target);
    jar.store(target.hostname, cookies);
    if (status === 204 || status === 304) {
      session.closeStream(stream);
      return new Response(null, { status, statusText });
    }
    const type = status === 200 ? bodyType(headers) : null;
    if (type) {
      const body = await readBody(session, stream, framing, first);
      if (body.done) {
        // A pass that cannot run — an unbuilt rewriter.wasm, or output past the
        // room reserved — serves the origin's bytes instead of failing the page.
        const mapped = await mapBody(type, concatAll(body.queue), target).catch(() => null);
        if (mapped) {
          // The bytes are ours now, so the origin's validators no longer
          // describe them.
          headers.delete("etag");
          headers.delete("content-md5");
          headers.set("content-length", String(mapped.length));
          return new Response(mapped, { status, statusText, headers });
        }
      }
      return new Response(streamBody(session, stream, framing, first, body), {
        status,
        statusText,
        headers,
      });
    }
    return new Response(streamBody(session, stream, framing, first), { status, statusText, headers });
  } catch (err) {
    session.closeStream(stream);
    return new Response(`wayfarer: ${err.message}\n`, { status: 502 });
  }
}

// The page's headers belong to the page's request. The worker rebuilds only the
// ones it is responsible for, and drops a few it cannot honour yet:
//   host, connection and the rest of hop-by-hop: rebuilt below or meaningless
//   user-agent: the corpus tells traffic the worker carried from traffic that
//     escaped to the origin by this exact value, so it stays ours
//   cookie: the jar supplies the target origin's; the harness's are never forwarded
//   accept-encoding: there is no decompressor here, so ask for identity and pass
//     the bytes through as they arrive
const NOT_FORWARDED = new Set([...HOP_BY_HOP, "host", "user-agent", "cookie", "accept-encoding", "content-length"]);

function requestHead(request, target) {
  const lines = [
    `GET ${target.pathname}${target.search} HTTP/1.1`,
    `Host: ${target.host}`,
    `User-Agent: wayfarer-browser/0.1`,
    `Connection: close`,
  ];
  const cookie = jar.headerFor(target.hostname, target.pathname);
  if (cookie) lines.push(`Cookie: ${cookie}`);
  for (const [name, value] of request.headers) {
    if (NOT_FORWARDED.has(name.toLowerCase())) continue;
    lines.push(`${name}: ${value}`);
  }
  return lines.join("\r\n") + "\r\n\r\n";
}


function findHeadEnd(buf) {
  for (let i = 0; i + 3 < buf.length; i++) {
    if (buf[i] === 0x0d && buf[i + 1] === 0x0a && buf[i + 2] === 0x0d && buf[i + 3] === 0x0a) {
      return i;
    }
  }
  return -1;
}

function concat(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

async function readHead(session, stream, target) {
  let buf = new Uint8Array(0);
  for (;;) {
    const chunk = await session.read(stream);
    if (chunk.length === 0) throw new Error("stream ended before the response headers");
    buf = concat(buf, chunk);
    const at = findHeadEnd(buf);
    if (at >= 0) {
      const text = new TextDecoder("latin1").decode(buf.subarray(0, at));
      return { ...parseHead(text, target), first: buf.subarray(at + 4) };
    }
    if (buf.length > 65_536) throw new Error("response headers too large");
  }
}

function parseHead(text, target) {
  const lines = text.split("\r\n");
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
  if (location !== null) headers.set("location", mapUrl(location, target));
  const refresh = headers.get("refresh");
  if (refresh !== null) headers.set("refresh", mapRefresh(refresh, target));

  return { status, statusText, headers, framing, cookies };
}

function streamBody(session, stream, framing, first, pre) {
  const decoder = pre ? pre.decoder : decoderFor(framing);
  const queue = pre ? pre.queue : [];
  let done = pre ? pre.done : false;

  const finish = () => {
    if (done) return;
    done = true;
    session.closeStream(stream);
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
          const bytes = await session.read(stream);
          if (bytes.length === 0) {
            decoder.end();
            finish();
            break;
          }
          pushRaw(bytes);
        }
      } catch (err) {
        done = true;
        session.closeStream(stream);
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
