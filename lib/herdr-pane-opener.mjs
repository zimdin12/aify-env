// Opening a Herdr space for a worker a SERVICE PLUGIN just started in a dedicated instance.
//
// PLUGIN STARTS ONLY, and the scope is deliberate. The hook sits on `PluginProcesses.start`, which is
// how every agent the operator starts from the picker or the dashboard arrives. The daemon's generic
// `POST /processes` route calls the Runner directly and gets no space: it is a process API for any
// caller, and giving every process started through it a window would be a change to that API, not a
// completion of this feature. Named here because review found the earlier wording claimed "a worker
// this environment just started", which that route contradicts.
//
// WHY IT EXISTS. `herdr-aify env` runs this daemon inside a Herdr it controls, and the spaces were
// the operator's whole reason for the mode: "lets that aify-env manage/spawn/kill other spaces".
// Started from the picker, two agents came up and no space appeared -- they ran as ordinary children
// of a daemon that happened to live in a pane, which is indistinguishable from running outside Herdr.
//
// IT ATTACHES, IT DOES NOT RE-RUN. The pane runs `aify-env attach --id <id>` against a worker that is
// ALREADY RUNNING, so the process stays this daemon's: it keeps its PTY, its output keeps streaming
// to the dashboard console, and closing the pane does not stop the agent. Starting the agent IN the
// pane instead would hand its PTY to Herdr and take the web console with it, and a visible TUI in the
// dashboard is a standing hard requirement rather than a preference.
//
// IT DRIVES THE `herdr` BINARY, and that is forced rather than chosen. `lib/herdr.mjs` speaks the
// socket protocol directly and is explicitly "never invokes a binary" -- but on Windows Herdr's
// socket is an AF_UNIX FILE, and Node's `net.connect` treats a path as a named pipe: connecting to
// the very Herdr this daemon is running inside fails with `ENOTSOCK`. Measured, against a live
// instance. The CLI has no such problem because it is not Node.
//
// AND THE COMMAND IS THE HOST'S. On Windows `attachCommand` produces one encoded
// `powershell.exe -EncodedCommand ...` line, which can be typed into whatever shell a pane happens to
// be running -- where the socket adapter refused any pane whose shell was not PowerShell. Elsewhere it
// is a POSIX line. It was the Windows one everywhere until WSL showed PowerShell in every pane.
//
// AND IT CLOSES THE WORKER'S PANE WHEN THE WORKER GOES. The operator, after the first working spawn:
// "it seems that killing just killed process in that space, but it did not kill the space where agent
// was running." The exit is taken from the RUNNER rather than from the stop call, so a worker that
// crashes or is killed from outside takes its pane with it too.
//
// THE PANE, NOT THE WORKSPACE, and that is what makes the close safe. This closed the WORKSPACE by id,
// which review showed would also destroy any unrelated pane an operator had moved into it -- a
// resident agent's session, say. Measured against Herdr 0.9.0 on 2026-09-13, on a private server:
// closing a space's LAST pane removes the space; closing ours while an unrelated pane shares the space
// leaves that pane and the space alone; and a pane moved into another space is still closed by the id
// it was created with. So one `pane close` does exactly the right thing in every case, and never
// touches anything this daemon did not create.
//
// ONLY IN A DEDICATED INSTANCE. An ordinary daemon started from a pane of the operator's own Herdr --
// or of the persistent `herdr-aify`, which is for residents and must not grow managed agents' panes --
// inherits a `HERDR_SOCKET_PATH` too. That socket is somebody else's, so the opener requires it to
// belong to this daemon's own invocation. Found by review.
//
// AND THE WORKER'S STATUS DOT. The worker's own pane runs `attach`, so Herdr sees no agent in it.
// (The pane identity the worker inherited from the daemon's pane is removed by the Runner, for every
// process.) `prepare` points `AIFY_HERDR_PANE_FILE` at a file of the worker's own; once its pane
// exists, the opener reports the agent on it under `herdr:aify` -- the source the aify-wrapper claim
// uses -- and writes the pane id there, which the launcher's state hook reads. From then on the
// pane is told its agent's word, by lib/herdr-pane-reporter.mjs, which makes every report this
// daemon sends, the claim included. Where it will, `prepare` also sets
// `AIFY_HERDR_PANE_REPORTER=herdr:aify` (0.9.10), the launcher's sign to leave the pane to it.
//
// BEST EFFORT, ALWAYS. A pane is a convenience on top of a worker that is already up. Anything that
// goes wrong here is reported and swallowed: an agent running without its pane is a smaller failure
// than a start that reports failure because a window could not be drawn.

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFile, spawnSync } from "node:child_process";

