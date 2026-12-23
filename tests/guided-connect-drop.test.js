import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { InstallChain } from '../lib/install-chain.mjs';
import { LEGACY_KEY_FIELD, parseChainArgs } from '../lib/install-chain-args.mjs';
import { connectRecorded, envWithout, registryKeyEnv } from '../lib/install-chain-host.mjs';
import { CredentialInstallFixture, PEER_REQUIRED, ROOT } from './fixtures/install-credentials.mjs';

const service = 'aify-comms', other = 'fixture-other';
const requested = ['keyEnv'];
const oldKey = 'Old_Service_Key', currentKey = 'Current_Service_Key';
const receipt = { requested, removed: requested, retiredKeyEnv: [oldKey] };
const args = ['--connect', `${service}=http://comms.invalid`, '--connect', `${other}=http://other.invalid`, '--client', 'codex'];

test('only an explicit drop for a connected service is admitted', () => {
  const valid = parseChainArgs([...args, '--drop', `${service}=keyEnv`]);
  assert.equal(valid.problem, '');
  assert.equal(LEGACY_KEY_FIELD, 'keyEnv');
  assert.deepEqual(valid.drops, [service]);
  for (const [extra, reason] of [
    [['--drop', 'elsewhere=keyEnv'], /not connected/],
    [['--drop', `${service}=keyEnv`, '--drop', `${service}=keyEnv`], /twice/],
    [['--drop', `${service}=credentialRef`], /keyEnv/],
  ]) assert.match(parseChainArgs([...args, ...extra]).problem, reason);
});

function runRecord(name, drop, value, status = 0) {
  return connectRecorded(process.execPath, ['fixture-connect.mjs'], {
    env: {}, drop: { name, requested: drop }, run: (_command, argv) => {
      if (value !== undefined) fs.writeFileSync(argv.at(-1), JSON.stringify(value));
      return { status };
    },
  });
}

test('connect uses only a matching committed drop receipt, including an explicit no-op', () => {
  const record = { result: 'committed', service, drop: receipt };
  assert.deepEqual(runRecord(service, requested, record).drop, receipt);
  const noOp = { requested, removed: [], retiredKeyEnv: [] };
  assert.deepEqual(runRecord(service, requested, { ...record, drop: noOp }).drop, noOp);
  for (const bad of [undefined, {}, { ...record, service: other }, { ...record, result: 'unknown' },
    { ...record, drop: { ...receipt, requested: [] } }, { ...record, drop: { ...receipt, removed: ['other'] } },
    { ...record, drop: { ...receipt, removed: ['keyEnv', 'keyEnv'] } },
    { ...record, drop: { ...receipt, removed: [] } }, { ...record, drop: { ...receipt, retiredKeyEnv: ['key=value'] } },
    { ...record, drop: { ...receipt, retiredKeyEnv: ['OLD_KEY\n'] } }]) {
    assert.equal(runRecord(service, requested, bad).drop, null);
  }
  assert.equal(runRecord(service, requested, record, 75).drop, null);
});

test('post-connect withholding trims current names but refuses a registry that cannot establish them', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'guided-drop-keys-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const registry = path.join(root, 'registry.json');
  const read = document => { fs.writeFileSync(registry, JSON.stringify(document)); return registryKeyEnv(registry, [service]); };
  assert.deepEqual(read({ version: 1, services: { [service]: { keyEnv: [` ${currentKey} `] } } }), [currentKey]);
  assert.throws(() => read({ version: 1, services: {} }), /no connected entry/);
  assert.throws(() => read({ version: 2, services: {} }), /version 1/);
  assert.throws(() => read({ version: 1, services: { [service]: { keyEnv: [' '] } } }), /invalid keyEnv/);
});

function runChain({ flag = true, status = 0, drop = receipt, base = args, connectOwner } = {}) {
  const calls = [], lines = [];
  const io = {
    env: {}, say: text => lines.push(text), ensurePackages: async (admit) => admit?.() ?? true,
    unapproved: async () => [], policyReadiness: () => ({ state: 'ready' }),
    approvedInstaller: async () => '/fixture/installer.sh', installerSkillHandoff: () => null,
    runInstaller: async (_file, arguments_, options) => { calls.push([arguments_[0], options.without]); return 0; },
    connect: async call => {
      calls.push(['connect', call.name, Object.hasOwn(call, 'drop') ? call.drop : 'omitted']);
      if (connectOwner) return connectOwner(call);
      return call.name === service ? { status, drop, installed: { skills: '/fixture/skills' } } : { status: 0 };
    },
    packageAssets: async () => ({ skills: {} }),
    keyEnv: async () => [currentKey], render: async (_client, _url, options) => { calls.push(['render', options?.without]); return 0; },
    registryHash: async () => 'unchanged', cliPresent: () => true,
    placeSkills: async (_asset, _client, options) => calls.push(['place', options.without]),
  };
  const plan = parseChainArgs([...base, ...(flag ? ['--drop', `${service}=keyEnv`] : [])]);
  return new InstallChain(plan, io).run().then(result => ({ ...result, calls, lines }));
}

