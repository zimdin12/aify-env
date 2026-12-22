// /agents/:id/gateway serves an agent's hermes gateway only to the lifetime this host holds current (0.9.10): the
// launcher, and comms' delivery loop through the launcher's command, prepare and register. Real route and state host;
// the book is a stand-in.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { AgentGateways } from '../lib/agent-gateways.mjs';
import { AgentStateHost } from '../lib/agent-state-host.mjs';
import { HermesGatewayBook, NOT_ENDED } from '../lib/hermes-gateway-book.mjs';
import { NO_FREE_PORT } from '../lib/hermes-gateway-ports.mjs';
import { handleRequest } from '../lib/protocol.mjs';

const L1 = '11111111-1111-4111-8111-111111111111';
const L2 = '22222222-2222-4222-8222-222222222222';
const LIVE = { port: 9000, token: 'tok', wsUrl: 'ws://127.0.0.1:9000/api/ws?token=tok' };

function fixture(t, { book = {} } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aify-gw-route-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const nowUs = Date.now() * 1000;
  const host = new AgentStateHost({ aifyHome: home, instance: 'default', nowUs: () => nowUs, probe: () => new Map() });
  host.boot();
  host.startManaged({ agentId: 'hermes-agent', lifetime: L1, instance: 'default', harness: 'hermes', pid: 4321,
    launcher: '/owned/hermes-aify', writtenAtUs: nowUs - 1000 });
  const calls = [];
  const fake = {
    prepare: async (args) => { calls.push(['prepare', args]); return { port: 9000, live: null }; },
    register: async (args) => { calls.push(['register', args]); return { registered: true }; },
    ...book,
  };
  const gateways = new AgentGateways({ host, instance: 'default', book: fake });
  const ask = (body, agentId = 'hermes-agent') => handleRequest({ method: 'POST', path: `/agents/${agentId}/gateway`, body }, { gateways });
  return { ask, calls };
}

test('THE CURRENT LIFETIME PREPARES AND REGISTERS: each reaches the book with that lifetime', async (t) => {
  const f = fixture(t);
  const prepared = await f.ask({ instance: 'default', lifetime: L1, action: 'prepare' });
  assert.deepEqual([prepared.status, prepared.body], [200, { agentId: 'hermes-agent', ok: true, port: 9000, live: false }]);
  const registered = await f.ask({ instance: 'default', lifetime: L1, action: 'register', port: 9000, pid: 77 });
  assert.deepEqual([registered.status, registered.body.ok], [200, true]);
  // Each carries the admission's fence, which the book asks before every effect (a-gateway-effect-holds-only-while-its-
  // admission-does.test.js); it holds here, so asking it is harmless.
  for (const [, args] of f.calls) {
    assert.equal(typeof args.fence, 'function');
    assert.doesNotThrow(() => args.fence());
  }
  assert.deepEqual(f.calls.map(([action, { fence, ...args }]) => [action, args]), [
    ['prepare', { agentId: 'hermes-agent', lifetime: L1 }],
    ['register', { agentId: 'hermes-agent', lifetime: L1, port: 9000, pid: 77 }],
  ]);
});

test('A LIVE GATEWAY IS HANDED BACK AT PREPARE, so the launcher starts nothing', async (t) => {
  const f = fixture(t, { book: { prepare: async () => ({ port: 9000, live: LIVE }) } });
  const answer = await f.ask({ instance: 'default', lifetime: L1, action: 'prepare' });
  assert.deepEqual(answer.body, { agentId: 'hermes-agent', ok: true, port: 9000, live: true, wsUrl: LIVE.wsUrl, token: LIVE.token });
});

