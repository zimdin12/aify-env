// #47: a managed agent reads its own context room, from its runtime's status bar only.
//
// Every figure, label and transcript line here is invented. The geometry is hermes': a `─ <state> │ … │` bar of
// `│`-separated fields directly above a `❯` prompt at the bottom of the screen
// (tests/an-idle-hermes-with-background-work-reads-shell.test.js builds the same layout).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { once } from 'node:events';
import { AgentStateHost } from '../lib/agent-state-host.mjs';
import { AgentContexts } from '../lib/agent-contexts.mjs';
import { CONTEXT_REASONS, contextReading } from '../lib/context-footer.mjs';
import { createDaemonHttp } from '../lib/daemon-http.mjs';
import { Runner } from '../lib/runner.mjs';
import { RunnerScreens } from '../lib/runner-screens.mjs';
import { handleRequest } from '../lib/protocol.mjs';
import { loadCheckpointFactory } from '../lib/screen-checkpoint.mjs';

const BAR = ' ─ ready │ model-x │ 41.5k/128k │ [███░░░░░░░] 32% │ 1h 05m │ ✓ 0h 20m │ cmp 1 │ voice off │ 1 session';
const BAR_LONG = ' ─ ready │ model-y high │ 12k/64k │ [██░░░░░░░░] 19% │ 0h 12m │ ✓ 0h 03m │ cmp 0 │ ◎ 90% ─  agent-0001 #1';
const OVER_BAR = BAR.replace('41.5k/128k', '130.2k/128k').replace('32%', '100%');
const TRANSCRIPT = ['   ├─ ● Read File("example.txt") (1.0s)', ' ┊  Finished the example task.'];
const PROMPT = ' ❯  ';
const hermesScreen = (bar, { above = TRANSCRIPT, prompt = PROMPT, below = [] } = {}) => [...above, '', bar, prompt, ...below];
const at = Date.parse('2026-01-01T00:00:00.000Z');
const read = rows => ({ rows, at });

test('a status bar directly above a bottom prompt gives used, window, remaining and the time it was read', () => {
  assert.deepEqual(contextReading('hermes', read(hermesScreen(BAR))),
    { reading: { used: 41500, window: 128000, remaining: 86500, observedAt: '2026-01-01T00:00:00.000Z' } });
  assert.deepEqual(contextReading('hermes', read(hermesScreen(OVER_BAR))).reading,
    { used: 130200, window: 128000, remaining: -2200, observedAt: '2026-01-01T00:00:00.000Z' }, 'over the window is shown, negative');
  // Valid bottoms: typed text on the prompt row, and blank rows under it as a checkpoint returns them.
  for (const screen of [hermesScreen(BAR_LONG, { prompt: ' ❯ keep going' }), hermesScreen(BAR_LONG, { below: ['', '', ''] })]) {
    assert.deepEqual(contextReading('hermes', read(screen)).reading,
      { used: 12000, window: 64000, remaining: 52000, observedAt: '2026-01-01T00:00:00.000Z' }, screen.at(-1));
  }
});

test('a pair anywhere but a bottom status bar gives no reading', () => {
  const quoted = [
    // An earlier bar and prompt left in the transcript, with more output or a dialog under them.
    hermesScreen(BAR, { below: ['   ├─ ● Ran a command (0.5s)'] }),
    hermesScreen(BAR, { below: ['', '  Allow this command? (y/n)'] }),
    // The whole bar and a brief quoted in the transcript, and no status bar above the prompt.
    [...TRANSCRIPT, `   agent: my console said "${BAR.trim()}"`, '', ' Context room: 86,500 tokens left (41,500 of 128,000 used)', PROMPT],
    // A bar-shaped line, then a blank row, then the prompt: not the row above the prompt.
    [...TRANSCRIPT, BAR, '', PROMPT],
    // The bar with no prompt under it.
    [...TRANSCRIPT, BAR],
    // An echoed pair on the row above the prompt that is not a status bar, with and without words around it.
    [...TRANSCRIPT, '   used 41.5k/128k so far', PROMPT],
    [...TRANSCRIPT, '  41.5k/128k', PROMPT],
    // A wrapped fragment of a bar, as a narrow terminal leaves it.
    [...TRANSCRIPT, '  │ 70k/64k │ [██████████] 100% │ 0h 30m │ cmp 2', PROMPT],
    // Two pairs in one bar is not one figure.
    [...TRANSCRIPT, ' ─ ready │ 10k/20k │ 41.5k/128k │', PROMPT],
    [],
    ['', ''],
  ];
  for (const rows of quoted) assert.deepEqual(contextReading('hermes', read(rows)), { reading: null, reason: 'no-footer' }, rows.join(' / '));
});

