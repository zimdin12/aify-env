#!/usr/bin/env node
// The list of agents this host could start: its keys, its state across refreshes, and what it draws.
//
// THE OPERATOR ASKED FOR THIS in these words: "spawn, start available agent". It is the half of B6
// that acts on something the dashboard is NOT showing -- agents with no process at all -- which is
// why it has its own mode, its own cursor and its own count rather than borrowing the process list's.
//
// THREE FAILURES ARE WORTH MORE THAN THE REST, and each has a test that names it:
//
//   an unanswered list drawn as an empty one -- the false green this project keeps finding
//   the mode closing on an idle host -- the exact host most likely to want it
//   Enter naming the first agent instead of the chosen one -- the router resets the cursor on the
//   way out, so reading it a line too late is silently always row 0

import assert from "node:assert/strict";
import test from "node:test";

import { MODES, initialFocus, reconcileFocus, routeKey } from "../lib/keys.mjs";
import { ConsoleSession } from "../lib/console-session.mjs";
import { renderDashboard } from "../lib/tui.mjs";

const ENTER = String.fromCharCode(13);
const DETACH = String.fromCharCode(29);
const UP = `${String.fromCharCode(27)}[A`;
const DOWN = `${String.fromCharCode(27)}[B`;

const dash = (count = 3) => ({ ...initialFocus(count), count, selected: 0 });

// ── the keys ─────────────────────────────────────────────────────────────────────────────────────

test("POSITIVE CONTROL: `s` opens the start list from the dashboard", () => {
  const { state, action } = routeKey("s", dash());
  assert.equal(action, "start-open");
  assert.equal(state.mode, "start");
  assert.equal(state.startAt, 0);
});

test("`start` IS A DECLARED MODE, so reconciling cannot drop it by hand-typed omission", () => {
  // `reconcileFocus` lost `menu` and `confirm` this way once, within an hour of shipping, because
  // its survivor list was written out by hand. The declared set is what it consults now.
  assert.ok(MODES.includes("start"));
});

test("IT OPENS EVEN WITH NOTHING TO SHOW, unlike the actions menu", () => {
  // An empty actions menu would offer to stop a process that does not exist. An empty start list is
  // a real answer -- every agent already has a worker -- and the operator asked the question.
  // Refusing to open reads as the key not working, which is the one thing the screen must never do.
  const { state, action } = routeKey("s", { ...initialFocus(0), count: 0, selected: -1 });
  assert.equal(action, "start-open");
  assert.equal(state.mode, "start");
});

test("THE START CURSOR NEVER MOVES THE PROCESS SELECTION", () => {
  // They are indexes into different lists. Moving `selected` here would slide the pane -- and the
  // agent an operator is watching -- underneath a list that has nothing to do with it.
  const open = { ...dash(3), mode: "start", startAt: 0, startCount: 4, selected: 2 };
  const moved = routeKey(DOWN, open);
  assert.equal(moved.state.startAt, 1);
  assert.equal(moved.state.selected, 2, "the process selection moved");
  assert.equal(moved.action, "start-move");
  // WRAPS, like every other cursor in this view.
  assert.equal(routeKey(UP, { ...open, startAt: 0 }).state.startAt, 3);
});

test("ENTER ON AN EMPTY LIST REPORTS NOTHING, rather than choosing row 0 of nothing", () => {
  // Reporting a choice for an empty list is how a caller ends up starting `undefined`.
  const { action } = routeKey(ENTER, { ...dash(3), mode: "start", startAt: 0, startCount: 0 });
  assert.equal(action, null);
  // POSITIVE CONTROL: with rows, Enter chooses.
  assert.equal(routeKey(ENTER, { ...dash(3), mode: "start", startAt: 0, startCount: 2 }).action, "chose:start");
});

test("STARTING DOES NOT CONFIRM, and that follows the rule rather than excusing itself from it", () => {
  // `DESTRUCTIVE` is derived from "ends work the operator cannot get back". Starting an agent that
  // has no worker ends nothing, and the stop that undoes it is one menu away. It still takes three
  // deliberate keystrokes, which is the distance the actions menu keeps.
  const { state, action } = routeKey(ENTER, { ...dash(3), mode: "start", startAt: 1, startCount: 2 });
  assert.equal(action, "chose:start");
  assert.equal(state.mode, "dashboard", "choosing left the operator somewhere other than the dashboard");
  assert.equal(state.confirming ?? null, null);
});

