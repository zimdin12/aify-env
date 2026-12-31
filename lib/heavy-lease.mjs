// An Env monitor outside the Job and a launcher inside it each own a handle.
// Closing the last handle removes the name even if a detached child survives.
// Hence the separate, boot-bound receipt, never inferred free from a missing Job.
// One receipt per claim, <directory>/<resource>/<claim id>.json. One mutex covers
// every reader and writer of both pools, since a solo claim excludes across them.
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { failed, unanswered } from './health.mjs';
import { join } from 'node:path';
import { isatty } from 'node:tty';
import { fileURLToPath } from 'node:url';
import { WindowsLease } from './windows-lease.mjs';
import { EXIT, LeaseRefusal, admission, describe } from './lease-room.mjs';
import { JOB_VARIABLE, LongRuns, fromReceipt, isLong, toReceipt } from './long-runs.mjs';
import { LeaseQueue, ahead, folder as pending, identity, uuid } from './lease-queue.mjs';

export const resources = Object.freeze(['host-heavy', 'gpu']);
const positive = value => Number.isSafeInteger(value) && value > 0;
// host-heavy jobs declare a class and their room; gpu stays one slot and declares nothing.
// Heavy jobs share the declared room. A benchmark or exclusive job runs beside no other
// participating claim in either pool; that does not make the host quiet. A long run is
// beside all of them: only its memory counts, and a benchmark holds it back (long-runs.mjs).
export const classes = Object.freeze({ heavy: 'shared', benchmark: 'alone', exclusive: 'alone', long: 'beside' });
/** The two ways to declare a host-heavy job on the command line. */
export const declarations = [`--class ${Object.keys(classes).filter(kind => kind !== 'long').join('|')} --cores <n> --memory-mib <n>`,
  '--class long --memory-mib <n>'];
const alone = demand => classes[demand?.class] === 'alone';
const declared = (resource, demand) => resource === 'gpu' ? demand === null
  : resource === 'host-heavy' && Object.hasOwn(classes, demand?.class ?? '') &&
    (isLong(demand) ? demand.cores === 0 : positive(demand.cores)) && positive(demand.memory) && Object.keys(demand).length === 3;
// Whether a claim held in `pool` keeps a request for `resource` out regardless of room.
const excludes = (pool, held, resource, demand) => !isLong(held) && !isLong(demand) && (alone(held) || alone(demand) || (pool === 'gpu' && resource === 'gpu'));

// Only exceptional rows. Running jobs are expected, not a doctor failure.
export function leaseChecks(leases) {
  try { leases ??= new HeavyLease(); }
  catch (error) { return [unanswered('heavy-lease', error.message)]; }
  const checks = [];
  for (const { resource, state, reason, claims = [], markers = [] } of leases.list()) {
    if (state === 'unknown') checks.push(unanswered(`lease-${resource}`, reason));
    for (const marker of markers.filter(row => row.state === 'unknown')) {
      checks.push(unanswered(`lease-${resource}`, `queued ${marker.demand.class} marker ${marker.id} (pid ${marker.waiter.pid}) cannot be ` +
        'verified; it holds back every new heavy and gpu job and is not removed automatically'));
    }
    const orphans = claims.filter(claim => claim.state === 'held-orphaned');
    if (orphans.length) checks.push(failed(`lease-${resource}`, `${resource} held-orphaned: claim ${orphans.map(claim => claim.id).join(', ')}`,
      orphans.map(claim => byHand({ pool: resource, ...claim })).join(' ')));
  }
  return checks;
}
const worker = fileURLToPath(new URL('./lease-launcher.mjs', import.meta.url));
const keeper = fileURLToPath(new URL('./lease-keeper.mjs', import.meta.url));
const hidden = fileURLToPath(new URL('./lease-command.mjs', import.meta.url));
const hiddenInJob = fileURLToPath(new URL('./lease-long-command.mjs', import.meta.url));
const unique = rows => [...new Map(rows.map(row => [`${row.pid}:${row.started}`, row])).values()];

