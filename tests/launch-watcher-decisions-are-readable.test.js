import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createNotices } from '../lib/notices.mjs';
import { handleRequest } from '../lib/protocol.mjs';
import { loadCheckpointFactory } from '../lib/screen-checkpoint.mjs';
import { screenText } from '../lib/harness-screens/screen-rules.mjs';
import { ScreenAnswers, DOWN, ENTER } from '../lib/plugins/aify-comms/screen-answers.mjs';

const esc = String.fromCharCode(27);
const dialog = (yes) => [
  'Is this a project you created or one you trust?',
  yes ? '  No, exit' : '❯ No, exit',
  yes ? '❯ Yes, I trust this folder' : '  Yes, I trust this folder',
  '', ' Enter to confirm · Esc to cancel',
].join('\r\n');

async function fixture(t, { writeOk = true, enabled = true } = {}) {
  const terminalId = 'fixture-terminal';
  const notices = createNotices();
  const writes = [];
  const answers = new ScreenAnswers({
    config: () => ({ config: { autoConfirm: { folderTrust: enabled } } }),
    write: (_handle, keys) => { writes.push(keys); return writeOk ? { ok: true } : { ok: false, error: 'fixture-do-not-disclose' }; },
    log: (message, diagnostic) => notices.add(message, diagnostic),
  });
  const checkpoint = (await loadCheckpointFactory())({ cols: 100, rows: 24 });
  t.after(() => checkpoint.dispose?.());
  const watch = answers.forTerminal(terminalId, 'fixture-process');
  return {
    writes,
    async paint(payload) {
      checkpoint.feed(`${esc}[2J${esc}[H${payload}`);
      watch(screenText((await checkpoint.text()).rows));
    },
    async read() {
      notices.add('ordinary notice fixture-do-not-disclose');
      const result = await handleRequest({ method: 'GET', path: '/health' }, {
        runner: { list: () => [], instance: () => 'fixture-instance', history: () => ({}) },
        diagnosticNotices: notices.diagnostics?.(),
      });
      assert.equal(result.status, 200);
      assert.doesNotMatch(JSON.stringify(result.body.diagnosticNotices ?? []), /fixture-do-not-disclose/);
      return (result.body.diagnosticNotices ?? []).map(({ terminalId: id, dialog: name, step, outcome, reason }) => {
        assert.equal(id, terminalId);
        assert.equal(name, 'folderTrust');
        return [step, outcome, reason];
      });
    },
  };
}

test('local health retains trust writes and a recognised dialog that is still waiting', async t => {
  const answered = await fixture(t);
  await answered.paint('not a dialog');
  assert.deepEqual(await answered.read(), []);
  await answered.paint(dialog(false));
  await answered.paint(dialog(true));
  assert.deepEqual(answered.writes, [DOWN, ENTER]);
  assert.deepEqual(await answered.read(), [['leave-no', 'answered', null], ['accept-yes', 'answered', null]]);

  const failed = await fixture(t, { writeOk: false });
  await failed.paint(dialog(false));
  await failed.paint(dialog(false));
  await failed.paint(dialog(false));
  assert.deepEqual(failed.writes, [DOWN], 'observing the still-present dialog must not retry the write');
  assert.deepEqual(await failed.read(), [['leave-no', 'write-failed', 'write-refused'], ['leave-no', 'still-waiting', 'prior-write-failed']]);

  const disabled = await fixture(t, { enabled: false });
  await disabled.paint(dialog(false));
  await disabled.paint(dialog(false));
  assert.deepEqual(disabled.writes, []);
  assert.deepEqual(await disabled.read(), [['leave-no', 'still-waiting', 'policy-off']]);
});