import { attachCommand, detectHerdr, HerdrClient } from "./herdr.mjs";
import { HerdrSpaceOrder } from "./herdr-space-order.mjs";
import { HERDR_AGENT_SOURCE, HerdrPaneReporter } from "./herdr-pane-reporter.mjs";

/** The agent a worker's spec starts, or null: the one its pane is told the word of. */
const agentIdOf = (spec) => (typeof spec?.agentId === "string" && spec.agentId ? spec.agentId : null);

/** How long to wait for a pane to have a shell before typing at it. 3s, in 100ms steps. */
const SHELL_ATTEMPTS = 30;
const SHELL_POLL_MS = 100;
/** One more try at a close that failed, this long after. One, because a pane is not worth a loop. */
const CLOSE_RETRY_MS = 2000;
/** How long Herdr may take to give its order: less than the view waits for this daemon (view-snapshot.mjs). */
const ORDER_TIMEOUT_MS = 1000;
/** Herdr's answer for a pane that is already gone -- which is the outcome a close wanted. */
const PANE_NOT_FOUND = "pane_not_found";
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** What one `herdr` CLI call answered, or the failure it reported, with Herdr's error code. */
function herdrAnswer(argv, { status, stdout, stderr }) {
  // A FAILING EXIT PUTS ITS BODY ON STDERR, measured: Herdr 0.9.0 leaves stdout empty and writes
  // `{"error":{"code":...}}` there. Reading stdout alone lost the code a caller branches on.
  const lastJson = (stream) => {
    try { return JSON.parse(String(stream || "").trim().split(String.fromCharCode(10)).filter(Boolean).pop() || "null"); }
    catch { return null; }
  };
  const answer = lastJson(stdout) ?? lastJson(stderr);
  // EXIT 0 IS NOT SUCCESS on this CLI: it answers errors in the body. Both are checked.
  if (status !== 0 || answer?.error) {
    const failure = new Error(answer?.error?.message || answer?.error || String(stderr || "").trim() || `herdr ${argv[0]} failed`);
    failure.code = answer?.error?.code || null;
    throw failure;
  }
  return answer;
}

/** How a `herdr` call is run: against this instance's socket, hidden, and never waited on for ever. */
const herdrOptions = (socket, timeoutMs) => ({
  encoding: "utf8",
  timeout: timeoutMs,
  windowsHide: true,
  env: { ...process.env, HERDR_SOCKET_PATH: socket },
});

/** Run one `herdr` CLI call against this instance's socket and parse what it answers. Blocks: opening and closing only. */
function herdrCall(bin, argv, { socket, timeoutMs = 15000 }) {
  // NO `--json` FLAG. This CLI answers JSON on its own; passing one made every call fail, which
  // would have been every pane silently not opening.
  const result = spawnSync(bin, argv, herdrOptions(socket, timeoutMs));
  if (result.error) throw new Error(String(result.error.message || result.error));
  return herdrAnswer(argv, result);
}

/** The same call without blocking the daemon: every status report after a pane's claim. */
function herdrCallAsync(bin, argv, { socket, timeoutMs = 15000 }) {
  return new Promise((resolve, reject) => {
    execFile(bin, argv, herdrOptions(socket, timeoutMs), (error, stdout, stderr) => {
      // A NUMBER IS AN EXIT STATUS, whose body says why; anything else (no binary, a timeout's kill) never ran to one.
      if (error && typeof error.code !== "number") { reject(new Error(String(error.message || error))); return; }
      try { resolve(herdrAnswer(argv, { status: error ? error.code : 0, stdout, stderr })); }
      catch (failure) { reject(failure); }
    });
  });
}

/** True when `socket` lives inside `root`. A socket elsewhere belongs to some other Herdr. */
function socketBelongsTo(socket, root) {
  if (!socket || !root) return false;
  const relative = path.relative(path.resolve(root), path.resolve(socket));
  return Boolean(relative) && !relative.startsWith("..") && !path.isAbsolute(relative);
}