test("EVERY OTHER KEY IS TEXT FOR THE SEARCH, so nothing acts on the dashboard behind it", () => {
  // v0.7.7: the list is searched, so a letter or a digit is a character of the query. What must not
  // happen is `q` quitting, a digit jumping or `m` opening a menu behind the list.
  const open = { ...dash(3), mode: "start", startAt: 0, startCount: 2, startQuery: "" };
  for (const key of ["q", "1", "m", "p", "g", "x"]) {
    const { state, action } = routeKey(key, open);
    assert.equal(action, "start-query", `${key} did something other than search in the start list`);
    assert.equal(state.mode, "start");
    assert.equal(state.startQuery, key);
    assert.equal(state.selected, open.selected, `${key} moved the process selection behind the list`);
  }
  // POSITIVE CONTROL: the two keys that DO work here still work.
  assert.equal(routeKey(DETACH, open).action, "start-close");
  // Ctrl+C backs out too (v0.7, F1): it used to stop the whole environment from this list.
  assert.equal(routeKey(String.fromCharCode(3), open).action, "start-close");
});

test("THE MODE SURVIVES AN EMPTY PROCESS LIST, which is the host it exists for", () => {
  // Its rows are agents with NO process, so a host running nothing is exactly when an operator opens
  // it. The menu and the pane close on an empty list for the opposite and correct reason: they act
  // on a row. Closing this one would make the feature unreachable where it is most wanted.
  const open = { ...dash(0), mode: "start", startAt: 2, startCount: 5, count: 0, selected: -1 };
  const after = reconcileFocus(open, 0);
  assert.equal(after.mode, "start");
  assert.equal(after.startAt, 2, "the cursor was reset under the operator's hand");
  assert.equal(after.startCount, 5);
  // NEGATIVE CONTROL: the menu still closes, so this is not a blanket "everything survives".
  assert.equal(reconcileFocus({ ...open, mode: "menu" }, 0).mode, "dashboard");
});

test("THE CURSOR AND THE COUNT SURVIVE A REDRAW, which this rebuild has dropped three fields to", () => {
  // `paneHidden`, then `confirming`, then `menuActions` -- each rebuilt as a literal and each
  // forgotten once. A dropped `startCount` makes Enter report nothing on a list the operator can see.
  const after = reconcileFocus({ ...dash(3), mode: "start", startAt: 2, startCount: 4 }, 3);
  assert.equal(after.startAt, 2);
  assert.equal(after.startCount, 4);
});

// ── the session ──────────────────────────────────────────────────────────────────────────────────

function session() {
  return new ConsoleSession({ endpoint: "http://127.0.0.1:8802", makeFollower: () => ({ stop() {}, lines: () => [] }) });
}

test("POSITIVE CONTROL: a supplied list becomes the count the router wraps on", () => {
  const s = session();
  s.noteStartable([{ id: "a" }, { id: "b" }, { id: "c" }]);
  assert.equal(s.focus.startCount, 3);
  assert.deepEqual(s.startView().agents.map((r) => r.id), ["a", "b", "c"]);
});

test("ENTER NAMES THE AGENT UNDER THE CURSOR, not the first one", () => {
  // The router resets `startAt` to 0 on the way out, so reading it from the NEW state would silently
  // name row 0 every time -- and every test that only checked "an agent was chosen" would pass.
  const s = session();
  s.noteStartable([{ id: "alpha" }, { id: "bravo" }, { id: "charlie" }]);
  s.handleInput("s");
  s.noteStartable([{ id: "alpha" }, { id: "bravo" }, { id: "charlie" }]);
  s.handleInput(DOWN);
  s.handleInput(DOWN);
  const result = s.handleInput(ENTER);
  assert.equal(result.action, "chose:start");
  assert.equal(result.startAgent?.id, "charlie");
});

test("A CHOICE IS NOT A `perform`, because that one carries a PROCESS", () => {
  // Folding them together would need a fake process object, and every executor downstream would have
  // to tell the two apart by inspecting it. These agents have no process; that is the whole point.
  const s = session();
  s.noteStartable([{ id: "alpha" }]);
  s.handleInput("s");
  s.noteStartable([{ id: "alpha" }]);
  const result = s.handleInput(ENTER);
  assert.equal(result.perform, null);
  assert.equal(result.startAgent.id, "alpha");
});

