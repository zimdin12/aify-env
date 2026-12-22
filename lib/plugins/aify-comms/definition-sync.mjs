// Keeping aify-comms' copy of this host's agent definitions current, and carrying out the changes the
// operator asks for there (P0 C3, C4).
//
// Publish the first snapshot before holding a claim open. Each pass claims changes for this machine,
// applies and reports them in order, then publishes if something changed or the backstop is due.
//
// A CHANGE MADE ON THIS HOST IS SENT AT ONCE (`changed`), beside a claim held open. The service stamps each start,
// restart and removal with the revision it holds and the host refuses an older one, so a restart just after a model
// pick was refused until the backstop had run.
//
// THE SERVICE MAY BE DOWN, and the store may be locked or awaiting the operator's settlement of an
// interrupted write. Each is recorded on `state` and retried by the next pass; none stops the loop.
//
// A FAILURE IS LOGGED ONCE (P0 C11), per channel, until it changes or clears: a service older than
// definitions answers 404 to both calls on every pass, and that is one fact, not a line every 10 s.
// A 404 also sets `state.accepted` false, which is how the doctor says "does not accept definitions".
//
// AN ID THE SERVICE REFUSED is kept on `state.refused` with the service's reason, and logged once, so
// the doctor names it. Dropped, a refused definition looked published: found live 2026-10-04, when a
// re-defined agent never reached aify-comms and the doctor read green.

import { CommsApiError } from "./api.mjs";
import { claimBatch } from "./request-claim.mjs";
export { REQUEST_POLL_MS } from "./request-claim.mjs";

/** The quiet snapshot backstop; checked at the end of the existing claim pass. */
export const PUSH_INTERVAL_MS = 60_000;

/** The service's reason for an id refused at a revision it has already seen and since freed. That id
 *  is taken at this host's next fresh revision, so the sync publishes one at once. */
export const FREE_SINCE = "free since this revision was applied; a fresh revision defines it";

const reasonOf = (error) => (error instanceof CommsApiError
  ? `${error.status || "unreachable"}: ${error.message}`
  : String(error?.message || error));

export class DefinitionSync {
  #api;
  #store;
  #installed;
  #machineId;
  #log;
  #now;
  #onChanged;
  #lastPushAt = null;
  //: The publication being sent, and the one waiting for it, each null when there is none.
  #sending = null;
  #next = null;
  #applying = false;
  #owed = false;
  #said = { requests: "", push: "", refused: "" };

  /** What the last pass did, for the plugin's state and the doctor. */
  state = { lastPush: "", lastPushError: "", published: null, refused: [], requestsHandled: 0, lastRequestError: "",
    accepted: null };

  /**
   * @param {object} deps
   * @param {object} deps.api        a `CommsApi`
   * @param {object} deps.store      a `DefinitionStore`
   * @param {() => Promise<Set<string>>|Set<string>} deps.installed  the harnesses this host can launch
   * @param {string} deps.machineId  this host's machine id, which the service fences on
   */
  constructor({ api, store, installed, machineId, log = () => {}, now = () => Date.now(), onChanged = () => {} }) {
    this.#api = api;
    this.#onChanged = onChanged;
    this.#store = store;
    this.#installed = installed;
    this.#machineId = String(machineId || "");
    this.#log = log;
    this.#now = now;
  }

  /**
   * First publish independently of claim latency. After that, apply and report before any changed snapshot.
   * A failed publication does not reset the backstop and is retried on a later pass.
   */
  async pass(environmentId, { signal } = {}) {
    const first = this.#lastPushAt === null;
    if (first) await this.push(environmentId);
    if (signal?.aborted) return { outcome: "detaching" };

    let applied = 0, rearm = false, batch;
    try {
      batch = await claimBatch(() => this.#api.claimDefinitionRequests(environmentId, this.#machineId, { signal }), "definition");
      this.state.accepted = true;
      applied = await this.#applyRequests(environmentId, batch.requests);
      rearm = batch.rearm;
      this.state.lastRequestError = "";
      this.#said.requests = "";
    } catch (error) {
      if (!batch && signal?.aborted) return { outcome: "detaching" };
      this.state.lastRequestError = this.#failed(error);
      this.#say("requests", `aify-comms definition requests failed (${this.state.lastRequestError})`);
    }
    const due = !first && this.#now() - this.#lastPushAt >= PUSH_INTERVAL_MS;
    const owed = this.#owed;
    this.#owed = false;
    if (applied > 0 || due || owed) await this.push(environmentId);
    return { outcome: "synced", applied, rearm };
  }

  /** Apply and report every claimed request. Returns how many were applied. */
  async #applyRequests(environmentId, requests) {
    let applied = 0;
    this.#applying = true;
    try {
      for (const request of requests) {
        const result = await this.#store.applyRequest(request, { installed: await this.#installed() });
        // REPORTED BEFORE THE PUSH (C4 step 5): a report that is lost is redelivered by the next claim,
        // and applying it again is recognised and writes nothing.
        await this.#api.reportDefinitionRequest(environmentId, request.id, this.#machineId, result);
        this.state.requestsHandled += 1;
        if (result.status === "done") {
          applied += 1;
          this.#onChanged();
        }
      }
    } finally {
      this.#applying = false;
    }
    return applied;
  }