test('a runtime whose console shows no figure, or a screen that could not be read, gives its reason and never a guess', () => {
  for (const runtime of ['claude', 'codex', 'opencode', '', undefined, 'constructor', '__proto__']) {
    assert.deepEqual(contextReading(runtime, read(hermesScreen(BAR))), { reading: null, reason: 'unsupported-runtime' }, String(runtime));
  }
  assert.deepEqual(contextReading('hermes', { rows: null, at }), { reading: null, reason: 'screen-unreadable' });
  assert.deepEqual(contextReading('hermes', { rows: hermesScreen(BAR), at: NaN }), { reading: null, reason: 'screen-unreadable' });
  assert.deepEqual(CONTEXT_REASONS, ['resident', 'not-running', 'unsupported-runtime', 'no-footer', 'screen-unreadable']);
});

test('the rows the real screen checkpoint returns for a drawn footer are the rows the reader expects', async t => {
  const factory = await loadCheckpointFactory();
  if (!factory) return t.skip('the optional terminal emulator packages are not installed');
  const checkpoint = factory({ cols: 100, rows: 12 });
  t.after(() => checkpoint.dispose());
  const esc = String.fromCharCode(27);
  checkpoint.feed(`${esc}[2J${esc}[H${TRANSCRIPT.join('\r\n')}${esc}[10;1H${BAR}${esc}[11;1H ❯ keep going`);
  const screen = await checkpoint.text();
  assert.equal(screen.rows.length, 12, 'one row per viewport row');
  assert.deepEqual(contextReading('hermes', { rows: screen.rows, at }).reading,
    { used: 41500, window: 128000, remaining: 86500, observedAt: '2026-01-01T00:00:00.000Z' });
  checkpoint.feed(`${esc}[12;1H  Allow this command? (y/n)`);
  assert.equal(contextReading('hermes', { rows: (await checkpoint.text()).rows, at }).reason, 'no-footer');
});