test('guided connect sends no drop without a flag and withholds legacy and current names on an explicit drop', async () => {
  const plain = await runChain({ flag: false });
  assert.deepEqual(plain.calls.filter(([kind]) => kind === 'connect'), [['connect', service, 'omitted'], ['connect', other, 'omitted']]);
  assert.equal(plain.lines.some(line => line.includes('drop keyEnv')), false);
  const drop = await runChain();
  assert.equal(drop.exit, 0);
  assert.deepEqual(drop.calls.filter(([kind]) => kind === 'connect'), [['connect', service, requested], ['connect', other, 'omitted']]);
  const downstream = drop.calls.filter(([kind]) => ['render', '--assets-only', 'place'].includes(kind));
  assert.deepEqual(downstream.map(([kind]) => kind), ['render', '--assets-only', 'place', '--assets-only']);
  for (const [kind, without] of downstream) {
    assert.deepEqual(envWithout({ [oldKey.toUpperCase()]: 'old', [currentKey]: 'current', SAFE: 'visible' }, without), { SAFE: 'visible' }, kind);
  }
  assert.ok(drop.lines.includes(`connect ${service}: drop keyEnv committed (removed)`));
  assert.equal(drop.lines.some(line => line.includes(oldKey) || line.includes(currentKey)), false);
});

test('a refused or unconfirmed drop stops before the next connect, render and assets', async () => {
  for (const [status, drop, reason] of [[78, null, /exit 78/], [75, null, /publish outcome unknown/], [0, null, /publication may have landed/]]) {
    const result = await runChain({ status, drop });
    assert.equal(result.exit, 78);
    assert.match(result.report.problems[0], reason);
    assert.deepEqual(result.calls.filter(([kind]) => kind !== '--acquire-only'), [['connect', service, requested]]);
    assert.equal(result.lines.some(line => line.includes('committed (removed)')), false);
  }
});

test('the real Wrapper rejects a drop while the served spec still sets keyEnv', { skip: PEER_REQUIRED }, async t => {
  const f = await CredentialInstallFixture.create(t, { required: false });
  f.writeRegistry({ [service]: { endpoint: f.endpoint, keyEnv: [oldKey] } });
  const original = fs.readFileSync(f.registry);
  const { connect } = await import(pathToFileURL(path.join(f.wrapperRoot, 'lib/connect.mjs')));
  let refusal;
  const result = await runChain({ base: ['--connect', `${service}=${f.endpoint}`, '--client', 'codex'], connectOwner: async call => {
    try {
      await connect({ name: call.name, endpoint: call.url, drop: call.drop, approved: new Set(), secrets: {},
        home: f.home, registryPath: f.registry, wrapperRoot: f.wrapperRoot, execPath: process.execPath,
        tools: { registryCheckCandidate: () => { throw Error('reached registry preflight before drop refusal'); } } });
      return { status: 0 };
    } catch (error) { refusal = error.message; return { status: 78 }; }
  } });
  assert.match(refusal, /--drop keyEnv: this spec sets it/);
  assert.equal(result.exit, 78);
  assert.deepEqual(fs.readFileSync(f.registry), original);
  assert.deepEqual(f.requests.map(({ path }) => path), ['/.well-known/aify-service']);
  assert.deepEqual(result.calls.filter(([kind]) => kind !== '--acquire-only'), [['connect', service, requested]]);
});

test('guided entry capability has no install effect and check-only refuses bad drop argv', () => {
  const run = (...argv) => spawnSync(process.execPath, [path.join(ROOT, 'bin/aify-env-install.mjs'), ...argv], { encoding: 'utf8' });
  assert.equal(run('--supports-guided-drop-v1').status, 0);
  assert.equal(run('--check-guided-install-args', ...args, '--drop', `${service}=keyEnv`).status, 0);
  const bad = run('--check-guided-install-args', ...args, '--drop', 'elsewhere=keyEnv');
  assert.equal(bad.status, 78);
  assert.match(bad.stderr, /not connected/);
});

