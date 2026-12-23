import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, symlinkSync, mkdirSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import { HeavyLease, resources } from '../lib/heavy-lease.mjs';
import { WindowsLease } from '../lib/windows-lease.mjs';
import { sealedDaemonEnv } from './_sealed-daemon-env.mjs';

const windows = { skip: process.platform !== 'win32' && 'Windows Job Objects only', timeout: 30000 };
const moduleUrl = new URL('../lib/heavy-lease.mjs', import.meta.url).href;
const scratch = () => mkdtempSync(join(tmpdir(), 'lease-recovery-'));
const resource = 'host-heavy';
const file = (dir, id, pool = resource) => join(dir, pool, `${id}.json`);
const boot = '1'.repeat(32);
const one = { class: 'heavy', cores: 1, memory: 1 };
// An orphan's reservation still counts, and with no live holder there is nothing to wait for.
const orphanCounts = error => error.exitCode === 75 && /orphaned claim/.test(error.message);

// The fixture claim declares both of a two-core host's cores, so any other request is blocked by it.
function fixture() {
  const dir = scratch();
  const monitor = { pid: 70, started: '101' };
  const launcher = { pid: 71, started: '102' };
  const child = { pid: 72, started: '103' };
  const row = { boot, resource, id: randomUUID(), monitor, launcher, members: [child], demand: { class: 'heavy', cores: 2, memory: 1024 } };
  const native = { boot, locked: (_, fn) => fn(), job: () => null, process: () => null,
    capacity: () => ({ cores: 2, totalPhysical: 4096, availablePhysical: 4096, commitLimit: 8192, availableCommit: 8192 }) };
  const leases = new HeavyLease(dir, native);
  const store = (data, id = row.id, pool = resource) => {
    mkdirSync(join(dir, pool), { recursive: true });
    writeFileSync(file(dir, id, pool), JSON.stringify(data));
  };
  store(row);
  return { dir, native, leases, row, child, store };
}

test('with two orphaned claims, release must name one and frees only that claim', () => {
  const { leases, row, store } = fixture();
  const second = { ...row, id: randomUUID() };
  store(second, second.id);
  const status = leases.status(resource);
  assert.equal(status.state, 'held-orphaned');
  assert.deepEqual(status.claims.map(claim => claim.id).sort(), [row.id, second.id].sort());
  assert.throws(() => leases.release(resource, assert.fail), /--claim/);
  assert.throws(() => leases.release(resource, assert.fail, randomUUID()), /no orphaned claim/);
  const warnings = [];
  leases.release(resource, warning => warnings.push(warning), second.id);
  assert.equal(warnings.length, 1);
  assert.deepEqual(leases.status(resource).claims.map(claim => claim.id), [row.id]);
});

test("status only reads; admission removes a previous boot's claims and keeps this boot's", () => {
  const { dir, leases, row, store } = fixture();
  const old = { ...row, id: randomUUID(), boot: '2'.repeat(32) };
  store(old, old.id);
  writeFileSync(join(dir, resource, `${row.id}.json.interrupted.tmp`), 'partial');
  assert.deepEqual(leases.status(resource).claims.map(claim => claim.id), [row.id]);
  assert.ok(existsSync(file(dir, old.id)), 'status deleted a file');
  assert.throws(() => leases.acquire(resource, assert.fail, one), orphanCounts);
  assert.ok(!existsSync(file(dir, old.id)), 'a previous boot claim survived admission');
  assert.ok(existsSync(file(dir, row.id)), 'admission deleted a current claim');
});

test('orphan recovery distinguishes a reused PID from a live member and warns before clearing', () => {
  const { dir, native, leases, row, child } = fixture();
  const original = readFileSync(file(dir, row.id));
  native.process = (pid, check) => pid === child.pid ? check(child) : null;
  assert.equal(leases.status(resource).state, 'held-orphaned');
  assert.throws(() => leases.acquire(resource, assert.fail, one), orphanCounts);
  assert.throws(() => leases.release(resource, assert.fail), /live member/);
  assert.deepEqual(readFileSync(file(dir, row.id)), original);
  native.process = (pid, check) => check({ pid, started: '900' });
  let warning;
  leases.release(resource, message => { warning = message; assert.deepEqual(readFileSync(file(dir, row.id)), original); });
  assert.match(warning, /unrecorded descendants/);
  assert.equal(new HeavyLease(dir, native).status(resource).state, 'free');
  assert.equal(row.members.length, 1);
});

test('only a valid receipt for a different boot is stale, never a partial or corrupt claim', () => {
  const { row, native, leases, store } = fixture();
  native.process = () => assert.fail('must not inspect old identities');
  for (const bad of [{ ...row, boot: ['2'.repeat(32)] }, { ...row, id: null }, { ...row, members: [{}] },
    { ...row, id: '-'.repeat(36) }, { ...row, boot: '2'.repeat(32), id: 5 }]) {
    store(bad);
    assert.throws(() => leases.status(resource), /invalid lease/);
  }
  store({ ...row, boot: '2'.repeat(32) });
  assert.equal(leases.status(resource).state, 'free');
});

