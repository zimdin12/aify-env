// A registry entry's name chooses its plugin factory. Only the names the factory map itself holds may: a name that
// is a property every object inherits is a service nobody here serves.

import { test } from "node:test";
import assert from "node:assert/strict";

import { advertisementPathFor, doctorChecksFor, pluginsForServices } from "../lib/plugins/index.mjs";
import { commsDoctorChecks } from "../lib/plugins/aify-comms/doctor-checks.mjs";

test("doctor uses a trimmed service name, never a coerced identity or registry-supplied code", () => {
  assert.equal(doctorChecksFor(" aify-comms "), commsDoctorChecks, "diagnosis needs a name, not a launch endpoint");
  const forged = { name: "example-tools", endpoint: "https://example.invalid", create: assert.fail,
    doctorChecks: assert.fail, advertisementPath: "/unexpected", envPlugin: "not-a-module" };
  for (const name of [forged.name, "__proto__", "constructor", ["aify-comms"], { toString: () => "aify-comms" }]) {
    const service = { ...forged, name };
    assert.equal(doctorChecksFor(name), null, "an untrusted name selected a built-in doctor");
    assert.equal(advertisementPathFor(service), "");
    assert.deepEqual(pluginsForServices([service]).plugins, []);
  }
});

test("a registry name that is only an Object property builds no plugin", () => {
  // The bug: the factory looked up with map[name], so an entry named "constructor" was built by Object().
  const { plugins, unserved } = pluginsForServices([{ name: "constructor", endpoint: "http://a" }, { name: "toString", endpoint: "http://b" }]);
  assert.deepEqual(plugins, []);
  assert.deepEqual(unserved, ["constructor", "toString"]);
});
