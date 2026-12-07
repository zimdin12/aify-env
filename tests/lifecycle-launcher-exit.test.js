import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Runner } from '../lib/runner.mjs';
import { PluginProcesses } from '../lib/service-plugins.mjs';
import { DefinitionStore } from '../lib/agent-definitions.mjs';
import { AgentStateHost } from '../lib/agent-state-host.mjs';
import { AgentLifecycle, LifecycleJournal } from '../lib/agent-lifecycle.mjs';
import { LifecycleLaunch } from '../lib/plugins/aify-comms/lifecycle-launch.mjs';
import { LifecycleSync } from '../lib/plugins/aify-comms/lifecycle-sync.mjs';
import { createHandleBook } from '../lib/plugins/aify-comms/terminal-controls.mjs';
import { workspaceWithinRoots } from '../lib/workspace-roots.mjs';
import { launcherExitLabel, startExitFailure } from '../lib/launcher-exit.mjs';
import { createOutputSender } from '../lib/plugins/aify-comms/output-sender.mjs';
import { handleRequest } from '../lib/protocol.mjs';

const wrapper = '#!/bin/bash\nHARNESS_WRAPPER_VERSION="1"\n';
const envId = 'fixture-environment';

async function run(t, when, exitCode = 78) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lifecycle-exit-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const definitions = new DefinitionStore({ dir: path.join(home, 'definitions') });
  const launcher = path.join(home, 'claude-aify');
  const installed = new Set(['claude']);
  await definitions.set('lead', { name: 'Lead', role: 'coder', harness: 'claude', mode: 'managed',
    workspace: home, model: '', effort: '', instructions: '', env: {}, herdrSpace: false }, { installed });
  const { storeId, definitions: [reading] } = await definitions.list();
  const binding = { storeId, incarnation: reading.incarnation, revision: reading.revision };
  const request = { id: 'request-a', agentId: 'lead', machineId: 'fixture-machine', storeId, expectedIncarnation: reading.incarnation,
    expectedRevision: reading.revision, expectedLifetime: null, action: 'start', requestedBy: 'operator' };
  const host = new AgentStateHost({ aifyHome: home, instance: 'fixture', probe: () => new Map(), nowUs: () => 1_700_000_000_000_000 });
  host.boot();
  const journal = new LifecycleJournal({ file: path.join(home, 'journal.json') });
  journal.initialize({ priorBoot: false });
  const attaches = [], reports = [], frames = [], logs = [];
  const marked = ['checkpoint', 'exit before checkpoint', 'reap before checkpoint', 'detach'].includes(when);
  const claims = [request];
  const controller = new AbortController();
  let end, acknowledged = false, exited = false, childEnv, births = 0;
  let finishReport;
  const reported = new Promise(resolve => { finishReport = resolve; });
  const exit = code => {
    if (exited) return;
    exited = true;
    end({ exitCode: code });
  };
  const runner = new Runner({ platform: 'win32', loadCheckpoint: async () => null,
    managedHost: () => ({ host, instance: 'fixture', url: 'http://127.0.0.1:1' }),
    reportManaged: line => logs.push(line),
    openTerminal: (_command, _args, options) => {
      births++;
      childEnv = options.env;
      return { pid: 71, cols: 80, rows: 24, onData(fn) { fn('fixture launcher output'); },
        onExit(fn) { end = fn; if (when === 'before attach') exit(exitCode); }, write() {}, resize() {} };
    },
    spawnProcess: () => assert.fail('fixture must never launch a native process'),
  });
  t.after(() => { if (end) exit(0); });
  const identity = id => {
    const reading = host.rawIdentity(id);
    // Observe the actual Runner exit immediately after identity is sampled, before its awaited
    // result can close the journal. A previously read lifetime is not proof the birth survived.
    if (when === 'at result' && acknowledged && reading.current) exit(exitCode);
    return reading;
  };
  const lifecycle = new AgentLifecycle({ definitions, journal, identity, installed: () => installed, machineId: request.machineId,
    buildSpec: () => assert.fail('remote launch did not take the remote adapter'), start: () => assert.fail('unexpected local start') });
  const api = {
    async claimLifecycleRequests() { return { requests: claims }; },
    async prepareLifecycleLaunch() { return { ok: true, launch: { terminalId: 'terminal', agentId: 'lead', runtime: 'claude-code',
      definition: binding, argv: [launcher], cwd: home, env: {}, herdrSpace: false } }; },
    async reportLifecycleAttachment(_env, _id, _machine, body) {
      attaches.push(body); acknowledged = true; return { ok: true, attachment: body };
    },
    async reportLifecycleRequest(_env, id, _machine, body) {
      if (id === request.id) { reports.push(body); finishReport(); }
      else assert.deepEqual([id, body.status], ['other-request', 'refused']);
    },
    async terminalOutput(id, body) { frames.push({ id, ...body }); },
  };
  const handles = createHandleBook();
  const adapter = new LifecycleLaunch({ api, handles, machineId: request.machineId, definitions, identity,
    cwdRoots: () => [home], withinRoots: workspaceWithinRoots, windows: process.platform === 'win32',
    buildSpec: ({ cwd, label, env }) => ({ spec: { service: 'aify-comms',
      fileText: marked ? `${wrapper}HARNESS_WRAPPER_LAUNCH_READY="1"\n` : wrapper,
      cwd, label, env, command: launcher, args: [] } }),
    resolveCandidates: () => [launcher], processes: new PluginProcesses(runner, { cwdRoots: () => [home] }),
    sender: marked ? createOutputSender({ post: api.terminalOutput, status: 'attached' })
      : { send() {}, drained: async () => true, forget() {} },
  });
  const sync = new LifecycleSync({ api, lifecycle, machineId: request.machineId, plugin: adapter });
  const pass = () => sync.pass(envId, { signal: controller.signal });
  assert.equal((await pass()).outcome, 'synced');
  if (marked) {
    assert.deepEqual(reports, [], 'allocation and pre-checkpoint output did not authorize success');
    assert.deepEqual(attaches, []);
    assert.deepEqual(frames, [{ id: 'terminal', output: 'fixture launcher output' }]);
    assert.deepEqual(await pass(), { outcome: 'synced', rearm: false });
    claims.push({ ...request, id: 'other-request', agentId: 'other', action: 'release' });
    assert.equal((await pass()).outcome, 'synced');
    assert.equal(sync.state.requestsHandled, 1, 'an unrelated request settles while the first birth waits');
    assert.equal(births, 1, 'a repeated claim must not create another birth');
    const body = { instance: childEnv.AIFY_ENV_INSTANCE, lifetime: childEnv.AIFY_LIFETIME, token: childEnv.AIFY_LAUNCH_READY_TOKEN };
    assert.match(body.token, /^[0-9a-f]{64}$/);
    const post = body => handleRequest({ method: 'POST', path: '/agents/lead/launcher-ready', body }, { runner });
    assert.equal((await post({ ...body, lifetime: 'old-birth' })).status, 409);
    assert.deepEqual(reports, []);
    if (when === 'detach') {
      controller.abort();
      await sync.settledStarts();
      assert.deepEqual(reports, [], 'detach is not a terminal result');
      assert.deepEqual(attaches, []);
      assert.equal(journal.open().some(row => row.id === request.id), true);
      assert.equal((await post(body)).status, 409);
      return;
    }
    if (when === 'checkpoint') {
      assert.deepEqual(await post(body), { status: 200, body: { acknowledged: true, agentId: 'lead', instance: body.instance, lifetime: body.lifetime } });
    } else if (when === 'reap before checkpoint') {
      // Synthetic child, verified-absent observation modelled at the reaper's release port.
      assert.equal(runner.list().length, 1);
      runner.release(runner.list()[0].id);
    } else exit(exitCode);
    assert.equal((await post(body)).status, 409, 'an accepted or ended birth does not accept a later receipt');
    await reported;
  }
  await handles.exitMarkersSettled();
  assert.equal(reports.length, 1, 'one lifecycle report reached the service');
  return { report: reports[0], attaches, frames, logs, runner, journal, request, exit, emitExit: end };
}

