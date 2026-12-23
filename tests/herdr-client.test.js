import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { sealedDaemonEnv } from './_sealed-daemon-env.mjs';
import { attachCommand, endpoint, socketPath, selectWorker, detectHerdr, openWorker, HerdrClient, listWorkers, unsupportedPlatform } from '../lib/herdr.mjs';

test('off Windows the refusal names the command that works there, herdr-aify env', () => {
  // Seen 2026-10-28 in the work-PC rehearsal (docs/evidence/2026-10-28-work-pc-rehearsal): on Linux the refusal named
  // nothing to do instead.
  for (const platform of ['linux', 'darwin']) assert.match(unsupportedPlatform(platform), /herdr-aify env/, platform);
  assert.equal(unsupportedPlatform('win32'), '', 'the control: Windows is not refused');
});

test('endpoint and socket validation fail closed before network activity', () => {
  for (const value of ['', 'http://example.com:8802', 'http://127.0.0.1:1/path', 'http://u:p@127.0.0.1:1', 'http://127.1:8802', 'http://127.0.0.1:70000']) assert.throws(() => endpoint(value));
  assert.equal(endpoint('http://127.0.0.1:12345'), 'http://127.0.0.1:12345');
  assert.throws(() => socketPath(''));
  assert.throws(() => socketPath('bad\npipe'));
  // Herdr names its socket as a file, and on Windows listens on the pipe of that whole name (seen with 0.9.5).
  if (process.platform === 'win32') assert.equal(socketPath('C:/a b/herdr.sock'), '\\\\.\\pipe\\C:\\a b\\herdr.sock');
});

test('selection rejects non-PTY, ambiguous and malformed targets', () => {
  const workers = [{ id: 'uuid-p1', label: 'lead', terminal: true }, { id: 'uuid-p2', label: 'lead', terminal: true }];
  assert.equal(selectWorker(workers, 'uuid-p1').id, 'uuid-p1');
  assert.throws(() => selectWorker(workers, 'lead'));
  assert.throws(() => selectWorker([{ id: 'x;calc', terminal: true }], 'x;calc'));
  assert.throws(() => selectWorker([{ id: 'x', terminal: false }], 'x'));
});

test('encoded PowerShell arguments retain metacharacters as single-quoted data', () => {
  const text = attachCommand({ node: "C:/a'b/$()&/node.exe", script: 'C:/two words/$env:X.mjs', base: 'http://127.0.0.1:12345', id: 'uuid-p1', platform: 'win32' });
  const decoded = Buffer.from(text.split(' ').at(-1), 'base64').toString('utf16le');
  assert.equal(decoded, "$env:AIFY_ENV_ENDPOINT='http://127.0.0.1:12345'; & 'C:/a''b/$()&/node.exe' 'C:/two words/$env:X.mjs' attach --id 'uuid-p1'");
  assert.throws(() => attachCommand({ node: 'bad\rpath', script: 'ok', base: 'http://127.0.0.1:12345', id: 'uuid-p1' }));
});

// A NODE PATH HOLDING `=` IS REFUSED on POSIX. GNU env 8.32, measured: `env A=x '/tmp/odd=dir/node'
// '/tmp/script.sh' attach` set `/tmp/odd` as a variable and ran script.sh as the program. Windows has no
// `env` in its line, and the script path sits after the program, where `=` is only an argument.
test('a POSIX attach refuses a node path env would read as an assignment', () => {
  const base = 'http://127.0.0.1:12345';
  assert.throws(() => attachCommand({ node: '/opt/a=b/node', script: '/s.mjs', base, id: 'uuid-p1', platform: 'linux' }), /containing =/);
  assert.doesNotThrow(() => attachCommand({ node: '/opt/ab/node', script: '/x=y/s.mjs', base, id: 'uuid-p1', platform: 'linux' }));
  assert.doesNotThrow(() => attachCommand({ node: 'C:/a=b/node.exe', script: 'C:/s.mjs', base, id: 'uuid-p1', platform: 'win32' }));
});

