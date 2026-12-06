// Runner's named children, bound to their actual owner and captured handle, never a display label.
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { ENV_ENDPOINT_NAMES, envEndpointBindings } from "./env-endpoint-names.mjs";
import { StartAdmissionRefusal } from "./start-admission-refusal.mjs";

const READY_TOKEN = "AIFY_LAUNCH_READY_TOKEN";
const FORK_FROM_HANDLE = 'AIFY_FORK_FROM_HANDLE';
export const FORK_CARRIERS = Object.freeze([FORK_FROM_HANDLE, '_AIFY_FORK_SOURCE']);
const FORK_DESTINATION = ['AIFY_SESSION_HANDLE', 'CLAUDE_SESSION_ID'];
const TOKEN = /^[0-9a-f]{64}$/;

function launcherCapability(fileText, name, feature) {
  const prefix = new RegExp(`^(?:export\\s+)?${name}(?:\\s|=|$)`);
  const declarations = String(fileText ?? '').split(/\r?\n/).map(line => line.trim()).filter(line => prefix.test(line));
  if (!declarations.length) return false;
  if (declarations.length !== 1 || declarations[0] !== `${name}="1"`) {
    throw new StartAdmissionRefusal(`unsupported launcher ${feature} capability`);
  }
  return true;
}

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const counter = (value) => Number.isSafeInteger(value) && value > 0;
/** The binding a launch was built from, or null: a malformed one is reported as none, never half. */
export function launchDefinition(definition) {
  return definition !== null && typeof definition === "object" && typeof definition.storeId === "string"
    && definition.storeId && counter(definition.incarnation) && counter(definition.revision)
    ? { storeId: definition.storeId, incarnation: definition.incarnation, revision: definition.revision } : null;
}
/** The names a managed child's lifetime travels in: set on every managed start, and nowhere else. */
export const LIFETIME_CARRIERS = Object.freeze([...ENV_ENDPOINT_NAMES, "AIFY_ENV_INSTANCE", "AIFY_LIFETIME"]);
/**
 * The names a managed child's DEFINITION BINDING travels in (0.9.9): the incarnation and revision of the definition its
 * start was admitted against, set only for a start built from one. aify-wrapper's launcher compares them with the
 * definition file it reads, so instructions are never taken from a revision nobody admitted (the P2 in aify-wrapper
 * c4818238). Stripped from what the child inherits like the lifetime's: an aify-env started inside a managed agent
 * must not hand that agent's binding to its own children.
 */
export const BINDING_CARRIERS = Object.freeze(["AIFY_DEFINITION_INCARNATION", "AIFY_DEFINITION_REVISION"]);
const HOST_CARRIERS = new Set([...BINDING_CARRIERS, ...FORK_CARRIERS, READY_TOKEN]);
const CARRIERS = new Set([...LIFETIME_CARRIERS, ...HOST_CARRIERS]);

/**
 * `env` (or the environment it inherits) without the binding names, or `env` itself when it carries none. A start with
 * no agent is bound to no definition, and aify-wrapper's launcher refuses a lone or foreign pair: one inherited by an
 * aify-env started inside a managed agent would refuse an unrelated start, or bind it to that agent's revision.
 */
function withoutHostCarriers(env, base = process.env) {
  const source = env ?? base;
  const carried = key => HOST_CARRIERS.has(key.toUpperCase());
  if (!Object.keys(source).some(carried)) return env;
  return Object.fromEntries(Object.entries(source).filter(([key]) => !carried(key)));
}

export class ManagedLifetimes {
  #owner;
  #report;
  #children = new Map();
  #pendingReady = new Map();

  constructor({ managedHost, reportManaged = () => {} } = {}) {
    this.#owner = managedHost;
    this.#report = reportManaged;
  }

