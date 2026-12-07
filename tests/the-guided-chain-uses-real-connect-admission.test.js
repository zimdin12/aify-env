// The chain delegates authentication and publication to the actual released connect owner, in an owned home.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { InstallChain, installCommand, parseChainArgs } from '../lib/install-chain.mjs';
import { CredentialInstallFixture, KEY, PEER_REQUIRED, ROOT } from './fixtures/install-credentials.mjs';

// Exercise the real credential and registry owners without exposing any daemon entry.
function writeFixtureOwner(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `import {pathToFileURL} from 'node:url'; import path from 'node:path';
const [kind,...args]=process.argv.slice(2); if(!['credential','registry'].includes(kind))throw Error('refused command');
const file=path.join(${JSON.stringify(ROOT)},'bin','aify-env-'+kind+'.mjs'); process.argv=[process.execPath,file,...args]; await import(pathToFileURL(file).href);\n`);
}

for (const mode of ['keyless', 'required-missing', 'required-wrong', 'required-valid', 'required-malformed']) {
  test(`real connect ${mode}: only admitted credentials can publish the private registry`, { skip: PEER_REQUIRED }, async t => {
    const f = await CredentialInstallFixture.create(t, { required: mode !== 'keyless', status: 200 });
    f.registrationProbes = mode !== 'keyless';
    const { connect, aifyEnvTools } = await import(pathToFileURL(path.join(f.wrapperRoot, 'lib/connect.mjs')).href);
    const { channelPolicyReadiness } = await import(pathToFileURL(path.join(f.wrapperRoot, 'lib/channel-install.mjs')).href);
    const owner = path.join(f.home, 'owner.mjs');
    writeFixtureOwner(owner);
    const env = f.environment();
    const value = mode === 'required-valid' ? KEY : mode === 'required-wrong' ? 'wrong-fixture-key' : mode === 'required-malformed' ? 'bad\nkey' : undefined;
    const lines = [], trace = [];
    let refusal = '';
    const io = {
      env, windows: process.platform === 'win32', say: line => lines.push(line),
      ensurePackages: async () => true, unapproved: async () => [], askTerminal: async () => { throw Error('unexpected consent'); },
      policyReadiness: clients => channelPolicyReadiness({ clients, env, read: () => { throw Error('Codex policy read'); } }),
      preparePolicy: async () => { throw Error('unexpected preparation'); },
      approvedInstaller: async () => null, packageAssets: async () => null,
      connect: async ({ stdin }) => {
        assert.equal(stdin?.field, value === undefined ? undefined : 'credentialRef');
        trace.push('connect');
        try {
          const report = await connect({ name: 'aify-comms', endpoint: f.endpoint, secrets: value === undefined ? {} : { credentialRef: value },
            approved: new Set(), registryPath: f.registry, home: f.home, dest: path.join(f.home, 'launchers'),
            wrapperRoot: f.wrapperRoot, execPath: process.execPath, env, readStored: () => '',
            packageRoot: path.join(f.home, 'packages'), stagingDir: path.join(f.home, 'staging'),
            tools: aifyEnvTools(owner, env), npm: () => { throw Error('unexpected package install'); } });
          return { status: report.result === 'committed' ? 0 : 78, installed: {} };
        } catch (error) { refusal = error.message; return { status: 78, installed: {} }; }
      },
      render: async () => { trace.push('render'); return 0; }, cliPresent: () => true,
      registryHash: async () => fs.existsSync(f.registry) ? fs.readFileSync(f.registry, 'utf8') : 'absent', keyEnv: async () => [],
    };
    const parsed = parseChainArgs(['--connect', `aify-comms=${f.endpoint}`, '--client', 'codex', '--no-prompt',
      ...(value === undefined ? [] : ['--secret-stdin', 'aify-comms.credentialRef'])]);
    const { exit } = await new InstallChain(parsed, io).run();
    const admitted = mode === 'keyless' || mode === 'required-valid';
    assert.equal(exit, admitted ? 0 : 78, refusal);
    assert.equal(fs.existsSync(f.registry), admitted, 'a refusal must publish no registry');
    assert.equal(trace.includes('render'), admitted);
    assert.equal(lines.join('\n').includes(KEY), false);
    if (admitted) {
      const entry = JSON.parse(fs.readFileSync(f.registry, 'utf8')).services['aify-comms'];
      assert.equal(entry.endpoint, f.endpoint);
      assert.equal(typeof entry.credentialRef === 'string', mode === 'required-valid');
    } else {
      assert.equal(fs.existsSync(f.root) ? fs.readdirSync(f.root).some(name => !name.startsWith('.')) : false, false, 'failed admission keeps no staged key');
    }
    if (mode === 'required-missing') assert.match(refusal, /required.*none.*stored or supplied/);
    if (mode === 'required-wrong') assert.match(refusal, /401.*the key.*200/);
    if (mode === 'keyless') {
      // Optional absence skips connect's secret probe. Independently witness this fixture's real API admission.
      assert.equal((await fetch(f.endpoint + '/declared-api')).status, 200);
    }
  });
}

