#!/usr/bin/env node
// A service plugin that cannot be built, does not fit the interface or does not start costs only its own service, and
// /health and the doctor name it for as long as that is so.
//
// Before, one factory that threw at boot left no plugin running, and a plugin that failed to start was named only in the
// daemon's own terminal: /health lists started plugins, so it looked like one nobody had registered.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { collectEnvironmentChecks } from "../lib/environment-report.mjs";
import { FAILED_AT, PluginFailures } from "../lib/plugin-failures.mjs";
import { bootstrapReport, followRegistry, startServicePlugins } from "../lib/plugin-bootstrap.mjs";
import { pluginProblemsCheck } from "../lib/plugin-problems-check.mjs";
import { pluginsForServices } from "../lib/plugins/index.mjs";
import { handleRequest } from "../lib/protocol.mjs";
import { PLUGIN_INTERFACE, ServicePlugins } from "../lib/service-plugins.mjs";
import { sealedDaemonEnv, sealedHomeEnv } from "./_sealed-daemon-env.mjs";
import { freePort } from "./_free-port.mjs";

const GOOD = { name: "aify-good", endpoint: "http://good.invalid" };
const BAD = { name: "aify-bad", endpoint: "http://bad.invalid" };
const host = { credential: async () => "" };
const working = ({ name, endpoint }) => ({ name, endpoint, start: async () => {}, stop: async () => {}, state: () => ({}),
  detach: async () => ({ detached: true, held: 0 }) });

/** Each way a plugin fails, by the stage the list names. */
const BREAKS = {
  build: () => { throw new Error("fixture: broken"); },
  // One written for the interface before this one: what a plugin installed earlier looks like after aify-env is updated.
  interface: (service) => ({ ...working(service), interface: PLUGIN_INTERFACE - 1 }),
  start: (service) => ({ ...working(service), start: async () => { throw new Error("fixture: broken"); } }),
};
const REASON = { build: "fixture: broken", start: "fixture: broken",
  interface: `plugin "aify-bad" asks for plugin interface ${PLUGIN_INTERFACE - 1}; this aify-env offers ${PLUGIN_INTERFACE}` };

/** The host's own builder with BAD's factory replaced: the loop, its isolation and its answer are the real ones. */
function builder(makeBad) {
  return (services, shared) => {
    const built = { plugins: [], from: [], unserved: [], failed: [] };
    for (const service of services) {
      try { built.plugins.push((service.name === BAD.name ? makeBad : working)(service)); built.from.push(service); }
      catch (error) { built.failed.push({ service, error }); }
    }
    return built;
  };
}

const health = async (registry) => (await handleRequest({ method: "GET", path: "/health" },
  { runner: { list: () => [] }, version: "0", plugins: registry.report(), pluginFailures: registry.failures.list() })).body;
const row = (body) => pluginProblemsCheck({ answered: true, plugins: body.plugins, failures: body.pluginFailures });

test("THE HOST'S BUILDER: a factory that throws is returned with its entry, and the plugin beside it is built", () => {
  const services = [{ name: "aify-dashboard", endpoint: "http://127.0.0.2:1" }, { name: "aify-comms", endpoint: "http://127.0.0.2:2" }];
  assert.equal(pluginsForServices(services).plugins.length, 2, "CONTROL: both build");
  // Only the dashboard's factory looks at the host's functions, so one real factory throws.
  const broken = new Error("fixture: broken");
  const { plugins, from, failed, unserved } = pluginsForServices(services, { hostProofFor: () => "", hostFunctions: new Proxy({}, {
    get() { throw broken; }, has() { throw broken; }, ownKeys() { throw broken; } }) });
  assert.deepEqual(plugins.map((plugin) => plugin.name), ["aify-comms"]);
  assert.deepEqual([from, unserved], [[services[1]], []]);
  assert.deepEqual(failed, [{ service: services[0], error: broken }]);
});

