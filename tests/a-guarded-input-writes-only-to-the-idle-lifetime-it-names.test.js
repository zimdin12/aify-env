// A guarded input (#74) is written only to the lifetime it names, and only while this host sees that lifetime idle:
// its turn seen closing, and a current screen of that lifetime at the prompt with no dialog. Every answer says whether
// a byte went: refused with a code (nothing written), completed (written), or failed (unknown, never replayed).
//
// The host's own state is real (AgentStateHost, the screen observer, the Runner over a fake PTY); only the PTY and
// aify-comms are stand-ins.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { AgentStateHost } from "../lib/agent-state-host.mjs";
import { INPUT_GUARD_VERSION, REFUSAL, guardedWrite, hostGuardedWrite } from "../lib/guarded-input.mjs";
import { PENDING_IDLE_RECHECK_MS, observeScreen } from "../lib/harness-screens/screen-observer.mjs";
import { Runner } from "../lib/runner.mjs";
import { RunnerScreens } from "../lib/runner-screens.mjs";
import { PluginProcesses } from "../lib/service-plugins.mjs";
import { carryTerminal, runOneControl, runTerminalControlPass } from "../lib/plugins/aify-comms/terminal-controls.mjs";
import { screenActivitySender } from "../lib/plugins/aify-comms/screen-activity.mjs";

const NOW = 1_790_950_000_600_000;
const lifetime = (n) => `7f3c9e2a-0000-4000-8000-${String(n).padStart(12, "0")}`;
const L1 = lifetime(1);
const guard = (over = {}) => ({ version: INPUT_GUARD_VERSION, agentId: "worker", lifetime: L1, require: "idle", ...over });
const IDLE = { lifetime: L1, state: "idle", rule: "live_prompt_box", quiet: true, prompt: true };

/** A managed host whose Runner started `worker` as L1 on handle p1, and saw one turn open and close. */
async function closedTurn(t, { close = true } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aify-guarded-input-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const host = new AgentStateHost({ aifyHome: home, instance: "default", population: "managed", nowUs: () => NOW,
    probe: (pids) => new Map(pids.map((pid) => [pid, { alive: true, createdAtUs: NOW - 5, commandLine: "claude" }])) });
  host.boot();
  host.startManaged({ agentId: "worker", lifetime: L1, instance: "default", pid: 99, handle: "p1" });
  assert.equal((await host.applyEvent({ agentId: "worker", lifetime: L1, kind: "turn-start", firedAtUs: NOW - 20 })).applied, true);
  if (close) assert.equal((await host.applyEvent({ agentId: "worker", lifetime: L1, kind: "turn-end", firedAtUs: NOW - 10 })).applied, true);
  return host;
}

/** The fake terminal side: what the screen shows for p1, and every write that reached it. */
function pty(sight = IDLE) {
  const fake = { sight, writes: [], answer: { ok: true, written: true },
    inputSight: (handle) => (handle === "p1" ? fake.sight : null),
    write: (handle, data, viewer) => { fake.writes.push([handle, data, viewer]); return fake.answer; } };
  return fake;
}

test("an idle lifetime that matches is written once, in the same synchronous step as its checks", async (t) => {
  const host = await closedTurn(t);
  const order = [];
  const runner = pty();
  const traced = { inputFacts: (id) => { order.push("facts"); return host.inputFacts(id); } };
  const seen = { inputSight: (h) => { order.push("sight"); return runner.inputSight(h); },
    write: (...args) => { order.push("write"); return runner.write(...args); } };
  const result = guardedWrite({ stateHost: traced, runner: seen }, "p1", "/compact\r", "comms", guard());
  assert.equal(typeof result?.then, "undefined", "the check and the write must not be split by an await");
  assert.deepEqual(result, { written: true });
  assert.deepEqual(order, ["facts", "sight", "write"]);
  assert.deepEqual(runner.writes, [["p1", "/compact\r", "comms"]]);
});

