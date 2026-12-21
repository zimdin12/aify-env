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
import { GUARDED_RUNTIMES, INPUT_GUARD_VERSION, REFUSAL, guardedWrite, hostGuardedWrite } from "../lib/guarded-input.mjs";
import { InputReadiness } from "../lib/input-readiness.mjs";
import { PENDING_IDLE_RECHECK_MS, observeScreen } from "../lib/harness-screens/screen-observer.mjs";
import { manifestForRuntime, promptIsEmpty, viewportPromptRules } from "../lib/harness-screens/screen-rules.mjs";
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
/** A readiness whose count for L1 stands at 3, so a not-idle refusal is seen to carry the count at its decision. */
const AT_EDGE_3 = { edge: (lifetime) => (lifetime === L1 ? 3 : 0) };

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
  const result = guardedWrite({ readiness: AT_EDGE_3, stateHost: traced, runner: seen }, "p1", "/compact\r", "comms", guard());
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
    const result = guardedWrite({ readiness: AT_EDGE_3, stateHost: host, runner }, "p1", text, "", g);
    assert.equal(result.written, false, JSON.stringify(g));
    assert.equal(result.refusal, REFUSAL.GUARD_INVALID, JSON.stringify(g));
    assert.deepEqual(runner.writes, []);
  }
});

test("a replaced lifetime, another agent or another terminal is lifetime-ended, and nothing is written", async (t) => {
  const host = await closedTurn(t);
  for (const [handle, g] of [["p1", guard({ lifetime: lifetime(0) })], ["p1", guard({ agentId: "other" })], ["p9", guard()]]) {
    const runner = pty();
    const result = guardedWrite({ readiness: AT_EDGE_3, stateHost: host, runner }, handle, "/compact\r", "", g);
    assert.deepEqual([result.written, result.refusal], [false, REFUSAL.LIFETIME_ENDED], `${handle} ${JSON.stringify(g)}`);
    assert.deepEqual(runner.writes, []);
  }
  host.endManaged(L1);
  host.startManaged({ agentId: "worker", lifetime: lifetime(2), instance: "default", pid: 98, handle: "p1" });
  const runner = pty({ ...IDLE, lifetime: lifetime(2) });
  const replaced = guardedWrite({ readiness: AT_EDGE_3, stateHost: host, runner }, "p1", "/compact\r", "", guard());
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
    const result = guardedWrite({ readiness: AT_EDGE_3, stateHost: host, runner }, "p1", "/compact\r", "", guard());
    assert.deepEqual([result.written, result.refusal, result.lifetime, result.readyEdge], [false, REFUSAL.NOT_IDLE, L1, 3], name);
    assert.deepEqual(runner.writes, [], name);
  }
  // Waiting for input (a prompt the hooks reported after the turn closed) is not a closed turn either.
  const waiting = await closedTurn(t);
  assert.equal((await waiting.applyEvent({ agentId: "worker", lifetime: L1, kind: "blocked", firedAtUs: NOW - 5 })).applied, true);
  assert.equal(guardedWrite({ readiness: AT_EDGE_3, stateHost: waiting, runner: pty() }, "p1", "/compact\r", "", guard()).refusal, REFUSAL.NOT_IDLE);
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
  assert.equal(guardedWrite({ readiness: AT_EDGE_3, stateHost: host, runner }, "p1", "/compact\r", "", guard()).refusal, REFUSAL.NOT_IDLE);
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
    const result = guardedWrite({ readiness: AT_EDGE_3, stateHost: host, runner }, "p1", "/compact\r", "", guard());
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
  let held = null;
  screens.start({ handle: "p1", lifetime: L1, launcher, fileText: ["#!/bin/bash", 'HARNESS_WRAPPER_VERSION="0.6.0"', ""].join("\n"),
    read: async () => { const seen = showing; if (held) { const gate = held; held = null; await gate; } return seen; } });
  const settle = async () => {
    for (let i = 0; timers.length && i < 50; i++) { const timer = timers.shift(); clock = Math.max(clock, timer.at); await timer.fn(); }
  };
  screens.watch("p1", { onActivity: (activity) => words.push(`${activity.state}/${activity.rule}`),
    onReady: () => ready.push(screens.inputSight("p1")?.rule) });
  return {
    screens, words, ready, settle,
    show: async (rows, title = "") => { showing = { rows: rows.split("\n"), title, progress: null }; screens.output("p1", "x"); await settle(); },
    /** Show `rows` and start the read of them, held open until the returned release is called. */
    startHeldRead: (rows, title = "") => {
      let release;
      held = new Promise((resolve) => { release = resolve; });
      showing = { rows: rows.split("\n"), title, progress: null };
      screens.output("p1", "x");
      const timer = timers.shift();
      clock = Math.max(clock, timer.at);
      const reading = timer.fn();
      return async () => { release(); await reading; };
    },
  };
}

