import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { AgentStateHost } from '../lib/agent-state-host.mjs';
import { AgentTurnEvents } from '../lib/agent-turn-events.mjs';
import { createDaemonHttp } from '../lib/daemon-http.mjs';
import { RENAME_RETRY_MS, writeFileDurablySteps } from '../lib/durable-file.mjs';
import { turnsFile } from '../lib/turns-file.mjs';

const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const first = '00000000-0000-4000-8000-000000000001', other = '00000000-0000-4000-8000-000000000002';
const instance = 'owned';
const route = agent => `/agents/${agent}/turn-event`;

async function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'env39-write-'));
  const file = turnsFile(home, instance);
  const entered = deferred(), release = deferred(), twoPosts = deferred();
  let contend = false, holds = true, attempts = 0, posts = 0;
  const committed = [];
  const host = new AgentStateHost({ aifyHome: home, instance, probe: () => new Map(), nowUs: () => 10,
    turnWrite: {
      renameSync(from, to) {
        attempts++;
        if (contend) { contend = false; throw Object.assign(Error('owned fixture rename refused'), { code: 'EPERM' }); }
        fs.renameSync(from, to);
        committed.push(JSON.parse(fs.readFileSync(to)));
      },
      wait(ms) { assert.ok(ms > 0 && ms < RENAME_RETRY_MS); entered.resolve(); return release.promise; },
    } });
  host.boot();
  host.startManaged({ agentId: 'target', lifetime: first, instance, pid: 41, handle: 'owned-first' });
  host.startManaged({ agentId: 'other', lifetime: other, instance, pid: 42, handle: 'owned-other' });
  const receiver = new AgentTurnEvents({ host, instance, residents: { enter() { return { host, op: {
    guard() { if (!holds) throw Object.assign(Error('fixture role lost'), { code: 'NOT_OWNER' }); }, done() {},
  } }; } } });
  const runner = { list: () => [] };
  const server = createServer(createDaemonHttp({ runner, traffic: { requests: 0, bytesOut: 0 },
    protocolDeps: () => ({ runner }), getTurnEvents() { if (++posts === 2) twoPosts.resolve(); return receiver; } }));
  t.after(async () => {
    release.resolve(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    fs.rmSync(home, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`;
  async function send(kind, firedAtUs, agent = 'target', owner = instance) {
    const response = await fetch(url + route(agent), { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ instance: owner, kind, firedAtUs, lifetime: agent === 'target' ? first : other }), signal: AbortSignal.timeout(4000) });
    return [response.status, (await response.json()).reason];
  }
  return { host, committed, entered, release, twoPosts, send, attempts: () => attempts,
    arm: () => { contend = true; }, loseRole: () => { holds = false; }, read: () => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : null,
    temporary: () => fs.readdirSync(path.dirname(file)).filter(name => name.endsWith('.tmp')),
    health: async () => (await fetch(url + '/health')).status };
}

test('a contended hook yields to health but a second hook cannot overtake the first write', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  f.arm();
  const start = f.send('turn-start', 1);
  const yielded = await Promise.race([f.entered.promise.then(() => true), start.then(() => false)]);
  assert.equal(yielded, true, 'the turn completed without yielding after a refused rename');
  assert.equal(f.read(), null, 'the refused rename did not apply the turn');
  const end = f.send('turn-end', 2);
  await f.twoPosts.promise;
  assert.equal(await f.health(), 200, 'a pending rename must not occupy the HTTP loop');
  assert.equal(f.attempts(), 1, 'a second hook overtook the first write');
  f.release.resolve();
  assert.deepEqual(await Promise.all([start, end]), [[200, 'current:first'], [200, 'current:later']]);
  assert.deepEqual(f.committed.map(body => body[first].lastEventAtUs), [1, 2]);
  assert.deepEqual(f.read()[first], { open: false, startedAtUs: 0, awaitingInput: false, lastEventAtUs: 2 });
});

test('an owned end during retry is not restored by an unrelated pending turn snapshot', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.send('turn-start', 1, 'other'), [200, 'current:first']);
  f.arm();
  const turn = f.send('turn-start', 2);
  await f.entered.promise;
  assert.equal(f.host.endManaged(other).ended, true);
  assert.deepEqual(f.read(), {});
  f.release.resolve();
  assert.deepEqual(await turn, [200, 'current:first']);
  assert.deepEqual(Object.keys(f.read()), [first], 'stale prepared bytes resurrected an ended lifetime');
  assert.deepEqual(f.temporary(), []);
});

test('a role lost during contention refuses the old turn without renaming or leaking the temp file', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  f.arm();
  const turn = f.send('turn-start', 1, 'target', 'residents');
  await f.entered.promise;
  f.loseRole();
  f.release.resolve();
  assert.deepEqual(await turn, [409, 'not-owner']);
  assert.equal(f.attempts(), 1);
  assert.equal(f.read(), null);
  assert.deepEqual(f.temporary(), []);
});

test('closing writeFileDurablySteps after contention discards its temporary bytes', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'env39-steps-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const target = path.join(home, 'target');
  fs.writeFileSync(target, 'old');
  const steps = writeFileDurablySteps(target, 'new', { renameSync() { throw Object.assign(Error('busy'), { code: 'EBUSY' }); } });
  assert.equal(steps.next().done, false);
  assert.equal(fs.readdirSync(home).length, 2);
  steps.return();
  assert.deepEqual(fs.readdirSync(home), ['target']);
  assert.equal(fs.readFileSync(target, 'utf8'), 'old');
});