/**
 * The opener this daemon should use, or null when it is not running inside a Herdr it owns.
 *
 * NULL IS THE ORDINARY ANSWER. An aify-env started from a terminal has no Herdr socket, and one
 * started from a pane of any Herdr other than its own invocation's must not drive that Herdr.
 *
 * @param env           the process environment; `HERDR_SOCKET_PATH` is what makes a Herdr reachable
 * @param dedicatedRoot this daemon's own invocation root, from its instance context. The socket must
 *   live inside it. Absent -- every ordinary daemon -- means no opener at all.
 * @param base          this daemon's own endpoint, which the pane's attach command is pointed at
 * @param node          the interpreter the attach command runs
 * @param script        the aify-env entry point the pane runs
 * @param platform      the host, which decides the shell the attach command is written for
 * @param call          injected so a test drives the whole path without a Herdr, a pane or a binary
 * @param watchExit     how this opener learns the worker is gone, so its pane goes with it. Returns
 *   null when there is no such worker any more, which means it has already gone.
 * @param defer         injected timer, so a close runs outside the exit notification and a retry can
 *   be driven by a test without waiting
 * @param observation   what the managed agents' words are read from (readAgentStates' input), so each
 *   agent's pane is told its word. Absent: panes are claimed and told nothing more.
 * @param callAsync     the non-blocking `herdr` call those reports use, injected like `call`
 * @param client        Herdr's socket, asked for the sidebar's order only; injected like `call`
 */
