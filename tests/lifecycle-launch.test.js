import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FORK_CARRIERS, ManagedLifetimes } from '../lib/managed-lifetimes.mjs';
import { createCommsPlugin } from '../lib/plugins/aify-comms/index.mjs';
import { CommsApi } from '../lib/plugins/aify-comms/api.mjs';
import { LifecycleSync } from '../lib/plugins/aify-comms/lifecycle-sync.mjs';
import { createHandleBook } from '../lib/plugins/aify-comms/terminal-controls.mjs';
import { createOutputSender } from '../lib/plugins/aify-comms/output-sender.mjs';
import { buildStartSpec } from '../lib/start-spec.mjs';
import { workspaceWithinRoots } from '../lib/plugins/aify-comms/claim.mjs';

const request = { id: 'r', agentId: 'a', machineId: 'm', storeId: 's', expectedIncarnation: 2,
  expectedRevision: 3, expectedLifetime: null, action: 'start', requestedBy: 'operator' };
const agent = { id: 'a', mode: 'managed', harness: 'hermes' };
const launcher = 'C:/sealed/wrapper';
const launch = { agentId: 'a', runtime: 'hermes', terminalId: 't', argv: [launcher, '--session', 'native'],
  cwd: 'C:/sealed/work', definition: { storeId: 's', incarnation: 2, revision: 3 },
  env: { OWN: 'overlay' }, unsetEnv: ['STRIP'], cols: 91, rows: 24, herdrSpace: false };
const tick = () => new Promise(resolve => setImmediate(resolve));
const runLocked = async produce => ({ produced: await produce() });
async function fixture(patch = {}) {
  const { LifecycleLaunch } = await import('../lib/plugins/aify-comms/lifecycle-launch.mjs');
  const events = []; const posts = []; const handles = createHandleBook(); let output; let exit; let released = 0;
  const api = { prepareLifecycleLaunch: async (...args) => { events.push(['prepare', ...args]); return { ok: true, launch: { ...launch, ...patch.launch } }; },
    reportLifecycleAttachment: async (...args) => { events.push(['attachment', ...args]); if (patch.attachmentError) throw Error('attachment-lost'); return { ok: true, attachment: args[3] }; },
    terminalOutput: async (id, body) => { posts.push([id, body]); } };
  const processes = { list: () => [], start: async spec => { events.push(['start', spec]); return { id: 'runner-new', pid: 123, cols: 91, rows: 24, ...patch.spawn?.(spec), ...patch.started }; },
    subscribe: (id, onOutput, onExit) => { events.push(['subscribe', id]); output = onOutput; exit = onExit; return patch.subscriptionFails ? null : () => { released++; }; } };
  const definitions = { list: async () => ({ storeId: 's', definitions: [{ id: 'a', incarnation: 2, revision: 3, agent: patch.agent ?? agent, problems: [] }] }),
    admitStart: () => { throw Error('adapter must not nest definition lock'); } };
  const adapter = new LifecycleLaunch({ api, processes, definitions, machineId: 'm', handles,
    identity: async id => { events.push(['identity', id]); return patch.identity || { conflict: false, unknown: false,
      current: { agentId: 'a', handle: 'runner-new', pid: 123, lifetime: 'actual-new-lifetime' } }; },
    cwdRoots: patch.cwdRoots ?? (async () => ['C:/sealed/work']), windows: true, withinRoots: workspaceWithinRoots,
    baseEnv: { OWN: 'inherited', STRIP: 'remove', KEEP: 'yes', ...patch.baseEnv }, resolveCandidates: () => ['C:/sealed/rejected', launcher],
    buildSpec: spec => buildStartSpec(spec, { platform: 'linux', dirExists: () => false,
      readFile: file => file.endsWith('rejected') ? 'not enrolled' : '#!/usr/bin/env node\nHARNESS_WRAPPER_VERSION="1"\n' + (patch.features ?? '') }),
    sender: createOutputSender({ post: (id, body) => api.terminalOutput(id, body), status: 'attached' }) });
  return { adapter, api, events, posts, handles, output: value => output(value), exit: (...args) => exit(...args), released: () => released };
}

