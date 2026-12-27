// Starting a known agent that has no running worker, on this host's behalf.
//
// THE OPERATOR'S ASK, 2026-09-08: "start available agent (mb get available via aify-comms plugin
// that aify-env has?)" -- and their decision when asked what it should mean: it RE-STARTS a known
// agent, rather than spawning a new one.
//
// THIS TIER ASKS; IT DOES NOT DECIDE. The service owns spawning: it composes the launch, routes the
// request to the agent's own environment, and hands this host the work through the claim loop it
// already runs. So a "start" here is one POST, and the worker arrives by the ordinary path -- the
// same one a dashboard Restart uses. Implementing a second way to bring an agent up is precisely
// the collision the environment tier exists to end.
//
// ONLY A DEFINED AGENT IS STARTED (D8), through the service's agent-level start, which hands it to this
// host's lifecycle queue. It sends no body (`CommsApi.startAgent` says why).
//
// ── AND THE LIST IS RE-CHECKED AT THE MOMENT OF ACTING.
//
// A menu is built from a snapshot and confirmed by a human some seconds later, during which the
// agent may have come up by a send, a dispatch, or the service's own reconcile. Starting anyway is
// how an agent gets two workers. So `start` reads the roster again and asks the same pure rule. This
// is the lesson the console's stop confirmation already learned the hard way, where a target resolved
// at menu-open time was no longer the row on screen.

import { definitionsById, notOffered, startabilityOf, startableAgents } from "../../startable-agents.mjs";
import { CommsApiError } from './api.mjs';

// Only a DNS or connect refusal proves the request could not be written. A reset or timeout does not.
const PRE_SEND = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']);
const notSent = error => error instanceof CommsApiError && error.status === 0 && PRE_SEND.has(error.causeCode)
  ? { notSent: true } : {};
// The roster read comes before any Start is asked for, so without a response to it nothing was sent, however it failed.
// A stopped container refuses; one whose service is not up yet accepts the connection and drops it (GitHub issue #45).
const notAsked = error => error instanceof CommsApiError && error.unanswered ? { notSent: true } : {};

/**
 * The agents this host can offer to start, and the one call that starts one.
 *
 * EVERY METHOD RESOLVES RATHER THAN THROWS. Both are reached from a keyboard handler and from an
 * HTTP route, and a rejected promise in either place is a screen that dies or a 500 that says
 * nothing. The failure travels as a `problem` string the view can put in front of the operator.
 */
export class AgentStarter {
  #api;
  #machineId;
  #definitions;

  /**
   * @param {object} deps
   * @param {object} deps.api        a `CommsApi`, or anything with the same three calls
   * @param {string} deps.machineId  this environment's own machine id, used to scope the list
   * @param {object} [deps.definitions] this host's `DefinitionStore`: an agent it defines is listed and
   *   started from its definition (P0 C7)
   */
  constructor({ api, machineId = "", definitions = null } = {}) {
    if (!api) throw new TypeError("AgentStarter needs an api");
    this.#api = api;
    this.#machineId = String(machineId || "");
    this.#definitions = definitions;
  }

