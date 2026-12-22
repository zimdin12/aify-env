// One optional source batch on the plugin's existing tick, with no independent watcher or retry loop.
import { randomUUID } from 'node:crypto';
import { ActivityConsumer } from './activity-consumer.mjs';
import { activityDeclared, activityBatch, activityDecision } from './activity-protocol.mjs';
import { activityGrant, wrapperActivity, activityDirectories } from './activity-source.mjs';

export class ActivityShipper {
  #api;
  #config;
  #endpoint;
  #agents;
  #listRead;
  #checkoutsOf;
  #declared;
  #defaultSource;
  #next = 0;
  #passes = 0;
  #active = false;
  #problems = [];

  constructor({ api, config, endpoint, agents, listRead, checkoutsOf }) {
    this.#api = api; this.#config = config; this.#endpoint = endpoint; this.#agents = agents; this.#listRead = listRead; this.#checkoutsOf = checkoutsOf;
  }

  state() {
    return this.#active ? { passes: this.#passes, coverage: 'unknown', problems: [...this.#problems] } : null;
  }

  async pass({ signal } = {}) {
    if (signal?.aborted) return;
    let problem = 'configuration could not be read';
    try {
      const { config, problem: configProblem, absent } = this.#config();
      if (configProblem && !absent) throw new Error('configuration');
      this.#active = config?.activity?.enabled !== false;
      const grant = activityGrant(config);
      this.#problems = [];
      if (!grant) return;
      problem = 'service capability was not declared';
      if (this.#declared === undefined) {
        const spec = await this.#api.serviceSpec({ signal });
        if (signal?.aborted) return;
        this.#declared = activityDeclared(spec);
      }
      if (!this.#declared) throw new Error('capability');
      // The list says whether this dashboard takes checkouts, and a file refused for want of one is refused for good.
      problem = 'the watch list has not been read yet, so nothing is sent';
      if (!this.#listRead()) throw new Error('watch-list');
      problem = 'wrapper execution grant or policy could not be admitted';
      const { validRecord, safeAgentId, policy, leaseDirectory } = await (config?.activity === undefined
        ? (this.#defaultSource ??= wrapperActivity(grant).catch(error => { this.#defaultSource = undefined; throw error; })) : wrapperActivity(grant));
      if (signal?.aborted) return;
      problem = 'lease directory could not be admitted';
      const roots = activityDirectories(leaseDirectory, safeAgentId);
      if (!roots.length) return;
      const root = roots[this.#next++ % roots.length];
      const spool = new ActivityConsumer({ ...root, endpoint: this.#endpoint, validRecord, policy, agents: this.#agents });
      problem = 'spool read was refused';
      const read = spool.read();
      if (!read.ok) throw new Error('storage');
      if (!read.token || !read.source) {
        if (read.uncertain) throw new Error('unknown-coverage');
        return;
      }

      const batch = activityBatch(read, randomUUID(), this.#checkoutsOf);
      problem = 'delivery was not committed';
      const response = await this.#api.fileActivity(batch, { signal });
      // A transport may deliver a late successful body even after cancellation. It authorizes no write.
      if (signal?.aborted) return;
      const decision = activityDecision(response, batch);
      if (!decision) throw new Error('invalid-receipt');
      const result = decision.kind === 'resolve' ? spool.resolve(read.token, decision)
        : spool.ack(read.token, { committed: true, eventIds: read.token.eventIds, gapIds: read.token.gapIds });
      if (!result.ok) throw new Error('storage');
    } catch {
      if (!signal?.aborted) this.#problems = [`file activity: ${problem}; coverage unknown`];
    } finally {
      this.#passes++;
    }
  }
}