const SOURCE = 'a0a00000-0000-4000-8000-000000000001';
const DESTINATION = 'a0a00000-0000-4000-8000-000000000002';
const readyMarker = 'HARNESS_WRAPPER_LAUNCH_READY="1"';
const forkMarker = 'HARNESS_WRAPPER_FORK_SESSION="1"';
const bothMarkers = `${readyMarker}\n${forkMarker}`;
const forkAgent = { ...agent, harness: 'claude', env: { aify_fork_from_handle: SOURCE } };
const spawnRequest = { ...request, action: 'spawn' };
const ordinaryArgs = [launcher, '--aify-agent', 'a', '--auto'];
const forkLaunch = { runtime: 'claude-code', argv: [], sessionHandle: DESTINATION,
  env: { AIFY_FORK_FROM_HANDLE: SOURCE, _aify_fork_source: SOURCE, aify_session_handle: SOURCE, CLAUDE_SESSION_ID: SOURCE },
  fork: { sourceHandle: SOURCE, argv: ordinaryArgs } };

function nativeFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'env-fork-admission-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const parent = path.join(dir, `${SOURCE}.jsonl`), child = path.join(dir, `${DESTINATION}.jsonl`);
  const history = Buffer.from('original fixture history\n');
  fs.writeFileSync(parent, history);
  const children = [];
  const launches = new ManagedLifetimes({ managedHost: () => ({ instance: 'fixture', url: 'http://127.0.0.1:1',
    host: { startManaged() {}, endManaged() { return {}; } } }) });
  const spawn = spec => {
    const birth = launches.spawn(spec, actual => {
      children.push(actual);
      if (actual.env?.AIFY_FORK_FROM_HANDLE === SOURCE) fs.copyFileSync(parent, child, fs.constants.COPYFILE_EXCL);
      else fs.writeFileSync(child, 'unexpected fresh start');
      const token = actual.env?.AIFY_LAUNCH_READY_TOKEN;
      if (token) assert.equal(launches.acknowledgeLauncher(spec.agentId, { token,
        lifetime: actual.env.AIFY_LIFETIME, instance: actual.env.AIFY_ENV_INSTANCE }), true);
      return { pid: 123 };
    });
    return { launcherReady: birth.readiness };
  };
  const untouched = () => {
    assert.equal(children.length, 0, 'a refusal reached the child creation port');
    assert.equal(fs.existsSync(child), false, 'a refusal wrote a child transcript');
    assert.deepEqual(fs.readFileSync(parent), history, 'a refusal changed the parent transcript');
  };
  return { children, spawn, untouched, transcripts: () => [fs.readFileSync(parent), fs.readFileSync(child)], history };
}

test('fork-only launch selects the new child once through the bound spawn', async t => {
  const native = nativeFixture(t);
  const f = await fixture({ agent: forkAgent, launch: forkLaunch, features: bothMarkers, spawn: native.spawn });
  let prepared;
  try { prepared = await f.adapter.prepare('e', spawnRequest, forkAgent); }
  catch (error) { native.untouched(); throw error; }
  await f.adapter.start('e', prepared, runLocked);
  await assert.rejects(f.adapter.start('e', prepared, runLocked), /lifecycle-launch-not-prepared/);
  assert.equal(native.children.length, 1);
  const { args, env } = native.children[0];
  assert.deepEqual(args, ordinaryArgs.slice(1));
  assert.equal(env.AIFY_FORK_FROM_HANDLE, SOURCE);
  assert.equal(env.AIFY_SESSION_HANDLE, DESTINATION);
  assert.equal(env.CLAUDE_SESSION_ID, DESTINATION);
  assert.deepEqual(Object.entries(env).filter(([, value]) => value === SOURCE), [['AIFY_FORK_FROM_HANDLE', SOURCE]]);
  assert.deepEqual(native.transcripts(), [native.history, native.history]);
  f.handles.forget('t');
});

