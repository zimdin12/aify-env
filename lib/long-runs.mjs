// Runs of hours: class `long` of the host-heavy lease. Such a run keeps no other job waiting and waits for nothing but
// memory. It runs below normal priority, and while a benchmark runs its Job may use next to no processor time.
//
// WHY A CAP ON THE JOB, AND NOT ONLY A LOW PRIORITY (measured, #124): beside 30 low-priority processes that work through
// memory a timing took three times as long; with the cap it stayed within its normal spread. The cap reaches every
// process of the Job at once, ones started later too, suspends nothing and ends nothing. Nor is an affinity or priority
// limit of the Job used: those overwrite what a process chose for itself, and stay on it when they are taken off.
//
// WHO SETS AND LIFTS IT. `settle` works out from the claims whether a cap is due, under the lease's lock: when a benchmark
// or a long run is admitted, and when any claim goes. A cap outlives the process that set it, so the run's keeper settles
// too, whenever a receipt changes or a benchmark's process ends: that covers a benchmark that was killed, one of an
// aify-env that knows no long runs, and an attempt that failed.
//
// NOTHING IN THE JOB TAKES THE LEASE'S LOCK. Held back it could keep the lock for a while and delay everybody. So the
// launcher of a long run stays outside, and only the step below it joins (lease-long-command.mjs).
const pool = 'host-heavy';

/** Hundredths of a percent of all processors: 1%. A tenth of that made 5 ms of work, such as a short lock, take seconds. */
export const CAP = 100;
/** Tells the step that joins, and a lease command inside the run, which Job it is. */
export const JOB_VARIABLE = 'AIFY_LEASE_LONG_JOB';
export const isLong = demand => demand?.class === 'long';

// ON DISK a long claim is a heavy one of one core with a mark beside its demand. An aify-env from before this class
// refuses a class it does not know, and with it every command on the pool, and could not return its own claims either.
// This way it takes the run for a heavy job: its benchmark waits, in words, and its status names the claim.
export const toReceipt = row => isLong(row.demand) ? { ...row, long: true, demand: { class: 'heavy', cores: 1, memory: row.demand.memory } } : row;
export function fromReceipt(row) {
  if (row?.long === undefined) return row;
  if (row.long !== true || row.resource !== pool || row.demand?.class !== 'heavy') throw new Error('invalid lease record');
  return { ...row, demand: { class: 'long', cores: 0, memory: row.demand.memory } };
}

export class LongRuns {
  // `lease` supplies the claims, the lock, the watches and the native calls. `warn` says what could not be done.
  constructor(lease, warn = message => console.error(`aify-env lease: ${message}`)) {
    this.lease = lease;
    this.warn = warn;
  }

  // Cap every long run while a benchmark runs, and uncap it otherwise. The caller holds the lock. It never throws: a cap
  // that fails must end no run and keep no benchmark from starting. Returns a process of each running benchmark.
  settle() {
    let running = [];
    try {
      const claims = this.lease.claims(pool);
      const runs = claims.filter(row => isLong(row.demand));
      if (!runs.length) return [];
      const benchmarks = claims.filter(row => row.demand.class === 'benchmark').map(row => this.runner(row)).filter(Boolean);
      running = benchmarks.filter(runner => runner.pid);
      for (const row of runs) this.hold(row, benchmarks.length > 0);
    } catch (error) { this.warn(`cannot tell which long runs to hold back: ${error.message}`); }
    return running;
  }

  hold({ id }, due) {
    try { this.lease.os.cap(`${this.lease.prefix}-${id}`, due ? CAP : 0); }
    catch (error) {
      this.warn(`long run ${id} could not be ${due ? 'held back; it may disturb this benchmark' : 'let go on; it is still held back'}: ${error.message}`);
    }
  }

  // A process that shows this benchmark still runs, or null. One that cannot be checked counts as running.
  runner(row) {
    try {
      const { owner, members, unverified } = this.lease.inspect(row);
      return owner ?? members[0] ?? (unverified.length ? {} : null);
    } catch { return {}; }
  }

  // The keeper's wait for `member` to end, settling at every change on the way. If it cannot watch, it still waits.
  rest(member) {
    try { this.watch(member); }
    catch (error) {
      this.warn(`cannot watch for benchmarks: ${error.message}`);
      this.lease.os.waitFor(member);
    }
  }

  watch(member) {
    const { lease } = this, { os } = lease;
    const alive = () => os.process(member.pid, current => current.started === member.started ? current : null);
    while (alive()) {
      const watches = [];
      try {
        const running = os.locked(lease.mutex, () => { watches.push(...lease.arm()); return this.settle(); });
        os.waitAny([member, ...running].slice(0, 32), watches);
      } finally { lease.disarm(watches); }
    }
  }

  // What `lease status` and admission need to know of a long run: held back or not (null: unknown), and the memory in MiB
  // that its processes have already taken from what this host has available.
  state(job) {
    try { return { heldBack: this.lease.os.capped(job), used: this.lease.os.usage(this.lease.os.pids(job)) }; }
    catch { return { heldBack: null, used: { physical: 0, commit: 0 } }; }
  }

  // The long run this process is in, or null. Read without the lock: a held-back command must not take it.
  around() {
    const name = process.env[JOB_VARIABLE];
    if (!name?.startsWith(`${this.lease.prefix}-`)) return null;
    const job = this.lease.os.job(name);
    if (!job) return null;
    try {
      if (!this.lease.os.contains(job)) return null;
      const row = this.lease.receipt(pool, name.slice(this.lease.prefix.length + 1));
      return { pool, id: row.id, demand: row.demand, ...this.state(job) };
    } catch { return null; // released by hand: admission decides
    } finally { this.lease.os.close(job); }
  }
}