for (const stage of Object.keys(FAILED_AT)) {
  test(`AT BOOT, a plugin failing at ${stage}: the other runs, and the terminal, /health and the doctor name this one`, async () => {
    const registry = new ServicePlugins();
    const outcome = await startServicePlugins({ registry, host, services: [BAD, GOOD], build: builder(BREAKS[stage]) });
    assert.deepEqual(outcome.started, ["aify-good"]);
    assert.match(bootstrapReport(outcome).join("\n"), /aify-bad/);
    const body = await health(registry);
    assert.deepEqual(body.plugins.map(({ name }) => name), ["aify-good"]);
    assert.deepEqual(body.pluginFailures, [{ service: "aify-bad", stage, reason: REASON[stage] }]);
    const said = row(body);
    assert.equal(said.state, "failed", JSON.stringify(said));
    assert.equal(said.detail, `aify-bad: ${FAILED_AT[stage]}: ${REASON[stage]}`);
  });

  test(`AT A REGISTRY CHANGE, a plugin failing at ${stage} is named; it goes when the plugin starts, or its service leaves`, async () => {
    const registry = new ServicePlugins();
    await startServicePlugins({ registry, host, services: [GOOD], build: builder(working) });
    const follow = (services, makeBad) => followRegistry({ registry, host, services, build: builder(makeBad) });
    const failing = [{ service: "aify-bad", stage, reason: REASON[stage] }];
    assert.equal((await follow([GOOD, BAD], BREAKS[stage])).failed.length, 1);
    assert.deepEqual(registry.failures.list(), failing);
    assert.deepEqual((await follow([GOOD, BAD], working)).added, ["aify-bad"]);
    assert.deepEqual([registry.failures.list(), registry.names()], [[], ["aify-good", "aify-bad"]], "started, so nothing is wrong now");
    await follow([GOOD], working);
    await follow([GOOD, BAD], BREAKS[stage]);
    assert.deepEqual(registry.failures.list(), failing);
    await follow([GOOD], working);
    assert.deepEqual(registry.failures.list(), [], "a service nobody registers has no failing plugin");
    assert.deepEqual(registry.names(), ["aify-good"]);
  });
}

test("AFTER A BOOT WHERE ONE COULD NOT BE BUILT, the next registry check starts it once it can be", async () => {
  const registry = new ServicePlugins();
  await startServicePlugins({ registry, host, services: [BAD, GOOD], build: builder(BREAKS.build) });
  const outcome = await followRegistry({ registry, host, services: [BAD, GOOD], build: builder(working) });
  assert.deepEqual([outcome.added, registry.failures.list()], [["aify-bad"], []]);
});

test("A SECOND PLUGIN OF ONE NAME is refused and not listed: the service's first plugin runs", async () => {
  const registry = new ServicePlugins();
  const outcome = await startServicePlugins({ registry, host, services: [GOOD, { ...GOOD }], build: builder(working) });
  assert.deepEqual([outcome.started, outcome.refused.length, registry.failures.list()], [["aify-good"], 1, []]);
});

test("WITH EVERY PLUGIN RUNNING, /health is as it was plus one empty list, and the doctor has no row", async () => {
  const registry = new ServicePlugins();
  const outcome = await startServicePlugins({ registry, host, services: [BAD, GOOD], build: builder(working) });
  assert.deepEqual(outcome, { started: ["aify-bad", "aify-good"], refused: [], failed: [], unserved: [] });
  const { pluginFailures, ...body } = await health(registry);
  assert.deepEqual(pluginFailures, []);
  assert.deepEqual(body.plugins, [{ name: "aify-bad", state: {} }, { name: "aify-good", state: {} }]);
  assert.equal(row({ ...body, pluginFailures }), null);
  assert.equal(pluginProblemsCheck({ answered: true, plugins: body.plugins }), null, "an aify-env from before the list");
  const telling = [{ name: "aify-good", state: { problems: ["cannot read a folder"] } }];
  const both = JSON.stringify(row({ plugins: telling, pluginFailures: [{ service: "aify-bad", stage: "start", reason: "no" }] }));
  assert.ok(both.includes("aify-bad: its plugin did not start: no") && both.includes("aify-good: cannot read a folder"), both);
});

