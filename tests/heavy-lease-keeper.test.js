// A tool that stops a whole process tree ends the lease command, its launcher and the job at once. The claim they leave
// is returned by the keeper, a process outside that tree, once Windows says the job is empty (#46).
//
// The bug, seen on 2026-12-22: after such a stop nothing of the job ran any more, and the lease stayed taken until
// somebody released it by hand. Processes and Job Objects are real in the tests marked Windows only.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import { HeavyLease, leaseChecks } from '../lib/heavy-lease.mjs';
import { sealedDaemonEnv } from './_sealed-daemon-env.mjs';

const windows = { skip: process.platform !== 'win32' && 'Windows Job Objects only', timeout: 30000 };
const moduleUrl = new URL('../lib/heavy-lease.mjs', import.meta.url).href;
const resource = 'host-heavy';
const alone = { class: 'exclusive', cores: 1, memory: 1 };
const scratch = () => mkdtempSync(join(tmpdir(), 'lease-keeper-'));

/** A lease command of its own. The first thing it says is "waiting" when it has to wait, else who its keeper is. */
function lease(dir, ...args) {
  const script = `import { HeavyLease } from '${moduleUrl}'; const [dir, ...cmd] = process.argv.slice(1);
    const leases = new HeavyLease(dir), appoint = leases.appointKeeper;
    leases.appointKeeper = (...of) => { appoint.apply(leases, of); console.log(JSON.stringify(leases.locked('${resource}', ([claim]) => claim.keeper))); };
    try { process.exitCode = await leases.run('${resource}', cmd, () => console.log('waiting'), ${JSON.stringify(alone)}); }
    catch (error) { console.log(error.message); process.exitCode = error.exitCode ?? 1; }`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, dir, ...args], { env: sealedDaemonEnv(), stdio: ['ignore', 'pipe', 'inherit'] });
  return { child, end: once(child, 'exit').then(([code]) => code), says: once(child.stdout, 'data').then(([text]) => String(text).trim()) };
}

/** A command that connects here says it runs, and ends when its socket is closed. */
async function meeting(t) {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return { code: `require('net').connect(${server.address().port},'127.0.0.1').on('close',()=>process.exit()).on('error',()=>process.exit()).resume()`,
    met: once(server, 'connection').then(([socket]) => { t.after(() => socket.destroy()); socket.on('error', () => {}); return socket; }) };
}

const stopTree = (child) => assert.equal(spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore' }).status, 0);
/** Asked again and again, not waited for in one call: that would hold up the test's own limit too. */
async function ended(leases, { pid, started }) {
  while (leases.os.process(pid, (now) => now.started === started)) await delay(50);
}
const only = (leases) => leases.locked(resource, ([claim]) => claim);

test('when the whole tree is stopped, the job that waits starts and nobody releases anything', windows, async (t) => {
  const dir = scratch(), { code, met } = await meeting(t);
  const first = lease(dir, process.execPath, '-e', code);
  await met;
  const second = lease(dir, process.execPath, '-e', 'process.exit(17)');
  assert.equal(await second.says, 'waiting', 'the control: the lease is held');
  stopTree(first.child);
  assert.equal(await second.end, 17);
  assert.equal(new HeavyLease(dir).status(resource).state, 'free');
});

test('a process that outlives the stopped tree still holds the lease, until it ends', windows, async (t) => {
  const dir = scratch(), leases = new HeavyLease(dir), { code, met } = await meeting(t);
  // The middle process ends at once, so nothing links the last one to the tree that is stopped.
  const go = (args) => `require('child_process').spawn(process.execPath,${args},{detached:true,stdio:'ignore',windowsHide:true}).unref()`;
  const first = lease(dir, process.execPath, '-e', `${go(JSON.stringify(['-e', go(JSON.stringify(['-e', code]))]))};setInterval(()=>{},1000)`);
  const survivor = await met;
  const { keeper, launcher } = only(leases);
  const second = lease(dir, process.execPath, '-e', 'process.exit(17)');
  assert.equal(await second.says, 'waiting');
  stopTree(first.child);
  await first.end;
  await ended(leases, launcher); // taskkill returns before the whole tree has ended
  const { state, claims: [claim] } = leases.status(resource);
  assert.deepEqual([state, claim.owner.pid], ['held', keeper.pid], 'only the keeper is left to hold it');
  assert.equal(second.child.exitCode, null, 'the next job still waits');
  survivor.destroy();
  assert.equal(await second.end, 17);
});

for (const [name, command, code] of [
  ['a job that ends', [process.execPath, '-e', 'process.exit(3)'], 3],
  ['a job that cannot be started', [join(tmpdir(), 'no-such-program.exe')], 1],
]) {
  test(`${name}: the lease is returned and its keeper ends`, windows, async () => {
    const dir = scratch(), leases = new HeavyLease(dir), own = lease(dir, ...command);
    const keeper = JSON.parse(await own.says);
    assert.equal(await own.end, code);
    await ended(leases, keeper);
    assert.equal(leases.status(resource).state, 'free');
  });
}

test('a lease command that dies right after starting its keeper leaves nothing taken', windows, async () => {
  const dir = scratch(), leases = new HeavyLease(dir);
  const script = `import { HeavyLease } from '${moduleUrl}'; const leases = new HeavyLease(process.argv[1]);
    leases.appointKeeper('${resource}', leases.acquire('${resource}', () => {}, ${JSON.stringify(alone)}).id);
    process.kill(process.pid, 'SIGKILL');`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, dir], { env: sealedDaemonEnv(), stdio: 'ignore' });
  await once(child, 'exit');
  const next = lease(dir, process.execPath, '-e', 'process.exit(17)');
  assert.equal(await next.end, 17);
  assert.equal(leases.status(resource).state, 'free');
});

