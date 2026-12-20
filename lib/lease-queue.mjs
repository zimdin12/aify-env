// A benchmark or exclusive job that cannot start at once queues a marker, so heavy and
// gpu jobs that arrive later wait behind it instead of starving it. One marker per
// waiting solo job, <directory>/pending/<marker id>.json, read and written only under
// the lease mutex. Markers are served in seq order, first come first served.
//
// A marker counts while its waiter (PID plus creation time) is alive. A waiter proved
// gone, or a marker from an earlier boot, is removed by the next admission: a killed
// waiter never runs its cleanup. A waiter that cannot be checked keeps its marker and
// blocks, and nothing waits for it, since nothing could tell when it ends.
import { readFileSync, readdirSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

export const folder = 'pending';
export const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const identity = row => Number.isInteger(row?.pid) && row.pid > 0 && row.pid <= 0xffffffff &&
  typeof row.started === 'string' && /^[1-9][0-9]*$/.test(row.started);

// The markers a request must let go first: every one for a heavy or gpu request, and
// for a solo request that has queued, only those queued before it.
export const ahead = (markers, mine) => mine ? markers.filter(marker => marker.seq < mine.seq) : markers;

export class LeaseQueue {
  // `lease` supplies the receipt folders and files, its boot, and process inspection.
  constructor(lease) { this.lease = lease; }

  // This boot's markers in seq order, each live, dead or unknown. With prune, a marker
  // from an earlier boot or of a waiter proved gone is removed instead.
  read(prune) {
    let names;
    try { names = readdirSync(this.lease.folder(folder)); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    const markers = [];
    for (const name of names) {
      const id = name.slice(0, -'.json'.length);
      if (!name.endsWith('.json') || !uuid.test(id)) continue; // an interrupted write's .tmp is no marker
      const file = this.lease.file(folder, id);
      let row;
      try { row = JSON.parse(readFileSync(file, 'utf8')); } catch { throw new Error('invalid lease marker'); }
      if (row?.resource !== folder || row.id !== id || typeof row.boot !== 'string' || !/^[a-f0-9]{32}$/.test(row.boot) ||
          !identity(row.waiter) || !Number.isSafeInteger(row.seq) || row.seq < 1 || !this.lease.solo(row.demand)) {
        throw new Error('invalid lease marker');
      }
      const state = row.boot === this.lease.os.boot ? this.state(row.waiter) : 'earlier boot';
      if (prune && (state === 'dead' || state === 'earlier boot')) unlinkSync(file);
      else if (state !== 'earlier boot') markers.push({ id, seq: row.seq, demand: row.demand, waiter: row.waiter, state });
    }
    return markers.sort((a, b) => a.seq - b.seq);
  }

  state(waiter) {
    try {
      return this.lease.os.process(waiter.pid, current => current.started === waiter.started ? current : null) ? 'live' : 'dead';
    } catch { return 'unknown'; }
  }

  // Behind every marker already read, so after the last of them.
  publish(markers, demand) {
    const waiter = this.lease.os.process(process.pid, ({ pid, started }) => ({ pid, started }));
    if (!waiter) throw new Error('lease waiter unidentified');
    const marker = { id: randomUUID(), waiter, demand, seq: 1 + Math.max(0, ...markers.map(row => row.seq)) };
    this.lease.save(folder, marker);
    return marker;
  }

  remove(id) {
    try { unlinkSync(this.lease.file(folder, id)); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}