test("a malformed guard, or text that is not one, writes nothing and says guard-invalid", async (t) => {
  const host = await closedTurn(t);
  for (const [text, g] of [["/compact\r", undefined], ["/compact\r", guard({ version: 2 })], ["/compact\r", guard({ require: "any" })],
    ["/compact\r", guard({ lifetime: "" })], ["/compact\r", guard({ agentId: undefined })], ["", guard()], [42, guard()], ["/compact\r", [guard()]]]) {
    const runner = pty();
    const result = guardedWrite({ stateHost: host, runner }, "p1", text, "", g);
    assert.equal(result.written, false, JSON.stringify(g));
    assert.equal(result.refusal, REFUSAL.GUARD_INVALID, JSON.stringify(g));
    assert.deepEqual(runner.writes, []);
  }
});

test("a replaced lifetime, another agent or another terminal is lifetime-ended, and nothing is written", async (t) => {
  const host = await closedTurn(t);
  for (const [handle, g] of [["p1", guard({ lifetime: lifetime(0) })], ["p1", guard({ agentId: "other" })], ["p9", guard()]]) {
    const runner = pty();
    const result = guardedWrite({ stateHost: host, runner }, handle, "/compact\r", "", g);
    assert.deepEqual([result.written, result.refusal], [false, REFUSAL.LIFETIME_ENDED], `${handle} ${JSON.stringify(g)}`);
    assert.deepEqual(runner.writes, []);
  }
  host.endManaged(L1);
  host.startManaged({ agentId: "worker", lifetime: lifetime(2), instance: "default", pid: 98, handle: "p1" });
  const runner = pty({ ...IDLE, lifetime: lifetime(2) });
  const replaced = guardedWrite({ stateHost: host, runner }, "p1", "/compact\r", "", guard());
  assert.deepEqual([replaced.written, replaced.refusal], [false, REFUSAL.LIFETIME_ENDED], "the old lifetime's guard reached its successor");
  assert.deepEqual(runner.writes, []);
});

test("an open, unseen or blocked turn, or a screen that is not this lifetime's current idle prompt, is not-idle", async (t) => {
  const cases = [
    ["a turn still open", { close: false }, IDLE],
    ["no screen at all", {}, null],
    ["another lifetime's screen", {}, { ...IDLE, lifetime: lifetime(7) }],
    ["output since the screen was read", {}, { ...IDLE, quiet: false }],
    ["a working screen", {}, { ...IDLE, state: "working", rule: "live_turn_working" }],
    ["a dialog", {}, { ...IDLE, state: "blocked", rule: "folder-trust" }],
    ["a background shell", {}, { ...IDLE, state: "shell", rule: "aify_background_shell" }],
    ["an idle word whose latest read showed no prompt", {}, { ...IDLE, rule: "default_known_agent_idle_fallback", prompt: false }],
  ];
  for (const [name, turn, sight] of cases) {
    const host = await closedTurn(t, turn);
    const runner = pty(sight);
    const result = guardedWrite({ stateHost: host, runner }, "p1", "/compact\r", "", guard());
    assert.deepEqual([result.written, result.refusal], [false, REFUSAL.NOT_IDLE], name);
    assert.deepEqual(runner.writes, [], name);
  }
  // Waiting for input (a prompt the hooks reported after the turn closed) is not a closed turn either.
  const waiting = await closedTurn(t);
  assert.equal((await waiting.applyEvent({ agentId: "worker", lifetime: L1, kind: "blocked", firedAtUs: NOW - 5 })).applied, true);
  assert.equal(guardedWrite({ stateHost: waiting, runner: pty() }, "p1", "/compact\r", "", guard()).refusal, REFUSAL.NOT_IDLE);
});

test("a lifetime this host launched but whose turn it never saw close is not-idle, though its word reads idle", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aify-guarded-input-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const host = new AgentStateHost({ aifyHome: home, instance: "default", population: "managed", nowUs: () => NOW,
    probe: (pids) => new Map(pids.map((pid) => [pid, { alive: true, createdAtUs: NOW - 5, commandLine: "claude" }])) });
  host.boot();
  host.startManaged({ agentId: "worker", lifetime: L1, instance: "default", pid: 99, handle: "p1" });
  const given = new Map([["worker", { definition: "valid", stoppedByOperator: false, mode: "managed" }]]);
  assert.equal(host.readAll(given, {}, new Map()).agents[0].state, "idle", "the control: the launched-here exemption reads idle");
  const runner = pty();
  assert.equal(guardedWrite({ stateHost: host, runner }, "p1", "/compact\r", "", guard()).refusal, REFUSAL.NOT_IDLE);
  assert.deepEqual(runner.writes, []);
});

