// Class `long` of the lease (#124): a run of hours that keeps no job waiting and is held back exactly while a benchmark runs.
//
// The bugs this catches: a benchmark that waits for hours, or is timed beside 30 busy processes; a run that stays held
// back after a benchmark was killed; a failed cap that ends the run or stops a benchmark. Processes and Job Objects are
// real in the tests marked Windows only, each with a lease directory of its own.
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { HeavyLease } from '../lib/heavy-lease.mjs';
import { admission } from '../lib/lease-room.mjs';
import { CAP, JOB_VARIABLE, LongRuns, fromReceipt, isLong, toReceipt } from '../lib/long-runs.mjs';
import { sealedDaemonEnv } from './_sealed-daemon-env.mjs';

const windows = { skip: process.platform !== 'win32' && 'Windows Job Objects only', timeout: 60000 };
const moduleUrl = new URL('../lib/heavy-lease.mjs', import.meta.url).href;
const pool = 'host-heavy', gib = 1024;
const long = { class: 'long', cores: 0, memory: 1 }, benchmark = { class: 'benchmark', cores: 1, memory: 1 };
const scratch = () => mkdtempSync(join(tmpdir(), 'lease-long-'));
const receipts = dir => existsSync(join(dir, pool)) ? readdirSync(join(dir, pool)).filter(name => name.endsWith('.json')) : [];

// ---- With a stand-in for Windows: every process in it lives until `end`, and `caps` is what the Jobs were told.
function standIn({ available = 64 * gib, used = { physical: 0, commit: 0 } } = {}) {
  const dir = scratch(), caps = new Map(), ended = new Set();
  const native = {
    boot: '1'.repeat(32), caps, locked: (_, action) => action(), createJob: (_, name) => ({ name }), require: value => value,
    job: name => ({ name }), close: () => {}, contains: () => false, members: () => [], pids: () => [], usage: () => used,
    process: (pid, inspect) => ended.has(pid) ? null : inspect({ pid, started: String(pid + 1), name: 'x' }),
    capacity: () => ({ cores: 8, totalPhysical: 64 * gib, availablePhysical: available, commitLimit: 96 * gib, availableCommit: available }),
    cap: (name, rate) => caps.set(name, rate), capped: ({ name }) => caps.get(name) > 0,
    watch: () => ({}), unwatch: () => {}, waitAny: () => { throw new Error('waits'); },
  };
  const leases = new HeavyLease(dir, native), warnings = [];
  leases.long = new LongRuns(leases, message => warnings.push(message));
  const claim = (resource, demand, pid) => {
    const id = randomUUID();
    leases.save(resource, { id, monitor: { pid, started: String(pid + 1) }, launcher: null, members: [], demand });
    return id;
  };
  const ask = (resource, demand) => leases.acquire(resource, () => {}, demand);
  return { dir, native, leases, warnings, claim, ask, rate: id => caps.get(`${leases.prefix}-${id}`), end: pid => ended.add(pid) };
}

test('a long run keeps no job of any class waiting, and none keeps it waiting', () => {
  for (const [resource, demand] of [[pool, benchmark], [pool, { ...benchmark, class: 'exclusive' }], [pool, { ...benchmark, class: 'heavy', cores: 8 }],
    [pool, long], ['gpu', null]]) {
    const beside = standIn();
    beside.claim(pool, long, 70);
    assert.ok(beside.ask(resource, demand).id, `${demand?.class ?? 'gpu'} beside a long run`);
    const after = standIn();
    after.claim(resource, demand, 70);
    assert.ok(after.ask(pool, long).id, `a long run beside ${demand?.class ?? 'gpu'}`);
  }
});

test('a solo job that waits for its turn holds back new heavy jobs, but no long run', () => {
  const { leases, claim, ask } = standIn();
  claim(pool, { class: 'heavy', cores: 1, memory: 1 }, 70);
  leases.save('pending', { id: randomUUID(), waiter: { pid: 71, started: '72' }, demand: { ...benchmark, class: 'exclusive' }, seq: 1 });
  assert.throws(() => ask(pool, { class: 'heavy', cores: 1, memory: 1 }), /waits/);
  assert.ok(ask(pool, long).id);
});

