#!/usr/bin/env node
// The two things the view GAINED on 2026-09-06, tested where they actually reach a human: the render.
//
// WHY THIS FILE EXISTS SEPARATELY. `keys.mjs` proves a keypress routes, `activity.mjs` proves a
// timestamp derives, and both stay green if the renderer draws neither. That is the same
// producer-and-reader-never-meet shape that produced four separate defects in this fleet on
// 2026-09-06 -- a version column fed from a field nothing sends, three health fields dropped before
// their reader, an environment binding written to one carrier and read from another, and a doctor
// row that could never fire. The render is the far end here, so it gets its own tests.
//
// THE HINT IS NOT DECORATION. The operator ran the view, saw their agents, and asked how to switch
// between them -- because nothing on screen said. Bindings nobody wrote down are bindings nobody has,
// so the hint line is part of the feature rather than a nicety on top of it.

import assert from "node:assert/strict";
import { test } from "node:test";

import { renderDashboard } from "../lib/tui.mjs";
import { layoutFrom } from "../lib/tui-layout.mjs";

// THE EXTENDED COLUMNS (0.9.6): the set `v` switches to, which numbers the rows and keeps id, pid, service and io.
const EXTENDED = layoutFrom(JSON.stringify({ extended: true }));
import { WORKING_SILENCE_MS } from "../lib/activity.mjs";

const NOW = 1_800_000_000_000;

const SNAPSHOT = {
  version: "0.6.2",
  endpoint: "http://127.0.0.1:8802",
  terminals: { available: true, reason: "" },
  services: [],
  processes: [
    { id: "aaaa-p1", pid: 11, label: "project-s-lead", service: "aify-comms", terminal: true, uptimeMs: 60_000 },
  ],
  unknown: [],
  traffic: { requests: 1, bytesOut: 2 },
  nowMs: NOW,
};

const render = (overrides = {}, options = {}) =>
  renderDashboard({ ...SNAPSHOT, ...overrides }, options).join("\n");

/** The row for one agent, so an assertion cannot pass on some other line that happens to match. */
const rowFor = (label, overrides = {}, options = {}) =>
  renderDashboard({ ...SNAPSHOT, ...overrides }, options).find((line) => line.includes(label));

// ── the hint line ───────────────────────────────────────────────────────────────────────────────

test("POSITIVE CONTROL: the process table renders at all", () => {
  // Every hint assertion below is "this text is/is not on screen". A renderer producing nothing would
  // satisfy all the NEGATIVE ones perfectly and report green.
  assert.match(render(), /project-s-lead/);
  assert.match(render(), /PROCESSES/);
});

test("with a keyboard, the view says what to press", () => {
  // RENDERED WIDE, and that is a real change rather than a test bent to fit. There are eight hints
  // now, and at the default 100 columns they do not all fit -- so the line drops whole items by
  // priority instead of being cut, and `1-9 jump` is the first to go. This test asks whether the
  // view NAMES its bindings; the width at which they all fit is what
  // `the-keys-are-documented.test.js` measures, including which one survives at each size.
  //
  // Left at 100 this would have gone red for a reason unrelated to what it is testing, and the
  // tempting repair -- deleting `jump` from the list -- would have stopped anyone noticing if the
  // digits were dropped from the view entirely.
  // In the extended set (0.9.6), which numbers the rows: `1-9 jump` is offered only where there are numbers.
  const view = render({}, { columns: 160, keys: { enabled: true, canQuit: true }, layout: EXTENDED });
  for (const hint of ["move", "jump", "find", "attach", "actions", "fewer columns", "start"]) {
    assert.match(view, new RegExp(hint), `the hint line does not mention ${hint}`);
  }
  assert.match(view, /1-9/, "the jump keys are not named");
});

test("THE HINT IS MODE-AWARE, because the same key does three different things", () => {
  // It said "enter attach" while ATTACHED -- where Enter is a newline into the agent -- and while
  // the picker was open, where Enter accepts the search. A hint that is wrong two thirds of the time
  // teaches the operator to stop reading it.
  const keys = { enabled: true, canQuit: true };
  const attached = render({}, { keys, view: { mode: "pty", selected: 0, query: "" } });
  assert.match(attached, /ctrl\+\]/i, "there is no way back named while attached");
  assert.doesNotMatch(attached, /attach/, "the hint offers attaching to an already-attached pane");
  assert.doesNotMatch(attached, /quit/, "`q` was offered while it is just the letter q to the agent");

  const picking = render({}, { keys, view: { mode: "picker", selected: 0, query: "sc" } });
  assert.match(picking, /choose/, "the picker does not say what Enter does");
  assert.match(picking, /cancel/, "the picker does not say how to abandon the search");
  assert.doesNotMatch(picking, /jump/, "digits are text in the picker and must not be offered");
});

