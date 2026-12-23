// What `aify-env install` leaves alone: files that are not ours, commands after a no, another install that runs, and a Node
// or a package that is not the right one. Real installs of two small packages, as in the-stack-is-installed-into-its-own-folder.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { observedBirth } from '../lib/process-birth.mjs';
import { ProcessIdentityProbe } from '../lib/process-identity.mjs';
import { npmFolder, payloadDigest, supportedNode } from '../lib/stack-packages.mjs';
import { pathsText } from '../lib/stack-commands.mjs';
import { host, labels, sha256, windows } from './_stack-host.mjs';

test("somebody else's files stop the install, or are moved to a backup; and checkouts are named in place", (t) => {
  const h = host(t), packages = h.source('one');
  const foreign = ['aify-env', 'aify-wrapper-check', ...(windows ? ['aify-env.ps1', 'aify-env.exe'] : [])].map((name) => h.put(path.join(h.commands, name), 'mine'));
  h.put(h.paths, 'node=../../elsewhere/node\n');
  h.put(path.join(h.commands, 'aify-other'), 'not a name of ours');
  const { status, out } = h.install(packages);
  assert.equal(status, 78, out);
  assert.match(out, /REFUSED these files are not from this install, so nothing was changed/);
  assert.deepEqual(out.split('\n').filter((line) => line.startsWith('  ')).map((line) => line.trim()).sort(), [...foreign, h.paths].sort());
  for (const file of foreign) assert.equal(fs.readFileSync(file, 'utf8'), 'mine');
  assert.deepEqual(fs.readdirSync(h.root), []);
  assert.match(out, /to move them to a backup folder, add --take-over-commands/);

  // Taken over, they stay in use until their replacements are written.
  assert.equal(h.install(packages, { takeOver: true, end: { before: 'aify-commands.paths' } }).status, 9);
  for (const file of foreign) assert.equal(fs.readFileSync(file, 'utf8'), 'mine');
  const taken = h.install(packages, { takeOver: true });
  assert.equal(taken.status, 0, taken.out);
  assert.deepEqual(h.backup(), [...foreign, h.paths].map((file) => path.basename(file)).sort());
  for (const file of foreign) assert.ok(taken.out.includes(`moved ${file} to `), taken.out);
  assert.equal(fs.readFileSync(path.join(h.commands, 'aify-other'), 'utf8'), 'not a name of ours');
  assert.deepEqual(new Set(labels(path.join(h.commands, 'aify-env'))), new Set(['one']));

  // The same home, now with checkouts named in place.
  const digest = payloadDigest(packages.wrapper), linked = h.install(packages, { digest, link: true, linkWrapper: packages.wrapper });
  assert.equal(linked.status, 0, linked.out);
  const inPlace = h.record();
  assert.equal(inPlace.npmPrefix, null);
  assert.equal(inPlace.commands['aify-env'].script, path.join(packages.from, 'bin', 'aify-env.mjs'));
  assert.equal(inPlace.commands['aify-wrapper-check'].script, path.join(packages.wrapper, 'check.mjs'));
  assert.equal(h.install(packages, { digest }).status, 0);
  assert.deepEqual(h.record(), inPlace, 'a checkout the record names stays linked without the flag');
  fs.appendFileSync(path.join(packages.wrapper, 'check.mjs'), '// changed\n');
  const changed = h.install(packages, { digest });
  assert.equal(changed.status, 78, changed.out);
  assert.match(changed.out, /is not the one this aify-env was tested with/);
  assert.deepEqual(h.record(), inPlace);
  const manifest = path.join(packages.wrapper, 'package.json');
  fs.writeFileSync(manifest, JSON.stringify({ ...JSON.parse(fs.readFileSync(manifest, 'utf8')), dependencies: { 'aify-gone': '1.0.0' } }));
  assert.match(h.install(packages).out, /REFUSED the linked checkout .*aify-wrapper lacks aify-gone\. Run npm install there/);
  fs.renameSync(path.join(packages.from, 'node_modules'), path.join(packages.from, 'gone'));
  assert.match(h.install(packages).out, /REFUSED the linked checkout .*aify-env lacks aify-fixture-dep\. Run npm install there/);
  assert.deepEqual(h.record(), inPlace);
  const other = h.install(h.source('two'));
  assert.equal(other.status, 0, other.out);
  assert.notEqual(h.record().npmPrefix, null, 'an install from another folder puts in copies');
});