test('A RECOVERY\'S TOKEN REACHES THE GATEWAY\'S SOCKET, and the live gateway is handed back even where the OS says nothing', async (t) => {
  // The real book, whose gateway opens only for the token it was started with. Linux answers no process question here.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aify-gw-token-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const book = new HermesGatewayBook({ aifyHome: home, isFree: async () => true, processes: async () => new Map(),
    kill: async () => { throw new Error('nothing is killed here'); },
    probe: async ({ port, token }) => (token === 'its-own_token' ? { ...LIVE, port, token } : null) });
  const f = fixture(t, { book: { prepare: (args) => book.prepare(args), register: (args) => book.register(args) } });
  const prepare = (extra) => f.ask({ instance: 'default', lifetime: L1, action: 'prepare', ...extra });
  const first = await prepare();
  assert.equal((await f.ask({ instance: 'default', lifetime: L1, action: 'register', port: first.body.port, pid: 77 })).status, 200);
  const again = await prepare({ token: 'its-own_token' });
  assert.deepEqual([again.body.live, again.body.token, again.body.port], [true, 'its-own_token', first.body.port]);
  assert.equal((await prepare({ token: 'another' })).body.live, false, 'a gateway that refuses the token is not this one');
  for (const token of ['', 'two words', 'a&b=c', 7, null]) {
    const refused = await prepare({ token });
    assert.deepEqual([refused.status, refused.body.reason], [400, 'malformed-request'], JSON.stringify(token));
  }
});

test('ANY OTHER LIFETIME, INSTANCE, AGENT OR ACTION IS REFUSED, and the book is never asked', async (t) => {
  const f = fixture(t);
  for (const [body, agentId, status, reason] of [
    [{ instance: 'default', lifetime: L2, action: 'prepare' }, 'hermes-agent', 409, 'not-current'],
    [{ instance: 'other', lifetime: L1, action: 'prepare' }, 'hermes-agent', 409, 'wrong-instance'],
    [{ instance: 'default', lifetime: L1, action: 'prepare' }, 'nobody', 409, 'not-current'],
    [{ instance: 'default', action: 'prepare' }, 'hermes-agent', 400, 'malformed-request'],
    [{ instance: 'default', lifetime: L1, action: 'spawn' }, 'hermes-agent', 400, 'malformed-request'],
    [{ instance: 'default', lifetime: L1, action: 'current' }, 'hermes-agent', 400, 'malformed-request'],
  ]) {
    const answer = await f.ask(body, agentId);
    assert.deepEqual([answer.status, answer.body.reason], [status, reason], JSON.stringify(body));
  }
  assert.deepEqual(f.calls, []);
});

test('A REGISTER THE BOOK REFUSES IS A 409', async (t) => {
  const f = fixture(t, { book: { register: async () => ({ registered: false }) } });
  const refused = await f.ask({ instance: 'default', lifetime: L1, action: 'register', port: 1, pid: 2 });
  assert.deepEqual([refused.status, refused.body.reason], [409, 'not-prepared']);
});

test('A PREVIOUS GATEWAY THE BOOK COULD NOT END IS A 409 that says so, not a crash', async (t) => {
  const f = fixture(t, { book: { prepare: async () => { throw Object.assign(new Error('x'), { code: NOT_ENDED }); } } });
  const refused = await f.ask({ instance: 'default', lifetime: L1, action: 'prepare' });
  assert.deepEqual([refused.status, refused.body.reason], [409, 'previous-gateway-not-ended']);
});

test('NO FREE GATEWAY PORT IS A 503 that says so', async (t) => {
  const f = fixture(t, { book: { prepare: async () => { throw Object.assign(new Error('x'), { code: NO_FREE_PORT }); } } });
  const refused = await f.ask({ instance: 'default', lifetime: L1, action: 'prepare' });
  assert.deepEqual([refused.status, refused.body.reason], [503, 'no-free-gateway-port']);
});

test('WITHOUT AGENT STATE the route answers 503 rather than guessing', async () => {
  const answer = await handleRequest({ method: 'POST', path: '/agents/hermes-agent/gateway', body: { instance: 'default', lifetime: L1, action: 'prepare' } }, {});
  assert.deepEqual([answer.status, answer.body.reason], [503, 'state-unavailable']);
});
