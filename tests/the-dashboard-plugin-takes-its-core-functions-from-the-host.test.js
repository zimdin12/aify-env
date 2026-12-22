// The dashboard plugin uses this host's core only through what it is handed (docs/PLUGIN-INTERFACE.md), so it can live in
// its own repository, and a plugin written against another interface is refused by name.

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { createDashboardPlugin } from "../lib/plugins/aify-dashboard/index.mjs";
import * as received from "../lib/plugins/aify-dashboard/host-functions.mjs";
import { HOST_FUNCTIONS } from "../lib/plugins/host-functions.mjs";
import { factoryArguments } from "../lib/plugins/index.mjs";
import { startServicePlugins } from "../lib/plugin-bootstrap.mjs";
import { PLUGIN_INTERFACE, pluginProblem, ServicePlugins } from "../lib/service-plugins.mjs";

const PLUGIN = new URL("../lib/plugins/aify-dashboard/", import.meta.url);
const SERVICE = { name: "aify-dashboard", endpoint: "http://127.0.0.2:1" };
const handedNames = Object.keys(HOST_FUNCTIONS).filter((name) => name !== "interface").sort();

/** Every module name `text` loads that is neither node's own nor a file beside it. */
function outside(text) {
  const names = [...text.matchAll(/\bfrom\s*["']([^"']+)["']|\bimport\s*["']([^"']+)["']|\b(?:import|require)\s*\(\s*["'`]([^"'`]+)["'`]/g)]
    .map((match) => match[1] ?? match[2] ?? match[3]);
  return names.filter((name) => !name.startsWith("node:") && !/^\.\/[^/]+$/.test(name));
}

test("NO FILE OF THE PLUGIN loads a module from outside its own folder", () => {
  for (const line of ['import { x } from "../../watch-roots.mjs";', "export * from '../ports.mjs';", "const k = require('koffi');",
    'await import("../../runner.mjs");', 'import "aify-env/plugin-ports";', 'import { y } from "./../ports.mjs";']) {
    assert.equal(outside(line).length, 1, `CONTROL: the check sees ${line}`);
  }
  const files = readdirSync(PLUGIN).filter((file) => file.endsWith(".mjs"));
  assert.ok(files.length > 10, "CONTROL: the plugin's files were found");
  for (const file of files) assert.deepEqual(outside(readFileSync(new URL(file, PLUGIN), "utf8")), [], file);
});

test("THE HOST HANDS OVER exactly the functions the plugin takes, frozen, and never koffi", () => {
  assert.ok(Object.isFrozen(HOST_FUNCTIONS));
  assert.equal(HOST_FUNCTIONS.interface, PLUGIN_INTERFACE);
  assert.equal(received.receive(HOST_FUNCTIONS), "");
  const taken = Object.keys(received).filter((name) => !["INTERFACE", "receive", "notReceived"].includes(name)).sort();
  assert.deepEqual(taken, handedNames, "a function only one side knows");
  for (const name of handedNames) assert.equal(received[name], HOST_FUNCTIONS[name], name);
  assert.ok(!handedNames.some((name) => /koffi|native/i.test(name)));
});

test("THE HOST'S OWN PATH hands them to every factory, beside that plugin's own entry", () => {
  const given = factoryArguments(SERVICE, { machineId: "win32:h" });
  assert.equal(given.hostFunctions, HOST_FUNCTIONS);
  assert.equal(given.endpoint, SERVICE.endpoint);
});

test("A PLUGIN ASKING FOR ANOTHER INTERFACE is refused by name and never started; the one beside it runs", async () => {
  const started = [];
  const plugin = (name, more) => ({ name, start: async () => { started.push(name); }, stop: async () => {}, ...more });
  const outcome = await startServicePlugins({ registry: new ServicePlugins(), host: {}, services: [], build: () => ({ unserved: [], plugins: [
    plugin("from-a-newer-host", { interface: PLUGIN_INTERFACE + 1 }), plugin("this-host", { interface: PLUGIN_INTERFACE })] }) });
  assert.deepEqual(outcome.refused, [`plugin "from-a-newer-host" asks for plugin interface ${PLUGIN_INTERFACE + 1}; this aify-env offers ${PLUGIN_INTERFACE}`]);
  assert.deepEqual(outcome.started, ["this-host"]);
  assert.deepEqual(started, ["this-host"]);
});

test("AN INTERFACE THAT IS NOT A NUMBER is refused without repeating it, and a plugin that names none is accepted", () => {
  const plugin = { name: "x", start: async () => {}, stop: async () => {} };
  for (const asked of ["1", null, undefined, 1.5, { toString: () => "private" }]) {
    assert.equal(pluginProblem({ ...plugin, interface: asked }),
      `plugin "x" asks for plugin interface that is not a whole number; this aify-env offers ${PLUGIN_INTERFACE}`);
  }
  assert.equal(pluginProblem(plugin), "");
});

test("THE PLUGIN TAKES ALL OF THEM OR NONE, and does not start on a host that hands over less", async () => {
  const untouched = await import("../lib/plugins/aify-dashboard/host-functions.mjs?nothing-handed-over");
  assert.equal(untouched.notReceived(), "aify-env handed this plugin none of its functions");
  assert.equal(untouched.receive(HOST_FUNCTIONS), "");
  assert.equal(untouched.notReceived(), "");
  assert.equal(received.receive(HOST_FUNCTIONS), "");
  const other = { ...HOST_FUNCTIONS, withinWatchRoots: () => true };
  const less = { ...other, verifyLifetime: undefined, resolveExecutable: undefined };
  assert.equal(received.receive(less), "aify-env did not hand over: resolveExecutable, verifyLifetime");
  assert.equal(received.receive({ ...other, interface: PLUGIN_INTERFACE + 1 }), `this plugin needs aify-env's plugin interface ${PLUGIN_INTERFACE}`);
  assert.equal(received.withinWatchRoots, HOST_FUNCTIONS.withinWatchRoots, "a refused hand-over changed a function");
  for (const [hostFunctions, reason] of [[less, /did not hand over: resolveExecutable, verifyLifetime/], [{ ...HOST_FUNCTIONS, interface: PLUGIN_INTERFACE + 1 }, /needs aify-env's plugin interface/], [null, /needs aify-env's plugin interface/]]) {
    let asked = 0;
    const plugin = createDashboardPlugin({ ...SERVICE, service: SERVICE, hostFunctions }, { fetch: async () => { asked += 1; throw new Error("no network in this test"); } });
    await assert.rejects(plugin.start({ credential: async () => "" }), reason);
    assert.equal(asked, 0, "a refused plugin called its service");
    await plugin.stop();
  }
});

test("THE TWO PROCESS FUNCTIONS belong to one copy of aify-env: a group from another copy is refused before any signal", async () => {
  const { PosixProcessGroup: Foreign } = await import("../lib/posix-process-group.mjs?another-copy");
  const signals = [];
  const child = Object.assign(new EventEmitter(), { pid: 4242, exitCode: null, signalCode: null, kill: () => { signals.push("child"); return true; } });
  const make = (Group) => new Group({ child, detached: true, platform: "linux", signal: (target) => {
    signals.push(target);
    throw Object.assign(new Error("gone"), { code: "ESRCH" });
  } });
  await assert.rejects(HOST_FUNCTIONS.endOwnedChildTree(4242, { platform: "linux", own: child, group: make(Foreign) }),
    /a matching owned POSIX group is required/);
  assert.deepEqual(signals, []);
  await HOST_FUNCTIONS.endOwnedChildTree(4242, { platform: "linux", own: child, group: make(HOST_FUNCTIONS.PosixProcessGroup) });
  assert.ok(signals.length > 0 && signals.every((target) => target === -4242), "CONTROL: its own group is ended");
});
