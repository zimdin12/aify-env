import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { AgentTurnEvents } from '../lib/agent-turn-events.mjs';
import { createDaemonHttp } from '../lib/daemon-http.mjs';
import { matchRequest } from '../lib/protocol.mjs';
import { TurnEventTiming } from '../lib/turn-event-timing.mjs';

const route = '/agents/fixture-agent/turn-event';
const event = { instance: 'fixture-env', lifetime: 'sensitive-fixture-lifetime', kind: 'turn-end', firedAtUs: 1 };
const empty = { samples: 0, meanMs: null, maxMs: null };
const sample = ms => ({ samples: 1, meanMs: ms, maxMs: ms });

function fixture() {
  let now = 0, broadAllowed = false, broad = 0, narrow = 0, applied = 0;
  const loop = { count: 0, mean: NaN, max: 0 };
  const timing = new TurnEventTiming({ now: () => now, loop });
  const receiver = new AgentTurnEvents({ instance: event.instance, host: {
    refresh() { now += 3; },
    applyEvent({ lifetime }, { guard, refresh }) { guard(); refresh(); assert.equal(lifetime, event.lifetime); applied++; now += 7;
      return { applied: true, reason: 'current:first' }; },
  }, onApplied: () => { now += 4; } });
  let current = receiver;
  const runner = { list: () => [] };
  const transport = createDaemonHttp({ traffic: { requests: 0, bytesOut: 0 }, runner, timing,
    getTurnEvents() { narrow++; return current; },
    protocolDeps() { broad++; assert.ok(broadAllowed, 'the general dependency builder was reached by the narrow route'); return { runner }; },
  });
  async function send(method, url, body = '', headers = {}) {
    const fields = { host: '127.0.0.1:8802', ...headers };
    const request = { method, url, headers: fields, rawHeaders: Object.entries(fields).flat(),
      async *[Symbol.asyncIterator]() { now += 2; yield Buffer.from(body); } };
    const response = Object.assign(new EventEmitter(), { writeHead(status) { this.status = status; }, end(text) { this.text = text; } });
    await transport(request, response);
    return { status: response.status, body: JSON.parse(response.text), finishAfter(ms) { now += ms; response.emit('finish'); } };
  }
  return { send, loop, allowBroad: () => { broadAllowed = true; }, booting: () => { current = undefined; }, calls: () => ({ broad, narrow, applied }) };
}

test('only the admitted turn POST skips general dependencies, with the old hook receipts', async () => {
  const f = fixture();
  const blocked = await f.send('POST', route, JSON.stringify(event), { origin: 'https://fixture.invalid' });
  assert.equal(blocked.status, 403);
  assert.deepEqual(f.calls(), { broad: 0, narrow: 0, applied: 0 });
  const applied = await f.send('POST', `${route}?ignored=1`, JSON.stringify(event));
  assert.equal(applied.status, 200, 'a healthy turn did not bypass the general dependency builder');
  assert.deepEqual(applied.body, { agentId: 'fixture-agent', applied: true, reason: 'current:first' });
  f.booting();
  const stale = await f.send('POST', route, JSON.stringify(event));
  assert.deepEqual([stale.status, stale.body.reason], [503, 'state-unavailable']);
  assert.deepEqual(f.calls(), { broad: 0, narrow: 2, applied: 1 });
  f.allowBroad();
  assert.equal((await f.send('GET', route)).status, 405);
  assert.equal((await f.send('POST', `${route}/extra`, JSON.stringify(event))).status, 404);
  assert.equal((await f.send('GET', '/health')).status, 200);
  assert.deepEqual(f.calls(), { broad: 3, narrow: 2, applied: 1 });
  assert.equal(matchRequest({ method: 'POST', path: route }).turnEvent, true);
});

test('health reports bounded phase timing and OS-side finish without claiming client receipt', async () => {
  const f = fixture();
  const turn = await f.send('POST', route, JSON.stringify(event));
  assert.equal(turn.status, 200);
  f.allowBroad();
  const health = async () => (await f.send('GET', '/health')).body.turnEventTiming;
  const before = await health();
  assert.deepEqual(before.eventLoopDelay, empty);
  assert.deepEqual(before.phases, {
    ingressMs: sample(2), commitToResultMs: sample(14), refreshMs: sample(3), admitAndPersistMs: sample(10), replyFinishMs: empty,
  });
  turn.finishAfter(5);
  turn.finishAfter(99); // A second signal cannot add a second receipt.
  Object.assign(f.loop, { count: 2, mean: 3e6, max: 5e6 });
  const after = await health();
  assert.deepEqual(after, { phases: { ...before.phases, replyFinishMs: sample(5) },
    eventLoopDelay: { samples: 2, meanMs: 3, maxMs: 5 } });
  assert.doesNotMatch(JSON.stringify(after), /fixture-agent|sensitive-fixture-lifetime|turn-end/);
});
