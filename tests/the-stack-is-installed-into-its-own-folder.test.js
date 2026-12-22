// `aify-env install` writes the stack's own Node, packages, commands and record as docs/STACK-INSTALL-v1.md says.
//
// The bug this comes before (aify-wrapper#39): a version manager takes npm's global commands off PATH when it switches
// Node. What replaces them must not depend on the folder or the Node it was installed from, and an install that is
// stopped anywhere must leave commands that work. So these are real installs, of two small packages, with the real npm.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { resolveExecutable } from '../lib/interpreter.mjs';
import { observedBirth } from '../lib/process-birth.mjs';
import { ProcessIdentityProbe } from '../lib/process-identity.mjs';
import { npmFolder, payloadDigest, supportedNode } from '../lib/stack-packages.mjs';
import { PATHS_FILE, commandFiles, pathsText } from '../lib/stack-commands.mjs';
import { readStackRecord, stackRoot } from '../lib/stack-record.mjs';

const CHILD = fileURLToPath(new URL('./_stack-install-child.mjs', import.meta.url));
const windows = process.platform === 'win32';
const sha256 = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** A home whose name has a letter cmd.exe's code page may not hold, and two packages to install into it. */
function host(t) {
  const top = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'aify-stack-')));
  t.after(() => fs.rmSync(top, { recursive: true, force: true, maxRetries: 5 }));
  const home = path.join(top, 'home-ő'), data = path.join(home, 'data');
  const env = { LOCALAPPDATA: data, XDG_DATA_HOME: data, npm_config_offline: 'true', npm_config_cache: path.join(top, 'cache') };
  const root = stackRoot({ env, home }), commands = path.join(home, '.local', 'bin');
  const put = (file, text, mode) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, { mode }); return file; };
  const tell = (label) => `#!/usr/bin/env node\nconsole.log(JSON.stringify({ label: ${JSON.stringify(label)}, node: process.execPath, args: process.argv.slice(2) }));\n`;
  const source = (label) => {
    const from = path.join(top, label, 'aify-env'), wrapper = path.join(top, label, 'aify-wrapper');
    // What npm would fetch travels inside the package, so no test needs a network. Its script needs a program from PATH,
    // as building a native module does.
    put(path.join(from, 'package.json'), JSON.stringify({ name: 'aify-env', version: '1.0.0', bin: { 'aify-env': 'bin/aify-env.mjs' },
      optionalDependencies: { 'aify-fixture-dep': '1.0.0' }, bundleDependencies: ['aify-fixture-dep'], scripts: { postinstall: 'tar --version' } }));
    put(path.join(from, 'node_modules', 'aify-fixture-dep', 'package.json'), '{"name":"aify-fixture-dep","version":"1.0.0"}');
    put(path.join(from, 'node_modules', 'aify-fixture-dep', 'index.js'), '');
    put(path.join(from, 'bin', 'aify-env.mjs'), tell(label), 0o755);
    put(path.join(wrapper, 'package.json'), JSON.stringify({ name: 'aify-wrapper', version: '1.0.0', bin: { 'aify-wrapper-check': 'check.mjs', 'aify-wrapper-install': 'install.sh' } }));
    put(path.join(wrapper, 'check.mjs'), tell(`${label} check`), 0o755);
    put(path.join(wrapper, 'install.sh'), `#!/usr/bin/env bash\nprintf '%s|' ${label} "$(basename "$0")" "$@"\n`, 0o755);
    return { from, wrapper };
  };
  const install = (packages, { node = process.execPath, extra = {}, ...more } = {}) => {
    const { status, stdout, stderr } = spawnSync(node, [CHILD, JSON.stringify({ home, env: { ...env, ...extra }, ...packages, ...more })], { encoding: 'utf8' });
    return { status, out: stdout + stderr };
  };
  return { top, home, env, root, commands, put, source, install,
    record: () => readStackRecord({ env, home }), paths: path.join(commands, PATHS_FILE), backup: () => fs.readdirSync(path.join(root, 'backup')).flatMap((time) => fs.readdirSync(path.join(root, 'backup', time))).sort() };
}