test('memory is what a long run waits for, and what its reservation keeps from others until it is used', () => {
  const full = standIn({ available: 8 * gib });
  full.claim(pool, { ...long, memory: 6 * gib }, 70);
  assert.throws(() => full.ask(pool, { ...long, memory: 4 * gib }), /waits/, 'two long runs promised the same memory');
  // Counted twice, once as used and once as reserved, a run of hours would keep others out for hours.
  const using = standIn({ available: 8 * gib, used: { physical: 5 * gib, commit: 5 * gib } });
  using.claim(pool, { ...long, memory: 6 * gib }, 70);
  assert.ok(using.ask(pool, { ...benchmark, memory: 6 * gib }).id);
  assert.throws(() => using.ask(pool, { ...long, memory: 8 * gib }), /waits/);
});

test('what a job uses beyond its reservation gives nobody room', () => {
  const host = { cores: 8, totalPhysical: 100, availablePhysical: 20, commitLimit: 100, availableCommit: 20 };
  const verdict = used => admission({ cores: 1, memory: 15 }, host, [{ cores: 0, memory: 10, used }]).verdict;
  assert.equal(verdict(undefined), 'blocked');
  assert.equal(verdict({ physical: 5, commit: 4 }), 'blocked');
  assert.equal(verdict({ physical: 5, commit: 5 }), 'admit');
  assert.equal(admission({ cores: 1, memory: 21 }, host, [{ cores: 0, memory: 10, used: { physical: 50, commit: 50 } }]).verdict, 'blocked');
});

test('only a benchmark holds a long run back: at its admission, not while it waits, and until its claim goes', () => {
  const { leases, claim, ask, rate } = standIn();
  const run = claim(pool, long, 70), heavy = claim(pool, { class: 'heavy', cores: 1, memory: 1 }, 71);
  assert.throws(() => ask(pool, benchmark), /waits/);
  assert.ok(!rate(run), 'held back for a benchmark that has not started');
  leases.drop(pool, heavy);
  ask(pool, { ...benchmark, class: 'exclusive' });
  assert.ok(!rate(run), 'held back for an exclusive job');
  for (const row of leases.claims(pool)) if (row.demand.class === 'exclusive') leases.drop(pool, row.id);
  const { id } = ask(pool, benchmark);
  assert.equal(rate(run), CAP);
  assert.equal(leases.status(pool).claims.find(row => row.id === run).heldBack, true);
  leases.drop(pool, id);
  assert.equal(rate(run), 0);
  assert.equal(leases.status(pool).claims.find(row => row.id === run).heldBack, false);
});

test('a long run that starts while a benchmark runs is held back before its command can start', () => {
  const { claim, ask, rate } = standIn();
  claim(pool, benchmark, 70);
  assert.equal(rate(ask(pool, long).id), CAP);
});

test('a benchmark none of whose processes lives holds nothing back; one that cannot be checked still does', () => {
  const { native, leases, claim, rate, end } = standIn();
  const run = claim(pool, long, 70);
  claim(pool, benchmark, 71);
  leases.long.settle();
  assert.equal(rate(run), CAP);
  const process = native.process;
  native.process = (pid, inspect) => { if (pid === 71) throw new Error('inaccessible'); return process(pid, inspect); };
  leases.long.settle();
  assert.equal(rate(run), CAP);
  native.process = process; end(71);
  leases.long.settle();
  assert.equal(rate(run), 0);
});

