// Running the processes aify-comms asks for — the half that makes this host the process host.
//
// WHY THIS EXISTS. Claiming a spawn registers a WARM agent and starts nothing; the worker process
// comes later, when work actually arrives. Until now the only tier that could start one was the
// aify-comms environment BRIDGE, so a host running aify-env alone claimed six spawns on 2026-09-03
// and started none of them. The operator's reasoning for moving it is exact: aify-comms is a
// container service, so it cannot hold the agents — they would be in the container's environment
// rather than on the host.
//
// IT RUNS WHAT IT IS TOLD AND COMPOSES NOTHING. The service sends the program, its `argv` and the
// aify-owned environment (`GET /terminals/{id}/launch`); this adds only what the service cannot
// know — this machine's own environment. That split is the whole design: a second implementation of
// "what does a claude worker need" living here is exactly what the plugin seam exists to prevent,
// and the one file that used to do it has a defect recorded against nearly every line.
//
// EVERY CLAIMED CONTROL IS REPORTED, on every path. A control the service never hears about again
// is one it hands to nobody else: the dashboard shows a terminal that is neither running nor
// failed, and the agent waits for ever. That is the same shape as the spawn claim, and it is the
// failure this tier keeps producing.
//
// EVERY DEPENDENCY IS INJECTED. No network, no clock, no filesystem of its own — so the paths that
// only happen when something is already wrong can be tested rather than reasoned about.

export const CONTROL_COMPLETED = "completed";

/**
 * The error in a runner verdict that REFUSED, or "" when nothing refused.
 *
 * `Runner.write` and `Runner.resize` answer `{ok:false, error}` for an unknown handle, a process
 * with no input channel, a piped process with no terminal and a non-positive winsize. This handler
 * discarded that and reported `completed` for all of them -- so a keystroke the runner rejected was
 * reported as delivered, and a refused resize became a geometry the service stored as accepted.
 *
 * AN EXPLICIT REFUSAL IS WHAT FAILS. A collaborator returning nothing has made no claim about the
 * write, and treating silence as failure would refuse every substitute that does not answer.
 */
function refusalFrom(result) {
  if (!result || typeof result !== "object") return "";
  if (result.ok !== false) return "";
  return String(result.error || "the runner refused it and gave no reason");
}
export const CONTROL_FAILED = "failed";

/** Terminal states this reports back, named so a typo is a reference error here rather than a row
 *  in a state the service does not recognise. */
// THE ONLY IMPORT IN THIS FILE, and the exception is narrow enough to state. Everything else
// arrives by injection, which is what lets these tests drive a whole control pass with no
// network and no filesystem. `output-sender.mjs` is a PURE factory -- it takes its `post` and
// `log` as arguments and touches nothing itself -- so importing it replaces no seam a test needs.
// It is here rather than passed through because a DEFAULT has to name something, and a caller
// that forgot to supply a sender would otherwise get a ReferenceError at the first pty chunk.
import { createOutputSender } from "./output-sender.mjs";
// Pure too: evaluation is handed `read` and `report`, and holds nothing but its own timers.
import { observeScreen } from "./screen-observer.mjs";
// Which viewer a control speaks for: the dashboard only when the dashboard sent it.
import { viewerOfControl } from "./control-viewer.mjs";

export const TERMINAL_ATTACHED = "attached";
export const TERMINAL_STOPPED = "stopped";

/**
 * The states in which the SERVICE considers a terminal over.
 *
 * A process this host is still running for one of these is an orphan by definition: the control
 * plane will hand it no work, address it with no control and report it to nobody. Measured on the
 * operator's host 2026-09-03 -- `term_1788414394995_c339d2b4` read `stopped` with `process_id`
 * 250952, and 250952 was alive, holding a claude worker and a model session for nothing.
 *
 * MIRRORS `_TERMINAL_END_STATUSES` IN THE SERVICE, which is the tier that owns the vocabulary. A
 * name that drifts apart here means an orphan this host cannot recognise, so the list is short and
 * conservative on purpose: a state NOT in it is simply not acted on.
 *
 * AND IT DID DRIFT, found by external review 2026-09-04 (Round 8 M5). This read
 * `["stopped", "failed", "exited", "killed"]` against a service that says
 * `{stopped, failed, lost, ended, completed, cancelled}` -- so a terminal the service had declared
 * `lost`, `ended`, `completed` or `cancelled` read as LIVE here and was never recognised, while
 * `exited` and `killed` were names the service never sends. A comment claiming a mirror is not one,
 * which is this project's own lesson about prose that nothing checks.
 *
 * Latent when it was found -- no current writer produces those four -- and fixed anyway: the whole
 * value of a mirror is that it holds before the day something starts using a name.
 *
 * `mcp/stdio/tests/the-host-mirrors-the-service-terminal-vocabulary.test.js` in aify-comms now reads
 * BOTH lists and fails if they disagree, because a mirror nobody measures is a comment.
 */
export const TERMINAL_ENDED = Object.freeze([
  "stopped", "failed", "lost", "ended", "completed", "cancelled",
]);

/**
 * How long a process must have been SILENT before an end status is allowed to stop it.
 *
 * Ten minutes, chosen from the two measurements that bracket it: the orphan this rule exists for had
 * been quiet for two hours, and the live worker it must never touch had spoken within the same
 * second. Nothing real sits between them, so the window is set where being wrong is cheap -- an
 * orphan that lingers ten more minutes costs some memory, and a working agent stopped costs the
 * operator a session.
 */
export const ORPHAN_QUIET_MS = 10 * 60 * 1000;


/**
 * What the SERVICE currently believes about one terminal: "live", "ended", "gone" or "unknown".
 *
 * ASKED WITH THE LIVENESS FRAME, which is already the one call whose whole purpose is "is this
 * terminal still mine". It costs one empty POST and it is the same question `touchLiveTerminals`
 * asks on every pass -- so the fact that decides whether a second worker is a duplicate or a
 * REPLACEMENT is derived from the tier that owns it, not guessed here.
 *
 * "unknown" IS ITS OWN ANSWER AND MUST STAY ONE. A 500, a timeout or a service restart is not
 * permission to do anything: no evidence is not a pass. Every caller here treats it as "live",
 * which is the conservative side -- refusing a start is recoverable, taking over a terminal that
 * is actually still serving somebody is not.
 */
