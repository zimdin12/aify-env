// Actual approved observer paused after O_APPEND open, not fake filesystem or PID evidence.
// This proves honest declared tail loss, not actual Claude/ConPTY launch or a real receiver.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { reclamationFixture } from './_activity-reclamation-fixture.mjs';
import { prerequisite, until } from './_activity-fixture.mjs';
import { ProcessIdentityProbe } from '../lib/process-identity.mjs';
import { ProcessProbeCache } from '../lib/process-probe.mjs';
import { ActivityRetirement } from '../lib/plugins/aify-dashboard/activity-retirement.mjs';
const gone = pid => { try { process.kill(pid, 0); return false; } catch (e) { assert.equal(e.code, 'ESRCH'); return true; } };

test('production plugin declares and ACKs reclaimed tail before removing a source with a real async hook still at writeSync', { skip: prerequisite }, async t => {
  const lifetime = randomUUID(), instance = 'reclamation-instance', agentId = 'agent-1';
  const identity = new ProcessIdentityProbe(), linux = process.platform === 'linux';
  const cache = linux ? new ProcessProbeCache({ identity }) : null;
  cache?.serve();
  const native = pids => identity.probeSync(pids, { birthEvidence: linux });
  let endControl;
  const processes = (pids, options) => {
    const answers = cache ? cache.answers(pids, options) : native(pids);
    if (options?.birthEvidence && endControl && answers.has(endControl.pid)) answers.set(endControl.pid, endControl.answer);
    return answers;
  };
  assert.equal(native([process.pid]).get(process.pid)?.alive, true, 'native process probe sees the test worker');
  let cleanup = async () => {};
  t.after(async () => cleanup()); // Runs before fixture root teardown.
  // This test starts its own Bash owner, outside the fixture's scripted process map.
  const f = await reclamationFixture(t, { processes });
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(AIFY_|HERDR_|COMMS_|AGENT_STATE_)/i.test(k) || ['NODE_OPTIONS', 'HERMES_SESSION_ID'].includes(k.toUpperCase())) delete env[k];
  Object.assign(env, { ACTIVITY_LIFETIME_BOX: f.root.replaceAll('\\', '/'), AIFY_FILE_ACTIVITY: '1', AIFY_AGENT_ID: agentId,
    AIFY_ENV_INSTANCE: instance, AIFY_LIFETIME: lifetime, AIFY_AGENT_LEASE_DIR: f.leases,
    ACTIVITY_NATIVE_NODE: process.execPath.replaceAll('\\', '/'),
    ACTIVITY_LIFETIME_PRELOAD: new URL('./data/activity-reclamation-lifetime-preload.mjs', import.meta.url).href,
    AIFY_WRAPPER_REPO: process.env.AIFY_WRAPPER_REPO.replaceAll('\\', '/') });
  const input = Buffer.from(JSON.stringify({ lifetime, instance, env, interpreter: process.execPath,
    ownerScript: 'tests/data/activity-reclamation-lifetime-owner.sh' }));
  const inputFile = path.join(f.root, 'observer-input.json'); fs.writeFileSync(inputFile, input);
  const sha = v => createHash('sha256').update(v).digest('hex'); const before = sha(input);
  const shell = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash';
  const script = fileURLToPath(new URL('./data/activity-reclamation-lifetime-owner.sh', import.meta.url)).replaceAll('\\', '/');
  const owner = spawn(shell, [script], { env, stdio: 'ignore', windowsHide: true });
  const closed = new Promise(resolve => owner.once('close', resolve));
  await once(owner, 'spawn'); // A failed launch creates no owner and must not stop fixture teardown.
  let ready = null;
  cleanup = async () => {
    fs.writeFileSync(path.join(f.root, 'exit-owner'), '1'); fs.writeFileSync(path.join(f.root, 'release-writer'), '1');
    assert.equal(await closed, 0);
    if (ready) await until(() => gone(ready.pid), 'exact owned native observer gone before root teardown', 10000);
  };
  await until(() => fs.existsSync(path.join(f.root, 'writer-ready.json')), 'real observer reaches actual writeSync after O_APPEND open', 15000);
  ready = JSON.parse(fs.readFileSync(path.join(f.root, 'writer-ready.json')));
  assert.equal(ready.version, process.version); assert.equal(ready.executable, process.execPath);
  const live = native([owner.pid, ready.pid, process.pid]);
  assert.equal(live.get(process.pid)?.alive, true); assert.equal(live.get(owner.pid)?.alive, true); assert.equal(live.get(ready.pid)?.alive, true);
  const startToken = linux ? identity.captureChild(owner) : null;
  if (linux) assert.deepEqual(startToken, live.get(owner.pid).startToken, 'owned Bash birth is captured by its parent');
  const writtenAtUs = Date.now() * 1000;
  f.stateHost.startManaged({ agentId, instance, lifetime, pid: owner.pid, handle: 'owned-bash', writtenAtUs,
    ...(startToken ? { startToken } : {}) });
  if (cache) {
    await until(() => Date.now() > writtenAtUs / 1000, 'next clock tick can supply fresh identity');
    await cache.refresh([owner.pid]);
  }
  await f.pass(); assert.equal(f.bodies.length, 1); assert.equal(f.bodies[0].events.length, 1, 'real first CLI observer frame committed');
  if (linux) {
    const stored = Object.values(JSON.parse(fs.readFileSync(f.checkpoint)).sources)[0];
    assert.deepEqual(stored.witness?.startToken, startToken, 'native Linux birth was persisted, not skipped');
    assert.equal(stored.linuxPidScope, live.get(owner.pid).birthScope.pidScope);
  }
  assert.equal(f.stateHost.retirementProof([lifetime]).holds, false);
  fs.writeFileSync(path.join(f.root, 'exit-owner'), '1'); assert.equal(await closed, 0);
  assert.equal(f.stateHost.endManaged(lifetime).ended, true); assert.equal(f.stateHost.retirementProof([lifetime]).holds, true);
  assert.equal(gone(owner.pid), true); assert.equal(gone(ready.pid), false, 'real async hook outlives authoritative lifetime END');
  if (cache) {
    assert.equal(cache.answers([owner.pid], { birthEvidence: true }).get(owner.pid)?.alive, null,
      'signal zero alone must not qualify activity END before the scoped native probe');
    await cache.refresh([owner.pid]);
    const ended = cache.answers([owner.pid], { birthEvidence: true }).get(owner.pid);
    assert.equal(ended?.alive, false, 'the scoped native absence is available after the background probe');
    assert.deepEqual(ended.birthScope, live.get(owner.pid).birthScope);
  }
  await f.pass(); const tail = f.bodies.at(-1);
  assert.equal(tail.coverage.gaps[0]?.reason, 'reclaimed', 'tail is explicitly possibly incomplete, never complete');
  const source = Object.values(JSON.parse(fs.readFileSync(f.checkpoint)).sources)[0];
  assert.equal(source.retirement.phase, 'acked'); assert.equal(source.retirement.ackGeneration, tail.coverage.generation);
  const names = () => fs.readdirSync(f.directory).filter(n => n.endsWith('.jsonl'));
  if (linux) {
    const birth = live.get(owner.pid);
    // Comparison control using a real token, not observed kernel PID recycling.
    const later = { ...birth, startToken: { ...startToken, startTicks: String(BigInt(startToken.startTicks) + 1n) } };
    assert.equal(new ActivityRetirement({ probe: () => new Map([[owner.pid, later]]) }).ended(source), true);
    const ackedBytes = fs.readFileSync(f.checkpoint);
    const ackedNames = names();
    for (const [label, answer] of [
      ['unreadable', { alive: null }],
      ['unscoped absence', { alive: false }],
      ['different boot', { alive: false, birthScope: { ...birth.birthScope, bootId: randomUUID() } }],
    ]) {
      endControl = { pid: owner.pid, answer };
      await f.pass();
      assert.deepEqual(names(), ackedNames, `${label} cannot unlink after ACK`);
      assert.deepEqual(fs.readFileSync(f.checkpoint), ackedBytes, `${label} cannot advance retirement`);
    }
    endControl = undefined;
  }
  await f.pass(); const removedBeforeRelease = names().length === 0;
  if (linux) assert.equal(removedBeforeRelease, true, 'Linux unlinks only after scoped END and ACK while the hook still holds the inode');
  fs.writeFileSync(path.join(f.root, 'release-writer'), '1');
  await until(() => fs.existsSync(path.join(f.root, 'writer-exited.json')), 'real observer finishes its actual append', 10000);
  await until(() => gone(ready.pid), 'native observer exits', 10000);
  // On Windows sharing refusal retains the file; an allowed unlink can lose this open-inode tail.
  if (names().length) {
    await f.pass();
    assert.ok(f.bodies.some(b => b.events.some(e => e.path.raw === 'after-end.txt')), 'retained file late frame is captured');
  } else assert.ok(f.bodies.some(b => b.coverage.gaps.some(g => g.reason === 'reclaimed')), 'unlinked tail has an ACKed declared gap');
  // Finish any retained-file retry, then reopen this exact deterministic source with the real CLI.
  for (let i = 0; i < 3 && names().length; i++) await f.pass();
  assert.equal(names().length, 0, 'old segment retired before fresh-open callback');
  const freshEnv = { ...env }; delete freshEnv.ACTIVITY_LIFETIME_PRELOAD;
  const freshInput = JSON.stringify({ session_id: 'lifetime-fixture-session', cwd: 'C:/fixture/project',
    tool_name: 'Read', tool_input: { file_path: 'fresh-open-after-unlink.txt' } });
  fs.writeFileSync(path.join(f.root, 'fresh-observer-input.json'), freshInput);
  const fresh = spawnSync(process.execPath, [path.join(env.AIFY_WRAPPER_REPO, 'bin/aify-tool-event.mjs'), 'success'],
    { env: freshEnv, input: freshInput, encoding: 'utf8', timeout: 15000 });
  assert.equal(fresh.status, 0, fresh.stderr); assert.equal(names().length, 1, 'real callback recreates same-name file');
  await f.pass();
  const recreated = f.bodies.at(-1);
  assert.equal(recreated.events[0]?.path.raw, 'fresh-open-after-unlink.txt', 'new file identity is consumed, not skipped by retired offset');
  assert.ok(recreated.coverage.generation > tail.coverage.generation);
  assert.equal(sha(fs.readFileSync(inputFile)), before, 'generated native inputs remain byte-identical');
  const report = { runtime: process.version, observerPid: ready.pid, observerCreatedAtUs: live.get(ready.pid).createdAtUs,
    ownerPid: owner.pid, ownerCreatedAtUs: live.get(owner.pid).createdAtUs, removedBeforeRelease,
    terminalGap: tail.coverage.gaps[0], ackGeneration: tail.coverage.generation,
    generatedInputSha256Before: before, generatedInputSha256After: sha(fs.readFileSync(inputFile)),
    ownerGone: gone(owner.pid), observerGone: gone(ready.pid), limitations: 'Owned Bash/native observer fixture; HTTP stub, not Claude/ConPTY or dashboard.' };
  fs.writeFileSync(path.join(f.root, 'tail-receipt.json'), JSON.stringify(report));
});
