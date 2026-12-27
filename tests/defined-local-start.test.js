import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DefinitionStore } from '../lib/agent-definitions.mjs';
import { LifecycleJournal } from '../lib/agent-lifecycle.mjs';
import { AgentStateHost } from '../lib/agent-state-host.mjs';
import { createAgentLifecyclePorts } from '../lib/daemon-agent-lifecycle.mjs';
import { handleRequest } from '../lib/protocol.mjs';
import { ServicePlugins, PluginProcesses } from '../lib/service-plugins.mjs';
import { AgentStarter } from '../lib/plugins/aify-comms/agent-starter.mjs';
import { CommsApi } from '../lib/plugins/aify-comms/api.mjs';
import { createCommsPlugin } from '../lib/plugins/aify-comms/index.mjs';
import { startKnownAgent } from '../lib/client-actions.mjs';
import { startOutcomeNotice } from '../lib/action-outcome.mjs';
import { LifecycleSync } from '../lib/plugins/aify-comms/lifecycle-sync.mjs';
import { LifecycleLaunch } from '../lib/plugins/aify-comms/lifecycle-launch.mjs';
import { buildStartSpec } from '../lib/start-spec.mjs';
import { createHandleBook } from '../lib/plugins/aify-comms/terminal-controls.mjs';
import { workspaceWithinRoots } from '../lib/plugins/aify-comms/claim.mjs';
import { BootFixture, deferred } from './fixtures/daemon-boot.mjs';

const lifetime = '11111111-1111-4111-8111-111111111111';
const text = '#!/usr/bin/env node\nHARNESS_WRAPPER_VERSION="1"\n';

