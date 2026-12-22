// A defined worker's secret reaches that worker's environment and nowhere else (aify-dashboard
// docs/DESIGN-SECRETS-INJECTION.md, rule 7, test 1, and gap 4 of its review).
//
// THE REAL PATH. The aify-dashboard plugin and the aify-comms plugin, started through a real ServicePlugins the way the
// daemon starts them, a real DefinitionStore, a real Runner starting a real bash launcher in a real terminal, and a
// real HTTP listener standing in for the dashboard. aify-comms is a recording fake `api`: everything the host would
// send it is an argument to one of its calls, and every argument is kept.
//
// THE WORKER PRINTS NOTHING, so a byte of the value in its output stream or the Runner's replay is a defect, not the
// documented limit (a worker that echoes its env publishes it; that is environment injection's limit, not tested here).
//
// IT TOUCHES NOTHING THE OPERATOR OWNS: temp directories, an ephemeral loopback port, a launcher written for the test.

import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import test from "node:test";

import { DefinitionStore } from "../lib/agent-definitions.mjs";
import { LifecycleJournal } from "../lib/agent-lifecycle.mjs";
import { createAgentLifecyclePorts } from "../lib/daemon-agent-lifecycle.mjs";
import { createCommsPlugin } from "../lib/plugins/aify-comms/index.mjs";
import "./_dashboard-host-functions.mjs";
import { createDashboardPlugin } from "../lib/plugins/aify-dashboard/index.mjs";
import { Runner, terminalSupport } from "../lib/runner.mjs";
import { PluginHost, PluginProcesses, ServicePlugins } from "../lib/service-plugins.mjs";

const ALL = new Set(["claude", "codex", "hermes"]);
const slashed = (p) => p.replace(/\\/g, "/");
const noTerminal = !terminalSupport().available && "this host has no terminal support, so no real worker can start";

/**
 * The four whole-string forms searched: raw, base64, hex and JSON-escaped. PURE. For a plain ASCII value raw and
 * JSON-escaped are one string. A value split across two records, or written in any other encoding, is not found.
 */
const formsOf = (value) => [value, Buffer.from(value).toString("base64"), Buffer.from(value).toString("hex"), JSON.stringify(value).slice(1, -1)];

/** The labels of the places that hold any form of `value`. PURE. */
function holding(places, value) {
  const forms = formsOf(value);
  return places.filter(([, content]) => forms.some((form) => String(content).includes(form))).map(([label]) => label);
}

/** Every file under `dir`, as [path, text], except those `skip` names. */
function filesUnder(dir, skip) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (skip.has(full)) continue;
    if (entry.isDirectory()) out.push(...filesUnder(full, skip));
    else out.push([slashed(full), fs.readFileSync(full, "latin1")]);
  }
  return out;
}

async function until(condition, what, ms = 15_000) {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** A dashboard serving `value` for every secret, recording every request with its body. */
async function fakeDashboard(t, value) {
  const requests = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      requests.push(JSON.stringify({ method: request.method, url: request.url, headers: request.headers, body }));
      const match = /^\/api\/v1\/projects\/[^/]+\/secrets\/([^/]+)\/value$/.exec(request.url ?? "");
      response.writeHead(match ? 200 : 404, { "content-type": "application/json" });
      response.end(JSON.stringify(match ? { name: decodeURIComponent(match[1]), value } : { error: "no such route", code: "not_found" }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }));
  return { endpoint: `http://127.0.0.1:${server.address().port}`, requests };
}

/**
 * Start one defined worker, whose definition names OPENAI_API_KEY, through both plugins, with the dashboard serving
 * `value`. The launcher writes what bash sees, and what a child bash execs sees, to two files and prints nothing.
 */
