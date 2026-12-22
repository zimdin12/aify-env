// A dedicated lifecycle pass. Definition edits remain a separate queue.
import { LIFECYCLE_ACTIONS, validRequest } from '../../agent-lifecycle.mjs';
import { claimBatch } from './request-claim.mjs';

/**
 * The answer for a request this host cannot run (an action this aify-env predates, a malformed row), judged before
 * execute is called, so nothing has been done for it. Reported, it costs that request alone.
 */
function cannotRun(request) {
  const action = request?.action;
  const unknown = LIFECYCLE_ACTIONS.includes(action) ? ''
    : `; ${JSON.stringify(action)} is not an action this aify-env runs (${LIFECYCLE_ACTIONS.join(', ')})`;
  return { status: 'refused', outcome: `invalid lifecycle request${unknown}`, resultLifetime: null, finishedAt: new Date().toISOString() };
}

//: Refusals that say the service stamped the request from an older copy of this host's definitions.
const OLD_COPY = new Set(['revision-moved', 'incarnation-moved', 'store-moved']);

export class LifecycleSync {
  #api; #lifecycle; #machineId; #mayExecute; #plugin; #onChanged; #sendDefinitions;
  #pendingStarts = new Map();
  state = { requestsHandled: 0, lastError: '', accepted: null };
  constructor({ api, lifecycle, machineId, mayExecute = () => true, plugin = null, onChanged = () => {}, sendDefinitions = async () => {} }) {
    this.#api = api; this.#lifecycle = lifecycle; this.#machineId = machineId; this.#mayExecute = mayExecute;
    this.#plugin = plugin; this.#onChanged = onChanged; this.#sendDefinitions = sendDefinitions;
  }
  async pass(environmentId, { signal } = {}) {
    let batch;
    try {
      if (!this.#mayExecute()) return { outcome: 'detaching' };
      // THE ACTIONS THIS HOST RUNS travel with the claim, so the service hands it nothing it cannot run.
      batch = await claimBatch(() => this.#api.claimLifecycleRequests(
        environmentId, this.#machineId, [...LIFECYCLE_ACTIONS], ['automatic-start-v1'], { signal }), 'lifecycle');
      this.state.accepted = true;
      let processed = 0;
      for (const request of batch.requests) {
        if (!this.#mayExecute() || signal?.aborted) return { outcome: 'detaching' };
        if (this.#pendingStarts.has(request?.id)) continue;
        await this.#reportOrDefer(environmentId, request, signal);
        processed++;
      }
      this.state.lastError = '';
      // A server can immediately redeliver the same claimed start. Use the existing empty-pass pause.
      return { outcome: 'synced', rearm: batch.rearm && (!batch.requests.length || processed > 0) };
    } catch (error) {
      if (!batch && signal?.aborted) return { outcome: 'detaching' };
      this.state.lastError = String(error?.message || error);
      if (error?.status === 404) this.state.accepted = false;
      return { outcome: 'unavailable' };
    }
  }

  async settledStarts() { await Promise.all([...this.#pendingStarts.values()].map(start => start.settled)); }

  async #reportOrDefer(environmentId, request, signal) {
    let yieldPass;
    const waiting = new Promise(resolve => { yieldPass = resolve; });
    const start = {};
    const onWait = () => {
      this.#pendingStarts.set(request.id, start);
      yieldPass();
    };
    const callbacks = this.#plugin ? {
      signal,
      buildSpec: (readingAgent, invocation) => this.#plugin.prepare(environmentId, invocation, readingAgent),
      start: (prepared, runLocked) => this.#plugin.start(environmentId, prepared, runLocked, { signal, onWait }),
    } : undefined;
    const finish = async () => {
      const result = validRequest(request) ? await this.#lifecycle.execute(request, callbacks) : cannotRun(request);
      if (this.#pendingStarts.has(request?.id) && (signal?.aborted || !this.#mayExecute())) return;
      // SENT BEFORE THE REFUSAL IS REPORTED, so whoever asks again on seeing it asks from the current copy.
      if (OLD_COPY.has(result.outcome)) await this.#sendDefinitions();
      await this.#api.reportLifecycleRequest(environmentId, request.id, this.#machineId, result);
      if (result.status === 'done') this.#onChanged();
      this.state.requestsHandled++;
    };
    start.settled = finish().catch(error => {
      if (this.#pendingStarts.get(request?.id) !== start) throw error;
      if (!signal?.aborted) this.state.lastError = String(error?.message || error);
    }).finally(() => {
      if (this.#pendingStarts.get(request?.id) === start) this.#pendingStarts.delete(request.id);
    });
    await Promise.race([start.settled, waiting]);
  }
}
