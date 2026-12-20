import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { mkdtempSync } from 'node:fs';
import { once } from 'node:events';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import { LeaseRefusal, admission } from '../lib/lease-room.mjs';
import { HeavyLease } from '../lib/heavy-lease.mjs';
import { WindowsLease } from '../lib/windows-lease.mjs';
import { sealedDaemonEnv } from './_sealed-daemon-env.mjs';

const onWindows = process.platform === 'win32';
// The figure production budgets against (all logical processors), not this process's affinity.
const hostCores = () => new WindowsLease().capacity().cores;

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

// Waits for a condition this test observes, and stops when the test ends (its timeout
// included), so a waiter that never wakes cannot keep the file alive past it.
async function until(t, ready) {
  while (!ready()) {
    if (t.signal.aborted) throw new Error('the test ended before the condition held');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

function fake(capacity) {
  return { boot: '1'.repeat(32), locked: (_, action) => action(), job: () => null, process: () => null, capacity: () => capacity };
}

test('with 70 holders the wait covers every receipt through one watch per folder armed before unlocking, and always closes them', () => {
  const log = [];
  const native = { ...fake({ ...host, cores: 70 }), process: (pid, check) => check({ pid, started: '1' }),
    locked: (_, action) => { log.push('lock'); try { return action(); } finally { log.push('unlock'); } },
    watch: folder => { log.push('watch'); return `watch:${folder}`; }, unwatch: handle => log.push(`unwatch:${handle}`),
    waitAny: (holders, extra) => { throw Object.assign(new Error('stop'), { holders, extra }); } };
  const dir = mkdtempSync(join(tmpdir(), 'lease-room-'));
  const leases = new HeavyLease(dir, native);
  for (let pid = 1; pid <= 70; pid++) {
    leases.save('host-heavy', { id: randomUUID(), monitor: { pid, started: '1' }, launcher: null, members: [],
      demand: { class: 'heavy', cores: 1, memory: 1 } });
  }
  const one = { class: 'heavy', cores: 1, memory: 1 };
  const watches = ['host-heavy', 'gpu', 'pending'].map(pool => `watch:${join(dir, pool)}`);
  assert.throws(() => leases.acquire('host-heavy', () => {}, one), error => {
    assert.deepEqual(error.extra, watches);
    assert.equal(error.holders.length, 1, 'more than one holder in the wait set');
    return error.message === 'stop';
  });
  assert.deepEqual(log, ['lock', 'watch', 'watch', 'watch', 'unlock', ...watches.map(watch => `unwatch:${watch}`)]);
  log.length = 0;
  assert.throws(() => leases.acquire('host-heavy', () => { throw new Error('callback'); }, one), /callback/);
  assert.deepEqual(log.slice(-3), watches.map(watch => `unwatch:${watch}`), 'a failing callback left a watch open');
});

test('a wait refuses more than 64 objects instead of dropping some', { skip: !onWindows && 'Windows only' }, () => {
  const many = Array.from({ length: 65 }, (_, pid) => ({ pid: pid + 1, started: '1' }));
  assert.throws(() => new WindowsLease().waitAny(many), /64/);
});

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
    assert.match(result.stderr, /--class heavy\|benchmark\|exclusive --cores <n> --memory-mib <n>/);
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
  const cores = hostCores();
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
  const connected = async label => { await until(t, () => sockets.has(label)); return sockets.get(label); };
  const a = job('a', 1), b = job('b', 1);
  const [aSocket, bSocket] = await Promise.all([connected('a'), connected('b')]);
  const c = job('c', cores - 1);
  assert.equal(await c.said, 'waiting', 'the third job did not wait while its cores were declared by others');
  assert.ok(!sockets.has('c'), 'the third job started inside cores the first two had declared');
  aSocket.write('go');
  assert.equal(await a.end, 0);
  const cSocket = await connected('c');
  for (const socket of [bSocket, cSocket]) socket.write('go');
  assert.deepEqual(await Promise.all([b.end, c.end]), [0, 0]);
  assert.equal(new HeavyLease(dir).status('host-heavy').state, 'free');
});

// Waiters see a 72-core host so that 70 orphan receipts can fill it: live holder A (1) + 69
// orphans (1 each) + the late orphan, saved last (2) = 72. Releasing the late one frees room
// for exactly two 1-core waiters. Mode 'before' releases it from the waiter's own callback,
// after the check and before the wait.
const waiter = `import { HeavyLease } from '${module}';
  import { WindowsLease } from '${new URL('../lib/windows-lease.mjs', import.meta.url).href}';
  class View extends WindowsLease { capacity() { return { ...super.capacity(), cores: 72 }; } }
  const [dir, late, mode] = process.argv.slice(1);
  const leases = new HeavyLease(dir, new View());
  let released = false;
  try {
    const claim = leases.acquire('host-heavy', () => {
      console.log('waiting');
      if (mode === 'before' && !released) { released = true; leases.release('host-heavy', () => {}, late); }
    }, { class: 'heavy', cores: 1, memory: 1 });
    console.log('admitted');
    leases.drain('host-heavy', claim.id, claim.job);
  } catch (error) { console.log('refused ' + error.exitCode + ' ' + error.message); process.exitCode = error.exitCode ?? 1; }`;