test("the terminal's own answer decides: refused before a byte is write-refused; a throw or no phase is unknown", async (t) => {
  const host = await closedTurn(t);
  for (const [answer, expected] of [
    [{ ok: false, written: false, error: "process p1 has no input channel" }, { written: false, refusal: REFUSAL.WRITE_REFUSED }],
    [{ ok: false, written: "unknown", error: "EPIPE" }, { written: "unknown" }],
    // No phase at all: an old answer, or one whose text says "no such process". Its words decide nothing.
    [{ ok: false, error: "no such process: p1" }, { written: "unknown" }],
    [undefined, { written: "unknown" }],
  ]) {
    const runner = pty();
    runner.answer = answer;
    const result = guardedWrite({ stateHost: host, runner }, "p1", "/compact\r", "", guard());
    assert.deepEqual({ written: result.written, ...(result.refusal ? { refusal: result.refusal } : {}) }, expected, JSON.stringify(answer));
  }
});

test("THE RUNNER OVER A FAKE PTY says whether a byte went: written, refused before any byte, or unknown after a throw", async () => {
  const terminal = (write) => ({ pid: 4242, cols: 80, rows: 24, onData() {}, onExit() {}, kill() {}, resize() {}, ...(write ? { write } : {}) });
  const spec = { service: "test", fileText: ["#!/bin/bash", 'HARNESS_WRAPPER_VERSION="0.6.0"', ""].join("\n"), command: "fake", args: [] };
  const writes = [];
  let throwing = false;
  const runner = new Runner({ isAlive: () => true, killTree: async () => {}, loadCheckpoint: null,
    openTerminal: () => terminal((data) => { if (throwing) throw new Error("EPIPE"); writes.push(data); }) });
  const { id } = await runner.start(spec);
  assert.deepEqual(runner.write(id, "a"), { ok: true, written: true });
  throwing = true;
  assert.deepEqual(runner.write(id, "b"), { ok: false, written: "unknown", error: "EPIPE" });
  assert.deepEqual(runner.write("p-none", "c").written, false);
  const silent = new Runner({ isAlive: () => true, killTree: async () => {}, loadCheckpoint: null, openTerminal: () => terminal(null) });
  const mute = await silent.start(spec);
  assert.equal(silent.write(mute.id, "d").written, false, "a terminal with no input channel is refused before a byte");
  assert.deepEqual(writes, ["a"]);
});

test("THE SCREEN IS QUIET only when nothing has arrived since it was read and no idle is being held", async () => {
  const NL = String.fromCharCode(10);
  const BOX = "─".repeat(60);
  const WORKING = ["✻ Brewing… (12s · esc to interrupt)", "", BOX, "❯ ", BOX].join(NL);
  const PLAIN = ["some transcript output", "  ▸▸ bypass permissions on · ↓ to manage"].join(NL);
  let clock = 1_000;
  let showing = WORKING;
  const timers = [];
  const observer = observeScreen({ runtime: "claude-code", now: () => clock,
    read: async () => ({ rows: showing.split(NL), title: "", progress: showing === WORKING ? null : "4;0" }),
    schedule: (fn, delay) => { const timer = { fn, at: clock + delay }; timers.push(timer); return timer; },
    cancel: (timer) => { const i = timers.indexOf(timer); if (i >= 0) timers.splice(i, 1); } });
  const tick = async () => { const timer = timers.shift(); clock = Math.max(clock, timer.at); await timer.fn(); };
  observer.noteOutput("x");
  assert.equal(observer.quiet(), false, "output not yet read");
  const first = timers.shift();
  const reading = first.fn();
  assert.equal(observer.quiet(), false, "a read still in flight");
  await reading;
  assert.deepEqual([observer.current().state, observer.quiet()], ["working", true]);
  showing = PLAIN;
  observer.noteOutput("x");
  await tick();
  assert.equal(observer.current().state, "working");
  assert.equal(observer.quiet(), false, "an idle being held is not yet the screen");
  while (timers.length) { clock += PENDING_IDLE_RECHECK_MS; await tick(); }
  assert.deepEqual([observer.current().state, observer.quiet()], ["idle", true]);
  observer.dispose();
  assert.equal(observer.quiet(), false);
});

