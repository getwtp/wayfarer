// The corpus, in the order a run reports it: baseline first, then the channels
// that are expected to be harder.

import documents from "./documents.mjs";
import network from "./network.mjs";
import routing from "./routing.mjs";
import workers from "./workers.mjs";

export default [...[documents], ...network, ...routing, ...[workers]];