async function startDefinedWorker(t, value) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aify-sentinel-"));
  const storeDir = path.join(root, "definitions");
  const out = path.join(root, "worker-saw");
  const launcher = path.join(root, "claude-aify");
  // The child writes what it saw, then holds until released, so the host's records of a RUNNING worker can be read.
  const childScript = 'const fs = require("fs"); const out = process.env.SECRET_OUT; fs.writeFileSync(out + ".child", process.env.OPENAI_API_KEY ?? "");'
    + ' const held = setInterval(() => { if (fs.existsSync(out + ".release")) clearInterval(held); }, 20);';
  fs.writeFileSync(launcher, ["#!/bin/bash", 'HARNESS_WRAPPER_VERSION="0.6.0"',
    'printf "%s" "$OPENAI_API_KEY" > "$SECRET_OUT.bash"',
    `exec "$NODE_FOR_TEST" -e '${childScript}'`, ""].join("\n"), { mode: 0o700 });

  const store = new DefinitionStore({ dir: storeDir, lockWaitMs: 2000 });
  await store.set("lead", { name: "Lead", role: "coder", harness: "claude", mode: "managed", workspace: slashed(root),
    model: "", effort: "", instructions: "", env: {}, herdrSpace: false,
    secrets: { project: "p1", names: ["OPENAI_API_KEY"] } }, { installed: ALL });
  const { storeId } = await store.list();

  const dashboard = await fakeDashboard(t, value);
  const sent = [];
  let handedOut = false;
  const record = (call) => async (...args) => { sent.push(JSON.stringify([call, ...args])); return {}; };
  const api = {
    identity: { bridgeId: "bridge-test" },
    heartbeat: record("heartbeat"), claim: record("claim"),
    async claimControls(...args) {
      sent.push(JSON.stringify(["claimControls", ...args]));
      if (handedOut) return { controls: [] };
      handedOut = true;
      return { controls: [{ id: "ctl-1", terminalId: "term-1", action: "start", cols: 80, rows: 24 }] };
    },
    async launch(...args) {
      sent.push(JSON.stringify(["launch", ...args]));
      return { launch: { terminalId: "term-1", agentId: "lead", runtime: "claude-code", argv: [slashed(launcher), "--aify-agent", "lead"],
        cwd: slashed(root), env: { SECRET_OUT: slashed(out), NODE_FOR_TEST: slashed(process.execPath) },
        definition: { storeId, incarnation: 1, revision: 1 } } };
    },
    reportControl: record("reportControl"), terminalOutput: record("terminalOutput"),
    async claimDefinitionRequests(...args) { sent.push(JSON.stringify(["claimDefinitionRequests", ...args])); return { requests: [] }; },
    async pushDefinitions(...args) { sent.push(JSON.stringify(["pushDefinitions", ...args])); return { ok: true, refused: [] }; },
  };

  const ownedFile = path.join(root, "env-processes.json");
  // The managed host the daemon's agent-state answers as: 0.9 refuses a managed child without one. What it is handed
  // is what agent-state would keep, so it is searched too.
  const managed = [];
  let current = null;
  const runner = new Runner({ ownedFile, managedHost: () => ({ instance: "default", url: "http://127.0.0.1:1",
    host: {
      startManaged: (record) => { managed.push(JSON.stringify(record)); current = record; },
      endManaged: (lifetime) => { managed.push(lifetime); if (current?.lifetime === lifetime) current = null; return { problem: "" }; },
    } }) });
  const registry = new ServicePlugins();
  const logs = [];
  // The host grant is the root and platform the comms plugin below advertises and launches in.
  const processes = new PluginProcesses(runner, { cwdRoots: async () => [slashed(root)], windows: process.platform === "win32" });
  const host = new PluginHost({ processes, environmentId: "", log: (line) => logs.push(line),
    credential: async (service, field) => (field === "secretsCredentialRef" ? "fetch-key-for-the-secrets-route-01" : "api-key-for-the-test-only-0123"),
    spawnEnv: () => registry.capabilities("spawnEnv") });
  t.after(async () => {
    await registry.stopAll();
    for (const { id } of runner.list()) await runner.stop(id).catch(() => {});
  });
  // A dedicated instance's dashboard plugin: it offers the contributor and reports no heads, so the dashboard sees
  // only the fetch. An ordinary one offers the same (the-dashboard-plugin-fetches-a-workers-secrets.test.js).
  // On 0.9 the yield is asked per tick through `servedElsewhere`; answering yes keeps the ticks from reporting heads.
  await registry.add(createDashboardPlugin({ endpoint: dashboard.endpoint, servedElsewhere: async () => true, service: { name: "aify-dashboard", endpoint: dashboard.endpoint } }), host);
  // THE DAEMON'S LIFECYCLE PORT, as bin wires it: on 0.9 a defined automatic start is admitted through it, and without
  // it the start is refused as automatic-lifecycle-capability-unavailable before anything is contributed.
  const aifyHome = path.join(root, "aify-home");
  fs.mkdirSync(aifyHome);
  new LifecycleJournal({ file: path.join(aifyHome, "agent-lifecycle.json") }).initialize({ priorBoot: false });
  // Agent-state's reading of the agent, from what the managed host was handed: cold until the worker is recorded, so
  // the admission sees the birth it produced (matchesBirth, daemon-agent-lifecycle.mjs).
  const identity = () => ({ current, conflict: false, unknown: false });
  const agents = { ...createAgentLifecyclePorts({ aifyHome, machineId: "win32:test-host",
    stateHost: { rawIdentity: identity }, runner, definitions: store }), rawIdentity: identity };
  const comms = createCommsPlugin({ endpoint: "http://127.0.0.1:1", machineId: "win32:test-host", windows: process.platform === "win32", api,
    advertisement: async () => ({ hostname: "test-host", kind: "test" }), cwdRoots: async () => [slashed(root)],
    definitions: store, agents, installedHarnesses: async () => ALL, setTimeoutImpl: () => 0, clearTimeoutImpl: () => {} });
  await registry.add(comms, host);

  await until(() => sent.some((s) => s.startsWith('["reportControl"')), "the start to be reported");
  await until(() => fs.existsSync(`${out}.child`),
    `the worker to write what it saw; the start was reported as ${sent.find((s) => s.startsWith('["reportControl"'))}`);
  // What the host keeps about a running worker, read while it runs: its owned-process record drops it at exit.
  const whileRunning = { owned: fs.readFileSync(ownedFile, "latin1"), listed: runner.list(), health: JSON.stringify(registry.report()) };
  const bound = boundWorker({ reported: JSON.parse(sent.find((s) => s.startsWith('["reportControl"')))[2],
    listed: whileRunning.listed, owned: whileRunning.owned });
  assert.ok(bound.handle, `the observations are bound to one worker: ${bound.refused}`);
  const { handle } = bound;
  fs.writeFileSync(`${out}.release`, "");
  // THAT worker's exit, by its own id, before anything is read as "after".
  await until(() => !runner.list().some((p) => p.id === handle), `worker ${handle} to exit`);
  return { root, out, runner, registry, logs, sent, dashboard, storeDir, handle, whileRunning, managed };
}

