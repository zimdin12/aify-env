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

const CONTROL_COMPLETED = "completed";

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
import { reportsTo } from "./control-reports.mjs";
import { createOutputSender } from "./output-sender.mjs";
import { awaitLauncherReady, startExitFailure } from '../../launcher-exit.mjs';
// Pure too: evaluation is handed `read` and `report`, and holds nothing but its own timers.
import { screenActivitySender } from "./screen-activity.mjs";
// Which viewer a control speaks for: the dashboard only when the dashboard sent it.
import { viewerOfControl } from "./control-viewer.mjs";
import { REFUSAL } from "../../guarded-input.mjs";
import { composeRemoteLaunch, outsideRootsDetail, prepareRemoteSpec } from "../../worker-launch.mjs";
export { launchEnv, outsideRootsDetail, preparedEnv } from "../../worker-launch.mjs";
import { rootsNow } from "../../workspace-roots.mjs";
// The handle book lives in its own module; re-exported here for this file's existing importers.
import { createHandleBook, heldTerminalIds } from "./handle-book.mjs";
export { createHandleBook, heldTerminalIds };

const TERMINAL_ATTACHED = "attached";
const TERMINAL_STOPPED = "stopped";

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
  // C7: `(launch, produce) => {refused}|{produced}`, which runs `produce` only while the launch's
  // definition holds, and holds it until `produce` returns (null: nothing is checked).
  admitStart = null,
  // What other plugins add to a defined worker's env (spawn-env.mjs): `() => [contributor]`, and the store reading
  // `(launch) => {agent}|{refused}` they are asked about. None by default.
  spawnEnv = () => [],
  definitionFor = null,
  // The dialogs this host answers on a carried terminal's screen (screen-answers.mjs); none by default.
  answers = null, signal, onWait,
}) {
  const controlId = String(control?.id || "").trim();
  const terminalId = String(control?.terminalId || "").trim();
  if (!controlId) return { outcome: "ignored", detail: "control carried no id" };
  if (!terminalId) {
    await report(api, controlId, CONTROL_FAILED, "control names no terminal");
    return { outcome: "failed", controlId, detail: "control names no terminal" };
  }

  const action = String(control?.action || "").trim();
  // ITS OWN PATH, before anything shared with plain input: a guarded input is written only through the host's guard.
  if (action === GUARDED_INPUT) return runGuardedInput({ control, api, processes, handles, controlId, terminalId, log });
  if (['start', 'input', 'resize', 'adopt'].includes(action)) {
    const pending = inspectPendingBirth(() => handles.isUnready?.(terminalId), controlId, log);
    if (pending) return settlePendingControl(pending, api, controlId, log);
  }
  if (action === "start") {
    const result = await startTerminal({
      api, processes, control, controlId, terminalId, cwdRoots, windows, log, withinRoots,
      buildSpec, resolveCandidates, handles, baseEnv, sender, admitStart, spawnEnv, definitionFor, answers, signal, onWait,
    }).catch(error => failControl(api, controlId, log, error));
    // Adoption can discover a pending birth after looking up the prepared launch. Only the decision
    // travels back through the normal start path; its neutral report never shares the failure handler.
    return settlePendingControl(result, api, controlId, log);
  }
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
      requireHandle();
      const target = handles.captureStopTarget(controlId, terminalId);
      if (target.refused) throw new Error(target.refused);
      const stopping = target.handle;
      const verdict = await processes.stop(stopping, { requestId: controlId });
      if (verdict?.stopped !== true) throw new Error(verdict?.problem || "execution-unknown: matching lifetime end not verified");
      const current = handles.handleFor(terminalId);
      if (current && current !== stopping) throw new Error("terminal lifetime changed during stop");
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
    return failControl(api, controlId, log, error);
  }
}

const GUARDED_INPUT = "guarded-input";

/**
 * A guarded input (#74, lib/guarded-input.mjs): written only while the guard holds, reported by whether a byte went.
 * `refused` with a code: proven not written, so the service may decide again. `completed`: written. `failed`: unknown,
 * which the service never replays. Nothing here falls back to plain input, retries or parses an error's text.
 */
