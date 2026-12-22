// What `aify-env doctor` says about the stack's folder. The bugs it catches: an older aify-env that PATH finds first and
// nobody is told about, and copies of 250 MB each that pile up with every update.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { stackChecks } from '../lib/stack-checks.mjs';
import { stackRoot } from '../lib/stack-record.mjs';

const windows = process.platform === 'win32';

function host(t) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'aify-stack-doctor-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const commandsDir = path.join(home, '.local', 'bin'), registry = path.join(home, '.aify', 'services.json');
  const env = { LOCALAPPDATA: path.join(home, 'data'), XDG_DATA_HOME: path.join(home, 'data'), PATH: commandsDir, PATHEXT: '.EXE;.CMD' };
  const root = stackRoot({ env, home });
  const put = (file, text = '') => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); return file; };
  const node = put(path.join(root, 'node', '22.20.0', 'node')), script = put(path.join(root, 'packages', '20261222T100000Z', 'node_modules', 'aify-env', 'bin', 'aify-env.mjs'));
  const none = '0'.repeat(64), files = Object.fromEntries(['aify-env', ...(windows ? ['aify-env.cmd'] : [])].map((name) => { put(path.join(commandsDir, name)); return [name, none]; }));
  const record = put(path.join(root, 'stack.json'), JSON.stringify({ version: 1, node: { version: '22.20.0', path: node, sha256: none }, npmPrefix: path.join(root, 'packages', '20261222T100000Z'),
    commandsDir, paths: { sha256: none }, commands: { 'aify-env': { package: 'aify-env', type: 'node', script, files } } }));
  return { home, root, commandsDir, registry, put, record, checks: (more = {}) => stackChecks({ env: { ...env, ...more }, home, registry }) };
}

test('a sound stack passes, one that is not installed says nothing, and a bad record fails with its remedy', (t) => {
  const h = host(t);
  assert.deepEqual(h.checks().map(({ id, state }) => [id, state]), [['stack', 'passed']]);
  h.put(h.record, '{');
  const [bad] = h.checks();
  assert.equal(bad.state, 'failed');
  assert.match(bad.detail, /stack\.json is not usable: it is not JSON$/);
  assert.match(bad.fix, /install\.sh again/);
  fs.rmSync(h.record);
  assert.deepEqual(h.checks(), []);
});

test('a command that PATH does not find, or finds elsewhere, fails with the step that puts it right', (t) => {
  const h = host(t), other = path.dirname(h.put(path.join(h.home, 'npm', windows ? 'aify-env.cmd' : 'aify-env')));
  const [hidden] = h.checks({ PATH: [other, h.commandsDir].join(path.delimiter) });
  assert.equal(hidden.state, 'failed');
  assert.match(hidden.detail, /^PATH finds another aify-env first: /);
  assert.match(hidden.fix, /npm uninstall -g aify-env aify-wrapper/);
  const [absent] = h.checks({ PATH: h.home });
  assert.match(absent.detail, /is not on PATH/);
  assert.notEqual(absent.fix, '');
});

test('a copy is listed only when neither the record, a launcher nor the registry names it', (t) => {
  const h = host(t), at = (...parts) => path.join(h.root, ...parts);
  h.put(at('node', '22.19.0', 'node'), 'x'.repeat(2_000_000));
  h.put(at('packages', '20261220T100000Z', 'file'));
  h.put(at('packages', '20261221T100000Z', 'file'));
  const listed = () => h.checks().find(({ id }) => id === 'stack-unused');
  assert.equal(listed().state, 'passed', 'it costs room, and nothing else is wrong');
  assert.match(listed().detail, /node\/22\.19\.0 \(2 MB\), packages\/20261220T100000Z \(0 MB\), packages\/20261221T100000Z \(0 MB\)\. You may delete them once no program or agent/);
  const lock = h.put(at('install.lock'), '{}');
  assert.equal(listed(), undefined, 'a copy that an install is making right now is not one to delete');
  fs.rmSync(lock);
  h.put(path.join(h.commandsDir, 'claude-aify'), '#!/bin/bash\n. "/c/somewhere/aify/packages/20261221T100000Z/node_modules/aify-wrapper/bin/x.sh"\n');
  h.put(h.registry, JSON.stringify({ command: `${at('node', '22.19.0')}${path.sep}node` }));
  assert.match(listed().detail, /: packages\/20261220T100000Z \(0 MB\)\./);
  fs.rmSync(at('packages', '20261220T100000Z'), { recursive: true });
  assert.equal(listed(), undefined);
});
