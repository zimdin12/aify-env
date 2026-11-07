// A worker started inside `herdr-aify env` gets a Herdr space, and one started anywhere else does not.
//
// THE DEFECT THIS EXISTS FOR, reported with the feature otherwise working: the operator started
// `comms-dev` and `project-e-manager` from the picker inside a dedicated instance. Both came up --
// "they started but i do not see new space in herdr. it should star one right ?" -- as ordinary
// children of a daemon that merely happened to live in a pane, which is indistinguishable from
// running outside Herdr. The spaces were the operator's entire reason for the mode: "lets that
// aify-env manage/spawn/kill other spaces".
//
// AND THE SECOND HALF, reported once the first worked: "it seems that killing just killed process in
// that space, but it did not kill the space where agent was running."
//
// AND WHAT REVIEW FOUND IN BOTH, 2026-09-13: the opener ran for ANY inherited Herdr socket, including
// the operator's own resident Herdr; it closed by WORKSPACE id, which would take any unrelated pane an
// operator had moved into that space with it; and a pane created before a later step failed, or for a
// worker whose stream was already released, was never closed at all.
//
// WHAT IS ASSERTED, and what deliberately is not. That a pane is opened for a terminal-backed worker
// this daemon started, only inside its own dedicated instance; that it ATTACHES rather than re-running
// the agent; that exactly the pane it created is closed when the worker goes, whatever went wrong on
// the way; and that no failure ever fails the start. Herdr's own drawing is Herdr's.

import test from "node:test";
import assert from "node:assert/strict";

import { paneOpenerFor } from "../lib/herdr-pane-opener.mjs";
import { PluginProcesses } from "../lib/service-plugins.mjs";


//: A dedicated invocation's root, and the socket its Herdr serves inside it.
const ROOT = "C:/aify/herdr/invocations/5d8e2a3c-1f4b-4c6d-9e7f-0a1b2c3d4e5f";
const SOCKET = `${ROOT}/herdr-tui.sock`;
const CREATED = { result: { root_pane: { pane_id: "w2:p1", workspace_id: "w2" }, workspace: { workspace_id: "w2" } } };
const SHELL = { result: { process_info: { shell_pid: 4242 } } };

/** A Herdr that answers the way the real CLI does, and records what it was asked. */
function fakeHerdr({ onCall = null } = {}) {
  const calls = [];
  const call = (_bin, argv, opts) => {
    calls.push({ argv, socket: opts.socket });
    if (onCall) {
      const answer = onCall(argv);
      if (answer !== undefined) return answer;
    }
    return argv[1] === "process-info" ? SHELL : CREATED;
  };
  return { calls, call, closes: () => calls.filter(c => c.argv[1] === "close").map(c => c.argv) };
}

/** Timers that run only when told to, so "outside the exit notification" and "later" are observable. */
function manualTimers() {
  const queue = [];
  return {
    queue,
    defer: (fn, ms) => { queue.push({ fn, ms }); },
    flush: () => { while (queue.length) queue.shift().fn(); },
  };
}

function opener({ env = { HERDR_SOCKET_PATH: SOCKET }, dedicatedRoot = ROOT, herdr = fakeHerdr(), log = () => {}, watchExit = null, timers = manualTimers(), platform = "win32" } = {}) {
  return paneOpenerFor({
    platform,
    env,
    dedicatedRoot,
    base: "http://127.0.0.1:65000",
    node: "C:/node/node.exe",
    script: "C:/aify-env/bin/aify-env.mjs",
    cwd: "C:/work",
    log,
    bin: "C:/herdr/herdr.exe",
    call: herdr.call,
    watchExit,
    defer: timers.defer,
  });
}

test("NO HERDR, NO OPENER: an ordinary daemon grows nothing", () => {
  assert.equal(opener({ env: {} }), null, "a daemon outside Herdr built a pane opener");
  assert.equal(paneOpenerFor({ env: { HERDR_SOCKET_PATH: "C:/s.sock" } }), null, "an opener with nothing to attach to");
});