export function paneOpenerFor({
  env = process.env,
  dedicatedRoot = null,
  base,
  node,
  script,
  platform = process.platform,
  cwd = process.cwd(),
  log = () => {},
  call = herdrCall,
  bin = null,
  watchExit = null,
  defer = (fn, ms) => setTimeout(fn, ms),
  observation = null,
  callAsync = herdrCallAsync,
  client = null,
  nowUs,
} = {}) {
  const socket = env?.HERDR_SOCKET_PATH;
  if (!socket || !base || !node || !script) return null;
  if (!socketBelongsTo(socket, dedicatedRoot)) return null;
  const binary = bin || env?.HERDR_BIN_PATH || detectHerdr(env);
  if (!binary) return null;
  const reporter = new HerdrPaneReporter({ observation, log, nowUs,
    call: (argv) => call(binary, argv, { socket, cwd }), callAsync: (argv) => callAsync(binary, argv, { socket, cwd }) });

  const spaces = new HerdrSpaceOrder(client ?? new HerdrClient(socket, { timeoutMs: ORDER_TIMEOUT_MS }));

  /** Close one pane this opener created. True when it is gone, whether by this call or before it. */
  const closePane = (paneId, name) => {
    try {
      call(binary, ["pane", "close", paneId], { socket, cwd });
      log(`herdr: closed ${paneId}, the pane for ${name}`);
      return true;
    } catch (error) {
      if (error?.code === PANE_NOT_FOUND) return true;
      log(`herdr: ${paneId} outlived ${name} (${error?.message || error})`);
      return false;
    }
  };

  /**
   * Close it OUTSIDE whatever called us, and try once more if that fails.
   *
   * DEFERRED because the close is a blocking CLI call and the exit notification that asks for it
   * carries other workers' business; a slow Herdr must not hold that up. RETRIED ONCE because a
   * pane left behind by one busy moment is exactly the leftover this exists to prevent.
   */
  const closeSoon = (paneId, name, paneFile = null) => {
    // TOLD NOTHING MORE, before the close is even queued: Herdr may give a closed pane's id to another.
    reporter.forget(paneId);
    // A FILE THAT WILL NOT GO must not keep the pane: on Windows a launcher hook reading it holds it
    // open (EBUSY), and throwing here skipped the close below.
    try {
      if (paneFile) fs.rmSync(paneFile, { force: true });
    } catch (error) {
      log(`herdr: could not remove ${paneFile} (${error?.message || error})`);
    }
    defer(() => {
      if (!closePane(paneId, name)) defer(() => { closePane(paneId, name); }, CLOSE_RETRY_MS);
    }, 0);
  };

  /** Name this worker's pane in the file its launcher reads. Atomic, so a reader never sees half an id. */
  const announce = (paneId, spec, name) => {
    const paneFile = spec?.env?.AIFY_HERDR_PANE_FILE;
    if (!paneFile) return null;
    try {
      // CLAIMED BEFORE THE FILE IS WRITTEN, so the worker's first hook cannot be overwritten by this idle,
      // and a pane Herdr will not let us report on is never named to the launcher. The reporter stamps a
      // seq in microseconds, the clock the worker's hooks report on: Herdr keeps the highest seq and drops
      // a report with none once a seq'd one has landed (0.9.1), as in a reused pane id.
      const agent = path.basename(String(spec.launcher || spec.command || "")) || name;
      reporter.claim(paneId, { agentId: agentIdOf(spec), agent });
      fs.mkdirSync(path.dirname(paneFile), { recursive: true });
      fs.writeFileSync(`${paneFile}.tmp`, `${paneId}\n`);
      fs.renameSync(`${paneFile}.tmp`, paneFile);
      return paneFile;
    } catch (error) {
      log(`herdr: ${paneId} shows ${name} with no status (${error?.message || error})`);
      return null;
    }
  };

  async function openSpaceFor(record, spec = null) {
    // TERMINAL-BACKED ONLY, the same filter the manual adapter applies: a worker with no PTY has
    // nothing for a pane to attach to, and opening one would leave an empty shell on the screen.
    if (!record || record.terminal !== true || !record.id) return null;
    const name = record.label || record.id;
    //: Set the moment a pane exists, so a failure after that point still cleans it up.
    let paneId = null;
    try {
      const command = attachCommand({ node, script, base, id: record.id, platform });
      const created = call(binary, ["workspace", "create", "--label", agentIdOf(spec) ?? name], { socket, cwd });
      paneId = created?.result?.root_pane?.pane_id || created?.result?.pane?.pane_id || null;
      if (!paneId) throw new Error("herdr created no pane");
      spaces.opened(record.id, created.result.root_pane ?? created.result.pane);
      const workspaceId = created?.result?.workspace?.workspace_id || created?.result?.root_pane?.workspace_id || null;

      // WAIT FOR THE SHELL BEFORE TYPING AT IT. A pane exists before anything is listening in it, and
      // `pane run` TYPES: text sent into that window is simply lost, and the CLI still reports
      // success, so the failure is a space that opens and then sits empty. Measured exactly that.
      // The socket adapter polls for the same reason; dropping the poll is what reproduced it.
      let ready = false;
      for (let attempt = 0; attempt < SHELL_ATTEMPTS && !ready; attempt += 1) {
        if (attempt) await sleep(SHELL_POLL_MS);
        const info = call(binary, ["pane", "process-info", "--pane", paneId], { socket, cwd });
        ready = Boolean(info?.result?.process_info?.shell_pid);
      }
      if (!ready) throw new Error(`no shell in ${paneId} to attach with`);

      // ONE ARGUMENT: `pane run` types its command text and Enter, and that is how Herdr documents it.
      call(binary, ["pane", "run", paneId, command], { socket, cwd });
      log(`herdr: opened a space for ${name} in ${paneId}`);
      const paneFile = announce(paneId, spec, name);
      if (watchExit) {
        // REGISTERED AFTER THE PANE IS RUNNING. The Runner tells a late subscriber about an exit that
        // already happened, so a worker that died during the shell poll still closes its pane.
        const watching = watchExit(record.id, () => { spaces.closed(record.id); closeSoon(paneId, name, paneFile); });
        // AND NO SUCH WORKER MEANS IT IS ALREADY GONE. The Runner answers null once a stream has been
        // released, so there is nothing left to tell us -- close now, or the pane stays for ever.
        if (watching === null) { spaces.closed(record.id); closeSoon(paneId, name, paneFile); }
      }
      return { paneId, workspaceId, workerId: record.id };
    } catch (error) {
      log(`herdr: no space for ${record.id} (${error?.message || error})`);
      // A PANE MADE BEFORE THE FAILURE IS CLOSED, not left as an empty space with the agent's name.
      spaces.closed(record.id);
      if (paneId) closeSoon(paneId, name);
      return null;
    }
  }

  /**
   * The spec a worker should be started with here: a pane file of its own. Called before the start,
   * because the environment is fixed at spawn and the pane comes after.
   */
  openSpaceFor.prepare = (spec) => {
    const workerEnv = { ...(spec?.env ?? env) };
    workerEnv.AIFY_HERDR_PANE_FILE = path.join(dedicatedRoot, "worker-panes", randomUUID());
    // THE LAUNCHER'S HERDR HOOKS STAND DOWN where this daemon tells the pane its agent's word: aify-wrapper skips them
    // when both variables are set, and reports as before on the pane file alone, which every aify-env since 0.9.0
    // sets. Set only where a word will come (an observation to read it from, an agent to read it for), or that pane
    // would hear from nobody; removed otherwise, so a value inherited from the daemon's own start cannot silence it.
    if (observation && agentIdOf(spec)) workerEnv.AIFY_HERDR_PANE_REPORTER = HERDR_AGENT_SOURCE;
    else delete workerEnv.AIFY_HERDR_PANE_REPORTER;
    return { ...spec, env: workerEnv };
  };
  /** Tell each open agent pane its agent's word: asked wherever the daemon evaluates agent state. */
  openSpaceFor.report = () => reporter.tick();
  /** The workers in the order of Herdr's sidebar, for a view that shows it: {order, problem}. */
  openSpaceFor.order = () => spaces.read();
  return openSpaceFor;
}
