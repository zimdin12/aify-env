import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { createServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import { HeavyLease, classes } from '../lib/heavy-lease.mjs';
import { sealedDaemonEnv } from './_sealed-daemon-env.mjs';

// Solo jobs (benchmark, exclusive) run alone across both pools. MiB throughout.
const host = { cores: 16, totalPhysical: 98304, availablePhysical: 65536, commitLimit: 147456, availableCommit: 147456 };
const heavy = (cores = 1) => ({ class: 'heavy', cores, memory: 1 });
const solo = (kind = 'exclusive', cores = 1) => ({ class: kind, cores, memory: 1 });

// A scripted host: owners alive or not, which claims the caller is inside, and a log of
// lock, watch and unwatch calls. waitAny stops the loop so the wait set can be read.
function harness({ alive = true } = {}) {
  const log = [];
  const mutexes = new Set();
  const within = new Set();
  const native = {
    boot: '1'.repeat(32), capacity: () => host, close: () => {}, members: () => [], require: value => value, pids: () => [],
    locked: (name, action) => { mutexes.add(name); log.push('lock'); try { return action(); } finally { log.push('unlock'); } },
    process: (pid, check) => alive || pid === process.pid ? check({ pid, started: '9' }) : null,
    job: name => name, contains: job => [...within].some(id => job.endsWith(id)), createJob: () => 'job',
    // FindFirstChangeNotificationW fails on a folder that does not exist.
    watch: folder => { if (!existsSync(folder)) throw new Error('watch on a missing folder'); log.push(`watch ${basename(folder)}`); return folder; },
    unwatch: handle => log.push(`unwatch ${basename(handle)}`),
    waitAny: (holders, extra) => { throw Object.assign(new Error('stop'), { holders, extra }); },
  };
  const dir = mkdtempSync(join(tmpdir(), 'lease-solo-'));
  const leases = new HeavyLease(dir, native);
  const claim = (resource, demand) => {
    const id = randomUUID();
    leases.save(resource, { id, monitor: { pid: 900, started: '9' }, launcher: null, members: [], demand });
    return id;
  };
  return { dir, leases, log, mutexes, native, within, claim };
}

function waited(action) {
  try { action(); } catch (error) { if (error.message === 'stop') return error; throw error; }
  assert.fail('the request was admitted instead of waiting');
}

const both = ['lock', 'watch host-heavy', 'watch gpu', 'watch pending', 'unlock', 'unwatch host-heavy', 'unwatch gpu', 'unwatch pending'];
// A solo request that stops waiting takes its queue marker back under the lock.
const requeued = [...both, 'lock', 'unlock'];

test('each declared class is admitted on an idle host; any other class is refused 64', () => {
  for (const kind of Object.keys(classes)) assert.ok(harness().leases.acquire('host-heavy', assert.fail, { class: kind, cores: kind === 'long' ? 0 : 1, memory: 1 }).id, kind);
  assert.throws(() => harness().leases.acquire('host-heavy', assert.fail, { class: 'routine', cores: 1, memory: 1 }),
    error => error.exitCode === 64 && /--class heavy\|benchmark\|exclusive/.test(error.message));
});

test('a solo request waits for a gpu holder, watching both pools though host-heavy was never used', () => {
  const { dir, leases, log, claim } = harness();
  claim('gpu', null);
  assert.ok(!existsSync(join(dir, 'host-heavy')));
  const stop = waited(() => leases.acquire('host-heavy', () => {}, solo()));
  assert.equal(stop.holders.length, 1);
  assert.deepEqual(log, requeued);
});

test('a gpu request waits for a solo claim, watching both pools though gpu was never used', () => {
  const { dir, leases, log, claim } = harness();
  claim('host-heavy', solo('benchmark'));
  assert.ok(!existsSync(join(dir, 'gpu')));
  waited(() => leases.acquire('gpu', () => {}, null));
  assert.deepEqual(log, both);
});

test('a heavy request waits while a solo claim exists, and a solo request waits for a heavy one', () => {
  const first = harness();
  first.claim('host-heavy', solo());
  waited(() => first.leases.acquire('host-heavy', () => {}, heavy()));
  const second = harness();
  second.claim('host-heavy', heavy());
  waited(() => second.leases.acquire('host-heavy', () => {}, solo('benchmark')));
});

test('an orphan in either pool refuses a solo request with 75 and names it', () => {
  for (const [pool, demand] of [['gpu', null], ['host-heavy', heavy()]]) {
    const { leases, claim } = harness({ alive: false });
    claim(pool, demand);
    assert.throws(() => leases.acquire('host-heavy', assert.fail, solo()),
      error => error.exitCode === 75 && /orphaned claim/.test(error.message), pool);
  }
});

test('nesting: covered reuse inside a solo claim, no upgrade from heavy, never waiting on its own parent', () => {
  const inSolo = harness();
  inSolo.within.add(inSolo.claim('host-heavy', solo('exclusive', 4)));
  assert.deepEqual(inSolo.leases.acquire('host-heavy', assert.fail, heavy(2)), { nested: true });
  assert.deepEqual(inSolo.leases.acquire('host-heavy', assert.fail, solo('benchmark', 4)), { nested: true });
  assert.throws(() => inSolo.leases.acquire('host-heavy', assert.fail, heavy(5)), error => error.exitCode === 64 && /enclosing claim/.test(error.message));
  assert.throws(() => inSolo.leases.acquire('gpu', assert.fail, null),
    error => error.exitCode === 64 && /would wait for its own enclosing claim/.test(error.message));

  const inHeavy = harness();
  inHeavy.within.add(inHeavy.claim('host-heavy', heavy(4)));
  assert.throws(() => inHeavy.leases.acquire('host-heavy', assert.fail, solo('exclusive', 2)),
    error => error.exitCode === 64 && /cannot become/.test(error.message));
  assert.deepEqual(inHeavy.leases.acquire('host-heavy', assert.fail, heavy(2)), { nested: true });

  const inGpu = harness();
  inGpu.within.add(inGpu.claim('gpu', null));
  assert.throws(() => inGpu.leases.acquire('host-heavy', assert.fail, solo()),
    error => error.exitCode === 64 && /would wait for its own enclosing claim/.test(error.message));
  assert.deepEqual(inGpu.leases.acquire('gpu', assert.fail, null), { nested: true });
  assert.ok(inGpu.leases.acquire('host-heavy', assert.fail, heavy(1)).id, 'a heavy job inside a gpu job does not wait on it');
});

// A holds every core in host-heavy, B holds gpu. Were A's child to wait for gpu and B's
// child for host-heavy, each parent would wait on its child and neither could drain.
test('a job inside one pool never waits for the other: a busy pool refuses 75 with no watch or claim, a free one grants', () => {
  for (const [inside, resource, demand] of [['host-heavy', 'gpu', null], ['gpu', 'host-heavy', heavy(1)]]) {
    const { dir, leases, log, within, claim } = harness();
    const ids = { 'host-heavy': claim('host-heavy', heavy(host.cores)), gpu: claim('gpu', null) };
    within.add(ids[inside]);
    const receipts = () => ['host-heavy', 'gpu'].map(pool => readdirSync(join(dir, pool)).sort()
      .map(name => `${name}:${readFileSync(join(dir, pool, name), 'utf8')}`));
    const before = receipts();
    assert.throws(() => leases.acquire(resource, assert.fail, demand),
      error => error.exitCode === 75 && /never waits for another/.test(error.message) && /Release the outer lease/.test(error.message), inside);
    assert.deepEqual(log, ['lock', 'unlock'], `${inside}: a watch was armed`);
    assert.deepEqual(receipts(), before, `${inside}: a claim was written`);
  }
  const free = harness();
  free.within.add(free.claim('host-heavy', heavy(2)));
  assert.ok(free.leases.acquire('gpu', assert.fail, null).id, 'a free gpu is granted to a job inside host-heavy');
});

test("status reports each claim's class and demand and writes nothing", () => {
  const { dir, leases, claim } = harness();
  claim('host-heavy', solo('benchmark', 3));
  claim('gpu', null);
  const files = () => ['host-heavy', 'gpu'].flatMap(pool => readdirSync(join(dir, pool)).map(name => readFileSync(join(dir, pool, name), 'utf8')));
  const before = files();
  assert.deepEqual(leases.status('host-heavy').claims.map(c => c.demand), [solo('benchmark', 3)]);
  assert.deepEqual(leases.status('gpu').claims.map(c => c.demand), [null]);
  assert.deepEqual(files(), before);
});

test('admission, status, release and drain in both pools all take the one mutex', () => {
  const { leases, mutexes, claim } = harness({ alive: false });
  const orphan = claim('gpu', null);
  leases.list();
  leases.release('gpu', () => {}, orphan);
  const { id, job } = leases.acquire('gpu', assert.fail, null);
  leases.drain('gpu', id, job);
  leases.acquire('host-heavy', assert.fail, heavy());
  assert.equal(mutexes.size, 1, [...mutexes].join(', '));
});

test('arming the second watch or the callback failing leaves no watch open', () => {
  const { dir, leases, log, native, claim } = harness();
  claim('gpu', null);
  const watch = native.watch;
  native.watch = folder => { if (basename(folder) === 'gpu') throw new Error('arm'); return watch(folder); };
  assert.throws(() => leases.acquire('host-heavy', assert.fail, solo()), /arm/);
  assert.deepEqual(log, ['lock', 'watch host-heavy', 'unwatch host-heavy', 'unlock', 'lock', 'unlock']);
  assert.deepEqual(readdirSync(join(dir, 'pending')), [], 'the queue marker outlived a failed arm');
  native.watch = watch;
  log.length = 0;
  assert.throws(() => leases.acquire('host-heavy', () => { throw new Error('callback'); }, solo()), /callback/);
  assert.deepEqual(log, requeued);
  assert.deepEqual(readdirSync(join(dir, 'pending')), [], 'the queue marker outlived a failed callback');
});

const module = new URL('../lib/heavy-lease.mjs', import.meta.url).href;
const jobScript = `import { HeavyLease } from '${module}';
  const [dir, resource, label, demand, port] = process.argv.slice(1);
  const work = "const s=require('net').connect(" + port + ",'127.0.0.1');s.write(process.argv[1]);s.on('data',()=>s.end())";
  process.exitCode = await new HeavyLease(dir).run(resource, [process.execPath, '-e', work, label],
    () => console.log('waiting'), JSON.parse(demand));`;

async function until(t, ready, ended = () => null) {
  while (!ready()) {
    if (ended()) throw new Error(ended());
    if (t.signal.aborted) throw new Error('the test ended before the condition held');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

test('a solo job waits for a heavy and a gpu job to drain, stops neither, then holds both pools', { skip: process.platform !== 'win32' && 'Windows Job Objects only', timeout: 60000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'lease-solo-'));
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const sockets = new Map(), jobs = new Map();
  server.on('connection', socket => socket.once('data', label => sockets.set(String(label), socket)));
  t.after(() => { for (const socket of sockets.values()) socket.destroy(); });
  const job = (label, resource, demand) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', jobScript, dir, resource, label, JSON.stringify(demand),
      String(server.address().port)], { env: sealedDaemonEnv(), stdio: ['ignore', 'pipe', 'inherit'] });
    t.after(() => child.kill());
    const lines = [];
    child.stdout.on('data', chunk => lines.push(...String(chunk).trim().split(/\r?\n/)));
    jobs.set(label, child);
    return { waits: () => lines.filter(line => line === 'waiting').length, end: once(child, 'exit').then(([code]) => code) };
  };
  // A job that ends before its command connects never will: say so, with its exit code, and not after the time limit.
  const ended = label => { const { exitCode, signalCode } = jobs.get(label); return exitCode === null && signalCode === null ? null : `job ${label} ended (${exitCode ?? signalCode}) before its command connected`; };
  const connected = async label => { await until(t, () => sockets.has(label), () => ended(label)); return sockets.get(label); };
  const finish = async (label, running) => { (await connected(label)).write('go'); assert.equal(await running.end, 0, label); };

  const h = job('h', 'host-heavy', heavy(1)), g = job('g', 'gpu', null);
  await Promise.all([connected('h'), connected('g')]);
  const s = job('s', 'host-heavy', solo('exclusive', 1));
  await until(t, () => s.waits() >= 1);
  await finish('h', h);
  await until(t, () => s.waits() >= 2);
  assert.ok(!sockets.has('s'), 'the solo job started while the gpu job still ran');
  await finish('g', g);
  await connected('s');
  const h2 = job('h2', 'host-heavy', heavy(1)), g2 = job('g2', 'gpu', null);
  await until(t, () => h2.waits() >= 1 && g2.waits() >= 1);
  assert.ok(!sockets.has('h2') && !sockets.has('g2'), 'a job started alongside the solo job');
  await finish('s', s);
  await Promise.all([finish('h2', h2), finish('g2', g2)]);
  const leases = new HeavyLease(dir);
  assert.deepEqual([leases.status('host-heavy').state, leases.status('gpu').state], ['free', 'free']);
});
