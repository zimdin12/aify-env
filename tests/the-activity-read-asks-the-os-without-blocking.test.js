// The activity read asks the OS about an agent's pid through the daemon's ProcessProbeCache, never by a synchronous
// PowerShell: that one held the event loop, and every herdr pane on it, for about a second per idle source per pass.
// An answer that never blocks must still arrive: the witness is taken once the background probe lands, and a pid
// reused after its agent ended passes for that agent only until the next probe lands, never after.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { ProcessProbeCache, probeProcesses } from '../lib/process-probe.mjs';
import { ActivityRetirement } from '../lib/plugins/aify-dashboard/activity-retirement.mjs';
import { reclamationFixture, commit } from './_activity-reclamation-fixture.mjs';
import { prerequisite } from './_activity-fixture.mjs';

/** Counts each synchronous powershell.exe the process starts, through the binding process-probe.mjs imports. */
function syncPowerShells(t) {
  const childProcess = createRequire(import.meta.url)('node:child_process');
  const original = childProcess.spawnSync;
  let count = 0;
  childProcess.spawnSync = function (file, ...rest) {
    if (/powershell/i.test(String(file))) count += 1;
    return original.call(this, file, ...rest);
  };
  syncBuiltinESMExports();
  t.after(() => { childProcess.spawnSync = original; syncBuiltinESMExports(); });
  return { taken: () => { const seen = count; count = 0; return seen; } };
}

const checkpointed = (f, file) => JSON.parse(fs.readFileSync(f.checkpoint)).sources[path.basename(file)] ?? null;

test('a setup failure leaves the owned helper enrolled in cooperative cleanup', { skip: prerequisite }, async t => {
  const hooks = [];
  const f = await reclamationFixture({ name: t.name, after: fn => hooks.push(fn) });
  const failure = new Error('planted after spawn');
  let launch;
  try {
    await assert.rejects(f.owner(owned => { launch = owned; throw failure; }), error => error === failure);
    assert.ok(launch?.child.pid, 'setup fault reached an owned child');
    await hooks[0]();
    assert.equal(launch.child.exitCode, 0, 'the enrolled cleanup must release the owned child after failed setup');
  } finally {
    try { await launch?.end(); } // Independent cooperative release even if the enrollment control fails.
    finally { for (const close of hooks.slice(1)) await close(); }
  }
});

test('Linux retirement requires a bound birth and strictly later scoped evidence to declare END', () => {
  const lifetime = '00000000-0000-4000-8000-000000000001';
  const source = { agentId: 'fixture', instanceId: 'fixture', incarnation: lifetime };
  const current = { agentId: source.agentId, instance: source.instanceId, lifetime, pid: 41, writtenAtUs: 2000 };
  const startToken = { version: 1, platform: 'linux', bootId: lifetime, pid: current.pid, startTicks: '100' };
  const birthScope = { bootId: lifetime, pidScope: 'pid:[1]' };
  const native = { alive: true, createdAtUs: null, platform: 'linux', startToken, birthScope };
  let answer = native;
  const retirement = new ActivityRetirement({ agents: { rawIdentity: () => ({ current, conflict: false, unknown: false }) },
    probe: pids => { assert.deepEqual(pids, [current.pid]); return new Map([[current.pid, answer]]); } });
  assert.equal(retirement.observe(source), null, 'a bare PID cannot claim the probed birth');
  current.startToken = { ...startToken, startTicks: '99' };
  assert.equal(retirement.observe(source), null, 'mismatched owner token cannot witness');
  current.startToken = startToken;
  const observation = retirement.observe(source);
  assert.deepEqual(observation?.witness.startToken, startToken, 'the exact bound Linux birth is witnessed');
  const reopened = JSON.parse(JSON.stringify({ source, ...observation }));
  const ended = value => { answer = value; return retirement.ended(reopened); };
  assert.equal(ended(native), false, 'the very same birth may not be reclaimed');
  assert.equal(ended({ ...native, startToken: { ...startToken, startTicks: '101' } }), true, 'same PID and newer ticks prove a replacement');
  assert.equal(ended({ ...native, startToken: { ...startToken, startTicks: '99' } }), false, 'an earlier tick is not a replacement');
  assert.equal(ended({ ...native, startToken: { ...startToken, startTicks: '-1' } }), false, 'malformed ticks prove nothing');
  assert.equal(ended({ alive: false, birthScope }), true, 'scoped ESRCH proves absence');
  assert.equal(ended({ alive: false }), false, 'bare ESRCH has no boot or PID scope');
  assert.equal(ended({ alive: false, birthScope: { ...birthScope, bootId: '00000000-0000-4000-8000-000000000002' } }), false, 'a reboot retains old bytes');
  assert.equal(ended({ alive: false, birthScope: { ...birthScope, pidScope: 'pid:[2]' } }), false, 'a different PID scope retains old bytes');
  assert.equal(ended({ alive: null, birthScope }), false, 'an unreadable probe is not retirement');
  assert.equal(retirement.ended({ ...reopened, witness: { ...reopened.witness, createdAtUs: 1000 } }), false, 'mixed witness layouts are refused');
});
/** A consumer whose agents port answers from `cache`, as the daemon's does. */
const throughCache = (f, cache) => () => f.open({ agents: { rawIdentity: id => f.agents.rawIdentity(id),
  processes: (pids, options) => cache.answers(pids, options) } });