async function rig(t, { contributor = null, needsSecrets = false, beforeSpawn = () => {}, blockBirth = false, marked = false } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'defined-local-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const launcher = path.join(home, 'claude-aify');
  fs.writeFileSync(launcher, text);
  const aifyHome = path.join(home, '.aify');
  const journal = new LifecycleJournal({ file: path.join(aifyHome, 'agent-lifecycle.json') });
  journal.initialize({ priorBoot: false });
  const state = new AgentStateHost({ aifyHome, instance: 'fixture', probe: () => new Map(), nowUs: () => 1_700_000_000_001_000 });
  state.boot();
  const definitions = new DefinitionStore({ dir: path.join(home, 'definitions') });
  const installed = new Set(['claude']);
  const agent = { name: 'Lead', role: 'coder', harness: 'claude', mode: 'managed', workspace: home,
    model: '', effort: '', instructions: '', env: { DEMO: 'definition' }, herdrSpace: false,
    ...(needsSecrets ? { secrets: { project: 'fixture', names: ['FIXTURE_SECRET'] } } : {}) };
  await definitions.set('lead', agent, { installed });
  const { storeId, definitions: [reading] } = await definitions.list();
  const definition = { storeId, incarnation: reading.incarnation, revision: reading.revision };
  const remote = { id: 'remote-start', agentId: 'lead', machineId: 'fixture-machine', storeId,
    expectedIncarnation: reading.incarnation, expectedRevision: reading.revision, expectedLifetime: null,
    action: 'start', requestedBy: 'operator' };
  let roots = [home], listener;
  const entered = deferred(), release = deferred(), births = [], carriers = [], attaches = [], reports = [], frames = [];
  const readyWait = deferred(), ready = deferred();
  let exitFact;
  t.after(() => { release.resolve(); ready.resolve('cancelled'); });
  const runner = {
    instance: () => 'fixture-runner', list: () => births.map(() => ({ id: 'worker', pid: 71 })), screenSightings: () => [],
    async start(spec, { admitSpawn }) {
      beforeSpawn(() => { roots = []; });
      await admitSpawn(spec.cwd);
      assert.equal(fs.existsSync(path.join(home, 'definitions', '.lock')), true, 'birth runs under the real definition lock');
      births.push(spec);
      entered.resolve();
      if (blockBirth) await release.promise;
      state.startManaged({ agentId: 'lead', lifetime, instance: 'fixture', handle: 'worker', pid: 71, definition });
      return { id: 'worker', pid: 71, ...(marked ? {
        launcherReady: {
          get result() {
            assert.equal(fs.existsSync(path.join(home, 'definitions', '.lock')), false, 'readiness must wait outside the birth lock');
            readyWait.resolve();
            return ready.promise;
          },
          cancel: () => ready.resolve('cancelled'),
        },
        exitFact: () => exitFact,
      } : {}) };
    },
    subscribe(id, out) { carriers.push(id); listener = out; return () => {}; },
  };
  const plugins = new ServicePlugins();
  const boot = new BootFixture();
  Object.assign(boot.options, { home, definitions, installed: () => installed, runner, plugins, roots: () => roots,
    readServices: () => contributor ? [{ name: 'fixture-service' }] : [], advertising: false });
  Object.assign(boot.factories, {
    state: () => ({ ...boot.state, host: state, lifecycleOwner: null,
      residents: { ...boot.state.residents, identity: id => state.rawIdentity(id) } }),
    lifecycle: options => createAgentLifecyclePorts({ ...options, localLaunch: { platform: 'linux',
      resolve: name => { assert.equal(name, 'claude-aify'); return [launcher]; },
      baseEnv: { PATH: '', aify_agent_id: 'parent', aify_comms_agent_id: 'parent', AIFY_COMMS_AGENT_ROLE: 'parent',
        CLAUDE_SESSION_ID: 'parent', AIFY_AGENT_LEASE: 'parent',
        CLAUDE_CODE_CHILD_SESSION: '1', aify_definition_revision: '77', AIFY_DEFINITION_INCARNATION: '42',
        AIFY_CHANNEL_ROUTE: 'parent-route', PI_SESSION_ID: 'parent', OMP_SESSION_ID: 'parent', AIFY_PI_SESSION_ID: 'parent',
        AIFY_LAUNCH_SERVICE: 'parent-service', aify_launch_endpoint: 'http://parent.invalid', AIFY_LAUNCH_MCP_TRANSPORT: 'stdio' },
    } }),
    plugins: async ({ registry, readServices }) => {
      for (const { name } of readServices()) await registry.add({ name, start() {}, stop() {}, capabilities: { spawnEnv: contributor } }, {});
      return () => {};
    },
  });
  await boot.boot();
  const ports = boot.session.agentState.lifecycle;
  const request = (method = 'POST', suffix = 'lead/start', agents = plugins.capability('agents')) =>
    handleRequest({ method, path: `/agents/${suffix}`, body: {} }, { agents, lifecycle: ports });
  const api = {
    async claimLifecycleRequests() { return { requests: [remote] }; },
    async prepareLifecycleLaunch() { return { ok: true, launch: { agentId: 'lead', runtime: 'claude-code', terminalId: 'term',
      argv: [launcher, '--remote'], cwd: home, env: {}, definition, herdrSpace: false } }; },
    async reportLifecycleAttachment(_env, _id, _machine, body) { attaches.push(body); return { ok: true, attachment: body }; },
    async reportLifecycleRequest(_env, _id, _machine, body) { reports.push(body); },
  };
  const adapter = new LifecycleLaunch({ api, machineId: 'fixture-machine', definitions, identity: ports.rawIdentity,
    handles: createHandleBook(), cwdRoots: () => roots, windows: false, withinRoots: workspaceWithinRoots,
    resolveCandidates: () => [launcher], buildSpec: input => buildStartSpec(input, { readFile: () => text, platform: 'linux' }),
    definitionFor: value => definitions.boundReading(value), spawnEnv: () => plugins.capabilities('spawnEnv'),
    processes: new PluginProcesses(runner, { cwdRoots: () => roots, windows: false }),
    sender: { send: (id, chunk) => frames.push([id, chunk]) },
  });
  const sync = new LifecycleSync({ api, lifecycle: ports.lifecycle, machineId: 'fixture-machine', plugin: adapter });
  function endBeforeReady() {
    exitFact = { code: 42, stopRequested: false };
    state.endManaged(lifetime);
    ready.resolve('ended');
  }
  return { request, boot, plugins, runner, ports, home, definition, definitions, births, entered, release, carriers, attaches, reports, frames,
    ready, readyWait, endBeforeReady, remote: () => sync.pass('fixture-environment'), output: chunk => listener(chunk) };
}