test('the actual install entry asks the wrapper with original env and refuses absent policy before connect', { skip: PEER_REQUIRED }, async t => {
  const f = await CredentialInstallFixture.create(t);
  const seen = path.join(f.home, 'readiness.json'), effect = path.join(f.home, 'must-not-prepare');
  const action = { file: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(effect)},'bad')`], elevate: false };
  fs.writeFileSync(path.join(f.wrapperRoot, 'lib/channel-install.mjs'), `import fs from 'node:fs';
export function channelPolicyReadiness({clients,env}) { fs.writeFileSync(${JSON.stringify(seen)},JSON.stringify({clients,home:env.HOME,profile:env.USERPROFILE})); return ${JSON.stringify({ state: 'needs-action', command: action, reason: 'fixture policy absent' })}; }\n`);
  const result = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'bin/aify-env-install.mjs'), '--connect', `aify-comms=${f.endpoint}`,
      '--client', 'claude', '--secret-stdin', 'aify-comms.credentialRef', '--no-prompt'],
    { env: f.prepareGuidedWrapper(), cwd: f.home, stdio: ['pipe', 'pipe', 'pipe'], timeout: 30000 });
    let out = '', err = '';
    child.stdout.on('data', b => out += b); child.stderr.on('data', b => err += b);
    child.once('error', reject); child.once('close', status => resolve({ status, out, err })); child.stdin.end(KEY);
  });
  assert.equal(result.status, 78, result.err);
  assert.equal(fs.existsSync(seen), true, 'the actual entry must call the owner');
  assert.deepEqual(JSON.parse(fs.readFileSync(seen, 'utf8')), { clients: ['claude'], home: f.home, profile: f.home });
  assert.equal(fs.existsSync(effect), false);
  assert.equal(fs.existsSync(f.registry), false);
  assert.equal(f.requests.some(r => r.path === '/health' || r.path === '/declared-api'), false, 'connect must not run');
  assert.equal((result.out + result.err).includes(KEY), false);
  assert.equal(result.out.split('\n').filter(line => line.startsWith(process.platform === 'win32' ? "& " : "'")).length, 1);
});

test('actual entry prepares only the owner action after a controlled terminal yes, rereads and continues', { skip: PEER_REQUIRED }, async t => {
  const f = await CredentialInstallFixture.create(t, { required: false });
  const marker = path.join(f.home, 'prepared.json'), seen = path.join(f.home, 'reads.json');
  const prepare = path.join(f.home, 'policy-only.mjs');
  fs.writeFileSync(prepare, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)},JSON.stringify({args:process.argv.slice(2),home:process.env.HOME}));\n`);
  const action = { file: process.execPath, args: [prepare, 'prepare-policy'], elevate: false };
  fs.writeFileSync(path.join(f.wrapperRoot, 'lib/channel-install.mjs'), `import fs from 'node:fs';
export function channelPolicyReadiness({clients,env}) { const p=${JSON.stringify(seen)};const n=fs.existsSync(p)?JSON.parse(fs.readFileSync(p)):0;fs.writeFileSync(p,JSON.stringify(n+1));return fs.existsSync(${JSON.stringify(marker)})?{state:'ready',command:null,reason:'prepared'}:${JSON.stringify({ state: 'needs-action', command: action, reason: 'fixture absent' })}; }\n`);
  // A fixture connect marks its own publication. Real connect admission is covered in the cases above.
  fs.writeFileSync(path.join(f.wrapperRoot, 'bin/aify-wrapper-connect.mjs'), `import fs from 'node:fs';import path from 'node:path';
const a=process.argv.slice(2),r=a[a.indexOf('--registry')+1],o=a[a.indexOf('--report-file')+1];fs.mkdirSync(path.dirname(r),{recursive:true});fs.writeFileSync(r,JSON.stringify({version:1,services:{[a[0]]:{...${JSON.stringify(f.commsChannelEntry())},endpoint:a[1]}}}));fs.writeFileSync(o,JSON.stringify({installed:[]}));\n`);
  const answers = path.join(f.home, 'answers'), terminalOut = path.join(f.home, 'terminal-out');
  fs.writeFileSync(answers, 'yes\n');
  const preload = path.join(f.home, 'controlled-terminal.mjs');
  // A prefilled file can answer before an asynchronous regular-file prompt finishes writing.
  // Release the simulated keypress after the prompt's write callback. Native PTY tests own terminal lifetime.
  fs.writeFileSync(preload, `import fs from 'node:fs';import tty from 'node:tty';import { PassThrough } from 'node:stream';import {syncBuiltinESMExports} from 'node:module';
if (process.argv[1].endsWith('aify-env-install.mjs')) {
  let input, answer, outputFd;
  tty.ReadStream = class extends PassThrough {
    constructor(fd) {
      super();
      try { answer = fs.readFileSync(fd); } finally { fs.closeSync(fd); }
      input = this;
    }
  };
  const createOutput = fs.createWriteStream;
  fs.createWriteStream = (file, options) => {
    const output = createOutput(file, options);
    if (!input || options?.fd !== outputFd) return output;
    const write = output.write.bind(output);
    output.write = (chunk, ...args) => {
      if (!String(chunk).includes('[y/N]')) return write(chunk, ...args);
      return write(chunk, error => { if (!error) input.end(answer); });
    };
    return output;
  };
  const open = fs.openSync;
  fs.openSync = (file, ...args) => {
    if (String(file).endsWith('CONIN$') || file === '/dev/tty' && args[0] === 'r') return open(${JSON.stringify(answers)}, 'r');
    if (String(file).endsWith('CONOUT$') || file === '/dev/tty' && args[0] === 'w') return outputFd = open(${JSON.stringify(terminalOut)}, 'a');
    return open(file, ...args);
  };
  Object.defineProperty(process.stdout, 'isTTY', { value: true });
  syncBuiltinESMExports();
}
`);
  const result = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, path.join(ROOT, 'bin/aify-env-install.mjs'),
      '--connect', `aify-comms=${f.endpoint}`, '--client', 'claude'],
    { env: f.prepareGuidedWrapper({ render: true }), cwd: f.home, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 });
    let out = '', err = '';
    child.stdout.on('data', b => out += b); child.stderr.on('data', b => err += b);
    child.once('error', reject); child.once('close', status => resolve({ status, out, err }));
  });
  assert.equal(result.status, 0, result.err + result.out);
  assert.match(fs.readFileSync(terminalOut, 'utf8'), /prepare only the channel policy[^\n]*prepare-policy[^\n]*\[y\/N\]/, 'the fixture must observe the actual owner prompt');
  assert.deepEqual(JSON.parse(fs.readFileSync(marker, 'utf8')), { args: ['prepare-policy'], home: f.home });
  assert.equal(JSON.parse(fs.readFileSync(seen, 'utf8')), 2, 'preparation must be read back by its owner');
  assert.equal(fs.existsSync(f.registry), true, 'connect continues only after preparation');
  assert.equal(result.out.includes('chain: complete'), true);
});

