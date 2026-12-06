// Service transport and terminal output belong to this plugin; the host owns admission and receipts.
import { HARNESS_RUNTIME } from '../../agent-definition-requests.mjs';
import { carryTerminal } from './terminal-controls.mjs';
import { composeRemoteLaunch, outsideRootsDetail } from '../../worker-launch.mjs';
import { rootsNow } from '../../workspace-roots.mjs';
import { awaitLauncherReady, startExitFailure } from '../../launcher-exit.mjs';

const nativeUuid = value => typeof value === 'string'
  && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

function boundFork(launch, request, agent) {
  if (!Object.hasOwn(launch, 'fork')) return;
  const { fork, sessionHandle, argv } = launch;
  if (agent.harness !== 'claude' || request.action !== 'spawn' || request.expectedLifetime !== null
    || !Array.isArray(argv) || argv.length !== 0 || !nativeUuid(fork?.sourceHandle) || !nativeUuid(sessionHandle)
    || fork.sourceHandle.toLowerCase() === sessionHandle.toLowerCase()) throw Error('lifecycle-fork-binding-invalid');
  return { sourceHandle: fork.sourceHandle, sessionHandle };
}

export class LifecycleLaunch {
  #deps;
  #prepared = new WeakSet();
  constructor(deps) { this.#deps = deps; }
  async prepare(environmentId, request, readingAgent) {
    const d = this.#deps;
    const answer = await d.api.prepareLifecycleLaunch(environmentId, request.id, d.machineId);
    const launch = answer?.launch;
    const listing = await d.definitions.list();
    const reading = listing?.definitions?.find(row => row.id === request.agentId);
    if (answer?.ok !== true || !launch || request.machineId !== d.machineId
      || listing.conflict || listing.enumerationFailed || listing.unreadable?.length
      || listing.storeId !== request.storeId || !reading?.agent || reading.problems?.length !== 0
      || reading.incarnation !== request.expectedIncarnation || reading.revision !== request.expectedRevision
      || JSON.stringify(reading.agent) !== JSON.stringify(readingAgent)
      || readingAgent.mode !== 'managed' || launch.agentId !== request.agentId
      || !HARNESS_RUNTIME[readingAgent.harness] || launch.runtime !== HARNESS_RUNTIME[readingAgent.harness]
      || launch.definition?.storeId !== request.storeId
      || launch.definition?.incarnation !== request.expectedIncarnation
      || launch.definition?.revision !== request.expectedRevision) throw Error('lifecycle-launch-binding-moved');
    if (typeof launch.terminalId !== 'string' || !launch.terminalId.trim()) throw Error('lifecycle-launch-terminal-unavailable');
    // An empty top-level argv makes older hosts refuse a fork before starting anything.
    const nativeFork = boundFork(launch, request, readingAgent);
    const argv = nativeFork ? launch.fork.argv : launch.argv;
    if (!Array.isArray(argv) || !argv.length || typeof argv[0] !== 'string' || !argv[0].trim()
      || argv.some(part => typeof part !== 'string' || part.includes('\0'))) throw Error('lifecycle-launch-argv-unavailable');
    // The env first, with what other plugins add for this definition, before the invocation's admission
    // (docs/PLAN-SECRETS-PORT-0.9.md, rev 2): a refusal is this launch's error, and nothing is started.
    const prepared = await composeRemoteLaunch({ ...d, service: 'aify-comms', launch: { ...launch, argv },
      terminalId: launch.terminalId, definitionAgent: reading.agent });
    if (prepared.refused || prepared.detail) throw Error(prepared.refused || prepared.detail);
    const spec = nativeFork ? { ...prepared.built.spec, nativeFork } : prepared.built.spec;
    const result = { environmentId, request: structuredClone(request), launch: structuredClone(launch), spec };
    this.#prepared.add(result);
    return result;
  }
  async start(environmentId, prepared, runLocked, { signal, onWait } = {}) {
    const d = this.#deps;
    if (!this.#prepared.has(prepared) || prepared.environmentId !== environmentId) throw Error('lifecycle-launch-not-prepared');
    this.#prepared.delete(prepared); // No second effect, even if subscription or reporting fails.
    const { request, launch, spec } = prepared;
    const terminalId = launch.terminalId;
    if (typeof runLocked !== 'function') throw Error('lifecycle-admission-unavailable');
    // The roots once more under the admission lock, after every wait since prepare (review of e130408, R1).
    const cwd = String(launch.cwd || '');
    const admitted = await runLocked(async () => !d.withinRoots(cwd, await rootsNow(d.cwdRoots), { windows: d.windows })
      ? { refused: outsideRootsDetail(cwd) } : d.processes.start({ ...spec, agentId: request.agentId, definition: launch.definition, id: terminalId,
      cols: Number(launch.cols) || 0, rows: Number(launch.rows) || 0, space: launch.herdrSpace !== false }));
    if (admitted?.refused) return admitted;
    const started = admitted?.produced;
    const handle = String(started?.id ?? '');
    if (!handle) throw Error('lifecycle-start-handle-unavailable');
    d.handles.remember(terminalId, handle, request.agentId);
    if (started.launcherReady) d.handles.markUnready(terminalId, handle);
    const release = carryTerminal({ ...d, terminalId, handle, log: d.log ?? (() => {}) });
    if (typeof release !== 'function') throw Error('lifecycle-start-subscription-unavailable');
    d.handles.carriedBy(terminalId, release);
    const readinessSignal = started.launcherReady ? signal : undefined;
    if (started.launcherReady) {
      const ready = await awaitLauncherReady(started, readinessSignal, onWait);
      if (ready === 'ended' && startExitFailure(started)) return started;
      if (ready !== 'ready' || readinessSignal?.aborted) throw Error('launcher-readiness-not-established');
    }
    const raw = await d.identity(request.agentId);
    // Replay and the exit marker still go to the prepared terminal; do not attach a dead birth.
    if (startExitFailure(started)) return started;
    const current = raw?.current;
    if (raw?.conflict !== false || raw?.unknown !== false || typeof current?.lifetime !== 'string' || !current.lifetime
      || current.lifetime === request.expectedLifetime || current.agentId !== request.agentId
      || current.handle !== handle || !Number.isSafeInteger(started?.pid) || started.pid <= 0
      || current.pid !== started.pid) throw Error('lifecycle-start-lifetime-unavailable');
    const attachment = { terminalId, handle, processId: started.pid, lifetime: current.lifetime,
      ...(Number(started.cols) > 0 ? { cols: Number(started.cols) } : {}),
      ...(Number(started.rows) > 0 ? { rows: Number(started.rows) } : {}) };
    signal?.throwIfAborted();
    const receipt = await d.api.reportLifecycleAttachment(environmentId, request.id, d.machineId, attachment);
    signal?.throwIfAborted();
    if (receipt?.ok !== true || !receipt.attachment
      || Object.entries(attachment).some(([key, value]) => receipt.attachment[key] !== value)) throw Error('lifecycle-attachment-refused');
    if (started.launcherReady) d.handles.ready(terminalId, handle);
    return started;
  }
}