for (const registered of [false, true]) test(`a local defined start works with ${registered ? 'a non-comms contributor' : 'an empty registry'}`, async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', () => assert.fail('a local start sent an unexpected network request'));
  const f = await rig(t, { needsSecrets: registered, contributor: registered ? { field: 'secrets', contribute() {
    calls++;
    return { env: { FIXTURE_SECRET: 'fixture-only' } };
  } } : null });
  const list = await f.request('GET', 'startable');
  assert.equal(list.status, 200, 'local picker must not require a service');
  assert.deepEqual(list.body.agents.map(row => row.id), ['lead']);
  assert.equal(f.boot.captured.view.agents(), f.ports.localStarts, 'agentStartPort gives the TUI the same localAgentStarts port');
  const answer = await f.request();
  assert.equal(answer.status, 200, answer.body.problem);
  assert.equal(f.births.length, 1);
  const [spec] = f.births;
  assert.deepEqual(spec.definition, f.definition);
  assert.deepEqual(spec.args.slice(-2), ['--aify-agent', 'lead']);
  assert.equal(spec.service, 'aify-env');
  assert.equal(spec.cwd, f.home);
  assert.equal(spec.env.AIFY_AGENT_ID, 'lead');
  assert.equal(spec.env.AIFY_AGENT_ROLE, 'coder');
  assert.equal(spec.env.AIFY_SESSION_MODE, 'managed');
  for (const name of ['aify_agent_id', 'aify_comms_agent_id', 'AIFY_COMMS_AGENT_ID', 'AIFY_COMMS_AGENT_ROLE',
    'CLAUDE_SESSION_ID', 'AIFY_AGENT_LEASE', 'CLAUDE_CODE_CHILD_SESSION', 'aify_definition_revision',
    'AIFY_DEFINITION_INCARNATION', 'AIFY_CHANNEL_ROUTE', 'PI_SESSION_ID', 'OMP_SESSION_ID', 'AIFY_PI_SESSION_ID',
    'AIFY_LAUNCH_SERVICE', 'aify_launch_endpoint', 'AIFY_LAUNCH_MCP_TRANSPORT']) {
    assert.equal(name in spec.env, false, `local launch inherited ${name} from its parent`);
  }
  assert.equal(spec.env.DEMO, 'definition');
  assert.equal(spec.env.FIXTURE_SECRET, registered ? 'fixture-only' : undefined);
  assert.equal(calls, Number(registered));
  assert.equal(f.ports.rawIdentity('lead').current.lifetime, lifetime);
  assert.deepEqual(f.carriers, []);
  assert.deepEqual(f.attaches, []);
});

for (const outcome of ['ready', 'exit']) test(`a local marked birth waits outside the lock and settles on ${outcome}`,
  { timeout: 5000 }, async t => {
    const f = await rig(t, { marked: true });
    const start = f.request();
    const waited = await Promise.race([f.readyWait.promise.then(() => true), start.then(() => false)]);
    assert.equal(waited, true, 'the HTTP start settled without asking for readiness');
    const competing = await f.request();
    assert.equal(competing.status, 409);
    assert.equal(f.births.length, 1);
    if (outcome === 'ready') f.ready.resolve('ready');
    else f.endBeforeReady();
    const answer = await start;
    assert.equal(answer.status, outcome === 'ready' ? 200 : 409);
    if (outcome === 'exit') assert.match(answer.body.problem, /launcher exited during start \(code 42\)/);
  });

test('composeDefinedLaunch refuses a named secret without a contributor before any birth', async t => {
  const f = await rig(t, { needsSecrets: true });
  const reply = await f.request();
  assert.equal(reply.status, 409);
  assert.match(reply.body.problem, /no plugin started on this host supplies/);
  assert.deepEqual(f.births, []);
});