  /** Resolve after checkpoint loading, before spawn; failed creation never calls register. */
  spawn(spec, createChild) {
    if (spec.agentId === undefined) {
      if (spec.nativeFork !== undefined) throw new StartAdmissionRefusal('launcher fork capability requires a managed binding');
      return { child: createChild({ ...spec, env: withoutHostCarriers(spec.env) }), register() {} };
    }
    if (typeof spec.agentId !== "string" || !ID.test(spec.agentId)) throw new TypeError("invalid managed agentId");
    const owner = this.#owner?.();
    if (!owner?.host || typeof owner.host.startManaged !== "function" || typeof owner.host.endManaged !== "function"
      || typeof owner.instance !== "string" || !ID.test(owner.instance)
      || typeof owner.url !== "string" || !/^http:\/\/127\.0\.0\.1:[0-9]{1,5}$/.test(owner.url)
      || Number(new URL(owner.url).port) < 1) throw new Error("managed host unavailable");
    const lifetime = randomUUID();
    const env = Object.fromEntries(Object.entries(spec.env ?? process.env)
      .filter(([key]) => !CARRIERS.has(key.toUpperCase())));
    Object.assign(env, { ...envEndpointBindings(owner.url), AIFY_ENV_INSTANCE: owner.instance, AIFY_LIFETIME: lifetime });
    const binding = launchDefinition(spec.definition);
    if (binding) Object.assign(env, { AIFY_DEFINITION_INCARNATION: String(binding.incarnation), AIFY_DEFINITION_REVISION: String(binding.revision) });
    const ready = binding && launcherCapability(spec.fileText, 'HARNESS_WRAPPER_LAUNCH_READY', 'readiness');
    if (spec.nativeFork !== undefined) {
      if (!ready || !launcherCapability(spec.fileText, 'HARNESS_WRAPPER_FORK_SESSION', 'fork')) {
        throw new StartAdmissionRefusal('launcher fork capability requires readiness and fork support');
      }
      for (const name of Object.keys(env)) if (FORK_DESTINATION.includes(name.toUpperCase())) delete env[name];
      for (const name of FORK_DESTINATION) env[name] = spec.nativeFork.sessionHandle;
      env[FORK_FROM_HANDLE] = spec.nativeFork.sourceHandle;
    }
    const readiness = ready ? this.#expectReady(spec.agentId, owner.instance, lifetime, env) : undefined;
    let child;
    try { child = createChild({ ...spec, env }); }
    catch (error) { readiness?.cancel(); throw error; }
    return {
      child, readiness,
      register: (handle, pid, startToken) => {
        if (!Number.isInteger(pid) || pid <= 0) return;
        // `writtenAtUs`, as a resident's record has: the child exists by now, so an OS answer probed before this moment
        // may describe the pid's previous holder, and is not taken for this lifetime.
        const record = { agentId: spec.agentId, lifetime, instance: owner.instance, pid, handle,
          cwd: typeof spec.cwd === "string" && spec.cwd ? spec.cwd : null, definition: launchDefinition(spec.definition),
          writtenAtUs: Date.now() * 1000, ...(startToken ? { startToken } : {}) };
        owner.host.startManaged(record);
        this.#children.set(handle, { host: owner.host, lifetime, readiness });
        return lifetime;
      },
    };
  }

  #expectReady(agentId, instance, lifetime, env) {
    const token = randomBytes(32).toString('hex');
    let resolve;
    const result = new Promise(done => { resolve = done; });
    const finish = outcome => {
      if (!this.#pendingReady.delete(lifetime)) return false;
      resolve(outcome);
      return true;
    };
    this.#pendingReady.set(lifetime, { agentId, instance, token, finish });
    env[READY_TOKEN] = token;
    return { result, end: () => finish('ended'), cancel: () => finish('cancelled') };
  }

  acknowledgeLauncher(agentId, body) {
    if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.lifetime !== 'string'
      || typeof body.token !== 'string' || !TOKEN.test(body.token)) return false;
    const pending = this.#pendingReady.get(body.lifetime);
    if (!pending || pending.agentId !== agentId || pending.instance !== body.instance
      || !timingSafeEqual(Buffer.from(pending.token, 'hex'), Buffer.from(body.token, 'hex'))) return false;
    return pending.finish('ready');
  }

  /** Called only on observed exit or confirmed death, including after stop removed the registry entry. */
  end(handle) {
    const captured = this.#children.get(handle);
    if (!captured) return;
    this.#children.delete(handle);
    captured.readiness?.end();
    const result = captured.host.endManaged(captured.lifetime);
    if (result.problem) {
      try { this.#report(`managed lifetime end: ${result.problem}`); } catch { /* reporting cannot abort Runner cleanup */ }
    }
  }
}