test('the production pass asks through the daemon\'s cache: no read blocks, the witness arrives within one probe, and the ended source is reclaimed',
  { skip: prerequisite || (process.platform !== 'win32' && 'the OS probe answers only on Windows') }, async t => {
    const cache = new ProcessProbeCache(); cache.serve();
    const f = await reclamationFixture(t, { processes: (pids, options) => cache.answers(pids, options) });
    const owner = await f.owner(), file = f.append(f.record(owner.lifetime));
    const spawned = syncPowerShells(t);
    probeProcesses([process.pid]);
    assert.equal(spawned.taken(), 1, 'positive control: the spy sees a synchronous probe');

    await f.pass();
    assert.equal(checkpointed(f, file)?.offset > 0, true, 'the record was read and shipped');
    assert.equal(checkpointed(f, file).witness, null, 'the pid was never probed, and the read did not wait for it');
    // ProcessProbeCache.answers puts an unanswered pid on `stale` and starts `refresh(stale)`; this waits for that probe.
    await cache.refresh([]);
    await f.pass();
    const witness = checkpointed(f, file)?.witness;
    assert.deepEqual({ pid: witness?.pid, createdAtUs: witness?.createdAtUs }, { pid: owner.child.pid, createdAtUs: owner.createdAtUs },
      'the idle source is witnessed once that probe has landed');
    assert.equal(spawned.taken(), 0, 'no read probed synchronously');
    const stamp = () => ({ bytes: fs.readFileSync(f.checkpoint).toString('base64'), mtime: fs.statSync(f.checkpoint, { bigint: true }).mtimeNs });
    const saved = stamp(); await f.pass();
    assert.deepEqual(stamp(), saved, 'the witness is saved once: the next idle pass leaves the checkpoint unwritten');

    await owner.end(); spawned.taken();
    for (let i = 0; i < 4 && fs.existsSync(file); i++) await f.pass();
    assert.equal(fs.existsSync(file), false, 'the ended source is reclaimed through the production wiring');
    assert.equal(spawned.taken(), 0, 'nor did reclaiming it');
  });

// The moved lifecycle cache/onStopChange payload is asserted once by daemon-boot.test.js's real API case.

test('a pid reused after its agent ended keeps its old answer until the next probe lands, and only then is the source reclaimed',
  { skip: prerequisite }, async t => {
    // The OS, scripted: the pid stays alive by signal 0 throughout, and its birth changes when it is reused.
    let born = null, nowMs = 0;
    const probes = [];
    const cache = new ProcessProbeCache({ state: () => 'alive', nowMs: () => nowMs,
      probe: async pids => { probes.push(pids); return new Map(pids.map(pid => [pid, { alive: true, createdAtUs: born, commandLine: null }])); } });
    cache.serve();
    const f = await reclamationFixture(t);
    const owner = await f.owner(), file = f.append(f.record(owner.lifetime));
    // The clock starts after the record was written, as a real one would: an answer older than the record is never taken.
    born = owner.createdAtUs; nowMs = Math.floor(f.agents.rawIdentity('agent-1').current.writtenAtUs / 1000) + 1;
    const open = throughCache(f, cache);

    const c = open(); commit(c, c.read());
    assert.equal(checkpointed(f, file).witness, null, 'nothing was answered yet');
    await cache.refresh([]);
    assert.equal(open().read().token, null, 'an idle live source ships nothing');
    assert.equal(checkpointed(f, file).witness?.createdAtUs, owner.createdAtUs, 'the witness taken on that idle read was kept');

    await owner.end();
    born = owner.createdAtUs + 1;
    nowMs += 10_000;
    assert.equal(open().read().token, null, 'inside the window the kept answer stands for the reused pid: reclamation waits');
    assert.equal(probes.length, 1, 'and no probe was started');
    nowMs += 25_000;
    assert.equal(open().read().token, null, 'past it a probe starts, and the read does not wait for it: reclamation still waits');
    assert.equal(probes.length, 2, 'that probe was started');
    await cache.refresh([]);

    const last = open(), terminal = last.read();
    assert.equal(terminal.gaps[0]?.reason, 'reclaimed', 'the landed probe shows a different birth: the agent has ended');
    commit(last, terminal); open().read();
    assert.equal(fs.existsSync(file), false, 'and the source is reclaimed');
  });

test('a pid whose previous holder the cache still remembers is witnessed by its own birth, never by that holder\'s',
  { skip: prerequisite }, async t => {
    // The OS, scripted, on a clock the test moves: the pid's previous holder was answered just before this lifetime's
    // record was written, and is still inside the cache's window when the source is first read.
    let born = null, nowMs = 0;
    const cache = new ProcessProbeCache({ state: () => 'alive', nowMs: () => nowMs,
      probe: async pids => new Map(pids.map(pid => [pid, { alive: true, createdAtUs: born, commandLine: null }])) });
    cache.serve();
    const f = await reclamationFixture(t);
    const owner = await f.owner(), file = f.append(f.record(owner.lifetime));
    const writtenAtMs = Math.floor(f.agents.rawIdentity('agent-1').current.writtenAtUs / 1000);
    nowMs = writtenAtMs - 5_000; born = owner.createdAtUs - 1;
    cache.answers([owner.child.pid]); await cache.refresh([]);
    nowMs = writtenAtMs + 5_000; born = owner.createdAtUs;
    const open = throughCache(f, cache);

    const c = open(); commit(c, c.read());
    assert.equal(checkpointed(f, file).witness, null, 'the previous holder\'s answer is not taken for this lifetime');
    await cache.refresh([]);
    open().read();
    assert.equal(checkpointed(f, file).witness?.createdAtUs, owner.createdAtUs, 'the witness is the birth a probe after the record found');
  });