test('revoking the root at Runner admission refuses the local birth', async t => {
  const f = await rig(t, { beforeSpawn: revoke => revoke() });
  const reply = await f.request();
  assert.equal(reply.status, 409);
  assert.match(reply.body.problem, /outside this host's launch roots/);
  assert.deepEqual(f.births, []);
});

test('a remote refusal does not become a successful local Start', async t => {
  const f = await rig(t);
  const remote = { start: async () => ({ started: false, problem: 'service refused' }) };
  assert.equal((await f.request('POST', 'lead/start', remote)).body.problem, 'service refused');
  assert.deepEqual(f.births, []);
});

const roster = { agents: { lead: { machineId: 'fixture-machine', sessionMode: 'managed', status: 'available' } } };
const localNotice = 'started locally; aify-comms did not answer';
const connectionFailure = code => new TypeError('fetch failed', { cause: { code } });

function starter(f, fetchImpl, endpoint = 'http://fixture.invalid') {
  return Object.assign(new AgentStarter({ api: new CommsApi({ endpoint, fetchImpl, credential: async () => '', identity: { bridgeId: 'fixture' } }),
    machineId: 'fixture-machine', definitions: f.definitions }), { service: 'aify-comms' });
}

async function bind(t, handle) {
  const server = createServer(handle);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const stop = () => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); };
  t.after(() => server.listening ? stop() : undefined);
  return { endpoint: `http://127.0.0.1:${server.address().port}`, stop };
}

test('closed loopback Comms port offers and starts the bound definition once, and a late claim loses', async t => {
  const f = await rig(t);
  const port = await bind(t, () => assert.fail('the reserved Comms fixture was not closed'));
  await port.stop();
  const calls = [];
  const api = new CommsApi({ endpoint: port.endpoint, credential: async () => '', identity: { bridgeId: 'fixture' },
    fetchImpl: async (url, opts) => {
      assert.equal(new URL(url).origin, port.endpoint);
      if (!url.endsWith('/api/v1/agents')) {
        assert.doesNotMatch(url, /\/agents\/lead\/control$/, 'remote Start must not be sent');
        return Response.json({ requests: [], controls: [] });
      }
      calls.push(opts.method);
      try { return await fetch(url, opts); }
      catch (error) { assert.equal(error.cause?.code, 'ECONNREFUSED'); throw error; }
    } });
  const plugin = createCommsPlugin({ endpoint: port.endpoint, api, machineId: 'fixture-machine', definitions: f.definitions,
    advertisement: () => ({ hostname: 'fixture', kind: 'test' }), setTimeoutImpl: () => 1, clearTimeoutImpl: () => {} });
  assert.deepEqual(await f.plugins.add(plugin, { processes: f.runner }), {});
  t.after(() => f.plugins.stopAll());
  const list = await f.request('GET', 'startable');
  assert.equal(list.body.service, 'aify-env');
  assert.deepEqual(list.body.agents.map(row => row.id), ['lead'], 'refused roster transport did not offer the local definition');
  const http = await f.request();
  assert.equal(http.status, 200);
  assert.deepEqual([http.body.started, http.body.notice, f.births.length, calls], [true, localNotice, 1, ['GET', 'GET']]);
  const client = await startKnownAgent('lead', { endpoint: 'http://fixture.invalid', fetchImpl: async () => Response.json(http.body) });
  assert.match(startOutcomeNotice({ id: 'lead' }, client), /started locally; aify-comms did not answer/);
  const journal = JSON.parse(fs.readFileSync(path.join(f.home, '.aify', 'agent-lifecycle.json'), 'utf8'));
  const entries = Object.entries(journal.records);
  assert.equal(entries.length, 1);
  assert.match(entries[0][0], /^local-fallback-/);
  assert.deepEqual([entries[0][1].result.status, entries[0][1].result.resultLifetime], ['done', lifetime]);
  await f.remote();
  assert.deepEqual([f.births.length, f.reports[0]?.status, f.attaches.length], [1, 'refused', 0], 'late remote Start must not attach or make a second birth');
});

