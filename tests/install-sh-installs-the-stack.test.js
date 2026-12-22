// `./install.sh` in a clone, as a user runs it: the real script, installer, npm, aify-wrapper connect and doctor, in a
// private home. The bugs it catches: a step that still writes to npm's global folder, a path into the clone that stays
// behind in what was installed, and an install that ends well while a new terminal runs an older aify-env.
//
// Two things are not real: aify-env's own dependencies are left out of the clone's package.json, because npm would fetch
// them, and the service is the fixture's.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { CredentialInstallFixture, KEY, PEER_REQUIRED, ROOT } from './fixtures/install-credentials.mjs';
import { scriptBash } from '../lib/interpreter.mjs';
import { readStackRecord, stackRoot } from '../lib/stack-record.mjs';

const windows = process.platform === 'win32';
const NAME = 'clone of aify-env 7f3a'; // found in no file that is installed

/** Each file under `folder` that holds `text`. */
function filesNaming(folder, text) {
  if (!fs.existsSync(folder)) return [];
  return fs.readdirSync(folder, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name))
    .filter((file) => fs.readFileSync(file).includes(text));
}

test('install.sh installs copies that outlive the clone, and says when only PATH is missing', { skip: PEER_REQUIRED }, async (t) => {
  const f = await CredentialInstallFixture.create(t, { required: true, status: 200 });
  f.registrationProbes = true;
  const clone = path.join(f.home, NAME), wrapper = path.join(f.home, 'wrapper'), npmGlobal = path.join(f.home, 'npm-prefix');
  for (const entry of ['install.sh', 'lib', 'bin', 'docs', 'scripts', 'VERSION', 'README.md']) await fs.promises.cp(path.join(ROOT, entry), path.join(clone, entry), { recursive: true });
  const { optionalDependencies, ...manifest } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.ok(optionalDependencies);
  fs.writeFileSync(path.join(clone, 'package.json'), JSON.stringify(manifest));
  // aify-wrapper with its own aify-env inside the package, so npm fetches nothing.
  await fs.promises.cp(f.wrapperRoot, wrapper, { recursive: true });
  const rendering = ['install.sh', 'render.sh', 'VERSION', 'wrappers'];
  for (const entry of rendering) await fs.promises.cp(path.join(process.env.AIFY_WRAPPER_REPO, entry), path.join(wrapper, entry), { recursive: true });
  const own = JSON.parse(fs.readFileSync(path.join(wrapper, 'package.json'), 'utf8')), inside = path.join(wrapper, 'node_modules', 'aify-env', 'package.json');
  fs.writeFileSync(path.join(wrapper, 'package.json'), JSON.stringify({ ...own, files: ['lib/', 'bin/', ...rendering], dependencies: { 'aify-env': '*' }, bundleDependencies: ['aify-env'],
    bin: { 'aify-wrapper-check': 'bin/aify-wrapper-check.mjs', 'aify-wrapper-connect': 'bin/aify-wrapper-connect.mjs' } }));
  const { optionalDependencies: left, ...insideManifest } = JSON.parse(fs.readFileSync(inside, 'utf8'));
  fs.writeFileSync(inside, JSON.stringify(insideManifest));

  // An aify-env that npm installed earlier, first on PATH: what this PC has today.
  const older = windows ? npmGlobal : path.join(npmGlobal, 'bin');
  fs.mkdirSync(older, { recursive: true });
  fs.writeFileSync(path.join(older, 'aify-env'), '#!/bin/sh\necho older\n', { mode: 0o755 });
  const clients = path.join(f.home, 'clients');
  fs.mkdirSync(clients);
  for (const [name, text] of [['codex', '#!/bin/sh\nexit 99\n'], ['codex.cmd', '@exit /b 99\r\n']]) fs.writeFileSync(path.join(clients, name), text, { mode: 0o755 });
  const commands = path.join(f.home, '.local', 'bin'), before = fs.readdirSync(npmGlobal, { recursive: true });
  const env = (...first) => ({ ...f.environment(), PATH: [...first, clients, process.env.PATH].join(path.delimiter), npm_config_prefix: npmGlobal, npm_config_offline: 'true',
    npm_config_cache: path.join(f.home, 'npm-cache'), AIFY_INSTALL_WRAPPER_SOURCE: wrapper });
  const run = (program, args, options) => new Promise((resolve, reject) => { // the service answers in this process
    const child = spawn(program, args, { cwd: f.home, stdio: ['ignore', 'pipe', 'pipe'], ...options });
    let out = '';
    child.stdout.on('data', (text) => { out += text; }); child.stderr.on('data', (text) => { out += text; });
    child.once('error', reject); child.once('close', (status) => resolve({ status, out }));
  });
  const install = (...first) => run(scriptBash(), [path.join(clone, 'install.sh').replaceAll('\\', '/'), '--no-prompt'], { env: env(...first) });

  const hidden = await install(older, commands);
  assert.equal(hidden.status, 79, hidden.out);
  assert.match(hidden.out, /Everything is installed\. Only PATH is missing: PATH finds another aify-env first/);
  assert.match(hidden.out, /npm uninstall -g aify-env aify-wrapper/);
  assert.match(hidden.out, /no services are registered on this host[^]*Only the PATH step above is missing; after it:/, 'the credential step still runs');
  assert.doesNotMatch(hidden.out, /installing this checkout's dependencies/);
  const sound = await install(commands, older);
  assert.equal(sound.status, 0, sound.out);
  assert.match(sound.out, /\] done\./);
  assert.deepEqual(fs.readdirSync(npmGlobal, { recursive: true }), before, "nothing goes to npm's global folder");

  const where = { env: env(), home: f.home }, record = readStackRecord(where);
  fs.rmSync(clone, { recursive: true });
  const script = path.join(path.dirname(record.commands['aify-env'].script), 'aify-env-install.mjs');
  const key = path.join(f.home, 'key');
  fs.writeFileSync(key, KEY);
  const connected = await run(record.node.path, [script, '--connect', `aify-comms=${f.endpoint}`, '--client', 'codex', '--secret', `aify-comms.credentialRef=${key}`, '--no-prompt'], { env: env(commands, older) });
  assert.equal(connected.status, 0, connected.out);
  const entry = JSON.parse(fs.readFileSync(f.registry, 'utf8')).services['aify-comms'];
  assert.equal(entry.endpoint, f.endpoint, connected.out);
  assert.equal(typeof entry.credentialRef, 'string');
  assert.ok(filesNaming(stackRoot(where), path.basename(record.npmPrefix)).length, 'the search finds a name that is there');
  for (const folder of [stackRoot(where), commands, path.dirname(f.registry), path.join(f.home, '.aify')]) {
    assert.deepEqual(filesNaming(folder, NAME), [], 'nothing that was installed names the folder it came from');
  }
  // An update: another aify-wrapper, installed by the copy that is there. The launcher follows it.
  const launcher = path.join(commands, 'codex-aify'), names = (prefix) => fs.readFileSync(launcher, 'utf8').includes(`/${path.basename(prefix)}/`);
  assert.ok(names(record.npmPrefix), 'the launcher runs the installed aify-wrapper');
  fs.appendFileSync(path.join(wrapper, 'wrappers', 'codex-aify.sh.in'), '\n# a later template\n');
  const updated = await run(record.node.path, [script, '--packages-only'], { env: env(commands, older) });
  assert.equal(updated.status, 0, updated.out);
  assert.match(updated.out, /codex-aify was rendered again: moved from /);
  const after = readStackRecord(where);
  assert.notEqual(after.npmPrefix, record.npmPrefix);
  assert.ok(names(after.npmPrefix) && !names(record.npmPrefix), 'and nothing in it names the old folder');
  assert.match(fs.readFileSync(launcher, 'utf8'), /# a later template/);

  const doctor = spawnSync(record.node.path, [record.commands['aify-env'].script, 'doctor'], { env: env(commands), encoding: 'utf8' });
  assert.match(doctor.stdout, new RegExp(`stack-unused .*packages/${path.basename(record.npmPrefix)}`), 'the old folder is listed');
  assert.match(doctor.stdout, /\bregistry\b[^]*passed/, doctor.stderr);
});