for (const when of ['before attach', 'at result']) test(`a Runner exit 78 ${when} fails the start with its code`, async t => {
  const f = await run(t, when);
  assert.deepEqual([f.report.status, f.report.outcome, f.report.resultLifetime],
    ['failed', 'launcher exited during start (code 78)', null], 'the lifecycle result lost the known exit 78');
  assert.equal(f.attaches.length, Number(when === 'at result'));
  assert.deepEqual(f.frames.map(frame => frame.exitCode), [78], 'the terminal exit marker still carries the code');
  assert.equal(f.logs.length, 1, 'one unexpected managed exit notice');
  assert.match(f.logs[0], /code 78/);
  assert.doesNotMatch(f.logs[0], /fixture launcher output/);
});

test('an unrequested exit 0 before attachment is not a successful start', async t => {
  const f = await run(t, 'before attach', 0);
  assert.deepEqual([f.report.status, f.report.outcome], ['failed', 'launcher exited during start (code 0)']);
  assert.deepEqual(f.attaches, []);
  assert.deepEqual(f.frames.map(frame => frame.exitCode), [0]);
  assert.deepEqual(f.logs, [], 'a clean exit does not get an unexpected-exit notice');
});

test('the exact launcher checkpoint releases one pending remote start', { timeout: 5000 }, async t => {
  const f = await run(t, 'checkpoint');
  assert.equal(f.report.status, 'done');
  assert.equal(f.report.resultLifetime, f.attaches[0].lifetime);
});