  /** A definition changed on this host, or the service was seen to hold an older one: publish now. While requests are
   *  being applied, the pass publishes instead, after their reports. */
  async changed(environmentId) {
    if (this.#applying) this.#owed = true;
    else await this.push(environmentId);
  }

  /**
   * Publish, one snapshot at a time and in order. Calls made while one is being sent share the next, which is read
   * after they were made, so a change is never left out and an older snapshot never follows a newer one.
   */
  push(environmentId) {
    if (this.#next) return this.#next;
    if (!this.#sending) return this.#send(environmentId);
    const turn = () => {
      this.#next = null;
      return this.#send(environmentId);
    };
    this.#next = this.#sending.then(turn, turn);
    return this.#next;
  }

  #send(environmentId) {
    const sending = this.#publish(environmentId).finally(() => {
      if (this.#sending === sending) this.#sending = null;
    });
    this.#sending = sending;
    return sending;
  }

  /**
   * Publish the complete snapshot (C3). An incomplete one (an unreadable entry, an unlistable directory,
   * an unsettled interrupted write) is never published: the service would withdraw what it lacks.
   */
  async #publish(environmentId, { fresh = false } = {}) {
    let snapshot;
    try {
      snapshot = await this.#store.snapshot({ installed: await this.#installed(), fresh });
    } catch (error) {
      this.state.lastPushError = `the store: ${error?.message || error}`;
      this.#say("push", `aify-comms definitions not published (${this.state.lastPushError})`);
      return null;
    }
    if (!snapshot.complete) {
      this.state.lastPushError = `incomplete: ${JSON.stringify(snapshot.incomplete)}`;
      this.#say("push", `aify-comms definitions not published (${this.state.lastPushError})`);
      return null;
    }
    let answer;
    try {
      answer = await this.#api.pushDefinitions(environmentId, {
        machineId: this.#machineId, storeId: snapshot.storeId, revision: snapshot.revision,
        snapshotDigest: snapshot.snapshotDigest, entries: snapshot.entries,
      });
    } catch (error) {
      this.state.lastPushError = this.#failed(error);
      this.#say("push", `aify-comms definitions not published (${this.state.lastPushError})`);
      return null;
    }
    this.#lastPushAt = this.#now();
    this.state.lastPush = new Date(this.#lastPushAt).toISOString();
    this.state.lastPushError = "";
    this.state.accepted = true;
    this.#said.push = "";
    this.state.published = { storeId: snapshot.storeId, revision: snapshot.revision };
    const refusals = answer?.refused || [];
    // KEPT BEFORE THE RETRY: a fresh push that then fails returns without an answer, and the refusals this
    // one carried beside a freed id were lost with it (review of 9a9023b).
    this.state.refused = refusals.filter((refusal) => refusal.reason !== FREE_SINCE)
      .map(({ id, reason }) => ({ id: String(id), reason: String(reason || "no reason given") }));
    const refused = this.state.refused.map(({ id, reason }) => `${id} (${reason})`).join("; ");
    if (refused) this.#say("refused", `aify-comms refused definitions: ${refused}`);
    else this.#said.refused = "";
    if (!fresh && refusals.some((refusal) => refusal.reason === FREE_SINCE)) return this.#publish(environmentId, { fresh: true });
    return answer;
  }

  /** The reason a service call failed; a 404 means this service predates definitions (C11). */
  #failed(error) {
    if (error instanceof CommsApiError && error.status === 404) this.state.accepted = false;
    return reasonOf(error);
  }

  /** Log `message` unless it is what this channel last said. */
  #say(channel, message) {
    if (this.#said[channel] === message) return;
    this.#said[channel] = message;
    this.#log(message);
  }
}
