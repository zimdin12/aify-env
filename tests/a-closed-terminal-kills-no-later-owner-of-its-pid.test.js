// A pid is a number Windows gives to the next process. node-pty ends a closed terminal's first pid once more after 5 s,
// and by then it can be anybody's (lib/pty-late-kill.mjs). The bug this catches: stopping one agent, or one test closing
// its terminal, ends a process that has nothing to do with it.
import assert from "node:assert/strict";
import { test } from "node:test";

import { withoutLateKill } from "../lib/pty-late-kill.mjs";
import { Runner } from "../lib/runner.mjs";

const ALLOWED = ["#!/bin/bash", 'HARNESS_WRAPPER_VERSION="0.6.0"', ""].join(String.fromCharCode(10));
const terminalWith = (pids) => ({ _agent: { innerPid: 40, _getConsoleProcessList: async () => pids } });

test("only node-pty's stand-in list is dropped; one that was read is kept whole", async () => {
  assert.deepEqual(await withoutLateKill(terminalWith([40]))._agent._getConsoleProcessList(), []);
  assert.deepEqual(await withoutLateKill(terminalWith([40, 44, 48]))._agent._getConsoleProcessList(), [40, 44, 48]);
  const posix = { pid: 40 };
  assert.equal(withoutLateKill(posix), posix);
});

test("a stopped terminal's pid is not killed again after node-pty's wait", { skip: process.platform !== "win32" && "the Windows console only" }, async (t) => {
  // The wait is node-pty's own 5 s, cut short here, so that its helper has not answered when it ends.
  const wait = globalThis.setTimeout, waits = [];
  globalThis.setTimeout = (fn, ms, ...rest) => (ms === 5000 && /windowsPtyAgent/.test(new Error().stack)
    ? wait(async () => { await fn(); waits.push(ms); }, 1) : wait(fn, ms, ...rest));
  const kill = process.kill, killed = [];
  process.kill = (pid, signal) => { if (signal === 0) return kill.call(process, pid, 0); killed.push(pid); return true; };
  t.after(() => { globalThis.setTimeout = wait; process.kill = kill; });

  const runner = new Runner({ env: { ...process.env, AIFY_ENV_CONPTY_DLL: "" } });
  const handle = await runner.start({ service: "test-service", fileText: ALLOWED, terminal: true, command: process.execPath,
    args: ["-e", "setTimeout(() => {}, 60000)"] });
  await runner.stop(handle.id);
  while (!waits.length) await new Promise((resolve) => wait(resolve, 5));
  await new Promise(setImmediate);
  assert.deepEqual(killed, []);
});
