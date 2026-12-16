// Version selection and capability agreement for draft 02 §2 and §3.
//
// The committed version is a property of the carrier and of the session (§2.3),
// so this module is a set of pure decisions: which version settles, what a caps
// list means once its encoding is known, whether a required capability is fatal,
// and whether a carrier's session-scoped caps agree with the session's.

import {
  VERSION,
  VERSION_V2,
  CAPS,
  CODE,
  ProtocolError,
} from "./protocol.mjs";

/// What `ERROR`/`UNSUPPORTED_VERSION` names when neither side can agree (§2.2).
export function supportedVersions(maxVersion = VERSION_V2) {
  const versions = [];
  for (let v = VERSION; v <= Math.min(maxVersion, VERSION_V2); v++) versions.push(v);
  return versions.join(", ");
}

/// §2.2: the server replies with the highest version it supports that is at
/// most the client's. A client offering 3 gets 2; a client offering 1 gets 1 and
/// from then on the relay is a v1 peer in every respect.
///
/// `maxVersion` is the newest version this build speaks, so a relay configured
/// as a v1 peer answers every client with 1 — which is what §12's "v2 client,
/// v1 server" row requires of it and what a relay from before v2 did.
export function selectVersion(clientVersion, maxVersion = VERSION_V2) {
  const top = Math.min(maxVersion, VERSION_V2);
  if (clientVersion < VERSION || top < VERSION) {
    throw new ProtocolError(`supported: ${supportedVersions(maxVersion)}`, CODE.UNSUPPORTED_VERSION);
  }
  return Math.min(clientVersion, top);
}

/// §3.4: the caps encoding is keyed on the version the frame settles, which is
/// only knowable from the body — a token from a version-2 `HELLO` is how a
/// carrier knows the session is version 2.
export function offerCapsVersion(header) {
  return header.session.length > 0 && header.version >= VERSION_V2 ? VERSION_V2 : VERSION;
}

// ---- capabilities (§3.5) ----
//
// `scope` is what the value describes. A carrier-scoped cap describes the
// carrier whose HELLO carried it; a session-scoped cap must have the same value
// on every carrier of one session (§3.5).
//
// `valueOk` answers "is this value one this relay understands", which is a
// different question from "does this relay implement the feature". A value that
// is understood but whose feature is unbuilt is not unknown (§3.3): the relay
// simply does not offer that capability, and a peer that needs it reads the
// relay's list and does not use the feature.

const CARRIER_VALUES = new Set([1, 2, 3, 4]); // ws, tcp (reserved), webtransport, its datagrams

const CAPABILITIES = new Map([
  [CAPS.CARRIER, { scope: "session", valueOk: (v) => v.length === 1 && CARRIER_VALUES.has(v[0]) }],
  [CAPS.DATAGRAM_RELIABILITY, { scope: "carrier", valueOk: (v) => v.length === 1 && v[0] === 0 }],
  [CAPS.PRIORITY, { scope: "session", valueOk: (v) => v.length === 1 && v[0] <= 1 }],
  [CAPS.RESOLVE, { scope: "session", valueOk: (v) => v.length === 0 }],
  [CAPS.QUOTA, { scope: "session", valueOk: (v) => v.length === 6 }],
  [CAPS.SESSION_RESUME, { scope: "session", valueOk: (v) => v.length === 0 }],
  [CAPS.STREAM_RESUME, { scope: "session", valueOk: (v) => v.length === 0 }],
]);

/// §3.5.1: the transport this relay carries is `ws`, value 1.
export const WS_CARRIER = 1;

/// What the relay advertises. `carrier` and `resolve` are what a v1 client
/// already sees; `session-resume` and `stream-resume` are served when the relay
/// keeps a session across its carriers (§8.4) and reconciles the two stream
/// tables before either side retransmits (§7). `stream-resume` is only
/// advertised beside `session-resume` because §3.5.2 says it is meaningless
/// without it — a stream cannot outlive a session that did not.
export function serverCaps(version, { priority = false, sessionResume = false, streamResume = false } = {}) {
  const caps = [
    { id: CAPS.CARRIER, value: Buffer.from([WS_CARRIER]) },
    { id: CAPS.RESOLVE, value: Buffer.alloc(0) },
  ];
  // §3.5: `priority = 1` means weight and parent are actually scheduled by, so
  // only a relay with a scheduler advertises it.
  if (priority) caps.push({ id: CAPS.PRIORITY, value: Buffer.from([1]) });
  if (version >= VERSION_V2 && sessionResume) {
    caps.push({ id: CAPS.SESSION_RESUME, value: Buffer.alloc(0) });
    // §3.5.2: `stream-resume` without `session-resume` is meaningless and must
    // be ignored, so it is only ever advertised beside it.
    if (streamResume) caps.push({ id: CAPS.STREAM_RESUME, value: Buffer.alloc(0) });
  }
  return caps;
}

/// §3.3: an unknown capability marked `required` is fatal — `ERROR` with
/// `NO_COMMON_CAPABILITY` naming the id, and the connection is not established.
/// An unknown optional one is skipped by its length and nothing happens.
export function checkCaps(entries) {
  for (const entry of entries) {
    const spec = CAPABILITIES.get(entry.id);
    const known = spec ? spec.valueOk(entry.value) : false;
    if (!known && entry.required) {
      throw new ProtocolError(
        `unknown capability 0x${entry.id.toString(16).padStart(2, "0")}`,
        CODE.NO_COMMON_CAPABILITY,
      );
    }
  }
}

/// The session-scoped part of a caps list, in a form two carriers' lists can be
/// compared with. `carrier` repeats for a union and is required if any repeat
/// says so (§3.5).
export function sessionCapsKey(entries) {
  const carriers = new Set();
  let carrierRequired = false;
  const others = [];
  for (const entry of entries) {
    const spec = CAPABILITIES.get(entry.id);
    if (spec?.scope !== "session") continue;
    if (entry.id === CAPS.CARRIER) {
      // §3.5.1: one value per entry, repeated for a union.
      if (entry.value.length === 1) carriers.add(entry.value[0]);
      carrierRequired ||= entry.required;
      continue;
    }
    others.push([entry.id, entry.required ? 1 : 0, entry.value.toString("hex")]);
  }
  others.sort((a, b) => a[0] - b[0] || a[2].localeCompare(b[2]));
  return JSON.stringify({ carriers: [...carriers].sort(), carrierRequired, others });
}

/// The transports the peer says it will attach or serve (§3.5.1).
export function advertisedCarriers(entries) {
  const out = new Set();
  for (const entry of entries) {
    if (entry.id === CAPS.CARRIER && entry.value.length === 1) out.add(entry.value[0]);
  }
  return [...out].sort();
}