export async function terminalStanding(api, terminalId) {
  try {
    const answer = await api.terminalOutput(terminalId, { output: "" });
    const status = String(answer?.terminal?.status || answer?.status || "").toLowerCase();
    if (!status) return "unknown";
    return TERMINAL_ENDED.includes(status) ? "ended" : "live";
  } catch (error) {
    return Number(error?.status) === 404 ? "gone" : "unknown";
  }
}

/**
 * What this host started, by the name the SERVICE calls it.
 *
 * TWO TIERS NAME THE SAME THING DIFFERENTLY, and only one of them can be right for the runner. The
 * service addresses a terminal by ITS id; the runner answers only to the id it returned from
 * `start`. Subscribing with the service's name found no stream, `subscribe` answered `null`
 * silently, and a healthy worker's console stayed empty in the dashboard — measured 2026-09-03.
 *
 * THE MAP LIVES HERE BECAUSE THIS HOST IS THE ONLY THING THAT KNOWS IT. The service cannot supply
 * the runner's id on a control: it has no reason to hold one, and depending on it would make every
 * write and stop contingent on a field an older service does not send. This host started the
 * process, so this host remembers what it started.
 *
 * An UNKNOWN terminal answers "" rather than falling back to the terminal id. The fallback looks
 * harmless and is not: the runner would refuse an id it has never seen, and the action would be
 * reported as failed for the wrong reason — "no such process" instead of "this host never started
 * that terminal", which sends a reader somewhere else entirely.
 */
export function createHandleBook() {
  const handles = new Map();
  //: WHICH AGENT EACH TERMINAL IS FOR, so this host can refuse to run two workers for one agent.
  //: Kept beside the handles rather than derived from a label, because a label is display text and
  //: nothing should make a safety guard depend on how something is shown.
  const agents = new Map();
  //: WHEN EACH TERMINAL LAST PRODUCED OUTPUT, and it is a SAFETY signal, not telemetry.
  //:
  //: A terminal the service calls finished while its process is still writing is a CONTRADICTION,
  //: and the right answer to a contradiction is never to kill. Measured on the operator's host
  //: 2026-09-03: `project-s-coder`'s terminal read `failed` at 06:47:45 while that same second carried a
  //: claude session mid-task. An end-status rule without this veto would have stopped a working
  //: agent, which is the regression that destroyed four sessions earlier the same night.
  //:
  //: THIS HOST IS THE ONLY TIER THAT CAN SEE IT. The service knows what it BELIEVES; only the
  //: process's owner knows whether bytes are still coming out of it.
  const lastOutputAt = new Map();
  //: HOW TO DETACH EACH TERMINAL'S LISTENER. Held so `forget` is a complete teardown rather than a
  //: bookkeeping delete: a forgotten terminal whose listener is still attached goes on POSTing to a
  //: terminal nobody is reading.
  const carriers = new Map();
  //: WHAT EACH TERMINAL'S SCREEN SHOWS (`screen-observer.mjs`), disposed with the terminal.
  const observers = new Map();
  const markers = new Set();
  return {
    remember(terminalId, handle, agentId = "", at = Date.now()) {
      if (!terminalId || !handle) return;
      handles.set(String(terminalId), String(handle));
      if (agentId) agents.set(String(terminalId), String(agentId));
      // Started counts as produced. A worker that has not spoken yet is not evidence of death --
      // it is the shape of every fresh spawn, and of a worker parked at its first prompt.
      lastOutputAt.set(String(terminalId), Number(at) || 0);
    },
    /** Remember how to STOP carrying this terminal, so `forget` can detach its listener.
     *
     *  WITHOUT THIS AN ADOPTION LEAKS THE OLD LISTENER, and the leak is not quiet: the process would
     *  keep reporting into the terminal the service has already ended, on every chunk, for the life
     *  of the host -- and into the new one as well, so the console would double every byte. */
    carriedBy(terminalId, release) {
      if (terminalId && typeof release === "function") carriers.set(String(terminalId), release);
    },
    observedBy(terminalId, observer) { if (terminalId && observer) observers.set(String(terminalId), observer); },
    /** The terminal's current screen observation, or null. Repeated on every liveness frame. */
    activityFor(terminalId) { return observers.get(String(terminalId))?.current() ?? null; },
    /** This terminal just produced output. Called from the stream, so it costs one map write. */
    noteOutput(terminalId, at = Date.now()) {
      if (!terminalId) return;
      if (handles.has(String(terminalId))) lastOutputAt.set(String(terminalId), Number(at) || 0);
    },
    /** Milliseconds since this terminal last produced anything, or Infinity if unknown. */
    quietFor(terminalId, now = Date.now()) {
      const at = lastOutputAt.get(String(terminalId));
      return at ? Math.max(0, (Number(now) || 0) - at) : Infinity;
    },
    /** The terminals this host is running for an agent, other than the one being started. */
    otherTerminalsFor(agentId, exceptTerminalId = "") {
      const wanted = String(agentId || "");
      if (!wanted) return [];
      return [...agents.entries()]
        .filter(([id, owner]) => owner === wanted && id !== String(exceptTerminalId))
        .map(([id]) => id);
    },
    forget(terminalId) {
      const id = String(terminalId);
      const release = carriers.get(id);
      if (release) {
        // ITS OWN CATCH. A disposer that throws must not stop the rest of the teardown, or a
        // terminal stays in the book and is reported alive for ever.
        try { release(); } catch { /* the listener is going away either way */ }
        carriers.delete(id);
      }
      observers.get(id)?.dispose();
      observers.delete(id);
      handles.delete(id);
      agents.delete(id);
      lastOutputAt.delete(id);
    },
    /** An exit marker on its way to the service. Kept until it settles, so a stopping host can wait
     *  for it: the terminal leaves this book the instant its process ends, and a daemon that exits
     *  before the marker lands leaves the service believing the terminal is still attached. */
    noteExitMarker(sending) {
      const settled = Promise.resolve(sending).catch(() => {}).finally(() => markers.delete(settled));
      markers.add(settled);
    },
    /** Resolves once every exit marker noted so far has landed or failed. */
    exitMarkersSettled() { return Promise.all([...markers]); },
    handleFor(terminalId) { return handles.get(String(terminalId)) || ""; },
    /** Every terminal this host is currently running, so their liveness can be reported. */
    terminalIds() { return [...handles.keys()]; },
    get size() { return handles.size; },
  };
}

