// The bug: the lease started its command without any console on Windows. Each console program below it that was started
// without windowsHide then got a new one, and a whole test suite opened its windows on the operator's desktop.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const windows = { skip: process.platform !== 'win32' && 'Windows consoles only', timeout: 60000 };
const url = (file) => new URL(file, import.meta.url);
const probe = fileURLToPath(url('./_console-of-this-process.mjs'));

/** The command line that runs `command` under a lease of its own, taken from inside `outer` leases. */
function leased(outer, ...command) {
  const directory = mkdtempSync(join(tmpdir(), 'lease-window-'));
  const lease = `const { HeavyLease } = await import(${JSON.stringify(url('../lib/heavy-lease.mjs').href)});
    process.exitCode = await new HeavyLease(${JSON.stringify(directory)}).run('gpu', process.argv.slice(1), () => {});`;
  const under = [process.execPath, '--input-type=module', '-e', lease, '--'];
  return [...Array(outer + 1).fill(under).flat(), process.execPath, ...command];
}

for (const [name, outer] of [['a leased command', 0], ['a command in a lease inside that lease', 1]]) {
  test(`${name} has a console without a window, and what it starts carelessly shares it`, windows, () => {
    const [file, ...args] = leased(outer, probe, 'careless');
    const { status, stdout, stderr } = spawnSync(file, args, { encoding: 'utf8', windowsHide: true });
    assert.equal(status, 0, stderr);
    const [command, below] = stdout.trim().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual({ console: command.console, shown: command.shown }, { console: true, shown: false });
    assert.deepEqual(below, { console: true, shown: false, withParent: true });
  });
}

test('in a terminal the output of a leased command is shown, to its last line, and it is given no typing', windows, () => {
  // It went nowhere: a program without the terminal's console cannot write to it.
  const directory = mkdtempSync(join(tmpdir(), 'lease-terminal-')), say = join(directory, 'say.mjs'), run = join(directory, 'run.mjs');
  writeFileSync(say, `console.error('to stderr'); process.stdin.resume().on('end', () => { for (let i = 1; i <= 500; i++) console.log('line ' + i + '.'); process.exitCode = 5; });`);
  writeFileSync(run, `const { HeavyLease } = await import(${JSON.stringify(url('../lib/heavy-lease.mjs').href)});
    process.exitCode = await new HeavyLease(${JSON.stringify(directory)}).run('gpu', [process.execPath, ${JSON.stringify(say)}], () => {});`);
  const rig = spawnSync(process.execPath, [fileURLToPath(url('./test-data/in-a-terminal.mjs')), run], { encoding: 'utf8', windowsHide: true });
  const { exitCode, shown } = JSON.parse(rig.stdout || assert.fail(rig.stderr));
  assert.equal(exitCode, 5, shown);
  assert.match(shown, /to stderr[^]*line 1\.[^]*line 500\./);
});