async function guided(f, env, service, clients = ['claude']) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'bin/aify-env-install.mjs'),
      '--connect', `${service}=${f.endpoint}`, ...clients.flatMap(client => ['--client', client]), '--no-prompt'],
    { env, cwd: f.home, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 });
    let out = '', err = '';
    child.stdout.on('data', b => out += b); child.stderr.on('data', b => err += b);
    child.once('error', reject); child.once('close', status => resolve({ status, out, err }));
  });
}

function renderEnvironment(f, { render = true } = {}) {
  // Policy admission is tested above. This fixture must never read or prepare machine channel policy.
  fs.writeFileSync(path.join(f.wrapperRoot, 'lib/channel-install.mjs'), `import fs from 'node:fs';
export const channelPolicyReadiness = () => { fs.appendFileSync(${JSON.stringify(path.join(f.home, 'policy-read'))}, 'read\\n');
  return {state:'ready', reason:'isolated fixture'}; };\n`);
  const env = f.prepareGuidedWrapper({ render, recordRender: render });
  const modules = path.join(env.npm_config_prefix, ...(process.platform === 'win32' ? [] : ['lib']), 'node_modules');
  writeFixtureOwner(path.join(modules, 'aify-env', 'bin', 'aify-env.mjs'));
  const runtime = path.join(f.home, 'runtime-stubs'); fs.mkdirSync(runtime);
  for (const name of ['claude', 'hermes']) {
    fs.writeFileSync(path.join(runtime, name), '#!/bin/sh\nexit 99\n', { mode: 0o755 });
    fs.writeFileSync(path.join(runtime, `${name}.cmd`), '@exit /b 99\n');
  }
  return { ...env, PATH: runtime + path.delimiter + env.PATH };
}