// The composed route: a real Runner and AgentStateHost, a fake terminal and checkpoint, the real protocol table.
function fixture(t, { launcher = '/fixture/hermes-aify', residents = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-context-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const born = Date.now() * 1000;
  const host = new AgentStateHost({ aifyHome: root, instance: 'owner', population: 'managed', nowUs: () => Date.now() * 1000,
    probe: pids => new Map(pids.map(pid => [pid, { alive: true, createdAtUs: born, commandLine: 'hermes-aify' }])) });
  host.boot();
  const timers = new Set();
  let clock = at;
  const screenTimers = { now: () => clock, schedule(fn) { timers.add(fn); return fn; }, cancel: fn => timers.delete(fn) };
  const terminals = [];
  // One screen per process, as each PTY has its own checkpoint: a new process starts blank.
  const screens = [];
  const runner = new Runner({
    openTerminal: () => {
      const terminal = { cols: 120, rows: 30, pid: 8192 + terminals.length };
      terminal.onData = fn => { terminal.data = fn; };
      terminal.onExit = fn => { terminal.exit = fn; };
      terminals.push(terminal);
      return terminal;
    },
    managedHost: () => ({ host, instance: 'owner', url: 'http://127.0.0.1:1' }),
    screenTimers, loadCheckpoint: async () => () => {
      const screen = { rows: null };
      screens.push(screen);
      return { feed() {}, async text() { return screen.rows && { rows: screen.rows }; }, dispose() {} };
    },
  });
  const contexts = new AgentContexts({ host, instance: 'owner', residents });
  const tick = async () => { for (const fn of [...timers]) { timers.delete(fn); await fn(); } };
  const show = async (rows, later = 0) => { screens.at(-1).rows = rows; clock += later; terminals.at(-1).data('pty'); await tick(); };
  const ask = (headers) => handleRequest({ method: 'GET', path: '/agents/worker/context', headers }, { runner, contexts });
  const start = async () => {
    await runner.start({ service: 'fixture', agentId: 'worker', launcher, command: launcher,
      fileText: '#!/bin/bash\nHARNESS_WRAPPER_VERSION="1.0"\n', env: {} });
    await tick();
    return host.rawIdentity('worker').current.lifetime;
  };
  return { runner, host, start, show, ask, exit: () => terminals.at(-1).exit({ exitCode: 0 }) };
}
const own = lifetime => ({ 'x-aify-env-instance': 'owner', 'x-aify-lifetime': lifetime });

test('the route answers an agent from its own live console, follows it, and clears with the screen and the process', async t => {
  const f = fixture(t);
  const lifetime = await f.start();
  assert.deepEqual((await f.ask(own(lifetime))).body, { version: 1, agentId: 'worker', lifetime, reading: null, reason: 'screen-unreadable' },
    'nothing read yet is not a reading');
  await f.show(hermesScreen(BAR_LONG), 5000);
  const first = await f.ask(own(lifetime));
  assert.equal(first.status, 200);
  assert.deepEqual(first.body, { version: 1, agentId: 'worker', lifetime,
    reading: { used: 12000, window: 64000, remaining: 52000, observedAt: '2026-01-01T00:00:05.000Z' } });
  assert.ok(!JSON.stringify(first.body).includes('model-y'), 'screen text reached the answer');
  await f.show(hermesScreen(OVER_BAR), 1000);
  assert.equal((await f.ask(own(lifetime))).body.reading.remaining, -2200);
  await f.show(hermesScreen(BAR, { below: ['  Allow this command? (y/n)'] }));
  assert.equal((await f.ask(own(lifetime))).body.reason, 'no-footer', 'a dialog under an old bar kept the reading alive');
  await f.show(hermesScreen(BAR));
  await f.show(null);
  assert.equal((await f.ask(own(lifetime))).body.reason, 'screen-unreadable', 'an unreadable screen kept the old reading alive');
  await f.show(hermesScreen(BAR));
  f.exit();
  const ended = await f.ask(own(lifetime));
  assert.ok(!ended.body.reading, 'an ended process still answered a reading');
});

test('a new process for the agent starts unread, and the previous lifetime is refused without data', async t => {
  const f = fixture(t);
  const first = await f.start();
  await f.show(hermesScreen(BAR));
  f.exit();
  const second = await f.start();
  assert.notEqual(second, first);
  const old = await f.ask(own(first));
  assert.deepEqual([old.status, old.body], [409, { version: 1, agentId: 'worker', refused: 'not-current' }]);
  assert.equal((await f.ask(own(second))).body.reason, 'screen-unreadable', 'the new process inherited the old reading');
});

test('admission refuses a missing or malformed header, another instance or lifetime, and residents not held, without data', async t => {
  const f = fixture(t);
  const lifetime = await f.start();
  await f.show(hermesScreen(BAR));
  const cases = [
    [{}, 400, 'malformed-request'], // an older Wrapper that sends no headers
    [{ 'x-aify-lifetime': lifetime }, 400, 'malformed-request'],
    [{ 'x-aify-env-instance': 'owner', 'x-aify-lifetime': `${lifetime} injected` }, 400, 'malformed-request'],
    [{ 'x-aify-env-instance': 'other', 'x-aify-lifetime': lifetime }, 409, 'wrong-instance'],
    [{ 'x-aify-env-instance': 'owner', 'x-aify-lifetime': 'f0000000-0000-4000-8000-000000000000' }, 409, 'not-current'],
    [{ 'x-aify-env-instance': 'residents', 'x-aify-lifetime': lifetime }, 409, 'not-owner'],
  ];
  for (const [headers, status, refused] of cases) {
    const answer = await f.ask(headers);
    assert.deepEqual([answer.status, answer.body], [status, { version: 1, agentId: 'worker', refused }], JSON.stringify(headers));
  }
  const otherAgent = await handleRequest({ method: 'GET', path: '/agents/someone-else/context', headers: own(lifetime) },
    { runner: f.runner, contexts: new AgentContexts({ host: f.host, instance: 'owner' }) });
  assert.deepEqual([otherAgent.status, otherAgent.body.refused, otherAgent.body.reading], [409, 'not-current', undefined]);
});

test('claude and codex consoles get unsupported-runtime; a resident held here gets resident', async t => {
  for (const launcher of ['/fixture/claude-aify', '/fixture/codex-aify']) {
    const f = fixture(t, { launcher });
    const lifetime = await f.start();
    await f.show(hermesScreen(BAR));
    assert.equal((await f.ask(own(lifetime))).body.reason, 'unsupported-runtime', launcher);
  }
  const lifetime = 'a0000000-0000-4000-8000-000000000001';
  const residentHost = { rawIdentity: id => ({ current: id === 'worker' ? { lifetime } : null, conflict: false }) };
  let done = 0;
  const f = fixture(t, { residents: { enter: () => ({ host: residentHost, op: { guard() {}, done() { done += 1; } } }) } });
  const answer = await f.ask({ 'x-aify-env-instance': 'residents', 'x-aify-lifetime': lifetime });
  assert.deepEqual(answer.body, { version: 1, agentId: 'worker', lifetime, reading: null, reason: 'resident' });
  assert.equal(done, 1, 'the residents role was not released');
});

test('two live consoles claiming one lifetime are not guessed between', async () => {
  const timers = new Set();
  const screens = new RunnerScreens({ timers: { now: () => at, schedule(fn) { timers.add(fn); return fn; }, cancel: fn => timers.delete(fn) } });
  const launcher = { launcher: '/fixture/hermes-aify', fileText: '#!/bin/bash\nHARNESS_WRAPPER_VERSION="1.0"\n', lifetime: 'L' };
  screens.start({ ...launcher, handle: 'a', read: async () => ({ rows: hermesScreen(BAR) }) });
  for (const fn of [...timers]) { timers.delete(fn); await fn(); }
  assert.equal(screens.context('L').reading.used, 41500);
  screens.start({ ...launcher, handle: 'b', read: async () => ({ rows: hermesScreen(BAR_LONG) }) });
  for (const fn of [...timers]) { timers.delete(fn); await fn(); }
  assert.deepEqual(screens.context('L'), { reading: null, reason: 'screen-unreadable' });
  screens.end('a');
  assert.equal(screens.context('L').reading.used, 12000);
  assert.deepEqual(screens.context(''), { reading: null, reason: 'not-running' });
});

test('over HTTP, the real daemon handler passes the headers to the route and the browser gate still applies', async t => {
  const lifetime = 'a0000000-0000-4000-8000-000000000001';
  const host = { rawIdentity: id => ({ current: id === 'worker' ? { lifetime } : null, conflict: false }) };
  const runner = { screenContext: wanted => wanted === lifetime ? contextReading('hermes', read(hermesScreen(BAR))) : assert.fail('wrong lifetime') };
  const handler = createDaemonHttp({ runner, traffic: { requests: 0, bytesOut: 0 },
    protocolDeps: async () => ({ runner, contexts: new AgentContexts({ host, instance: 'owner' }) }) });
  const server = http.createServer((request, response) => { void handler(request, response); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { port } = server.address();
  const get = headers => new Promise((resolve, reject) => {
    const request = http.request({ hostname: '127.0.0.1', port, path: '/agents/worker/context', agent: false, headers }, response => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { text += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, body: text ? JSON.parse(text) : null }));
    });
    request.on('error', reject);
    request.end();
  });
  const ok = await get({ 'X-Aify-Env-Instance': 'owner', 'X-Aify-Lifetime': lifetime });
  assert.deepEqual([ok.status, ok.body.reading.used, ok.body.lifetime], [200, 41500, lifetime], 'mixed-case header names were not read');
  assert.deepEqual([(await get({})).status, (await get({})).body.refused], [400, 'malformed-request']);
  const browser = await get({ 'X-Aify-Env-Instance': 'owner', 'X-Aify-Lifetime': lifetime, Origin: 'https://page.example' });
  assert.equal(browser.status, 403, 'a page reached the context reading');
  assert.equal(browser.body.reading, undefined);
});

test('a daemon without the context reader answers state-unavailable; other verbs are refused', async () => {
  const absent = await handleRequest({ method: 'GET', path: '/agents/worker/context', headers: {} }, {});
  assert.deepEqual([absent.status, absent.body], [503, { version: 1, agentId: 'worker', refused: 'state-unavailable' }]);
  assert.equal((await handleRequest({ method: 'POST', path: '/agents/worker/context', body: {} }, {})).status, 405);
});
