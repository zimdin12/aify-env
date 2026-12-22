// A screen's bytes, taken through the real checkpoint, rules, observer and guard, to whether a guarded input (#74) is
// written over it. Only the PTY and the agent's turn state are stand-ins.

import { guardedWrite } from "../lib/guarded-input.mjs";
import { RunnerScreens } from "../lib/runner-screens.mjs";
import { loadCheckpointFactory } from "../lib/screen-checkpoint.mjs";

const LIFETIME = "7f3c9e2a-0000-4000-8000-000000000001";

/** What the host's own checkpoint reads after `bytes`. */
export async function screenOf(t, size, bytes) {
  const checkpoint = (await loadCheckpointFactory())(size);
  t.after(() => checkpoint.dispose());
  checkpoint.feed(bytes);
  return checkpoint.text();
}

/** What Claude's screen after `bytes` is seen as, how often it was told ready, and what a `/compact` sent to it did. */
export async function guardedInputOver(t, size, bytes) {
  const seen = await screenOf(t, size, bytes);
  const timers = [];
  let ready = 0;
  let writes = 0;
  const screens = new RunnerScreens({ timers: { now: () => 1_000, schedule: (fn) => { timers.push(fn); return fn; }, cancel: () => {} } });
  screens.start({ handle: "p1", lifetime: LIFETIME, launcher: "/w/claude-aify",
    fileText: ["#!/bin/bash", 'HARNESS_WRAPPER_VERSION="0.6.0"', ""].join("\n"), read: async () => seen });
  screens.watch("p1", { onReady: () => { ready += 1; } });
  for (let i = 0; timers.length && i < 20; i += 1) await timers.shift()();
  t.after(() => screens.end("p1"));
  const result = guardedWrite({ readiness: { edge: () => 0 },
    stateHost: { inputFacts: () => ({ lifetime: LIFETIME, handle: "p1", turnClosed: true }) },
    runner: { inputSight: (handle) => screens.inputSight(handle), write: () => { writes += 1; return { ok: true, written: true }; } } },
  "p1", "/compact\r", "", { version: 1, agentId: "worker", lifetime: LIFETIME, require: "idle" });
  return { sight: screens.current("p1"), result, writes, ready };
}