test('doctor names the stuck resource and reports missing evidence separately', async () => {
  const { leaseChecks } = await import('../lib/heavy-lease.mjs');
  const { leases, native } = fixture();
  const [problem] = leaseChecks(leases);
  assert.equal(problem.state, 'failed');
  assert.match(problem.detail, /host-heavy.*held-orphaned/);
  assert.match(problem.fix, /lease status/);
  native.process = () => { throw new Error('inaccessible'); };
  assert.equal(leaseChecks(leases)[0].state, 'unanswered');
  assert.throws(() => leases.acquire(resource, assert.fail, one), /inaccessible/);
  assert.throws(() => leases.release(resource, assert.fail), /inaccessible/);
  native.boot = '2'.repeat(32);
  assert.deepEqual(leaseChecks(leases), []);
  assert.deepEqual(resources, ['host-heavy', 'gpu']);
});

test('an unreadable claim does not hide a different orphan from doctor', async () => {
  const { leaseChecks } = await import('../lib/heavy-lease.mjs');
  const { leases, dir, row, store } = fixture();
  store({ ...row, resource: 'gpu', demand: null }, row.id, 'gpu');
  writeFileSync(file(dir, row.id), 'broken');
  assert.deepEqual(leaseChecks(leases).map(r => r.state), ['unanswered', 'failed']);
});

test('orphan recovery checks every member even after an inaccessible one', () => {
  const { leases, native, child, row, store } = fixture();
  const other = { pid: 73, started: '104' };
  store({ ...row, members: [other, child] });
  native.process = (pid, check) => {
    if (pid === other.pid) throw new Error('inaccessible');
    return pid === child.pid ? check(child) : null;
  };
  assert.throws(() => leases.release(resource, assert.fail), /live member/);
  store({ ...row, members: [other] });
  assert.throws(() => leases.acquire(resource, assert.fail, one), orphanCounts);
  let warning;
  leases.release(resource, message => { warning = message; });
  assert.match(warning, /unverified.*73/);
});

test('a redirected claim directory cannot redirect a write', windows, () => {
  const dir = scratch(), source = join(dir, 'source'), target = join(dir, 'target');
  mkdirSync(target);
  symlinkSync(target, source, 'junction');
  const lease = new HeavyLease(source, new WindowsLease());
  assert.throws(() => lease.acquire(resource, assert.fail, one), /unsafe lease/);
  assert.deepEqual(readdirSync(target), []);
});

// Own both processes through ChildProcess handles. No signal is sent to a PID read from disk.
test('a command survives loss of both owners, and orphan release refuses until it exits', windows, async t => {
  const dir = scratch(), leases = new HeavyLease(dir);
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const connection = once(server, 'connection');
  const env = sealedDaemonEnv();
  const monitor = spawn(process.execPath, ['--input-type=module', '-e', `
    import { HeavyLease } from '${moduleUrl}';
    const claim = new HeavyLease(process.argv[1]).acquire('host-heavy', () => {}, { class: 'heavy', cores: 1, memory: 1 });
    console.log(claim.id); process.stdin.resume();`, dir], { env, stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => monitor.stdin.end());
  const stopped = once(monitor, 'exit');
  const id = String((await once(monitor.stdout, 'data'))[0]).trim();
  const command = `const s=require('net').connect(${server.address().port},'127.0.0.1');
    s.on('data',()=>s.write(String(process.pid)));s.write(String(process.pid));`;
  const launcher = spawn(process.execPath, [join(import.meta.dirname, '../lib/lease-launcher.mjs'), dir, resource, id,
    process.execPath, '-e', command], { env, stdio: ['ignore', 'ignore', 'inherit'] });
  const finished = once(launcher, 'exit');
  const [socket] = await connection;
  t.after(() => socket.destroy());
  const pid = Number((await once(socket, 'data'))[0]);
  const member = leases.status(resource).members.find(m => m.pid === pid);
  assert.ok(member?.started);
  monitor.kill(); await stopped;
  assert.equal(leases.status(resource).state, 'held');
  launcher.kill(); await finished;
  socket.write('alive');
  assert.equal(Number((await once(socket, 'data'))[0]), pid);
  const result = leases.status(resource);
  assert.equal(result.state, 'held-orphaned');
  // Without the Job only what was recorded is known: the step that is there as long as the command is.
  assert.equal(result.members.length, 1);
  assert.throws(() => leases.release(resource, assert.fail), /live member/);
  socket.end();
  await once(socket, 'end');
  leases.os.waitFor(member);
  leases.os.waitFor(result.members[0]);
  const warnings = [];
  leases.release(resource, warning => warnings.push(warning));
  assert.equal(warnings.length, 1);
  assert.equal(leases.status(resource).state, 'free');
});