function renderArgv(f) {
  return fs.readFileSync(path.join(f.home, 'render-argv'), 'utf8').trimEnd().split('\n');
}

function dashboardSpec(f) {
  f.spec = { ...f.spec, name: 'aify-dashboard', secrets: [],
    fixed: { mcpTransport: 'http', sessionInject: { mcp: true } } };
}

test('dashboard-only guided connect creates a real registry-only Claude launcher', { skip: PEER_REQUIRED, timeout: 60000 }, async t => {
  const f = await CredentialInstallFixture.create(t, { required: false, probe: false });
  dashboardSpec(f);
  const result = await guided(f, renderEnvironment(f), 'aify-dashboard');
  assert.equal(result.status, 0, result.err + result.out);
  const argv = renderArgv(f);
  assert.deepEqual(argv.slice(0, 4), ['--client', 'claude', '--no-own-service', '--dest']);
  assert.equal(path.resolve(argv[4]), path.join(f.home, '.local', 'bin'));
  assert.deepEqual(argv.slice(5), ['--registry', f.registry]);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(f.registry)).services), ['aify-dashboard'], 'the real connect committed only Dashboard');
  const file = path.join(f.home, '.local', 'bin', 'claude-aify');
  assert.ok(fs.existsSync(file), 'Dashboard-only connect must install a Claude launcher');
  const launcher = fs.readFileSync(file, 'utf8');
  const baked = /AIFY_SESSION_HTTP_B64="([A-Za-z0-9+/=]+)"/.exec(launcher)?.[1];
  assert.ok(baked, 'the actual launcher carries a declared tool');
  assert.deepEqual(JSON.parse(Buffer.from(baked, 'base64')).map(({ name, endpoint, own }) => ({ name, endpoint, own })),
    [{ name: 'aify-dashboard', endpoint: f.endpoint, own: false }]);
  assert.doesNotMatch(result.out, /(?:connect|acquire|assets):? aify-comms/);
  assert.equal(fs.existsSync(path.join(f.home, '.aify-comms')), false);
  assert.equal(fs.readFileSync(path.join(f.home, 'policy-read'), 'utf8'), 'read\n', 'selected-client preflight still runs');
});

