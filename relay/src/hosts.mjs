// The destination-name policy: which hosts a `CONNECT` may ask for (draft 02
// §6.3, §13), matching `posthouse/src/host.rs` rule for rule.
//
// Judged on the name as asked, before it is resolved and before a socket
// exists, so an `ip` option cannot carry a stream to a host this policy
// refused. The lists are the relay's own choice and are never negotiated; the
// wire sees only the `RESET`/`BLOCKED_BY_POLICY` a refusal becomes.
//
// No allowlist is today's relay: any public host on an allowed port. That is an
// open proxy, and it is what a demo runs.

import net from "node:net";

const NAME = /^[a-z0-9._-]+$/;

// An entry an operator wrote. Anything the parser does not understand throws
// rather than being skipped: a policy typo that started a relay with a wider
// list than the operator asked for is worse than not starting.
export function parseRule(entry) {
  if (typeof entry !== "string") throw new Error(`not an entry: ${entry}`);
  const text = entry.trim();
  if (text === "") throw new Error("an empty entry");
  const wildcard = text.startsWith("*.");
  const rest = wildcard ? text.slice(2) : text;
  if (rest.includes("*")) throw new Error(`${text}: \`*\` is only allowed as a leading \`*.\``);
  const name = (rest.endsWith(".") ? rest.slice(0, -1) : rest).toLowerCase();
  if (name === "" || name.startsWith(".") || name.includes("..")) {
    throw new Error(`${text}: not a name`);
  }
  // An address is not a name, and an allowlist matches names.
  if (net.isIP(name) !== 0) throw new Error(`${text}: an address, not a name`);
  if (!NAME.test(name)) {
    throw new Error(`${text}: not name characters (write an international name in punycode)`);
  }
  return { name, wildcard };
}

// A suffix on a label boundary: `example.com` admits `example.com` and
// `sub.example.com`, never `notexample.com`. A `*.` entry admits the first two
// kinds' longer form and never the apex.
function matches(rule, name) {
  if (!name.endsWith(rule.name)) return false;
  const tail = name.slice(0, name.length - rule.name.length);
  return tail === "" ? !rule.wildcard : tail.endsWith(".");
}

// The name as a rule sees it: case-folded, one trailing dot tolerated. `null`
// when the host is empty or is an address rather than a name.
function canonical(host) {
  const name = (host.endsWith(".") ? host.slice(0, -1) : host).toLowerCase();
  if (name === "" || net.isIP(name) !== 0) return null;
  return name;
}

export class HostPolicy {
  constructor({ allow = [], deny = [] } = {}) {
    this.deny = deny.map(parseRule);
    // `null` is no allowlist — the empty list means today's relay, and an
    // operator is told so at startup rather than left to infer it.
    this.allow = allow.length === 0 ? null : allow.map(parseRule);
  }

  get open() {
    return this.allow === null;
  }

  // The rules as the operator wrote them, for the policy card: names in order,
  // with a leading `*.` kept. `allow` is null when there is no allowlist.
  entries() {
    const text = (rule) => `${rule.wildcard ? "*." : ""}${rule.name}`;
    return {
      allow: this.allow === null ? null : this.allow.map(text),
      deny: this.deny.map(text),
    };
  }

  // `null` when the host may be dialled, otherwise the list that refused it and
  // the reason the stream's `RESET` carries.
  judge(host) {
    const name = canonical(host);
    if (name !== null && this.deny.some((rule) => matches(rule, name))) {
      return { policy: "deny-hosts", reason: "blocked by deny-hosts" };
    }
    if (this.allow === null) return null;
    // An allowlist admits the names it matches and nothing else, so a
    // `CONNECT` naming an address literal is refused while one is configured.
    if (name !== null && this.allow.some((rule) => matches(rule, name))) return null;
    return { policy: "allow-hosts", reason: "host not in allow-hosts" };
  }
}