test('a fork refuses an older or unbound launcher before a child or transcript exists', async t => {
  for (const features of [readyMarker, forkMarker, `${bothMarkers}\n${forkMarker}`]) {
    const native = nativeFixture(t);
    const f = await fixture({ agent: forkAgent, launch: forkLaunch, features, spawn: native.spawn });
    const prepared = await f.adapter.prepare('e', spawnRequest, forkAgent);
    const refusal = await f.adapter.start('e', prepared, runLocked).then(() => null, error => error);
    native.untouched();
    assert.match(refusal?.message ?? '', /launcher fork capability/);
  }
});

test('a fork refuses malformed or foreign intent rather than emitting any launch', async t => {
  const native = nativeFixture(t);
  for (const [wire, row, defined] of [
    [{ ...forkLaunch, argv: ordinaryArgs }, spawnRequest, forkAgent],
    [{ ...forkLaunch, fork: null }, spawnRequest, forkAgent],
    [{ ...forkLaunch, fork: { ...forkLaunch.fork, sourceHandle: DESTINATION.toUpperCase() } }, spawnRequest, forkAgent],
    [{ ...forkLaunch, fork: { ...forkLaunch.fork, sourceHandle: 'not-a-uuid' } }, spawnRequest, forkAgent],
    [forkLaunch, { ...spawnRequest, action: 'restart' }, forkAgent],
    [forkLaunch, { ...spawnRequest, expectedLifetime: 'previous-child' }, forkAgent],
    [{ ...forkLaunch, runtime: 'hermes' }, spawnRequest, agent],
  ]) {
    const f = await fixture({ agent: defined, launch: wire, features: bothMarkers, spawn: native.spawn });
    await assert.rejects(f.adapter.prepare('e', row, defined), /lifecycle-fork-binding-invalid/);
    assert.ok(!f.events.some(([event]) => event === 'start'));
    native.untouched();
  }
});

for (const [kind, harness, runtime, action, args] of [
  ['restart', 'claude', 'claude-code', 'restart', [...ordinaryArgs, '--resume', DESTINATION]],
  ['resume', 'claude', 'claude-code', 'start', [...ordinaryArgs, '--resume', DESTINATION]],
  ['Codex spawn', 'codex', 'codex', 'spawn', ordinaryArgs],
  ['Hermes spawn', 'hermes', 'hermes', 'spawn', ordinaryArgs],
]) test(`${kind} cannot pass an ambient fork source to its child`, async t => {
  const native = nativeFixture(t);
  const bound = { ...forkAgent, harness };
  const f = await fixture({ agent: bound, launch: { runtime, argv: args, env: { AIFY_FORK_FROM_HANDLE: SOURCE } },
    baseEnv: { Aify_Fork_From_Handle: SOURCE }, features: bothMarkers, spawn: native.spawn });
  await f.adapter.start('e', await f.adapter.prepare('e', { ...request, action }, bound), runLocked);
  const { args: received, env } = native.children[0];
  assert.equal([...received, ...Object.values(env)].includes(SOURCE), false, 'child received the raw source handle');
  assert.deepEqual(received, args.slice(1));
  f.handles.forget('t');
});

test('a resident start cannot pass an ambient fork source to its child', t => {
  assert.deepEqual(FORK_CARRIERS, ['AIFY_FORK_FROM_HANDLE', '_AIFY_FORK_SOURCE']);
  const native = nativeFixture(t);
  native.spawn({ args: ['--aify-agent', 'resident'], env: { aify_fork_from_handle: SOURCE } });
  const { args, env } = native.children[0];
  assert.equal([...args, ...Object.values(env)].includes(SOURCE), false, 'resident received the raw source handle');
});