/**
 * The terminals this host holds a LIVE process for: the handle book intersected with what the runner
 * is running now.
 *
 * ONE PREDICATE FOR BOTH THINGS THIS HOST SAYS ABOUT IT -- the liveness frame per terminal and the
 * heartbeat's `heldTerminals` -- so the two claims cannot disagree. The book alone is not the answer:
 * it forgets a terminal only when an exit listener or a stop tells it to, and a process can leave the
 * runner without either (a shutdown's stops, a listener that never attached). The runner is the only
 * thing that knows what is actually running.
 *
 * A TERMINAL ENTERS BEFORE THE SERVICE IS TOLD IT STARTED: `startTerminal` registers the process in
 * the runner, remembers the handle, and only then reports the control complete. So a heartbeat built
 * after that report was sent always names the terminal.
 */
export function heldTerminalIds(handles, processes) {
  const live = new Set((processes?.list?.() ?? []).map((entry) => String(entry?.id ?? "")));
  return (handles?.terminalIds?.() ?? []).filter((terminalId) => live.has(handles.handleFor(terminalId)));
}

/**
 * The environment a launch runs with: this host's own, minus what the service says a worker must never
 * inherit, with the service's overlay on top.
 *
 * WHY THE REMOVAL. An overlay can set a name but never unset one, and some names do harm by being
 * PRESENT: `CLAUDE_CODE_CHILD_SESSION` marks a process as a child session and turns transcript saving
 * off. This host merged `{...process.env, ...launch.env}` and named neither it nor the role alias, so a
 * host started inside a Claude Code session launched every managed claude with its transcript off --
 * the strip had lived in the environment bridge v0.6.2 deleted. The service names the list
 * (`launch.unsetEnv`); a second copy here would agree with it until one of them changed.
 *
 * IN ANY CASE, because Windows reads `claude_code_child_session` as the same variable.
 */
export function launchEnv(baseEnv = {}, launch = {}) {
  const unset = new Set((Array.isArray(launch?.unsetEnv) ? launch.unsetEnv : [])
    .filter((name) => typeof name === "string" && name)
    .map((name) => name.toUpperCase()));
  const kept = Object.fromEntries(Object.entries(baseEnv || {}).filter(([name]) => !unset.has(name.toUpperCase())));
  return { ...kept, ...(launch?.env && typeof launch.env === "object" ? launch.env : {}) };
}

/**
 * One control, carried out and reported.
 *
 * SEPARATE FROM THE LOOP so a single control can be driven in a test without a queue, a clock or a
 * service. The loop below is then only ordering and error containment.
 *
 * @returns {{outcome: string, controlId?: string, detail?: string}}
 */
export async function runOneControl({
  control, api, processes, cwdRoots = [], windows = false, log = () => {},
  // THE ORDERED OUTPUT SENDER, threaded through rather than made here: one per HOST, so a
  // terminal's chunks stay in order across control passes (Round 8 M3). Defaulted because this
  // function is called directly by its own tests.
  sender = createOutputSender({
    post: (id, body) => api.terminalOutput(id, body), log, status: TERMINAL_ATTACHED,
  }),
  withinRoots,
  buildSpec,
  resolveCandidates,
  handles,
  baseEnv = process.env,
}) {
  const controlId = String(control?.id || "").trim();
  const terminalId = String(control?.terminalId || "").trim();
  if (!controlId) return { outcome: "ignored", detail: "control carried no id" };
  if (!terminalId) {
    await report(api, controlId, CONTROL_FAILED, "control names no terminal");
    return { outcome: "failed", controlId, detail: "control names no terminal" };
  }

  const action = String(control?.action || "").trim();
  // NAMED ONCE, so every action that addresses the process reads the same value and a terminal this
  // host never started is refused with THAT reason rather than with the runner's "no such process".
  const requireHandle = () => {
    const handle = handles.handleFor(terminalId);
    if (!handle) {
      throw new Error(
        `this environment has no process for terminal "${terminalId}" — it was started elsewhere, `
        + "or this daemon has restarted since",
      );
    }
    return handle;
  };
  try {
    if (action === "start") {
      return await startTerminal({
        api, processes, control, controlId, terminalId, cwdRoots, windows, log, withinRoots,
        buildSpec, resolveCandidates, handles, baseEnv, sender,
      });
    }
    if (action === "input") {
      // Raw passthrough: the caller owns newline semantics. Interpreting them here would make this
      // host a participant in a conversation it is only carrying.
      // BY THE RUNNER'S HANDLE, which the service returns to us on the control. Addressing the
      // runner by terminal id is what left every started terminal unsubscribed and silent.
      const written = processes.write(requireHandle(), String(control.body ?? ""), viewerOfControl(control));
      const writeRefusal = refusalFrom(written);
      if (writeRefusal) {
        await report(api, controlId, CONTROL_FAILED, writeRefusal);
        return { outcome: "refused", controlId, detail: writeRefusal };
      }
      await report(api, controlId, CONTROL_COMPLETED, "", TERMINAL_ATTACHED);
      return { outcome: "completed", controlId };
    }
    if (action === "resize") {
      const resized = processes.resize(
        requireHandle(), Number(control.cols) || 0, Number(control.rows) || 0, viewerOfControl(control));
      const resizeRefusal = refusalFrom(resized);
      if (resizeRefusal) {
        // THE SERVICE RECORDS THE REQUESTED GEOMETRY ON A COMPLETED RESIZE, so reporting one
        // here for a refusal stores a width nothing accepted -- and `Runner.resize`'s own
        // comment says why that is worse than an error: the console reflows a screen the
        // process is still painting at the old size.
        await report(api, controlId, CONTROL_FAILED, resizeRefusal);
        return { outcome: "refused", controlId, detail: resizeRefusal };
      }
      await report(api, controlId, CONTROL_COMPLETED, "", TERMINAL_ATTACHED);
      return { outcome: "completed", controlId };
    }
    if (action === "stop") {
      // `stop` takes OPTIONS, not a reason string: passing one silently became a
      // `phase` callback that was never a function, and the terminal would not stop.
      const stopping = requireHandle();
      await processes.stop(stopping);
      handles.forget(terminalId);
      await report(api, controlId, CONTROL_COMPLETED, "", TERMINAL_STOPPED);
      return { outcome: "completed", controlId };
    }
    // NAMED, not ignored. An action this host does not implement is a control the service is
    // waiting on, and silently dropping it is indistinguishable from being slow.
    const detail = `unsupported terminal control action "${action}"`;
    await report(api, controlId, CONTROL_FAILED, detail);
    return { outcome: "failed", controlId, detail };
  } catch (error) {
    const detail = String(error?.message || error);
    // `.catch` on the report: if the service cannot be told, the loop must still continue to the
    // next control. Failing to report is not a reason to stop running things.
    await report(api, controlId, CONTROL_FAILED, detail).catch(() => {});
    log(`terminal control ${controlId} failed: ${detail}`);
    return { outcome: "failed", controlId, detail };
  }
}

