// The stack's record is read as docs/STACK-INSTALL-v1.md says, and the installed aify-wrapper is the one it names.
//
// The bug this comes before (aify-wrapper#39): with aify-wrapper out of npm's global folder, the running host's file
// activity and the credential step would no longer find it, while the install itself looked fine.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import './_dashboard-host-functions.mjs';
import { InstallCredentialRegistration } from '../lib/install-credential-registration.mjs';
import { installedWrapperRoot, parseStackRecord, readStackRecord, recordedRoot, stackRoot } from '../lib/stack-record.mjs';
import { wrapperActivity } from '../lib/plugins/aify-dashboard/activity-source.mjs';

const EXAMPLES = JSON.parse(fs.readFileSync(new URL('../docs/stack-install-v1-examples.json', import.meta.url), 'utf8'));
const HASH = 'a'.repeat(64);

test('every example the three repositories share gets its verdict', () => {
  assert.ok(EXAMPLES.length >= 34);
  for (const { name, platform, verdict, text } of EXAMPLES) {
    const system = platform === 'win32' ? 'win32' : 'linux';
    if (verdict === 'read') assert.deepEqual(parseStackRecord(text, system), JSON.parse(text), name);
    else assert.throws(() => parseStackRecord(text, system), Error, name);
  }
});

test('a refusal says what is wrong', () => {
  const why = (name) => { const { platform, text } = EXAMPLES.find((row) => row.name === name);
    try { parseStackRecord(text, platform === 'win32' ? 'win32' : 'linux'); } catch (error) { return error.message; } return 'read'; };
  assert.equal(why('cut off halfway'), 'it is not JSON');
  assert.equal(why('version 2'), 'version 2 is not 1');
  assert.match(why('an unknown key inside node'), /^node must have exactly: version, path, sha256$/);
  assert.equal(why('a command name with a path in it'), '"../aify-env" is not a command name');
  assert.match(why('a relative npmPrefix'), /^npmPrefix must be an absolute path$/);
  assert.equal(why('a command name that starts with a hyphen'), '"-aify-env" is not a command name');
  assert.equal(why('a command name with a capital letter'), '"Aify-env" is not a command name');
  assert.throws(() => parseStackRecord('{"version":2,"other":{}}', 'linux'), /^Error: version 2 is not 1$/, 'a later version is named as that');
  assert.match(why('no version'), /^the record must have exactly: version, /);
  // Two fields no shared example gets wrong.
  const good = EXAMPLES.find((row) => row.name === 'one command only');
  const without = (change) => { const record = JSON.parse(good.text); change(record); return () => parseStackRecord(JSON.stringify(record), 'linux'); };
  assert.throws(without((record) => { record.node.version = 22; }), /^Error: node\.version must be a text$/);
  assert.throws(without((record) => { Object.values(record.commands)[0].package = ''; }), /: package must be a text$/);
});

test("the stack's folder is the user's own data folder, and a relative one in the environment is not used", () => {
  const at = (platform, home, env) => stackRoot({ platform, home, env });
  assert.equal(at('win32', 'C:\\Users\\u', { LOCALAPPDATA: 'D:\\Local' }), 'D:\\Local\\aify');
  assert.equal(at('win32', 'C:\\Users\\u', { LOCALAPPDATA: 'Local' }), 'C:\\Users\\u\\AppData\\Local\\aify');
  assert.equal(at('win32', 'C:\\Users\\u', {}), 'C:\\Users\\u\\AppData\\Local\\aify');
  assert.equal(at('linux', '/home/u', { XDG_DATA_HOME: '/data' }), '/data/aify');
  assert.equal(at('linux', '/home/u', { XDG_DATA_HOME: 'data' }), '/home/u/.local/share/aify');
});

/** A private home with an aify-wrapper package at `wrapper`, and `record()` to write the stack's record for it. */
function host(t) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'aify-stack-record-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { LOCALAPPDATA: path.join(home, 'local'), XDG_DATA_HOME: path.join(home, 'local') };
  const wrapper = path.join(home, 'packages', 'node_modules', 'aify-wrapper');
  const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
  put(path.join(wrapper, 'package.json'), '{"name":"aify-wrapper"}');
  const file = path.join(stackRoot({ env, home }), 'stack.json');
  const command = (name, script, of) => ({ [name]: { package: of, type: 'node', script,
    files: Object.fromEntries((process.platform === 'win32' ? [name, `${name}.cmd`] : [name]).map((each) => [each, HASH])) } });
  const record = (commands) => put(file, JSON.stringify({ version: 1, node: { version: '22.20.0', path: process.execPath, sha256: HASH },
    npmPrefix: path.join(home, 'packages'), commandsDir: path.join(home, 'bin'), paths: { sha256: HASH }, commands }));
  return { home, env, wrapper, put, file, command, record, where: { env, home } };
}
const notAsked = () => assert.fail('npm was asked');

