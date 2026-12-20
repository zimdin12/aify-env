import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { availableParallelism, tmpdir } from 'node:os';
import { mkdtempSync } from 'node:fs';
import { once } from 'node:events';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { LeaseRefusal, admission } from '../lib/lease-room.mjs';
import { HeavyLease } from '../lib/heavy-lease.mjs';
import { sealedDaemonEnv } from './_sealed-daemon-env.mjs';

// All memory figures are MiB.
const host = { cores: 16, totalPhysical: 98304, availablePhysical: 32768, commitLimit: 147456, availableCommit: 147456 };
const holding24 = [{ cores: 4, memory: 24576 }];

test('every other reservation counts in full against measured physical headroom', () => {
  const refused = admission({ cores: 2, memory: 16384 }, host, holding24);
  assert.deepEqual(refused, { verdict: 'blocked', dimension: 'available physical memory', unit: 'MiB',
    needed: 16384, available: 32768, reserved: 24576 });
  assert.deepEqual(admission({ cores: 2, memory: 8192 }, host, holding24), { verdict: 'admit' });
});

test('commit alone refuses when physical memory is ample', () => {
  const low = { ...host, availablePhysical: 90000, availableCommit: 4096 };
  assert.deepEqual(admission({ cores: 1, memory: 8192 }, low, []), { verdict: 'blocked', dimension: 'available commit',
    unit: 'MiB', needed: 8192, available: 4096, reserved: 0 });
});

test('a request no host state could satisfy is impossible, and the declared sum waits', () => {
  assert.equal(admission({ cores: 17, memory: 1 }, host, []).verdict, 'impossible');
  assert.equal(admission({ cores: 1, memory: 98305 }, host, []).verdict, 'impossible');
  assert.equal(admission({ cores: 1, memory: 147457 }, { ...host, totalPhysical: 200000 }, []).verdict, 'impossible');
  assert.deepEqual(admission({ cores: 6, memory: 1 }, host, [{ cores: 12, memory: 1 }]), { verdict: 'blocked',
    dimension: 'cores', unit: 'cores', needed: 6, available: 16, reserved: 12 });
});

function fake(capacity) {
  return { boot: '1'.repeat(32), locked: (_, action) => action(), job: () => null, process: () => null, capacity: () => capacity };
}

test('pressure with no holder to wait for exits 75 and names the numbers; an impossible request exits 64', () => {
  const leases = new HeavyLease(mkdtempSync(join(tmpdir(), 'lease-room-')), fake({ ...host, availableCommit: 4096 }));
  const demand = { class: 'heavy', cores: 1, memory: 8192 };
  assert.throws(() => leases.acquire('host-heavy', assert.fail, demand),
    error => error instanceof LeaseRefusal && error.exitCode === 75 &&
      /available commit: needs 8192 MiB, measured 4096 MiB, reserved by other claims 0 MiB/.test(error.message));
  assert.throws(() => leases.acquire('host-heavy', assert.fail, { ...demand, cores: 17 }),
    error => error instanceof LeaseRefusal && error.exitCode === 64 && /cores/.test(error.message));
  assert.throws(() => leases.acquire('host-heavy', assert.fail, null), error => error.exitCode === 64 && /--class heavy/.test(error.message));
});

test("a nested job reuses its enclosing claim only within that claim's declaration", () => {
  const native = { ...fake(host), job: () => 'job', members: () => [], contains: () => true, close: () => {},
    process: (pid, check) => check({ pid, started: '1' }) };
  const leases = new HeavyLease(mkdtempSync(join(tmpdir(), 'lease-room-')), native);
  const enclosing = { class: 'heavy', cores: 4, memory: 2048 };
  leases.save('host-heavy', { id: '6f1c1b1e-6c55-4d0e-9a51-2a8f0b2c7d10', monitor: { pid: 5, started: '1' }, launcher: null, members: [], demand: enclosing });
  assert.deepEqual(leases.acquire('host-heavy', assert.fail, { ...enclosing, cores: 2 }), { nested: true });
  assert.throws(() => leases.acquire('host-heavy', assert.fail, { ...enclosing, cores: 5 }),
    error => error.exitCode === 64 && /enclosing claim/.test(error.message));
});

const entry = new URL('../bin/aify-env.mjs', import.meta.url).pathname.replace(/^\/(\w:)/, '$1');
test('host-heavy needs a declared class, cores and memory; gpu takes none', () => {
  for (const args of [['host-heavy', '--'], ['host-heavy', '--class', 'heavy', '--cores', '1', '--'],
    ['host-heavy', '--class', 'routine', '--cores', '1', '--memory-mib', '1', '--'], ['gpu', '--cores', '1', '--']]) {
    const result = spawnSync(process.execPath, [entry, 'lease', 'run', ...args, process.execPath], { encoding: 'utf8', env: sealedDaemonEnv() });
    assert.equal(result.status, 64, args.join(' '));
    assert.match(result.stderr, /--class heavy --cores <n> --memory-mib <n>/);
  }
});

const module = new URL('../lib/heavy-lease.mjs', import.meta.url).href;
// Each job's command reports its label over loopback, then runs until told to finish and
// closes its end cleanly (an exit straight after the read resets the connection).
const holder = `import { HeavyLease } from '${module}';
  const [dir, label, cores, port] = process.argv.slice(1);
  const work = "const s=require('net').connect(" + port + ",'127.0.0.1');s.write(process.argv[1]);s.on('data',()=>s.end())";
  process.exitCode = await new HeavyLease(dir).run('host-heavy', [process.execPath, '-e', work, label],
    () => console.log('waiting'), { class: 'heavy', cores: Number(cores), memory: 1 });`;

test('two fitting jobs overlap; a third over on cores waits until one of them exits', { skip: process.platform !== 'win32' && 'Windows Job Objects only', timeout: 30000 }, async t => {
  const cores = availableParallelism();
  assert.ok(cores >= 2, 'needs two processors');
  const dir = mkdtempSync(join(tmpdir(), 'lease-room-'));
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const sockets = new Map();
  server.on('connection', socket => socket.once('data', label => sockets.set(String(label), socket)));
  // On an early failure, closing every connection lets each waiting command end by itself.
  t.after(() => { for (const socket of sockets.values()) socket.destroy(); });
  const job = (label, n) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', holder, dir, label, String(n), String(server.address().port)],
      { env: sealedDaemonEnv(), stdio: ['ignore', 'pipe', 'inherit'] });
    return { end: once(child, 'exit').then(([code]) => code), said: once(child.stdout, 'data').then(([b]) => String(b).trim()) };
  };
  const until = async label => { while (!sockets.has(label)) await new Promise(resolve => setImmediate(resolve)); return sockets.get(label); };
  const a = job('a', 1), b = job('b', 1);
  const [aSocket, bSocket] = await Promise.all([until('a'), until('b')]);
  const c = job('c', cores - 1);
  assert.equal(await c.said, 'waiting', 'the third job did not wait while its cores were declared by others');
  assert.ok(!sockets.has('c'), 'the third job started inside cores the first two had declared');
  aSocket.write('go');
  assert.equal(await a.end, 0);
  const cSocket = await until('c');
  for (const socket of [bSocket, cSocket]) socket.write('go');
  assert.deepEqual(await Promise.all([b.end, c.end]), [0, 0]);
  assert.equal(new HeavyLease(dir).status('host-heavy').state, 'free');
});
