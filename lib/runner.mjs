// Starting a process, owning it, and knowing when it is gone.
//
// Two paths, and the difference is visible to a consumer rather than being an implementation detail.
// A PTY gives a real terminal, which is what a web console needs to render a TUI at all. Piped stdio
// gives the output and none of the terminal. So the handle SAYS which one it got: a caller that
// silently receives pipes when it expected a terminal gets output that looks slightly wrong and no
// reason why.
//
// Everything ambient is injectable — the terminal factory and the spawner both. Not for tidiness: a
// native module that may or may not be installed is exactly the kind of thing that turns a test suite
// into a report about the developer's machine.
//
// NOTHING STARTS WITHOUT PASSING THE ALLOWLIST. The check lives here, at the only door, rather than at
// the call sites. A guard the caller has to remember to invoke is a guard that eventually is not.

import { StringDecoder } from "node:string_decoder";
import { spawn as nodeSpawn } from "node:child_process";

import { mayExecute } from "./allowlist.mjs";
import { ProcessRegistry } from "./process-registry.mjs";
import { recordStarted, recordStopped } from "./owned-processes.mjs";
import { killTree, STOP_EXIT_WAIT_MS } from "./kill-tree.mjs";
import { withoutLateKill } from "./pty-late-kill.mjs";
import { RunnerStop } from "./runner-stop.mjs";
import { InFlightSpawns } from './in-flight-spawns.mjs';
import { PosixProcessGroup } from './posix-process-group.mjs';
import { PipedSpawn, SpawnFailure } from "./piped-spawn.mjs";
import { ProcessIdentityProbe } from './process-identity.mjs';
import { defaultIsAlive } from "./reaper.mjs";
import { loadCheckpointFactory } from "./screen-checkpoint.mjs";
import { RunnerStream } from './runner-stream.mjs';
import { launcherExitLabel } from './launcher-exit.mjs';
import { RunnerScreens } from './runner-screens.mjs';
import { ManagedLifetimes } from "./managed-lifetimes.mjs";
import { lastTerminalTitle } from "./terminal-title.mjs";
export { lastTerminalTitle } from "./terminal-title.mjs";

/**
 * What a process inherits from the Herdr pane this daemon runs in, and must not believe is its own.
 *
 * NO PROCESS STARTED HERE RUNS IN THAT PANE. A daemon started from a Herdr pane passes `HERDR_ENV=1`
 * and `HERDR_PANE_ID` to every child, so each aify launcher among them claimed the DAEMON's pane:
 * renamed it after itself and recorded its own command for Herdr's restore. Measured 2026-09-14 on
 * a dedicated instance: all three claim records named the daemon's terminal, and its pane carried the
 * last worker's label, so a restore would relaunch that worker into the daemon's pane.
 */
// Exported for spawn-env, which refuses a contributed secret under one of these: removed here, it would never arrive.
export const INHERITED_PANE_IDENTITY = ["HERDR_ENV", "HERDR_PANE_ID", "HERDR_TAB_ID", "HERDR_WORKSPACE_ID"];

/**
 * `env` without the pane identity. `undefined` still means "inherit" when there is nothing to remove,
 * so an ordinary daemon's children are started exactly as before. The Herdr socket and binary stay:
 * a worker's own pane is reported through them.
 */
export function withoutPaneIdentity(env, base = process.env) {
  const source = env ?? base;
  if (!INHERITED_PANE_IDENTITY.some((name) => name in source)) return env;
  const cleaned = { ...source };
  for (const name of INHERITED_PANE_IDENTITY) delete cleaned[name];
  return cleaned;
}

/**
 * Whether a real terminal is available here, and if not, why not.
 *
 * Deliberately not a boolean. "We could not tell" is the answer that lets a caller assume the good
 * case, and this project has a rule paid for in incidents: no evidence is not a pass.
 */
export function terminalSupport(load) {
  try {
    (load ?? createRequire())("node-pty");
    // WHICH KILL PATH THIS ENVIRONMENT WILL USE, reported rather than assumed.
    //
    // `AIFY_ENV_CONPTY_DLL=1` is an experiment an operator runs against a live fleet -- it selects the
    // node-pty backend whose `kill()` never enumerates a console -- and an experiment whose setting
    // cannot be observed is not an experiment. Setting the variable in the wrong shell, or before a
    // launcher that does not forward it, looks exactly like setting it correctly and the deaths
    // continuing. This is the difference between "the fix did not work" and "the fix was not on".
    return { available: true, reason: "", conptyDll: useConptyDll() };
  } catch (error) {
    return { available: false, reason: `node-pty did not load: ${error.code ?? error.message}` };
  }
}

function createRequire() {
  // Indirection so the missing-module case is a value rather than an import-time crash.
  return globalThis.process.getBuiltinModule
    ? globalThis.process.getBuiltinModule("module").createRequire(import.meta.url)
    : null;
}

/**
 * Should terminals use node-pty's conpty DLL backend?
 *
 * THE ESCAPE HATCH FOR THE CONSOLE-LIST KILL, off by default and switchable without a code change.
 *
 * node-pty's ConPTY `kill()` has two implementations and only one of them is dangerous. The default
 * forks a helper that ATTACHES TO THE CONSOLE of the pty's shell pid, lists every process in it, and
 * kills them all (`windowsPtyAgent.js:133-150`); with a dead or recycled pid that console can belong
 * to somebody else. The DLL branch does none of that -- it closes the input handle and kills the pty,
 * and never enumerates a console.
 *
 * OFF BY DEFAULT ON PURPOSE. The reaper fix in 2bac2c7 removes the only caller that could pass a dead
 * pid, and that repair has not yet been observed in the field. Turning both on at once would confound
 * the experiment: if the deaths stop, we would not know which change did it. Flip this only if they
 * continue.
 *
 * `conpty.dll` ships inside the package (`node-pty/build/Release/conpty/conpty.dll`), so this needs no
 * new dependency. On Linux and macOS the option never reaches anything -- `pty.spawn` builds a
 * `UnixTerminal`, which does not read it -- so setting it is harmless everywhere.
 */
export function useConptyDll(env = process.env) {
  return String(env.AIFY_ENV_CONPTY_DLL ?? "").trim() === "1";
}