for (const code of ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']) test(`Start connect failure ${code} before send can fall back`, async t => {
  const f = await rig(t);
  const methods = [];
  const remote = starter(f, async (_url, { method }) => {
    methods.push(method);
    if (method === 'GET') return Response.json(roster);
    throw connectionFailure(code);
  });
  const answer = await f.request('POST', 'lead/start', remote);
  assert.deepEqual([answer.status, answer.body.notice, f.births.length, methods], [200, localNotice, 1, ['GET', 'POST']]);
});

for (const [how, fail] of [['dropped', () => { throw connectionFailure('ECONNRESET'); }],
  ['timed out', () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); }]]) {
  test(`a roster read that is ${how} asked for no Start, so the local route runs`, async t => {
    const f = await rig(t);
    const methods = [];
    const remote = starter(f, async (_url, { method }) => { methods.push(method); return fail(); });
    assert.deepEqual((await f.request('GET', 'startable', remote)).body.agents.map(row => row.id), ['lead']);
    const answer = await f.request('POST', 'lead/start', remote);
    assert.deepEqual([answer.status, answer.body.notice, f.births.length, methods], [200, localNotice, 1, ['GET', 'GET']]);
  });
}

for (const [how, reply] of [['refused', () => new Response('denied', { status: 503 })], ['refused in its body', () => Response.json({ ok: false, error: 'denied' })]]) {
  test(`a roster read that is ${how} was answered, so nothing starts locally`, async t => {
    const f = await rig(t);
    const answer = await f.request('POST', 'lead/start', starter(f, async () => reply()));
    assert.deepEqual([answer.status, answer.body.started, f.births.length], [409, false, 0]);
    assert.match(answer.body.problem, /denied/);
  });
}

test('unstarted Comms plugin allows the local picker and Start', async t => {
  const f = await rig(t);
  const remote = createCommsPlugin({ endpoint: 'http://fixture.invalid' }).capabilities.agents;
  assert.equal((await f.request('GET', 'startable', remote)).body.agents[0]?.id, 'lead');
  const result = await f.request('POST', 'lead/start', remote);
  assert.deepEqual([result.body.notice, f.births.length], [localNotice, 1]);
});

for (const [arm, post, status, problem] of [
  ['accepted', () => Response.json({ ok: true, queued: true }), 200, /^$/],
  ['HTTP refusal', () => new Response('denied', { status: 409 }), 409, /denied/],
  ['in-body refusal', () => Response.json({ ok: false, error: 'denied' }), 409, /denied/],
  ['malformed reply', () => new Response('not json'), 409, /outcome unknown: .*no valid JSON/],
  ['missing receipt', () => Response.json({ ok: true }), 409, /outcome unknown/],
  ['cause missing', () => { throw new TypeError('fetch failed'); }, 409, /outcome unknown/],
  ['reset', () => { throw connectionFailure('ECONNRESET'); }, 409, /outcome unknown/],
  ['timeout', () => { throw new DOMException('late', 'TimeoutError'); }, 409, /outcome unknown/],
]) test(`Start ${arm} does not retry locally`, async t => {
  const f = await rig(t);
  let posts = 0;
  const remote = starter(f, async (_url, { method }) => {
    if (method === 'GET') return Response.json(roster);
    posts++;
    return post();
  });
  const result = await f.request('POST', 'lead/start', remote);
  assert.deepEqual([result.status, posts, f.births.length], [status, 1, 0], 'remote result must not produce a local birth');
  assert.match(result.body.problem, problem);
});

test('Comms receives the Start but drops its response: no local retry', async t => {
  const f = await rig(t);
  const post = [];
  const service = await bind(t, async (req, res) => {
    if (req.method === 'GET') { res.end(JSON.stringify(roster)); return; }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    post.push([req.url, JSON.parse(Buffer.concat(chunks).toString('utf8'))]);
    req.socket.destroy();
  });
  const remote = starter(f, (url, opts) => {
    assert.equal(new URL(url).origin, service.endpoint);
    return fetch(url, opts);
  }, service.endpoint);
  const result = await f.request('POST', 'lead/start', remote);
  assert.deepEqual(post, [['/api/v1/agents/lead/control', { action: 'start', from_agent: 'aify-env' }]]);
  assert.deepEqual([result.status, f.births.length], [409, 0]);
  assert.match(result.body.problem, /outcome unknown/);
  const client = await startKnownAgent('lead', { endpoint: 'http://fixture.invalid', fetchImpl: async () => Response.json(result.body) });
  const notice = startOutcomeNotice({ id: 'lead' }, client);
  assert.match(notice, /outcome unknown/);
  assert.doesNotMatch(notice, /refused/);
});

