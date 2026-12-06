// Consumer-owned END witnesses and physical effects. No writer exclusion is claimed.
import fs from 'node:fs';
import path from 'node:path';
import { verifyLifetime } from '../../resident-lifetimes.mjs';
import { linuxStartTokenFrom, sameLinuxStartToken, validLinuxPidScope } from '../../linux-process-token.mjs';
import { regularFile, readSegment } from './activity-state.mjs';
import { digest, fileIdentity, validWitness } from './activity-raw.mjs';
const uuid = v => typeof v === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v);
export class ActivityRetirement {
  // The OS is asked through the daemon's agents port, whose answer never blocks (ProcessProbeCache): a synchronous
  // PowerShell here held the event loop, and every herdr pane on it, for about a second per idle source per pass. No probe
  // answers nothing, so nothing is witnessed and nothing is reclaimed.
  constructor({ agents, probe = agents?.processes }) { this.agents = agents; this.probe = probe; }
  answer(pid, options) { return typeof this.probe === 'function' ? this.probe([pid], options).get(pid) : undefined; }
  observe(source) {
    if (!uuid(source.incarnation) || typeof this.agents?.rawIdentity !== 'function') return null;
    const raw = this.agents.rawIdentity(source.agentId), current = raw?.current;
    if (raw?.unknown !== false || raw?.conflict !== false || !current
      || current.agentId !== source.agentId || current.instance !== source.instanceId
      || current.lifetime !== source.incarnation || !Number.isSafeInteger(current.pid) || current.pid <= 0
      || (current.harness !== undefined && current.harness !== source.runtime)
      || !Number.isSafeInteger(current.writtenAtUs)) return null;
    // Only an answer probed after this lifetime's record was written: an older one, still inside the cache's window, may
    // be the pid's previous holder, whose birth would end this live agent's source at the next probe.
    const { pid } = current;
    const birthEvidence = Object.hasOwn(current, 'startToken');
    const fresh = this.answer(pid, { writtenAtMs: new Map([[pid, Math.floor(current.writtenAtUs / 1000)]]), birthEvidence });
    if (fresh?.alive !== true) return null;
    const bound = { agentId: source.agentId, instance: source.instanceId, lifetime: source.incarnation, pid };
    if (birthEvidence || fresh.platform === 'linux') {
      const startToken = linuxStartTokenFrom(current.startToken, pid);
      const scope = fresh.birthScope;
      if (!startToken || fresh.platform !== 'linux' || !sameLinuxStartToken(startToken, fresh.startToken, pid)
        || scope?.bootId !== startToken.bootId || !validLinuxPidScope(scope.pidScope)) return null;
      return { witness: { ...bound, startToken }, linuxPidScope: scope.pidScope };
    }
    if (!Number.isSafeInteger(fresh.createdAtUs) || fresh.createdAtUs <= 0
      || (current.createdAtUs !== undefined && current.createdAtUs !== fresh.createdAtUs)) return null;
    return { witness: { ...bound, createdAtUs: fresh.createdAtUs } };
  }
  ended(s) {
    const { witness, linuxPidScope } = s;
    if (!validWitness(witness, s.source)) return false;
    if (!witness.startToken) return verifyLifetime(witness, this.answer(witness.pid), witness.createdAtUs).verified === 'no';
    if (!validLinuxPidScope(linuxPidScope)) return false;
    const fresh = this.answer(witness.pid, { birthEvidence: true });
    const saved = witness.startToken, scope = fresh?.birthScope;
    if (scope?.bootId !== saved.bootId || scope.pidScope !== linuxPidScope) return false;
    if (fresh.alive === false) return true; // A scoped native absence, not the cache's bare liveness shortcut.
    const observed = linuxStartTokenFrom(fresh.startToken, witness.pid);
    return fresh.alive === true && fresh.platform === 'linux' && observed?.bootId === saved.bootId
      && BigInt(observed.startTicks) > BigInt(saved.startTicks);
  }
  marker(file) {
    const stat = regularFile(file.replace(/\.jsonl$/, '.loss'));
    if (!stat) return null;
    if (stat.size !== 1 || fs.readFileSync(file.replace(/\.jsonl$/, '.loss'), 'utf8') !== '?') throw Error('invalid-marker');
    return fileIdentity(stat);
  }
  unchanged(s, file) {
    const stat = regularFile(file);
    return stat && fileIdentity(stat) === s.identity && stat.size === s.offset && s.checked === s.offset
      && digest(readSegment(file, stat)) === s.prefix;
  }
  reclaim(state, name, storage, directory) {
    const s = state.sources[name], r = s.retirement, file = path.join(directory, name);
    if (!r || r.phase === 'pending') return false;
    if (r.phase === 'raw-removed') {
      // This phase exists only after our unlink returned and its outcome was durably recorded.
      if (regularFile(file) || this.marker(file)) return false;
      delete state.sources[name]; storage.save(state); return true;
    }
    // Missing after an intent is ambiguous, not evidence that our unlink succeeded before a crash.
    if (!regularFile(file)) throw Error('retirement-outcome-unknown');
    if (s.stage || r.ackGeneration !== r.generation || !this.unchanged(s, file) || !this.ended(s)) return false;
    const marker = this.marker(file);
    if (r.phase === 'acked' && r.marker !== null && marker === null) throw Error('retirement-marker-outcome-unknown');
    if (r.phase === 'acked' ? marker !== r.marker : marker !== null) return false;
    if (marker && (!s.latches.includes('loss') || s.lossIdentity !== marker)) return false;
    if (r.phase === 'acked' && marker) {
      if (!this.remove(file.replace(/\.jsonl$/, '.loss'))) return false;
      r.phase = 'marker-removed'; storage.save(state);
    }
    // The in-flight hook tail can race these last checks. Its terminal gap has already committed.
    if (!this.unchanged(s, file) || !this.ended(s) || this.marker(file) !== null) return false;
    if (!this.remove(file)) return false;
    r.phase = 'raw-removed'; storage.save(state);
    delete state.sources[name]; storage.save(state); return true;
  }
  remove(file) {
    try { fs.unlinkSync(file); return true; }
    catch (e) { if (['EBUSY', 'EPERM', 'EACCES'].includes(e.code)) return false; throw e; }
  }
}