/** The real RunnerScreens and observer for one launcher, with a clock and timers the test runs by hand. */
function realScreens(launcher) {
  let clock = 1_000;
  let showing = null;
  const timers = [];
  const words = [];
  const ready = [];
  const screens = new RunnerScreens({ timers: { now: () => clock,
    schedule: (fn, delay) => { const timer = { fn, at: clock + delay }; timers.push(timer); return timer; },
    cancel: (timer) => { const i = timers.indexOf(timer); if (i >= 0) timers.splice(i, 1); } } });
  screens.start({ handle: "p1", lifetime: L1, launcher, read: async () => showing,
    fileText: ["#!/bin/bash", 'HARNESS_WRAPPER_VERSION="0.6.0"', ""].join("\n") });
  const settle = async () => {
    for (let i = 0; timers.length && i < 50; i++) { const timer = timers.shift(); clock = Math.max(clock, timer.at); await timer.fn(); }
  };
  screens.watch("p1", { onActivity: (activity) => words.push(`${activity.state}/${activity.rule}`),
    onReady: () => ready.push(screens.inputSight("p1")?.rule) });
  return {
    screens, words, ready, settle,
    show: async (rows, title = "") => { showing = { rows: rows.split("\n"), title, progress: null }; screens.output("p1", "x"); await settle(); },
  };
}

const CLAUDE_PROMPT = ["✻ Sautéed for 10s", "", `${"─".repeat(56)} WINDOWS ─`, "❯", "─".repeat(64),
  "  ⏵⏵ auto mode on · ← for agents                     /rc"].join("\n");
const CODEX_PROMPT = "─ Worked for 4m 59s ─\n\n› Ask Codex to do anything";
const CODEX_VIEWER = "• Working (4s • esc to interrupt)\n› transcript\n"
  + "↑/↓ to scroll · pgup/pgdn to move · home/end to jump · q to quit · esc to edit prev";