test('no acknowledgment followed by the owned exit fails without attachment', { timeout: 5000 }, async t => {
  const f = await run(t, 'exit before checkpoint', 42);
  assert.deepEqual([f.report.status, f.report.outcome, f.report.resultLifetime],
    ['failed', 'launcher exited during start (code 42)', null]);
  assert.deepEqual(f.attaches, []);
  assert.equal(f.frames.at(-1).exitCode, 42);
});

test('verified absence without an exit callback settles the reservation without inventing a code', { timeout: 5000 }, async t => {
  const f = await run(t, 'reap before checkpoint');
  assert.deepEqual([f.report.status, f.report.outcome, f.report.resultLifetime],
    ['failed', 'launcher exited during start (exit not observed)', null]);
  assert.deepEqual(f.attaches, []);
  assert.equal(f.frames.at(-1).exitCode, undefined);
  assert.equal(f.journal.open().some(row => row.id === f.request.id), false);
  const [before] = f.runner.history().recentExits;
  assert.deepEqual([before.reason, before.exitCode], ['reaped', null]);
  f.exit(42); // A later callback cannot rewrite an immutable receipt already reported to Comms.
  f.emitExit({ exitCode: 99 }); // A duplicate callback does not change the first observed code or log again.
  assert.deepEqual(f.runner.history().recentExits, [{ ...before, exitCode: 42 }]);
  assert.deepEqual(f.logs, ['managed worker lead exited (code 42)']);
  assert.deepEqual(f.journal.reserve(f.request), { fresh: false, result: f.report });
  assert.equal(f.journal.reserve({ ...f.request, id: 'following-start' }).fresh, true);
});

test('detaching a pending marked launch revokes the wait but does not publish a result', { timeout: 5000 }, async t => {
  await run(t, 'detach');
});

test('requested stops do not become startup failures and invalid signal text is not reported', () => {
  assert.equal(startExitFailure({ exitFact: () => ({ stopRequested: true, code: 78 }) }), '');
  assert.equal(launcherExitLabel({ code: null, signal: 'SIGTERM' }), 'signal SIGTERM');
  assert.equal(launcherExitLabel({ code: null, signal: 'SIGTERM\nfixture text' }), 'status unavailable');
});

test('a worker which has not exited still reports done and the exact attached lifetime', async t => {
  const f = await run(t, 'living');
  assert.equal(f.report.status, 'done');
  assert.equal(f.report.outcome, 'start');
  assert.equal(f.report.resultLifetime, f.attaches[0].lifetime);
  assert.equal(f.runner.list().length, 1);
  assert.deepEqual(f.frames, []);
  assert.deepEqual(f.logs, []);
});