async function startTerminal({
  api, processes, control, controlId, terminalId, cwdRoots, windows, log, withinRoots,
  buildSpec, resolveCandidates, handles, baseEnv,
  // Threaded from the pass so every terminal on this host shares ONE ordered sender.
  sender,
}) {
  const answer = await api.launch(terminalId);
  const launch = answer?.launch || {};
  const argv = Array.isArray(launch.argv) ? launch.argv.filter((part) => typeof part === "string") : [];
  const cwd = String(launch.cwd || "");

  // THE RISKIEST STEP IN THE WHOLE PASS, and the reason it is checked here rather than trusted from
  // the wire: this is what stops a service launching a process anywhere on this machine. It is
  // answered against the roots THIS environment advertised.
  if (!withinRoots(cwd, cwdRoots, { windows })) {
    const detail = `Workspace "${cwd}" is outside this environment's advertised roots`;
    await report(api, controlId, CONTROL_FAILED, detail);
    log(`refused terminal ${terminalId}: ${detail}`);
    return { outcome: "refused", controlId, detail };
  }

  // AN EMPTY ARGV IS A REAL ANSWER meaning "not ours to run" — an operator-supplied command has no
  // structural form, and splitting a human's shell string is the quoting bug this design avoids.
  // Refusing names it; starting something invented from the string would be worse than not starting.
  if (argv.length === 0) {
    const detail = `Terminal "${terminalId}" carries no argv, only a command string, so this host `
      + "cannot run it without splitting a shell string";
    await report(api, controlId, CONTROL_FAILED, detail);
    return { outcome: "refused", controlId, detail };
  }

  // THE SERVICE NAMES A PROGRAM; THIS HOST FINDS THE FILE. It cannot know where this machine keeps
  // `claude-aify`, or that on Windows the name resolves to a `.cmd` shim that carries no marker and
  // the allowlist correctly refuses. Every candidate is tried through the SAME spec builder the HTTP
  // endpoint uses, so the allowlist stays the single authority on what may run here — a second
  // marker test in this path would be a copy of it that agreed until one was corrected.
  const candidates = resolveCandidates(argv[0]);
  if (candidates.length === 0) {
    const detail = `"${argv[0]}" does not resolve to a file on this host`;
    await report(api, controlId, CONTROL_FAILED, detail);
    return { outcome: "refused", controlId, detail };
  }
  // THE SERVICE'S OVERLAY OVER THIS MACHINE'S OWN ENVIRONMENT, in that order. The service sends only
  // the aify-owned variables — it must never send a process environment, which would carry whatever
  // the sender happened to hold — and this host supplies the rest. Merging the other way round would
  // let an inherited value win over a value the spawn chose, which is the bug class the overlay was
  // written to close.
  const env = launchEnv(baseEnv, launch);
  let built = null;
  const rejected = [];
  for (const candidate of candidates) {
    const attempt = buildSpec({
      service: "aify-comms",
      launcher: candidate,
      args: argv.slice(1),
      cwd,
      env,
      label: String(launch.agentId || terminalId),
    });
    if (!attempt.error) { built = attempt; break; }
    rejected.push(`${candidate}: ${attempt.error.detail}`);
  }
  if (!built) {
    // NAMES EVERY FILE IT LOOKED AT. "The agent did not start" is what this used to be, minutes
    // later, with each candidate's own reason discarded — and the reasons differ: "cannot read"
    // and "refused by the allowlist" send an operator to two different places.
    const detail = `no launcher for "${argv[0]}" could be run — ${rejected.join("; ")}`;
    await report(api, controlId, CONTROL_FAILED, detail);
    log(`refused terminal ${terminalId}: ${detail}`);
    return { outcome: "refused", controlId, detail };
  }

  // ONE WORKER PER AGENT — AND THE LIVE ONE WINS.
  //
  // THIS REFUSES. An earlier version REPLACED, and that was the wrong way round: it destroyed four
  // working sessions on the operator's fleet within ten minutes on 2026-09-03, including a lead
  // mid-design-note. The sequence was: a message arrives for a lane whose claude is idle at its own
  // prompt, the service concludes there is no worker and asks for a new terminal, this host stopped
  // the RUNNING one to honour the request, and the replacement then parked on a first-run dialog.
  // The lane's context was gone. Before the rule existed both ran, which was bad; with it, the
  // working one died, which is worse.
  //
  // THE ASYMMETRY IS THE WHOLE POINT. Refusing a start is recoverable -- the service is told, and
  // can stop the old worker explicitly and ask again. Killing a live session is not: its context is
  // unrecoverable, and no later correctness makes it come back. When one side of a decision is
  // reversible and the other is not, a host that cannot tell which side is right must take the
  // reversible one.
  //
  // A RESTART STILL WORKS, and this does not block it. A real restart stops the worker first -- an
  // explicit stop control, or the process exiting -- and either way this host has forgotten the
  // terminal by the time the start arrives. What is refused is only "start a second worker for an
  // agent that already has a live one", which no correct caller asks for.
  const live = handles.otherTerminalsFor(launch.agentId, terminalId);
  if (live.length) {
    const previous = live[0];
    const standing = await terminalStanding(api, previous);

    // ADOPTION, and it is the difference between a recoverable state and a wedged one.
    //
    // THE DEADLOCK IT ENDS, measured on the operator's fleet 2026-09-03. `project-s-coder` was a running
    // claude worker whose terminal the service had written off. Its own output could never restore
    // that terminal -- ended does not go back to active, by design -- so the agent was unreachable;
    // and every restart asked this host for a second worker, which it correctly refused, so the
    // agent was also unrestartable. Two rules, each right, producing a state neither could leave.
    //
    // The refusal always carried the answer: it names the terminal and the process. If the service
    // has GIVEN UP on that terminal, a start control is not a request for a second worker at all --
    // it is a request for somewhere to put the one that exists. So the process is re-pointed at the
    // new terminal instead of being duplicated or killed, and the session survives. The runner
    // replays its recent buffer to a new subscriber, so the console is populated rather than blank.
    //
    // ONLY WHEN THE SERVICE HAS GIVEN UP. "live" and "unknown" both refuse: an outage is not
    // permission to move a terminal somebody may still be watching, and refusing is the reversible
    // mistake.
    if (standing === "ended" || standing === "gone") {
      const handle = handles.handleFor(previous);
      // FORGOTTEN FIRST, which also releases the old carrier -- otherwise this process would report
      // into a terminal the service has ended, for ever, and the new one as well.
      handles.forget(previous);
      handles.remember(terminalId, handle, String(launch.agentId || ""));
      const adopted = carryTerminal({ processes, api, handles, log, terminalId, handle, sender, runtime: launch.runtime });
      if (!adopted) {
        const detail = `could not re-point the running worker ${handle} at terminal ${terminalId}: `
          + "the runner does not know that process any more";
        handles.forget(terminalId);
        await report(api, controlId, CONTROL_FAILED, detail);
        log(`terminal ${terminalId}: ${detail}`);
        return { outcome: "failed", controlId, detail };
      }
      handles.carriedBy(terminalId, adopted);
      await report(api, controlId, CONTROL_COMPLETED, "", TERMINAL_ATTACHED, {
        handle,
        processId: pidFor(processes, handle),
      });
      log(
        `adopted the running worker for "${launch.agentId}" onto terminal ${terminalId}: `
        + `${previous} is ${standing} as far as the service is concerned, so this is a replacement `
        + "terminal for the process that exists, not a second worker",
      );
      return { outcome: "adopted", controlId, terminalId, from: previous };
    }

    const detail =
      `this host is already running a worker for "${launch.agentId}" on terminal ${previous} `
      + `(process ${handles.handleFor(previous)}), and the service still reports that terminal `
      + `${standing === "unknown" ? "unreadable" : standing}. Refusing to start a second one: `
      + "stopping the live session would lose its context, and that cannot be undone. Stop it "
      + "explicitly and ask again if a replacement is really wanted.";
    await report(api, controlId, CONTROL_FAILED, detail);
    log(`refused a second worker for "${launch.agentId}": ${previous} is ${standing}`);
    return { outcome: "refused", controlId, detail };
  }

  const started = await processes.start({
    ...built.spec,
    id: terminalId,
    cols: Number(control.cols) || Number(launch.cols) || 0,
    rows: Number(control.rows) || Number(launch.rows) || 0,
    // The operator's per-agent choice in aify-comms. Only an explicit false hides the space: an
    // older service that does not send the field keeps today's behaviour.
    space: launch.herdrSpace !== false,
  });

  // AND THEN LISTEN TO IT, which is the half that turned a working fleet into a duplicated one.
  //
  // MEASURED 2026-09-03: fourteen workers ran perfectly and the service received not one byte from
  // any of them, so its reconciler correctly called each terminal a dead ghost, marked it stopped,
  // and issued a NEW start control. This host obeyed and started a second process beside the first,
  // which nothing then stopped. Two `project-s-lead`s, two `project-s-coder`s — and the agent ids were unique the
  // whole time. What duplicated was the process, because starting one and saying nothing about it
  // afterwards is indistinguishable from never starting it.
  //
  // SUBSCRIBED BEFORE THE CONTROL IS REPORTED COMPLETE, so there is no window in which the service
  // believes a terminal is attached and nothing is carrying its output.
  const handle = String(started?.id ?? "");
  // REMEMBERED BEFORE THE SUBSCRIPTION, so a control arriving in the same tick can address it.
  handles.remember(terminalId, handle, String(launch.agentId || ""));
  // SUBSCRIBED BY THE ID THE RUNNER RETURNED, not by the terminal id. The runner keys its streams by
  // its OWN process id (`<instance>-p1`); `spec.id` is not that key. Subscribing with the terminal id
  // found no stream and `subscribe` answered `null` — SILENTLY — so nothing was carried and the
  // dashboard console for a healthy worker stayed empty. Measured 2026-09-03, and it is the second
  // time this exact gap has produced a duplicated fleet: the service hears nothing, reconciles the
  // terminal as dead, and asks for another worker.
  const carried = carryTerminal({ processes, api, handles, log, terminalId, handle, sender, runtime: launch.runtime });

  // A SUBSCRIPTION THAT ATTACHED TO NOTHING IS A FAILURE, not a detail. `subscribe` returns null for
  // an id it does not know, and taking that as success is exactly how the empty console shipped: the
  // control reported `attached`, the service believed it, and no byte ever arrived. Reported as a
  // failed control so the service can act, rather than waiting three minutes to conclude it itself.
  if (!carried) {
    const detail = `started ${handle} but could not subscribe to its output, so nothing would carry `
      + "this terminal and the service would reconcile it as dead";
    await report(api, controlId, CONTROL_FAILED, detail);
    log(`terminal ${terminalId}: ${detail}`);
    return { outcome: "failed", controlId, detail };
  }
  // REGISTERED SO A LATER ADOPTION CAN DETACH IT. Without this the release map is empty for every
  // terminal this host STARTED -- which is all of them -- and an adoption would leave the old
  // listener attached, doubling every byte and reporting into a terminal the service has ended.
  handles.carriedBy(terminalId, carried);

  await report(api, controlId, CONTROL_COMPLETED, "", TERMINAL_ATTACHED, {
    // THE HOST'S OWN HANDLE AND PID. Without the handle the service knows a terminal is running and
    // has no way to write to it or stop it; without the pid nothing can match this terminal against
    // a process actually alive on this machine.
    handle: String(started?.id ?? ""),
    processId: started?.pid != null ? String(started.pid) : "",
    // AND THE SIZE THE PTY ACTUALLY OPENED AT, for the same reason as the pid beside it: it is a
    // fact only this tier can know. The service asks for a start WITHOUT a size -- every start
    // control on a live host carries `cols: 0` -- so without this the terminal has no recorded
    // width until somebody opens its console and a resize round-trips. Until then a snapshot has
    // to GUESS the width from drawn cells, and a screen rendered at a width it was not drawn at
    // re-wraps every line. That is the "scrambled console" complaint.
    //
    // Sent only when positive. A piped process has no terminal and therefore no size, and a zero
    // recorded as a width is worse than no width at all -- it denies the reader its own fallback.
    ...(Number(started?.cols) > 0 ? { cols: Number(started.cols) } : {}),
    ...(Number(started?.rows) > 0 ? { rows: Number(started.rows) } : {}),
  });
  log(`started terminal ${terminalId} for "${launch.agentId || "(no agent)"}" as ${handle}`);
  return { outcome: "started", controlId, terminalId };
}