test("WITHOUT a keyboard there is no hint, because there is nothing to press", () => {
  // `--once`, a pipe and every test render without one. Advertising keys the view cannot receive is
  // worse than saying nothing: it sends the operator to press something that does nothing.
  const view = render();
  assert.doesNotMatch(view, /jump/);
  assert.doesNotMatch(view, /ctrl\+\]/i);
});

test("the DAEMON'S view does not offer `q`, and the client's does", () => {
  // The load-bearing half. In the daemon's own terminal there is no view to leave -- quitting could
  // only mean stopping the environment, and that is Ctrl+C's job, held to one key nobody presses by
  // accident. Offering `q` there would be the screen advertising a way to reap the fleet.
  const daemon = render({}, { keys: { enabled: true, canQuit: false } });
  // `actions`, NOT `attach`: attach is among the first a narrow line drops, and at this width it went in 0.9.6.
  assert.match(daemon, /actions/, "the daemon lost its hint line entirely");
  assert.doesNotMatch(daemon, /\bq\b\s*quit|quit/, "the daemon's view offered a quit key");

  const client = render({}, { keys: { enabled: true, canQuit: true } });
  assert.match(client, /quit/, "the client's view hides the key that leaves it");
});

test("no hint when nothing is running, because there is nothing to move through", () => {
  const view = render({ processes: [], history: { startedTotal: 0, lastExitAtMs: null } },
    { keys: { enabled: true, canQuit: true } });
  assert.doesNotMatch(view, /jump/);
});

// ── the activity mark ───────────────────────────────────────────────────────────────────────────

test("a lane that just emitted is marked as producing", () => {
  const row = rowFor("project-s-lead", {
    processes: [{ ...SNAPSHOT.processes[0], lastOutputAtMs: NOW - 500 }],
  });
  assert.match(row, /●/, "a working lane carries no mark");
});

test("a lane that has gone silent is marked differently", () => {
  const row = rowFor("project-s-lead", {
    processes: [{ ...SNAPSHOT.processes[0], lastOutputAtMs: NOW - WORKING_SILENCE_MS - 1000 }],
  });
  assert.match(row, /○/, "a quiet lane carries no mark");
  assert.doesNotMatch(row, /●/, "a quiet lane is marked as working");
});

test("NO EVIDENCE RENDERS AS NOTHING, not as quiet", () => {
  // Every process row from a daemon too old to send the field looks exactly like this, and marking a
  // whole host as silent would be a claim nothing measured. Verified against the operator's own
  // fleet on 2026-09-06: four lanes silent 13 minutes read ○ and one at 0.1s read ●, so the two
  // marks are reachable -- which is what makes this absence meaningful rather than a broken render.
  const row = rowFor("project-s-lead");
  assert.doesNotMatch(row, /●|○/, "a process with no activity stamp was given a verdict");
});

test("the mark does not displace the columns that were already there", () => {
  // The activity column is new and leading. A row that lost its pid, agent or title to it would be a
  // worse view than the one before the feature.
  const row = rowFor("project-s-lead", {
    processes: [{ ...SNAPSHOT.processes[0], title: "Claude Code", lastOutputAtMs: NOW - 100 }],
  }, { layout: EXTENDED });
  for (const cell of ["aaaa-p1", "11", "project-s-lead", "aify-comms", "pty", "Claude Code"]) {
    assert.ok(row.includes(cell), `the row lost ${cell}`);
  }
});

test("THE VIEW STILL CLAIMS NOTHING ABOUT AGENTS", () => {
  // The boundary this file's neighbour `tui.test.js` exists to hold, re-asserted against the new
  // column. The mark is a glyph on purpose: printing `working` beside a `service` column invites
  // reading it as that service's verdict for that agent, which is computed from far more evidence
  // and has an owner. A word here would be a second answer to a question that is not ours.
  const view = render({
    processes: [{ ...SNAPSHOT.processes[0], lastOutputAtMs: NOW - 100 }],
  }, { keys: { enabled: true, canQuit: false } });
  assert.doesNotMatch(view, /\bworking\b/i, "the view printed an agent-status word");
  assert.doesNotMatch(view, /\bblocked\b/i, "a screen-derived state reached this tier");
  assert.doesNotMatch(view, /\bidle\b/i, "the activity mark was rendered as an agent status");
});