test('attachment transport reaches an integer-accepting service consumer', async () => {
  const f = await fixture(); const bodies = [];
  const transport = new CommsApi({ endpoint: 'http://example.invalid', identity: { bridgeId: 'b' }, credential: async () => '',
    fetchImpl: async (url, options) => {
      const body = JSON.parse(options.body); bodies.push(body);
      assert.ok(Number.isSafeInteger(body.processId) && body.processId > 0, 'service requires integer processId');
      return { ok: true, json: async () => ({ ok: true, attachment: body }) };
    } });
  f.api.reportLifecycleAttachment = (...args) => transport.reportLifecycleAttachment(...args);
  await f.adapter.start('e', await f.adapter.prepare('e', request, agent), runLocked);
  assert.equal(bodies[0].processId, 123); assert.equal(bodies[0].bridgeId, 'b');
});

test('API sends exact launch and attachment requests with its own bridge identity', async () => {
  const calls = [];
  const api = new CommsApi({ endpoint: 'http://example.invalid', identity: { bridgeId: 'actual-bridge' }, credential: async () => '',
    fetchImpl: async (url, options) => {
      assert.equal(options.method, 'POST');
      assert.match(url, /\/environments\/e%2Fx\/lifecycle-requests\/r%2Fx\/(launch|attachment)$/);
      calls.push([url, JSON.parse(options.body)]); return { ok: true, json: async () => ({ ok: true }) };
    } });
  await api.prepareLifecycleLaunch('e/x', 'r/x', 'm');
  const receipt = { terminalId: 't', handle: 'h', processId: '123', lifetime: 'life', cols: 90, rows: 20, bridgeId: 'forged' };
  await api.reportLifecycleAttachment('e/x', 'r/x', 'm', receipt);
  assert.deepEqual(calls[0][1], { bridgeId: 'actual-bridge', machineId: 'm' });
  assert.deepEqual(calls[1][1], { ...receipt, bridgeId: 'actual-bridge', machineId: 'm' });
});

test('new managed launch uses actual spec, runner subscription and poststart lifetime before attachment', async () => {
  const f = await fixture(); const prepared = await f.adapter.prepare('e', request, agent);
  assert.equal(f.events.filter(e => e[0] === 'start').length, 0);
  await f.adapter.start('e', prepared, runLocked);
  assert.deepEqual(f.events.map(e => e[0]), ['prepare', 'start', 'subscribe', 'identity', 'attachment']);
  const spec = f.events.find(e => e[0] === 'start')[1];
  assert.equal(spec.command, launcher); assert.equal(spec.launcher, launcher); assert.equal(spec.id, 't'); assert.equal(spec.agentId, 'a');
  assert.deepEqual(spec.args, ['--session', 'native']); assert.equal(spec.space, false);
  assert.deepEqual(spec.env, { OWN: 'overlay', KEEP: 'yes' });
  assert.deepEqual(f.events.at(-1).slice(1), ['e', 'r', 'm', { terminalId: 't', handle: 'runner-new', processId: 123,
    lifetime: 'actual-new-lifetime', cols: 91, rows: 24 }]);
  assert.equal(f.handles.handleFor('t'), 'runner-new');
  f.output('TAIL'); await tick(); f.exit(0, 'SIGTERM'); await f.handles.exitMarkersSettled();
  assert.deepEqual(f.posts.map(p => p[1].output), ['TAIL', '\n[terminal exited]\n']);
  assert.equal(f.posts.at(-1)[1].exitCode, 0); assert.equal(f.posts.at(-1)[1].exitSignal, 'SIGTERM');
  assert.equal(f.handles.handleFor('t'), ''); assert.equal(f.released(), 1);
});

