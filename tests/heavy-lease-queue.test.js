import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { createServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import { HeavyLease, leaseChecks } from '../lib/heavy-lease.mjs';
import { LeaseQueue, ahead } from '../lib/lease-queue.mjs';
import { sealedDaemonEnv } from './_sealed-daemon-env.mjs';

// A queued benchmark or exclusive job holds back every later heavy and gpu job. MiB throughout.
const host = { cores: 16, totalPhysical: 98304, availablePhysical: 65536, commitLimit: 147456, availableCommit: 147456 };
const boot = '1'.repeat(32);
const heavy = (cores = 1) => ({ class: 'heavy', cores, memory: 1 });
const solo = (kind = 'exclusive') => ({ class: kind, cores: 1, memory: 1 });

// A scripted host. Each PID is live unless set dead or unknown (cannot be checked). A wait
// returns as a change notification would, when a watched folder's names changed since it
// was armed or a waited process is gone; otherwise it would never return, so it throws.
function harness() {
  const log = [];
  const states = new Map();
  const within = new Set();
  const jobs = { created: 0, closed: 0 };
  const names = folder => existsSync(folder) ? readdirSync(folder).sort().join('|') : null;
  const native = {
    boot, capacity: () => host, close: handle => { if (handle === 'job') jobs.closed++; }, members: () => [], require: value => value, pids: () => [],
    locked: (_, action) => { log.push('lock'); try { return action(); } finally { log.push('unlock'); } },
    process: (pid, check) => {
      const state = pid === process.pid ? 'live' : states.get(pid) ?? 'live';
      if (state === 'unknown') throw new Error('access denied');
      return state === 'live' ? check({ pid, started: '9' }) : null;
    },
    job: name => name, contains: job => [...within].some(id => job.endsWith(id)), createJob: () => { jobs.created++; return 'job'; },
    watch: folder => { if (!existsSync(folder)) throw new Error('watch on a missing folder'); log.push(`watch ${basename(folder)}`); return { folder, seen: names(folder) }; },
    unwatch: handle => log.push(`unwatch ${basename(handle.folder)}`),
    waitAny: (holders, watches) => {
      log.push(`wait ${holders.map(holder => holder.pid).join(',')}`);
      // A real wait on a gone process returns at once; a waiter that keeps choosing one would spin.
      if (log.filter(line => line.startsWith('wait ')).length > 20) throw new Error('the waiter spun');
      if (watches.some(watch => names(watch.folder) !== watch.seen) || holders.some(holder => states.get(holder.pid) === 'dead')) return;
      throw Object.assign(new Error('the wait would never return'), { holders, watches });
    },
  };
  const dir = mkdtempSync(join(tmpdir(), 'lease-queue-'));
  const leases = new HeavyLease(dir, native);
  const claim = (resource, demand, pid = 900) => {
    const id = randomUUID();
    leases.save(resource, { id, monitor: { pid, started: '9' }, launcher: null, members: [], demand });
    return id;
  };
  const marker = (pid, seq, demand = solo()) => {
    const id = randomUUID();
    leases.save('pending', { id, waiter: { pid, started: '9' }, demand, seq });
    return id;
  };
  const files = pool => existsSync(join(dir, pool)) ? readdirSync(join(dir, pool)).sort() : [];
  const bytes = () => ['host-heavy', 'gpu', 'pending'].map(pool => files(pool).map(name => readFileSync(join(dir, pool, name), 'utf8')));
  return { dir, leases, log, states, within, jobs, claim, marker, files, bytes };
}

const all = ['watch host-heavy', 'watch gpu', 'watch pending'];
const closed = ['unwatch host-heavy', 'unwatch gpu', 'unwatch pending'];

test('only markers queued earlier are ahead of a queued solo job; every one is ahead of anything else', () => {
  const rows = [{ id: 'a', seq: 1 }, { id: 'b', seq: 2 }, { id: 'c', seq: 3 }];
  assert.deepEqual(ahead(rows, rows[1]).map(row => row.id), ['a']);
  assert.deepEqual(ahead(rows, undefined).map(row => row.id), ['a', 'b', 'c']);
});

test('a new marker goes behind every marker read, by this process, whatever gaps the queue has', () => {
  const saved = [];
  const queue = new LeaseQueue({ os: { process: (pid, check) => check({ pid, started: '9', name: 'node.exe' }) },
    save: (pool, row) => saved.push([pool, row]) });
  assert.equal(queue.publish([], solo()).seq, 1);
  const marker = queue.publish([{ seq: 4 }, { seq: 1 }], solo('benchmark'));
  assert.equal(marker.seq, 5);
  assert.deepEqual(marker.waiter, { pid: process.pid, started: '9' });
  assert.deepEqual(saved.map(([pool, row]) => [pool, row.id]), [['pending', saved[0][1].id], ['pending', marker.id]]);
});

test('a heavy or gpu job waits behind a queued solo job though it has room, on that job, watching all three folders', () => {
  for (const [resource, demand] of [['host-heavy', heavy()], ['gpu', null]]) {
    const { leases, log, marker } = harness();
    marker(501, 1);
    assert.throws(() => leases.acquire(resource, () => log.push('waiting'), demand), /never return/, resource);
    assert.deepEqual(log, ['lock', ...all, 'unlock', 'waiting', 'wait 501', ...closed], resource);
  }
});

test('two queued solo jobs go in order: the later queues behind, then runs once the first is gone', () => {
  const { leases, log, states, marker, files, dir } = harness();
  const first = marker(502, 1);
  let place;
  const granted = leases.acquire('host-heavy', () => {
    const [mine] = files('pending').filter(name => name !== `${first}.json`);
    place = JSON.parse(readFileSync(join(dir, 'pending', mine), 'utf8'));
    states.set(502, 'dead');
  }, solo('benchmark'));
  assert.equal(place.seq, 2, 'the later job did not queue behind the first');
  assert.equal(place.waiter.pid, process.pid);
  assert.ok(granted.id);
  assert.deepEqual(files('pending'), [], 'a marker outlived its grant or its dead waiter');
  assert.deepEqual(files('host-heavy'), [`${granted.id}.json`]);
  assert.equal(log.filter(line => line === 'lock').length, 2, 'the grant did not take its marker back in the same locked step');
});

test('a grant whose marker cannot be removed leaves no claim and no Job behind, and a later request is granted', () => {
  const { leases, jobs, claim, files } = harness();
  const holder = claim('host-heavy', heavy());
  const remove = leases.queue.remove.bind(leases.queue);
  let failures = 0;
  leases.queue.remove = id => {
    if (!failures++) throw Object.assign(new Error('EPERM: operation not permitted, unlink'), { code: 'EPERM' });
    return remove(id);
  };
  assert.throws(() => leases.acquire('host-heavy', () => leases.drop('host-heavy', holder), solo()), /EPERM/);
  assert.deepEqual(files('host-heavy'), [], 'an exclusive claim was written that nobody returns');
  assert.deepEqual(files('pending'), [], 'the marker survived the retry in finally');
  assert.deepEqual(jobs, { created: 0, closed: 0 });
  const granted = leases.acquire('host-heavy', assert.fail, solo());
  assert.deepEqual(files('host-heavy'), [`${granted.id}.json`]);
  assert.deepEqual(jobs, { created: 1, closed: 0 });
});

test("a queued solo job whose own marker vanished refuses 75 rather than guess its place", () => {
  const { leases, marker, dir } = harness();
  const first = marker(512, 1);
  assert.throws(() => leases.acquire('host-heavy', () => {
    for (const name of readdirSync(join(dir, 'pending'))) if (name !== `${first}.json`) leases.queue.remove(name.slice(0, -5));
  }, solo()), error => error.exitCode === 75 && /place in the solo queue is gone/.test(error.message));
});

test('a queued solo job does not pass an earlier one even when both pools are empty', () => {
  const { leases, log, marker, files, dir } = harness();
  marker(503, 1);
  // The first wake is an unrelated name in the folder; on its second turn this job holds its own marker.
  let turns = 0;
  const wake = () => { if (!turns++) writeFileSync(join(dir, 'pending', 'unrelated.tmp'), ''); };
  assert.throws(() => leases.acquire('host-heavy', wake, solo()), /never return/);
  assert.equal(log.filter(line => line === 'wait 503').length, 2, 'it did not wait for the earlier job on its second turn');
  assert.deepEqual(files('host-heavy'), []);
  assert.deepEqual(files('pending').filter(name => name.endsWith('.json')).length, 1, 'a job that gave up left its marker');
});

test('the queue head leaving between the check and the wait still wakes a waiter', () => {
  const { leases, log, marker } = harness();
  const head = marker(504, 1);
  // The head's waiter stays alive: only the pending folder's watch can wake this job.
  const granted = leases.acquire('host-heavy', () => leases.queue.remove(head), heavy());
  assert.ok(granted.id);
  assert.ok(log.includes('wait 504'));
});

test("a marker whose waiter is gone, or from an earlier boot, is removed; an interrupted write's .tmp is no marker", () => {
  const { leases, states, marker, files, dir } = harness();
  marker(505, 1);
  states.set(505, 'dead');
  const old = randomUUID();
  writeFileSync(join(dir, 'pending', `${old}.json`), JSON.stringify({ id: old, resource: 'pending', boot: '2'.repeat(32),
    waiter: { pid: 506, started: '9' }, demand: solo(), seq: 1 }));
  const tmp = `${randomUUID()}.json.${randomUUID()}.tmp`;
  writeFileSync(join(dir, 'pending', tmp), '{"partial');
  assert.ok(leases.acquire('host-heavy', assert.fail, heavy()).id);
  assert.deepEqual(files('pending'), [tmp]);
});

test('an unverifiable waiter blocks everything behind it, is neither waited for nor removed, and doctor names it', () => {
  const { leases, log, states, marker, bytes, files } = harness();
  const stuck = marker(507, 1);
  states.set(507, 'unknown');
  const before = bytes();
  for (const [resource, demand] of [['host-heavy', heavy()], ['gpu', null], ['host-heavy', solo()]]) {
    log.length = 0;
    assert.throws(() => leases.acquire(resource, assert.fail, demand),
      error => error.exitCode === 75 && /cannot be verified/.test(error.message) && /lease status/.test(error.message), resource);
    assert.ok(!log.some(line => line.startsWith('watch') || line.startsWith('wait')), `${resource} armed or waited`);
  }
  assert.deepEqual(bytes(), before);
  assert.deepEqual(files('pending'), [`${stuck}.json`]);
  const queue = leases.list().at(-1);
  assert.deepEqual([queue.resource, queue.state, queue.markers[0].state], ['pending', 'queued', 'unknown']);
  const [row] = leaseChecks(leases);
  assert.equal(row.state, 'unanswered');
  assert.match(row.detail, new RegExp(`marker ${stuck} \\(pid 507\\) cannot be verified`));
});

test('nested work: covered reuse passes a queued solo job, a new claim in the other pool is refused 75, and is granted with no queue', () => {
  const { leases, log, within, claim, marker, bytes } = harness();
  within.add(claim('host-heavy', heavy(4)));
  const queued = marker(508, 1);
  assert.deepEqual(leases.acquire('host-heavy', assert.fail, heavy(2)), { nested: true });
  const before = bytes();
  log.length = 0;
  assert.throws(() => leases.acquire('gpu', assert.fail, null),
    error => error.exitCode === 75 && /never waits for another/.test(error.message) && /queued ahead/.test(error.message));
  assert.deepEqual(log, ['lock', 'unlock']);
  assert.deepEqual(bytes(), before, 'the refusal wrote or removed a receipt or marker');
  leases.queue.remove(queued);
  assert.ok(leases.acquire('gpu', assert.fail, null).id, 'a fitting cross-pool child was refused with no queue');
});

test('a queued solo job that gives up takes its marker back', () => {
  const { leases, marker, files } = harness();
  const first = marker(509, 1);
  assert.throws(() => leases.acquire('host-heavy', () => { throw new Error('interrupted'); }, solo()), /interrupted/);
  assert.deepEqual(files('pending'), [`${first}.json`]);
});

test('status reads the queue in order, dead markers included, and changes nothing', () => {
  const { leases, states, marker, bytes } = harness();
  const later = marker(510, 2, solo('benchmark'));
  const earlier = marker(511, 1);
  states.set(511, 'dead');
  const before = bytes();
  const queue = leases.list().at(-1);
  assert.deepEqual(queue.markers.map(row => [row.id, row.seq, row.state, row.demand.class]),
    [[earlier, 1, 'dead', 'exclusive'], [later, 2, 'live', 'benchmark']]);
  assert.deepEqual(bytes(), before);
});

const module = new URL('../lib/heavy-lease.mjs', import.meta.url).href;
const jobScript = `import { HeavyLease } from '${module}';
  const [dir, resource, label, demand, port] = process.argv.slice(1);
  const work = "const s=require('net').connect(" + port + ",'127.0.0.1');s.write(process.argv[1]);s.on('data',()=>s.end())";
  process.exitCode = await new HeavyLease(dir).run(resource, [process.execPath, '-e', work, label],
    () => console.log('waiting'), JSON.parse(demand));`;

async function until(t, ready) {
  while (!ready()) {
    if (t.signal.aborted) throw new Error('the test ended before the condition held');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

test('real jobs: queued solo jobs run in order ahead of a later heavy job, and a killed one stops holding anyone back',
  { skip: process.platform !== 'win32' && 'Windows Job Objects only', timeout: 60000 }, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'lease-queue-'));
    const server = createServer();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    const sockets = new Map();
    server.on('connection', socket => socket.once('data', label => sockets.set(String(label), socket)));
    t.after(() => { for (const socket of sockets.values()) socket.destroy(); });
    const job = (label, resource, demand) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', jobScript, dir, resource, label, JSON.stringify(demand),
        String(server.address().port)], { env: sealedDaemonEnv(), stdio: ['ignore', 'pipe', 'inherit'] });
      t.after(() => child.kill());
      // Counted, not kept: a job that spun instead of waiting would flood this pipe.
      let waits = 0;
      child.stdout.on('data', chunk => { waits += String(chunk).split('waiting').length - 1; });
      const running = { child, waits: () => waits, end: once(child, 'exit').then(([code]) => code) };
      everyone.push([label, running]);
      return running;
    };
    const everyone = [];
    const connected = async label => { await until(t, () => sockets.has(label)); return sockets.get(label); };
    const finish = async (label, running) => { (await connected(label)).write('go'); assert.equal(await running.end, 0, label); };
    const started = (...labels) => labels.filter(label => sockets.has(label));

    const h = job('h', 'host-heavy', heavy(1));
    await connected('h');
    const s1 = job('s1', 'host-heavy', solo('exclusive'));
    await until(t, () => s1.waits() >= 1);
    const s2 = job('s2', 'host-heavy', solo('benchmark'));
    await until(t, () => s2.waits() >= 1);
    const h2 = job('h2', 'host-heavy', heavy(1));
    await until(t, () => h2.waits() >= 1);
    assert.deepEqual(started('s1', 's2', 'h2'), [], 'a job passed the queue or the running heavy job');
    await finish('h', h);
    await connected('s1');
    assert.deepEqual(started('s2', 'h2'), []);
    await finish('s1', s1);
    await connected('s2');
    assert.deepEqual(started('h2'), []);
    await finish('s2', s2);
    await finish('h2', h2);

    const h3 = job('h3', 'host-heavy', heavy(1));
    await connected('h3');
    const s3 = job('s3', 'host-heavy', solo('exclusive'));
    await until(t, () => s3.waits() >= 1);
    const h4 = job('h4', 'host-heavy', heavy(1));
    await until(t, () => h4.waits() >= 1);
    s3.child.kill();
    await s3.end;
    await connected('h4');
    await Promise.all([finish('h3', h3), finish('h4', h4)]);
    const leases = new HeavyLease(dir);
    assert.deepEqual(leases.list().map(row => row.state), ['free', 'free', 'free']);
    for (const [label, running] of everyone) assert.ok(running.waits() <= 10, `${label} woke ${running.waits()} times`);
  });
