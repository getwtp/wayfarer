// The corpus, in the order a run reports it: baseline first, then the channels
// that are expected to be harder.

import documents from "./documents.mjs";
import network from "./network.mjs";
import routing from "./routing.mjs";
import workers from "./workers.mjs";
import downloads from "./downloads.mjs";
import sockets from "./sockets.mjs";
import streaming from "./streaming.mjs";
import headers from "./headers.mjs";
import media from "./media.mjs";
import environment from "./environment.mjs";
import forms from "./forms.mjs";

export default [
  ...[documents],
  ...network,
  ...routing,
  ...[workers],
  ...[downloads],
  ...[sockets],
  ...streaming,
  ...[headers],
  ...media,
  ...[environment],
  ...forms,
];