test('a no changes no command, on a new PC and in an update, and the next install uses what is there', (t) => {
  // The bug (#94): the commands were replaced first, and a no left them beside the old bridge and launchers.
  const h = host(t), one = h.source('one'), two = h.source('two'), env = path.join(h.commands, 'aify-env');
  const state = () => [h.commands, path.join(h.root, 'stack.json')].map((place) => (!fs.existsSync(place) ? null : fs.statSync(place).isFile() ? sha256(place) : fs.readdirSync(place).map((name) => [name, sha256(path.join(place, name))])));
  const refuse = (packages, flags) => {
    const before = state(), { status, out } = h.install(packages, { no: true, ...flags });
    assert.equal(status, 0, out);
    assert.match(out, /^ROOTS null$/m);
    assert.deepEqual(state(), before);
    const { node, envRoot, wrapperRoot } = JSON.parse(/^ASKED (.*)$/m.exec(out)[1]);
    for (const file of [node, path.join(envRoot, 'bin', 'aify-env.mjs'), path.join(wrapperRoot, 'check.mjs')]) assert.ok(fs.existsSync(file) && file.startsWith(h.root + path.sep), `${file} is there to be run`);
    return path.basename(path.resolve(envRoot, windows ? '../..' : '../../..'));
  };
  const accept = (packages, waiting, flags) => {
    const { status, out } = h.install(packages, flags);
    assert.equal(status, 0, out);
    assert.doesNotMatch(out, /copying|installing/, 'nothing is installed a second time');
    assert.equal(path.basename(h.record().npmPrefix), waiting);
  };
  h.put(env, 'mine');
  accept(one, refuse(one, { takeOver: true }), { takeOver: true });
  assert.deepEqual(h.backup(), ['aify-env']);
  accept(two, refuse(two));
  assert.deepEqual(new Set(labels(env)), new Set(['two']));

  // A folder that a stopped install left was never whole, so it is not used.
  const three = h.source('three');
  assert.equal(h.install(three, { end: { before: 'aify-commands.paths' } }).status, 9);
  assert.match(h.install(three).out, /installing/);
});

test('an aify-wrapper that is not the tested one is refused before anything is copied', (t) => {
  const h = host(t), packages = h.source('one');
  const { status, out } = h.install(packages, { digest: 'a'.repeat(64) });
  assert.equal(status, 78, out);
  assert.match(out, /aify-wrapper from .* is not the one this aify-env was tested with/);
  assert.deepEqual(fs.readdirSync(h.root), []);
  assert.notEqual(payloadDigest(packages.wrapper), 'a'.repeat(64));
});