function defaultOpenTerminal(load) {
  let pty;
  if (!terminalSupport(name => (pty = (load ?? createRequire())(name))).available) return null;
  return (command, args, options) => withoutLateKill(pty.spawn(command, args, {
    name: "xterm-color",
    cols: options?.cols ?? 120,
    rows: options?.rows ?? 30,
    cwd: options?.cwd,
    env: options?.env,
    // Read at SPAWN time, not at module load, so the variable can be exported by whatever launches
    // this environment rather than having to be set before Node starts.
    useConptyDll: useConptyDll(),
  }));
}

/**
 * How much recent output is kept per process for a late subscriber.
 *
 * Bounded because a process that runs for a week must not be holding a week of scrollback in the
 * environment's memory. Enough to fill a console on attach, and not a scrollback store: whoever wants
 * history should be keeping it, and it is not this component's concern.
 */
const DEFAULT_REPLAY_BYTES = 64 * 1024;

export class Runner {
  #registry;
  #ownedFile;
  #ownedRecord;
  #recorded = new Map();
  #startGate;
  #assertOpen;
  #openTerminal;
  #spawnProcess;
  #replayBytes;
  #loadCheckpoint;
  #managed;
  #reportManaged;
  #screens;
  #stopIO;
  #inFlight;
  #processIdentity;
  #platform;
  #makeProcessGroup;
  #stops = new Map();
  #live = new Map();
  /** id -> {buffer: string, listeners: Set<Function>} */
  #streams = new Map();
  //: Each live child's observed-exit promise, so a stop can wait for the end it caused (see stop()).
  #exits = new Map();