/** What a command prints, started as sh starts it, and as cmd.exe does with nothing of Git or Node on PATH. */
function outputs(file, ...args) {
  const sh = spawnSync(resolveExecutable('bash'), ['-c', '"$0" "$@"', file, ...args], { encoding: 'utf8' });
  const bare = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'PATH'));
  const cmd = windows && spawnSync('cmd.exe', ['/d', '/s', '/c', `""${file}.cmd" ${args.map((arg) => `"${arg}"`).join(' ')}"`], { env: { ...bare, PATH: path.join(process.env.SystemRoot, 'System32') }, encoding: 'utf8', windowsVerbatimArguments: true });
  return [sh, ...(cmd ? [cmd] : [])].map(({ status, stdout, stderr }) => { assert.equal(status, 0, stderr + stdout); return stdout; });
}
/** What `aify-env doctor` prints when it is found on PATH: the stack's commands first, then npm's folder. */
function doctorOnPath(h) {
  const npm = path.join(h.top, 'npm-global');
  if (!fs.existsSync(npm)) {
    h.put(path.join(npm, 'aify-env'), '#!/bin/sh\necho npm "$@"\n', 0o755);
    if (windows) h.put(path.join(npm, 'aify-env.cmd'), '@echo npm %*\r\n');
  }
  const bare = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'PATH'));
  const run = (program, args, more, options) => {
    const { status, stdout, stderr } = spawnSync(program, args, { env: { ...bare, PATH: [h.commands, npm, more].join(path.delimiter) }, encoding: 'utf8', ...options });
    assert.equal(status, 0, stderr + stdout);
    return stdout.startsWith('npm doctor') ? 'npm' : JSON.parse(stdout).label;
  };
  const answers = [run(resolveExecutable('bash'), ['-c', 'aify-env doctor'], process.env.PATH)];
  if (windows) answers.push(run('cmd.exe', ['/d', '/s', '/c', '"aify-env doctor"'], path.join(process.env.SystemRoot, 'System32'), { windowsVerbatimArguments: true }));
  return answers;
}

const labels = (file) => outputs(file).map((text) => JSON.parse(text).label);