// THE PANE'S SHELL IS THE HOST'S. On WSL the command was the Windows one, zsh found `powershell.exe`
// through interop, and Windows PowerShell failed to run a Linux node path in every agent's pane.
// So the typed line is run through the real shells here rather than compared to a string.
test('on a POSIX host every shell present runs the attach command with its arguments intact', { skip: process.platform === 'win32' && 'needs POSIX shells' }, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-attach-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "it's two words \\ $(false) `false` !! ~");
  fs.mkdirSync(dir);
  const script = path.join(dir, 'probe.cjs');
  fs.writeFileSync(script, 'console.log(JSON.stringify({ argv: process.argv.slice(2), endpoint: process.env.AIFY_ENV_ENDPOINT }))');
  const base = 'http://127.0.0.1:12345';
  const text = attachCommand({ node: process.execPath, script, base, id: 'uuid-p1', platform: 'linux' });
  let ran = 0;
  for (const shell of ['sh', 'bash', 'zsh', 'dash', 'fish']) {
    const result = spawnSync(shell, ['-c', text], { encoding: 'utf8', timeout: 10000, env: { PATH: process.env.PATH } });
    if (result.error?.code === 'ENOENT') { t.diagnostic(`${shell} not installed, not checked`); continue; }
    assert.equal(result.status, 0, `${shell}: ${result.stderr}`);
    assert.deepEqual(JSON.parse(result.stdout), { argv: ['attach', '--id', 'uuid-p1'], endpoint: base }, shell);
    ran++;
  }
  assert.ok(ran > 0, 'no shell ran the command');
});

test('known Windows install detection is passive and needs no PATH entry', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-detect-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const binary = path.join(root, 'Programs/Herdr/bin/herdr.exe');
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  fs.writeFileSync(binary, 'not executable');
  // SEALED: `home` points at the temp root, so a Herdr really installed under this host's ~/.herdr
  // cannot answer first (the detector asks the standalone package before the bin directory).
  assert.equal(detectHerdr({ PATH: '', LOCALAPPDATA: root }, { platform: 'win32', home: root }), binary);
});

test('unsupported shell receives no command or destructive rollback', async () => {
  const calls = [];
  const client = { call: async (method) => {
    calls.push(method);
    if (method === 'ping') return { type: 'pong', version: '0.9.0', protocol: 22 };
    if (method === 'workspace.create') return { root_pane: { pane_id: 'w1:p1' } };
    return { process_info: { shell_pid: 42, foreground_processes: [{ pid: 42, name: 'cmd.exe' }] } };
  } };
  await assert.rejects(openWorker({ client, worker: { id: 'uuid-p1' }, base: 'http://127.0.0.1:12345', node: 'node', script: 'cli', cwd: '.' }), /PowerShell/);
  assert.deepEqual(calls, ['ping', 'workspace.create', 'pane.process_info']);
});

test('dispatcher rejects install and unknown arguments without starting anything', () => {
  const result = spawnSync(process.execPath, [new URL('../bin/aify-env.mjs', import.meta.url).pathname.replace(/^\/(\w:)/, '$1'), 'herdr', '--install'], { env: sealedDaemonEnv(), encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 69);
  assert.match(result.stderr, /Usage:/);
  assert.doesNotMatch(result.stdout, /listening on/);
});

test('HerdrClient correlates real socket replies and refuses mismatched ids', async t => {
  const socket = process.platform === 'win32' ? 'herdr-test-' + randomUUID() : path.join(os.tmpdir(), randomUUID() + '.sock');
  const requests = [];
  const server = net.createServer(stream => {
    let text = '';
    stream.on('data', chunk => {
      text += chunk;
      if (!text.includes('\n')) return;
      const request = JSON.parse(text.trim());
      requests.push(request);
      stream.end(JSON.stringify({ id: request.method === 'ping' ? request.id : 'wrong-id', result: { type: 'pong' } }) + '\n');
    });
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  server.listen(socketPath(socket));
  await once(server, 'listening');
  const client = new HerdrClient(socket);
  assert.deepEqual(await client.call('ping', { proof: 'request-data' }), { type: 'pong' });
  assert.deepEqual(requests[0].params, { proof: 'request-data' });
  assert.equal(requests[0].method, 'ping');
  await assert.rejects(client.call('invalid-reply'), /wrong-id/);
});

test('listWorkers uses the process route and refuses redirects and malformed lists', async t => {
  const workers = [{ id: 'uuid-p1', terminal: true }];
  let mode = 'list';
  const routes = [];
  const server = http.createServer((request, response) => {
    routes.push(request.url);
    if (mode === 'redirect') response.writeHead(302, { location: '/elsewhere' });
    response.end(JSON.stringify(mode === 'list' ? { processes: workers } : {}));
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  assert.deepEqual(await listWorkers(base), workers);
  mode = 'malformed';
  await assert.rejects(listWorkers(base), /process list/);
  mode = 'redirect';
  await assert.rejects(listWorkers(base));
  assert.deepEqual(routes, ['/processes', '/processes', '/processes']);
});
