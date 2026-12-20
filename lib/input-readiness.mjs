// When each managed lifetime becomes ready for a guarded input (#74), counted, so aify-comms can tell a wake it has not
// used from one that arrived before its refusal.
//
// THE COUNT. `readyEdge` starts at 0 for each lifetime and goes up by one each time the guard's own rule
// (guarded-input.mjs notReady) starts to hold: never while it keeps holding, and whichever of the screen's read and the
// turn event completes it last. A not-idle refusal carries the edge at its decision; the service re-offers once it has
// seen a higher one for the same lifetime, whatever order the refusal and the frame reach it in.
//
// WHO TELLS IT. The screen, when the observer finds the prompt on the rows again (`screenReady`); the turn events, when
// one applies (`turnApplied`). Each frame goes to the watchers of the lifetime's handle: the plugin carrying that
// terminal. Nothing here waits, polls or keeps a timer.

import { notReady } from "./guarded-input.mjs";

export class InputReadiness {
  #stateHost;
  #runner;
  /** lifetime -> {agentId, edge, ready}; only each agent's current lifetime is kept. */
  #lifetimes = new Map();
  /** Runner handle -> the functions told of each edge for the lifetime it carries. */
  #watchers = new Map();

  constructor({ stateHost, runner }) {
    this.#stateHost = stateHost;
    this.#runner = runner;
  }

  /** The lifetime's count so far: 0 until it first becomes ready. */
  edge(lifetime) { return this.#lifetimes.get(lifetime)?.edge ?? 0; }

  /** Tell `fn({lifetime, readyEdge})` each edge of the lifetime on `handle`. Returns the unwatch. */
  watch(handle, fn) {
    const set = this.#watchers.get(handle) ?? new Set();
    set.add(fn);
    this.#watchers.set(handle, set);
    return () => { set.delete(fn); if (!set.size && this.#watchers.get(handle) === set) this.#watchers.delete(handle); };
  }

  /**
   * The screen on `handle` has just found a prompt again. It had none in between (new output clears it), so if the rule
   * holds now this is a new edge even when it held before the output.
   */
  screenReady(handle) {
    const agentId = this.#stateHost.agentOfHandle?.(handle);
    if (agentId) this.#judge(agentId, true);
  }

  /** A turn event applied for `agentId`: the turn closing can be what completes the rule. */
  turnApplied(agentId) { this.#judge(agentId, false); }

  #judge(agentId, screenEdge) {
    const facts = this.#stateHost.inputFacts?.(agentId);
    if (!facts) return;
    for (const [lifetime, entry] of this.#lifetimes) if (entry.agentId === agentId && lifetime !== facts.lifetime) this.#lifetimes.delete(lifetime);
    const entry = this.#lifetimes.get(facts.lifetime) ?? { agentId, edge: 0, ready: false };
    this.#lifetimes.set(facts.lifetime, entry);
    const ready = notReady({ stateHost: this.#stateHost, runner: this.#runner }, facts.handle, agentId, facts.lifetime) === null;
    if (ready && (screenEdge || !entry.ready)) {
      entry.edge += 1;
      for (const fn of [...(this.#watchers.get(facts.handle) ?? [])]) {
        try { fn({ lifetime: facts.lifetime, readyEdge: entry.edge }); } catch { /* a watcher cannot stop the count */ }
      }
    }
    entry.ready = ready;
  }
}
