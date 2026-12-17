// A WebSocket is the one channel a service worker cannot carry: no fetch event
// is raised for the handshake, so a page inside the prefix opens the socket to
// the target origin itself. The case asserts the echo and, because the origin is
// the witness, that the handshake arrived `direct` — the gap is recorded rather
// than hidden, and routing that started carrying sockets would fail this case
// until the assertion was updated with it.
//
// The frame the origin answers with is the one the page sent: the echo is
// asserted on the payload, so a socket that opened and never replied fails.
//
// A WebSocket also leaves the browser's own origin unchanged: the target sees
// the browser, not the harness, because nothing of ours is in the path.

import { page, webSocketEcho } from "../fixtures.mjs";

export default {
  id: "websocket-echo",
  channels: ["sockets"],
  settle: { fact: "echo" },
  page: (port) => ({
    "/": page(
      "corpus sockets",
      `<p data-wf="echo">pending</p>
       <script>
         const socket = new WebSocket("ws://127.0.0.1:${port}/ws");
         const done = (value) => {
           document.querySelector('[data-wf="echo"]').textContent = value;
           window.__wf = { echo: value };
         };
         socket.onopen = () => socket.send("ping");
         socket.onmessage = (event) => done(event.data);
         socket.onclose = () => done("closed");
         socket.onerror = () => done("error");
       </script>`,
    ),
  }),
  sockets: () => ({ "/ws": webSocketEcho() }),
  assertions: [
    { check: "element-text", key: "echo", value: "ping" },
    // The handshake reached the target itself. This is the recorded gap: a
    // service worker cannot intercept an upgrade, so the socket is not proxied.
    { check: "origin-saw", path: "/ws", via: "direct" },
  ],
};