// Exercise definitionLaunchOverlay through the claimed lifecycle, not by calling it alone.
test('claimed lifecycle gives the bound definition priority over inheritance without changing wire authority', async () => {
  const bound = { ...agent, role: 'reviewer', env: { demo: 'definition', DEFINITION_ONLY: 'bound-value',
    claude_session_id: 'definition-cannot-select-a-session', CLAUDE_CODE_CHILD_SESSION: 'never-restore' } };
  const wireEnv = { demo: 'definition', CLAUDE_SESSION_ID: 'wire-session', AIFY_AGENT_ROLE: 'wire-role',
    AIFY_COMMS_AGENT_ID: 'wire-legacy-id', AIFY_MANAGED_MODEL: 'wire-model', AIFY_MANAGED_EFFORT: 'high', AIFY_HERMES_FRESH_CONTEXT: '1' };
  const f = await fixture({ agent: bound, baseEnv: { DEMO: 'host-value', aify_comms_agent_role: 'host-role',
    aify_comms_agent_id: 'host-id',
    CLAUDE_CODE_CHILD_SESSION: 'host-child' }, launch: { env: wireEnv, unsetEnv: ['STRIP', 'CLAUDE_CODE_CHILD_SESSION'] } });
  const { spec } = await f.adapter.prepare('e', request, bound);
  if (process.platform === 'win32') {
    const child = spawnSync(process.execPath, ['-e', 'process.stdout.write(process.env.demo ?? "missing")'],
      { env: spec.env, encoding: 'utf8', timeout: 5000 });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stdout, 'definition', 'the actual Windows environment must not select the inherited spelling');
  }
  assert.equal(Object.hasOwn(spec.env, 'DEMO'), false, 'Windows folds collisions with the bound names');
  assert.equal(spec.env.demo, 'definition');
  assert.equal(spec.env.DEFINITION_ONLY, 'bound-value');
  assert.equal(Object.hasOwn(spec.env, 'AIFY_COMMS_AGENT_ROLE'), false, 'Env must not supply a legacy role');
  assert.equal(Object.hasOwn(spec.env, 'aify_comms_agent_role'), false, 'the host role alias must not leak');
  assert.equal(Object.hasOwn(spec.env, 'aify_comms_agent_id'), false, 'the host ID alias must not leak');
  assert.equal(Object.hasOwn(spec.env, 'CLAUDE_CODE_CHILD_SESSION'), false, 'wire unset wins over a definition');
  assert.equal(Object.hasOwn(spec.env, 'claude_session_id'), false, 'wire session spelling wins without a case variant');
  for (const [key, value] of Object.entries(wireEnv)) assert.equal(spec.env[key], value, key);
  assert.deepEqual(spec.args, ['--session', 'native']);
  assert.equal(spec.cwd, launch.cwd);
});

for (const [name, bad] of Object.entries({ root: { cwd: 'C:/elsewhere' }, runtime: { runtime: 'codex' },
  agent: { agentId: 'b' }, tuple: { definition: { storeId: 's', incarnation: 2, revision: 4 } },
  argv: { argv: [] }, malformedArgv: { argv: [launcher, 42] } })) {
  test(`preparation refuses ${name} before any child`, async () => {
    const f = await fixture({ launch: bad });
    await assert.rejects(f.adapter.prepare('e', request, agent));
    assert.equal(f.events.filter(e => e[0] === 'start').length, 0);
  });
}
for (const [name, patch] of Object.entries({ subscription: { subscriptionFails: true }, attachment: { attachmentError: true },
  lifetime: { identity: { conflict: false, unknown: false, current: null } },
  wrongWorker: { identity: { conflict: false, unknown: false, current: { agentId: 'a', handle: 'old', pid: 999, lifetime: 'old' } } } })) {
  test(`poststart ${name} failure propagates without retry or cleanup`, async () => {
    const f = await fixture(patch); const prepared = await f.adapter.prepare('e', request, agent);
    await assert.rejects(f.adapter.start('e', prepared, runLocked));
    assert.equal(f.events.filter(e => e[0] === 'start').length, 1); assert.equal(f.handles.handleFor('t'), 'runner-new');
    if (!patch.attachmentError) assert.equal(f.events.filter(e => e[0] === 'attachment').length, 0);
    f.handles.forget('t');
  });
}