test('without a keeper the job runs all the same', windows, async () => {
  const leases = new HeavyLease(scratch());
  const { process: real } = leases.os;
  leases.os.process = function (pid, inspect) {
    if (pid !== process.pid && !this.seen) { this.seen = true; throw new Error('the keeper cannot be read'); }
    return real.call(this, pid, inspect);
  };
  assert.equal(await leases.run(resource, [process.execPath, '-e', 'process.exit(3)'], assert.fail, alone), 3);
  assert.equal(leases.os.seen, true, 'the control: the keeper was asked for');
  assert.equal(leases.status(resource).state, 'free');
});

/** One claim on a scripted host: `alive` are the pids that run, `hidden` the ones that cannot be read. */
function scripted({ keeper, alive = [], hidden = [] }) {
  const dir = scratch(), boot = '1'.repeat(32), at = (pid) => ({ pid, started: '9' });
  const room = { cores: 4, totalPhysical: 4096, availablePhysical: 4096, commitLimit: 8192, availableCommit: 8192 };
  const leases = new HeavyLease(dir, { boot, locked: (_, action) => action(), job: () => null, capacity: () => room, watch: () => 'watch', unwatch: () => {},
    process: (pid, inspect) => { if (hidden.includes(pid)) throw new Error('denied'); return [process.pid, ...alive].includes(pid) ? inspect({ ...at(pid), name: 'node.exe' }) : null; },
    waitAny: ([holder]) => { throw Object.assign(new Error('stop'), { holder }); } });
  const id = randomUUID();
  mkdirSync(join(dir, resource), { recursive: true });
  writeFileSync(join(dir, resource, `${id}.json`), JSON.stringify({ id, resource, boot, demand: alone, monitor: at(70), launcher: at(71), members: [at(72)], keeper }));
  return { leases, id, at };
}
const asked = (leases) => { try { leases.acquire(resource, () => {}, alone); } catch (error) { return error; } return assert.fail('admitted'); };

test('the next job waits for a keeper that lives, and a claim from before there were keepers is read as it was', () => {
  const kept = scripted({ keeper: { pid: 73, started: '9' }, alive: [73] });
  assert.equal(kept.leases.status(resource).state, 'held');
  assert.equal(asked(kept.leases).holder.pid, 73);
  assert.equal(scripted({}).leases.status(resource).state, 'held-orphaned');
  assert.equal(scripted({ alive: [70] }).leases.status(resource).state, 'held');
  assert.throws(() => scripted({ keeper: { pid: 'x' } }).leases.status(resource), /invalid lease record/);
});

test('a claim that only a person can free is named with what is known of its work and the exact command', () => {
  for (const [host, known] of [
    [{ keeper: null }, /none of its known processes is running/],
    [{ keeper: null, alive: [72] }, /still running: node\.exe \(pid 72\)/],
    [{ keeper: null, hidden: [72] }, /not known to have ended: pid 72/],
  ]) {
    const { leases, id } = scripted(host);
    const refused = asked(leases);
    const [row] = leaseChecks(leases).filter((check) => check.ok === false || check.fix || check.remedy);
    for (const text of [refused.message, JSON.stringify(row)]) {
      assert.match(text, known);
      assert.ok(text.includes(`aify-env lease release ${resource} --orphaned --claim ${id}`), text);
    }
    assert.equal(refused.exitCode, 75);
  }
});
