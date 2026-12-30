import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { AgentStateHost } from '../lib/agent-state-host.mjs';
import { AgentTurnEvents } from '../lib/agent-turn-events.mjs';

const lifetime = '781eaebd-ef37-4634-9f4b-efc2e20937f1';
const instance = 'trial';
const epoch = 1_790_950_000_000_000;
const agent = 'example';
const facts = { mode: 'resident', stoppedByOperator: false, definition: 'valid' };

test('a failed end survives restore but cannot keep a turn busy or close its successor', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'failed-end-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const record = { lifetime, agentId: agent, instance, pid: 123, launcher: '/owned/claude-aify', harness: 'claude', writtenAtUs: epoch + 2 };
  fs.mkdirSync(path.join(home, 'residents'));
  fs.writeFileSync(path.join(home, 'residents', `${agent}.${lifetime}.json`), JSON.stringify(record));
  let host, receiver;
  function boot() {
    host = new AgentStateHost({ aifyHome: home, instance, nowUs: () => epoch + 100,
      probe: () => new Map([[123, { alive: true, createdAtUs: epoch, commandLine: record.launcher }]]) });
    host.boot();
    receiver = new AgentTurnEvents({ host, instance });
  }
  const send = async (kind, offset, failure) => (await receiver.receive(agent,
    { instance, lifetime, kind, firedAtUs: epoch + offset, failure })).body;
  const row = (extra = {}) => host.current(agent, { ...facts, ...extra });
  boot();
  assert.ok((await send('turn-start', 10)).applied);
  assert.equal(row().state, 'working');
  const fail = () => send('turn-end', 11, 'API error: no capacity');
  assert.ok((await fail()).applied);
  function failed() {
    const r = row({ screen: { fresh: false, state: 'working' } });
    const queued = row({ mode: 'managed', screen: { fresh: true, state: 'working' } });
    assert.deepEqual([queued.state, queued.stateCause], ['working', 'screen'], 'a queued prompt can run without another start hook');
    assert.deepEqual([r.state, r.stateCause, r.busy, r.turn.open, r.turn.awaitingInput],
      ['blocked', 'turn-failed: API error: no capacity', false, false, false]);
    assert.equal(row({ stoppedByOperator: true }).state, 'stopped');
  }
  failed();
  boot();
  failed();
  assert.ok((await fail()).applied, 'same stamped failure replay');
  failed();
  await send('turn-end', 12);
  assert.deepEqual([row().state, row().stateCause], ['idle', 'at-prompt'], 'successful compaction has no intervening start');
  assert.equal((await fail()).reason, 'out-of-order');
  assert.equal(row().state, 'idle');
  await send('turn-end', 13, 'API error: no capacity');
  failed();
  await send('turn-start', 14);
  assert.equal((await fail()).reason, 'out-of-order');
  assert.deepEqual([row().state, row().stateCause, row().busy], ['working', 'turn-open', true]);
  await send('turn-end', 15);
  assert.deepEqual([row().state, row().busy], ['idle', false]);
});
