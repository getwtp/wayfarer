import fs from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { blockReason, canonicalize } from "../src/address.mjs";

test("every spelling of one address canonicalizes to one value", () => {
  const mapped = canonicalize("::ffff:127.0.0.1");
  assert.equal(mapped.family, 6);
  assert.deepEqual(mapped.bytes, canonicalize("0:0:0:0:0:FFFF:7F00:1").bytes);
  assert.deepEqual(mapped.bytes, canonicalize("::ffff:7f00:1").bytes);
  assert.equal(mapped.bytes.length, 16);
  assert.deepEqual(canonicalize("127.0.0.1").bytes, [127, 0, 0, 1]);
});

test("an IPv6 address that carries an IPv4 address is refused as that IPv4 address", () => {
  assert.match(blockReason("::ffff:127.0.0.1"), /loopback/);
  assert.match(blockReason("::ffff:7f00:1"), /loopback/);
  assert.match(blockReason("::ffff:10.0.0.1"), /private/);
  assert.match(blockReason("::ffff:169.254.169.254"), /link-local/);
  assert.match(blockReason("::ffff:100.64.0.1"), /shared/);
  assert.match(blockReason("::127.0.0.1"), /loopback/);
  assert.equal(blockReason("::ffff:8.8.8.8"), null, "a globally routable address stays dialable");
  assert.match(blockReason("::8.8.8.8"), /IPv4-compatible/, "the deprecated form is not dialable");
});

test("reserved IPv4 ranges are refused", () => {
  for (const addr of [
    "0.0.0.0",
    "10.1.2.3",
    "100.64.0.1",
    "127.0.0.2",
    "169.254.169.254",
    "172.16.0.1",
    "172.31.255.255",
    "192.0.2.1",
    "192.88.99.1",
    "192.168.1.1",
    "198.18.0.1",
    "198.51.100.1",
    "203.0.113.1",
    "224.0.0.1",
    "240.0.0.1",
    "255.255.255.255",
  ]) {
    assert.notEqual(blockReason(addr), null, `${addr} must be refused`);
  }
  for (const addr of ["8.8.8.8", "1.1.1.1", "9.9.9.9", "172.32.0.1", "192.169.0.1"]) {
    assert.equal(blockReason(addr), null, `${addr} must stay dialable`);
  }
});

test("reserved IPv6 ranges are refused", () => {
  for (const addr of [
    "::",
    "::1",
    "100::1",
    "2001:db8::1",
    "2001:2::1",
    "2002:7f00:1::1",
    "3fff::1",
    "64:ff9b::7f00:1",
    "fc00::1",
    "fd00::1",
    "fe80::1",
    "ff02::1",
  ]) {
    assert.notEqual(blockReason(addr), null, `${addr} must be refused`);
  }
  for (const addr of ["2606:4700:4700::1111", "2a00:1450:4001:80b::200e", "2001:4860:4860::8888"]) {
    assert.equal(blockReason(addr), null, `${addr} must stay dialable`);
  }
});

test("a value that is not an address is refused rather than guessed at", () => {
  for (const addr of ["010.0.0.1", "127.1", "1.2.3.4.5", "256.0.0.1", "::ffff:1.2.3", "not-an-address"]) {
    assert.notEqual(blockReason(addr), null, `${addr} must be refused`);
  }
});

test("every destination in the shared table gets its stated answer", () => {
  // The table is shared with getwtp/posthouse, whose egress gate is a port of
  // this one; it is asserted there by tests/address.rs against a vendored copy.
  const path = new URL("./address-table.json", import.meta.url);
  const { cases } = JSON.parse(fs.readFileSync(path, "utf8"));
  assert.ok(cases.length >= 40, "the table should cover every range");
  for (const { address, blocked } of cases) {
    assert.equal(blockReason(address), blocked, `destination ${address}`);
  }
});
