// `aify-env install` writes the stack's own Node, packages, commands and record as docs/STACK-INSTALL-v1.md says.
//
// The bug this comes before (aify-wrapper#39): a version manager takes npm's global commands off PATH when it switches
// Node. What replaces them must not depend on the folder or the Node it was installed from, and an install that is
// stopped anywhere must leave commands that work. So these are real installs, of two small packages, with the real npm.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { commandFiles } from '../lib/stack-commands.mjs';
import { doctorOnPath, host, labels, outputs, sha256, windows } from './_stack-host.mjs';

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
