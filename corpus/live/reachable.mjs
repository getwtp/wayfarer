// Can this machine reach that origin at all?
//
// The live tier measures the stack, and a site that answers no TCP connection
// from here cannot say anything about the stack either way. Without this check a
// blocked or dead origin is reported as a failure and attributed to whatever
// component happened to be holding the error — which is the kind of noise that
// makes a nightly suite ignorable.

import net from "node:net";

export function reachable(raw, timeout = 5000) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return Promise.resolve({ ok: false, error: "not a URL" });
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return Promise.resolve({ ok: false, error: `${url.protocol} is not proxied` });
  }
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  return new Promise((resolve) => {
    const socket = net.connect({ host: url.hostname, port });
    let done = false;
    const finish = (ok, error) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve({ ok, error });
    };
    socket.setTimeout(timeout, () => finish(false, "connect timeout"));
    socket.once("connect", () => finish(true, null));
    socket.once("error", (err) => finish(false, err.code ?? String(err)));
  });
}
