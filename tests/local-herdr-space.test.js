import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DefinitionStore } from '../lib/agent-definitions.mjs';
import * as agentPorts from '../lib/local-agent-starts.mjs';
import { composeDefinedLaunch } from '../lib/defined-launch.mjs';
import { startDaemonView } from '../lib/daemon-view.mjs';
import { handleRequest } from '../lib/protocol.mjs';
import { setAgentHerdrSpace } from '../lib/client-actions.mjs';
import { AgentStarter } from '../lib/plugins/aify-comms/agent-starter.mjs';
import { CommsApi } from '../lib/plugins/aify-comms/api.mjs';
import { DefinitionSync } from '../lib/plugins/aify-comms/definition-sync.mjs';
import { LifecycleLaunch } from '../lib/plugins/aify-comms/lifecycle-launch.mjs';

const { localAgentStarts, agentStartPort } = agentPorts;
const installed = new Set(['claude']);
const cold = () => ({ current: null, unknown: false, conflict: false });
const wrapper = '#!/bin/sh\nHARNESS_WRAPPER_VERSION="1"\n';

async function fixture(t, { online = false, mode = 'managed' } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'env-local-herdr-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, 'definitions');
  const definitions = new DefinitionStore({ dir });
  const agent = { name: 'Lead', role: 'coder', harness: 'claude', mode, workspace: home,
    model: '', effort: '', instructions: '', env: {}, herdrSpace: true };
  await definitions.set('lead', agent, { installed });
  const seen = [];
  const api = new CommsApi({ endpoint: 'http://fixture.invalid', credential: async () => '', identity: { bridgeId: 'fixture' },
    fetchImpl: async (target, options) => {
      const url = new URL(target);
      assert.equal(url.origin, 'http://fixture.invalid');
      seen.push([options.method, url.pathname, options.body && JSON.parse(options.body)]);
      if (!online) throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
      if (url.pathname === '/api/v1/agents') return Response.json({ agents: { lead: {
        status: 'available', machineId: 'fixture-machine', sessionMode: 'managed', herdrSpace: true } } });
      return Response.json({ ok: true, requests: [], refused: [] });
    } });
  const remote = Object.assign(new AgentStarter({ api, definitions, machineId: 'fixture-machine' }), { service: 'aify-comms' });
  const localStarts = localAgentStarts({ definitions, identity: cold, installed: () => installed });
  const post = (id = 'lead', show = false) => handleRequest({ method: 'POST', path: `/agents/${id}/herdr-space`, body: { show } },
    { agents: remote, lifecycle: { localStarts } });
  const state = async () => (await definitions.list()).definitions.find(row => row.id === 'lead');
  return { home, definitions, dir, api, remote, localStarts, post, state, seen };
}

test('local HTTP preference saves during the outage, without asking Comms or changing other fields', async t => {
  const f = await fixture(t);
  const before = await f.state();
  const result = await setAgentHerdrSpace('lead', false, { endpoint: 'http://fixture.invalid',
    fetchImpl: async (_url, req) => {
      const ans = await f.post('lead', JSON.parse(req.body).show);
      return Response.json(ans.body, { status: ans.status });
    } });
  assert.deepEqual(result, { ok: true, problem: '', herdrSpace: false }, 'standalone TUI gets the committed flag from HTTP');
  assert.deepEqual(f.seen, [], 'a bound edit must never reach the service setter');
  const after = await f.state();
  assert.deepEqual(after.agent, { ...before.agent, herdrSpace: false });
  assert.deepEqual([after.incarnation, after.revision], [before.incarnation, before.revision + 1]);
  assert.equal((await f.post()).body.herdrSpace, false);
  assert.equal((await f.state()).revision, after.revision, 'setting the same value does not bump the revision');
  const { storeId } = await f.definitions.list();
  const spec = await composeDefinedLaunch(after.agent, { agentId: 'lead', storeId,
    expectedIncarnation: after.incarnation, expectedRevision: after.revision }, {
    definitions: f.definitions, checkCwd: () => {}, platform: 'linux', baseEnv: {},
    resolve: () => [path.join(f.home, 'claude-aify')], readFile: () => wrapper,
  });
  assert.equal(spec.space, false, 'the next local launch uses the durable flag');
});