test('one install at a time: a running one is named, and one that has ended holds nobody up', (t) => {
  const h = host(t), lock = path.join(h.root, 'install.lock');
  const packages = { from: path.join(h.top, 'nowhere'), wrapper: path.join(h.top, 'nowhere') }; // so an install that gets past the lock ends at once
  const birth = observedBirth(process.pid, new ProcessIdentityProbe().probeSync([process.pid]).get(process.pid));
  assert.ok(birth);
  const ended = spawnSync(process.execPath, ['-e', '']).pid;
  const other = birth.platform === 'linux' ? { ...birth, startTicks: `${birth.startTicks}1` } : { ...birth, createdAtUs: birth.createdAtUs - 1_000_000 };
  const running = new RegExp(`another install is running \\(process ${process.pid}, since .*install\\.lock`);
  for (const [name, holder, expected] of [
    ['this process, still running', birth, running],
    ['this process, by its id only', { pid: process.pid }, running],
    ['a process with this id that started at another time', other, /npm could not pack/],
    ['a process that has ended', { pid: ended }, /npm could not pack/],
  ]) {
    h.put(lock, `${JSON.stringify(holder)}\n`);
    const { status, out } = h.install(packages);
    assert.equal(status, 78, out);
    assert.match(out, expected, name);
    assert.equal(fs.existsSync(lock), expected === running, name);
  }
  h.put(lock, 'torn');
  assert.match(h.install(packages).out, /another install is running \(process unknown/);
});

test('a copy of Node whose npm does not run is refused and leaves nothing', (t) => {
  const h = host(t), packages = h.source('one');
  // A Node with no npm beside it: npm then comes from PATH, here from another Node whose npm needs a newer one.
  const node = path.join(h.top, 'bare', path.basename(process.execPath)), other = path.join(h.top, 'other');
  fs.mkdirSync(path.dirname(node));
  try { fs.linkSync(fs.realpathSync(process.execPath), node); } catch { fs.copyFileSync(process.execPath, node); }
  const cli = path.join(other, 'node_modules', 'npm', 'bin', 'npm-cli.js');
  // It packs, so the install reaches the copy, and fails when it is asked for its version.
  h.put(cli, `if (process.argv[2] === '--version') { console.error('npm does not support this Node'); process.exit(1); }\nrequire(${JSON.stringify(path.join(npmFolder(fs.realpathSync(process.execPath), process.env), 'bin', 'npm-cli.js'))});\n`);
  h.put(path.join(other, 'npm'), '', 0o755);
  const { status, out } = h.install(packages, { node, extra: { PATH: other + path.delimiter + process.env.PATH } });
  assert.equal(status, 78, out);
  assert.match(out, /the copy of Node .* could not be made: npm-cli\.js answered "npm does not support this Node"/);
  assert.deepEqual(fs.readdirSync(path.join(h.root, 'node')), []);
  assert.equal(fs.existsSync(path.join(h.root, 'packages')), false);
});

test('an npm that reports as npm 12 does, and wants git packages and install scripts allowed, installs the packages too', (t) => {
  const h = host(t), packages = h.source('one');
  const node = path.join(h.top, 'bare', path.basename(process.execPath)), other = path.join(h.top, 'other');
  fs.mkdirSync(path.dirname(node));
  try { fs.linkSync(fs.realpathSync(process.execPath), node); } catch { fs.copyFileSync(process.execPath, node); }
  const real = path.join(npmFolder(fs.realpathSync(process.execPath), process.env), 'bin', 'npm-cli.js');
  h.put(path.join(other, 'node_modules', 'npm', 'bin', 'npm-cli.js'), `
const args = process.argv.slice(2);
for (const allowed of ['--allow-git=all', '--allow-scripts=aify-fixture-dep']) if (args[0] === 'install' && !args.includes(allowed)) { console.error('blocked without ' + allowed); process.exit(1); }
if (args[0] !== 'pack') return require(${JSON.stringify(real)});
const { status, stdout } = require('child_process').spawnSync(process.execPath, [${JSON.stringify(real)}, ...args], { encoding: 'utf8' });
console.log(JSON.stringify(Object.fromEntries(JSON.parse(stdout).map((each) => [each.name, each]))));
process.exitCode = status;
`);
  h.put(path.join(other, 'npm'), '', 0o755);
  const { status, out } = h.install(packages, { node, extra: { PATH: other + path.delimiter + process.env.PATH } });
  assert.equal(status, 0, out);
  assert.deepEqual(new Set(labels(path.join(h.commands, 'aify-env'))), new Set(['one']));
});

test('only a Node that the tests passed on is taken', () => {
  for (const version of ['22.20.0', '22.21.1', '24.11.0', '24.24.0', '26.13.0']) assert.equal(supportedNode(version), '');
  for (const version of ['20.19.0', '22.19.9', '23.1.0', '24.10.0', '26.12.0', '28.0.0']) assert.match(supportedNode(version), /is not supported: use a later Node 22, 24, 26, at least 22\.20, 24\.11, 26\.13$/);
});

test('a value in the paths file is relative, absolute only on another drive, and refused when it is not ASCII', () => {
  const at = (file) => pathsText({ node: file }, 'C:\\Users\\ő\\.local\\bin', 'win32');
  assert.equal(at('C:\\Users\\ő\\AppData\\node.exe'), 'node=../../AppData/node.exe\n');
  assert.equal(at('D:\\node.exe'), 'node=D:/node.exe\n');
  assert.throws(() => at('D:\\ő\\node.exe'), /cannot be named in aify-commands\.paths/);
  assert.equal(pathsText({ node: '/home/u/n' }, '/home/u/.local/bin', 'linux'), 'node=../../n\n');
});