test('shell sends an explicit drop through parser preflight before npm, then through as argv', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'guided-drop-shell-'));
  t.after(() => fs.rmSync(home, { force: true, recursive: true }));
  const fake = (name, body) => fs.writeFileSync(path.join(home, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o700 });
  fake('node', 'printf "node %s\\n" "$*"; if [ "${2:-}" = --check-guided-install-args ]; then exit "$PREFLIGHT"; fi; [ "${2:-}" != --is-linked-checkout ]');
  fake('npm', 'printf "npm %s\\n" "$*"');
  const bash = spawnSync('bash', ['-c', 'p="$(command -v bash)"; cygpath -w "$p" 2>/dev/null || echo "$p"'], { encoding: 'utf8' }).stdout.trim();
  const run = (check, argv = args) => spawnSync(bash, [path.join(ROOT, 'install.sh').split(path.sep).join('/'), ...argv, '--drop', `${service}=keyEnv`], {
    env: { PATH: `${home.split(path.sep).join('/')}:/usr/bin:/bin`, HOME: home, USERPROFILE: home, SYSTEMROOT: process.env.SYSTEMROOT ?? '', PREFLIGHT: String(check) }, encoding: 'utf8',
  });
  const rejected = run(78);
  assert.equal(rejected.status, 78);
  assert.match(rejected.stdout, /--check-guided-install-args/);
  assert.doesNotMatch(rejected.stdout, /^npm /m);
  const accepted = run(0);
  assert.equal(accepted.status, 0, accepted.stderr);
  const forwards = accepted.stdout.split('\n').filter(line => line.includes('aify-env-install.mjs') && !line.includes('--is-linked-checkout'));
  assert.doesNotMatch(accepted.stdout, /^npm /m, 'only a linked checkout needs its own dependencies');
  assert.equal(forwards.length, 2);
  assert.ok(forwards.every(line => line.endsWith(`--drop ${service}=keyEnv`)));
  const standalone = run(0, []);
  assert.notEqual(standalone.status, 0);
  assert.doesNotMatch(standalone.stdout, /^npm /m);
});

test('actual guided entry forwards drop to Wrapper argv and reports only the private receipt', { skip: PEER_REQUIRED, timeout: 30000 }, async t => {
  const f = await CredentialInstallFixture.create(t, { required: false });
  f.spec.name = other;
  f.spec.fixed = {};
  const argvFile = path.join(f.home, 'argv.json');
  const script = path.join(f.wrapperRoot, 'bin/aify-wrapper-connect.mjs');
  fs.writeFileSync(path.join(f.wrapperRoot, 'lib/channel-install.mjs'), 'export const channelPolicyReadiness = () => ({ state: "ready" });\n');
  fs.writeFileSync(path.join(f.wrapperRoot, 'lib/path-lookup.mjs'), 'export const resolveOnPath = () => ({ ok: true });\n');
  fs.writeFileSync(path.join(f.wrapperRoot, 'lib/connect-report.mjs'), 'export const connectRecord = r => ({ ...r, pending: [] });\n');
  fs.writeFileSync(script, `import fs from 'node:fs';
const args = process.argv.slice(2), [name, endpoint] = args;
fs.appendFileSync(${JSON.stringify(argvFile)}, JSON.stringify(args) + '\\n');
const r = args[args.indexOf('--registry') + 1];
const registry = JSON.parse(fs.readFileSync(r));
const entry = registry.services[name], index = args.indexOf('--drop');
const report = { result:'committed', service:name, installed:[] };
if (index !== -1) {
  if (args[index + 1] !== 'keyEnv') process.exit(91);
  report.drop = { requested:['keyEnv'], removed:['keyEnv'], retiredKeyEnv:entry.keyEnv };
  delete entry.keyEnv;
}
fs.writeFileSync(r, JSON.stringify(registry));
fs.writeFileSync(args[args.indexOf('--report-file') + 1], JSON.stringify(report));
`);
  f.writeRegistry({ [other]: { endpoint: f.endpoint, keyEnv: [oldKey] } });
  const env = f.prepareGuidedWrapper();
  const run = (...extra) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'bin/aify-env-install.mjs'), '--connect', `${other}=${f.endpoint}`, '--client', 'codex', ...extra], {
      cwd: f.home, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000,
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (status, signal) => resolve({ status, signal, stdout, stderr }));
  });
  const plain = await run();
  assert.equal(plain.status, 0, plain.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.registry)).services[other].keyEnv, [oldKey]);
  const migrated = await run('--drop', `${other}=keyEnv`);
  assert.equal(migrated.status, 0, migrated.stderr);
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(f.registry)).services[other], 'keyEnv'), false);
  assert.match(migrated.stdout, /drop keyEnv committed \(removed\)/);
  assert.doesNotMatch(migrated.stdout, new RegExp(oldKey));
  const [before, after] = fs.readFileSync(argvFile, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(before.includes('--drop'), false);
  assert.equal(after.filter(arg => arg === '--drop').length, 1);
  assert.equal(after[after.indexOf('--drop') + 1], 'keyEnv');
});
