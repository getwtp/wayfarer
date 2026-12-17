// Ports the browser will dial.
//
// Chromium refuses a snapshot of well-known IANA ports outright
// (`net::ERR_UNSAFE_PORT`), and an ephemeral allocation can land on one — this
// gate drew 1720 once, which is H.323 call signalling and is on that list. A
// suite that fails because of the number it was given is a suite nobody trusts,
// so every server a case talks to asks for a port outside the list.

import net from "node:net";

// Chromium's restricted ports (net/base/port_util.cc), as of 2026.
const UNSAFE = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104,
  109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515,
  526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049,
  3659, 4045, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

export const isUnsafePort = (port) => UNSAFE.has(port);

/** A free port the browser will connect to, verified by binding it first. */
export async function freeSafePort(host = "127.0.0.1", tries = 50) {
  for (let i = 0; i < tries; i += 1) {
    const port = 20000 + Math.floor(Math.random() * 40000);
    if (UNSAFE.has(port)) continue;
    const probe = net.createServer();
    const bound = await new Promise((resolve) => {
      probe.once("error", () => resolve(false));
      probe.listen(port, host, () => resolve(true));
    });
    if (!bound) continue;
    await new Promise((resolve) => probe.close(resolve));
    return port;
  }
  throw new Error("no free port outside the browser's blocked list");
}

/** Listens on the next free safe port, and answers with the one it got. */
export async function listenSafe(server, host = "127.0.0.1") {
  const port = await freeSafePort(host);
  await new Promise((resolve) => server.listen(port, host, resolve));
  return server.address().port;
}