/**
 * The one worker a start produced, or why the observations cannot be bound to one. PURE.
 *
 * A start is bound only by a completed report naming a non-empty handle, a live registry row with that id, and an
 * owned-process entry with that id. An empty handle would match everything: `includes("")` holds for any text, and
 * "no row has id ''" holds while a real worker still runs.
 */
function boundWorker({ reported, listed, owned }) {
  const handle = String(reported?.handle ?? "");
  if (reported?.status !== "completed" || !handle) return { refused: `no completed report with a handle: ${JSON.stringify(reported)}` };
  if (!(Array.isArray(listed) && listed.some((row) => row?.id === handle))) return { refused: `${handle} is not in the runner's registry` };
  let entries;
  try { entries = JSON.parse(owned); } catch { return { refused: "env-processes.json is not JSON" }; }
  if (!(Array.isArray(entries) && entries.some((entry) => entry?.id === handle))) return { refused: `${handle} is not in env-processes.json` };
  return { handle };
}

test("the observations bind to a worker only by a completed report's handle, its registry row and its owned entry", () => {
  // The adverse controls for boundWorker: a report without a handle, an empty record, and a live worker it does not name.
  const live = [{ id: "worker-A" }];
  const owned = JSON.stringify([{ id: "worker-A" }]);
  assert.deepEqual(boundWorker({ reported: { status: "completed", handle: "worker-A" }, listed: live, owned }), { handle: "worker-A" });
  assert.match(boundWorker({ reported: { status: "completed" }, listed: live, owned: "[]" }).refused, /no completed report with a handle/);
  assert.match(boundWorker({ reported: { status: "failed", handle: "worker-A" }, listed: live, owned }).refused, /no completed report/);
  assert.match(boundWorker({ reported: { status: "completed", handle: "worker-B" }, listed: live, owned }).refused, /worker-B is not in the runner's registry/);
  assert.match(boundWorker({ reported: { status: "completed", handle: "worker-A" }, listed: live, owned: "[]" }).refused, /not in env-processes.json/);
});

test("THE SENTINEL reaches the worker's env, and no byte of it is anywhere else", { skip: noTerminal, timeout: 60_000 }, async (t) => {
  // The bug: a secret's value written anywhere but the worker's env: a log line, /health, the process registry or its
  // file, a definition file, its trash or receipts, anything sent to either service, the output stream, the replay.
  const SENTINEL = `sentinel-${randomBytes(12).toString("hex")}`;
  const run = await startDefinedWorker(t, SENTINEL);
  const report = run.sent.find((s) => s.startsWith('["reportControl"'));
  assert.doesNotMatch(report, /failed/, `the start was refused: ${report}`);

  // POSITIVE CONTROLS, in the same run: the worker saw the value in bash and in the process bash exec'd, and the
  // instrument finds a planted copy in each form it searches.
  assert.equal(fs.readFileSync(`${run.out}.bash`, "utf8"), SENTINEL, "bash saw the value");
  assert.equal(fs.readFileSync(`${run.out}.child`, "utf8"), SENTINEL, "and so did its child");
  for (const form of formsOf(SENTINEL)) assert.deepEqual(holding([["planted", `x${form}y`]], SENTINEL), ["planted"], form);

  // THE REPLAY of the bound worker, as a console attaching after it exited is handed it.
  const replay = [];
  const unsubscribe = run.runner.subscribe(run.handle, (chunk) => replay.push(String(chunk)));
  assert.ok(unsubscribe, `worker ${run.handle}'s stream is still held, so its replay is read`);
  unsubscribe();
  const places = [
    ...run.logs.map((line, i) => [`log line ${i}`, line]),
    ["/health plugins", JSON.stringify(run.registry.report())],
    ["the runner's registry", JSON.stringify(run.runner.list())],
    ["the runner's history", JSON.stringify(run.runner.history())],
    ["env-processes.json while the worker ran", run.whileRunning.owned],
    ["the runner's registry while the worker ran", JSON.stringify(run.whileRunning.listed)],
    ["/health plugins while the worker ran", run.whileRunning.health],
    ["the runner's replay", replay.join("")],
    ...run.managed.map((record, i) => [`agent-state managed record ${i}`, record]),
    // Labelled by the call, so a leak names its destination: `terminalOutput` is the output stream.
    ...run.sent.map((call, i) => [`aify-comms ${JSON.parse(call)[0]} (call ${i})`, call]),
    ...run.dashboard.requests.map((request, i) => [`sent to aify-dashboard ${i}`, request]),
    ...filesUnder(run.root, new Set([`${run.out}.bash`, `${run.out}.child`])),
  ];
  assert.ok(places.some(([label]) => label.endsWith("env-processes.json")), "the runner's file was written, so it is searched");
  assert.ok(places.some(([label]) => label.includes("/definitions/")), "the definition store's files are searched");
  assert.ok(places.some(([label]) => label.startsWith("agent-state managed record")), "the managed lifetime was recorded, so it is searched");
  const found = holding(places, SENTINEL);
  assert.deepEqual(found, [], `no byte of the value outside the worker's env; found in: ${found.join(", ")}`);
});

test("MEASURED: a value holding CR, LF and both arrives intact, in bash and in what bash execs", { skip: noTerminal, timeout: 60_000 }, async (t) => {
  // Gap 3: a launcher is a bash script, and a value with a line ending in it might arrive changed rather than refused.
  // The review: keep it if it arrives intact, refuse it with that reason if not. This is that measurement, through the
  // real path, with the bytes compared exactly; a tab and a trailing CR are in it too.
  const value = `first\r\nsecond\rthird\nfourth\tfifth\r`;
  const run = await startDefinedWorker(t, value);
  assert.equal(Buffer.from(fs.readFileSync(`${run.out}.bash`)).toString("hex"), Buffer.from(value).toString("hex"), "bash");
  assert.equal(Buffer.from(fs.readFileSync(`${run.out}.child`)).toString("hex"), Buffer.from(value).toString("hex"), "the child");
});