// Live holder A, whose monitor and launcher are this test's own child processes, and 70 orphans.
async function scene(t) {
  const dir = mkdtempSync(join(tmpdir(), 'lease-wake-'));
  const leases = new HeavyLease(dir);
  const env = sealedDaemonEnv();
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const sockets = new Map();
  server.on('connection', socket => socket.once('data', label => sockets.set(String(label), socket)));
  t.after(() => { for (const socket of sockets.values()) socket.destroy(); });
  const monitor = spawn(process.execPath, ['--input-type=module', '-e', `import { HeavyLease } from '${module}';
    const claim = new HeavyLease(process.argv[1]).acquire('host-heavy', () => {}, { class: 'heavy', cores: 1, memory: 1 });
    console.log(claim.id); process.stdin.resume();`, dir], { env, stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => monitor.kill());
  const id = String((await once(monitor.stdout, 'data'))[0]).trim();
  const work = `const s=require('net').connect(${server.address().port},'127.0.0.1');s.write('a');s.on('data',()=>s.end())`;
  const launcher = spawn(process.execPath, [join(import.meta.dirname, '../lib/lease-launcher.mjs'), dir, 'host-heavy', id,
    process.execPath, '-e', work], { env, stdio: ['ignore', 'ignore', 'inherit'] });
  t.after(() => launcher.kill());
  await until(t, () => sockets.has('a'));
  const gone = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'ignore'] });
  await once(gone, 'spawn');
  const owner = leases.os.process(gone.pid, current => current);
  gone.stdin.end();
  await once(gone, 'exit');
  const orphans = Array.from({ length: 70 }, () => randomUUID());
  leases.locked('host-heavy', () => orphans.forEach((orphan, i) => leases.save('host-heavy', { id: orphan, monitor: owner,
    launcher: null, members: [], demand: { class: 'heavy', cores: i === 69 ? 2 : 1, memory: 1 } })));
  const start = mode => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', waiter, dir, orphans[69], mode],
      { env, stdio: ['ignore', 'pipe', 'inherit'] });
    t.after(() => child.kill());
    const lines = [];
    child.stdout.on('data', chunk => lines.push(...String(chunk).trim().split(/\r?\n/)));
    const count = text => lines.filter(line => line.startsWith(text)).length;
    const saw = async (text, times = 1) => {
      await until(t, () => count(text) >= times);
      return lines.find(line => line.startsWith(text));
    };
    return { lines, saw, end: once(child, 'exit').then(([code]) => code) };
  };
  // A finishes normally: its command ends, the launcher drains and drops the claim, the monitor stops.
  const finish = async () => {
    sockets.get('a').write('go');
    assert.equal((await once(launcher, 'exit'))[0], 0);
    monitor.stdin.end();
    await once(monitor, 'exit');
    const left = leases.status('host-heavy').claims;
    assert.equal(left.length, 69);
    assert.ok(left.every(claim => claim.state === 'held-orphaned'));
  };
  return { leases, late: orphans[69], monitor, launcher, start, finish };
}

const windowsOnly = { skip: !onWindows && 'Windows Job Objects only', timeout: 30000 };

test('two waiters wake when the 70th orphan receipt is released after they wait, while the live holder runs', windowsOnly, async t => {
  const s = await scene(t);
  const one = s.start('after'), two = s.start('after');
  await Promise.all([one.saw('waiting'), two.saw('waiting')]);
  assert.ok(![...one.lines, ...two.lines].includes('admitted'), 'a waiter was admitted while every core was declared');
  s.leases.release('host-heavy', () => {}, s.late);
  await Promise.all([one.saw('admitted'), two.saw('admitted')]);
  assert.deepEqual(await Promise.all([one.end, two.end]), [0, 0]);
  assert.equal(s.launcher.exitCode, null, 'the waiters woke only because the live holder ended');
  await s.finish();
});

test('a release between the check and the wait is not lost', windowsOnly, async t => {
  const s = await scene(t);
  const one = s.start('before');
  await one.saw('admitted');
  assert.equal(await one.end, 0);
  assert.equal(s.launcher.exitCode, null, 'the waiter woke only because the live holder ended');
  await s.finish();
});

test('losing one owner keeps the waiter waiting; losing the last refuses it with 75', windowsOnly, async t => {
  const s = await scene(t);
  const one = s.start('none');
  await one.saw('waiting');
  s.monitor.kill();
  await once(s.monitor, 'exit');
  await one.saw('waiting', 2);
  assert.ok(!one.lines.some(line => line.startsWith('refused')), 'refused while the launcher still owned the claim');
  s.launcher.kill();
  await once(s.launcher, 'exit');
  assert.match(await one.saw('refused'), /^refused 75 .*orphaned claim/);
  assert.equal(await one.end, 75);
});