test('LifecycleSync passes invocation-bound preparation/start callbacks to the generic owner', async () => {
  const seen = []; const prepared = { spec: 'prepared' };
  const plugin = { prepare: async (...args) => { seen.push(args); return prepared; }, start: async (...args) => { seen.push(args); } };
  const sync = new LifecycleSync({ api: { claimLifecycleRequests: async () => ({ requests: [request] }),
    reportLifecycleRequest: async () => {} }, machineId: 'm', plugin,
    lifecycle: { execute: async (row, callbacks) => { assert.equal(row, request); assert.ok(callbacks);
      await callbacks.start(await callbacks.buildSpec(agent, row), runLocked); return { status: 'done' }; } } });
  const { signal } = new AbortController();
  assert.equal((await sync.pass('e', { signal })).outcome, 'synced');
  const [service, spec, admit, wait] = seen[1];
  assert.deepEqual([seen[0], [service, spec, admit]], [['e', request, agent], ['e', prepared, runLocked]]);
  assert.equal(wait.signal, signal);
  assert.equal(typeof wait.onWait, 'function');
});

test('tracked plugin lifecycle loop supplies its launch adapter callbacks', async () => {
  let callbacks, offered = [request];
  const plugin = createCommsPlugin({ api: { heartbeat: async () => ({}), claim: async () => ({}),
    claimControls: async () => ({ controls: [] }), claimLifecycleRequests: async () => ({ requests: offered.splice(0) }),
    reportLifecycleRequest: async () => {} }, machineId: 'm',
    agents: { lifecycle: { execute: async (row, ports) => { callbacks = ports; return { status: 'done' }; } }, rawIdentity: () => ({}) },
    advertisement: () => ({ kind: 'test', hostname: 'host' }), cwdRoots: () => [],
    setTimeoutImpl: () => 1, clearTimeoutImpl: () => {} });
  await plugin.start({ processes: { list: () => [] }, log: () => {} }); await tick();
  assert.equal(typeof callbacks?.buildSpec, 'function'); assert.equal(typeof callbacks?.start, 'function');
  await plugin.stop();
});

for (const pid of [0, -1, '123', true, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
  test(`invalid runner PID ${typeof pid}:${String(pid)} cannot be transported or retried`, async () => {
    const f = await fixture({ started: { pid } });
    const prepared = await f.adapter.prepare('e', request, agent);
    await assert.rejects(f.adapter.start('e', prepared, runLocked), /lifetime-unavailable/);
    assert.equal(f.events.filter(e => e[0] === 'attachment').length, 0);
    await assert.rejects(f.adapter.start('e', prepared, runLocked), /not-prepared/);
    assert.equal(f.events.filter(e => e[0] === 'start').length, 1);
    f.handles.forget('t');
  });
}

// As production's runLocked answers a produced refusal (agent-lifecycle.mjs #startInvocation).
const runLockedRefusing = async produce => { const produced = await produce(); return produced?.refused ? { refused: produced.refused } : { produced }; };

test('a launch root removed between prepare and start refuses the start under the admission lock, and nothing starts', async () => {
  let roots = ['C:/sealed/work'];
  const f = await fixture({ cwdRoots: async () => roots });
  const prepared = await f.adapter.prepare('e', request, agent);
  roots = ['C:/elsewhere'];
  const answer = await f.adapter.start('e', prepared, runLockedRefusing);
  assert.match(answer?.refused ?? '', /Workspace "C:\/sealed\/work" is outside this environment's advertised roots/,
    'a start prepared under a root since removed went ahead');
  assert.equal(f.events.filter(e => e[0] === 'start').length, 0, 'a process started under a removed root');
});

test('CONTROL: an unchanged launch root between prepare and start starts, under the same admission lock', async () => {
  const f = await fixture({ cwdRoots: async () => ['C:/sealed/work'] });
  await f.adapter.start('e', await f.adapter.prepare('e', request, agent), runLockedRefusing);
  assert.equal(f.events.filter(e => e[0] === 'start').length, 1);
});
