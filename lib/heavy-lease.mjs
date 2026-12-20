// An Env monitor outside the Job and a launcher inside it each own a handle.
// Closing the last handle removes the name even if a detached child survives.
// Hence the separate, boot-bound receipt, never inferred free from a missing Job.
import { spawn } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WindowsLease } from './windows-lease.mjs';

export const resources = ['host-heavy', 'gpu'];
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

  locked(resource, action) {
    if (!resources.includes(resource)) throw new Error('unknown lease resource');
    return this.os.locked(`${this.prefix}-${resource}`, () => action(this.read(resource)));
  }

  read(resource) {
    let row;
    try { row = JSON.parse(readFileSync(join(this.directory, `${resource}.json`), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    if (row?.resource !== resource || !/^[a-f0-9]{32}$/.test(row.boot)) throw new Error('invalid lease record');
    if (row.boot !== this.os.boot || row.id === null) return null;
    if (!/^[a-f0-9-]{36}$/.test(row.id) || !identity(row.monitor) || (row.launcher !== null && !identity(row.launcher)) ||
        !Array.isArray(row.members) || !row.members.every(identity)) throw new Error('invalid lease identities');
    return row;
  }

  save(resource, row = { id: null }) {
    mkdirSync(this.directory, { recursive: true });
    const file = join(this.directory, `${resource}.json`);
    const tmp = `${file}.${randomUUID()}.tmp`;
    writeFileSync(tmp, JSON.stringify({ ...row, resource, boot: this.os.boot }), { flag: 'wx', flush: true });
    renameSync(tmp, file);
  }

  inspect(row) {
    if (!row) return { state: 'free', members: [] };
    const owners = [row.monitor, row.launcher].filter(Boolean);
    const alive = member => this.os.process(member.pid, current => current.started === member.started ? current : null);
    const owner = owners.map(alive).find(Boolean);
    const job = this.os.job(`${this.prefix}-${row.id}`);
    try {
      const recorded = unique([...owners, ...row.members]).map(alive).filter(Boolean);
      const members = unique([...recorded, ...job ? this.os.members(job) : []]);
      return { state: owner ? 'held' : 'held-orphaned', members, owner, nested: !!job && this.os.contains(job) };
    } finally { if (job) this.os.close(job); }
  }

  status(resource) {
    return this.locked(resource, row => ({ resource, ...this.inspect(row) }));
  }

  release(resource, warn) {
    this.locked(resource, row => {
      const { state, members } = this.inspect(row);
      if (state !== 'held-orphaned') throw new Error(`${resource} is not orphaned`);
      if (members.length) throw new Error(`${resource} still has a live member: ${members[0].pid}`);
      warn(`Warning: ${resource} may have unrecorded descendants. Releasing without stopping any process.`);
      this.save(resource);
    });
  }

  acquire(resource, waiting) {
    for (;;) {
      const ticket = this.locked(resource, row => {
        if (row) {
          const status = this.inspect(row);
          if (status.nested) return { nested: true };
          if (!status.owner) throw new Error(`${resource} held-orphaned; inspect with aify-env lease status`);
          return { wait: status.owner };
        }
        const id = randomUUID();
        const monitor = this.os.process(process.pid, current => current);
        if (!monitor) throw new Error('lease monitor unidentified');
        const job = this.os.require(this.os.createJob(null, `${this.prefix}-${id}`), 'CreateJobObject');
        try {
          this.save(resource, { id, monitor, launcher: null, members: [] });
          return { id, job };
        } catch (error) { this.os.close(job); throw error; }
      });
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
    const job = this.locked(resource, row => {
      if (!row || row.id !== id || row.launcher) throw new Error('invalid launcher handoff');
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
    return this.locked(resource, row => {
      if (!row || row.id !== id) return null;
      const others = this.os.members(job).filter(m => m.pid !== process.pid);
      // A member may have forked and exited between enumeration and OpenProcess.
      // Only a second kernel count with no possible parent authorises release.
      if (!others.length && this.os.pids(job).some(pid => pid !== process.pid)) return 'changed';
      if (draining && !others.length) this.save(resource);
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