test('a stale online Comms roster cannot undo Tab on the picker row; the next normal definition PUT carries the flag', async t => {
  const f = await fixture(t, { online: true });
  let callbacks;
  const view = await startDaemonView({ stdin: { isTTY: true }, stdout: { isTTY: true },
    agents: () => agentStartPort(f.remote, f.localStarts), start: async options => { callbacks = options; return { stop() {} }; } });
  t.after(view.stop);
  const before = await callbacks.onStartList();
  assert.equal(before.agents[0].herdrSpace, true);
  const result = await callbacks.onSetHerdrSpace(before.agents[0], false);
  assert.equal(result.ok, true);
  const refreshed = await callbacks.onStartList();
  assert.equal(refreshed.agents[0].herdrSpace, false, 'the refreshed picker row undid Tab by trusting stale Comms data');
  assert.equal(result.herdrSpace, false);
  assert.deepEqual(f.seen.map(([method]) => method), ['GET', 'GET'], 'Tab used the service setter');
  const sync = new DefinitionSync({ api: f.api, store: f.definitions, installed: () => installed, machineId: 'fixture-machine' });
  await sync.pass('fixture-env');
  const put = f.seen.find(([verb]) => verb === 'PUT')?.[2];
  assert.deepEqual(put?.entries.map(row => [row.id, row.revision, row.definition.herdrSpace]), [['lead', 2, false]]);
});

for (const [arm, prepare, problem] of [
  ['incomplete', f => { tMockList(f, { definitions: [], unreadable: ['lead'], storeId: 'fixture' }); }, /definitions are not readable/],
  ['invalid', f => fs.writeFileSync(path.join(f.dir, 'lead.json'), '{}'), /invalid local definition/],
  ['resident', () => {}, /defined as resident/],
]) test(`${arm} local definition neither writes nor delegates`, async t => {
  const f = await fixture(t, { online: true, mode: arm === 'resident' ? 'resident' : 'managed' });
  prepare(f);
  const file = path.join(f.dir, 'lead.json');
  const before = fs.readFileSync(file);
  const result = await f.post();
  assert.equal(result.status, 409);
  assert.match(result.body.problem, problem);
  assert.deepEqual(f.seen, []);
  assert.deepEqual(fs.readFileSync(file), before, 'a refusal did not rewrite the definition');
});

function tMockList(f, listed) { f.definitions.list = async () => listed; }

test('an unanswered local setter is not proof of absence', async () => {
  assert.equal(typeof agentPorts.herdrSpaceSetter, 'function', 'the ownership decision is shared');
  const write = agentPorts.herdrSpaceSetter({ setHerdrSpace: () => assert.fail('an unanswered local owner must not delegate') },
    { setHerdrSpace: async () => {} });
  assert.equal(await write('lead', false), undefined);
});

test('only proved-absent local definition delegates the setting', async t => {
  const f = await fixture(t, { online: true });
  const result = await f.post('absent');
  assert.equal(result.status, 200);
  assert.deepEqual(f.seen, [['PATCH', '/api/v1/agents/absent/herdr-space', { show: false }]]);
  assert.equal((await f.definitions.list()).definitions.length, 1);
});

for (const mode of ['revision', 'incarnation']) test(`compare-and-set refuses a moved ${mode} without overwriting the winner`, async t => {
  const f = await fixture(t, { online: true });
  const before = await f.state();
  const realSet = f.definitions.set.bind(f.definitions);
  f.definitions.set = async (id, value, options) => {
    if (mode === 'incarnation') await f.definitions.remove(id);
    await realSet(id, { ...before.agent, model: 'winner' }, { installed });
    return realSet(id, value, options);
  };
  const result = await f.post();
  assert.equal(result.status, 409);
  assert.deepEqual([(await f.state()).agent.model, (await f.state()).agent.herdrSpace, f.seen], ['winner', true, []]);
});

test('a remote launch prepared before the preference revision changes cannot give birth', async t => {
  const f = await fixture(t);
  const { storeId } = await f.definitions.list();
  const before = await f.state();
  const definition = { storeId, incarnation: before.incarnation, revision: before.revision };
  const request = { agentId: 'lead', id: 'queued', machineId: 'fixture-machine', action: 'start', storeId,
    expectedIncarnation: before.incarnation, expectedRevision: before.revision, expectedLifetime: null };
  const launch = { agentId: 'lead', terminalId: 'fixture-terminal', runtime: 'claude-code', definition,
    cwd: f.home, argv: ['claude-aify'], env: {}, herdrSpace: true };
  let births = 0;
  const adapter = new LifecycleLaunch({ api: { prepareLifecycleLaunch: async () => ({ ok: true, launch }) },
    definitions: f.definitions, machineId: request.machineId, cwdRoots: () => [f.home], withinRoots: () => true,
    resolveCandidates: command => [command], buildSpec: () => ({ spec: {} }),
    processes: { start: () => { births++; return {}; } } });
  const prepared = await adapter.prepare('e', request, before.agent);
  await f.definitions.set('lead', { ...before.agent, herdrSpace: false }, { installed,
    expect: { incarnation: before.incarnation, revision: before.revision } });
  try {
    const result = await adapter.start('e', prepared, produce => f.definitions.admitStart(launch, produce));
    assert.match(result.refused, /changed since this start was queued/);
  } finally { assert.equal(births, 0, 'old Herdr preference must not reach process creation'); }
});
