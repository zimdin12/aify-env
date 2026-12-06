import fs from 'node:fs';

// In the private, fresh fixture directory, the final path is the parent's readiness signal.
export function publishOwnedPids(file, pids, io = fs) {
  const staged = `${file}.tmp`;
  io.writeFileSync(staged, JSON.stringify(pids), { flag: 'wx', mode: 0o600 });
  io.renameSync(staged, file);
}

// A successful open, not a separate existence check, supplies the record used by the parent.
export function readOwnedPids(file, io = fs) {
  let raw;
  try { raw = io.readFileSync(file, 'utf8'); }
  catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  const row = JSON.parse(raw);
  if (!row || ![row.worker, row.grandchild].every(pid => Number.isSafeInteger(pid) && pid > 0) || row.worker === row.grandchild) {
    throw new Error('invalid owned PID record');
  }
  return { worker: row.worker, grandchild: row.grandchild };
}
