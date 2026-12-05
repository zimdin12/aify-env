import assert from 'node:assert/strict';
import { test } from 'node:test';
import { awaitLauncherReady } from '../lib/launcher-exit.mjs';
import { ManagedLifetimes } from '../lib/managed-lifetimes.mjs';

const marker = 'HARNESS_WRAPPER_LAUNCH_READY="1"';
const tokenName = 'AIFY_LAUNCH_READY_TOKEN';
const definition = { storeId: 'fixture', incarnation: 1, revision: 1 };

function fixture() {
  const host = { startManaged() {}, endManaged() { return {}; } };
  const launches = new ManagedLifetimes({ managedHost: () => ({ host, instance: 'fixture', url: 'http://127.0.0.1:1' }) });
  function spawn(id, agentId, fileText = marker, env = {}) {
    let body;
    const birth = launches.spawn({ agentId, definition, fileText, env }, ({ env: childEnv }) => {
      body = { instance: childEnv.AIFY_ENV_INSTANCE, lifetime: childEnv.AIFY_LIFETIME, token: childEnv[tokenName] };
      return { pid: 123 }; // Deliberately the same PID: it is not the discriminator.
    });
    birth.register(id, birth.child.pid);
    return { ...birth, body };
  }
  return { launches, spawn };
}

const pending = birth => Promise.race([birth.readiness.result, Promise.resolve('still-pending')]);

test('aborting after launcher readiness cannot cancel the settled birth', async () => {
  const owner = new AbortController();
  let cancellations = 0;
  const birth = { launcherReady: { result: Promise.resolve('ready'), cancel: () => { cancellations++; } } };
  assert.equal(await awaitLauncherReady(birth, owner.signal), 'ready');
  owner.abort();
  assert.equal(cancellations, 0, 'the settled waiter left its abort listener attached');
});

test('only the exact marked birth can acknowledge, once', async () => {
  const { launches, spawn } = fixture();
  const old = spawn('first', 'worker');
  launches.end('first');
  const current = spawn('second', 'worker');
  assert.match(current.body.token, /^[0-9a-f]{64}$/);
  for (const [id, body] of [
    ['worker', old.body], ['other', current.body], ['worker', { ...current.body, instance: 'other' }],
    ['worker', { ...current.body, token: old.body.token }],
  ]) assert.equal(launches.acknowledgeLauncher(id, body), false);
  assert.equal(await pending(current), 'still-pending');
  assert.equal(launches.acknowledgeLauncher('worker', current.body), true);
  assert.equal(launches.acknowledgeLauncher('worker', current.body), false);
  assert.equal(await current.readiness.result, 'ready');
});

test('ending or cancelling one birth closes its acknowledgment without affecting another', async () => {
  const { launches, spawn } = fixture();
  const ended = spawn('first', 'worker');
  const cancelled = spawn('second', 'other');
  launches.end('first');
  cancelled.readiness.cancel();
  assert.deepEqual(await Promise.all([ended.readiness.result, cancelled.readiness.result]), ['ended', 'cancelled']);
  assert.equal(launches.acknowledgeLauncher('worker', ended.body), false);
  assert.equal(launches.acknowledgeLauncher('other', cancelled.body), false);
});

test('an unmarked launcher ignores inherited readiness input and has no wait', () => {
  const { spawn } = fixture();
  const birth = spawn('legacy', 'worker', '', { [tokenName]: 'not-the-childs-token' });
  assert.equal(birth.body.token, undefined);
  assert.equal(birth.readiness, undefined);
});

test('a declared but invalid readiness version is refused before a child is made', () => {
  const { launches } = fixture();
  for (const value of ['HARNESS_WRAPPER_LAUNCH_READY="2"', `${marker}\n${marker}`]) {
    assert.throws(() => launches.spawn({ agentId: 'worker', definition, fileText: value },
      () => assert.fail('an unsupported declaration reached a child')), /launcher readiness capability/);
  }
});
