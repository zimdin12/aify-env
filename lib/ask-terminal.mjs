// One answer from the person at the terminal, for `aify-env install` (bin/aify-env-install.mjs).
//
// THE TERMINAL ITSELF, NEVER STDIN: stdin may carry the service key.
//
// ONLY AN ANSWER TO WHAT WAS SHOWN COUNTS. The terminal keeps what is typed while npm works for minutes, and hands it
// over the moment the question opens. Such a line approved an artifact nobody had read about, or, being empty, refused
// it. An answer that comes sooner than a person can read is dropped and the question asked again.
//
// THE QUESTION IS WRITTEN OUT BEFORE THE STREAM CLOSES. With an early answer the prompt was still waiting to be written
// when the stream was destroyed, and the installer ended with ERR_STREAM_DESTROYED (seen on Windows).

import fs from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { ReadStream } from 'node:tty';

/** Sooner than this, nobody has read the question. */
export const UNREAD_MS = 250;

/** The controlling terminal's two streams, or null when this process has none (a pipe, a service, mintty). */
function openTerminal({ windows }) {
  if (!process.stdout.isTTY) return null;
  let input;
  try {
    input = new ReadStream(fs.openSync(windows ? '\\\\.\\CONIN$' : '/dev/tty', 'r'));
    return { input, output: fs.createWriteStream(null, { fd: fs.openSync(windows ? '\\\\.\\CONOUT$' : '/dev/tty', 'w') }) };
  } catch {
    input?.destroy();
    return null;
  }
}

/**
 * @param {string} question
 * @param {{windows?: boolean, open?: Function, nowMs?: () => number}} io
 * @returns {Promise<string|null>} the answer, or null when there is no terminal to ask through or it ended
 */
export async function askTerminal(question, { windows = process.platform === 'win32', open = openTerminal, nowMs = () => performance.now() } = {}) {
  const terminal = open({ windows });
  if (!terminal) return null;
  const { input, output } = terminal;
  const rl = createInterface({ input, output });
  // A terminal that ends has given no answer. Unheard, the question would wait for ever, or the next one would throw.
  let listening = true;
  const ended = new Promise((resolve) => rl.once('close', () => { listening = false; resolve(null); }));
  try {
    for (;;) {
      const askedAt = nowMs();
      const answer = listening ? await Promise.race([rl.question(question), ended]) : null;
      if (answer === null || nowMs() - askedAt >= UNREAD_MS) return answer;
      output.write('That was typed before the question was shown. Please answer now.\n');
    }
  } finally {
    rl.close();
    input.destroy();
    await new Promise((resolve) => output.end(resolve));
  }
}
