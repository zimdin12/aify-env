import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHandleBook, runTerminalControlPass } from '../lib/plugins/aify-comms/terminal-controls.mjs';

const start = { id: 'initial', terminalId: 'target', action: 'start' };
const control = (id, action, terminalId = 'target') => ({ id, action, terminalId, cols: 80, rows: 24 });

function fixture(t, { oldService = false, logFailure = false, transportFailure = false } = {}) {
  const handles = createHandleBook();
  const owner = new AbortController();
  const reports = [], frames = [], log = [], resize = [], stops = [];
  let births = 0, exited, onExit, settle;
  const result = new Promise(resolve => { settle = resolve; });
  const end = (code, stopRequested) => {
    exited = { code, stopRequested };
    settle('ended');
    onExit(code, '');
  };
  t.after(async () => { owner.abort(); await handles.settledControls(); });
  handles.remember('other', 'other-handle', 'other-agent');
  let queue;
  const api = {
    async claimControls() { return { controls: queue }; },
    async launch() { return { launch: { agentId: 'worker', cwd: '/fixture', argv: ['wrapper'] } }; },
    async reportControl(id, body) {
      reports.push([id, body]);
      if (body.status === 'refused') {
        if (transportFailure) throw Object.assign(Error('fixture transport disconnected'), { code: 'ECONNRESET' });
        if (oldService) throw Object.assign(Error('Unsupported terminal control status'), { status: 400 });
      }
      return {};
    },
    async terminalOutput(id, body) { frames.push([id, body]); },
  };
  const processes = {
    list: () => [],
    async start() {
      births++;
      return { id: 'held-handle', pid: 123, launcherReady: { result, cancel: () => settle('cancelled') }, exitFact: () => exited };
    },
    subscribe(_handle, data, ended) { onExit = ended; data('shell startup output'); return () => {}; },
    resize(handle) { resize.push(handle); },
    write() { assert.fail('an unready terminal received input'); },
    async stop(handle) { stops.push(handle); end(0, true); return { stopped: true }; },
  };
  async function pass(...controls) {
    queue = controls;
    return runTerminalControlPass({ api, handles, processes, environmentId: 'fixture', signal: owner.signal,
      withinRoots: () => true, resolveCandidates: () => ['wrapper'], buildSpec: () => ({ spec: {} }),
      log: line => { log.push(line); if (logFailure && line.includes('left unhandled')) throw Error('logger failed'); } });
  }
  return { handles, reports, frames, log, resize, stops, pass, end, births: () => births,
    ready: () => settle('ready'), detach: () => owner.abort() };
}

const refused = id => [id, { status: 'refused', error: 'pending-birth' }];

test('a report transport throw leaves the refusal unhandled without attempting failed', { timeout: 5000 }, async t => {
  const f = fixture(t, { transportFailure: true });
  await f.pass(start);
  await f.pass(control('input', 'input'), control('adopt', 'start', 'replacement'));
  assert.deepEqual(f.reports, [refused('input'), refused('adopt')]);
  assert.equal(f.log.filter(line => line.includes('fixture transport disconnected')).length, 2);
});

test('a pending-birth projection error is unhandled, not terminal failure', { timeout: 5000 }, async t => {
  const f = fixture(t);
  await f.pass(start);
  const lookup = f.handles.isUnready;
  f.handles.isUnready = id => {
    if (id === 'target') throw Error('fixture projection unavailable');
    return lookup(id);
  };
  try { await f.pass(control('input', 'input')); }
  finally { f.handles.isUnready = lookup; }
  assert.deepEqual(f.reports, []);
  assert.match(f.log.join(' '), /left unhandled: fixture projection unavailable/);
});

test('pending legacy start relays bytes without success; duplicate, input, resize and adoption cannot attach it', { timeout: 5000 }, async t => {
  const f = fixture(t);
  await f.pass(start);
  assert.deepEqual(f.reports, []);
  assert.deepEqual(f.frames, [['target', { output: 'shell startup output' }]]);
  const second = control('same', 'start'), adopt = control('adopt', 'start', 'replacement');
  await f.pass(start, control('input', 'input'), control('resize', 'resize'), second, adopt, control('other-resize', 'resize', 'other'));
  assert.equal(f.births(), 1);
  assert.deepEqual(f.resize, ['other-handle']);
  assert.deepEqual(f.reports, ['input', 'resize', 'same', 'adopt'].map(refused)
    .concat([['other-resize', { status: 'completed', terminalStatus: 'attached' }]]));
  f.ready();
  await f.handles.settledControls();
  assert.deepEqual(f.reports.at(-1), ['initial', { status: 'completed', terminalStatus: 'attached', handle: 'held-handle', processId: '123' }]);
  assert.equal(f.handles.isUnready('target'), false);
});

test('the existing exact-handle stop can cancel a pending legacy birth', { timeout: 5000 }, async t => {
  const f = fixture(t);
  await f.pass(start);
  await f.pass(control('stop', 'stop'));
  await f.handles.settledControls();
  assert.deepEqual(f.stops, ['held-handle']);
  assert.deepEqual(f.reports, [['stop', { status: 'completed', terminalStatus: 'stopped' }]]);
  assert.equal(f.handles.isUnready('target'), false);
});

test('legacy owned pre-checkpoint exit reports its code without an attached control', { timeout: 5000 }, async t => {
  const f = fixture(t);
  await f.pass(start);
  f.end(42, false);
  await f.handles.settledControls();
  assert.deepEqual(f.reports, [['initial', { status: 'failed', error: 'launcher exited during start (code 42)' }]]);
});

for (const logFailure of [false, true]) test(`an old receiver refusal never downgrades (logger ${logFailure ? 'throws' : 'works'})`, { timeout: 5000 }, async t => {
  const f = fixture(t, { oldService: true, logFailure });
  await f.pass(start);
  assert.deepEqual(await f.pass(control('resize', 'resize')), { outcome: 'partial', handled: 0, failed: 1 });
  assert.match(f.log.join(' '), /left unhandled: Unsupported terminal control status/);
  f.detach();
  await f.handles.settledControls();
  assert.deepEqual(f.reports, [refused('resize')]);
  assert.deepEqual(f.resize, []);
});