async function runGuardedInput({ control, api, processes, handles, controlId, terminalId, log }) {
  // A not-idle refusal names the lifetime and its readyEdge at the decision (lib/input-readiness.mjs).
  const refuse = async (code, detail, edge = {}) => {
    await report(api, controlId, "refused", detail, "", { refusal: { code, ...edge } });
    return { outcome: "refused", controlId, detail: code };
  };
  let outcome;
  try {
    const handle = handles.handleFor(terminalId);
    if (!handle) return await refuse(REFUSAL.LIFETIME_ENDED, "this host carries no process for the terminal");
    const body = control.body && typeof control.body === "object" && !Array.isArray(control.body) ? control.body : {};
    if (typeof processes.guardedWrite !== "function") return await refuse(REFUSAL.GUARD_INVALID, "this host carries out no guarded input");
    outcome = processes.guardedWrite(handle, body.text, viewerOfControl(control), body.guard);
  } catch (error) {
    outcome = { written: "unknown", detail: String(error?.message || error) };
  }
  if (outcome?.written === true) {
    await report(api, controlId, CONTROL_COMPLETED, "", TERMINAL_ATTACHED);
    return { outcome: "completed", controlId };
  }
  if (outcome?.written === false && outcome.refusal === REFUSAL.NOT_IDLE) {
    // Without both, the refusal could never be matched to a later edge: the outcome is unknown, never re-offered.
    if (typeof outcome.lifetime === "string" && outcome.lifetime && Number.isSafeInteger(outcome.readyEdge) && outcome.readyEdge >= 0) {
      return refuse(outcome.refusal, outcome.detail ?? "", { lifetime: outcome.lifetime, readyEdge: outcome.readyEdge });
    }
  } else if (outcome?.written === false && Object.values(REFUSAL).includes(outcome.refusal)) return refuse(outcome.refusal, outcome.detail ?? "");
  const detail = `guarded input outcome unknown: ${outcome?.detail ?? "no answer"}`;
  // THE TERMINAL'S OWN STATUS GOES WITH IT: the service ends the terminal on a failed control that names none, and an
  // unknown write says nothing about a process this host still holds.
  await report(api, controlId, CONTROL_FAILED, detail, handles.handleFor(terminalId) ? TERMINAL_ATTACHED : "");
  log(`terminal control ${controlId}: ${detail}`);
  return { outcome: "failed", controlId, detail };
}

async function failControl(api, controlId, log, error) {
  const detail = String(error?.message || error);
  await report(api, controlId, CONTROL_FAILED, detail).catch(() => {});
  log(`terminal control ${controlId} failed: ${detail}`);
  return { outcome: 'failed', controlId, detail };
}

const PENDING_BIRTH = Symbol('pending terminal birth');
const PENDING_REASON = 'pending-birth';

function unhandledPendingControl(controlId, log, error) {
  try { log(`terminal control ${controlId}: terminal-neutral refusal left unhandled: ${error?.message || error}`); }
  catch { /* logging is not a terminal action */ }
  return { outcome: 'unhandled', controlId, detail: PENDING_REASON };
}

function inspectPendingBirth(read, controlId, log) {
  try { return read() ? PENDING_BIRTH : null; }
  catch (error) { return unhandledPendingControl(controlId, log, error); }
}

async function settlePendingControl(decision, api, controlId, log) {
  if (decision !== PENDING_BIRTH) return decision;
  // The neutral reporter never runs under failControl. A failed report ends the terminal.
  try { await api.reportControl(controlId, { status: 'refused', error: PENDING_REASON }); }
  catch (error) { return unhandledPendingControl(controlId, log, error); }
  return { outcome: 'refused', controlId, detail: PENDING_REASON };
}

// Existing callers supply terminal facts; the same core owns the composition.
export function prepareTerminalLaunch(options) {
  return prepareRemoteSpec({ ...options, service: "aify-comms" });
}

