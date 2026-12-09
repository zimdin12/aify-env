import { randomUUID } from 'node:crypto';

function readable(listed) {
  return typeof listed?.storeId === 'string' && Boolean(listed.storeId) && !listed.conflict
    && !listed.enumerationFailed && !listed.unreadable?.length && Array.isArray(listed.definitions);
}

function refusal(reading, raw) {
  if (!reading?.agent || reading.problems?.length !== 0) return 'no valid local definition';
  if (reading.agent.mode !== 'managed') return 'defined as resident: it is started through its launcher';
  if (raw?.conflict !== false || raw?.unknown !== false) return 'local lifetime is not known';
  if (raw.current !== null) return 'the agent already has a worker';
  return '';
}

/** Null from the local setter means the complete store did not define this agent. Only then delegate. */
export function herdrSpaceSetter(remote, local) {
  const service = typeof remote?.setHerdrSpace === 'function' ? remote.setHerdrSpace.bind(remote) : null;
  if (typeof local?.setHerdrSpace !== 'function') return service;
  return async (id, show) => {
    const result = await local.setHerdrSpace(id, show);
    return result === null ? service?.(id, show) ?? null : result;
  };
}

/** HTTP and the daemon TUI share the decision. A remote answer or uncertain delivery never falls back. */
export function agentStartPort(remote, local) {
  if (typeof remote?.start !== 'function') return local ?? null;
  if (!local) return remote;
  return {
    service: remote.service,
    async list() {
      const answer = await remote.list();
      return answer?.notSent === true ? { ...await local.list(), service: 'aify-env' } : answer;
    },
    async start(agentId) {
      const answer = await remote.start(agentId);
      if (answer?.notSent !== true) return answer;
      const started = await local.start(agentId, { fallback: true });
      return started?.started === true
        ? { ...started, notice: `started locally; ${remote.service || 'the service'} did not answer` }
        : started;
    },
    setHerdrSpace: herdrSpaceSetter(remote, local),
  };
}

/** Bind local explicit Start to a store revision and the observed cold lifetime. */
export function localAgentStarts({ definitions, identity, lifecycle, machineId, installed }) {
  const read = async () => {
    try { return await definitions.list(); } catch { return null; }
  };
  return {
    async list() {
      const listed = await read();
      if (!readable(listed)) return { agents: [], skipped: [], problem: 'local definitions are not readable' };
      const agents = [], skipped = [];
      for (const reading of listed.definitions) {
        const problem = refusal(reading, await identity(reading.id));
        const row = { id: reading.id, name: reading.agent?.name ?? reading.id, role: reading.agent?.role ?? '',
          harness: reading.agent?.harness ?? '', status: 'available', herdrSpace: reading.agent?.herdrSpace ?? true };
        if (problem) skipped.push({ ...row, reason: problem });
        else agents.push(row);
      }
      return { agents, skipped, problem: '' };
    },
    async setHerdrSpace(agentId, show) {
      const refuse = problem => ({ ok: false, problem });
      if (typeof show !== 'boolean') return refuse('herdrSpace must be a boolean');
      const listed = await read();
      if (!readable(listed)) return refuse('local definitions are not readable');
      const reading = listed.definitions.find(row => row.id === agentId);
      if (!reading) return null;
      if (!reading.agent || reading.problems?.length !== 0) return refuse('invalid local definition');
      if (reading.agent.mode !== 'managed') return refuse('defined as resident: it is started through its launcher');
      if (reading.agent.herdrSpace !== show) {
        try {
          await definitions.set(agentId, { ...reading.agent, herdrSpace: show }, {
            installed: await installed(), expect: { incarnation: reading.incarnation, revision: reading.revision },
          });
        } catch (error) { return refuse(error?.message || String(error)); }
      }
      return { ok: true, problem: '', herdrSpace: show };
    },
    async start(agentId, { fallback = false } = {}) {
      const report = (started, problem) => ({ started, agentId, sessionId: '', problem });
      const listed = await read();
      if (!readable(listed)) return report(false, 'local definitions are not readable');
      const reading = listed.definitions.find(row => row.id === agentId);
      const problem = refusal(reading, await identity(agentId));
      if (problem) return report(false, problem);
      const source = fallback ? 'local-fallback' : 'local';
      const result = await lifecycle.execute({ id: `${source}-${randomUUID()}`, agentId, machineId,
        storeId: listed.storeId, expectedIncarnation: reading.incarnation, expectedRevision: reading.revision,
        expectedLifetime: null, action: 'start', requestedBy: 'operator' });
      return result?.status === 'done' && result.outcome === 'start' && result.resultLifetime
        ? report(true, '') : report(false, result?.outcome || 'local launch did not prove a new lifetime');
    },
  };
}
