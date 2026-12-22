// `aify-env install` asks at the terminal, which keeps every key pressed while npm works. An answer that was already
// there when the question opened is not an answer to it, and it must not end the installer either: it did, with
// ERR_STREAM_DESTROYED, because the question was still waiting to be written when the stream was destroyed.
// The streams and the clock are stand-ins; the real terminals are in install-terminal-conpty and install-terminal-native.
import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import { test } from 'node:test';
import { UNREAD_MS, askTerminal } from '../lib/ask-terminal.mjs';

/** A terminal whose writes land late, as a file stream's do; `typed` is what it already holds. */
function terminal(typed = '') {
  const input = new PassThrough();
  if (typed) input.write(typed);
  const shown = [];
  const output = new Writable({ write(chunk, _encoding, done) { setTimeout(() => { shown.push(String(chunk)); done(); }, 5); } });
  const errors = [];
  output.on('error', (error) => errors.push(error.code));
  return { input, output, shown, errors, open: () => ({ input, output }) };
}

test('A LINE TYPED BEFORE THE QUESTION IS NOT ITS ANSWER: it is asked again, and the second answer counts', async () => {
  const t = terminal('y\n');
  let now = 0;
  const asked = askTerminal('approve? [y/N] ', { open: t.open, nowMs: () => now });
  let answered = false;
  asked.then(() => { answered = true; });
  while (!answered && t.shown.filter((text) => text.includes('approve?')).length < 2) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(answered, false, 'the early line was taken as the answer');
  now += UNREAD_MS;
  t.input.write('n\n');
  assert.equal(await asked, 'n');
  assert.match(t.shown.join(''), /typed before the question was shown/);
});

test('EVERYTHING ASKED IS SHOWN before the terminal closes, and closing it is no error', async () => {
  const t = terminal('yes\n');
  let calls = 0;
  // The clock says that the person took their time, so the line that is there at once is the answer.
  assert.equal(await askTerminal('approve? [y/N] ', { open: t.open, nowMs: () => (calls += 1) * UNREAD_MS }), 'yes');
  assert.deepEqual(t.shown, ['approve? [y/N] ']);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(t.errors, []);
});

test('NO TERMINAL, NO QUESTION: the answer is null', async () => {
  assert.equal(await askTerminal('approve? [y/N] ', { open: () => null }), null);
});

test('A TERMINAL THAT ENDS HAS NOT ANSWERED: null, before a line and after an early one', async () => {
  for (const typed of ['', 'y\n']) {
    const t = terminal(typed);
    t.input.end();
    assert.equal(await askTerminal('approve? [y/N] ', { open: t.open, nowMs: () => 0 }), null, JSON.stringify(typed));
  }
});
