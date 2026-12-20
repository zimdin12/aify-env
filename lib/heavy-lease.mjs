// An Env monitor outside the Job and a launcher inside it each own a handle.
// Closing the last handle removes the name even if a detached child survives.
// Hence the separate, boot-bound receipt, never inferred free from a missing Job.
// One receipt per claim, <directory>/<resource>/<claim id>.json, so a resource can
// later hold several claims. Admission still grants one claim per resource.
import { spawn } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { failed, unanswered } from './health.mjs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WindowsLease } from './windows-lease.mjs';

export const resources = Object.freeze(['host-heavy', 'gpu']);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// Only exceptional rows. Running jobs are expected, not a doctor failure.
export function leaseChecks(leases) {
  try { leases ??= new HeavyLease(); }
  catch (error) { return [unanswered('heavy-lease', error.message)]; }
  const checks = [];
  for (const { resource, state, reason, claims = [] } of leases.list()) {
    if (state === 'unknown') checks.push(unanswered(`lease-${resource}`, reason));
    const orphans = claims.filter(claim => claim.state === 'held-orphaned').map(claim => claim.id);
    if (orphans.length) checks.push(failed(`lease-${resource}`, `${resource} held-orphaned: claim ${orphans.join(', ')}`,
      `Inspect aify-env lease status. Only after checking surviving work, run aify-env lease release ${resource} --orphaned --claim <id>.`));
  }
  return checks;
}
const worker = fileURLToPath(new URL('./lease-launcher.mjs', import.meta.url));
const identity = row => Number.isInteger(row?.pid) && row.pid > 0 && row.pid <= 0xffffffff &&
  typeof row.started === 'string' && /^[1-9][0-9]*$/.test(row.started);
const unique = rows => [...new Map(rows.map(row => [`${row.pid}:${row.started}`, row])).values()];

function start([file, ...args]) {
  // libuv's ordinary Windows spawn installs a kill-on-parent-exit Job. The
  // lease must not kill a running gate when the monitor or launcher dies.
  const child = spawn(file, args, { stdio: 'inherit', detached: true, windowsHide: true });
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', code => resolve(code ?? 1));
  });
  return { child, done };
}

export class HeavyLease {
  constructor(directory, native = new WindowsLease()) {
    this.os = native;
    this.directory = directory ?? native.directory;
    const scope = createHash('sha256').update(this.directory.toLowerCase()).digest('hex');
    this.prefix = `Global\\aify-env-lease-${scope}`;
  }

  // Admission passes prune: a claim from an earlier boot names only ended processes.
  locked(resource, action, prune = false) {
    if (!resources.includes(resource)) throw new Error('unknown lease resource');
    return this.os.locked(`${this.prefix}-${resource}`, () => action(this.claims(resource, prune)));
  }

  folder(resource) {
    const folder = join(this.directory, resource);
    for (const path of [this.directory, folder]) {
      const info = lstatSync(path, { throwIfNoEntry: false });
      if (info && !info.isDirectory()) throw new Error('unsafe lease directory');
    }
    return folder;
  }

  file(resource, id) {
    const file = join(this.folder(resource), `${id}.json`);
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (info && (!info.isFile() || info.nlink !== 1)) throw new Error('unsafe lease receipt');
    return file;
  }