test("THE REASON carries no key, no second line and no file contents, and is short", async () => {
  const KEY = "fixture-api-key-0123456789", SECRETS = "fixture-secrets-key-9876";
  const service = { ...BAD, credentialRefs: { secretsCredentialRef: "ref" } };
  const credential = async (_service, field) => (field === "secretsCredentialRef" ? SECRETS : KEY);
  const reasonFor = async (error, read = credential) => {
    const failures = new PluginFailures();
    await failures.note(service, "start", error, read);
    return failures.list()[0].reason;
  };
  const both = await reasonFor(new Error(`refused ${KEY} and ${SECRETS}, then ${KEY}`));
  assert.equal(both, "refused <the service's key> and <the service's key>, then <the service's key>");
  const long = await reasonFor(new Error(`${"x".repeat(190)}${KEY}`));
  assert.ok(!long.includes("fixture") && long.length <= 201, "a key across the cut leaves no part of itself");
  const traced = new Error(`first line\n    at secret (C:/fixture/file.mjs:1:1)`);
  assert.equal(await reasonFor(traced), "first line");
  assert.equal(await reasonFor("plain \u001b[31mtext"), "plain [31mtext");
  let parsed;
  try { JSON.parse("{\"password\": hunter2}"); } catch (error) { parsed = error; }
  assert.match(parsed.message, /hunter2/, "CONTROL: the parser quotes the file");
  assert.doesNotMatch(await reasonFor(parsed), /hunter2|password/);
  const unread = await reasonFor(new Error(`refused ${KEY}`), async () => { throw new Error("store locked"); });
  assert.ok(!unread.includes(KEY) && /could not be read/.test(unread), unread);
});

test("THE REAL DAEMON: one plugin fails to start, and its /health and the doctor name it beside the one that runs", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aify-broken-plugin-"));
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const registry = path.join(dir, "services.json");
  fs.writeFileSync(registry, JSON.stringify({ version: 1, services: {
    "aify-comms": { endpoint: "http://127.0.0.1:1" }, "aify-dashboard": { endpoint: "http://127.0.0.1:1" } } }));
  // Loaded before the daemon's own code, so the plugin it builds is the real one with only its start replaced.
  const preload = path.join(dir, "break.mjs");
  fs.writeFileSync(preload, `import { ServicePlugins } from ${JSON.stringify(pathToFileURL(path.join(root, "lib", "service-plugins.mjs")).href)};
const register = ServicePlugins.prototype.register;
ServicePlugins.prototype.register = function (plugin) {
  if (plugin?.name === "aify-comms") plugin.start = async () => { throw new Error("fixture: broken"); };
  return register.call(this, plugin);
};
`);
  const port = await freePort();
  const env = sealedDaemonEnv({ AIFY_ENV_PROCESS_RECORD: path.join(dir, "owned.json"), AIFY_SERVICE_REGISTRY: registry });
  const child = spawn(process.execPath, ["--import", pathToFileURL(preload).href, path.join(root, "bin", "aify-env.mjs"), "--port", String(port)],
    { env: sealedHomeEnv(env), stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { output += chunk; });
  t.after(async () => {
    const gone = new Promise((resolve) => child.once("exit", resolve));
    if (child.exitCode === null) { child.kill(); await gone; }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  let body = null;
  for (const deadline = Date.now() + 20_000; Date.now() < deadline && !body?.pluginFailures?.length; await new Promise((resolve) => setTimeout(resolve, 100))) {
    body = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) }).then((answer) => answer.json(), () => null);
  }
  assert.deepEqual(body?.pluginFailures, [{ service: "aify-comms", stage: "start", reason: "fixture: broken" }], output);
  assert.deepEqual(body.plugins.map(({ name }) => name), ["aify-dashboard"], output);
  const checks = await collectEnvironmentChecks({ endpoint: "http://fixture", probe: false, knock: async () => ({ ok: true, status: 200, body }),
    readRegistry: () => ({ missing: true }), terminalSupport: () => ({ available: true }), readCredentialStore: async () => ({ names: [] }) });
  const problems = checks.find(({ id }) => id === "plugin-problems");
  assert.equal(problems?.state, "failed", JSON.stringify(checks));
  assert.match(problems.detail, /aify-comms: its plugin did not start: fixture: broken/);
});
