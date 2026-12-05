import { monitorEventLoopDelay, performance } from 'node:perf_hooks';

function loopHistogram() {
  const histogram = monitorEventLoopDelay();
  histogram.enable();
  return histogram;
}

// Cumulative, fixed-size local diagnostics. No agent, payload or request identifiers.
export class TurnEventTiming {
  #phases = Object.fromEntries(['ingressMs', 'commitToResultMs', 'refreshMs', 'admitAndPersistMs', 'replyFinishMs']
    .map(name => [name, { samples: 0, totalMs: 0, maxMs: null }]));
  #loop;
  now;

  constructor({ now = () => performance.now(), loop = loopHistogram() } = {}) {
    this.now = now;
    this.#loop = loop;
  }

  record(phase, elapsed) {
    const row = this.#phases[phase];
    row.samples++;
    row.totalMs += elapsed;
    row.maxMs = Math.max(row.maxMs ?? 0, elapsed);
  }

  measure = (phase, effect) => {
    const start = this.now();
    const finish = () => this.record(phase, this.now() - start);
    let answer;
    try { answer = effect(); }
    catch (error) { finish(); throw error; }
    if (answer instanceof Promise) return answer.finally(finish);
    finish();
    return answer;
  };

  snapshot = () => {
    const phases = Object.fromEntries(Object.entries(this.#phases).map(([name, row]) => [name, {
      samples: row.samples, meanMs: row.samples ? row.totalMs / row.samples : null, maxMs: row.maxMs,
    }]));
    const { count: samples, mean, max } = this.#loop;
    return { phases, eventLoopDelay: { samples, meanMs: samples ? mean / 1e6 : null, maxMs: samples ? max / 1e6 : null } };
  };
}
