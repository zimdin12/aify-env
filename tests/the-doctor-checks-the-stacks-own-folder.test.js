// What `aify-env doctor` says about the stack's folder. The bugs it catches: an older aify-env that PATH finds first and
// nobody is told about, and copies of 250 MB each that pile up with every update.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { packageBuildAt } from '../lib/build-identity.mjs';
import { stackChecks } from '../lib/stack-checks.mjs';
import { stackRoot } from '../lib/stack-record.mjs';
import { sealedDoctorEnv } from './_sealed-doctor-env.mjs';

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
  return { env, home, root, commandsDir, registry, put, record, checks: (more = {}) => stackChecks({ env: { ...env, ...more }, home, registry }) };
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

test('after an update the doctor asks for a restart, and until then offers no folder to delete', async (t) => {
  const h = host(t), repository = path.join(path.dirname(fileURLToPath(import.meta.url)), '..'), own = packageBuildAt(repository).boot;
  h.put(path.join(h.root, 'packages', '20261221T100000Z', 'file'));
  let running;
  const server = createServer((request, response) => response.end(JSON.stringify({ status: 'healthy', pid: 1, instance: 'one', processes: [], unknown: [], terminals: {}, build: running, codeOnDisk: running })));
  t.after(() => server.close());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const env = sealedDoctorEnv({ ...h.env, PATH: [h.commandsDir, process.env.PATH].join(path.delimiter), AIFY_SERVICE_REGISTRY: h.registry, AIFY_ENV_ENDPOINT: `http://127.0.0.1:${server.address().port}` }, { home: h.home });
  const rows = async (build) => {
    running = build;
    const { stdout } = await promisify(execFile)(process.execPath, [path.join(repository, 'bin', 'aify-env-doctor.mjs'), '--json'], { env });
    const { checks } = JSON.parse(stdout), row = (name) => checks.find(({ id }) => id === name);
    assert.ok(row('stack'), 'control: the doctor reads this stack');
    return [row('code-current'), row('stack-unused')];
  };
  const [older, kept] = await rows('aaaa1111');
  assert.equal(older.state, 'failed');
  assert.match(older.detail, new RegExp(`running build aaaa1111, but the aify-env command is build ${own}`));
  assert.equal(kept, undefined, 'the older aify-env still runs from one of them');
  const [restarted, unused] = await rows(own);
  assert.equal(restarted.state, 'passed');
  assert.match(unused.detail, /packages\/20261221T100000Z/);
});