/**
 * Carry one process's output and exit to one terminal, and answer with how to stop carrying it.
 *
 * ONE BODY FOR TWO CALLERS. A start subscribes a process it has just created; an ADOPTION subscribes
 * a process that is already running to a DIFFERENT terminal, because the service gave up on the one
 * it was under. Writing the listener twice is how the two drift -- and the drift would be silent,
 * since a console that carries nothing looks exactly like a worker with nothing to say.
 *
 * Returns the runner's unsubscribe function, or NULL when the id names no stream. A caller must not
 * take null for success: `subscribe` answers it silently, and reporting a terminal attached with
 * nothing behind it is how an empty console shipped once already.
 */
function carryTerminal({ processes, api, handles, log, terminalId, handle, sender, runtime }) {
  // THE SENDER IS INJECTED, like everything else here, and it is what makes output ORDERED.
  // Until 2026-09-04 each chunk fired its own POST; the service assigns `output_seq` in ARRIVAL
  // order and its own comment says concurrent POSTs scramble the console (Round 8 M3).
  let observer = null;
  const release = processes.subscribe(
    handle,
    (chunk) => {
      observer?.noteOutput(chunk);
      // NOTED BEFORE IT IS SENT, and deliberately: this is the veto that stops the end-status
      // rule from killing a working agent, so it must not depend on the POST succeeding. The
      // process spoke -- that is the fact -- whether the service was reachable to hear it.
      handles.noteOutput(terminalId);
      // Returns immediately: a pty listener may not be made to wait, so the sender queues and
      // coalesces. Failures are reported inside it -- there is nobody above a listener to hand
      // an error to.
      sender.send(terminalId, chunk);
    },
    (code, signal) => {
      // FORGOTTEN ON EXIT, not only on an explicit stop. Without this the liveness report keeps
      // insisting a dead worker is running -- a ghost console nothing else in the system can
      // contradict, which is strictly worse than the reaping this host is trying to prevent.
      // Its own test caught it: a natural exit left the terminal in the book for ever.
      handles.forget(terminalId);
      // HOW IT ENDED, not merely THAT it did. An exit code alone cannot tell a crash from a kill on
      // Windows, where an externally terminated process and a program returning 1 are the same
      // number — so the signal travels as its own field, and an ABSENT field means nobody said
      // rather than zero. A clean exit is code 0 and the most common value there is, which is why
      // this tests the type rather than truthiness.
      const body = { status: TERMINAL_STOPPED, output: `${String.fromCharCode(10)}[terminal exited]${String.fromCharCode(10)}` };
      if (typeof code === "number" && Number.isFinite(code)) body.exitCode = code;
      const named = signal == null ? "" : String(signal).trim();
      if (named) body.exitSignal = named;
      // AFTER THE OUTPUT IT FOLLOWS. This marker carries a status and an exit code, which the
      // ordered sender's `send` cannot express, so it goes out through `api.terminalOutput`
      // directly -- and posted the instant the process ended it OVERTOOK whatever the sender still
      // held. The console then showed `[terminal exited]` and after it the last thing the worker
      // said, which is precisely the screen an operator opens a dead console to read. Reported by
      // review 2026-09-08 as an ordering defect; the tail itself was never lost.
      //
      // BOUNDED, and a service that has stopped answering does not hold the marker for ever -- the
      // wait says whether it actually drained, and a marker sent anyway says so in the log rather
      // than presenting an order it does not have.
      //
      // `sender.forget` MOVED IN HERE WITH IT. Dropping the queue before the wait would make the
      // wait meaningless, and dropping it after means the tail is released once it has gone rather
      // than while it is still going.
      // SAYING SOMETHING MUST NOT BE ABLE TO STOP DOING IT, and the first version of this could.
      //
      // `log` is the CALLER'S function. The warning below sat BEFORE the release and the marker
      // POST, so a logger that throws aborted both -- no release, no exit marker -- and the `.catch`
      // then called the SAME logger and turned it into an unhandled rejection in the daemon. Review
      // drove it with a logger that starts failing after the listener attaches: FIRST, FINAL-TAIL,
      // and no marker at all.
      //
      // This is the same defect `output-sender.mjs` already carries a fix for, written in a
      // different file a few hours later. A diagnostic is contained where it is CALLED, and a
      // wrapper that only guards the happy path is not containment.
      const announce = (message) => {
        try {
          log(message);
        } catch {
          // Deliberately silent: the only thing left to report it with is the thing that failed.
        }
      };
      const marker = (async () => {
        const settled = await sender.drained(terminalId);
        if (!settled) {
          announce(`terminal ${terminalId}: the exit marker is being sent before the queued output `
            + "finished draining, so the console may show it out of order");
        }
        sender.forget(terminalId);
        await api.terminalOutput(terminalId, body);
      })().catch((error) => announce(`terminal ${terminalId} exit not delivered: `
        + `${error?.message || error}`));
      // NOTED so a stopping host waits for it rather than exiting over it.
      handles.noteExitMarker?.(marker);
    },
  );
  // A TRANSITION IS A LIVENESS FRAME CARRYING THE OBSERVATION, sent the moment it is seen rather
  // than at the next pass. No status, like every liveness frame; the answer is the next pass's job.
  observer = release && observeScreen({
    runtime, log, read: () => processes.screenText?.(handle) ?? null,
    report: (activity) => api.terminalOutput(terminalId, { output: "", activity }),
  });
  if (observer) { handles.observedBy?.(terminalId, observer); observer.noteOutput(""); }
  return release;
}


