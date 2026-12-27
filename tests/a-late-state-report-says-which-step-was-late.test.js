// A screen change that reaches a service late leaves one line in the log that names the late step (GitHub issue #63).
//
// One turn end in 38 watched on a live host reached the service 11 s after the console showed it, and nothing recorded
// whether reading the screen or sending the state took the time. The line only says; nothing waits or retries for it.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { AgentStateHost } from "../lib/agent-state-host.mjs";
import { AgentStateSender } from "../lib/agent-state-sender.mjs";
import { DefinitionStore } from "../lib/agent-definitions.mjs";
import { CREDENTIAL_ABSENT } from "../lib/credential-store.mjs";
import { observeScreen } from "../lib/harness-screens/screen-observer.mjs";

const LIFE = "7f3c9e2a-0000-4000-8000-000000000001";
const flush = async () => { for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve)); };

/** The real sender over one managed agent whose screen the test sets. `answer` decides each request. */
async function fixture(t, answer = () => new Response(null, { status: 204 })) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "late-state-"));
  let clock = 1_000_000, state = "working";
  const host = new AgentStateHost({ aifyHome: home, instance: "default", population: "managed", nowUs: () => clock * 1000, probe: () => new Map() });
  host.boot();
  host.startManaged({ agentId: "worker", lifetime: LIFE, instance: "default", pid: 9, handle: "p1" });
  const reports = [], bodies = [];
  const sender = new AgentStateSender({
    identity: { machineId: "win32:fixture", instance: "default", generation: 10, incarnationId: "boot" },
    stateHost: host, definitions: new DefinitionStore({ dir: path.join(home, "defs") }),
    lifecycle: { stopFacts: () => new Map() }, observedHarnesses: async () => new Set(["claude"]),
    screens: () => [{ handle: "p1", lifetime: LIFE, state, rule: "fixture" }],
    readRegistry: () => JSON.stringify({ version: 1, services: { x: { endpoint: "http://fixture.invalid", agentState: { path: "/state" } } } }),
    credential: async () => ({ state: CREDENTIAL_ABSENT }), nowMs: () => clock, setTimeoutImpl: () => 0, clearTimeoutImpl: () => {},
    fetchImpl: async (_url, options) => { bodies.push(JSON.parse(options.body)); return answer(bodies.length); },
    report: (line) => reports.push(line) });
  t.after(() => { sender.stop(); fs.rmSync(home, { recursive: true, force: true }); });
  const tick = async () => { await sender.tick(); await flush(); };
  await tick();
  assert.equal(bodies.length, 1, "the service has the first full report");
  return { sender, tick, reports, bodies, pass: (ms) => { clock += ms; }, now: () => clock, turn: (next) => { state = next; } };
}

test("a change that arrives within two seconds leaves no line", async (t) => {
  const f = await fixture(t);
  f.turn("idle");
  f.sender.screenChanged({ lifetime: LIFE, outputAt: f.now() - 700, readAt: f.now() });
  f.pass(1_000);
  await f.tick();
  assert.equal(f.bodies[1].agents[0].state, "idle", "control: the change was sent");
  assert.deepEqual(f.reports, []);
});

test("each late step is named with its own time, once", async (t) => {
  let release;
  const f = await fixture(t, (number) => (number === 2 ? new Promise((resolve) => { release = resolve; }) : new Response(null, { status: 204 })));
  f.turn("idle");
  f.sender.screenChanged({ lifetime: LIFE, outputAt: f.now() - 3_000, readAt: f.now() });
  f.pass(4_000);
  await f.tick();
  f.pass(5_000);
  release(new Response(null, { status: 204 }));
  await flush();
  assert.deepEqual(f.reports, [
    'agent state "x": late, worker\'s screen changed 12.0 s before the answer: 3.0 s to read it, 4.0 s until it was sent, 5.0 s for the answer',
  ]);
  f.pass(9_000);
  f.turn("working");
  await f.tick();
  assert.equal(f.bodies.length, 3, "control: another change went out");
  assert.equal(f.reports.length, 1, "an acknowledged change is not reported again");
});

test("a refused report keeps the change waiting, and one that changed no word is forgotten", async (t) => {
  const f = await fixture(t, (number) => new Response(null, { status: number === 2 ? 500 : 204 }));
  f.turn("idle");
  f.sender.screenChanged({ lifetime: LIFE, outputAt: f.now(), readAt: f.now() });
  await f.tick();
  assert.deepEqual(f.reports, ['agent state "x": not-applied']);
  f.pass(6_000);
  await f.tick();
  assert.match(f.reports[1], /changed 6\.0 s before the answer: 0\.0 s to read it, 6\.0 s until it was sent/);
  f.sender.screenChanged({ lifetime: LIFE, outputAt: f.now(), readAt: f.now() });
  await f.tick();
  assert.equal(f.bodies.length, 3, "control: the same word is not sent again");
  f.pass(8_000);
  f.turn("working");
  await f.tick();
  assert.equal(f.bodies.length, 4);
  assert.equal(f.reports.length, 2, "the forgotten change does not make a later report look late");
});

test("the watcher says when the output it read arrived, also when the read itself was slow", async () => {
  let clock = 0, armed = null, title = "⠂ busy";
  const seen = [];
  const observer = observeScreen({ runtime: "claude",
    read: async () => { clock += 40; if (title !== "⠂ busy") clock += 3_000; return { rows: ["", "❯ ", ""], title, progress: "" }; },
    onChanged: (activity, outputAt) => seen.push([activity?.state, outputAt]),
    now: () => clock, schedule: (run, delay) => { armed = { run, delay }; return armed; }, cancel: () => { armed = null; } });
  const step = async () => { const { run, delay } = armed; armed = null; clock += delay; await run(); };
  observer.noteOutput("x");
  await step();
  const first = clock;
  title = "✳ done";
  clock += 1_000;
  const arrived = clock;
  observer.noteOutput("y");
  clock += 5;
  observer.noteOutput("z");
  while (armed) await step();
  assert.equal(seen[0][1], 0, "the first output");
  const last = seen.at(-1);
  assert.notEqual(last[0], seen[0][0], "control: the state changed");
  assert.equal(last[1], arrived, "the first output of the change, not the last one and not the time of the read");
  assert.ok(clock - arrived >= 3_000 && arrived > first);
});

test("an idle that is held for its confirmations keeps the time of the output that began it", async () => {
  let clock = 0, armed = null, done = false;
  const box = "─".repeat(60), seen = [];
  const observer = observeScreen({ runtime: "claude",
    read: async () => (done ? { rows: ["some transcript output"], title: "", progress: "4;0" }
      : { rows: ["✻ Brewing… (12s · esc to interrupt)", "", box, "❯ ", box], title: "", progress: null }),
    onChanged: (activity, outputAt) => seen.push([activity?.state, outputAt]),
    now: () => clock, schedule: (run, delay) => { armed = { run, delay }; return armed; }, cancel: () => { armed = null; } });
  let reads = 0;
  const settle = async () => { while (armed) { const { run, delay } = armed; armed = null; clock += delay; reads += 1; await run(); } };
  observer.noteOutput("x");
  await settle();
  done = true;
  clock += 1_000;
  const arrived = clock;
  observer.noteOutput("y");
  reads = 0;
  await settle();
  assert.ok(reads > 1, "control: the idle was held and read again");
  assert.deepEqual(seen, [["working", 0], ["idle", arrived]]);
});
