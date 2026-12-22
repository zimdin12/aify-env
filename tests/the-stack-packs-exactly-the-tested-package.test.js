// The package that is installed is known by the bytes of its files, and aify-wrapper's pinned commit is fetched by its
// full id. The bug it catches: a stale or changed aify-wrapper with the same version number taken for the tested one.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';

import { packPackage, payloadDigest } from '../lib/stack-packages.mjs';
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