test("THROUGH THE REAL SCREENS: each runtime's own prompt is written once; no prompt, an ignored read or new output is not", async (t) => {
  const host = await closedTurn(t);
  const attempt = (screens) => {
    const fake = pty();
    const result = guardedWrite({ stateHost: host, runner: { inputSight: (h) => screens.inputSight(h), write: fake.write } },
      "p1", "/compact\r", "", guard());
    return { result, writes: fake.writes.length, sight: screens.inputSight("p1") };
  };
  const allowed = (r, name) => assert.deepEqual([r.result, r.writes], [{ written: true }, 1], `${name}: ${JSON.stringify(r.sight)}`);
  const refused = (r, name) => assert.deepEqual([r.result.refusal, r.writes], [REFUSAL.NOT_IDLE, 0], `${name}: ${JSON.stringify(r.sight)}`);

  // CLAUDE: its prompt box is a prompt; blank rows and plain text read idle by fallback and are not.
  const claude = realScreens("/w/claude-aify");
  await claude.show(CLAUDE_PROMPT);
  assert.equal(claude.screens.inputSight("p1").rule, "live_prompt_box", "the control: the fixture is Claude's prompt box");
  allowed(attempt(claude.screens), "claude prompt box");
  for (const [name, rows] of [["blank rows", ""], ["plain text", "some transcript output"]]) {
    await claude.show(rows);
    assert.equal(claude.screens.inputSight("p1").state, "idle", `${name}: the word still reads idle, as before`);
    refused(attempt(claude.screens), `claude ${name}`);
  }
  await claude.show(CLAUDE_PROMPT);
  allowed(attempt(claude.screens), "claude prompt box again");
  claude.screens.output("p1", "x");
  refused(attempt(claude.screens), "claude output not yet read");
  await claude.settle();
  allowed(attempt(claude.screens), "claude once the output is read");
  assert.deepEqual(claude.ready, ["live_prompt_box", "live_prompt_box", "live_prompt_box"],
    "ready is told once each time the prompt comes back, and never for a fallback idle");

  // CODEX: an idle title is a prompt; a transcript viewer read in between is ignored for the word but clears the prompt.
  const codex = realScreens("/w/codex-aify");
  await codex.show(CODEX_PROMPT, "project");
  assert.equal(codex.screens.inputSight("p1").rule, "osc_title_idle", "the control: Codex's idle title");
  allowed(attempt(codex.screens), "codex idle title");
  await codex.show(CODEX_VIEWER, "project");
  assert.deepEqual([codex.screens.inputSight("p1").state, codex.screens.inputSight("p1").rule], ["idle", "osc_title_idle"],
    "the ignored read keeps the earlier word, as before");
  refused(attempt(codex.screens), "codex transcript viewer");
  await codex.show(CODEX_PROMPT, "project");
  allowed(attempt(codex.screens), "codex back at its prompt");
  assert.deepEqual(codex.words, ["idle/osc_title_idle"], "the prompt coming back reported no second word");
  assert.deepEqual(codex.ready, ["osc_title_idle", "osc_title_idle"], "the word stayed idle, so readiness is the only wake");

  // HERMES: its idle title is a prompt; a read of nothing at all clears it.
  const hermes = realScreens("/w/hermes-aify");
  await hermes.show("", "✓ done");
  assert.equal(hermes.screens.inputSight("p1").rule, "osc_title_idle", "the control: Hermes's idle title");
  allowed(attempt(hermes.screens), "hermes idle title");
  await hermes.show("", "");
  refused(attempt(hermes.screens), "hermes with no title");
  assert.deepEqual(hermes.ready, ["osc_title_idle"]);
});