/**
 * The OS pid behind a runner handle, or "" when nothing can say.
 *
 * A START knows the pid because it just created the process. An ADOPTION does not -- it is
 * re-pointing a process started minutes ago -- and the service needs it: without a pid nothing can
 * match this terminal against a process actually alive on this machine, which is the whole basis of
 * `aify-comms doctor`'s `env-processes` check. Asked of the runner's own listing rather than
 * remembered, because a pid stored at start time is a value that can go stale while the map holds it.
 */
function pidFor(processes, handle) {
  try {
    const found = (processes.list?.() || []).find((p) => String(p?.id ?? "") === String(handle));
    return found?.pid != null ? String(found.pid) : "";
  } catch {
    return "";
  }
}

/**
 * Tell the service what happened to one control, and NEVER throw doing it.
 *
 * R9-H2, external review 2026-09-05. This is the same defect as Round 8 H2 in the claim loop,
 * surviving in the loop beside it. `api.reportControl` throws on any non-2xx -- a 409 when the
 * operator cancels between acting and reporting, a 404 on a terminal the service has since
 * dropped, a transport blip during a restart. Of the fifteen call sites here, exactly ONE had a
 * `.catch`. From any of the other fourteen the throw escaped `runOneControl`, escaped the pass,
 * escaped `controlForever` -- which had no catch -- and landed in a one-shot `.catch` that logged
 * "terminal control loop stopped". The host then ran no further terminal for the life of the
 * process, invisibly: the heartbeat is a separate loop, so `bridgeLastSeen` stayed fresh and every
 * instrument read healthy.
 *
 * GUARDED HERE, NOT AT THE CALLERS. Fourteen hand-written `.catch`es is a guarantee that lasts
 * until the fifteenth call site is added without one -- which is how this file got here. The
 * reasoning is `claim.mjs`'s `reportOrLog`, word for word: a service that is down or refusing us
 * is not an error this host can act on, and the control has already been carried out either way.
 *
 * Returns whether the report landed, so a caller that wants to know can ask.
 */
