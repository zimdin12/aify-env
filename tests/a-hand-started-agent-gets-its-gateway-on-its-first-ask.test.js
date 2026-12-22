// `hermes-aify` started by hand writes its record and asks for its gateway within a second. A serving daemon asks the OS
// about a new record in the background, so that first ask met an unanswered process and was refused `not-current`: seen
// on a new Linux PC, where the same ask 200 ms later was granted. Real daemon wiring, real record, real OS probe; the
// launcher is a child of this test and the home is its own.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { bootDaemonAgentState } from '../lib/daemon-agent-state.mjs';
import { linuxStartTokenFromStat } from '../lib/linux-process-token.mjs';
import { handleRequest } from '../lib/protocol.mjs';

const LIFETIME = '11111111-1111-4111-8111-111111111111';
const skip = ['win32', 'linux'].includes(process.platform) ? false : 'no process probe on this platform';

/** A daemon already serving, and a launcher that starts after it and writes its resident record. */
async function handStart(t, { claimedLauncher } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aify-hand-start-'));
  const launcher = path.join(home, 'hermes-aify').split(path.sep).join('/');
  const daemon = bootDaemonAgentState({ aifyHome: home, url: 'http://127.0.0.1:1' });
  assert.equal(await daemon.residents.acquire(), true);
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', launcher], { stdio: 'ignore', windowsHide: true });
  t.after(async () => {
    const ended = once(child, 'exit'); child.kill(); await ended;
    await daemon.residents.release({ waitMs: 0 });
    fs.rmSync(home, { recursive: true, force: true });
  });
  await once(child, 'spawn');
  // A launcher writes its record well after its own start; the clock steps below its resolution are not under test.
  await new Promise((resolve) => setTimeout(resolve, 50));
  const startToken = process.platform === 'linux' ? { startToken: linuxStartTokenFromStat(
    fs.readFileSync(`/proc/${child.pid}/stat`, 'utf8'), fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(), child.pid) } : {};
  fs.mkdirSync(path.join(home, 'residents'), { recursive: true });
  fs.writeFileSync(path.join(home, 'residents', `hugo.${LIFETIME}.json`), JSON.stringify({ agentId: 'hugo', lifetime: LIFETIME,
    instance: 'residents', harness: 'hermes', pid: child.pid, launcher: claimedLauncher ?? launcher, writtenAtUs: Date.now() * 1000, ...startToken }));
  return () => handleRequest({ method: 'POST', path: '/agents/hugo/gateway',
    body: { instance: 'residents', lifetime: LIFETIME, action: 'prepare' } }, { gateways: daemon.gateways });
}

test('THE FIRST ASK OF A HAND-STARTED AGENT WAITS FOR THE OS and gets its gateway port', { skip }, async (t) => {
  const ask = await handStart(t);
  const answer = await ask();
  assert.deepEqual([answer.status, answer.body.reason, answer.body.live], [200, undefined, false]);
  assert.ok(Number.isInteger(answer.body.port));
});

test('A RECORD WHOSE PROCESS IS NOT ITS LAUNCHER IS STILL REFUSED once the OS has answered', { skip }, async (t) => {
  const ask = await handStart(t, { claimedLauncher: '/another/hermes-aify' });
  const answer = await ask();
  assert.deepEqual([answer.status, answer.body.reason], [409, 'not-current']);
});