async function startTerminal({
  api, processes, control, controlId, terminalId, cwdRoots, windows, log, withinRoots,
  buildSpec, resolveCandidates, handles, baseEnv,
  // Threaded from the pass so every terminal on this host shares ONE ordered sender.
  sender, admitStart, spawnEnv, definitionFor, answers, signal, onWait,
}) {
  const answer = await api.launch(terminalId);
  const launch = answer?.launch || {};
  // Asked here, before the spec and before admission, so no network is held under the definition lock; admission then
  // refuses any revision but the one the contributors were asked about.
  const prepared = await composeRemoteLaunch({ service: "aify-comms", launch, terminalId, cwdRoots, windows,
    withinRoots, buildSpec, resolveCandidates, baseEnv, spawnEnv, definitionFor });
  if (prepared.refused) {
    await report(api, controlId, CONTROL_FAILED, prepared.refused);
    log(`refused terminal ${terminalId}: ${prepared.refused}`);
    return { outcome: "refused", controlId, detail: prepared.refused };
  }
  if (prepared.detail) {
    await report(api, controlId, CONTROL_FAILED, prepared.detail);
    if (prepared.rootRefusal || prepared.launcherRefusal) log(`refused terminal ${terminalId}: ${prepared.detail}`);
    return { outcome: "refused", controlId, detail: prepared.detail };
  }
  const { built } = prepared;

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
  let live;
  const pending = inspectPendingBirth(() => {
    live = handles.otherTerminalsFor(launch.agentId, terminalId);
    return live.some(id => handles.isUnready?.(id));
  }, controlId, log);
  if (pending) return pending;
  if (live.length) {
    const previous = live[0];
    const owned = handles.handleFor(previous);
    const standing = await terminalStanding(api, previous);
    const moved = inspectPendingBirth(() => handles.isUnready?.(previous), controlId, log);
    if (moved) return moved;
    if (handles.handleFor(previous) !== owned) throw Error('terminal birth changed during adoption');

    // ADOPTION, and it is the difference between a recoverable state and a wedged one.
    //
    // THE DEADLOCK IT ENDS, measured on the operator's fleet 2026-09-03. One agent was a running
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
      const adopted = carryTerminal({ processes, api, handles, log, terminalId, handle, sender, answers });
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

  // THE ROOTS AT THE LAST MOMENT, after every admission wait (the definition list, the identity, the lock): a root
  // removed meanwhile refuses here, and nothing starts (review of eb17750, R1). A refusal never reaches `complete`.
  const cwd = String(launch.cwd || "");
  const produce = async () => (!withinRoots(cwd, await rootsNow(cwdRoots), { windows })
    ? { refused: outsideRootsDetail(cwd) } : processes.start({
    ...built.spec,
    agentId: launch.agentId,
    definition: launch.definition ?? null,
    id: terminalId,
    cols: Number(control.cols) || Number(launch.cols) || 0,
    rows: Number(control.rows) || Number(launch.rows) || 0,
    // The operator's per-agent choice in aify-comms. Only an explicit false hides the space: an
    // older service that does not send the field keeps today's behaviour.
    space: launch.herdrSpace !== false,
  }));
  // A START BUILT FROM A DEFINITION RUNS ONLY WHILE THIS HOST'S FILE IS THAT DEFINITION (P0 C7), and
  // the file is held from that answer until the process exists. Asked any earlier, a set or removal
  // could land before the process did, and an old revision's worker started (review of P4, N1).
  let completion = null;
  const complete = async (started) => {
    // AND THEN LISTEN TO IT, which is the half that turned a working fleet into a duplicated one.
    //
    // MEASURED 2026-09-03: fourteen workers ran perfectly and the service received not one byte from
    // any of them, so its reconciler correctly called each terminal a dead ghost, marked it stopped,
    // and issued a NEW start control. This host obeyed and started a second process beside the first,
    // which nothing then stopped. Two copies of one agent, two of another — and the agent ids were unique the
    // whole time. What duplicated was the process, because starting one and saying nothing about it
    // afterwards is indistinguishable from never starting it.
    //
    // SUBSCRIBED BEFORE THE CONTROL IS REPORTED COMPLETE, so there is no window in which the service
    // believes a terminal is attached and nothing is carrying its output.
    const handle = String(started?.id ?? "");
    // REMEMBERED BEFORE THE SUBSCRIPTION, so a control arriving in the same tick can address it.
    handles.remember(terminalId, handle, String(launch.agentId || ""));
    if (started.launcherReady) handles.markUnready(terminalId, handle);
    // SUBSCRIBED BY THE ID THE RUNNER RETURNED, not by the terminal id. The runner keys its streams by
    // its OWN process id (`<instance>-p1`); `spec.id` is not that key. Subscribing with the terminal id
    // found no stream and `subscribe` answered `null` — SILENTLY — so nothing was carried and the
    // dashboard console for a healthy worker stayed empty. Measured 2026-09-03, and it is the second
    // time this exact gap has produced a duplicated fleet: the service hears nothing, reconciles the
    // terminal as dead, and asks for another worker.
    const carried = carryTerminal({ processes, api, handles, log, terminalId, handle, sender, answers });

    // A SUBSCRIPTION THAT ATTACHED TO NOTHING IS A FAILURE, not a detail. `subscribe` returns null for
    // an id it does not know, and taking that as success is exactly how the empty console shipped: the
    // control reported `attached`, the service believed it, and no byte ever arrived. Reported as a
    // failed control so the service can act, rather than waiting three minutes to conclude it itself.
    if (!carried) {
      const detail = `started ${handle} but could not subscribe to its output, so nothing would carry `
        + "this terminal and the service would reconcile it as dead";
      await report(api, controlId, CONTROL_FAILED, detail);
      log(`terminal ${terminalId}: ${detail}`);
      completion = { outcome: "failed", controlId, detail };
      return false;
    }
    // REGISTERED SO A LATER ADOPTION CAN DETACH IT. Without this the release map is empty for every
    // terminal this host STARTED -- which is all of them -- and an adoption would leave the old
    // listener attached, doubling every byte and reporting into a terminal the service has ended.
    handles.carriedBy(terminalId, carried);

    if (started.launcherReady) {
      const ready = await awaitLauncherReady(started, signal, onWait);
      if (ready === 'cancelled' || signal?.aborted) {
        completion = { outcome: 'detaching', controlId };
        return false;
      }
      const exit = started.exitFact?.();
      if (exit) {
        const detail = startExitFailure(started) || 'launcher stopped before attachment';
        if (!exit.stopRequested) await report(api, controlId, CONTROL_FAILED, detail);
        completion = { outcome: 'failed', controlId, detail };
        return { ended: true };
      }
      if (ready !== 'ready' || handles.handleFor(terminalId) !== handle) return false;
    }

    const acknowledged = await report(api, controlId, CONTROL_COMPLETED, "", TERMINAL_ATTACHED, {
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
      // Not kept: this start is treated as unknown below, and "attached" must not arrive after that.
    }, { keep: false });
    if (!acknowledged) {
      completion = { outcome: "failed", controlId, detail: "terminal-attachment-unknown" };
      return false;
    }
    if (started.launcherReady) handles.ready(terminalId, handle);
    log(`started terminal ${terminalId} for "${launch.agentId || "(no agent)"}" as ${handle}`);
    completion = { outcome: "started", controlId, terminalId };
    return true;
  };
  let admitted;
  if (admitStart) admitted = await admitStart(launch, produce, complete);
  else {
    const produced = await produce();
    if (typeof produced?.refused === "string") admitted = { refused: produced.refused };
    else { await complete(produced); admitted = { produced }; }
  }
  if (admitted?.refused) {
    await report(api, controlId, CONTROL_FAILED, admitted.refused);
    log(`refused terminal ${terminalId}: ${admitted.refused}`);
    return { outcome: "refused", controlId, detail: admitted.refused };
  }
  if (completion) return admitted?.unknown
    ? { outcome: "failed", controlId, detail: "terminal-attachment-unknown" } : completion;
  const detail = "automatic-start-execution-unknown";
  await report(api, controlId, CONTROL_FAILED, detail);
  return { outcome: "failed", controlId, detail };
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
export function carryTerminal({ processes, api, handles, log, terminalId, handle, sender, answers = null }) {
  if (handles.isUnready?.(terminalId)) sender.suppressStatus(terminalId);
  // THE SENDER IS INJECTED, like everything else here, and it is what makes output ORDERED.
  // Until 2026-09-04 each chunk fired its own POST; the service assigns `output_seq` in ARRIVAL
  // order and its own comment says concurrent POSTs scramble the console (Round 8 M3).
  const release = processes.subscribe(
    handle,
    (chunk) => {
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
  if (typeof release !== 'function') return null;
  const activity = screenActivitySender({ log,
    send: seen => api.terminalOutput(terminalId, { output: '', activity: seen }) });
  const unwatch = processes.watchScreen?.(handle, {
    onScreen: answers?.forTerminal(terminalId, handle) ?? null,
    onActivity: activity.note,
    // The prompt is back on the rows: the host counts it into the lifetime's readiness (lib/input-readiness.mjs).
    onReady: () => processes.screenReady?.(handle),
  });
  // THE WAKE FOR A DEFERRED GUARDED INPUT (#74): each readiness edge of this terminal's lifetime is its own frame, since
  // the word can stay idle across it. Frames only, never the heartbeat; the service changes no status for it.
  const unwatchReady = processes.watchInputReady?.(handle, ({ lifetime, readyEdge }) => {
    const seen = processes.screenActivity?.(handle);
    if (seen) activity.note({ ...seen, inputReady: true, lifetime, readyEdge });
  });
  handles.activityFrom?.(terminalId, () => processes.screenActivity?.(handle) ?? null);
  return () => { activity.close(); unwatch?.(); unwatchReady?.(); release(); };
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
 * until the fifteenth call site is added without one -- which is how this file got here. A service
 * that is down or refusing us is not an error the caller can act on, and the control has already
 * been carried out either way. What the service did not confirm is sent again (control-reports.mjs).
 *
 * Returns whether the report landed, so a caller that wants to know can ask.
 */
async function report(api, controlId, status, error = "", terminalStatus = "", extra = {}, options = {}) {
  const patch = { status, ...extra };
  if (terminalStatus) patch.terminalStatus = terminalStatus;
  if (error) patch.error = error;
  return reportsTo(api).send(controlId, patch, options);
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
  terminalEvidenceFor = () => null,
  // Whether the last heartbeat was answered. Until it is, no answer of the service ends a worker.
  heartbeatAnswered = () => true,
  onRosterChanged = () => {},
  // ONE SENDER FOR THE HOST, passed in by the plugin: ordering must hold ACROSS passes, and a
  // sender created per pass would order within one and interleave between them. Defaulted so
  // this function stays callable on its own, which its tests do.
  sender = createOutputSender({
    post: (id, body) => api.terminalOutput(id, body), log, status: TERMINAL_ATTACHED,
  }),
  // Asked per control: a reason when this plugin is being detached and must start nothing (P0 C8).
  refuseStarts = () => "",
  admitStart = null,
  spawnEnv = () => [],
  definitionFor = null,
  // The dialogs this host answers on a carried terminal's screen (screen-answers.mjs); none by default.
  answers = null, signal,
}) {
  // A FAILED REPORT IS NOW LOGGED RATHER THAN THROWN, and this is where it learns where to write.
  // Without it R9-H2 would be half fixed: the loop would survive and nobody would know why a
  // control never settled.
  const reports = reportsTo(api);
  reports.log = log;
  await reports.resend();
  let claimed;
  try {
    // Only what the host has wired is declared (#74): a host without the guard is never handed a guarded input.
    claimed = await api.claimControls({ environmentId, inputGuards: processes.inputGuards ?? [],
      guardedRuntimes: processes.guardedRuntimes ?? [] });
  } catch (error) {
    // A service that is down or refusing us is not something this host can act on, and must not
    // stop the next pass from trying. Reported, never thrown.
    return { outcome: "unreachable", detail: String(error?.message || error) };
  }
  await touchLiveTerminals({ api, processes, handles, terminalEvidenceFor, heartbeatAnswered, log, now, quietMs });

  const controls = Array.isArray(claimed?.controls) ? claimed.controls : [];
  if (controls.length === 0) return { outcome: "idle", handled: 0 };

  let failed = 0, handled = 0;
  for (const control of controls) {
    const id = String(control?.id || '').trim();
    const run = async onWait => {
      const starts = String(control?.action || '').trim() === 'start';
      const refusal = starts ? refuseStarts() : '';
      if (refusal) {
        const pending = inspectPendingBirth(() => handles.isUnready?.(String(control?.terminalId || '').trim())
          || handles.otherTerminalsFor?.(control?.agentId).some(id => handles.isUnready?.(id)), id, log);
        if (pending) return settlePendingControl(pending, api, id, log);
        await report(api, id, CONTROL_FAILED, refusal);
        return { outcome: 'refused' };
      }
      const result = await runOneControl({
        control, api, processes, cwdRoots, windows, log, withinRoots, buildSpec, resolveCandidates,
        handles, baseEnv, sender, admitStart, spawnEnv, definitionFor, answers, signal, onWait,
      });
      if (result.outcome === 'started' || result.outcome === 'adopted'
        || (result.outcome === 'completed' && control.action === 'stop')) onRosterChanged();
      return result;
    };
    const result = handles.runControl ? await handles.runControl(id, run, error => {
      log(`terminal control ${id}: start continuation failed: ${error?.message || error}`);
    }) : await run();
    if (!result || result.outcome === 'detaching') continue;
    if (result.outcome !== 'unhandled') handled++;
    if (['failed', 'refused', 'unhandled'].includes(result.outcome)) failed++;
  }
  return { outcome: failed ? "partial" : "handled", handled, failed };
}

/**
 * Keep old servers informed that a quiet PTY is alive. With evidence from the heartbeat, only
 * activity-bearing frames still need a POST. Use the same orphan check whichever route answered.
 *
 * A FRAME'S ANSWER ALONE ENDS NOTHING. While the service cannot hear this host it may close the
 * terminals of workers that still run here, and a frame only repeats that. The heartbeat names what
 * this host holds, so the service can correct itself in its answer; a stop waits for that answer.
 */
async function touchLiveTerminals({ api, processes, handles, terminalEvidenceFor, heartbeatAnswered, log, now, quietMs }) {
  for (const terminalId of heldTerminalIds(handles, processes)) {
    if (handles.isUnready?.(terminalId)) continue;
    try {
      const handle = handles.handleFor(terminalId);
      if (!handle) continue;
      const fact = heartbeatTerminalFact(terminalEvidenceFor(terminalId, handle));
      const activity = handles.activityFor?.(terminalId);
      // An activity POST asks the server again. Its fresher standing can spare a worker that the
      // heartbeat's answer ended, and can never end one that answer did not.
      const mayEnd = fact ? Boolean(fact.end) : heartbeatAnswered();
      const postedOutput = Boolean(activity) || !fact;
      const reported = postedOutput ? await reportTerminalAlive(api, terminalId, activity) : fact.end;
      if (!reported || !mayEnd || handles.handleFor(terminalId) !== handle) continue;
      if (!processes.list().some(entry => String(entry?.id ?? '') === handle)) continue;
      await reconcileOrphan({ processes, handles, terminalId, handle, reported, postedOutput, log, now, quietMs });
    } catch (error) {
      log(`could not report terminal ${terminalId} alive: ${error?.message || error}`);
    }
  }
}

// Unrecognised or incomplete rows take the old-server path; only a named end status is an end.
function heartbeatTerminalFact(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  switch (row.state) {
    case 'missing': return { end: 'missing' };
    case 'ended': return TERMINAL_ENDED.includes(row.status) ? { end: row.status } : null;
    case 'renewed':
    case 'owned-elsewhere':
    case 'unknown': return {};
    default: return null;
  }
}

async function reportTerminalAlive(api, terminalId, activity) {
  try {
    // No status: a liveness frame cannot reopen a terminal that the service closed.
    const answer = await api.terminalOutput(terminalId, activity ? { output: '', activity } : { output: '' });
    const status = String(answer?.terminal?.status || answer?.status || '').toLowerCase();
    return TERMINAL_ENDED.includes(status) ? status : null;
  } catch (error) {
    if (Number(error?.status) === 404) return 'missing';
    throw error;
  }
}

async function reconcileOrphan({ processes, handles, terminalId, handle, reported, postedOutput, log, now, quietMs }) {
  // Quiet alone is not evidence. Recent output contradicts an ended or missing row, even if
  // the output POST failed. Stopping a worker that is still writing can lose its session.
  const quiet = handles.quietFor(terminalId, now());
  const age = Math.round(quiet / 1000);
  const gone = reported === 'missing';
  if (quiet < quietMs) {
    const fact = gone ? `is GONE from the service (${postedOutput ? '404' : 'heartbeat'})` : `is reported ${reported} by the service`;
    const problem = gone ? 'because its terminal row no longer exists' : 'while its console says it ended';
    log(`terminal ${terminalId} ${fact} but produced output ${age}s ago -- leaving it alone. Something upstream is wrong: `
      + `a live worker is unaddressable ${problem}.`);
    return;
  }
  const fact = gone ? 'the service no longer has that terminal' : `the service reports it ${reported}`;
  log(`stopping the worker for terminal ${terminalId}: ${fact} and it has produced nothing for ${age}s, so nothing can address this process any more`);
  await stopOrphan({ processes, handles, terminalId, handle, log });
}

/** Stop an orphan once per captured handle; keep custody unless its matching end is proven. */
async function stopOrphan({ processes, handles, terminalId, handle, log }) {
  if (handles.handleFor(terminalId) !== handle) return;
  try {
    const requestId = 'orphan-stop:' + JSON.stringify([terminalId, handle]);
    const verdict = await processes.stop(handle, { requestId });
    if (verdict?.stopped !== true) {
      log('stop-unverified for orphaned terminal ' + terminalId + ': ' + (verdict?.problem || 'no matching death proof'));
      return;
    }
    if (handles.handleFor(terminalId) === handle) handles.forget(terminalId);
  } catch (stopError) {
    log('stop-unverified for orphaned terminal ' + terminalId + ': ' + (stopError?.message || stopError));
  }
}