async function report(api, controlId, status, error = "", terminalStatus = "", extra = {}) {
  const patch = { status, ...extra };
  if (terminalStatus) patch.terminalStatus = terminalStatus;
  if (error) patch.error = error;
  try {
    await api.reportControl(controlId, patch);
    return true;
  } catch (failure) {
    reportFailureLog(`could not report control ${controlId} as ${status}: ${failure?.message || failure}`);
    return false;
  }
}

/**
 * Where a failed report is written. Module-scope because `report` is a module-level helper with no
 * access to a pass's `log`, and a failure nobody can see is the half of R9-H2 that would remain.
 */
let reportFailureLog = () => {};

/** Point the failure log at this pass's logger. Called by `runTerminalControlPass`. */
export function setControlReportLog(log) {
  reportFailureLog = typeof log === "function" ? log : (() => {});
}

/**
 * One pass: ask for controls, carry each out, report each.
 *
 * ONE BAD CONTROL DOES NOT STOP THE REST. The bridge learned this the hard way in a different loop —
 * a single broken item hid every item behind it — so each control is contained and the pass reports
 * a summary rather than throwing.
 *
 * @returns {{outcome: string, handled?: number, detail?: string}} `idle` means the service had
 *   nothing, which is the usual case.
 */
export async function runTerminalControlPass({
  api, processes, environmentId, cwdRoots = [], windows = false, log = () => {},
  withinRoots,
  buildSpec,
  resolveCandidates,
  handles,
  baseEnv = process.env,
  // INJECTED so the orphan rule's timing can be driven by a test rather than waited out. A ten
  // minute window nothing can move is a ten minute test, which is a test nobody runs.
  now = Date.now,
  quietMs = ORPHAN_QUIET_MS,
  // ONE SENDER FOR THE HOST, passed in by the plugin: ordering must hold ACROSS passes, and a
  // sender created per pass would order within one and interleave between them. Defaulted so
  // this function stays callable on its own, which its tests do.
  sender = createOutputSender({
    post: (id, body) => api.terminalOutput(id, body), log, status: TERMINAL_ATTACHED,
  }),
  // Asked per control: a reason when this plugin is being detached and must start nothing (P0 C8).
  refuseStarts = () => "",
}) {
  // A FAILED REPORT IS NOW LOGGED RATHER THAN THROWN, and this is where it learns where to write.
  // Without it R9-H2 would be half fixed: the loop would survive and nobody would know why a
  // control never settled.
  setControlReportLog(log);
  let claimed;
  try {
    claimed = await api.claimControls({ environmentId });
  } catch (error) {
    // A service that is down or refusing us is not something this host can act on, and must not
    // stop the next pass from trying. Reported, never thrown.
    return { outcome: "unreachable", detail: String(error?.message || error) };
  }
  // SAY THAT WHAT WE STARTED IS STILL ALIVE, every pass, whether or not there is work.
  //
  // A WORKER THAT IS QUIET IS NOT A WORKER THAT IS DEAD, and the service cannot tell the difference
  // on its own. Its reconciler reaps a managed console when all three of its signals are absent --
  // no claimer sidecar, no wrapper child, no output in 90 seconds -- and for a worker parked at its
  // first-run prompt all three are absent while the process is perfectly alive. Measured 2026-09-03:
  // the console attached, carried the prompt, went quiet, and was declared a dead ghost two minutes
  // later; `comms_console_input` then refused to send the Enter that would have freed it, because
  // the terminal was "not live". The reconciler was not wrong -- nothing had told it.
  //
  // THIS HOST IS THE ONLY THING THAT KNOWS. It holds the process. So it says so, using the mechanism
  // that already exists: an empty output frame bumps `updated_at` and appends nothing -- no event,
  // no screen feed, both guarded on a non-empty chunk. And it carries NO status, so it can never
  // resurrect a terminal the service has deliberately stopped.
  await touchLiveTerminals({ api, processes, handles, log, now, quietMs });

  const controls = Array.isArray(claimed?.controls) ? claimed.controls : [];
  if (controls.length === 0) return { outcome: "idle", handled: 0 };

  let failed = 0;
  for (const control of controls) {
    const refusal = String(control?.action || "").trim() === "start" ? refuseStarts() : "";
    const result = refusal
      ? await report(api, String(control?.id || ""), CONTROL_FAILED, refusal).then(() => ({ outcome: "refused" }))
      : await runOneControl({
        control, api, processes, cwdRoots, windows, log, withinRoots, buildSpec, resolveCandidates,
        handles, baseEnv, sender,
      });
    if (result.outcome === "failed" || result.outcome === "refused") failed += 1;
  }
  return { outcome: failed ? "partial" : "handled", handled: controls.length, failed };
}

/**
 * Report that every terminal this host started is still running.
 *
 * ONE SMALL POST PER TERMINAL PER PASS. The pass is gated by a long-poll, so this is at most every
 * `CLAIM_WAIT_MS` -- comfortably inside the service's 90-second reap window, and cheap enough that
 * fourteen workers cost fourteen empty frames a minute.
 *
 * FAILURES ARE LOGGED, NEVER THROWN. A liveness report that could take down the control loop would
 * trade a reaped console for a host that stops running anything at all.
 */
