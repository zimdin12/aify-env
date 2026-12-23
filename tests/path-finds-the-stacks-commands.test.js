// The last thing an install says: whether a new terminal runs the stack's commands, and the one step left when not.
// The bug it catches: an install that ends well while `aify-env` still runs an older copy, or nothing.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { EXIT_PATH, InstallChain } from '../lib/install-chain.mjs';
import { parseChainArgs } from '../lib/install-chain-args.mjs';
import { pathProblem } from '../lib/stack-path.mjs';

const windows = process.platform === 'win32';

test('PATH is judged by the first file it finds for each command', (t) => {
  const top = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'aify-path-')));
  t.after(() => fs.rmSync(top, { recursive: true, force: true }));
  const dir = (name, ...files) => { const at = path.join(top, name); fs.mkdirSync(at); for (const file of files) fs.writeFileSync(path.join(at, file), ''); return at; };
  const ours = dir('bin', 'aify-env', 'aify-env.cmd', 'aify-wrapper-check', 'aify-wrapper-check.cmd');
  const npm = dir('npm', windows ? 'aify-env.cmd' : 'aify-env'), empty = dir('empty');
  const problem = (...folders) => pathProblem({ commands: ['aify-env', 'aify-wrapper-check'], commandsDir: ours, env: { PATH: folders.join(path.delimiter), PATHEXT: '.COM;.EXE;.BAT;.CMD' } });
  assert.equal(problem(empty, ours, npm), '');
  assert.match(problem(empty), new RegExp(`is not on PATH[^]*${windows ? 'SetEnvironmentVariable' : '\\.profile'}`));
  const shadowed = problem(npm, ours);
  assert.ok(shadowed.includes(path.join(npm, windows ? 'aify-env.cmd' : 'aify-env')), shadowed);
  assert.match(shadowed, /PATH finds another aify-env first[^]*npm uninstall -g aify-env aify-wrapper/);
  if (!windows) return;
  assert.equal(problem(`"${ours}"`), '', 'Windows allows quotes in PATH');
  fs.writeFileSync(path.join(empty, 'aify-env.ps1'), '');
  assert.match(problem(empty, ours), /another aify-env first: .*aify-env\.ps1/, 'PowerShell starts a .ps1 first');
});

test('an install that did everything exits 79 for PATH alone, and 78 when anything else is wrong', async () => {
  const step = 'the folder is not on PATH', said = [];
  const run = async (args, io = {}) => {
    said.length = 0;
    const plan = parseChainArgs(args);
    assert.equal(plan.problem, '');
    return (await new InstallChain(plan, { env: {}, say: (line) => said.push(line), ensurePackages: async (admit) => admit?.() ?? true, moveLaunchers: async () => [], pathProblem: () => step, ...io }).run()).exit;
  };
  assert.equal(EXIT_PATH, 79, "the number aify-comms' installer passes on");
  assert.equal(await run(['--packages-only']), EXIT_PATH);
  assert.equal(said.at(-1), `Everything is installed. Only PATH is missing: ${step}`);
  assert.equal(await run(['--packages-only'], { pathProblem: () => '' }), 0);
  assert.equal(await run(['--packages-only'], { ensurePackages: async () => ({ problem: 'no room' }) }), 78);
  assert.ok(!said.join().includes(step), 'nothing is installed, so PATH is not the question yet');

  const connect = ['--connect', 'aify-comms=http://c.test:8800', '--client', 'codex', '--no-prompt'], calls = [];
  const services = { unapproved: async () => [], policyReadiness: () => ({ state: 'ready' }), approvedInstaller: async () => null, packageAssets: async () => null,
    connect: async () => { calls.push('connect'); return { status: 0, installed: {} }; }, render: async () => { calls.push('render'); return 0; },
    cliPresent: () => true, registryHash: async () => 'same', keyEnv: async () => [] };
  assert.equal(await run(connect, services), EXIT_PATH, said.join('\n'));
  assert.deepEqual(calls, ['connect', 'render'], 'PATH stops neither');
  assert.equal(said.at(-1), `Everything is installed and connected. Only PATH is missing: ${step}`);
  assert.equal(await run(connect, { ...services, connect: async () => ({ status: 1 }) }), 78);
  assert.equal(said.at(-1), `also: ${step}`);
});

test('launchers follow an update, and one that cannot be rendered is a failure that names it', async () => {
  const run = async (moveLaunchers, args = ['--packages-only']) => {
    const said = [];
    const { exit } = await new InstallChain(parseChainArgs(args), { env: {}, say: (line) => said.push(line), ensurePackages: async (admit) => admit?.() ?? true, pathProblem: () => '', moveLaunchers }).run();
    return { exit, said: said.join('\n') };
  };
  const row = (state, detail = '') => ({ name: 'claude-aify', state, detail });
  assert.deepEqual(await run(async () => [row('re-rendered')]), { exit: 0, said: 'claude-aify was rendered again\nchain: complete' });
  assert.match((await run(async () => [row('re-rendered', 'moved from D:/old')])).said, /^claude-aify was rendered again: moved from D:\/old$/m);
  const stale = await run(async () => [row('stale', 'somebody edited it')]);
  assert.equal(stale.exit, 0, 'a launcher that is not ours to change is no failure');
  assert.match(stale.said, /claude-aify is left as it is: somebody edited it/);
  const failed = await run(async () => [row('failed', 'no template')]);
  assert.equal(failed.exit, 78);
  assert.match(failed.said, /claude-aify still uses the aify-wrapper it was rendered with: no template/);
  const thrown = await run(async () => { throw new Error('gone'); });
  assert.equal(thrown.exit, 78);
  assert.match(thrown.said, /the agent launchers could not be rendered again: gone/);
});

test('the install step connects services or, when told to, nothing; alone it lists its options', () => {
  assert.match(parseChainArgs([]).problem, /name at least one --connect <service>=<url>, or --packages-only/);
  assert.match(parseChainArgs(['--packages-only', '--connect', 'aify-comms=http://c.test:8800']).problem, /connects nothing/);
  assert.match(parseChainArgs(['--packages-only', '--link-wrapper']).problem, /needs a value/);
  const { link, linkWrapper, takeOver } = parseChainArgs(['--packages-only', '--link', '--link-wrapper', 'D:/w', '--take-over-commands']);
  assert.deepEqual([link, linkWrapper, takeOver], [true, 'D:/w', true]);
});
