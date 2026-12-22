#!/usr/bin/env node
// A definition changed on this host reaches aify-comms at once, not at the end of a held claim or on the 60 s timer.
//
// aify-comms stamps every restart and removal with the revision of the copy it holds, and this host refuses an older
// one. So a restart just after a model pick was refused until the timer had run (found live 2026-12-22). Here the store,
// the pick's receiver, the lifecycle's check and the plugin with its loops are real; the service is a fake that holds
// its claims open and stamps from the last copy it was sent, as the real one does.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { DefinitionStore } from "../lib/agent-definitions.mjs";
import { AgentLifecycle, LifecycleJournal } from "../lib/agent-lifecycle.mjs";
import { DefinitionSync } from "../lib/plugins/aify-comms/definition-sync.mjs";
import { createCommsPlugin } from "../lib/plugins/aify-comms/index.mjs";
import { LifecycleSync } from "../lib/plugins/aify-comms/lifecycle-sync.mjs";
import { LIFETIME, barrier, choice, receiver } from "./fixtures/model-selection.mjs";

const MACHINE = "win32:test-host";
const ID = "fixture";

async function until(condition, what) {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** The service: its copy of the definitions, and claims it holds open until there is work. */
function fakeService() {
  const reports = new Map();
  const queued = [];
  const held = [];
  let deliver = null, asked = 0;
  const service = {
    copy: null, pushes: 0, failPushes: 0, heldClaims: () => held.length,
    copyRevision: () => service.copy?.entries.find((entry) => entry.id === ID)?.revision ?? null,
    /** Ask for `action`, stamped from the copy held now, and wait for this host's answer. */
    async ask(action, lifetime) {
      const entry = service.copy.entries.find((one) => one.id === ID);
      const id = `request-${++asked}`;
      queued.push({ id, agentId: ID, machineId: MACHINE, storeId: service.copy.storeId,
        expectedIncarnation: entry.incarnation, expectedRevision: entry.revision, expectedLifetime: lifetime,
        action, requestedBy: "agent", freshContext: false });
      deliver?.();
      await until(() => reports.has(id), `the answer to ${action}`);
      return reports.get(id);
    },
    api: {
      identity: { bridgeId: "bridge-test" },
      async heartbeat() { return {}; },
      async claim() { return {}; },
      async claimControls() { return { controls: [] }; },
      claimDefinitionRequests: () => new Promise((resolve) => { held.push(() => resolve({ requests: [], held: true })); }),
      claimLifecycleRequests: () => new Promise((resolve) => {
        deliver = () => { if (queued.length) { deliver = null; resolve({ requests: queued.splice(0), held: true }); } };
        held.push(() => resolve({ requests: [], held: true }));
        deliver();
      }),
      async reportLifecycleRequest(_environment, id, _machine, result) {
        reports.set(id, { ...result, copyWhenReported: service.copyRevision() });
      },
      async pushDefinitions(_environment, body) {
        service.pushes += 1;
        if (service.failPushes > 0) { service.failPushes -= 1; throw new Error("the service is restarting"); }
        service.copy = body;
        return { ok: true, refused: [] };
      },
    },
    letGo() { for (const release of held.splice(0)) release(); },
  };
  return service;
}

async function host(t) {
  const picks = await receiver(t);
  const service = fakeService();
  const journal = new LifecycleJournal({ file: path.join(picks.home, "journal.json") });
  journal.initialize({ priorBoot: false });
  let current = { lifetime: LIFETIME, pid: 1, handle: "h", instance: "fixture", mode: "managed" };
  const lifecycle = new AgentLifecycle({ journal, definitions: picks.store, machineId: MACHINE,
    identity: () => ({ current, conflict: false, unknown: false }), installed: async () => picks.installed,
    buildSpec: async () => ({ command: "x", args: [] }), stop: async () => { current = null; return true; },
    start: async () => { current = { lifetime: "next", pid: 2, handle: "h2", instance: "fixture", mode: "managed" }; } });
  const plugin = createCommsPlugin({ endpoint: "http://127.0.0.1:1", machineId: MACHINE, api: service.api,
    advertisement: async () => ({ hostname: "test-host", kind: "win32" }), definitions: picks.store,
    installedHarnesses: async () => picks.installed,
    // Without the plugin's own launch, so the lifecycle starts through the ports above.
    agents: { lifecycle: { execute: (request) => lifecycle.execute(request) }, rawIdentity: () => null },
    // No timer ever fires, so nothing here is sent by one.
    setTimeoutImpl: () => 0, clearTimeoutImpl: () => {} });
  const stop = async () => { const stopping = plugin.stop(); service.letGo(); await stopping; };
  t.after(stop);
  await plugin.start({ processes: { list: () => [] } });
  await until(() => service.copyRevision() === 1 && service.heldClaims() === 2, "the first copy and two held claims");
  return { service, picks, stop, ask: (action) => service.ask(action, current?.lifetime ?? null),
    pick: async (value, at) => assert.equal((await picks.send(choice(at, value))).body.changed, true) };
}

test("CONTROL: with nothing changed, a restart runs and nothing more is sent", async (t) => {
  const h = await host(t);
  assert.equal((await h.ask("restart")).status, "done");
  assert.equal(h.service.pushes, 1);
});

for (const action of ["restart", "delete"]) {
  test(`A ${action.toUpperCase()} JUST AFTER A MODEL PICK RUNS: the pick is sent while the claim is still held`, async (t) => {
    const h = await host(t);
    await h.pick("picked", 10);
    await until(() => h.service.copyRevision() === 2, "the pick to reach the service");
    assert.equal(h.service.heldClaims(), 2, "both claims are still held open");
    const answer = await h.ask(action);
    assert.equal(answer.status, "done", JSON.stringify(answer));
  });
}

test("A CHANGE BY ANOTHER PROCESS: the refusal stands, the copy is current when it is reported, and the next try runs", async (t) => {
  const h = await host(t);
  const other = new DefinitionStore({ dir: path.join(h.picks.home, "definitions") });
  const { agent } = await h.picks.read();
  await other.set(ID, { ...agent, model: "from the command line" }, { installed: h.picks.installed });
  // `read` above and this ask are the only calls that open this process's store, and only the ask comes after the change.
  assert.equal(h.service.copyRevision(), 1, "the service still holds the older copy");
  const refused = await h.ask("restart");
  assert.deepEqual([refused.status, refused.outcome, refused.copyWhenReported], ["refused", "revision-moved", 2]);
  assert.equal((await h.ask("restart")).status, "done");
});

test("A SEND THAT FAILED IS MADE GOOD BY THE REFUSAL, so the next try runs without the timer", async (t) => {
  const h = await host(t);
  h.service.failPushes = 1;
  await h.pick("picked", 10);
  await until(() => h.service.pushes === 2, "the send that fails");
  assert.equal(h.service.copyRevision(), 1);
  const refused = await h.ask("restart");
  assert.deepEqual([refused.outcome, refused.copyWhenReported], ["revision-moved", 2]);
  assert.equal((await h.ask("restart")).status, "done");
});

test("A STOPPED PLUGIN sends nothing more", async (t) => {
  const h = await host(t);
  await h.stop();
  await h.pick("picked", 10);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(h.service.pushes, 1);
});

test("ONLY A REFUSAL FOR AN OLD COPY SENDS, and it sends before it reports", async () => {
  for (const [outcome, sends] of [["revision-moved", true], ["incarnation-moved", true], ["store-moved", true],
    ["lifetime-moved", false], ["not-owner", false]]) {
    const calls = [];
    const request = { id: "r", agentId: "a", machineId: "m", storeId: "s", expectedIncarnation: 1, expectedRevision: 1,
      expectedLifetime: "l", action: "stop", requestedBy: "operator" };
    const sync = new LifecycleSync({ machineId: "m", sendDefinitions: async () => { calls.push("send"); },
      lifecycle: { execute: async () => ({ status: "refused", outcome, resultLifetime: null, finishedAt: "2026-12-22T00:00:00Z" }) },
      api: { claimLifecycleRequests: async () => ({ requests: [request] }),
        reportLifecycleRequest: async () => { calls.push("report"); } } });
    await sync.pass("e");
    assert.deepEqual(calls, sends ? ["send", "report"] : ["report"], outcome);
  }
});

const agent = (over = {}) => ({ name: "Lead", role: "coder", harness: "claude", mode: "managed", workspace: "C:/work",
  model: "m1", effort: "", instructions: "", env: {}, herdrSpace: true, ...over });
const ALL = new Set(["claude", "codex", "hermes"]);

async function lead(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aify-moved-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new DefinitionStore({ dir, lockWaitMs: 300 });
  await store.set("lead", agent(), { installed: ALL });
  return { dir, store };
}

test("SENDS GO ONE AT A TIME AND IN ORDER: changes made during one share the next, which carries the last of them", async (t) => {
  const { store } = await lead(t);
  const first = barrier();
  const sent = [];
  let sending = 0, begun = 0;
  const sync = new DefinitionSync({ store, installed: () => { begun += 1; return ALL; }, machineId: "m", api: { async pushDefinitions(_environment, body) {
    assert.equal(++sending, 1, "never two at once");
    sent.push(body.entries[0].revision);
    if (sent.length === 1) await first.promise;
    sending -= 1;
    return { refused: [] };
  } } });
  const waiting = [sync.push("e")];
  await until(() => sent.length === 1, "the first send");
  for (const model of ["m2", "m3", "m4"]) {
    await store.set("lead", agent({ model }), { installed: ALL });
    waiting.push(sync.changed("e"));
  }
  first.resolve();
  await Promise.all(waiting);
  assert.deepEqual(sent, [1, 4]);
  const last = sync.push("e");
  assert.equal(begun, 3, "with nothing being sent, the next begins at once");
  await last;
  assert.deepEqual(sent, [1, 4, 4]);
});

test("A REQUEST BEING APPLIED IS STILL REPORTED BEFORE THE SEND, and a change found by a refused one is sent after it", async (t) => {
  const { store, dir } = await lead(t);
  const { storeId } = await store.list();
  const calls = [];
  const batches = [];
  const sync = new DefinitionSync({ store, installed: () => ALL, machineId: "m", api: {
    claimDefinitionRequests: async () => ({ requests: batches.shift() ?? [] }),
    reportDefinitionRequest: async (_environment, _id, _machine, result) => { calls.push(`report ${result.status}`); },
    pushDefinitions: async (_environment, body) => { calls.push(`send ${body.entries[0].revision}`); return { refused: [] }; } } });
  store.onMoved(() => { sync.changed("e"); });
  const request = (id, expectedRevision) => ({ id, agentId: "lead", storeId, expectedIncarnation: 1, expectedRevision, patch: { model: id } });
  batches.push([request("asked", 1)]);
  await sync.pass("e");
  await sync.push("e");
  assert.deepEqual(calls, ["send 1", "report done", "send 2", "send 2"], "one send for the change, then this test's own");
  calls.length = 0;
  await new DefinitionStore({ dir }).set("lead", agent({ model: "elsewhere" }), { installed: ALL });
  batches.push([request("late", 2)]);
  await sync.pass("e");
  assert.deepEqual(calls, ["report refused", "send 3"]);
});

test("THE STORE SAYS WHEN IT MOVED: its own change, and one another process made; not a read, not its own snapshot", async (t) => {
  const { store, dir } = await lead(t);
  let moved = 0;
  const reads = [];
  // A listener may read the store, so the lock is released by the time it is told.
  const stop = store.onMoved(() => { moved += 1; reads.push(store.list()); });
  store.onMoved(() => { throw new Error("a listener that fails"); });
  const after = async (work) => { moved = 0; await work(); await Promise.all(reads.splice(0)); return moved; };
  assert.equal(await after(() => store.list()), 0, "a read");
  assert.equal(await after(() => store.set("lead", agent({ model: "m2" }), { installed: ALL })), 1, "a change");
  assert.equal(await after(() => store.snapshot({ installed: ALL })), 0, "a snapshot, which moves the revision itself");
  const other = new DefinitionStore({ dir, lockWaitMs: 300 });
  await other.set("lead", agent({ model: "m3" }), { installed: ALL });
  assert.equal(await after(() => store.list()), 1, "a change another process made");
  assert.equal(await after(() => store.list()), 0, "said once");
  assert.equal(await after(() => store.remove("lead")), 1, "a removal");
  stop();
  assert.equal(await after(() => store.set("lead", agent(), { installed: ALL })), 0, "after it stopped listening");
});