// One of the lease's own steps, by its Node.
function start(step, env = process.env) {
  // libuv's ordinary Windows spawn installs a kill-on-parent-exit Job. The
  // lease must not kill a running gate when the monitor or launcher dies.
  // A detached process has no console, so the command itself runs one step below (lease-command.mjs).
  // Nor can it use this one's: a terminal here gets its output passed on, and has no typing to give.
  const stdio = [0, 1, 2].map(fd => !isatty(fd) ? 'inherit' : fd ? 'pipe' : 'ignore');
  const child = spawn(process.execPath, step, { stdio, env, detached: true });
  child.stdout?.pipe(process.stdout);
  child.stderr?.pipe(process.stderr);
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => resolve(code ?? 1)); // after its last output
  });
  return { child, done };
}

// What a person needs to free a claim by hand: which one, what is known of its work, and the command.
function byHand({ pool, id, members, unverified }) {
  const work = members.length ? `still running: ${members.map(({ pid, name }) => `${name || 'process'} (pid ${pid})`).join(', ')}`
    : unverified.length ? `not known to have ended: pid ${unverified.join(', ')}` : 'none of its known processes is running';
  return `orphaned claim ${id} holds ${pool}: its lease command and its keeper have ended; ${work}. ` +
    `See aify-env lease status. When nothing of that job runs any more: aify-env lease release ${pool} --orphaned --claim ${id}`;
}

export class HeavyLease {
  constructor(directory, native = new WindowsLease()) {
    this.os = native;
    this.directory = directory ?? native.directory;
    const scope = createHash('sha256').update(this.directory.toLowerCase()).digest('hex');
    this.prefix = `Global\\aify-env-lease-${scope}`;
    this.mutex = `${this.prefix}-admission`;
    this.queue = new LeaseQueue(this);
    this.long = new LongRuns(this);
  }

  solo(demand) { return declared('host-heavy', demand) && alone(demand); }