const CLAUDE_PROMPT = ["✻ Sautéed for 10s", "", `${"─".repeat(56)} WINDOWS ─`, "❯", "─".repeat(64),
  "  ⏵⏵ auto mode on · ← for agents                     /rc"].join("\n");
const CODEX_PROMPT = "─ Worked for 4m 59s ─\n\n› Ask Codex to do anything";
const CODEX_VIEWER = "• Working (4s • esc to interrupt)\n› transcript\n"
  + "↑/↓ to scroll · pgup/pgdn to move · home/end to jump · q to quit · esc to edit prev";

test("A PROMPT ON THE ROWS is a visible-idle rule read from the viewport; only Claude's manifest has one", () => {
  const rules = (runtime) => [...viewportPromptRules(manifestForRuntime(runtime))];
  assert.deepEqual(rules("claude"), ["live_prompt_box"]);
  assert.deepEqual([rules("codex"), rules("hermes")], [[], []], "a title rule was taken as a prompt on the rows");
  const titleOnly = { rules: [{ id: "t", state: "idle", region: "osc_title", visible_idle: true },
    { id: "p", state: "idle", region: "osc_progress", visible_idle: true },
    { id: "rows", state: "idle", region: "whole_recent", visible_idle: true }, { id: "plain", state: "idle", region: "whole_recent" }] };
  assert.deepEqual([...viewportPromptRules(titleOnly)], ["rows"]);
});

test("AN EMPTY PROMPT is the rule's own input area with its own marker taken off; on plain rows alone any text there is a draft", () => {
  const claude = manifestForRuntime("claude");
  const box = (...inner) => ({ screen: ["", "─".repeat(60), ...inner, "─".repeat(60), "  footer", ""].join("\n") });
  for (const inner of [["❯"], ["❯ "], ["  ❯   "]]) assert.equal(promptIsEmpty(claude, "live_prompt_box", box(...inner)), true, JSON.stringify(inner));
  for (const inner of [["❯ unfinished draft"], ["❯ ", "  second line"], ["❯ Try \"refactor <filepath>\""], ["❯", "❯"]]) {
    assert.equal(promptIsEmpty(claude, "live_prompt_box", box(...inner)), false, JSON.stringify(inner));
  }
  assert.equal(promptIsEmpty(claude, "osc_title_idle", { screen: "", title: "✳ sample" }), false, "a rule with no marker proves nothing empty");
  assert.equal(promptIsEmpty(claude, "no-such-rule", box("❯")), false);
});

test("THROUGH THE REAL SCREENS: only a prompt on the rows is written, once; an idle title over other rows never is", async (t) => {
  const host = await closedTurn(t);
  const attempt = (screens) => {
    const fake = pty();
    const result = guardedWrite({ readiness: AT_EDGE_3, stateHost: host, runner: { inputSight: (h) => screens.inputSight(h), write: fake.write } },
      "p1", "/compact\r", "", guard());
    return { result, writes: fake.writes.length, sight: screens.inputSight("p1") };
  };
  const allowed = (r, name) => assert.deepEqual([r.result, r.writes], [{ written: true }, 1], `${name}: ${JSON.stringify(r.sight)}`);
  const refused = (r, name) => assert.deepEqual([r.result.refusal, r.writes], [REFUSAL.NOT_IDLE, 0], `${name}: ${JSON.stringify(r.sight)}`);
  // The rows that are no prompt, each kept under the title the prompt was shown with.
  const NOT_A_PROMPT = [["blank rows", ""], ["ordinary text", "ordinary text only"], ["a dialog", "Allow this command? (y/n)"]];

  // CLAUDE: its prompt box is a prompt on the rows. The same title over anything else is not, and the word is as before.
  const claude = realScreens("/w/claude-aify");
  await claude.show(CLAUDE_PROMPT, "✳ sample");
  assert.equal(claude.screens.inputSight("p1").rule, "live_prompt_box", "the control: the fixture is Claude's prompt box");
  allowed(attempt(claude.screens), "claude prompt box");
  for (const [name, rows] of NOT_A_PROMPT) {
    await claude.show(rows, "✳ sample");
    refused(attempt(claude.screens), `claude ${name} under the same title`);
    await claude.show(CLAUDE_PROMPT, "✳ sample");
    allowed(attempt(claude.screens), `claude prompt box after ${name}`);
  }
  await claude.show("", "");
  assert.equal(claude.screens.inputSight("p1").state, "idle", "the control: blank rows and no title still read idle, as before");
  refused(attempt(claude.screens), "claude idle by fallback");
  await claude.show(CLAUDE_PROMPT, "✳ sample");
  claude.screens.output("p1", "x");
  refused(attempt(claude.screens), "claude output not yet read");
  await claude.settle();
  allowed(attempt(claude.screens), "claude once the output is read");
  assert.equal(claude.ready.length, 6, "ready is told once each time the prompt is back on the rows, and never otherwise");
  assert.ok(claude.ready.every((rule) => rule === "live_prompt_box"), JSON.stringify(claude.ready));

  // CODEX AND HERMES: their manifests prove idle only by title, which can stay over any rows. Nothing on their rows is
  // known to prove a prompt, so neither is ever ready; their word is as before.
  for (const [launcher, title, promptRows] of [["/w/codex-aify", "project", CODEX_PROMPT], ["/w/hermes-aify", "✓ done", ""]]) {
    const other = realScreens(launcher);
    for (const [name, rows] of [["its prompt", promptRows], ...NOT_A_PROMPT, ["its prompt again", promptRows]]) {
      await other.show(rows, title);
      refused(attempt(other.screens), `${launcher} ${name}`);
    }
    await other.show(CODEX_VIEWER, title);
    refused(attempt(other.screens), `${launcher} transcript viewer`);
    assert.equal(other.words[0], "idle/osc_title_idle", `the control: ${launcher}'s word is its idle title, as before`);
    assert.deepEqual(other.ready, [], `${launcher} was told it is ready`);
  }
});

