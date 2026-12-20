// The #47 contract with aify-wrapper's turn-start reader (docs/AGENT-CONTEXT.md). The shared answers in
// tests/fixtures/agent-context-answers.json are the vectors both sides run; this validator states the reader's rules,
// and every answer Env's own code gives must pass it. A schema change on either side breaks this file.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { AgentContexts } from '../lib/agent-contexts.mjs';
import { CONTEXT_REASONS, CONTEXT_VERSION, contextReading } from '../lib/context-footer.mjs';

const shared = JSON.parse(fs.readFileSync(new URL('./fixtures/agent-context-answers.json', import.meta.url), 'utf8'));
const exactKeys = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join() === [...keys].sort().join();
/**
 * May the turn-start brief use this answer? Anything not exactly one of the two 200 forms adds no line. `receivedAt` is
 * when the reader received the response, on the same host as Env: a screen read later than that cannot be this answer's.
 */
function accepted({ status, body }, { agentId, lifetime, receivedAt }) {
  if (status !== 200 || body?.version !== 1 || body.agentId !== agentId || body.lifetime !== lifetime) return false;
  if (body.reading === null) return exactKeys(body, ['version', 'agentId', 'lifetime', 'reading', 'reason']) && CONTEXT_REASONS.includes(body.reason);
  if (!exactKeys(body, ['version', 'agentId', 'lifetime', 'reading'])) return false;
  const { used, window, remaining, observedAt } = body.reading;
  if (!exactKeys(body.reading, ['used', 'window', 'remaining', 'observedAt'])) return false;
  if (![used, window, remaining].every(Number.isSafeInteger) || window <= 0 || used < 0 || remaining !== window - used) return false;
  const seen = typeof observedAt === 'string' ? Date.parse(observedAt) : NaN;
  return Number.isFinite(seen) && seen <= Date.parse(receivedAt);
}

test('every shared answer is accepted or refused as the vectors say', () => {
  // The reader accepts version 1 only; a new version is a new contract, agreed with aify-wrapper first.
  assert.equal(CONTEXT_VERSION, 1);
  assert.ok(shared.answers.length >= 20);
  for (const answer of shared.answers) assert.equal(accepted(answer, shared), answer.accepted, answer.name);
  const reasons = shared.answers.filter(answer => answer.accepted && answer.body.reading === null).map(answer => answer.body.reason);
  assert.deepEqual(reasons.sort(), [...CONTEXT_REASONS].sort(), 'the vectors cover every reason Env can give, and no other');
});

test("every answer Env's admission and footer reader give is accepted, and every refusal adds nothing", () => {
  const { agentId, lifetime } = shared;
  const receivedAt = '2026-12-20T10:00:10.000Z';
  const at = Date.parse('2026-12-20T10:00:05.000Z');
  const bar = ' ─ ready │ model-x │ 41.5k/128k │ [███░░░░░░░] 32% │ 1h 05m';
  const screens = {
    reading: () => contextReading('hermes', { rows: [bar, ' ❯ '], at }),
    over: () => contextReading('hermes', { rows: [bar.replace('41.5k/128k', '130.2k/128k'), ' ❯ '], at }),
    'no-footer': () => contextReading('hermes', { rows: [`said ${bar}`, '', ' ❯ '], at }),
    'unsupported-runtime': () => contextReading('claude', { rows: [bar, ' ❯ '], at }),
    'screen-unreadable': () => contextReading('hermes', { rows: null, at }),
    'not-running': () => ({ reading: null, reason: 'not-running' }),
  };
  const host = { rawIdentity: id => ({ current: id === agentId ? { lifetime } : null, conflict: false }) };
  const op = { guard() {}, done() {} };
  const contexts = new AgentContexts({ host, instance: 'owner', residents: { enter: () => ({ host, op }) } });
  const headers = instance => ({ 'x-aify-env-instance': instance, 'x-aify-lifetime': lifetime });
  for (const [name, screen] of Object.entries(screens)) {
    assert.ok(accepted(contexts.read(agentId, headers('owner'), screen), { agentId, lifetime, receivedAt }), name);
  }
  assert.ok(accepted(contexts.read(agentId, headers('residents'), assert.fail), { agentId, lifetime, receivedAt }), 'resident');
  for (const refused of [contexts.read(agentId, {}, assert.fail), contexts.read(agentId, headers('other'), assert.fail),
    contexts.read('someone-else', headers('owner'), assert.fail)]) {
    assert.ok(refused.status !== 200 && !('reading' in refused.body) && !accepted(refused, { agentId, lifetime, receivedAt }));
  }
});
