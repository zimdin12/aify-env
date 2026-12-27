// One managed terminal's screen, watched: what it shows now, and a report when that changes.
//
// WHAT IT KEEPS. The current observation -- `{state, rule, observedAt}`, where `observedAt` is when
// this host first saw the state -- which every liveness frame repeats, and which a change reports at
// once through `report`. `idle`, `working`, `blocked` and `shell` are the only states it reports; a rule that
// asks for no update (Herdr's `skip_state_update`, e.g. a transcript viewer) changes nothing.
//
// WHEN IT LOOKS. Output schedules an evaluation at most every THROTTLE_MS (a spinner repaints many
// times a second, and a debounce that restarts on every chunk would never fire while an agent works).
// A chunk that sets a title looks sooner -- as soon as the throttle allows -- because the title is
// the strongest signal Claude and Codex give. A screen that is not changing is never read.
//
// HERDR'S PENDING-IDLE HOLD (pane/agent_detection.rs): `working` to an idle that nothing on screen
// shows (no visible idle, no visible blocker) is published only after three more confirmations 100ms
// apart, or 700ms, whichever comes first -- the gap between two tool calls is not an idle agent.
//
// NO SCREEN, NO CLAIM. When the host cannot read the screen (no checkpoint, or it went away) the
// observation is dropped, so liveness frames stop repeating something nobody is looking at any more.

import { evaluateScreen, manifestForRuntime, promptIsEmpty, screenText, viewportPromptRules } from "./screen-rules.mjs";
import { withBackgroundShell } from "./background-shell.mjs";
import { folderTrustStep } from './folder-trust.mjs';

export const THROTTLE_MS = 250;
export const PENDING_IDLE_RECHECK_MS = 100;
const PENDING_IDLE_CAP_MS = 700;
const PENDING_IDLE_CONFIRMATIONS = 3;
const REPORTED = new Set(["idle", "working", "blocked", "shell"]);
// Herdr's name for "no rule matched on a known runtime", so the service can say why a state is idle.
const FALLBACK_RULE = "default_known_agent_idle_fallback";
const OSC = `${String.fromCharCode(27)}]`;

/**
 * Watch one terminal, or null when its runtime has no manifest (nothing is evaluated for it).
 *
 * @param runtime  the runtime the launch answer named
 * @param read     () => Promise<{rows, dim, cursor, title, progress}|null>, the host's screen text for the process
 *                 (ScreenCheckpoint.text)
 * @param onChanged  (activity, outputAt) => void, receives a changed finding or null on loss, and when the first output
 *                 that reading covers arrived (null when none did), so a late report can say which step was late (#63)
 * @param onScreen (screen) => void, handed each screen text this reads (screen-answers.mjs answers dialogs on it);
 *                 a throw is contained, so an answer cannot stop the state being watched
 * @param onReady  () => void, told each time the screen becomes ready for a guarded input (#74): the word idle, the
 *                 latest read showing a prompt, no read pending. Once per change to ready, never while it stays so.
 */