test("READY EDGES through the real host, screens and readiness: counted once per start of the rule, whichever event completes it", async (t) => {
  const host = await closedTurn(t, { close: false });
  const claude = realScreens("/w/claude-aify");
  const runner = { inputSight: (h) => claude.screens.inputSight(h), write: pty().write };
  const readiness = new InputReadiness({ stateHost: host, runner });
  claude.screens.watch("p1", { onReady: () => readiness.screenReady("p1") });
  const frames = [];
  readiness.watch("p1", (edge) => frames.push(edge));
  const write = () => guardedWrite({ stateHost: host, runner, readiness }, "p1", "/compact\r", "", guard());
  const turn = async (kind, at) => {
    assert.equal((await host.applyEvent({ agentId: "worker", lifetime: L1, kind, firedAtUs: at })).applied, true, kind);
    readiness.turnApplied("worker");
  };

  // TURN-END LAST: the prompt is on the rows while the turn is still open, so nothing is ready until the turn closes.
  await claude.show(CLAUDE_PROMPT, "✳ sample");
  assert.deepEqual(frames, [], "ready before the turn closed");
  assert.deepEqual([write().refusal, readiness.edge(L1)], [REFUSAL.NOT_IDLE, 0]);
  assert.deepEqual(write().readyEdge, 0, "a refusal before any edge carries 0");
  await turn("turn-end", NOW - 10);
  assert.deepEqual(frames, [{ lifetime: L1, readyEdge: 1 }], "the turn closing last is the edge");
  await turn("turn-end", NOW - 9);
  assert.deepEqual(frames.length, 1, "a repeated close is no new edge");

  // OUTPUT DURING AN UNRESOLVED READ: the read begins on an empty prompt, output arrives before it resolves, and the read
  // then lands. It may not show the screen as it now stands, so it is no prompt and no edge until the next read.
  const finish = claude.startHeldRead(CLAUDE_PROMPT, "✳ sample");
  const during = write();
  assert.deepEqual([during.refusal, during.lifetime, during.readyEdge], [REFUSAL.NOT_IDLE, L1, 1], "refused while the read is open");
  claude.screens.output("p1", "y");
  await finish();
  assert.equal(frames.length, 1, "a read overtaken by output became an edge");
  const overtaken = write();
  assert.deepEqual([overtaken.refusal, overtaken.readyEdge], [REFUSAL.NOT_IDLE, 1], "a read overtaken by output let a write through");
  await claude.settle();
  assert.deepEqual(frames.at(-1), { lifetime: L1, readyEdge: 2 }, "the next read's prompt is the edge, higher than the refusals'");

  // A DRAFT IN THE BOX: a single-line or multiline draft is a prompt that is not empty, so no edge and no write; the box
  // emptied again is one edge.
  const DRAFT = ["", "─".repeat(60), "❯ unfinished draft", "─".repeat(60)].join("\n");
  const MULTILINE = ["", "─".repeat(60), "❯ first line", "  second line of the draft", "─".repeat(60)].join("\n");
  for (const [name, rows] of [["a draft", DRAFT], ["a multiline draft", MULTILINE]]) {
    await claude.show(rows, "✳ sample");
    assert.equal(claude.screens.inputSight("p1").rule, "live_prompt_box", `the control: ${name} is still Claude's prompt box`);
    const drafted = write();
    assert.deepEqual([drafted.refusal, drafted.readyEdge], [REFUSAL.NOT_IDLE, 2], name);
  }
  assert.equal(frames.length, 2, "a draft became an edge");
  await claude.show(CLAUDE_PROMPT, "✳ sample");
  assert.deepEqual(frames.at(-1), { lifetime: L1, readyEdge: 3 }, "the emptied box is one edge");

  // RETAINED TITLE: text under the same title is no prompt and no edge; the prompt back on the rows is the next.
  await claude.show("ordinary text only", "✳ sample");
  assert.equal(frames.length, 3);
  await claude.show(CLAUDE_PROMPT, "✳ sample");
  assert.deepEqual(frames.at(-1), { lifetime: L1, readyEdge: 4 });

  // A TURN OPENING is no edge, and the next close with the prompt still there is one.
  await turn("turn-start", NOW - 8);
  assert.equal(frames.length, 4);
  await turn("turn-end", NOW - 7);
  assert.deepEqual(frames.at(-1), { lifetime: L1, readyEdge: 5 });
  assert.deepEqual(write(), { written: true }, "the control: at the edge the guard writes");

  // REPLACEMENT: a new lifetime on a new handle counts from 0, and the old one's count is gone.
  host.endManaged(L1);
  host.startManaged({ agentId: "worker", lifetime: lifetime(2), instance: "default", pid: 98, handle: "p2" });
  readiness.turnApplied("worker");
  assert.deepEqual([readiness.edge(lifetime(2)), readiness.edge(L1)], [0, 0]);
  assert.equal(frames.length, 5, "a new lifetime with no closed turn is not ready, and the old handle hears nothing");
});