  /**
   * @param {{openTerminal?: Function|null, terminalLoader?: Function, spawnProcess?: Function, registry?: ProcessRegistry}} deps
   *   `openTerminal: null` forces the piped path. Omitted means "use a terminal if this host has one".
   */
  constructor(deps = {}) {
    this.#registry = deps.registry ?? new ProcessRegistry({ onChange: deps.onProcessChange });
    // Where what-we-own is written down, so the instance that REPLACES a dead one can find
    // its leftovers. Null disables persistence, which is what most tests want.
    this.#ownedFile = deps.ownedFile ?? null;
    this.#ownedRecord = deps.ownedRecord ?? null;
    this.#startGate = deps.startGate ?? null;
    if (this.#startGate !== null && typeof this.#startGate !== 'function') throw new TypeError('start gate must be a function');
    this.#assertOpen = deps.assertOpen ?? null;
    if (this.#assertOpen !== null && typeof this.#assertOpen !== 'function') throw new TypeError('final spawn guard must be a function');
    this.#openTerminal = deps.openTerminal === undefined ? defaultOpenTerminal(deps.terminalLoader) : deps.openTerminal;
    this.#spawnProcess = deps.spawnProcess ?? nodeSpawn;
    this.#platform = deps.platform ?? process.platform;
    this.#makeProcessGroup = deps.makeProcessGroup ?? (parts => new PosixProcessGroup(parts));
    if (typeof this.#makeProcessGroup !== 'function') throw new TypeError('a process-group factory is required');
    this.#processIdentity = deps.processIdentity ?? new ProcessIdentityProbe();
    this.#replayBytes = deps.replayBytes ?? DEFAULT_REPLAY_BYTES;
    // A SCREEN CHECKPOINT PER PTY (`screen-checkpoint.mjs`). `null` turns it off; a loader that
    // resolves null -- the optional packages are absent -- leaves every stream exactly as before.
    this.#loadCheckpoint = deps.loadCheckpoint === undefined ? loadCheckpointFactory : deps.loadCheckpoint;
    this.#managed = new ManagedLifetimes(deps);
    this.#reportManaged = deps.reportManaged ?? (() => {});
    this.#screens = new RunnerScreens({ changed: deps.onScreenChange, timers: deps.screenTimers });
    this.#stopIO = { isAlive: deps.isAlive ?? defaultIsAlive, killTree: deps.killTree ?? killTree,
      exitWaitMs: deps.stopExitWaitMs ?? STOP_EXIT_WAIT_MS };
    this.#inFlight = new InFlightSpawns(this.#stopIO);
  }

  /**
   * Start a process on behalf of a service.
   *
   * Reads as the sequence it is: refuse, create, admit spawn, record, connect, hand back. Each step below is its own
   * method because this was one 88-line function and the shape was buried in it — and the shape is the
   * part somebody needs when they come to change one step without disturbing the others.
   *
   * @param {{service: string, fileText: string, command: string, args: string[], cwd?: string, env?: object}} spec
   *   `fileText` is the launcher's contents, which the allowlist judges. It is passed rather than read
   *   here so the decision stays testable without a filesystem, and so the caller cannot hand us a
   *   path whose contents changed between the check and the spawn.
   */
  async start(spec, { admitSpawn = null, assertOpen = null } = {}) {
    this.#refuseUnlessAllowed(spec);

    const useTerminal = typeof this.#openTerminal === "function";
    const ownsGroup = !useTerminal && this.#platform !== 'win32';
    // LOADED BEFORE THE SPAWN, so the checkpoint exists before the first byte can arrive. One that
    // missed the start of the output would be a truncated replay with extra steps.
    const makeCheckpoint = useTerminal && this.#loadCheckpoint
      ? await this.#loadCheckpoint().catch(() => null)
      : null;
    // Boot quiescence opens once. Await it before final service-root admission, never after that last grant check.
    if (this.#startGate !== null) await this.#startGate();
    // Optional service admission runs after checkpoint waits. It may supply cwd only, never another command or marker.
    if (admitSpawn !== null) {
      if (typeof admitSpawn !== 'function') throw new TypeError('spawn admission must be a function');
      const cwd = await admitSpawn(spec.cwd);
      if (typeof cwd !== 'string' || !cwd) throw new TypeError('spawn admission must return a working folder');
      spec = { ...spec, cwd };
    }
    for (const assertion of [this.#assertOpen, assertOpen]) {
      if (assertion === null) continue;
      if (typeof assertion !== 'function') throw new TypeError('final spawn guard must be a function');
      const result = assertion();
      if (result && typeof result.then === 'function') {
        Promise.resolve(result).catch(() => {});
        throw new TypeError('final spawn guard must be synchronous');
      }
    }
    const { child, register, readiness } = this.#managed.spawn(spec, (prepared) => this.#spawnChild(prepared, useTerminal, ownsGroup));
    const pending = useTerminal ? null : this.#inFlight.capture(child);
    const piped = useTerminal ? null : new PipedSpawn(child);
    try {
      if (piped) await piped.ready();
      if (!Number.isSafeInteger(child.pid) || child.pid <= 0) throw new SpawnFailure();
    } catch (error) { readiness?.cancel(); this.#inFlight.failed(pending); throw error; }
    let group = null;
    if (ownsGroup) {
      try { group = this.#makeProcessGroup({ child, detached: true, platform: this.#platform }); } catch { /* Record the child even when custody setup fails. */ }
      if (!(group instanceof PosixProcessGroup)) group = new PosixProcessGroup({ child, detached: false, platform: this.#platform });
    }
    let startToken = null;
    // Capture only at this owned live-child boundary, never from a PID recovered from disk.
    if (this.#ownedFile || this.#ownedRecord) {
      try { startToken = this.#processIdentity.captureChild(child); }
      catch { /* A missed capture leaves the durable identity unknown, not an unrecorded child. */ }
    }
    const entry = this.#registry.add({
      service: spec.service,
      pid: child.pid,
      terminal: useTerminal,
      // Passed through, never interpreted. The caller names its own work; this only shows it.
      label: spec.label,
      // Stamped here because this is the moment the process began. Uptime is derived from it
      // where a clock is allowed -- the view is not such a place.
      startedAtMs: Date.now(),
    });
    const lifetime = register(entry.id, child.pid, startToken);
    // Written down BEFORE anything can go wrong with the wiring below. A process we started and
    // failed to record is exactly the orphan this file exists to prevent.
    if (this.#ownedFile || this.#ownedRecord) {
      const owned = {
        id: entry.id,
        pid: child.pid,
        service: spec.service,
        // THE LAUNCHER, NOT THE INTERPRETER THAT RUNS IT. `defaultVerify` decides whether a recorded
        // pid may be killed by asking whether the live process's command line CONTAINS this string,
        // so it has to be the part that identifies THIS process and no other.
        //
        // `spec.command` is the wrong half on Windows. A shebang launcher is spawned as
        // `bash.exe <launcher>` (see interpreterFor), so command is `bash.exe` -- shared by every
        // bash-launched process on the host. After pid reuse, a stranger's bash matched and was
        // killed with its whole tree. POSIX spawns the launcher directly, which is why only Windows
        // was exposed.
        //
        // Falls back to `spec.command` for a caller that sends no launcher: the old value, so a
        // record is never written without one, and `defaultVerify` refuses an entry with an empty
        // launcher outright.
        launcher: spec.launcher || spec.command,
        startedAt: Date.now(),
        ...(startToken === null ? {} : { startToken }),
        ...(this.#ownedRecord && ownsGroup ? { groupScope: { kind: 'posix-process-group', pgid: child.pid } } : {}),
      };
      const recorded = this.#ownedRecord ? this.#ownedRecord.started(owned) : recordStarted(this.#ownedFile, owned);
      if (this.#ownedRecord && recorded?.entry) this.#recorded.set(entry.id, recorded.entry);
    }

    const stream = new RunnerStream({ child, makeCheckpoint });
    this.#streams.set(entry.id, stream);
    this.#live.set(entry.id, child);
    if (stream.checkpoint) this.#screens.start({ handle: entry.id, lifetime, launcher: spec.launcher,
      fileText: spec.fileText, read: () => this.screenText(entry.id) });

    const handleListeners = [];
    let resolveExit, observedExit = false;
    const exited = new Promise((resolve) => { resolveExit = resolve; });
    this.#exits.set(entry.id, exited);

    this.#stops.set(entry.id, new RunnerStop({ child, exit: exited, group,
      ended: () => observedExit, io: this.#stopIO }));
    this.#inFlight.handoff(pending, entry.id, options => this.stop(entry.id, options));

    this.#wireChild({
      child,
      useTerminal,
      piped,
      // A FACTORY, not one emitter: `#wireChild` needs a separate decoder per stream.
      makeEmit: () => this.#makeEmitter(stream, handleListeners, entry.id),
      finish: (code, signal, observedDeath = true) => {
        if (!observedDeath && Number.isSafeInteger(child.pid) && child.pid > 0) {
          resolveExit(code); // Preserve error completion, but not a death or terminal-exit notification.
          return;
        }
        if (observedDeath && stream.exitFact?.observed === false) {
          if (!observedExit && !stream.exitFact.stopRequested && Number.isSafeInteger(code)) {
            this.#registry.noteReapedExit(entry.id, code);
            if (spec.agentId && code !== 0) try { this.#reportManaged(`managed worker ${spec.agentId} exited (code ${code})`); } catch { /* diagnostic only */ }
          }
          observedExit = true;
          return resolveExit(Number.isSafeInteger(code) ? code : null);
        }
        // RECORDING POLICY: an exit that arrives after a stop was asked for is recorded as `stopped`, without a code
        // or signal, as the record always said for a stop. Not proof the kill caused it. Exit listeners still get both.
        const stopping = this.#stops.get(entry.id);
        const stopped = stopping?.requested === true;
        const groupPending = stopping?.ownsGroup && !stopping.canRelease();
        this.#exits.delete(entry.id);
        if (!groupPending) { this.#stops.delete(entry.id); this.#inFlight.release(entry.id); }
        observedExit = observedDeath;
        if (observedDeath && stream.exitFact === null) {
          stream.exitFact = Object.freeze({ code: Number.isSafeInteger(code) ? code : null,
            signal: typeof signal === 'string' ? signal : '', stopRequested: stopped });
          readiness?.end();
          if (spec.agentId && !stopped && code !== 0) {
            try { this.#reportManaged(`managed worker ${spec.agentId} exited (${launcherExitLabel(stream.exitFact)})`); }
            catch { /* diagnostics cannot prevent retirement */ }
          }
        }
        if (observedDeath && !groupPending) this.#managed.end(entry.id);
        // The exit time comes from HERE, where the exit happened; the registry stays clock-free. The
        // CODE AND SIGNAL go with it: this is the only place in the whole chain that observes them
        // first-hand, and on the operator's host every tier downstream is days behind and drops them.
        if (!groupPending) this.#registry.remove(entry.id, {
          atMs: Date.now(),
          reason: stopped ? "stopped" : "exited",
          // WHAT IT WAS SAYING WHEN IT WENT. An exit code alone cannot tell a crash from a kill: on
          // Windows an externally terminated process and a program that returned 1 are the same
          // number. The last bytes it emitted usually can -- a stack trace, a provider error, or
          // nothing at all mid-frame, which is itself the signature of an abrupt kill.
          //
          // Taken from the replay buffer that already exists, so this costs a slice and no new state.
          lastOutput: stream.buffer,
          exitCode: !stopped && typeof code === "number" && Number.isFinite(code) ? code : null,
          exitSignal: stopped || signal == null ? "" : String(signal).trim(),
        });
        if (!groupPending) this.#live.delete(entry.id);
        if (!groupPending) this.#retireRecord(entry.id);
        // The stream OUTLIVES the process deliberately, so a consumer that attaches just after an exit
        // still sees why it exited. stop() is what releases it; the reaper calls stop().
        //
        // The code is REMEMBERED as well as delivered, so a subscriber arriving after this moment is
        // told rather than left on an open, silent stream -- which reads exactly like a live process.
        //
        // NULL IS KEPT, and this line used to read `code ?? 0`. Node hands a null code EXACTLY when a
        // signal killed the process, so coercing it manufactured a CLEAN EXIT for every killed agent
        // and there was no signal beside it to contradict the claim. A consumer downstream then
        // recorded "exited with code 0" for a worker something had killed -- worse than the silence it
        // replaced, because a 0 reads as evidence. The two facts travel as two fields for the same
        // reason: "killed by SIGKILL" and "exited 0" are different answers.
        stream.exited = true;
        // THE SCREEN GOES WITH THE PROCESS. Nothing will draw on it again, and a subscriber arriving
        // after this gets the replay and the exit, which is the whole of what is left to show.
        this.#screens.end(entry.id);
        stream.checkpoint?.dispose();
        stream.checkpoint = null;
        stream.exitCode = typeof code === "number" && Number.isFinite(code) ? code : null;
        stream.exitSignal = signal == null ? "" : String(signal).trim();
        for (const onExit of stream.exitListeners) {
          try {
            onExit(stream.exitCode, stream.exitSignal);
          } catch {
            // A broken console must not stop the others being told, and must not take the environment
            // down with it. Delivery here is best-effort, same as output.
          }
        }
        stream.exitListeners.clear();
        resolveExit(stream.exitCode);
      },
    });

    return {
      id: entry.id,
      pid: entry.pid,
      terminal: useTerminal,
      service: spec.service,
      // THE SIZE THE PTY ACTUALLY HAS, asked of the pty rather than inferred from what was
      // requested. A caller that asked for nothing gets the opener's own default, and reading that
      // number back here is the only way to learn it without keeping a second copy of it -- and a
      // second copy of a default is a number that drifts silently the moment either side changes.
      //
      // Zero for a piped process, which has no terminal and therefore no size. That is a fact, not
      // a missing value: a caller must not record a width for something that has none.
      cols: useTerminal ? Number(child.cols) || 0 : 0,
      rows: useTerminal ? Number(child.rows) || 0 : 0,
      exited,
      // Kept with this birth even if the stream or live registry entry goes away.
      exitFact: () => stream.exitFact,
      ...(readiness ? { launcherReady: { result: readiness.result, cancel: readiness.cancel } } : {}),
      onOutput: (listener) => handleListeners.push(listener),
      write: (data) => (useTerminal ? child.write(data) : child.stdin?.write(data)),
    };
  }

  acknowledgeLauncher(agentId, body) { return this.#managed.acknowledgeLauncher(agentId, body); }

  /** Throws BEFORE anything is spawned or recorded. A refused start must leave no trace. */
  #refuseUnlessAllowed(spec) {
    const verdict = mayExecute(spec.fileText);
    if (!verdict.ok) {
      throw new Error(`aify-env refused to start ${spec.command}: ${verdict.reason}`);
    }
  }

  #spawnChild(spec, useTerminal, ownsGroup) {
    if (useTerminal) {
      // THE REQUESTED SIZE REACHES THE PTY. It did not until 2026-09-03: this call passed `cwd` and
      // `env` only, so a caller that asked for a 157-column terminal silently got the opener's
      // default, and `cols` was computed, carried across the wire and dropped one frame short of the
      // thing it describes. Nothing failed -- the terminal simply was not the size anyone asked for,
      // and every consumer downstream reasoned from a width that was never true.
      //
      // ONLY A POSITIVE SIZE IS FORWARDED, which is the whole subtlety. Callers send `0` for "I do
      // not know" (`Number(control.cols) || Number(launch.cols) || 0`), and the opener defaults with
      // `options?.cols ?? 120` -- `??` substitutes for null and undefined but NOT for zero. Passing
      // the zero through would therefore replace a sane default with a zero-width PTY: a fix that
      // made things worse. Omitting the key instead lets the default apply exactly as before.
      return this.#openTerminal(spec.command, spec.args ?? [], {
        cwd: spec.cwd,
        env: withoutPaneIdentity(spec.env),
        ...(Number(spec.cols) > 0 ? { cols: Number(spec.cols) } : {}),
        ...(Number(spec.rows) > 0 ? { rows: Number(spec.rows) } : {}),
      });
    }
    try {
      return this.#spawnProcess(spec.command, spec.args ?? [], {
        cwd: spec.cwd,
        env: withoutPaneIdentity(spec.env),
        // A detached POSIX child owns its group, but stays referenced and keeps its interactive pipes.
        ...(ownsGroup ? { detached: true } : {}),
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) { throw new SpawnFailure(error); }
  }

  /** Buffers for late subscribers, then fans out. Delivery is best-effort in both directions. */
  #makeEmitter(stream, handleListeners, id = "") {
    // ONE DECODER PER STREAM, and it is what stops a split character becoming mojibake.
    //
    // `String(chunk)` decoded every chunk on its own. On the pty path node-pty hands back a string
    // and that was a no-op -- but `child.stdout.on("data")` and `child.stderr.on("data")` deliver
    // BUFFERS, and a UTF-8 character straddling a read boundary is then decoded as two partial
    // sequences and arrives as replacement characters. Measured:
    //
    //     original      "progress: \u273b done \u2500 100%"
    //     String(chunk) "progress: \ufffd\ufffd done \u2500 100%"
    //
    // Agents print box-drawing, spinners and progress glyphs constantly and every one is multi-byte,
    // so the only question was where the read boundary fell. This is B3's "encoding issues", which
    // had no repro since May.
    //
    // ONE DECODER PER ATTACHMENT, and this factory is called ONCE PER STREAM to get it. The first
    // version of this fix called it once per PROCESS and attached the single closure to both
    // stdout and stderr -- so one decoder carried bytes across two byte sequences and could
    // splice stdout's partial character onto stderr's next chunk, inventing a character neither
    // sent. That is the defect this fix exists to remove, and it survived the fix by hiding
    // behind the `stream` parameter, which is the registry's per-PROCESS record and not an OS
    // stream. A decoder handed a string returns it unchanged, so the pty path is unaffected.
    const decoder = new StringDecoder("utf8");
    const deliver = (text) => {
      if (!text) return;
      // THE TITLE THE PROCESS SET, taken as it goes past. Only the process knows what it is doing, and
      // it says so in an OSC sequence that every terminal already honours -- so this reads what is
      // there rather than asking anyone. Best-effort by construction: a process that never sets a
      // title simply has none, which the view shows as empty rather than inventing something.
      if (id) {
        const title = lastTerminalTitle(text);
        if (title !== null) this.#registry.setTitle(id, title);
        // WHEN IT LAST SAID ANYTHING, taken at the one place every byte from every process passes
        // through. A view can then say which lanes are producing and which have gone quiet without
        // asking any service what its agents are doing -- which is the boundary this repo keeps.
        this.#registry.markActivity(id, Date.now());
      }
      // Keep the MOST RECENT bytes. Truncating from the other end gives a console the start of a
      // session and none of what is happening now, which is the half nobody needs.
      const grown = stream.buffer + text;
      // SET WHERE THE LOSS HAPPENS, not inferred later from a full-looking buffer. A buffer that is
      // exactly at the cap is indistinguishable from one that was trimmed, so a consumer guessing
      // from the length would call a complete history truncated on the run where it happened to fit.
      if (grown.length > this.#replayBytes) stream.truncated = true;
      stream.buffer = grown.slice(-this.#replayBytes);
      // COUNTED HERE, where every unit this process produces passes exactly once. It is what turns
      // "was there ever a resize" into "is the resize still inside what a subscriber would be sent".
      stream.producedTotal += text.length;
      stream.checkpoint?.feed(text);
      this.#screens.output(id, text);
      for (const listener of handleListeners) listener(text);
      for (const listener of stream.listeners) {
        try {
          listener(text);
        } catch {
          // A broken console must not be able to take down an agent.
        }
      }
    };

    const emit = (chunk) => deliver(typeof chunk === "string" ? chunk : decoder.write(chunk));
    // THE LAST BYTES, when the stream closes mid-character. Without this they are dropped in
    // silence -- not even a replacement character -- and the last thing a process said is what
    // `#registry.remove` calls the only way to tell a crash from a kill.
    emit.end = () => deliver(decoder.end());
    return emit;
  }

  /**
   * The two shapes a child can have, and the only place that difference is handled.
   *
   * Everything above this line is identical for a terminal and a pipe, which is the point: a caller
   * reading `start()` should not have to hold both variants in their head to follow the sequence.
   */
  #wireChild({ child, useTerminal, piped, makeEmit, finish }) {
    if (useTerminal) {
      child.onData(makeEmit());
      child.onExit((event) => {
        // Release what the terminal holds. MEASURED, so nobody has to trust it: on Windows ConPTY this
        // frees the MessagePort and does NOT free a PipeWrap, which is why a process that has spawned
        // one never exits by itself. Partial is worth doing — a long-running environment spawning
        // thousands of agents accumulates both otherwise — and partial is worth saying, because the
        // next person will otherwise assume this closed the whole hole. See README.
        try {
          child.destroy?.();
        } catch {
          // Already gone. The registry is the thing that had to be right, and finish() sees to that.
        }
        // node-pty hands BOTH, and the signal was dropped here until 2026-08-26.
        finish(event?.exitCode, event?.signal);
      });
      return;
    }
    piped.connect({ makeEmit, finish });
  }

  /** Is there anything to watch under this id? Asked by the request layer, which must answer 404
   * without subscribing — deciding whether a route exists should not have a side effect. */
  canStream(id) {
    return this.#streams.has(id);
  }

  /**
   * What a consumer needs to know BEFORE it trusts the replay it is about to receive.
   *
   * A CONSOLE CANNOT DRAW A SCREEN FROM BYTES ALONE, and until now bytes were all this feed sent.
   * Two facts are missing from them and neither can be inferred:
   *
   *   `cols`/`rows` -- THE PRODUCER'S GEOMETRY. Identical cursor-addressing bytes produce different
   *   screens at different widths, and not merely narrower ones: a row-1 overflow WRAPS onto row 2
   *   and collides with what belongs there. A consumer that guesses the width renders a different and
   *   wrong picture, so the width has to come from the side that owns the PTY. Zero for a piped
   *   process, which has no terminal and therefore no size -- a fact, not a missing value.
   *
   *   `truncated` -- WHETHER THE REPLAY IS A COMPLETE HISTORY. The buffer is capped and drops its
   *   head, which is fine for a log and wrong for a screen: the positioned text and SGR state that
   *   fell off the front cannot be recovered, so a reconstructed picture may be confidently wrong. A
   *   consumer told this can say "incomplete" instead of drawing something authoritative-looking.
   *
   * NULL for an unknown id, matching `subscribe`, so "no such process" stays distinguishable from
   * "a process that has produced nothing yet".
   */
  streamMeta(id) {
    const stream = this.#streams.get(id);
    return stream ? this.#meta(id, stream) : null;
  }

  #meta(id, stream) {
    // ASKED OF THE PTY, not of a copy taken at start. `resize()` changes the child's size, and a
    // stored number would be stale from the first resize onward -- which is the same argument the
    // start path already makes for reading `child.cols` rather than echoing what was requested. A
    // process whose child has been released reports 0, which is honest: nothing is running to have a
    // size.
    const child = this.#live.get(id) ?? null;
    return {
      cols: Number(child?.cols) || 0,
      rows: Number(child?.rows) || 0,
      truncated: stream.truncated === true,
      // SO A CONSUMER CAN TELL THAT `cols` AND `rows` ABOVE DO NOT DESCRIBE THE RETAINED BYTES.
      // Without it the meta frame is internally consistent and externally wrong: it reports the
      // geometry honestly and the replay honestly, and says nothing about the fact that they were
      // never true at the same moment.
      //
      // TRUE ONLY WHILE THE RESIZE IS STILL INSIDE THE REPLAY. The oldest retained unit sits at
      // `producedTotal - buffer.length`; a resize older than that was applied before anything a
      // subscriber will receive, so every unit it gets was written at the size it is told about.
      resized: stream.resizedAtTotal >= stream.producedTotal - stream.buffer.length
        && stream.resizedAtTotal >= 0,
      replayBytes: this.#replayBytes,
    };
  }

  /**
   * Watch a process's output: the recent buffer first, then everything new.
   *
   * Returns an unsubscribe function, or NULL when there is no such process. A caller has to be able to
   * tell "no such process" from "a process that has produced nothing yet" — one is a 404 and the other
   * is an open stream, and conflating them makes a console show empty for a reason nobody can see.
   */
  subscribe(id, listener, onExit, onResize) {
    const stream = this.#streams.get(id);
    return stream ? this.#attach(stream, listener, onExit, onResize, true) : null;
  }

  /** What a process's screen shows as text (`ScreenCheckpoint.text`), or null with no checkpoint. */
  screenText(id) {
    return this.#streams.get(id)?.checkpoint?.text() ?? Promise.resolve(null);
  }

  screenSightings() { return this.#screens.sightings(); }

  screenActivity(id) { return this.#screens.current(id); }

  inputSight(id) { return this.#screens.inputSight(id); }

  /** Context room shown by the live console of one agent lifetime (`lib/context-footer.mjs`). */
  screenContext(lifetime) { return this.#screens.context(lifetime); }

  watchScreen(id, reader) { return this.#screens.watch(id, reader); }

  /**
   * Subscribe as a SCREEN: `onMeta` first, then either the checkpointed screen or today's replay, then
   * live output, resizes and exit -- the order the output route writes them.
   *
   * THE HOLD IS WHAT MAKES IT EXACT. The checkpoint's snapshot resolves later, after the emulator has
   * parsed up to the moment this was called, and output and resizes keep arriving meanwhile. They are
   * held, and when the snapshot lands its `at` and `resizes` say which of them it already includes:
   * the rest are delivered in order, then the subscriber goes live. Nothing is skipped and nothing is
   * delivered twice, and a test drives that with output flowing and compares screens.
   *
   * WITHOUT A CHECKPOINT, or when one cannot be taken, it is `streamMeta` and `subscribe` unchanged.
   *
   * @returns {Function|null} unsubscribe, or null when there is no such process
   */
  subscribeScreen(id, { onMeta, onOutput, onExit, onResize }) {
    const stream = this.#streams.get(id);
    if (!stream) return null;
    const replay = () => {
      onMeta(this.#meta(id, stream));
      return this.#attach(stream, onOutput, onExit, onResize, true);
    };
    if (!stream.checkpoint) return replay();

    const held = [];
    const holdOutput = (text) => held.push({ text, end: stream.producedTotal });
    const holdResize = (size) => held.push({ size, seq: stream.resizes });
    stream.listeners.add(holdOutput);
    stream.resizeListeners.add(holdResize);
    let left = false;
    let live = null;
    stream.checkpoint.snapshot().then((snap) => {
      stream.listeners.delete(holdOutput);
      stream.resizeListeners.delete(holdResize);
      if (left) return;
      if (!snap) {
        live = replay();
        return;
      }
      // THE GEOMETRY THE SCREEN WAS TAKEN AT, which a held resize may since have moved. The replay
      // facts stay honest and `checkpoint` is what makes this sound (`screen-baseline.mjs`).
      onMeta({ ...this.#meta(id, stream), cols: snap.cols, rows: snap.rows, checkpoint: true });
      if (snap.data) onOutput(snap.data);
      for (const event of held) {
        if (event.size && event.seq > snap.resizes) onResize?.(event.size);
        if (!event.size && event.end > snap.at) onOutput(event.text);
      }
      live = this.#attach(stream, onOutput, onExit, onResize, false);
    }).catch(() => {
      // A subscriber that threw is its own failure. It must not become an unhandled rejection in the
      // process that owns every agent's terminal.
    });
    return () => {
      left = true;
      stream.listeners.delete(holdOutput);
      stream.resizeListeners.delete(holdResize);
      live?.();
    };
  }

  #attach(stream, listener, onExit, onResize, replay) {
    if (replay && stream.buffer) {
      try {
        listener(stream.buffer);
      } catch {
        // A subscriber that throws on its replay still gets the live feed; its failure is its own.
      }
    }
    stream.listeners.add(listener);

    // EXIT IS OPTIONAL, because every caller before this passed one argument and most want output
    // alone. A consumer driving an agent's lifecycle needs it: without exit on the wire, a delegated
    // process that died is indistinguishable from one that is thinking.
    if (typeof onExit === "function") {
      // THE FLAG, NOT THE CODE. This read `stream.exitCode !== null`, which was a correct test only
      // while the code was coerced to 0 -- now that a signalled process keeps its null code, testing
      // the code would leave every SIGKILLED process looking live to a late subscriber, on a stream
      // that never ends. That is the exact failure this whole change exists to end, so the fix must
      // not reintroduce it one function away.
      if (stream.exited) {
        // Already gone. Told immediately rather than left on a silent stream, which is the normal case
        // for a console that attaches late.
        queueMicrotask(() => {
          try { onExit(stream.exitCode, stream.exitSignal); } catch { /* its own failure */ }
        });
      } else {
        stream.exitListeners.add(onExit);
      }
    }

    // OPTIONAL, like `onExit`, so every existing caller is untouched. A consumer that does not model
    // a screen has no use for a geometry change.
    if (typeof onResize === "function") stream.resizeListeners.add(onResize);

    return () => {
      stream.listeners.delete(listener);
      if (onExit) stream.exitListeners.delete(onExit);
      if (onResize) stream.resizeListeners.delete(onResize);
    };
  }

  /**
   * Send input to a process.
   *
   * Refuses an unknown id rather than dropping the bytes. A console typing into a process that has
   * gone must be told, or the operator types into a void and concludes the agent is ignoring them.
   *
   * @param {string|Buffer} data a STRING is text and is encoded by the writer; a BUFFER is bytes and
   *   is handed over as they are. Which one it should be is the sender's to say, never this
   *   method's -- see `lib/input-encoding.mjs` for the measurement that settled it.
   * @returns {{ok: boolean, written: true|false|"unknown", error?: string}} `written` false: refused before any byte;
   *   "unknown": the write threw, so some bytes may have gone.
   */
  write(id, data, viewer = "") {
    const child = this.#live.get(id);
    if (!child) return { ok: false, written: false, error: `no such process: ${id}` };
    const owed = this.#streams.get(id)?.sizeOwner.sizeBeforeInput(viewer);
    // A REFUSED OWED RESIZE WITHHOLDS THE KEY: written anyway, it lands at another viewer's size.
    const given = owed ? this.resize(id, owed.cols, owed.rows, viewer) : { ok: true };
    if (!given.ok) return { ok: false, written: false, error: `could not give the terminal ${viewer}'s size first: ${given.error}` };
    const write = typeof child.write === "function" ? (bytes) => child.write(bytes)
      : child.stdin ? (bytes) => child.stdin.write(bytes) : null;
    if (!write) return { ok: false, written: false, error: `process ${id} has no input channel` };
    try {
      write(data);
      return { ok: true, written: true };
    } catch (error) {
      return { ok: false, written: "unknown", error: error.message };
    }
  }

  /**
   * Resize a process's terminal.
   *
   * A piped process has no terminal, and saying so is the point. Accepting the request silently would
   * let a console believe it had set a width while the agent kept wrapping at the default, with
   * nothing anywhere explaining the difference.
   *
   * Dimensions are validated here rather than passed through: a zero or negative winsize has thrown
   * out of node-pty's ioctl before, and a console sending one should be told rather than taking the
   * environment down with it.
   *
   * @returns {{ok: boolean, error?: string}}
   */
  resize(id, cols, rows, viewer = "") {
    const child = this.#live.get(id);
    if (!child) return { ok: false, error: `no such process: ${id}` };
    if (typeof child.resize !== "function") {
      return { ok: false, error: `process ${id} has no terminal to resize` };
    }
    for (const [name, value] of [["cols", cols], ["rows", rows]]) {
      if (!Number.isInteger(value) || value <= 0 || value > 10_000) {
        return { ok: false, error: `${name} must be a positive integer, got ${JSON.stringify(value)}` };
      }
    }
    try {
      child.resize(cols, rows);
    } catch (error) {
      return { ok: false, error: error.message };
    }
    // AFTER THE PTY HAS ACTUALLY TAKEN IT, never before: a refused resize must not tell a console the
    // geometry changed, or it reflows a screen the process is still painting at the old width. The
    // same moment is when the retained bytes stop describing the current size -- recorded here for
    // the same reason and with the same ordering.
    const stream = this.#streams.get(id);
    // WHERE IN THE OUTPUT THIS HAPPENED, so a subscriber can be told whether its replay straddles it.
    if (stream) {
      stream.sizeOwner.resized(viewer, cols, rows);
      stream.resizedAtTotal = stream.producedTotal;
      stream.resizes += 1;
      stream.checkpoint?.resize(cols, rows);
    }
    for (const listener of stream?.resizeListeners ?? []) {
      try {
        listener({ cols, rows });
      } catch {
        // A console that throws on a resize keeps its stream; its failure is its own.
      }
    }
    return { ok: true };
  }

  /** Stop the exact spawned child; keep all custody until its end is verified. */
  async stop(id, options = {}) {
    const child = this.#live.get(id);
    const stopping = this.#stops.get(id);
    if (!child && !stopping?.ownsGroup) { this.#release(id, "stopped"); return { stopped: true, problem: "" }; }
    if (!stopping) return { stopped: false, problem: "execution-unknown: no stop witness for held child" };
    const answer = await stopping.run(options);
    if (answer.stopped === true && (!this.#live.has(id) || this.#live.get(id) === child)) {
      this.#managed.end(id);
      this.#release(id, "stopped");
    }
    return answer;
  }

  /**
   * Tell this environment what the caller now calls a process it owns.
   *
   * A pass-through to the registry, exposed because the protocol layer talks to the runner and
   * never reaches past it -- the same reason `list()` exists.
   *
   * @returns {boolean} whether the process was found
   */
  relabel(id, label) {
    return this.#registry.setLabel(id, label);
  }

  /**
   * Let go of a process WITHOUT killing anything: the registry entry, the live handle, the buffer.
   *
   * THE HALF OF `stop()` THAT IS SAFE TO RUN ON SOMETHING ALREADY DEAD, and the reason it now exists.
   * The reaper reaps entries it has PROVEN dead -- `process.kill(pid, 0)` threw ESRCH -- and then
   * called `stop()`, whose last two acts are `child.kill()` and `taskkill /PID <pid> /T /F` against
   * that very pid. Against a dead process neither can achieve anything. On Windows both can do harm,
   * and the first is the worse one -- traced through node-pty 1.1.0's own source in this repo:
   *
   *   windowsPtyAgent.js:133  kill() under ConPTY forks `conpty_console_list_agent` with `_innerPid`
   *   conpty_console_list_agent.js:13  that helper calls getConsoleProcessList(shellPid), which
   *                             ATTACHES TO THE CONSOLE OF THAT PID and lists everything in it
   *   windowsPtyAgent.js:141  consoleProcessList.forEach(pid => process.kill(pid))
   *
   * Every pid in the returned list is killed. When `_innerPid` is ALIVE that list is this pty's own
   * console and the behaviour is correct. When it is DEAD -- which is precisely the case the reaper
   * hands over -- Windows may already have recycled the number onto another agent's process, the
   * helper attaches to THAT console, and node-pty kills its occupants. `taskkill /T` carries the same
   * recycling exposure a second time, on the tree of whatever now owns the pid.
   *
   * This repo's sibling already learned that lesson. aify-comms guards its own kill-by-pid fallback
   * with an identity check and says why: "the window where Windows may have RECYCLED it onto a live
   * sibling agent's worker". The reaper here had no such guard and did not need one -- it needs to
   * not kill at all.
   */
  #release(id, reason) {
    const child = this.#live.get(id);
    // RECORDING POLICY: once a stop was asked for, the record says `stopped`, even when the reaper's sweep lets the
    // child go before the stop completes. Read before the stop's witness is deleted.
    const recorded = this.#stops.get(id)?.requested === true ? "stopped" : reason;
    this.#live.delete(id);
    this.#exits.delete(id); // a stop already holds its own copy
    this.#stops.delete(id);
    this.#inFlight.release(id);
    // NO CODE AND NO SIGNAL, deliberately. This runs when the reaper found a corpse or a caller asked
    // for a stop; neither observed the exit, and recording a zero here would turn "we found it gone"
    // into "it exited cleanly" -- the exact collapse the two fields exist to prevent.
    //
    // BUT THE LAST WORDS ARE STILL KNOWN, and that distinction is the point. The exit code is
    // genuinely unavailable here -- nobody watched the process end. The output is not: it is sitting
    // in the replay buffer this very function is about to delete. Dropping it threw away the only
    // evidence a reaped death ever leaves.
    //
    // Found the hard way on 2026-08-26: two workers died as `found already gone` twelve seconds after
    // a sibling died as `exited 1`, and the panel could show the sibling's final frame and nothing at
    // all for the two that mattered -- while their bytes were in memory the whole time.
    //
    // THE REASON IS RECORDED INSTEAD, and it is the discriminator the first real reading needed. On
    // 2026-08-26 the panel showed two deaths as "no exit reported", which already proved they were
    // REMOVED rather than observed exiting -- but not by whom. "somebody asked for a stop" and "the
    // reaper found a corpse" are different incidents with different culprits, and the record could not
    // tell them apart.
    this.#registry.remove(id, {
      atMs: Date.now(),
      reason: recorded,
      lastOutput: this.#streams.get(id)?.buffer ?? "",
    });
    this.#retireRecord(id);
    this.#screens.end(id);
    this.#streams.get(id)?.checkpoint?.dispose();
    // Buffers must not outlive the processes they belong to, or a long-running environment accumulates
    // one per process it has ever started: a leak with a slow fuse.
    this.#streams.delete(id);
    return child;
  }

  #retireRecord(id) {
    if (!this.#ownedRecord) { if (this.#ownedFile) recordStopped(this.#ownedFile, id); return; }
    const expected = this.#recorded.get(id);
    if (expected && this.#ownedRecord.retire([expected]).ok) this.#recorded.delete(id);
  }

  /** Shutdown retries only exact rows whose owned child/group was already released, never a shared keep snapshot. */
  retireEndedRecords() {
    if (!this.#ownedRecord) return { ok: true, written: false };
    const ended = [...this.#recorded].filter(([id]) => !this.#live.has(id));
    const result = this.#ownedRecord.retire(ended.map(([, row]) => row));
    if (result.ok) for (const [id] of ended) this.#recorded.delete(id);
    return result;
  }

  /** Public form of the above, for a caller that has already established the process is gone. */
  release(id) {
    const stopping = this.#stops.get(id);
    if (stopping?.ownsGroup && !stopping.canRelease()) return false;
    const stream = this.#streams.get(id);
    // Publish the known absence before ending readiness. A missing callback cannot name an exit code.
    if (stream?.exitFact === null) {
      stream.exitFact = Object.freeze({ code: null, signal: '', stopRequested: stopping?.requested === true, observed: false });
    }
    this.#managed.end(id);
    this.#release(id, "reaped");
    // AND ITS EXIT LISTENERS ARE TOLD, with no code and no signal because nobody watched it end.
    // `#release` deleted the stream and fired nothing, so a consumer carrying this process -- the
    // aify-comms plugin forgets the terminal and sends the exit marker from its listener -- never
    // learned it was gone, and the service kept a dead worker attached. ONCE: marked exited and
    // cleared, so a close event that still arrives for this child finds nobody left to tell.
    if (!stream || stream.exited) return;
    stream.exited = true;
    for (const onExit of stream.exitListeners) {
      try { onExit(null, ""); } catch { /* a broken listener must not stop the others being told */ }
    }
    stream.exitListeners.clear();
  }

  /**
   * Which instance of this environment minted the handles it is holding.
   *
   * A consumer keeps a handle across a restart -- aify-comms does it deliberately, holding a
   * terminal open rather than calling a live process dead while this environment is away. The id
   * carries the instance so a stale handle cannot match; this exists so an answer can NAME the
   * instance, which is the difference between \"your handle is old\" and \"that process is gone\".
   */
  instance() {
    return this.#registry.instance;
  }

  list() {
    return this.#registry.list();
  }

  /** Internal teardown view: pending handles are never public success entries. */
  shutdownView() {
    return {
      list: () => [...this.list(), ...this.#inFlight.list()],
      stop: (id, options) => this.#inFlight.stop(id, options) ?? this.stop(id, options),
    };
  }

  /**
   * What this environment has started and when one last exited. Distinct from `list()`, which is
   * only what it holds NOW -- and an empty `list()` is the state an operator misreads as a fault.
   */
  history() {
    return this.#registry.history;
  }
}