test("THE READINESS FRAME goes to the service though the word is unchanged; a repeated word still does not", async () => {
  const sent = [];
  const sender = screenActivitySender({ send: async (activity) => { sent.push(activity); }, log: () => {} });
  const idle = { state: "idle", rule: "osc_title_idle", observedAt: "t" };
  sender.note(idle);
  await new Promise((resolve) => setImmediate(resolve));
  sender.note(idle);
  sender.note({ ...idle, inputReady: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(sent, [idle, { ...idle, inputReady: true }]);

  // Through the plugin's carried terminal: readiness posts one frame with the current word; the heartbeat's word has none.
  const posts = [];
  let reader = null;
  let beat = null;
  const processes = { subscribe: () => () => {}, screenActivity: () => idle,
    watchScreen: (handle, given) => { reader = given; return () => {}; } };
  carryTerminal({ processes, api: { terminalOutput: async (id, body) => { posts.push([id, body]); } }, log: () => {},
    handles: { isUnready: () => false, activityFrom: (id, read) => { beat = read; } }, terminalId: "t1", handle: "p1",
    sender: { suppressStatus() {}, send() {}, forget() {}, async drained() { return true; } } });
  reader.onReady();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(posts, [["t1", { output: "", activity: { ...idle, inputReady: true } }]]);
  assert.equal(beat().inputReady, undefined, "the heartbeat never carries readiness");
});

test("THE PLUGIN: a guarded input goes only through the guard and reports refused, completed or failed by that answer", async () => {
  const run = async (processes, { unready = false, held = "p1", body = { text: "/compact\r", guard: guard() } } = {}) => {
    const reports = [];
    const api = { reportControl: async (id, patch) => { reports.push(patch); } };
    const handles = { handleFor: () => held, isUnready: () => unready };
    const result = await runOneControl({ control: { id: "c1", terminalId: "t1", action: "guarded-input", body }, api, processes, handles });
    return { result, reports };
  };
  const plain = [];
  const processes = (answer) => ({ write: (...args) => { plain.push(args); return { ok: true }; },
    guardedWrite: (...args) => (typeof answer === "function" ? answer(...args) : answer) });

  let given;
  const done = await run(processes((...args) => { given = args; return { written: true }; }));
  assert.deepEqual([done.result.outcome, done.reports[0].status], ["completed", "completed"]);
  assert.deepEqual(given, ["p1", "/compact\r", "", guard()]);

  for (const code of Object.values(REFUSAL)) {
    const refused = await run(processes({ written: false, refusal: code, detail: "d" }));
    assert.deepEqual([refused.reports[0].status, refused.reports[0].refusal], ["refused", { code }]);
  }
  for (const answer of [{ written: "unknown", detail: "EPIPE" }, { written: false, refusal: "made-up" }, undefined,
    () => { throw new Error("boom"); }]) {
    const failed = await run(processes(answer));
    assert.equal(failed.reports[0].status, "failed", JSON.stringify(answer));
    assert.equal(failed.reports[0].refusal, undefined, "an unknown outcome is never a refusal");
    assert.equal(failed.reports[0].terminalStatus, "attached", "the service ends a terminal whose failed control names no status");
  }
  const gone = await run(processes({ written: "unknown" }), { held: "" });
  assert.equal(gone.reports[0].refusal.code, REFUSAL.LIFETIME_ENDED, "the control: no held process is refused before any write");
  const unwired = await run({ write: (...args) => { plain.push(args); return { ok: true }; } });
  assert.deepEqual(unwired.reports[0].refusal, { code: REFUSAL.GUARD_INVALID });
  assert.deepEqual((await run(processes({ written: true }), { unready: true })).reports[0].refusal, { code: REFUSAL.NOT_IDLE });
  assert.deepEqual((await run(processes({ written: true }), { held: "" })).reports[0].refusal, { code: REFUSAL.LIFETIME_ENDED });
  assert.deepEqual(plain, [], "a guarded input fell back to plain input");
});

test("ORDINARY INPUT is unchanged: written plain, as before, with no guard consulted", async () => {
  const plain = [];
  const reports = [];
  const processes = { write: (...args) => { plain.push(args); return { ok: true, written: true }; },
    guardedWrite: () => assert.fail("a plain input consulted the guard") };
  const result = await runOneControl({ control: { id: "c2", terminalId: "t1", action: "input", body: "hello\r" },
    api: { reportControl: async (id, patch) => { reports.push(patch); } }, processes,
    handles: { handleFor: () => "p1", isUnready: () => false } });
  assert.equal(result.outcome, "completed");
  assert.deepEqual(plain, [["p1", "hello\r", ""]]);
  assert.deepEqual(reports.map((patch) => patch.status), ["completed"]);
});

test("MIXED VERSIONS: a claim declares inputGuards only where the guard is wired", async (t) => {
  const host = await closedTurn(t);
  const fakeRunner = { start() {}, list: () => [], inputSight: () => IDLE, write: () => ({ ok: true, written: true }) };
  const wired = new PluginProcesses(fakeRunner, { guardedWrite: hostGuardedWrite({ stateHost: host, runner: fakeRunner }) });
  const bare = new PluginProcesses(fakeRunner);
  assert.deepEqual([wired.inputGuards, bare.inputGuards], [[INPUT_GUARD_VERSION], []]);
  assert.equal(hostGuardedWrite({ stateHost: null, runner: fakeRunner }), null, "no state, no guard");
  assert.equal(hostGuardedWrite({ stateHost: host, runner: {} }), null, "no screens, no guard");
  assert.deepEqual(bare.guardedWrite("p1", "/compact\r", "", guard()).refusal, REFUSAL.GUARD_INVALID);
  for (const [processes, expected] of [[wired, [INPUT_GUARD_VERSION]], [bare, []], [{}, []]]) {
    const claims = [];
    await runTerminalControlPass({ api: { claimControls: async (args) => { claims.push(args); return { controls: [] }; },
      heartbeat: async () => ({}) }, processes, environmentId: "e1", handles: { terminalIds: () => [], handleFor: () => "" } });
    assert.deepEqual(claims.map((claim) => claim.inputGuards), [expected]);
  }
});
