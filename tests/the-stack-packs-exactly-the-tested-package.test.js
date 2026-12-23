// The package that is installed is known by the bytes of its files, and aify-wrapper's pinned commit is fetched by its
// full id. The bug it catches: a stale or changed aify-wrapper with the same version number taken for the tested one.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';

import { missingDependencies, packPackage, payloadDigest, readBins } from '../lib/stack-packages.mjs';
import { pinnedWrapperSource, wrapperGitPin } from '../lib/wrapper-pin.mjs';

function folder(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aify-pack-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}

test('a package is known by its files, without the bytecode Python leaves beside them', (t) => {
  const root = folder(t), lib = path.join(root, 'lib');
  fs.mkdirSync(path.join(lib, '__pycache__'), { recursive: true });
  fs.writeFileSync(path.join(lib, 'helper.py'), 'pass');
  const digest = payloadDigest(root);
  fs.writeFileSync(path.join(lib, '__pycache__', 'helper.cpython-314.pyc'), 'generated cache');
  fs.writeFileSync(path.join(lib, 'helper.pyc'), 'generated beside the source');
  assert.equal(payloadDigest(root), digest);
  fs.writeFileSync(path.join(lib, 'other.py'), 'pass');
  assert.notEqual(payloadDigest(root), digest);
});

test("a clone with Git for Windows' default line endings holds the committed files", (t) => {
  const root = folder(t), source = path.join(root, 'repository'), at = (name) => new URL(`../${name}`, import.meta.url);
  const files = ['package.json', 'README.md', 'install.sh', ...Object.values(JSON.parse(fs.readFileSync(at('package.json'), 'utf8')).bin)];
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(source, file)), { recursive: true });
    fs.writeFileSync(path.join(source, file), fs.readFileSync(at(file), 'utf8').replaceAll('\r\n', '\n'));
  }
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(root, 'gitconfig') };
  fs.writeFileSync(env.GIT_CONFIG_GLOBAL, '[user]\nname = Fixture\nemail = fixture@invalid.example\n[core]\nautocrlf = true\nsafecrlf = false\n');
  const git = (...args) => {
    const run = spawnSync('git', args, { cwd: source, env, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
  };
  const changedIn = (clone) => {
    git('add', '.');
    git('commit', '-qm', clone);
    git('clone', '-q', source, path.join(root, clone));
    return files.filter((file) => !fs.readFileSync(path.join(root, clone, file)).equals(fs.readFileSync(path.join(source, file))));
  };
  git('init', '-q');
  assert.deepEqual(changedIn('without'), files, 'control: this setting changes every file that has no rule');
  fs.copyFileSync(at('.gitattributes'), path.join(source, '.gitattributes'));
  assert.deepEqual(changedIn('with'), []);
});

test('a package without a usable command is refused by its file', (t) => {
  const root = folder(t), bins = (bin, name = 'aify-wrapper') => {
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name, bin }));
    return () => readBins(root, 'aify-wrapper');
  };
  fs.writeFileSync(path.join(root, 'check.mjs'), '');
  assert.deepEqual([...bins({ 'aify-wrapper-check': './check.mjs' })()], [['aify-wrapper-check', 'check.mjs']]);
  assert.throws(bins({ 'aify-wrapper-check': 'check.mjs' }, 'another'), /does not declare aify-wrapper and its commands/);
  assert.throws(bins({}), /declares no commands/);
  assert.throws(bins({ 'aify-wrapper-check': 'gone.mjs' }), /declares aify-wrapper-check without its script/);
  for (const bin of [{ '../aify-env': 'check.mjs' }, { '-check': 'check.mjs' }, { check: '../check.mjs' }, { check: '/check.mjs' }]) assert.throws(bins(bin), /declares an invalid command/);
});

test('a dependency counts when it is beside the package or above it, and the aify-env inside aify-wrapper has its own', (t) => {
  const root = path.join(folder(t), 'node_modules', 'aify-wrapper');
  const put = (at, manifest, code = '') => {
    fs.mkdirSync(at, { recursive: true });
    fs.writeFileSync(path.join(at, 'package.json'), JSON.stringify(manifest));
    fs.writeFileSync(path.join(at, 'index.js'), code);
  };
  const inner = path.join(root, 'node_modules', 'aify-env');
  put(root, { dependencies: { 'aify-env': '1' }, optionalDependencies: { beside: '1', above: '1' } });
  assert.deepEqual(missingDependencies(root).sort(), ['above', 'aify-env', 'beside']);
  put(inner, { optionalDependencies: { koffi: '1' } });
  put(path.join(root, 'node_modules', 'beside'), { dependencies: { 'its-own': '1' } });
  put(path.join(root, '..', 'above'), {});
  assert.deepEqual(missingDependencies(root), ['koffi'], 'what another package needs is that package\'s own matter');
  put(path.join(root, 'node_modules', 'koffi'), {}, "require('./build/koffi.node');");
  assert.deepEqual(missingDependencies(root), ['koffi'], 'it is there, and npm did not build it');
  put(path.join(root, 'node_modules', 'koffi'), {});
  assert.deepEqual(missingDependencies(root), []);
});

test('a clone allows the install script of each package that has one, which npm 12 asks for', () => {
  const read = (file) => JSON.parse(fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'));
  const scripted = Object.entries(read('package-lock.json').packages).filter(([, found]) => found.hasInstallScript).map(([at]) => at.replace(/^.*node_modules\//, ''));
  assert.ok(scripted.includes('node-pty'));
  assert.deepEqual(scripted.filter((name) => read('package.json').allowScripts[name] !== true), []);
});

test("aify-wrapper's pin is packed from exactly its commit, not from what the branch holds now", (t) => {
  const root = folder(t), source = path.join(root, 'repository');
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, 'package.json'), JSON.stringify({ name: 'aify-wrapper', version: '1.0.0', bin: { 'aify-wrapper-check': 'check.mjs' } }));
  fs.writeFileSync(path.join(source, 'check.mjs'), '// the tested one\n');
  const tested = payloadDigest(source), { repo } = wrapperGitPin(pinnedWrapperSource());
  // Rewrite only this repository's address, in these child processes: no network, and no stand-in for npm or git.
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(root, 'gitconfig'), GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `url.${pathToFileURL(source).href}.insteadOf`, GIT_CONFIG_VALUE_0: `https://github.com/${repo}.git`, npm_config_cache: path.join(root, 'cache') };
  fs.writeFileSync(env.GIT_CONFIG_GLOBAL, '');
  const git = (...args) => {
    const run = spawnSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@invalid.example', '-c', 'core.autocrlf=false', ...args], { cwd: source, env, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    return run.stdout.trim();
  };
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'tested');
  const sha = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(source, 'check.mjs'), '// a later one\n');
  git('commit', '-qam', 'later');
  const scratch = path.join(root, 'scratch');
  fs.mkdirSync(scratch);
  const pack = packPackage({ name: 'aify-wrapper', source: `github:${repo}#${sha}`, scratch, env });
  assert.equal(pack.digest, tested);
  assert.deepEqual([...pack.bins], [['aify-wrapper-check', 'check.mjs']]);
  assert.ok(fs.statSync(pack.archive).isFile());
});