test('a foreign definition owner in a successful roster remains authoritative', async t => {
  const f = await rig(t);
  const calls = [];
  const remote = starter(f, async (_url, { method }) => {
    calls.push(method);
    return Response.json({ agents: { lead: { ...roster.agents.lead, definition: { state: 'defined', ownerMachineId: 'other-host' } } } });
  });
  const result = await f.request('POST', 'lead/start', remote);
  assert.match(result.body.problem, /defined on other-host/);
  assert.deepEqual([result.status, calls, f.births.length], [409, ['GET'], 0]);
});

for (const [arm, options, prepare, problem, births] of [
  ['invalid definition', {}, f => fs.writeFileSync(path.join(f.home, 'definitions', 'lead.json'), '{}'), /no valid local definition/, 0],
  ['existing worker', {}, f => f.request(), /already has a worker/, 1],
  ['revoked launch grant', { beforeSpawn: revoke => revoke() }, () => {}, /outside this host.s launch roots/, 0],
  ['unavailable secret', { needsSecrets: true }, () => {}, /no plugin started on this host supplies/, 0],
]) test(`outage fallback keeps the ${arm} guard`, async t => {
  const f = await rig(t, options);
  await prepare(f);
  const remote = starter(f, async () => { throw connectionFailure('ECONNREFUSED'); });
  const result = await f.request('POST', 'lead/start', remote);
  assert.match(result.body.problem, problem);
  assert.deepEqual([result.status, result.body.started, f.births.length], [409, false, births]);
});

for (const first of ['local', 'remote']) test(`${first} wins the local-vs-remote race without a duplicate birth`, async t => {
  const f = await rig(t, { blockBirth: true });
  const runLocal = () => f.request();
  const runRemote = () => f.remote();
  const winner = first === 'local' ? runLocal() : runRemote();
  await Promise.race([f.entered.promise, winner.then(() => assert.fail('the first route did not reach birth'))]);
  // The remote contender hits the pending journal slot while the local birth holds the lock.
  // The local contender first has to read the store, so observe that wait before releasing the remote birth.
  let pendingLoser;
  if (first === 'local') {
    const rejected = await runRemote();
    f.release.resolve();
    assert.equal(f.reports[0]?.outcome, 'agent-reserved', 'remote contender must hit the shared pending journal slot');
    pendingLoser = Promise.resolve(rejected);
  } else {
    const reading = deferred();
    const list = f.definitions.list.bind(f.definitions);
    const observed = t.mock.method(f.definitions, 'list', (...args) => { reading.resolve(); return list(...args); });
    pendingLoser = runLocal();
    const beganReading = await Promise.race([reading.promise.then(() => true), pendingLoser.then(() => false)]);
    observed.mock.restore();
    if (!beganReading) f.release.resolve();
    assert.equal(beganReading, true, 'the local contender did not reach the store read');
  }
  f.release.resolve();
  const [result, loser] = await Promise.all([winner, pendingLoser]);
  assert.equal(f.births.length, 1, 'both routes reached a worker birth for one definition');
  if (first === 'local') {
    assert.equal(result.status, 200);
    assert.equal(loser.outcome, 'synced');
    assert.equal(f.reports[0].status, 'refused', 'remote contender must lose safely');
    assert.deepEqual(f.carriers, []);
    assert.deepEqual(f.attaches, []);
  } else {
    assert.equal(loser.status, 409);
    assert.equal(result.outcome, 'synced');
    assert.equal(f.reports[0].status, 'done');
    assert.deepEqual(f.carriers, ['worker']);
    assert.deepEqual(f.attaches, [{ terminalId: 'term', handle: 'worker', processId: 71, lifetime }]);
    f.output('PTY data');
    assert.deepEqual(f.frames, [['term', 'PTY data']]);
  }
});