test('with a record, the wrapper is the package its commands are in, and npm is not asked', (t) => {
  const { home, wrapper, command, record, where } = host(t);
  record({ ...command('aify-env', path.join(home, 'elsewhere', 'aify-env.mjs'), 'aify-env'),
    ...command('herdr-aify', path.join(wrapper, 'bin', 'herdr-aify.mjs'), 'aify-wrapper') });
  assert.equal(installedWrapperRoot({ ...where, npmRoot: notAsked }), wrapper);
  record(command('aify-wrapper-install', path.join(wrapper, 'install.sh'), 'aify-wrapper'));
  assert.equal(installedWrapperRoot({ ...where, npmRoot: notAsked }), wrapper, 'a script at the top of the package');
  assert.equal(recordedRoot(readStackRecord(where), 'aify-wrapper'), wrapper);
  assert.throws(() => recordedRoot(readStackRecord(where), 'aify-env'), /names no command of aify-env; run aify-env's install again/);
});

test('without a record npm is asked, and an answer that is no folder is refused', (t) => {
  const { env, where } = host(t);
  assert.equal(readStackRecord(where), null);
  const asked = [];
  const folder = path.resolve('npm-global');
  assert.equal(installedWrapperRoot({ ...where, npmRoot: (how) => { asked.push(how.env); return folder; } }), path.join(folder, 'aify-wrapper'));
  assert.deepEqual(asked, [env]);
  assert.throws(() => installedWrapperRoot({ ...where, npmRoot: () => '' }), /npm did not say/);
});

test('a record that cannot be used is refused by name, and npm is never asked instead', (t) => {
  const { home, file, put, command, record, where } = host(t);
  const refused = (what) => assert.throws(() => installedWrapperRoot({ ...where, npmRoot: notAsked }), what);
  put(file, '{');
  refused((error) => error.message.includes(file) && /is not JSON; run aify-env's install again/.test(error.message));
  fs.rmSync(file);
  fs.mkdirSync(file);
  refused(/cannot be read \(E[A-Z]+\)/);
  fs.rmdirSync(file);
  record(command('aify-env', path.join(home, 'x', 'aify-env.mjs'), 'aify-env'));
  refused(/names no command of aify-wrapper/);
  record(command('herdr-aify', path.join(home, 'gone', 'bin', 'herdr-aify.mjs'), 'aify-wrapper'));
  refused(/is in no aify-wrapper package/);
});

test('file activity and the credential step use the wrapper the record names', async (t) => {
  const { home, env, wrapper, put, command, record } = host(t);
  put(path.join(wrapper, 'lib', 'file-activity.mjs'), 'export const activityConfiguration=()=>({from:"the record"}); export const validActivityRecord=()=>true; export const safeAgentId=()=>true;');
  put(path.join(wrapper, 'lib', 'agent-lease.mjs'), `export const leaseDirectory=()=>${JSON.stringify(home)};`);
  put(path.join(wrapper, 'lib', 'connect-http.mjs'), 'export const REQUEST_TIMEOUT_MS=1; export const fetchSpec=async()=>({from:"the record"});');
  put(path.join(wrapper, 'lib', 'service-spec.mjs'), 'export const validateSpec=()=>({ok:true}); export const resolveRoute=()=>"";');
  record(command('herdr-aify', path.join(wrapper, 'bin', 'herdr-aify.mjs'), 'aify-wrapper'));

  const registration = new InstallCredentialRegistration({ env, home, envRoot: home, registry: path.join(home, 'services.json') });
  assert.deepEqual(await registration.readSpec({ name: 'x', endpoint: 'http://127.0.0.1:1' }), { from: 'the record' });

  // The plugin is handed the function and asks it for this process's own host.
  const before = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
  t.after(() => { for (const [name, value] of Object.entries(before)) if (value === undefined) delete process.env[name]; else process.env[name] = value; });
  Object.assign(process.env, env);
  assert.deepEqual((await wrapperActivity({})).policy, { from: 'the record' });
});