test("AN UNANSWERED LIST IS NOT AN EMPTY ONE, and opening it marks it unanswered again", () => {
  // The false green: the screen announcing "nothing to start" while the request is still in flight.
  // And rows from the last time it was open are stale by however long it has been closed, so an
  // operator could choose an agent that came up ten minutes ago.
  const s = session();
  assert.equal(s.startView().asked, false, "a session that has asked nothing reported an answer");
  s.noteStartable([{ id: "a" }]);
  assert.equal(s.startView().asked, true);
  s.handleInput("s");
  assert.equal(s.startView().asked, false, "reopening the list kept the previous answer as current");
});

test("THE CURSOR IS CLAMPED WHEN THE LIST SHRINKS, not reset", () => {
  // Agents come and go while the list is open. Jumping to the top under the operator's hand is the
  // same defect the process list's clamping exists to avoid.
  const s = session();
  s.noteStartable([{ id: "a" }, { id: "b" }, { id: "c" }]);
  s.focus = { ...s.focus, startAt: 2 };
  s.noteStartable([{ id: "a" }, { id: "b" }]);
  assert.equal(s.focus.startAt, 1);
  s.noteStartable([]);
  assert.equal(s.focus.startAt, 0, "an empty list left the cursor pointing past its end");
});

test("ROWS WITHOUT AN ID ARE DROPPED, because a row nobody can start is a row nobody should choose", () => {
  const s = session();
  s.noteStartable([{ id: "a" }, {}, null, { name: "no id" }, { id: "" }]);
  assert.deepEqual(s.startView().agents.map((r) => r.id), ["a"]);
  assert.equal(s.focus.startCount, 1);
});

// ── what it draws ────────────────────────────────────────────────────────────────────────────────

const SNAPSHOT = {
  version: "0.6.3", build: "abc", endpoint: "http://127.0.0.1:8802",
  processes: [], services: [], checks: [], history: { startedTotal: 0 },
  terminals: { available: true },
};

function drawn(start, { processes = [] } = {}) {
  return renderDashboard({ ...SNAPSHOT, processes }, {
    columns: 100, color: false, keys: { enabled: true, canQuit: true },
    view: { rows: processes, selected: 0, mode: "start", query: "", start },
  }).join("\n");
}

test("POSITIVE CONTROL: the agents are drawn, with the cursor on the chosen row", () => {
  const text = drawn({ agents: [{ id: "alpha", name: "alpha", status: "available", runtime: "claude-code" },
    { id: "bravo", name: "bravo", status: "stopped", runtime: "pi" }], at: 1, problem: "", asked: true });
  assert.match(text, /start an agent on this host/);
  assert.match(text, /alpha/);
  assert.match(text, /❯ bravo/, "the cursor is not on the selected row");
  // THE STATUS TRAVELS WITH THE NAME. `available` and `stopped` are different decisions for an
  // operator, and choosing between them from names alone is choosing blind.
  assert.match(text, /stopped/);
});

test("AN UNANSWERED LIST SAYS SO, rather than claiming there is nothing to start", () => {
  // NAMED FROM THE ANSWER, never from the renderer: the host tier knows no service's name, so the
  // capability supplies it and an answer that omits it produces an unattributed wait.
  const asking = drawn({ agents: [], at: 0, problem: "", asked: false, service: "aify-comms" });
  assert.match(asking, /asking aify-comms/);
  assert.doesNotMatch(asking, /nothing to start/);
  // POSITIVE CONTROL: an ANSWERED empty list does say there is nothing.
  const answered = drawn({ agents: [], at: 0, problem: "", asked: true });
  assert.match(answered, /nothing to start/);
});

test("A PROBLEM IS DRAWN INSTEAD OF A FALSE 'NOTHING TO START'", () => {
  // Those two render identically as an empty list, and one of them means the operator should look at
  // aify-comms rather than at their agents.
  const text = drawn({ agents: [], at: 0, problem: "aify-comms did not answer: ECONNREFUSED", asked: true });
  assert.match(text, /ECONNREFUSED/);
  assert.doesNotMatch(text, /nothing to start/);
});

test("IT DRAWS ON A HOST RUNNING NOTHING, which is the host most likely to want it", () => {
  // The render sat inside the populated-table branch when it was first written, so an idle host --
  // the one whose agents all need starting -- would have pressed `s` and seen nothing at all.
  const text = drawn({ agents: [{ id: "alpha", name: "alpha", status: "available" }], at: 0, problem: "", asked: true },
    { processes: [] });
  assert.match(text, /start an agent on this host/);
  assert.match(text, /alpha/);
});