  // Admission passes prune: a claim from an earlier boot names only ended processes.
  locked(resource, action, prune = false) {
    if (!resources.includes(resource)) throw new Error('unknown lease resource');
    return this.os.locked(this.mutex, () => action(this.claims(resource, prune)));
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
      const row = this.receipt(resource, id);
      if (row.boot === this.os.boot) rows.push(row);
      else if (prune) unlinkSync(this.file(resource, id));
    }
    return rows;
  }

  receipt(resource, id) {
    let row;
    try { row = fromReceipt(JSON.parse(readFileSync(this.file(resource, id), 'utf8'))); }
    catch (error) { throw new Error(/^unsafe/.test(error.message) ? error.message : 'invalid lease record'); }
    if (row?.resource !== resource || row.id !== id || typeof row.boot !== 'string' || !/^[a-f0-9]{32}$/.test(row.boot) ||
        !identity(row.monitor) || (row.launcher !== null && !identity(row.launcher)) ||
        (row.keeper ? !identity(row.keeper) : false) || // absent in a claim from before there were keepers
        !Array.isArray(row.members) || !row.members.every(identity) || !declared(resource, row.demand)) {
      throw new Error('invalid lease record');
    }
    return row;
  }

  save(resource, row) {
    mkdirSync(this.folder(resource), { recursive: true });
    const file = this.file(resource, row.id);
    const tmp = `${file}.${randomUUID()}.tmp`;
    writeFileSync(tmp, JSON.stringify({ ...toReceipt(row), resource, boot: this.os.boot }), { flag: 'wx', flush: true });
    renameSync(tmp, file);
  }

  drop(resource, id) {
    unlinkSync(this.file(resource, id));
    this.long.settle();
  }

  inspect(row) {
    const owners = [row.monitor, row.launcher, row.keeper].filter(Boolean);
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
      return { id: row.id, state: owner ? 'held' : 'held-orphaned', demand: row.demand, members, unverified, owner,
        nested: !!job && this.os.contains(job), ...(job && isLong(row.demand) ? this.long.state(job) : {}) };
    } finally { if (job) this.os.close(job); }
  }

  status(resource) {
    return this.locked(resource, rows => {
      const claims = rows.map(row => this.inspect(row));
      const state = !claims.length ? 'free' : claims.some(claim => claim.state === 'held-orphaned') ? 'held-orphaned' : 'held';
      return { resource, state, members: unique(claims.flatMap(claim => claim.members)), claims };
    });
  }

  // Each pool, then the solo queue. Reading never removes a marker, even a dead one.
  list() {
    const rows = resources.map(resource => {
      try { return this.status(resource); }
      catch (error) { return { resource, state: 'unknown', reason: error.message }; }
    });
    try {
      const markers = this.os.locked(this.mutex, () => this.queue.read(false));
      rows.push({ resource: pending, state: markers.length ? 'queued' : 'free', markers });
    } catch (error) { rows.push({ resource: pending, state: 'unknown', reason: error.message }); }
    return rows;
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

  // Read, check and grant under one lock. Room frees only when a receipt is removed,
  // so a blocked job arms a watch on both receipt folders BEFORE unlocking (a removal
  // between the check and the wait still wakes it), plus one live holder so that
  // losing the last owner is seen too. Any wake re-reads every receipt under the lock:
  // a rename, an unrelated file or a new claim is not permission. With no live holder
  // left it is refused, since only an operator release could free the room.
  acquire(resource, waiting, demand = null) {
    if (!resources.includes(resource)) throw new Error('unknown lease resource');
    if (!declared(resource, demand)) {
      const needs = resource === 'gpu' ? 'no declaration' : declarations.join(', or ');
      throw new LeaseRefusal(`${resource} needs ${needs}`, EXIT.IMPOSSIBLE);
    }
    if (demand) {
      const never = admission(demand, this.os.capacity(), []);
      if (never.verdict === 'impossible') throw new LeaseRefusal(`${resource} can never admit this job. ${describe(never)}`, EXIT.IMPOSSIBLE);
    }
    const outer = this.long.around();
    if (outer && resource === outer.pool) return this.nested(resource, demand, [outer]);
    if (outer?.heldBack) {
      throw new LeaseRefusal(`${resource}: this job runs inside long claim ${outer.id}, which a benchmark holds back now. Retry after it.`, EXIT.PRESSURE);
    }
    const queued = { id: null };
    try {
      for (;;) {
        const ticket = this.os.locked(this.mutex, () => this.admit(resource, demand, queued));
        if (!ticket.wait) return ticket;
        try {
          waiting(resource, ticket.why);
          this.os.waitAny(ticket.wait, ticket.watches);
        } finally { this.disarm(ticket.watches); }
      }
    } finally {
      // A grant takes the marker back under the lock; any other exit does it here. A killed
      // waiter never gets here, and its marker goes once its process is proved gone.
      if (queued.id) this.os.locked(this.mutex, () => this.queue.remove(queued.id));
    }
  }

  // One admission decision over both pools and the solo queue; the caller holds the mutex.
  // `queued` carries this job's own marker between its turns.
  admit(resource, demand, queued) {
    const claims = resources.flatMap(pool => this.claims(pool, true).map(row => ({ pool, ...this.inspect(row) })));
    const parents = claims.filter(claim => claim.nested);
    const nested = this.nested(resource, demand, parents);
    if (nested) return nested;
    const markers = this.queue.read(true);
    const mine = markers.find(marker => marker.id === queued.id);
    if (queued.id && !mine) throw new LeaseRefusal(`${resource}: this job's place in the solo queue is gone; run it again`, EXIT.PRESSURE);
    const [front] = isLong(demand) ? [] : ahead(markers, mine);
    const blocking = claims.filter(claim => excludes(claim.pool, claim.demand, resource, demand));
    const sharing = claims.filter(claim => claim.pool === resource && !blocking.includes(claim));
    const verdict = front ? { verdict: 'queued' } : blocking.length ? { verdict: 'blocked' }
      : demand ? admission(demand, this.os.capacity(), sharing.map(({ demand: held, used }) => ({ ...held, used }))) : { verdict: 'admit' };
    if (verdict.verdict !== 'admit') {
      const relevant = blocking.length ? blocking : sharing;
      const why = front ? `a ${front.demand.class} job is queued ahead (marker ${front.id})` : blocking.length
        ? `${resource} cannot run beside ${[...new Set(blocking.map(c => c.demand ? `${c.pool} ${c.demand.class}` : c.pool))].join(', ')}`
        : describe(verdict);
      // A job holding one pool never blocks on the other: that pool's holder may be
      // waiting on this job's parent, and neither could drain. Nor does it pass a queued solo job.
      if (parents.length) {
        const [outer] = parents;
        throw new LeaseRefusal(`${resource} cannot be granted now, and this job runs inside ${outer.pool} claim ${outer.id}; ` +
          `a job holding one lease never waits for another. ${why}. Release the outer lease, or take both leases ` +
          'around the outer job, then retry.', EXIT.PRESSURE);
      }
      if (front?.state === 'unknown') {
        throw new LeaseRefusal(`${resource}: queued ${front.demand.class} marker ${front.id} (pid ${front.waiter.pid}) cannot be verified, ` +
          'so this job can neither pass it nor wait for it. Inspect with aify-env lease status; it is not removed automatically.', EXIT.PRESSURE);
      }
      const holders = front ? [front.waiter] : relevant.filter(claim => claim.owner).map(claim => claim.owner);
      if (!holders.length) {
        const hint = relevant.map(claim => ` ${byHand(claim)}.`).join('');
        throw new LeaseRefusal(`${resource} has no room now and no holder whose exit would free any. ${why}.${hint}`, EXIT.PRESSURE);
      }
      if (this.solo(demand) && !queued.id) queued.id = this.queue.publish(markers, demand).id;
      return { wait: holders.slice(0, 1), watches: this.arm(), why };
    }
    // The queue place goes first: a failure after the claim is written would leave a lease
    // nobody returns. A failed grant loses its place instead.
    if (queued.id) { this.queue.remove(queued.id); queued.id = null; }
    const id = randomUUID();
    const monitor = this.os.process(process.pid, current => current);
    if (!monitor) throw new Error('lease monitor unidentified');
    const job = this.os.require(this.os.createJob(null, `${this.prefix}-${id}`), 'CreateJobObject');
    try {
      this.save(resource, { id, monitor, launcher: null, members: [], demand });
    } catch (error) { this.os.close(job); throw error; }
    this.long.settle(); // before the command of either starts
    return { id, job };
  }

  // A job inside a claim must never wait for that claim. In the same pool it reuses the
  // claim within its declaration; a heavy or long claim cannot become solo. A claim in the other
  // pool that would exclude this request is refused at once instead of waited on.
  nested(resource, demand, parents) {
    const parent = parents.find(claim => claim.pool === resource);
    if (parent) {
      if (alone(demand) && !alone(parent.demand)) {
        throw new LeaseRefusal(`${resource}: a job inside ${parent.demand.class} claim ${parent.id} cannot become ${demand.class}; ` +
          (isLong(parent.demand) ? 'start it outside that run' : `declare the outer job ${demand.class} instead`), EXIT.IMPOSSIBLE);
      }
      if (demand && ((!isLong(parent.demand) && demand.cores > parent.demand.cores) || demand.memory > parent.demand.memory)) {
        throw new LeaseRefusal(`${resource}: a nested job asks for more than its enclosing claim ${parent.id}`, EXIT.IMPOSSIBLE);
      }
      return { nested: true };
    }
    const trap = parents.find(claim => excludes(claim.pool, claim.demand, resource, demand));
    if (trap) {
      const held = trap.demand ? `${trap.pool} ${trap.demand.class}` : trap.pool;
      throw new LeaseRefusal(`${resource}: this job would wait for its own enclosing claim ${trap.id} (${held}). ` +
        'Run it outside that job, or take this lease around the outer job instead.', EXIT.IMPOSSIBLE);
    }
    return null;
  }

  // A first use finds no folder; watching needs one. If arming fails part-way the
  // watches already open are closed before the error leaves the lock.
  arm() {
    const watches = [];
    try {
      for (const pool of [...resources, pending]) {
        const folder = this.folder(pool);
        mkdirSync(folder, { recursive: true });
        watches.push(this.os.watch(folder));
      }
      return watches;
    } catch (error) { this.disarm(watches); throw error; }
  }

  disarm(watches) { for (const watch of watches) this.os.unwatch(watch); }

  async run(resource, command, waiting, demand = null) {
    const { nested, id, job } = this.acquire(resource, waiting, demand);
    if (nested) return start([hidden, ...command]).done;
    try {
      this.appointKeeper(resource, id);
      return await start([worker, this.directory, resource, id, ...command]).done;
    } finally { this.drain(resource, id, job); }
  }

  // A tool that stops a whole process tree ends the monitor, the launcher and the job together, and then nobody holds
  // the Job open to say it is empty. The keeper does: started through a process that has ended, it is in no tree.
  // It is a help, not a condition: if it cannot be had the job runs, and such a stop is released by hand.
  appointKeeper(resource, id) {
    try {
      const { stdout } = spawnSync(process.execPath, [keeper, 'start', this.directory, resource, id],
        { cwd: this.directory, encoding: 'utf8', windowsHide: true, timeout: 10_000 });
      const found = this.os.process(Number(stdout), current => current);
      if (found) this.locked(resource, rows => this.save(resource, { ...rows.find(row => row.id === id), keeper: found }));
    } catch { /* no keeper */ }
  }

  // Outside the Job, with a handle to it. Until the monitor ends there is nothing to do; then the claim goes when
  // Windows says the Job is empty, or is already gone. The keeper of a long run also sees to its cap all that time.
  keep(resource, id, holding) {
    const job = this.os.job(`${this.prefix}-${id}`);
    const claim = job && this.locked(resource, rows => rows.find(row => row.id === id));
    if (!claim) return;
    holding();
    const wait = member => isLong(claim.demand) ? this.long.rest(member) : this.os.waitFor(member);
    wait(claim.monitor);
    this.drain(resource, id, job, wait);
  }

  // The launcher joins before it can create any work. The monitor retains its
  // handle even if this process is killed between a spawn and the next snapshot.
  // That of a long run stays outside: it takes the lock, and the Job may be held back.
  async launch(resource, id, command) {
    const { job, long } = this.locked(resource, rows => {
      const row = rows.find(claim => claim.id === id);
      if (!row || row.launcher) throw new Error('invalid launcher handoff');
      const handle = this.os.job(`${this.prefix}-${id}`);
      if (!handle) throw new Error('monitor disappeared before handoff');
      try {
        if (!isLong(row.demand)) this.os.join(handle);
        const launcher = this.os.process(process.pid, current => current);
        if (!launcher) throw new Error('lease launcher unidentified');
        this.save(resource, { ...row, launcher });
        return { job: handle, long: isLong(row.demand) };
      } catch (error) { this.os.close(handle); throw error; }
    });
    try {
      const { child, done } = long ? start([hiddenInJob, ...command], { ...process.env, [JOB_VARIABLE]: `${this.prefix}-${id}` })
        : start([hidden, ...command]);
      this.snapshot(resource, id, job, false, long && child.pid);
      return await done;
    } finally { this.drain(resource, id, job); }
  }

  // `step` is the process of a long run that is about to join. Until it has, and then until they end, it and the
  // launcher show that there is work, though neither need be in the Job.
  snapshot(resource, id, job, draining = false, step = null) {
    return this.locked(resource, rows => {
      const row = rows.find(claim => claim.id === id);
      if (!row) return null;
      const alive = member => this.os.process(member.pid, current => current.started === member.started ? current : null);
      const outside = !isLong(row.demand) ? [] : [row.launcher, ...row.members].filter(Boolean).map(alive)
        .concat(step ? this.os.process(step, current => current) : []).filter(Boolean);
      const others = unique([...this.os.members(job), ...outside]).filter(m => m.pid !== process.pid);
      // A member may have forked and exited between enumeration and OpenProcess.
      // Only a second kernel count with no possible parent authorises release.
      if (!others.length && this.os.pids(job).some(pid => pid !== process.pid)) return 'changed';
      if (draining && !others.length) this.drop(resource, id);
      else this.save(resource, { ...row, members: unique([...row.members, ...others]) });
      return others[0];
    });
  }

  drain(resource, id, job, wait = member => this.os.waitFor(member)) {
    try {
      for (;;) {
        const next = this.snapshot(resource, id, job, true);
        if (!next) return;
        if (next !== 'changed') wait(next);
      }
    } finally { this.os.close(job); }
  }
}
