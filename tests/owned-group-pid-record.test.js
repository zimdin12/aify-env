// Exercise the fixture's file handoff without starting a process or sending a signal.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { publishOwnedPids, readOwnedPids } from './test-data/owned-posix-group-pids.mjs';

// Give the reader an exact turn after open and after a short write to the real file.
function atEachWrite(finalPath, seen) {
  const observe = () => seen.push(fs.existsSync(finalPath) ? fs.readFileSync(finalPath, 'utf8') : null);
  return { ...fs, writeFileSync(file, text, options) {
    const fd = fs.openSync(file, options?.flag ?? 'w', options?.mode);
    try {
      observe();
      fs.writeSync(fd, text.slice(0, 5));
      observe();
      fs.writeSync(fd, text.slice(5));
    } finally { fs.closeSync(fd); }
  } };
}

test('PID readiness appears only after the entire record has been written', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owned-pid-record-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pids = { worker: 123, grandchild: 234 }, text = JSON.stringify(pids);
  const direct = path.join(dir, 'direct.json'), directReads = [];
  atEachWrite(direct, directReads).writeFileSync(direct, text);
  assert.deepEqual(directReads, ['', text.slice(0, 5)], 'direct-write control distinguishes empty from truncated');
  for (const raw of directReads) assert.throws(() => JSON.parse(raw), SyntaxError);
  assert.deepEqual(JSON.parse(fs.readFileSync(direct, 'utf8')), pids, 'completed direct write parses');

  const finalPath = path.join(dir, 'pids.json'), reads = [];
  publishOwnedPids(finalPath, pids, atEachWrite(finalPath, reads));
  assert.deepEqual(reads, [null, null], 'the parent cannot see the readiness path during either partial write');
  assert.deepEqual(readOwnedPids(finalPath), pids);
});

test('PID readiness retries absence only and uses the record from the successful open', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owned-pid-read-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'pids.json');
  assert.equal(readOwnedPids(file), null, 'ENOENT is not ready');
  const pids = { worker: 123, grandchild: 234 };
  publishOwnedPids(file, pids);
  assert.deepEqual(readOwnedPids(file), pids);
  assert.throws(() => readOwnedPids(file, { readFileSync() { throw Object.assign(new Error('denied'), { code: 'EACCES' }); } }), { code: 'EACCES' });
  fs.writeFileSync(file, '{"worker"');
  assert.throws(() => readOwnedPids(file), SyntaxError, 'a visible partial record is a fixture defect, never a retry');
  fs.writeFileSync(file, 'null');
  assert.throws(() => readOwnedPids(file), /invalid owned PID record/);
});