test("A HERDR THAT IS NOT THIS INVOCATION'S IS NEVER DRIVEN", () => {
  // Found by review. An ordinary daemon started from a pane of the persistent `herdr-aify` -- which is
  // for residents, and must not grow managed agents' panes -- inherits that resident's socket, and
  // the opener was enabled by the socket alone.
  const resident = { HERDR_SOCKET_PATH: "C:/Users/op/.aify/herdr/resident/herdr-tui.sock" };
  assert.equal(opener({ env: resident, dedicatedRoot: null }), null, "an ordinary daemon drives the Herdr it was started in");
  assert.equal(opener({ env: resident }), null, "a dedicated daemon drives a Herdr outside its own invocation");
  // A sibling whose name merely starts with this root is still somebody else's.
  assert.equal(opener({ env: { HERDR_SOCKET_PATH: `${ROOT}-other/herdr-tui.sock` } }), null, "a lookalike root was accepted");
  // POSITIVE CONTROL: the invocation's own socket still gets an opener.
  assert.equal(typeof opener(), "function", "the dedicated instance lost its opener");
});

test("THE DEFECT: a started worker gets a space, attached to the worker that is already running", async () => {
  const herdr = fakeHerdr();
  const openPane = opener({ herdr });
  const opened = await openPane({ id: "proc-1", label: "comms-dev", terminal: true });
  assert.equal(opened.paneId, "w2:p1", "no space was opened for a started worker");
  const { calls } = herdr;
  assert.equal(calls.length, 3, "a space, the wait for its shell, and the command typed into it");
  assert.deepEqual(calls[1].argv.slice(0, 2), ["pane", "process-info"], "it typed without waiting for a shell");

  // THE SPACE, named for the agent an operator is looking for rather than an opaque process id.
  assert.deepEqual(calls[0].argv.slice(0, 3), ["workspace", "create", "--label"]);
  assert.equal(calls[0].argv[3], "aify-env comms-dev");
  // ON THIS INSTANCE'S OWN HERDR. The wrong socket would drive the operator's ordinary Herdr.
  assert.equal(calls[0].socket, SOCKET, "the space was opened on the wrong Herdr");

  // THE ATTACH IS THE POINT. The worker keeps its PTY and its dashboard console; a pane that re-ran
  // the agent would take both, and a visible TUI in the web console is a standing requirement.
  // ONE ARGUMENT, the command text, which is how Herdr documents `pane run`.
  assert.deepEqual(calls[2].argv.slice(0, 3), ["pane", "run", "w2:p1"]);
  assert.equal(calls[2].argv.length, 4, "the command was not passed as one argument");
  const [shell, ...rest] = calls[2].argv[3].split(" ");
  assert.equal(shell, "powershell.exe");
  const decoded = Buffer.from(rest.at(-1), "base64").toString("utf16le");
  assert.match(decoded, /aify-env\.mjs' attach --id 'proc-1'/, "the pane does not attach to the running worker");
  assert.match(decoded, /AIFY_ENV_ENDPOINT='http:\/\/127\.0\.0\.1:65000'/, "the pane was pointed at no daemon");
});

test("ON A POSIX HOST THE PANE GETS A POSIX COMMAND, not the Windows one it cannot run", async () => {
  // Reported from WSL: every agent's pane showed Windows PowerShell failing to find a Linux node.
  const herdr = fakeHerdr();
  await opener({ herdr, platform: "linux" })({ id: "proc-1", label: "comms-dev", terminal: true });
  const typed = herdr.calls[2].argv;
  assert.equal(typed.length, 4, "the command was not passed as one argument");
  assert.equal(typed[3], "env AIFY_ENV_ENDPOINT='http://127.0.0.1:65000' 'C:/node/node.exe' 'C:/aify-env/bin/aify-env.mjs' attach --id 'proc-1'");
});

test("a worker with no terminal gets no pane, because there is nothing to attach to", async () => {
  const herdr = fakeHerdr();
  const openPane = opener({ herdr });
  assert.equal(await openPane({ id: "headless", terminal: false }), null);
  assert.equal(await openPane({ id: "headless" }), null);
  assert.equal(await openPane(null), null);
  assert.deepEqual(herdr.calls, [], "a pane was opened onto a worker with no PTY");
});

test("A PANE THAT WILL NOT OPEN NEVER FAILS THE START", async () => {
  const logs = [];
  const herdr = fakeHerdr({ onCall: () => { throw new Error("Herdr said no"); } });
  const openPane = opener({ herdr, log: m => logs.push(m) });
  assert.equal(await openPane({ id: "x", terminal: true }), null, "a refused pane became a thrown start");
  assert.ok(logs.some(l => l.includes("no space for x")), "a missing pane was swallowed silently");
});

test("THE CALL SITE: PluginProcesses runs the opener after the start, and survives a throwing one", async () => {
  // The opener proven alone says nothing about whether a start ever calls it -- the defect shape this
  // project keeps meeting. Driven through the real PluginProcesses with a fake Runner.
  const seen = [];
  const runner = { start: async spec => ({ id: spec.id, terminal: true }) };

  const withOpener = new PluginProcesses(runner, { cwdRoots: [process.cwd()], onStarted: record => { seen.push(record); } });
  assert.deepEqual(await withOpener.start({ id: "a" }), { id: "a", terminal: true });
  assert.deepEqual(seen.map(r => r.id), ["a"], "the start never reached the opener");

  // THE NAME AN OPERATOR IS LOOKING FOR. A started record carries the process id and not always the
  // agent's name, and a space called `aify-env 68583473-ccaa-...-p1` helps nobody find `project-s-tester`.
  const named = new PluginProcesses(runner, { cwdRoots: [process.cwd()], onStarted: record => { seen.push(record); } });
  await named.start({ id: "d", label: "project-s-tester" });
  assert.equal(seen.at(-1).label, "project-s-tester", "the agent's name never reached the space");

  // A THROWING OPENER MUST NOT BREAK A RUNNING AGENT. The worker is already up by this point.
  const hostile = new PluginProcesses(runner, { cwdRoots: [process.cwd()], onStarted: () => { throw new Error("no herdr"); } });
  assert.deepEqual(await hostile.start({ id: "b" }), { id: "b", terminal: true });

  // NEGATIVE CONTROL: with no opener the start is exactly what it always was.
  const plain = new PluginProcesses(runner, { cwdRoots: [process.cwd()] });
  assert.deepEqual(await plain.start({ id: "c" }), { id: "c", terminal: true });
});

test("space: false STARTS THE SAME PROCESS WITH NO SPACE, and the Runner never sees the field", async () => {
  // THE OPERATOR, 2026-09-30: "start agents that do not show up in herdr-aify".
  const given = [];
  const hooked = [];
  const runner = { start: async spec => { given.push(spec); return { id: spec.id, terminal: true }; } };
  const processes = new PluginProcesses(runner, {
    cwdRoots: [process.cwd()],
    onStarted: record => { hooked.push(`opened ${record.id}`); },
    prepare: spec => { hooked.push(`prepared ${spec.id}`); return spec; },
  });

  assert.deepEqual(await processes.start({ id: "hidden", space: false }), { id: "hidden", terminal: true });
  assert.deepEqual(hooked, [], "a space was prepared or opened for a worker told to have none");
  assert.deepEqual(given, [{ id: "hidden" }], "the Runner was handed this tier's own field");

  // CONTROL: the same start without the field is decorated exactly as before.
  await processes.start({ id: "shown" });
  assert.deepEqual(hooked, ["prepared shown", "opened shown"]);
});

test("THE SECOND DEFECT: the worker's PANE closes when the worker goes, and nothing else does", async () => {
  // TAKEN FROM THE RUNNER, not from the stop call: a worker killed from outside, or one that simply
  // dies, must take its pane with it too.
  //
  // THE PANE, NOT THE WORKSPACE. Measured against Herdr 0.9.0 on a private server: closing a space's
  // last pane removes the space, and closing ours while an unrelated pane shares the space leaves that
  // pane alone. `workspace close` would have destroyed it.
  const herdr = fakeHerdr();
  const logs = [];
  const watched = new Map();
  const timers = manualTimers();
  const openPane = opener({ herdr, timers, log: m => logs.push(m), watchExit: (id, onExit) => watched.set(id, onExit) });

  const opened = await openPane({ id: "proc-1", label: "project-s-tester", terminal: true });
  assert.equal(opened.paneId, "w2:p1");
  assert.deepEqual([...watched.keys()], ["proc-1"], "nothing is watching the worker, so its pane outlives it");
  assert.deepEqual(herdr.closes(), [], "the pane was closed while the worker ran");

  watched.get("proc-1")(0, null);
  // OUTSIDE THE EXIT NOTIFICATION. The close is a blocking CLI call; the notification that asks for it
  // carries other workers' business.
  assert.deepEqual(herdr.closes(), [], "the close ran inside the Runner's exit notification");
  timers.flush();
  assert.deepEqual(herdr.closes(), [["pane", "close", "w2:p1"]], "the worker exited and its pane stayed open");
  assert.equal(herdr.calls.some(c => c.argv[0] === "workspace" && c.argv[1] === "close"), false, "a whole workspace was closed");
  assert.ok(logs.some(l => l.includes("closed w2:p1")), "a closed pane said nothing");
});

test("A PANE THAT WILL NOT CLOSE IS TRIED ONCE MORE, then reported -- never thrown", async () => {
  const logs = [];
  const watched = new Map();
  const timers = manualTimers();
  let refusals = 1;
  const herdr = fakeHerdr({ onCall: argv => {
    if (argv[0] === "pane" && argv[1] === "close" && refusals-- > 0) throw new Error("herdr is busy");
    return undefined;
  } });
  const openPane = opener({ herdr, timers, log: m => logs.push(m), watchExit: (id, onExit) => watched.set(id, onExit) });
  await openPane({ id: "proc-2", terminal: true });
  watched.get("proc-2")(null, "SIGKILL");
  timers.flush();
  assert.equal(herdr.closes().length, 2, "a close that failed once was never retried");
  assert.ok(logs.some(l => l.includes("w2:p1 outlived proc-2")), "the failed first attempt said nothing");
  assert.ok(logs.some(l => l.includes("closed w2:p1")), "the retry did not close it");

  // AND THE RETRY IS BOUNDED: a close that always fails stops after its second try.
  const stubborn = fakeHerdr({ onCall: argv => { if (argv[1] === "close") throw new Error("still busy"); return undefined; } });
  const again = new Map();
  const later = manualTimers();
  await opener({ herdr: stubborn, timers: later, watchExit: (id, on) => again.set(id, on) })({ id: "p3", terminal: true });
  again.get("p3")(1, null);
  later.flush();
  assert.equal(stubborn.closes().length, 2, "a close that never succeeds was retried without end");
});

test("A PANE THAT IS ALREADY GONE IS NOT A FAILURE", async () => {
  // Herdr answers `pane_not_found` for a pane somebody else closed. That is the outcome the close
  // wanted, so it is neither retried nor reported as a leftover.
  const logs = [];
  const watched = new Map();
  const timers = manualTimers();
  const herdr = fakeHerdr({ onCall: argv => {
    if (argv[1] === "close") throw Object.assign(new Error("pane w2:p1 not found"), { code: "pane_not_found" });
    return undefined;
  } });
  await opener({ herdr, timers, log: m => logs.push(m), watchExit: (id, on) => watched.set(id, on) })({ id: "p4", terminal: true });
  watched.get("p4")(0, null);
  timers.flush();
  assert.equal(herdr.closes().length, 1, "a pane already gone was tried again");
  assert.equal(logs.some(l => l.includes("outlived")), false, "a pane already gone was reported as left behind");
});

test("A PANE MADE BEFORE A LATER STEP FAILED IS CLOSED, not left empty", async () => {
  // Found by review: the space was created, then the shell poll or the typed command failed, and the
  // catch logged it and walked away -- an empty space with the agent's name on it, for ever.
  for (const failing of ["process-info", "run"]) {
    const timers = manualTimers();
    const herdr = fakeHerdr({ onCall: argv => { if (argv[1] === failing) throw new Error(`${failing} failed`); return undefined; } });
    assert.equal(await opener({ herdr, timers })({ id: "p5", terminal: true }), null);
    timers.flush();
    assert.deepEqual(herdr.closes(), [["pane", "close", "w2:p1"]], `a pane created before "${failing}" failed was left behind`);
  }
  // CONTROL: when nothing was created, nothing is closed.
  const timers = manualTimers();
  const never = fakeHerdr({ onCall: argv => { if (argv[0] === "workspace") throw new Error("no space"); return undefined; } });
  await opener({ herdr: never, timers })({ id: "p6", terminal: true });
  timers.flush();
  assert.deepEqual(never.closes(), [], "a close was sent for a pane that never existed");
});

test("A WORKER ALREADY RELEASED BY THE TIME IT IS WATCHED STILL LOSES ITS PANE", async () => {
  // Found by review. The Runner answers null for a stream it has already released, and the opener
  // ignored that answer -- so there was no exit left to hear, and the pane stayed.
  const timers = manualTimers();
  const herdr = fakeHerdr();
  await opener({ herdr, timers, watchExit: () => null })({ id: "p7", terminal: true });
  timers.flush();
  assert.deepEqual(herdr.closes(), [["pane", "close", "w2:p1"]], "a worker gone before it could be watched kept its pane");
});

test("NOTHING IS WATCHED WHEN NO SPACE WAS OPENED", async () => {
  // NEGATIVE CONTROL, driven by removing the thing under test. A watch registered for a worker with
  // no pane would close whatever id happened to be held, and would leak on every headless worker.
  const watched = [];
  const watchExit = (id) => { watched.push(id); return () => {}; };
  const refused = opener({ herdr: fakeHerdr({ onCall: () => { throw new Error("Herdr said no"); } }), watchExit });
  assert.equal(await refused({ id: "x", terminal: true }), null);
  const headless = opener({ watchExit });
  assert.equal(await headless({ id: "no-pty", terminal: false }), null);
  assert.deepEqual(watched, [], "an exit watch was registered for a worker that got no pane");
});

/** A real invocation root on disk, because the pane file is a real file the launcher reads. */
async function onDisk(t) {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "aify-env-pane-file-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, socket: join(root, "herdr-tui.sock") };
}

test("A WORKER'S OWN PANE SHOWS ITS STATUS, and its launcher is told which pane that is", async (t) => {
  // THE DEFECT. The worker's real pane runs `attach`, so Herdr saw no agent in it and showed no status.
  // (The daemon's pane identity the worker inherited is removed by the Runner; see
  // a-started-process-is-not-in-the-daemons-pane.test.js.) Driven through the real PluginProcesses.
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { root, socket } = await onDisk(t);
  const inherited = {
    HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1", HERDR_TAB_ID: "w1:t1", HERDR_WORKSPACE_ID: "w1",
    HERDR_SOCKET_PATH: socket, HERDR_BIN_PATH: "/herdr/herdr", PATH: "/usr/bin",
  };
  const order = [];
  let paneFile = null;
  const herdr = fakeHerdr({ onCall: (argv) => {
    order.push(argv.slice(0, 2).join(" "));
    // REPORTED BEFORE THE FILE EXISTS, so the worker's first hook cannot be overwritten by this idle.
    if (argv[1] === "report-agent") assert.equal(fs.existsSync(paneFile), false, "the pane file was written before the idle report");
    return undefined;
  } });
  const watched = new Map();
  const timers = manualTimers();
  const openPane = opener({ env: inherited, dedicatedRoot: root, herdr, platform: "linux", timers,
    watchExit: (id, onExit) => watched.set(id, onExit) });

  let started = null;
  const runner = { start: async (spec) => { started = spec; paneFile = spec.env.AIFY_HERDR_PANE_FILE; return { id: "proc-1", terminal: true }; } };
  const processes = new PluginProcesses(runner, { cwdRoots: [process.cwd()], onStarted: openPane, prepare: openPane.prepare });
  await processes.start({ id: "term-1", label: "lc-lead", launcher: "/home/op/.local/bin/claude-aify", env: inherited });

  // THE HERDR ITSELF STAYS REACHABLE, because the state hook calls it.
  assert.equal(started.env.HERDR_SOCKET_PATH, socket);
  assert.equal(started.env.HERDR_BIN_PATH, "/herdr/herdr");
  assert.equal(started.env.PATH, "/usr/bin");
  assert.equal(path.dirname(paneFile), path.join(root, "worker-panes"), "the pane file is not under this invocation");
  assert.equal(inherited.HERDR_PANE_ID, "w1:p1", "the caller's environment object was mutated");

  const report = herdr.calls.find(c => c.argv[1] === "report-agent");
  assert.deepEqual(report?.argv.slice(0, -2), ["pane", "report-agent", "w2:p1", "--source", "herdr:aify", "--agent", "claude-aify", "--state", "idle"],
    "the worker's pane was never given an agent");
  // Herdr drops a report with no seq once a seq'd one has landed (0.9.1), and the worker's hooks send
  // microseconds since the epoch, so this one must carry a seq on that clock.
  assert.equal(report.argv.at(-2), "--seq");
  assert.match(report.argv.at(-1), /^[0-9]{16}$/);
  assert.ok(Math.abs(Number(report.argv.at(-1)) - Date.now() * 1000) < 600_000_000, `${report.argv.at(-1)} is not microseconds since the epoch`);
  assert.ok(order.indexOf("pane report-agent") > order.indexOf("pane run"), "the agent was reported before the pane ran attach");
  assert.equal(fs.readFileSync(paneFile, "utf8"), "w2:p1\n", "the launcher cannot learn which pane is its own");

  // AND THE FILE GOES WITH THE WORKER, at once, so a later hook in a dying worker reports nowhere.
  watched.get("proc-1")(0, null);
  assert.equal(fs.existsSync(paneFile), false, "the pane file outlived its worker");
  timers.flush();
  assert.deepEqual(herdr.closes(), [["pane", "close", "w2:p1"]]);

  // No spec env means the daemon's, and each worker gets a pane file of its own.
  const fromDaemon = openPane.prepare({ id: "x" });
  assert.equal(fromDaemon.env.HERDR_SOCKET_PATH, socket);
  assert.notEqual(fromDaemon.env.AIFY_HERDR_PANE_FILE, paneFile, "two workers share one pane file");
});

test("A STATUS REPORT HERDR REFUSES LEAVES THE PANE OPEN, with no pane file", async (t) => {
  const fs = await import("node:fs");
  const { root, socket } = await onDisk(t);
  const logs = [];
  const herdr = fakeHerdr({ onCall: (argv) => {
    if (argv[1] === "report-agent") throw new Error("pane is claimed by another source");
    return undefined;
  } });
  const openPane = opener({ env: { HERDR_SOCKET_PATH: socket }, dedicatedRoot: root, herdr, platform: "linux", log: m => logs.push(m) });
  const spec = openPane.prepare({ id: "t", launcher: "/bin/claude-aify" });
  const opened = await openPane({ id: "proc-2", label: "project-s-tester", terminal: true }, spec);
  assert.equal(opened?.paneId, "w2:p1", "a refused status report cost the worker its pane");
  assert.deepEqual(herdr.closes(), []);
  assert.equal(fs.existsSync(spec.env.AIFY_HERDR_PANE_FILE), false, "a pane with no agent was named to the launcher");
  assert.ok(logs.some(l => l.includes("with no status")), "a missing status was swallowed silently");
});

test("THE DAEMON BUILDS ONE, read rather than run, because importing it STARTS a daemon", async () => {
  // A source assertion, used for the one reason that justifies it: importing `bin/aify-env.mjs` runs
  // the daemon, which supersedes whatever serves this host and reaps its managed workers. The gate
  // it defends is real -- an opener nothing constructs is an opener that never opens anything.
  const { readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const { dirname, join } = await import("node:path");
  const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "aify-env.mjs"), "utf8");
  assert.match(source, /paneOpenerFor\(\{/, "the daemon never builds a pane opener");
  const bootstrap = readFileSync(new URL("../lib/daemon-plugin-bootstrap.mjs", import.meta.url), "utf8");
  assert.match(source, /registry: servicePlugins, runner, paneOpener,/, "the daemon never hands its opener to the plugin assembly");
  assert.match(bootstrap, /new PluginProcesses\(runner, \{ onStarted: paneOpener, prepare: paneOpener\?\.prepare, cwdRoots, windows, currentCwd \}\)/, "the opener or host authority reaches no start, or the worker keeps the daemon's pane identity");
  // AND THE EXIT IT CLOSES ON COMES FROM THE RUNNER. An opener built without `watchExit` opens every
  // pane and closes none, which is invisible to every test above -- they inject their own.
  assert.match(source, /watchExit: \(id, on\) => runner\.subscribe\(id, \(\) => \{\}, on\)/, "the opener learns no exit");
  // AND ITS AUTHORITY IS THIS DAEMON'S OWN INVOCATION. Without it every opener is refused, and a
  // dedicated instance silently stops opening spaces -- the very first defect, back again.
  assert.match(source, /dedicatedRoot: instanceContext\?\.root/, "the opener is not bound to this invocation");
});