export function observeScreen({
  runtime, read, onChanged = () => {}, onScreen = null, onReady = () => {},
  now = Date.now, schedule = setTimeout, cancel = clearTimeout, throttleMs = THROTTLE_MS,
}) {
  const manifest = manifestForRuntime(runtime);
  if (!manifest || typeof read !== 'function') return null;
  // A runtime whose manifest has none is never ready for a guarded input: nothing on its rows proves a prompt.
  const promptRules = viewportPromptRules(manifest);

  let current = null;
  let disposed = false;
  let timer = null;
  let due = Infinity;
  let reading = false;
  let again = false;
  let lastReadAt = -Infinity;
  let holdStartedAt = null;
  let confirmations = 0;
  // When the first output no read has covered arrived, and the same for the reading in hand; a held idle keeps its first.
  let unreadSince = null;
  let outputAt = null;
  // WHETHER THE LATEST READ SHOWED AN EMPTY PROMPT ON ITS ROWS (#74): the picked rule is one of `promptRules`, its input
  // area holds nothing typed (promptIsEmpty), and no output arrived during the read; judged on that read alone. The reported word can outlive it (a skipped or unknown read keeps the last word; the idle fallback needs no
  // prompt; an idle title can stay over any rows), so a guarded input asks this instead. Any read that shows none, an unreadable screen and any new output clear it. Today
  // a pending read (`quiet`) and a lost sight also refuse those last two, and no skipped rule is idle; this stays right
  // on its own if either changes.
  let prompt = false;
  let ready = false;

  const wake = (delay) => {
    if (disposed) return;
    if (reading) { again = true; return; }
    const at = now() + delay;
    if (timer && due <= at) return;
    if (timer) cancel(timer);
    due = at;
    timer = schedule(evaluate, Math.max(0, delay));
    timer?.unref?.();
  };

  async function evaluate() {
    timer = null;
    due = Infinity;
    reading = true;
    lastReadAt = now();
    if (holdStartedAt === null) outputAt = unreadSince;
    unreadSince = null;
    let seen = null;
    try { seen = await read(); } catch { seen = null; }
    reading = false;
    if (disposed) return;
    if (!seen) {
      prompt = false;
      const hadSight = current !== null;
      current = null;
      holdStartedAt = null;
      if (hadSight) changed();
    } else {
      const screen = screenText(seen.rows);
      const detection = withBackgroundShell(manifest.id, evaluateScreen(manifest, { screen, title: seen.title, progress: seen.progress }), screen);
      if (manifest.id === 'claude' && detection.state === 'blocked' && folderTrustStep(screen)) detection.rule = 'folder-trust';
      // Output during this read means it may not show the screen as it now stands, and a draft is no empty prompt.
      prompt = !again && detection.state === 'idle' && promptRules.has(detection.rule) && detection.skipStateUpdate !== true
        && promptIsEmpty(manifest, detection.rule, { screen, dim: seen.dim, cursor: seen.cursor });
      settle(detection);
      try { onScreen?.(screen); } catch { /* A reader cannot stop observations. */ }
    }
    if (again) {
      again = false;
      wake(throttleMs);
    }
    const nowReady = prompt && current?.state === "idle" && timer === null;
    if (nowReady && !ready) { try { onReady(); } catch { /* A reader cannot stop observations. */ } }
    ready = nowReady;
  }

  function settle(detection) {
    if (detection.skipStateUpdate || !REPORTED.has(detection.state)) return;
    // `shell` IS AN IDLE VERDICT WEARING ANOTHER NAME (background-shell.mjs refines one), so it has
    // to serve the same wait. Keying on the literal `idle` let a working agent be reported as
    // `shell` from a single mid-turn repaint, which is the case this debounce exists for -- the
    // rename walked straight past it (external review 2026-09-21, finding F).
    const settledFromIdle = detection.state === "idle" || detection.state === "shell";
    const plainIdle = current?.state === "working" && settledFromIdle
      && !detection.visibleIdle && !detection.visibleBlocker;
    if (plainIdle) {
      if (holdStartedAt === null) {
        holdStartedAt = now();
        confirmations = 0;
        wake(PENDING_IDLE_RECHECK_MS);
        return;
      }
      if (now() - holdStartedAt < PENDING_IDLE_CAP_MS && ++confirmations < PENDING_IDLE_CONFIRMATIONS) {
        wake(PENDING_IDLE_RECHECK_MS);
        return;
      }
    }
    holdStartedAt = null;
    confirmations = 0;
    const rule = detection.rule ?? FALLBACK_RULE;
    if (current?.state === detection.state) {
      if (current.rule !== rule) { current = { ...current, rule }; changed(); }
      return;
    }
    current = { state: detection.state, rule, observedAt: new Date(now()).toISOString() };
    changed();
  }

  function changed() {
    try { onChanged(current ? { ...current } : null, outputAt); } catch { /* A reader cannot stop observations. */ }
  }

  return {
    /** The process produced output. Cheap: at most it arms a timer. */
    noteOutput(chunk) {
      prompt = false;
      ready = false;
      unreadSince ??= now();
      const sooner = String(chunk ?? "").includes(OSC);
      wake(sooner ? lastReadAt + throttleMs - now() : throttleMs);
    },
    /** The current observation, or null when there is none. */
    current: () => (current ? { ...current } : null),
    /** Whether the observation is the screen as it stands: no read pending or in flight. Output since the last read, an
     *  idle still being held and output during a read each leave a read pending. */
    quiet: () => !disposed && timer === null && !reading,
    /** Whether the latest read showed a prompt, with no output since (#74). Not the reported word: see `prompt` above. */
    prompt: () => !disposed && prompt,
    dispose() {
      disposed = true;
      if (timer) cancel(timer);
      timer = null;
      current = null;
    },
  };
}