  // This boot's claims. Names other than <uuid>.json, such as an interrupted
  // write's .tmp, are not claims. A malformed claim fails the whole resource.
  claims(resource, prune) {
    let names;
    try { names = readdirSync(this.folder(resource)); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    const rows = [];
    for (const name of names) {
      const id = name.slice(0, -'.json'.length);
      if (!name.endsWith('.json') || !uuid.test(id)) continue;
      const file = this.file(resource, id);
      let row;
      try { row = JSON.parse(readFileSync(file, 'utf8')); } catch { throw new Error('invalid lease record'); }
      if (row?.resource !== resource || row.id !== id || typeof row.boot !== 'string' || !/^[a-f0-9]{32}$/.test(row.boot) ||
          !identity(row.monitor) || (row.launcher !== null && !identity(row.launcher)) ||
          !Array.isArray(row.members) || !row.members.every(identity)) {
        throw new Error('invalid lease record');
      }
      if (row.boot === this.os.boot) rows.push(row);
      else if (prune) unlinkSync(file);
    }
    return rows;
  }

  save(resource, row) {
    mkdirSync(this.folder(resource), { recursive: true });
    const file = this.file(resource, row.id);
    const tmp = `${file}.${randomUUID()}.tmp`;
    writeFileSync(tmp, JSON.stringify({ ...row, resource, boot: this.os.boot }), { flag: 'wx', flush: true });
    renameSync(tmp, file);
  }

  drop(resource, id) { unlinkSync(this.file(resource, id)); }

  inspect(row) {
    const owners = [row.monitor, row.launcher].filter(Boolean);
    const alive = member => this.os.process(member.pid, current => current.started === member.started ? current : null);
    // A missing owner must be proved. Missing descendant evidence instead
    // goes to the operator, and must not hide a later, positively live member.
    const recorded = owners.map(alive).filter(Boolean);
    const owner = recorded[0];
    const unverified = [];
    for (const member of row.members) {
      try {
        const found = alive(member);
        if (found) recorded.push(found);
      } catch { unverified.push(member.pid); }
    }
    const job = this.os.job(`${this.prefix}-${row.id}`);
    try {
      const members = unique(recorded.concat(job ? this.os.members(job) : []));
      return { id: row.id, state: owner ? 'held' : 'held-orphaned', members, unverified, owner, nested: !!job && this.os.contains(job) };
    } finally { if (job) this.os.close(job); }
  }

  status(resource) {
    return this.locked(resource, rows => {
      const claims = rows.map(row => this.inspect(row));
      const state = !claims.length ? 'free' : claims.some(claim => claim.state === 'held-orphaned') ? 'held-orphaned' : 'held';
      return { resource, state, members: unique(claims.flatMap(claim => claim.members)), claims };
    });
  }

  list() {
    return resources.map(resource => {
      try { return this.status(resource); }
      catch (error) { return { resource, state: 'unknown', reason: error.message }; }
    });
  }

  release(resource, warn, id) {
    this.locked(resource, rows => {
      const orphans = rows.map(row => this.inspect(row)).filter(claim => claim.state === 'held-orphaned');
      if (!orphans.length) throw new Error(`${resource} is not orphaned`);
      const chosen = id === undefined ? orphans : orphans.filter(claim => claim.id === id);
      if (!chosen.length) throw new Error(`${resource} has no orphaned claim ${id}`);
      if (chosen.length > 1) throw new Error(`${resource} has ${chosen.length} orphaned claims; name one with --claim <id>`);
      const [{ id: claim, members, unverified }] = chosen;
      if (members.length) throw new Error(`${resource} still has a live member: ${members[0].pid}`);
      const unknown = unverified.length ? ` Additional unverified PIDs: ${unverified.join(', ')}.` : '';
      warn(`Warning: ${resource} claim ${claim} may have unrecorded descendants.${unknown} Releasing without stopping any process.`);
      this.drop(resource, claim);
    });
  }

  acquire(resource, waiting) {
    for (;;) {
      const ticket = this.locked(resource, rows => {
        const claims = rows.map(row => this.inspect(row));
        if (claims.some(claim => claim.nested)) return { nested: true };
        if (claims.some(claim => !claim.owner)) throw new Error(`${resource} held-orphaned; inspect with aify-env lease status`);
        if (claims.length) return { wait: claims[0].owner };
        const id = randomUUID();
        const monitor = this.os.process(process.pid, current => current);
        if (!monitor) throw new Error('lease monitor unidentified');
        const job = this.os.require(this.os.createJob(null, `${this.prefix}-${id}`), 'CreateJobObject');
        try {
          this.save(resource, { id, monitor, launcher: null, members: [] });
          return { id, job };
        } catch (error) { this.os.close(job); throw error; }
      }, true);
      if (!ticket.wait) return ticket;
      waiting(resource);
      this.os.waitFor(ticket.wait);
    }
  }

  async run(resource, command, waiting) {
    const { nested, id, job } = this.acquire(resource, waiting);
    if (nested) return start(command).done;
    try {
      return await start([process.execPath, worker, this.directory, resource, id, ...command]).done;
    } finally { this.drain(resource, id, job); }
  }

  // The launcher joins before it can create any work. The monitor retains its
  // handle even if this process is killed between a spawn and the next snapshot.
  async launch(resource, id, command) {
    const job = this.locked(resource, rows => {
      const row = rows.find(claim => claim.id === id);
      if (!row || row.launcher) throw new Error('invalid launcher handoff');
      const handle = this.os.job(`${this.prefix}-${id}`);
      if (!handle) throw new Error('monitor disappeared before handoff');
      try {
        this.os.join(handle);
        const launcher = this.os.process(process.pid, current => current);
        if (!launcher) throw new Error('lease launcher unidentified');
        this.save(resource, { ...row, launcher });
        return handle;
      } catch (error) { this.os.close(handle); throw error; }
    });
    try {
      const { done } = start(command);
      this.snapshot(resource, id, job);
      return await done;
    } finally { this.drain(resource, id, job); }
  }

  snapshot(resource, id, job, draining = false) {
    return this.locked(resource, rows => {
      const row = rows.find(claim => claim.id === id);
      if (!row) return null;
      const others = this.os.members(job).filter(m => m.pid !== process.pid);
      // A member may have forked and exited between enumeration and OpenProcess.
      // Only a second kernel count with no possible parent authorises release.
      if (!others.length && this.os.pids(job).some(pid => pid !== process.pid)) return 'changed';
      if (draining && !others.length) this.drop(resource, id);
      else this.save(resource, { ...row, members: unique([...row.members, ...others]) });
      return others[0];
    });
  }

  drain(resource, id, job) {
    try {
      for (;;) {
        const next = this.snapshot(resource, id, job, true);
        if (!next) return;
        if (next !== 'changed') this.os.waitFor(next);
      }
    } finally { this.os.close(job); }
  }
}