test("THE READINESS FRAME carries the lifetime and its edge, beside the unchanged word; a repeated word still does not", async () => {
  const sent = [];
  const sender = screenActivitySender({ send: async (activity) => { sent.push(activity); }, log: () => {} });
  const idle = { state: "idle", rule: "live_prompt_box", observedAt: "t" };
  sender.note(idle);
  await new Promise((resolve) => setImmediate(resolve));
  sender.note(idle);
  sender.note({ ...idle, inputReady: true, lifetime: L1, readyEdge: 1 });
  await new Promise((resolve) => setImmediate(resolve));
  sender.note({ ...idle, inputReady: true, lifetime: L1, readyEdge: 2 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(sent, [idle, { ...idle, inputReady: true, lifetime: L1, readyEdge: 1 }, { ...idle, inputReady: true, lifetime: L1, readyEdge: 2 }]);

  // Through the plugin's carried terminal: the screen's prompt goes to the host's readiness, and each edge the host
  // counts posts one frame with the current word; the heartbeat's word carries none.
  const posts = [];
  const told = [];
  let reader = null;
  let edgeOf = null;
  let beat = null;
  const processes = { subscribe: () => () => {}, screenActivity: () => idle,
    watchScreen: (handle, given) => { reader = given; return () => {}; },
    screenReady: (handle) => told.push(handle),
    watchInputReady: (handle, fn) => { edgeOf = fn; return () => {}; } };
  carryTerminal({ processes, api: { terminalOutput: async (id, body) => { posts.push([id, body]); } }, log: () => {},
    handles: { isUnready: () => false, activityFrom: (id, read) => { beat = read; } }, terminalId: "t1", handle: "p1",
    sender: { suppressStatus() {}, send() {}, forget() {}, async drained() { return true; } } });
  reader.onReady();
  assert.deepEqual(told, ["p1"]);
  edgeOf({ lifetime: L1, readyEdge: 5 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(posts, [["t1", { output: "", activity: { ...idle, inputReady: true, lifetime: L1, readyEdge: 5 } }]]);
  assert.equal(beat().inputReady, undefined, "the heartbeat never carries readiness");
});

test("THE PLUGIN: a guarded input goes only through the guard and reports refused, completed or failed by that answer", async () => {
  const run = async (processes, { held = "p1", body = { text: "/compact\r", guard: guard() } } = {}) => {
    const reports = [];
    const api = { reportControl: async (id, patch) => { reports.push(patch); } };
    const handles = { handleFor: () => held, isUnready: () => false };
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

  const notIdle = await run(processes({ written: false, refusal: REFUSAL.NOT_IDLE, detail: "d", lifetime: L1, readyEdge: 0 }));
  assert.deepEqual([notIdle.reports[0].status, notIdle.reports[0].refusal], ["refused", { code: REFUSAL.NOT_IDLE, lifetime: L1, readyEdge: 0 }]);
  for (const code of [REFUSAL.LIFETIME_ENDED, REFUSAL.GUARD_INVALID, REFUSAL.WRITE_REFUSED]) {
    const refused = await run(processes({ written: false, refusal: code, detail: "d" }));
    assert.deepEqual([refused.reports[0].status, refused.reports[0].refusal], ["refused", { code }]);
  }
  // Unknown, never replayed: a thrown write, no answer, an unknown code, a throw, and a not-idle that names no edge.
  for (const answer of [{ written: "unknown", detail: "EPIPE" }, { written: false, refusal: "made-up" }, undefined,
    () => { throw new Error("boom"); }, { written: false, refusal: REFUSAL.NOT_IDLE, lifetime: L1 },
    { written: false, refusal: REFUSAL.NOT_IDLE, lifetime: L1, readyEdge: -1 }, { written: false, refusal: REFUSAL.NOT_IDLE, readyEdge: 1 }]) {
    const failed = await run(processes(answer));
    assert.equal(failed.reports[0].status, "failed", JSON.stringify(answer));
    assert.equal(failed.reports[0].refusal, undefined, "an unknown outcome is never a refusal");
    assert.equal(failed.reports[0].terminalStatus, "attached", "the service ends a terminal whose failed control names no status");
  }
  const unwired = await run({ write: (...args) => { plain.push(args); return { ok: true }; } });
  assert.deepEqual(unwired.reports[0].refusal, { code: REFUSAL.GUARD_INVALID });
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

test("MIXED VERSIONS: a claim declares inputGuards and the runtimes with a prompt on their rows, only where the guard is wired", async (t) => {
  const host = await closedTurn(t);
  const fakeRunner = { start() {}, list: () => [], inputSight: () => IDLE, write: () => ({ ok: true, written: true }) };
  const readiness = new InputReadiness({ stateHost: host, runner: fakeRunner });
  assert.deepEqual(GUARDED_RUNTIMES, ["claude-code"], "only Claude's manifest shows a prompt on the rows, by aify-comms' name");
  const wired = new PluginProcesses(fakeRunner, { inputReadiness: readiness,
    guardedWrite: hostGuardedWrite({ stateHost: host, runner: fakeRunner, readiness }) });
  const noReadiness = new PluginProcesses(fakeRunner, { guardedWrite: hostGuardedWrite({ stateHost: host, runner: fakeRunner, readiness }) });
  const bare = new PluginProcesses(fakeRunner);
  assert.deepEqual([wired.inputGuards, wired.guardedRuntimes], [[INPUT_GUARD_VERSION], ["claude-code"]]);
  assert.deepEqual([noReadiness.inputGuards, noReadiness.guardedRuntimes, bare.inputGuards, bare.guardedRuntimes], [[], [], [], []]);
  assert.equal(hostGuardedWrite({ stateHost: null, runner: fakeRunner, readiness }), null, "no state, no guard");
  assert.equal(hostGuardedWrite({ stateHost: host, runner: {}, readiness }), null, "no screens, no guard");
  assert.equal(hostGuardedWrite({ stateHost: host, runner: fakeRunner }), null, "no readiness, no guard");
  assert.deepEqual(bare.guardedWrite("p1", "/compact\r", "", guard()).refusal, REFUSAL.GUARD_INVALID);
  for (const version of [true, "1", 1.5, 2, null]) {
    assert.equal(wired.guardedWrite("p1", "/compact\r", "", guard({ version })).refusal, REFUSAL.GUARD_INVALID, JSON.stringify(version));
  }
  for (const [processes, expected] of [[wired, [[INPUT_GUARD_VERSION], ["claude-code"]]], [bare, [[], []]], [{}, [[], []]]]) {
    const claims = [];
    await runTerminalControlPass({ api: { claimControls: async (args) => { claims.push(args); return { controls: [] }; },
      heartbeat: async () => ({}) }, processes, environmentId: "e1", handles: { terminalIds: () => [], handleFor: () => "" } });
    assert.deepEqual(claims.map((claim) => [claim.inputGuards, claim.guardedRuntimes]), [expected]);
  }
});