for (const declarations of [false, true]) {
  test(`a generic service ${declarations ? 'with launcher content fails if its renderer is unavailable' : 'without launcher content completes without invoking a renderer'}`,
    { skip: PEER_REQUIRED, timeout: 60000 }, async t => {
      const f = await CredentialInstallFixture.create(t, { required: false, probe: false });
      f.spec = { ...f.spec, name: 'fixture-service', secrets: [], fixed: declarations
        ? { mcpTransport: 'http', sessionInject: { mcp: true } } : { sessionInject: { mcp: true } } };
      // Deliberately omit the renderer, as the unchanged ConPTY rig does. Only a source with content may reach it.
      const result = await guided(f, renderEnvironment(f, { render: false }), 'fixture-service');
      assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(f.registry)).services), ['fixture-service']);
      assert.equal(fs.existsSync(path.join(f.home, '.local', 'bin', 'claude-aify')), false);
      if (declarations) {
        assert.equal(result.status, 78, result.err + result.out);
        assert.match(result.err, /install\.sh: .*No such file or directory/);
        assert.match(result.out, /problem: render claude-aify failed/);
        assert.doesNotMatch(result.out, /no service declares launcher content/);
      } else {
        assert.equal(result.status, 0, 'tool-less connect must complete without running a launcher installer');
        assert.match(result.out, /claude-aify not rendered \(no service declares launcher content\)/);
        assert.doesNotMatch(result.err, /install\.sh/);
      }
    });
}

test('a Comms-bound guided launcher keeps its owner when connecting only Dashboard later', { skip: PEER_REQUIRED, timeout: 60000 }, async t => {
  const f = await CredentialInstallFixture.create(t, { required: false, probe: false });
  f.spec.secrets = [];
  // The actual connect keeps the service installer's channel and stdio row on reconnect.
  const channelEntry = f.commsChannelEntry();
  f.writeRegistry({ 'aify-comms': channelEntry });
  const env = renderEnvironment(f);
  const first = await guided(f, env, 'aify-comms');
  assert.equal(first.status, 0, first.err + first.out);
  const { channel, mcp } = JSON.parse(fs.readFileSync(f.registry, 'utf8')).services['aify-comms'];
  assert.deepEqual({ channel, mcp }, { channel: channelEntry.channel, mcp: channelEntry.mcp });
  assert.deepEqual(renderArgv(f), ['--client', 'claude', '--service', 'aify-comms', '--endpoint', f.endpoint, '--registry', f.registry]);
  const file = path.join(f.home, '.local', 'bin', 'claude-aify');
  assert.ok(fs.existsSync(file), 'explicit Comms still renders');
  const { readRecords } = await import(pathToFileURL(path.join(f.wrapperRoot, 'lib/render-record.mjs')).href);
  const pairs = () => readRecords(path.join(path.dirname(f.registry), 'launchers'))[0]?.pairs ?? [];
  const assertBound = message => {
    assert.ok(pairs().includes('SERVICE_NAME=aify-comms'), message);
    assert.ok(pairs().includes(`ENDPOINT=${f.endpoint}`), 'the endpoint remains the one selected by the Comms plan');
  };
  assertBound('explicit Comms keeps its coordinating service');
  assert.equal(fs.readFileSync(path.join(f.home, 'policy-read'), 'utf8'), 'read\n');
  dashboardSpec(f);
  const second = await guided(f, env, 'aify-dashboard', ['claude', 'hermes']);
  assert.equal(second.status, 0, second.err + second.out);
  assertBound('Dashboard-only connect must not replace a bound launcher');
  assert.equal(fs.readFileSync(path.join(f.home, 'policy-read'), 'utf8'), 'read\nread\n');
  assert.match(second.out, /existing claude-aify preserved/);
  assert.match(second.out, /hermes-aify not rendered \(registry-only rendering supports Claude only\)/);
  assert.equal(fs.existsSync(path.join(path.dirname(file), 'hermes-aify')), false);
});

for (const windows of [false, true]) {
  test(`printed ${windows ? 'PowerShell' : 'POSIX'} command executes with literal argv, not shell fragments`, t => {
    const words = ['space value', "quote'value", '$NOT_A_SECRET', 'semi;colon', 'line\nvalue', '', 'path\\tail'];
    const script = 'process.stdout.write(JSON.stringify(process.argv.slice(1)))';
    const text = installCommand([process.execPath.replaceAll('\\', '/'), '-e', script, ...words], windows);
    const result = windows
      ? spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', text], { encoding: 'utf8', timeout: 10000 })
      : spawnSync('bash', ['-c', text], { encoding: 'utf8', timeout: 10000 });
    // Only an absent PowerShell is a skip; any other spawn error, signal or status still fails below.
    if (windows && result.error?.code === 'ENOENT') return t.skip('pwsh is not installed on this host');
    assert.equal(result.error, undefined, String(result.error));
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), words);
  });
}