  /** The agents this host defines, by id; empty without a store. A store that cannot be read throws. */
  async #defined() {
    return this.#definitions ? definitionsById(await this.#definitions.list()) : new Map();
  }

  /**
   * Which known agents on this host have no running worker.
   *
   * @returns {Promise<{agents: Array<object>, problem: string}>}
   */
  async list() {
    // AN UNKNOWN MACHINE IDENTITY IS REPORTED, not silently answered with an empty list. Those two
    // look identical on screen -- "no agents to start" -- and one of them is a host that cannot say
    // who it is, which is a different problem with a different fix.
    if (!this.#machineId) {
      return { agents: [], skipped: [], problem: "this environment cannot say which machine it is, so it cannot scope the list" };
    }
    let roster;
    let definitions;
    try {
      roster = await this.#api.agents();
    } catch (error) {
      return { agents: [], skipped: [], problem: `aify-comms did not answer: ${error?.message || error}`, ...notAsked(error) };
    }
    try {
      definitions = await this.#defined();
    } catch (error) {
      return { agents: [], skipped: [], problem: `this host's agent definitions could not be read: ${error?.message || error}` };
    }
    // THE REFUSALS TRAVEL WITH THE OFFER. A list showing only what it kept is indistinguishable
    // from a list with no rule, which is exactly what the operator reported -- see `notOffered`.
    return {
      agents: startableAgents(roster, { machineId: this.#machineId, definitions }),
      skipped: notOffered(roster, { machineId: this.#machineId, definitions }),
      problem: "",
    };
  }

  /**
   * Store whether an agent gets a herdr space from its next start. The service owns the setting;
   * this plugin is how the host tier reaches it. Never throws: a refusal is an answer.
   *
   * @returns {Promise<{ok: boolean, problem: string}>}
   */
  async setHerdrSpace(agentId, show) {
    const id = String(agentId || "").trim();
    if (!id) return { ok: false, problem: "no agent was named" };
    try {
      await this.#api.setHerdrSpace(id, show === true);
      return { ok: true, problem: "" };
    } catch (error) {
      return { ok: false, problem: `aify-comms did not store it: ${error?.message || error}` };
    }
  }

  /**
   * Start one agent, or say why not.
   *
   * @param {string} agentId
   * @returns {Promise<{started: boolean, agentId: string, sessionId: string, problem: string}>}
   */
  async start(agentId) {
    const id = String(agentId || "").trim();
    const no = (problem, detail = {}) => ({ started: false, agentId: id, sessionId: "", problem, ...detail });
    if (!id) return no("no agent was named");
    if (!this.#machineId) return no("this environment cannot say which machine it is");

    // FIRST QUESTION, ASKED AGAIN. The caller chose from a snapshot; this is the fresh reading, and
    // it is allowed to disagree.
    let roster;
    try {
      roster = await this.#api.agents();
    } catch (error) {
      return no(`aify-comms did not answer: ${error?.message || error}`, notAsked(error));
    }
    const agent = roster?.agents?.[id];
    if (!agent) return no(`aify-comms does not know an agent called "${id}"`);
    let definition;
    try {
      definition = (await this.#defined()).get(id);
    } catch (error) {
      return no(`this host's agent definitions could not be read: ${error?.message || error}`);
    }
    const verdict = startabilityOf(agent, { machineId: this.#machineId, definition });
    if (!verdict.startable) return no(`cannot start ${id}: ${verdict.reason}`);
    return this.#startDefined(id, no);
  }

  /**
   * A DEFINED agent starts through the service's agent-level start, which builds the spawn from the
   * definition whether or not the agent has ever run (P0 C7). A session restart would rebuild it from
   * an old session, and a newly defined agent has none.
   */
  async #startDefined(id, no) {
    let answer;
    try {
      answer = await this.#api.startAgent(id);
    } catch (error) {
      const unsent = notSent(error);
      if (unsent.notSent) return no(`aify-comms did not answer: ${error.message}`, unsent);
      const status = error instanceof CommsApiError ? error.status : 0;
      if (status >= 400 && status < 500) return no(`the start was not accepted: ${error.message}`);
      return no(`remote Start outcome unknown: ${error?.message || error}; check the agent before retrying`, { outcomeUnknown: true });
    }
    // A successful HTTP exchange alone is not a receipt for a queued Start.
    if (answer?.ok === false) return no(`aify-comms refused the start: ${answer.error || "no reason given"}`);
    if (answer?.ok !== true || (answer.queued !== true && answer.alreadyQueued !== true && answer.spawnRequested !== true)) {
      return no('remote Start outcome unknown: aify-comms returned no queue receipt; check the agent before retrying', { outcomeUnknown: true });
    }
    return { started: true, agentId: id, sessionId: "", problem: "" };
  }
}