test('a cap that fails is said, and stops neither the benchmark nor another run from being held back', () => {
  const { native, leases, warnings, claim, ask, rate } = standIn();
  const first = claim(pool, long, 70), second = claim(pool, long, 71), cap = native.cap;
  native.cap = (name, value) => { if (name.endsWith(first)) throw new Error('Windows 5'); cap(name, value); };
  native.capped = () => { throw new Error('Windows 5'); };
  const { id } = ask(pool, benchmark);
  assert.ok(id);
  assert.equal(rate(second), CAP);
  assert.deepEqual(warnings.map(text => [text.includes(first), /could not be held back.*Windows 5/.test(text)]), [[true, true]]);
  assert.equal(leases.status(pool).claims.find(row => row.id === first).heldBack, null, 'unknown was shown as an answer');
  leases.drop(pool, id);
  assert.match(warnings.at(-1), /still held back/);
  assert.equal(rate(second), 0);
});

test('a gpu job inside a long run is refused while that run is held back, and takes its turn otherwise', t => {
  const { native, leases, claim, ask } = standIn(), id = claim(pool, long, 70);
  process.env[JOB_VARIABLE] = `${leases.prefix}-${id}`;
  t.after(() => { delete process.env[JOB_VARIABLE]; });
  native.contains = () => true;
  native.cap(`${leases.prefix}-${id}`, CAP);
  assert.throws(() => ask('gpu', null), error => error.exitCode === 75 && error.message.includes(id) && /holds back now/.test(error.message));
  native.cap(`${leases.prefix}-${id}`, 0);
  assert.ok(ask('gpu', null).id);
});

test('the claim of a long run stays while its launcher or the step below lives, though its Job is still empty', () => {
  const { leases, end } = standIn(), id = randomUUID(), who = pid => ({ pid, started: String(pid + 1) });
  leases.save(pool, { id, monitor: who(70), launcher: who(71), members: [who(72)], demand: long });
  end(70);
  assert.equal(leases.snapshot(pool, id, {}, true).pid, 71);
  end(71);
  assert.equal(leases.snapshot(pool, id, {}, true).pid, 72);
  end(72);
  assert.equal(leases.snapshot(pool, id, {}, true), undefined);
  assert.deepEqual(leases.claims(pool), []);
});

test('an aify-env that does not know the class reads a long claim as a heavy job of one core', () => {
  const { dir, claim, leases } = standIn();
  const id = claim(pool, { ...long, memory: 7 }, 70);
  const receipt = JSON.parse(readFileSync(join(dir, pool, `${id}.json`), 'utf8'));
  assert.deepEqual(receipt.demand, { class: 'heavy', cores: 1, memory: 7 });
  assert.deepEqual(leases.claims(pool)[0].demand, { class: 'long', cores: 0, memory: 7 });
  const row = { id, resource: pool, demand: { ...long } };
  assert.ok(isLong(fromReceipt(toReceipt(row)).demand));
  for (const bad of [{ ...receipt, long: 'yes' }, { ...receipt, demand: benchmark }, { ...receipt, resource: 'gpu' }]) {
    writeFileSync(join(dir, pool, `${id}.json`), JSON.stringify(bad));
    assert.throws(() => leases.claims(pool), /invalid lease record/);
  }
});

// ---- With real processes.
const until = async (what, look) => {
  for (const end = Date.now() + 20000; Date.now() < end; await delay(50)) { const seen = look(); if (seen) return seen; }
  assert.fail(`not seen in 20 s: ${what}`);
};

