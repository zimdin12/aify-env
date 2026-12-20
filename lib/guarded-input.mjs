// A guarded input (#74): text written to a managed agent's terminal only if, at the moment of writing, it is still the
// lifetime the sender saw idle and this host sees that lifetime idle too. aify-comms uses it for deferred
// self-compaction, where text typed into a turn that has started since would land in the wrong place.
//
// CHECK AND WRITE ARE ONE SYNCHRONOUS STEP. Turn events, screen reads and lifetime ends all arrive on this event loop,
// so none of them can land between the last check and the write. Nothing here waits, retries or keeps a timer.
//
// EVERY ANSWER SAYS WHETHER A BYTE WENT. `written: false` with a refusal code is proven: nothing was written, and the
// sender may decide again later. `written: true` means the bytes reached the terminal while this host saw the lifetime
// idle; it does not mean the runtime acted on them. `written: "unknown"` means the write threw and some bytes may have
// gone, so it must never be replayed.

import { HARNESS_RUNTIME } from "./agent-definition-requests.mjs";
import { manifestForRuntime, viewportPromptRules } from "./harness-screens/screen-rules.mjs";

export const INPUT_GUARD_VERSION = 1;

/** The refusal codes agreed with aify-comms; each one means nothing was written. */
export const REFUSAL = Object.freeze({
  NOT_IDLE: "not-idle", // the lifetime is current but not idle as this host sees it now; a later change may cure it
  LIFETIME_ENDED: "lifetime-ended", // the guard's lifetime is not the one this terminal now carries
  GUARD_INVALID: "guard-invalid", // the request is malformed or names a version this host does not know
  WRITE_REFUSED: "write-refused", // the terminal refused before any byte (no input channel, a refused owed resize)
});

const text = (value) => typeof value === "string" && value.trim() !== "";

/** What is wrong with a guarded input's text and guard, or "" when nothing is. */
function guardProblem(input, guard) {
  if (typeof input !== "string" || input === "") return "the input names no text";
  if (!guard || typeof guard !== "object" || Array.isArray(guard)) return "the input carries no guard";
  if (!Number.isSafeInteger(guard.version) || guard.version !== INPUT_GUARD_VERSION) return `guard version ${JSON.stringify(guard.version)} is not ${INPUT_GUARD_VERSION}`;
  if (!text(guard.agentId) || !text(guard.lifetime)) return "the guard names no agent or lifetime";
  if (guard.require !== "idle") return `the guard requires ${JSON.stringify(guard.require)}, not "idle"`;
  return "";
}

const refused = (refusal, detail) => ({ written: false, refusal, detail });

/**
 * Why `agentId`'s `lifetime` on Runner process `handle` cannot take a guarded input now, as a refusal, or null when it
 * can. THE ONE RULE: the guard judges a write by it, and InputReadiness counts each time it starts to hold.
 *
 * @param {{inputFacts: (agentId: string) => {lifetime: string, handle: string, turnClosed: boolean}|null}} stateHost
 * @param {{inputSight: (handle: string) => {lifetime: string|null, state: string, rule?: string, quiet: boolean,
 *   prompt: boolean}|null}} runner
 */
export function notReady({ stateHost, runner }, handle, agentId, lifetime) {
  const facts = stateHost.inputFacts(agentId);
  if (!facts || facts.lifetime !== lifetime) return refused(REFUSAL.LIFETIME_ENDED, "the guard's lifetime is not the agent's current one here");
  if (facts.handle !== handle) return refused(REFUSAL.LIFETIME_ENDED, "the terminal no longer carries the guard's lifetime");
  if (!facts.turnClosed) return refused(REFUSAL.NOT_IDLE, "this host has not seen the agent's turn close");
  const sight = runner.inputSight(handle);
  if (!sight || sight.lifetime !== lifetime) return refused(REFUSAL.NOT_IDLE, "no screen of this lifetime is seen");
  if (!sight.quiet) return refused(REFUSAL.NOT_IDLE, "the screen has changed since it was last read");
  if (sight.state !== "idle") return refused(REFUSAL.NOT_IDLE, `the screen shows ${sight.state}${sight.rule ? ` (${sight.rule})` : ""}`);
  // The word can be idle with no prompt on its rows (the idle fallback, an idle title, a skipped read keeping a word).
  if (sight.prompt !== true) return refused(REFUSAL.NOT_IDLE, "the latest read of the screen shows no prompt on its rows");
  return null;
}

/**
 * Write `input` to the Runner process `handle` only if the guard holds now.
 *
 * A not-idle refusal carries the lifetime and its `readyEdge` at this decision, so the service re-offers only after a
 * later edge (InputReadiness), whichever of the refusal and the edge's frame reaches it first.
 *
 * @param {{edge: (lifetime: string) => number}} readiness
 * @param {{write: (handle: string, data: string, viewer: string) => {ok: boolean, written: true|false|"unknown", error?: string}}} runner
 * @returns {{written: true} | {written: false, refusal: string, detail: string, lifetime?: string, readyEdge?: number}
 *   | {written: "unknown", detail: string}}
 */
export function guardedWrite({ stateHost, runner, readiness }, handle, input, viewer, guard) {
  const problem = guardProblem(input, guard);
  if (problem) return refused(REFUSAL.GUARD_INVALID, problem);
  const refusal = notReady({ stateHost, runner }, handle, guard.agentId, guard.lifetime);
  if (refusal?.refusal === REFUSAL.NOT_IDLE) return { ...refusal, lifetime: guard.lifetime, readyEdge: readiness.edge(guard.lifetime) };
  if (refusal) return refusal;
  const result = runner.write(handle, input, viewer);
  if (result?.ok === true && result.written === true) return { written: true };
  if (result?.written === false) return refused(REFUSAL.WRITE_REFUSED, String(result.error ?? "the terminal refused the input"));
  return { written: "unknown", detail: String(result?.error ?? "the write gave no answer") };
}

/**
 * The runtimes a guarded input can be judged for, by the names aify-comms uses: those whose manifest shows a prompt on the
 * rows (viewportPromptRules). A runtime that proves idle only by its title is never one.
 */
export const GUARDED_RUNTIMES = Object.freeze(Object.values(HARNESS_RUNTIME)
  .filter((runtime) => viewportPromptRules(manifestForRuntime(runtime)).size > 0).sort());

/** The guarded write bound to this host's state, Runner and readiness, or null when any of them is absent. */
export function hostGuardedWrite({ stateHost, runner, readiness }) {
  if (typeof stateHost?.inputFacts !== "function" || typeof runner?.inputSight !== "function"
    || typeof readiness?.edge !== "function") return null;
  return (handle, input, viewer, guard) => guardedWrite({ stateHost, runner, readiness }, handle, input, viewer, guard);
}