test("NOTHING IS DRAWN IN ANY OTHER MODE, so the list cannot leak onto the dashboard", () => {
  const text = renderDashboard(SNAPSHOT, {
    columns: 100, color: false, keys: { enabled: true, canQuit: true },
    view: { rows: [], selected: 0, mode: "dashboard", query: "", start: { agents: [{ id: "alpha", name: "alpha" }], at: 0, problem: "", asked: true } },
  }).join("\n");
  assert.doesNotMatch(text, /start an agent on this host/);
});

console.log("start-list.test.js: all assertions passed");

// ── WHAT THE LIST IS NOT SHOWING, AND WHY ────────────────────────────────────────────────────────
//
// The operator, 2026-09-12: "in aify-env start function i see residents for some reason. it should
// offer only managed options." They already are -- `startable-agents.mjs` has refused a non-managed
// session since its first commit, measured 18 offered and 12 residents refused on that host's live
// roster the same day. The defect is that a list drawing only what it KEPT looks identical to a list
// with no rule at all, so there was nothing on screen to check the claim against.

test("THE REFUSALS ARE DRAWN UNDER THE OFFERS, so the rule is visible rather than asserted", () => {
  const text = drawn({
    agents: [{ id: "project-s-tester", name: "project-s-tester", status: "offline", runtime: "claude-code" }],
    at: 0, problem: "", asked: true,
    skipped: [{ count: 12, why: "resident sessions are the operator's to launch" }],
  });
  assert.match(text, /project-s-tester/);
  assert.match(text, /12 not offered — resident sessions are the operator's to launch/);
});

test("AND ON AN EMPTY LIST TOO, which is the state that raises the question hardest", () => {
  // "nothing to start" beside a dashboard showing forty agents is exactly when an operator asks
  // where they went. An explanation that appears only when there IS a list is the one they never see.
  const empty = drawn({ agents: [], at: 0, problem: "", asked: true,
    skipped: [{ count: 12, why: "resident sessions are the operator's to launch" }] });
  assert.match(empty, /nothing to start/);
  assert.match(empty, /12 not offered/);

  // AND WHILE IT IS STILL ASKING, because the counts came with the answer that is being waited for
  // only in the failing case -- an unanswered list has no skipped rows to draw, and must not invent
  // any.
  const asking = drawn({ agents: [], at: 0, problem: "", asked: false, service: "aify-comms" });
  assert.match(asking, /asking aify-comms/);
  assert.doesNotMatch(asking, /not offered/, "it drew a refusal summary it had not been given");
});

test("A ZERO OR A NAMELESS GROUP IS NOT A ROW", () => {
  // A summary row saying "0 not offered" is worse than none: it reads as a rule that fired and
  // caught nothing, which is a different claim from "nothing was refused".
  const text = drawn({ agents: [], at: 0, problem: "", asked: true,
    skipped: [{ count: 0, why: "resident sessions are the operator's to launch" }, { count: 3, why: "" }] });
  assert.doesNotMatch(text, /not offered/);
});

// ── A LIST LONGER THAN THE SCREEN ────────────────────────────────────────────────────────────────
//
// The operator, 2026-09-14: "when i press s to start agent, and list is too long, then it goes
// offscreen and i cannot even see how to close it, it should move the list (scroll)". The list was
// drawn whole, and the frame was cut at the terminal's height -- taking the hint line with it.

const many = (n) => Array.from({ length: n }, (_, i) => ({ id: `agent-${String(i).padStart(2, "0")}`, name: `agent-${String(i).padStart(2, "0")}` }));

for (const processes of [[], [{ id: "p1", label: "one", terminal: true }, { id: "p2", label: "two", terminal: true }]]) {
  test(`A LONG START LIST SCROLLS WITH ITS CURSOR and the way back stays on screen (${processes.length} processes)`, () => {
    for (const at of [0, 17, 39]) {
      const lines = renderDashboard({ ...SNAPSHOT, processes }, {
        columns: 100, rows: 24, color: false, keys: { enabled: true, canQuit: true },
        view: { rows: processes, selected: 0, mode: "start", query: "", start: { agents: many(40), at, problem: "", asked: true } },
      });
      const text = lines.join("\n");
      assert.ok(lines.length <= 24, `${lines.length} lines on a 24-row screen`);
      assert.match(text, new RegExp(`❯ agent-${String(at).padStart(2, "0")}`), `the cursor at ${at} is off screen`);
      assert.match(text, /ctrl\+\] back/, "the way out is off screen");
      assert.match(text, at === 0 ? /\d+ below/ : /\d+ above/, "nothing says the list continues");
    }
  });
}
