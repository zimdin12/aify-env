// GET /agents/:id/context: how much context room an agent has left, for its own turn-start brief.
//
// ADMISSION IS gateway's (lib/agent-gateways.mjs): the daemon's browser-origin gate first, then the instance named in
// `X-Aify-Env-Instance` picks the host (this daemon's own, or `residents` only while this process holds the role), and
// the lifetime in `X-Aify-Lifetime` must be that agent's CURRENT lifetime there. Both travel in headers, not the URL.
// A mismatch is refused with a fixed code and no reading. Loopback with no key: this selects, it does not authenticate.
//
// THE ANSWER CARRIES ONLY NUMBERS, A TIME AND A CLOSED REASON (lib/context-footer.mjs), never screen text.

import { RESIDENTS } from './residents-home.mjs';
import { CONTEXT_VERSION } from './context-footer.mjs';

const OWN_OPERATION = Object.freeze({ guard() {}, done() {} });
// What an instance or a lifetime looks like on the wire; anything else is malformed before any lookup.
const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const header = (headers, name) => {
  const value = headers?.[name];
  return typeof value === 'string' && TOKEN.test(value) ? value : null;
};

export class AgentContexts {
  #host;
  #instance;
  #residents;
  #report;

  constructor({ host, instance, residents = null, report = () => {} }) {
    this.#host = host;
    this.#instance = instance;
    this.#residents = residents;
    this.#report = report;
  }

  #refuse(status, agentId, reason) {
    this.#report(`agent context refused: ${reason}`);
    return { status, body: { version: CONTEXT_VERSION, agentId, refused: reason } };
  }

  /** `headers` as node gives them (lower-cased names); `screens(lifetime)` is the runner's console answer. */
  read(agentId, headers, screens) {
    const instance = header(headers, 'x-aify-env-instance');
    const lifetime = header(headers, 'x-aify-lifetime');
    if (!instance || !lifetime) return this.#refuse(400, agentId, 'malformed-request');
    let target;
    if (instance === this.#instance) target = { host: this.#host, op: OWN_OPERATION, resident: false };
    else if (instance === RESIDENTS) {
      const entered = this.#residents?.enter() ?? null;
      if (!entered) return this.#refuse(409, agentId, 'not-owner');
      target = { ...entered, resident: true };
    } else return this.#refuse(409, agentId, 'wrong-instance');
    try {
      let identity;
      try { identity = target.host.rawIdentity(agentId); }
      catch { return this.#refuse(503, agentId, 'state-unavailable'); }
      const current = identity.current?.lifetime;
      if (!current || identity.conflict || current !== lifetime) return this.#refuse(409, agentId, 'not-current');
      const answer = target.resident ? { reading: null, reason: 'resident' } : screens(lifetime);
      return { status: 200, body: { version: CONTEXT_VERSION, agentId, lifetime, ...answer } };
    } finally { target.op.done(); }
  }
}