/** `aify-env lease run` in `dir`. Its command says what it is told to on stdout, and ends when `file` exists. */
function lease(dir, demand, command, { bareDrop = false } = {}) {
  const script = `import { HeavyLease } from '${moduleUrl}'; import { unlinkSync } from 'node:fs'; const [dir, ...cmd] = process.argv.slice(1);
    const leases = new HeavyLease(dir); ${bareDrop ? 'leases.long.settle = () => [];' : ''}
    try { process.exitCode = await leases.run('${pool}', cmd, () => console.log('waiting'), ${JSON.stringify(demand)}); }
    catch (error) { console.error(error.message); process.exitCode = error.exitCode ?? 1; }`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, dir, process.execPath, '--input-type=module', '-e', command],
    { env: sealedDaemonEnv(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const said = { out: '', err: '' };
  child.stdout.on('data', data => { said.out += data; });
  child.stderr.on('data', data => { said.err += data; });
  return { child, said, end: once(child, 'close').then(([code]) => code) };
}
// A test that fails still ends what it started: every command stops at its file, and by itself after a minute.
const files = new Set();
afterEach(() => { for (const file of files) writeFileSync(file, ''); files.clear(); });
const waitFor = file => `import { existsSync } from 'node:fs'; import os from 'node:os'; console.log('up ' + process.pid + ' ' + os.getPriority());
  const t = setInterval(() => { if (existsSync(${JSON.stringify(file)})) { clearInterval(t); process.exitCode = 7; } }, 50); setTimeout(() => process.exit(8), 60000).unref();`;
const job = (dir, demand, name, options) => {
  const file = join(dir, `${name}.end`);
  files.add(file);
  const run = lease(dir, demand, waitFor(file), options);
  return { ...run, up: () => until(`${name} is up`, () => /up (\d+) (-?\d+)/.exec(run.said.out)), finish: () => { writeFileSync(file, ''); return run.end; } };
};
const heldBack = (leases) => leases.status(pool).claims.find(claim => isLong(claim.demand))?.heldBack;

test('beside a real long run a benchmark starts at once and holds it back, and the run goes on to its own exit code', windows, async () => {
  const dir = scratch(), leases = new HeavyLease(dir), run = job(dir, long, 'run');
  const [, pid, priority] = await run.up();
  assert.equal(Number(priority), 10, 'not below normal priority');
  assert.equal(heldBack(leases), false);
  const [claim] = leases.claims(pool);
  assert.ok(leases.status(pool).members.some(member => member.pid === Number(pid)));
  const inJob = leases.os.job(`${leases.prefix}-${claim.id}`);
  assert.ok(!leases.os.members(inJob).some(member => member.pid === claim.launcher.pid), 'the launcher takes the lock, and could be held back');
  leases.os.close(inJob);

  const first = job(dir, benchmark, 'first'), second = job(dir, benchmark, 'second');
  const [front, back] = await Promise.race([first.up().then(() => [first, second]), second.up().then(() => [second, first])]);
  assert.equal(heldBack(leases), true);
  await until('the other benchmark waits', () => back.said.out.includes('waiting'));
  assert.equal(await front.finish(), 7);
  await back.up();
  assert.equal(heldBack(leases), true, 'let go on while a benchmark still ran');
  assert.equal(await back.finish(), 7);
  assert.equal(heldBack(leases), false);
  assert.equal(await run.finish(), 7);
  assert.equal(run.said.out.includes('waiting'), false);
  assert.deepEqual(receipts(dir), []);
});

test('a benchmark whose whole tree is stopped lets the run go on; one that lost only its monitor does not', windows, async () => {
  const dir = scratch(), leases = new HeavyLease(dir), run = job(dir, long, 'run');
  await run.up();
  const widowed = job(dir, benchmark, 'widowed');
  await widowed.up();
  const stopped = once(widowed.child, 'exit'); // not its output: the launcher below it still has that
  widowed.child.kill();
  await stopped;
  await delay(500);
  assert.equal(heldBack(leases), true, 'let go on while the benchmark still ran');
  await widowed.finish();
  await until('the run goes on after it', () => heldBack(leases) === false);

  const killed = job(dir, benchmark, 'killed');
  await killed.up();
  assert.equal(heldBack(leases), true);
  spawnSync('taskkill', ['/PID', String(killed.child.pid), '/T', '/F'], { windowsHide: true });
  await until('the run goes on after the stop', () => heldBack(leases) === false);
  assert.equal(await run.finish(), 7);
});

test('a held-back run that lost its monitor and launcher is still let go on, and can be held back again', windows, async () => {
  const dir = scratch(), leases = new HeavyLease(dir), run = job(dir, long, 'run');
  await run.up();
  const first = job(dir, benchmark, 'first');
  await first.up();
  const { launcher } = leases.claims(pool).find(row => isLong(row.demand));
  const stopped = once(run.child, 'exit');
  run.child.kill();
  await stopped;
  process.kill(launcher.pid);
  await until('only the keeper has the Job open', () => !leases.os.process(launcher.pid, current => current.started === launcher.started));
  assert.equal(heldBack(leases), true);
  await first.finish();
  await until('the run goes on', () => heldBack(leases) === false);
  const second = job(dir, benchmark, 'second');
  await second.up();
  assert.equal(heldBack(leases), true);
  await second.finish();
  await run.finish();
  await until('its claim goes', () => receipts(dir).length === 0);
});

test('the keeper lifts the cap when the benchmark was one of an aify-env that knows no long runs', windows, async () => {
  const dir = scratch(), leases = new HeavyLease(dir), run = job(dir, long, 'run');
  await run.up();
  const old = job(dir, benchmark, 'old', { bareDrop: true });
  await old.up();
  await until('the keeper holds the run back', () => heldBack(leases) === true);
  // Its launcher is this version's; take the claim away as an older one would, with nothing but the file.
  const { id } = leases.claims(pool).find(row => row.demand.class === 'benchmark');
  const kept = readFileSync(join(dir, pool, `${id}.json`));
  unlinkSync(join(dir, pool, `${id}.json`));
  await until('the keeper lets it go on', () => heldBack(leases) === false);
  writeFileSync(join(dir, pool, `${id}.json`), kept);
  assert.equal(await old.finish(), 7);
  assert.equal(await run.finish(), 7);
});

test('a job inside a long run is part of it, takes no lock, and cannot become a benchmark', windows, async () => {
  const dir = scratch();
  const inner = demand => `const { HeavyLease } = await import(${JSON.stringify(moduleUrl)}); const leases = new HeavyLease(${JSON.stringify(dir)});
    leases.os.locked = () => { throw new Error('took the lock'); };
    try { process.exitCode = await leases.run('${pool}', [process.execPath, '-e', 'process.exit(9)'], () => {}, ${JSON.stringify(demand)}); }
    catch (error) { console.log(error.message); process.exitCode = error.exitCode ?? 1; }`;
  assert.equal(await lease(dir, long, inner({ class: 'heavy', cores: 4, memory: 1 })).end, 9);
  const solo = lease(dir, long, inner(benchmark));
  assert.equal(await solo.end, 64);
  assert.match(solo.said.out, /inside long claim .* cannot become benchmark; start it outside that run/);
  assert.deepEqual(receipts(dir), []);
});

test('a long run without its Job runs nothing', windows, () => {
  const step = new URL('../lib/lease-long-command.mjs', import.meta.url);
  const { status, stdout, stderr } = spawnSync(process.execPath, [step.pathname.slice(1).replaceAll('%20', ' '), process.execPath, '-e', "console.log('ran')"],
    { encoding: 'utf8', windowsHide: true, env: { ...sealedDaemonEnv(), [JOB_VARIABLE]: `Global\\no-such-${randomUUID()}` } });
  assert.equal(status, 1);
  assert.equal(stdout, '');
  assert.match(stderr, /the lease of this long run is gone/);
});

test('the command line takes memory and no cores for a long run', () => {
  const entry = new URL('../bin/aify-env-lease.mjs', import.meta.url);
  for (const flags of [['--cores', '4', '--memory-mib', '10'], [], ['--memory-mib', '0']]) {
    const { status, stderr } = spawnSync(process.execPath, [entry.pathname.replace(/^\/(\w:)/, '$1'), 'run', pool, '--class', 'long', ...flags, '--', 'x'],
      { encoding: 'utf8', windowsHide: true, env: sealedDaemonEnv() });
    assert.equal(status, 64);
    assert.match(stderr, /--class long --memory-mib <n>/);
  }
});