async function touchLiveTerminals({ api, processes, handles, log, now = Date.now, quietMs = ORPHAN_QUIET_MS }) {
  // ONLY WHAT THIS HOST STILL RUNS. A frame for a terminal whose process is gone is the ghost console
  // `AN EXITED TERMINAL IS NOT REPORTED ALIVE` exists to prevent, reached through a process that left
  // the runner without an exit listener firing.
  for (const terminalId of heldTerminalIds(handles, processes)) {
    try {
      // NO `status`. The service only transitions status when one is sent, so an empty frame cannot
      // reopen a terminal an operator or a reconciler deliberately closed.
      const activity = handles.activityFor?.(terminalId);
      const answer = await api.terminalOutput(terminalId, activity ? { output: "", activity } : { output: "" });

      // AN END STATUS IS THE SECOND ANSWER, and it is the one the 404 rule below could not give.
      //
      // A 404 means the row is GONE. This means the row is THERE and the service considers the
      // terminal over -- `comms_remove_agent` issuing a stop before the cascade, a reconciler
      // declaring the console dead, an operator stopping it from the dashboard. Every one of those
      // leaves a process nothing can address, and the reconcile written for the first case walked
      // straight past all of them: measured on the operator's host, a worker had been running for
      // two hours against a terminal that read `stopped`, through hundreds of these passes.
      //
      // THE SERVICE'S JUDGEMENT, NOT THIS HOST'S. It is asked, not inferred from quiet -- quiet is
      // what a worker between turns looks like, and killing on quiet is how four working sessions
      // were destroyed earlier the same night. A state the service does not call ended is left
      // alone.
      const reported = String(answer?.terminal?.status || answer?.status || "").toLowerCase();
      if (reported && TERMINAL_ENDED.includes(reported)) {
        // THE VETO, AND IT IS THE MOST IMPORTANT LINE IN THIS FUNCTION. A terminal the service
        // calls finished while its process is still writing is a CONTRADICTION, not an orphan --
        // and the answer to a contradiction is to say so, never to kill.
        //
        // MEASURED, and it would have cost the operator an agent. `project-s-coder`'s terminal read
        // `failed` at 06:47:45 on 2026-09-03 while that same second carried a claude session
        // mid-task; the rule above, alone, would have stopped it on the next pass. That is the
        // regression that destroyed four working sessions earlier the same night, arriving by a
        // different route: "refusing is recoverable, killing a live session is not."
        //
        // THE WINDOW IS GENEROUS ON PURPOSE. A worker between turns is quiet for minutes, and the
        // orphan this rule exists for had been quiet for two hours. Anything in between is left
        // alone and reported, which is the safe direction to be wrong in.
        const quiet = handles.quietFor(terminalId, now());
        if (quiet < quietMs) {
          log(
            `terminal ${terminalId} is reported ${reported} by the service but produced output `
            + `${Math.round(quiet / 1000)}s ago -- leaving it alone. Something upstream is wrong: `
            + "a live worker is unaddressable while its console says it ended.",
          );
          continue;
        }
        log(
          `stopping the worker for terminal ${terminalId}: the service reports it ${reported} and `
          + `it has produced nothing for ${Math.round(quiet / 1000)}s, so nothing can address this `
          + "process any more",
        );
        await stopOrphan({ processes, handles, terminalId, log });
        continue;
      }
    } catch (error) {
      // A 404 IS AN ANSWER, NOT AN OUTAGE, and acting on it is what stops this host outliving the
      // work it was given.
      //
      // THE RACE IT CLOSES, measured 2026-09-03. `comms_remove_agent` does the right thing: it
      // issues a stop control for the agent's terminals BEFORE tombstoning. But deleting the agent
      // cascades agents -> sessions -> terminals -> terminal_controls, so the control is deleted
      // milliseconds later -- long before any host polling for work could claim it. It only ever
      // worked because the bridge was in-process and won that race. A live worker was left running
      // that nothing could address, because its agent id no longer existed.
      //
      // STATE, NOT AN EVENT. This repo's own rule: cleanup that must hold on ALL paths keys on the
      // state, because an event can be lost -- and this one is deleted by design. "I am holding a
      // process for a terminal the service does not have" is a state, and it covers every route to
      // it: remove, cascade, a database restored from backup, an operator deleting a row.
      //
      // It costs nothing extra: the liveness report is already asking, so it is a probe as well as
      // a statement.
      if (Number(error?.status) === 404) {
        // THE SAME VETO AS THE END-STATUS ROUTE, and it was missing here until 2026-09-04 (external
        // review, Round 8 H3). This branch went straight to `stopOrphan`, so a service answering 404
        // for ANY reason killed every live session on this host in one pass.
        //
        // The list above names "a database restored from backup" as an intended route, and that is
        // precisely the case where a 404 is not evidence the work is over: the rows are gone and the
        // processes are still mid-task. A proxy or gateway answering 404 does the same thing. A
        // coding agent's context does not survive it.
        //
        // A PROCESS STILL WRITING IS LIVE, whatever the service says about its row -- exactly the
        // contradiction the end-status veto exists for, reached by the other door. And if the row is
        // genuinely gone for good, the worker falls quiet on its own and the next pass reaps it, so
        // this costs one window and never the outcome.
        const quiet = handles.quietFor(terminalId, now());
        if (quiet < quietMs) {
          log(
            `terminal ${terminalId} is GONE from the service (404) but produced output `
            + `${Math.round(quiet / 1000)}s ago -- leaving it alone. Something upstream is wrong: `
            + "a live worker is unaddressable because its terminal row no longer exists.",
          );
          continue;
        }
        log(
          `stopping the worker for terminal ${terminalId}: the service no longer has that terminal `
          + `and it has produced nothing for ${Math.round(quiet / 1000)}s, so nothing can address `
          + "this process any more",
        );
        await stopOrphan({ processes, handles, terminalId, log });
        continue;
      }
      log(`could not report terminal ${terminalId} alive: ${error?.message || error}`);
    }
  }
}

/**
 * Stop the worker behind an orphaned terminal and forget it, whatever answered.
 *
 * ONE BODY FOR BOTH ANSWERS -- the row is gone, or the row says the terminal is over. They are the
 * same conclusion reached two ways, and writing the teardown twice is how one of them ends up
 * forgetting the handle and the other not.
 *
 * NEVER THROWS. This runs inside the control pass; a failure to stop one orphan must not cost the
 * host every control after it.
 */
async function stopOrphan({ processes, handles, terminalId, log }) {
  const handle = handles.handleFor(terminalId);
  try {
    if (handle) await processes.stop(handle);
  } catch (stopError) {
    log(`could not stop the orphaned worker for ${terminalId}: ${stopError?.message || stopError}`);
  }
  // FORGOTTEN EVEN IF THE STOP FAILED. Keeping it would retry the same stop on every pass for the
  // life of the host; the process is reported by `aify-env doctor`'s process listing either way.
  handles.forget(terminalId);
}