test('the commands run from their own copies, through an update that is stopped at each step', async (t) => {
  const h = host(t), one = h.source('one'), two = h.source('two');
  const env = path.join(h.commands, 'aify-env');
  const packages = () => fs.readdirSync(path.join(h.root, 'packages'));

  await t.test("a first install stopped after any step leaves an aify-env that answers, npm's or the new one", () => {
    const steps = [['Node', { after: process.versions.node }, 'npm'], ['the packages', { before: 'aify-commands.paths' }, 'npm'], ['the paths file', { after: 'aify-commands.paths' }, 'npm'],
      ['the first command file', { after: 'aify-env' }, null], ['the commands', { before: 'stack.json' }, 'one'], ['the record', { after: 'stack.json' }, 'one']];
    for (const [step, end, expected] of steps) {
      const { status, out } = h.install(one, { end });
      assert.equal(status, 9, `${step}: ${out}`);
      if (step !== 'Node') assert.doesNotMatch(out, /copying Node/, 'the whole copy a stopped install made is used');
      for (const answer of doctorOnPath(h)) assert.ok(expected ? answer === expected : ['npm', 'one'].includes(answer), `${step}: ${answer}`);
    }
    const { status, out } = h.install(one);
    assert.equal(status, 0, out);
  });

  await t.test('every command runs with the own Node, although the folder it came from is gone', () => {
    fs.rmSync(path.join(h.top, 'one'), { recursive: true });
    const node = fs.realpathSync.native(h.record().node.path);
    assert.ok(node.startsWith(h.root + path.sep));
    for (const text of outputs(env, 'a', 'b c')) assert.deepEqual(JSON.parse(text), { label: 'one', node, args: ['a', 'b c'] });
    assert.deepEqual(new Set(labels(path.join(h.commands, 'aify-wrapper-check'))), new Set(['one check']));
    if (!windows) {
      const link = path.join(h.home, 'elsewhere', 'env');
      fs.mkdirSync(path.dirname(link));
      fs.symlinkSync('../.local/bin/aify-env', link);
      fs.symlinkSync('env', path.join(h.home, 'elsewhere', 'again'));
      assert.deepEqual(labels(link), ['one'], "a relative link is read from the link's own folder");
      assert.deepEqual(labels(path.join(h.home, 'elsewhere', 'again')), ['one'], 'and so is a link to a link');
    }
    for (const text of outputs(path.join(h.commands, 'aify-wrapper-install'), 'b c')) assert.equal(text, 'one|install.sh|b c|');
  });

  await t.test('the record names what is there, and the stack holds nothing else', () => {
    const record = h.record();
    assert.deepEqual(Object.keys(record.commands).sort(), ['aify-env', 'aify-wrapper-check', 'aify-wrapper-install']);
    assert.equal(record.commands['aify-wrapper-install'].type, 'bash');
    assert.equal(record.node.sha256, sha256(record.node.path));
    assert.equal(record.paths.sha256, sha256(h.paths));
    for (const { script, files } of Object.values(record.commands)) {
      assert.ok(fs.statSync(script).isFile() && script.startsWith(record.npmPrefix + path.sep));
      for (const [name, hash] of Object.entries(files)) assert.equal(hash, sha256(path.join(record.commandsDir, name)));
    }
    for (const [name, { type }] of Object.entries(record.commands)) {
      for (const [file, text] of Object.entries(commandFiles(name, type, process.platform))) {
        assert.equal(fs.readFileSync(path.join(record.commandsDir, file), 'utf8'), text);
      }
      assert.deepEqual(Object.values(commandFiles(name, type, process.platform)), Object.values(commandFiles('another', type, process.platform)), 'its text names neither a folder nor itself');
    }
    assert.deepEqual(fs.readdirSync(h.root).sort(), ['node', 'packages', 'stack.json']);
    assert.deepEqual(fs.readdirSync(h.commands).sort(), ['aify-commands.paths', ...Object.values(record.commands).flatMap(({ files }) => Object.keys(files))].sort());
  });

  const first = h.record(), bytes = fs.readFileSync(env);
  await t.test('an update stopped after its packages leaves the old commands and record', () => {
    assert.equal(h.install(two, { end: { before: 'aify-commands.paths' } }).status, 9);
    assert.deepEqual(new Set(labels(env)), new Set(['one']));
    assert.deepEqual(h.record(), first);
  });
  await t.test('an update stopped after the paths file has moved every command to the new packages', () => {
    assert.equal(h.install(two, { end: { after: 'aify-commands.paths' } }).status, 9);
    assert.deepEqual(new Set(labels(env)), new Set(['two']));
    assert.deepEqual(new Set(labels(path.join(h.commands, 'aify-wrapper-check'))), new Set(['two check']));
    assert.deepEqual(h.record(), first);
  });
  await t.test('running it again completes it, and deletes no older folder', () => {
    const { status, out } = h.install(two);
    assert.equal(status, 0, out);
    assert.notEqual(h.record().npmPrefix, first.npmPrefix);
    assert.equal(h.record().paths.sha256, sha256(h.paths));
    assert.ok(fs.existsSync(first.commands['aify-env'].script));
    assert.deepEqual(fs.readFileSync(env), bytes, "a command's bytes never change");
    assert.equal(fs.existsSync(path.join(h.root, 'install.lock')), false);
  });

  await t.test('the same packages again install nothing, also from the installed copy with its own Node', () => {
    const before = packages(), record = h.record();
    const { status, out } = h.install({ ...two, from: path.dirname(path.dirname(record.commands['aify-env'].script)) }, { node: record.node.path });
    assert.equal(status, 0, out);
    assert.doesNotMatch(out, /copying|installing/);
    assert.deepEqual(packages(), before);
    assert.deepEqual(h.record(), record);
  });
  await t.test('a folder that lost a dependency is not kept', () => {
    const { npmPrefix, commands } = h.record(), dependency = (record) => path.join(path.dirname(path.dirname(record['aify-env'].script)), 'node_modules', 'aify-fixture-dep');
    fs.rmSync(dependency(commands), { recursive: true });
    const { status, out } = h.install(two);
    assert.equal(status, 0, out);
    assert.notEqual(h.record().npmPrefix, npmPrefix);
    assert.ok(fs.existsSync(dependency(h.record().commands)));
  });
  await t.test('a dependency that npm passes over stops the install, by name, and the old commands stay', () => {
    const three = h.source('three'), file = path.join(three.from, 'package.json'), before = packages(), record = h.record();
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...manifest, optionalDependencies: { ...manifest.optionalDependencies, 'node-pty': '1.1.0' } })); // not in the empty cache, and there is no network
    const { status, out } = h.install(three);
    assert.equal(status, 78, out);
    assert.match(out, /REFUSED npm did not install node-pty\. .*so nothing was changed/);
    if (!windows) assert.match(out, /sudo apt install python3 build-essential\. Fedora: sudo dnf install python3 make gcc-c\+\+/);
    assert.deepEqual(packages(), before);
    assert.deepEqual(h.record(), record);
    assert.deepEqual(new Set(labels(env)), new Set(['two']));
  });
  await t.test('a command file that is missing is written again', () => {
    fs.rmSync(env);
    assert.equal(h.install(two).status, 0);
    assert.deepEqual(fs.readFileSync(env), bytes);
  });

  await t.test('another build of the same Node is used only when the record vouches for it', () => {
    const record = h.record(), file = path.join(h.root, 'stack.json');
    fs.appendFileSync(record.node.path, '\0');
    const refused = h.install(two);
    assert.equal(refused.status, 78, refused.out);
    assert.match(refused.out, /REFUSED .* holds another build of Node .*delete that folder, and run the install again/);
    record.node.sha256 = sha256(record.node.path);
    fs.writeFileSync(file, JSON.stringify(record));
    const { status, out } = h.install(two);
    assert.equal(status, 0, out);
    assert.equal(h.record().node.sha256, record.node.sha256);
  });
  await t.test('a record that cannot be used is written again, and its commands count as ours by their bytes', () => {
    const { node } = h.record();
    fs.copyFileSync(process.execPath, node.path); // without a record nothing vouches for the other build
    fs.writeFileSync(path.join(h.root, 'stack.json'), '{"version":');
    const { status, out } = h.install(two);
    assert.equal(status, 0, out);
    assert.match(out, /stack\.json is not usable: it is not JSON; it is written again/);
    assert.equal(h.record().paths.sha256, sha256(h.paths));
    assert.deepEqual(new Set(labels(env)), new Set(['two']));
  });
});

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
