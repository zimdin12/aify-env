import { ServiceLaunchPolicy } from './service-launch-policy.mjs';
import { GUARDED_RUNTIMES, INPUT_GUARD_VERSION, REFUSAL } from './guarded-input.mjs';
import { PluginFailures } from './plugin-failures.mjs';

// Service plugins: how a service teaches this host to talk to it, without this host learning about it.
//
// WHY THIS EXISTS. aify-env spawns processes, owns their PTYs, streams their output and reaps them.
// None of that is specific to any service. But claiming a spawn request, polling for dispatches and
// reporting terminal state ARE specific to aify-comms -- and until 2026-09-02 they lived in a
// separate process (`aify-comms`, the environment bridge), which is why spawning needed a second
// command running beside this one. The operator's framing settled the design: "aify-env is a general
// thing, not actually for aify-comms. it is more like interface for aify-comms to use."
//
// So the split is by KNOWLEDGE, not by size: a module that names a service's endpoint is that
// service's, and everything else is this host's. Measured on the bridge that day, 2,717 lines were
// generic and 1,023 knew about aify-comms -- 73% of what everyone called "the aify-comms bridge" was
// general host capability that a second `aify-` service would need identically.
//
// THE INTERFACE IS DELIBERATELY NARROW, and shaped by its first consumer rather than by what a host
// could imagine offering. A plugin gets process control, its own credential, this environment's
// identity, and a log. It does NOT get the Runner itself: the registry, the shutdown chain and the
// advertisement are this host's, and a plugin reaching them could supersede or reap work it does not
// own -- which is the failure this project has already had twice from the other direction.

/**
 * What a plugin may do to processes. A NARROWED VIEW of the Runner, not the Runner.
 *
 * Every method here is one the comms plugin actually needs; nothing is added because it might be
 * wanted. A wider surface is not free -- it is the set of things a future plugin can break.
 *
 * NO SECOND PROCESS STATE: this checks host launch policy, but records no liveness of its own.
 * The Runner remains the sole owner of process identity, lifetime and teardown.
 */
export class PluginProcesses {
  #runner;
  #launchPolicy;

  #onStarted;

  #prepare;

  #guardedWrite;

  #inputReadiness;

  /**
   * @param onStarted  optional, called with the record after a successful start. A CONVENIENCE that
   *   must never become a dependency: it is awaited so ordering is predictable, and a throw from it
   *   is swallowed, because what it does (opening a Herdr pane onto the worker) is decoration on a
   *   process that is already running.
   * @param prepare    optional, turns the spec into the one actually started (the pane opener names
   *   the file the worker's launcher learns its Herdr pane from). A throw starts the spec as given.
   * @param guardedWrite optional, the host's guarded input (lib/guarded-input.mjs) bound to its state and Runner. Without
   *   it this host declares no guarded input and refuses one.
   * @param inputReadiness optional, the host's InputReadiness (lib/input-readiness.mjs), which counts each lifetime's edges.
   */
  constructor(runner, { onStarted = null, prepare = null, guardedWrite = null, inputReadiness = null, cwdRoots,
    windows = process.platform === 'win32', currentCwd } = {}) {
    if (!runner || typeof runner.start !== "function") {
      throw new TypeError("PluginProcesses needs a Runner");
    }
    this.#runner = runner;
    this.#launchPolicy = new ServiceLaunchPolicy({ roots: cwdRoots, windows, cwd: currentCwd });
    this.#onStarted = onStarted;
    this.#prepare = prepare;
    this.#guardedWrite = typeof guardedWrite === "function" ? guardedWrite : null;
    this.#inputReadiness = inputReadiness;
  }

  /**
   * Start a process. Resolves to the record the Runner made for it.
   *
   * `space: false` STARTS IT WITHOUT A WINDOW: neither hook runs, so no Herdr space is opened onto
   * it. The process is the same either way, and still attachable. The field is this tier's own
   * word, never forwarded to the Runner; a plugin decides it from whatever its service says.
   */
  async start({ space = true, ...spec } = {}) {
    const decorate = space !== false;
    let prepared = spec;
    if (decorate && this.#prepare) {
      try { prepared = this.#prepare(spec); } catch { prepared = spec; }
    }
    const record = await this.#launchPolicy.start(this.#runner, prepared);
    if (decorate && this.#onStarted) {
      // THE SPEC'S LABEL TRAVELS WITH THE RECORD. A started record carries the process id and not
      // always the agent's name, and a space called `aify-env 68583473-ccaa-...-p1` tells an operator
      // looking for `agent-002` nothing. The record wins where it has one.
      const named = record?.label ? record : { ...record, label: spec?.label ?? record?.label };
      try { await this.#onStarted(named, prepared); } catch { /* a missing pane never fails a start */ }
    }
    return record;
  }

  /** Watch a process's output and its exit. Returns whatever unsubscribe the Runner gives. */
  subscribe(id, onOutput, onExit) { return this.#runner.subscribe(id, onOutput, onExit); }

  /** What this process's screen shows, as rows of text with its title; null when there is no screen. */
  screenText(id) { return this.#runner.screenText(id); }

  screenActivity(id) { return this.#runner.screenActivity?.(id) ?? null; }

  watchScreen(id, reader) { return this.#runner.watchScreen?.(id, reader) ?? null; }

  /** True when this process has a stream to subscribe to at all. */
  canStream(id) { return this.#runner.canStream(id); }

  /** Send input to a process's terminal, as `viewer` (terminal-size-owner.mjs). */
  write(id, data, viewer = "") { return this.#runner.write(id, data, viewer); }

  /** The guarded input versions this host carries out (#74): only where the guard is wired for some runtime, so a claim
   *  never promises one. */
  get inputGuards() { return this.guardedRuntimes.length ? [INPUT_GUARD_VERSION] : []; }

  /** The runtimes, by aify-comms' names, a guarded input can be judged for here; none where the guard is not wired. */
  get guardedRuntimes() { return this.#guardedWrite && this.#inputReadiness ? [...GUARDED_RUNTIMES] : []; }

  /** Tell `fn({lifetime, readyEdge})` each time the lifetime on process `id` becomes ready; null where not wired. */
  watchInputReady(id, fn) { return this.#inputReadiness?.watch(id, fn) ?? null; }

  /** The screen of process `id` shows a prompt on its rows again. */
  screenReady(id) { this.#inputReadiness?.screenReady(id); }

  /** Write `input` only while `guard` holds (lib/guarded-input.mjs); refused, never written plain, where it is not wired. */
  guardedWrite(id, input, viewer, guard) {
    if (!this.#guardedWrite) return { written: false, refusal: REFUSAL.GUARD_INVALID, detail: "this host carries out no guarded input" };
    return this.#guardedWrite(id, input, viewer, guard);
  }

  /** Resize a process's terminal to `viewer`'s size. */
  resize(id, cols, rows, viewer = "") { return this.#runner.resize(id, cols, rows, viewer); }

  /** Stop a process this plugin started. */
  async stop(id, options = {}) { return this.#runner.stop(id, options); }

  /** Rename a process, so a host list reads in the service's terms rather than the launcher's. */
  relabel(id, label) { return this.#runner.relabel(id, label); }

  /** Everything running here, including processes other plugins own. READ ONLY by construction. */
  list() { return this.#runner.list(); }
}

/**
 * What one service plugin is handed. Explicit in, explicit out -- nothing is reached for globally.
 *
 * `credential(service, field)` gives the entry's API key, or with `field` another of its stored credentials
 * (`pluginCredential`, plugin-bootstrap.mjs). It is a FUNCTION rather than a value because a key can be rotated while this host runs,
 * and a plugin that captured a string at start would keep presenting the old one until restarted.
 * That is exactly the shape that cost a day on 2026-09-02: a credential was stored, and the process
 * that needed it had read its absence at boot and never looked again.
 */
export class PluginHost {
  /**
   * `spawnEnv` is a FUNCTION for the reason `credential` is: asked at each start, so a plugin started after this one
   * is counted. It answers every started plugin's `spawnEnv` capability, and nothing else of theirs: a plugin starting
   * workers is handed what may join their env, not the other plugins.
   */
  constructor({ processes, environmentId = "", credential = async () => "", log = () => {}, spawnEnv = () => [] } = {}) {
    if (!(processes instanceof PluginProcesses)) {
      throw new TypeError("PluginHost needs a PluginProcesses");
    }
    this.processes = processes;
    this.environmentId = String(environmentId || "");
    this.credential = credential;
    this.log = log;
    this.spawnEnv = spawnEnv;
  }
}

/**
 * The number of the interface this host offers a plugin (docs/PLUGIN-INTERFACE.md): the functions handed to its factory
 * (lib/plugins/host-functions.mjs) and the shapes in lib/plugins/ports.mjs.
 */
export const PLUGIN_INTERFACE = 2;

/** A plugin is REFUSED unless it declares all three. A half-declared plugin fails at teardown, in
 *  the dark, holding processes nothing will now reap. */
export function pluginProblem(plugin) {
  if (!plugin || typeof plugin !== "object") return "not an object";
  if (typeof plugin.name !== "string" || !plugin.name.trim()) return "no name";
  if (typeof plugin.start !== "function") return `plugin "${plugin.name}" has no start()`;
  if (typeof plugin.stop !== "function") return `plugin "${plugin.name}" has no stop()`;
  // A plugin that names no number uses none of the numbered functions; one that names another was written against another host.
  if ("interface" in plugin && plugin.interface !== PLUGIN_INTERFACE) {
    const asked = Number.isSafeInteger(plugin.interface) ? plugin.interface : "that is not a whole number";
    return `plugin "${plugin.name}" asks for plugin interface ${asked}; this aify-env offers ${PLUGIN_INTERFACE}`;
  }
  // The rest of the interface (lib/plugins/ports.mjs): what a doctor and the host read must be the shape they read.
  if ("state" in plugin && typeof plugin.state !== "function") return `plugin "${plugin.name}" has a state that is not a function`;
  if ("capabilities" in plugin && (typeof plugin.capabilities !== "object" || plugin.capabilities === null || Array.isArray(plugin.capabilities))) {
    return `plugin "${plugin.name}" has capabilities that are not an object`;
  }
  return "";
}

/**
 * The plugins this host is running, and their lifecycle.
 *
 * ONE FAILING PLUGIN MUST NOT TAKE THE HOST DOWN. aify-env's own job -- running processes for
 * whoever asked -- does not depend on any service being reachable, and a host that dies because one
 * service's API is down would take every running agent with it. So `startAll` isolates each start
 * and reports what failed rather than throwing.
 *
 * STOP IS BEST-EFFORT AND ALWAYS COMPLETE. Every plugin is stopped even if an earlier one throws;
 * a teardown that abandons the rest at the first error is how processes outlive the thing that owned
 * them.
 */
export class ServicePlugins {
  #plugins = [];
  #started = [];
  #canStart;
  /** The services whose plugin is not running now, written where plugins are built and started (plugin-bootstrap.mjs). */
  failures = new PluginFailures();
  constructor({ canStart = () => true } = {}) {
    if (typeof canStart !== 'function') throw new TypeError('plugin startup admission must be a function');
    this.#canStart = canStart;
  }

  #mayStart() {
    try {
      const answer = this.#canStart();
      if (answer && typeof answer.then === 'function') Promise.resolve(answer).catch(() => {});
      return answer === true;
    } catch { return false; }
  }

  async #start(plugin, host) {
    if (!this.#mayStart()) throw new Error('plugin host is stopping');
    await plugin.start(host);
    if (!this.#mayStart()) {
      await plugin.stop();
      throw new Error('plugin host stopped during startup');
    }
    this.#started.push(plugin);
  }

  /** @returns {string} a reason it was refused, or "" when registered. */
  register(plugin) {
    const problem = pluginProblem(plugin);
    if (problem) return problem;
    if (this.#plugins.some((p) => p.name === plugin.name)) {
      return `a plugin named "${plugin.name}" is already registered`;
    }
    this.#plugins.push(plugin);
    return "";
  }

  names() { return this.#plugins.map((p) => p.name); }

  /**
   * What a STARTED plugin offers this host beyond its own lifecycle, by name.
   *
   * A SEPARATE NAMESPACE, AND THAT IS A REQUIREMENT RATHER THAN TIDINESS. A plugin already owns
   * `name`, `state`, `start` and `stop` -- so a capability called `start` reached as a bare property
   * would be the plugin's own lifecycle start, and a route wired to it would boot the plugin again
   * instead of starting an agent. Capabilities live under `capabilities` where they cannot collide
   * with the contract they sit beside.
   *
   * STARTED, not registered, for the same reason `report()` is: a plugin that failed to start has no
   * working api behind it, and handing its capability out would produce a route that answers with a
   * connection error instead of saying the plugin is not running.
   *
   * @returns {object|null} the capability, or null when no started plugin offers one
   */
  capability(name) {
    const wanted = String(name || "");
    if (!wanted) return null;
    for (const plugin of this.#started) {
      const offered = plugin?.capabilities?.[wanted];
      if (offered) return offered;
    }
    return null;
  }

  /**
   * EVERY started plugin's offer of `name`, in start order. `capability()` hands out one, which is right
   * for starting an agent; a question asked of every service (`aify-env agents import`, P0 C10) needs
   * all of them, or a second service's disagreement is never seen.
   *
   * A PLUGIN MAY OFFER AN ARRAY of a capability, as aify-dashboard offers two `spawnEnv` contributors (secrets, and
   * file activity): each is counted as its own offer, in the plugin's order.
   *
   * @returns {object[]} the capabilities, [] when none
   */
  capabilities(name) {
    const wanted = String(name || "");
    if (!wanted) return [];
    return this.#started.flatMap((plugin) => {
      const offered = plugin?.capabilities?.[wanted];
      return Array.isArray(offered) ? offered : [offered];
    }).filter(Boolean);
  }

  /**
   * What each STARTED plugin says about itself, for `/health` and the doctor.
   *
   * WHY THIS EXISTS. A plugin's whole job can fail while the daemon runs perfectly: on 2026-09-02
   * the aify-comms plugin beat every 30 seconds for hours and was discarded every time, and nothing
   * anywhere could say so -- `/health` reported the ADVERTISER (which was fine) and knew nothing of
   * the claimer (which was not). An operator asking "is aify-env working" got yes.
   *
   * STARTED, not registered: a plugin that failed to start has no state to report and saying
   * nothing about it would read as healthy. Those are named by `bootstrapReport` at boot instead.
   *
   * A plugin need not implement `state()`. One that does not reports `{}` rather than being omitted,
   * because a missing NAME reads as "no such plugin" and a missing STATE reads as "nothing to say".
   */
  report() {
    return this.#started.map((plugin) => ({
      name: plugin.name,
      state: typeof plugin.state === "function" ? plugin.state() : {},
    }));
  }

  /** @returns {Array<{name: string, error: Error}>} the ones that failed to start. */
  async startAll(host) {
    const failures = [];
    for (const plugin of this.#plugins) {
      try {
        await this.#start(plugin, host);
      } catch (error) {
        failures.push({ name: plugin.name, error });
      }
    }
    return failures;
  }

  /**
   * The registered plugins the registry can steer (P0 C8): those that name their endpoint. A plugin
   * that names none is not one a registry change can move, so it is left out rather than guessed at.
   */
  running() {
    return this.#plugins
      .filter((plugin) => typeof plugin.endpoint === "string" && plugin.endpoint)
      .map((plugin) => ({ name: plugin.name, endpoint: plugin.endpoint }));
  }

  /** Register and start ONE plugin while the host runs: a service the registry now names. */
  async add(plugin, host) {
    if (!this.#mayStart()) return { problem: 'plugin host is stopping' };
    const problem = this.register(plugin);
    if (problem) return { problem };
    try {
      await this.#start(plugin, host);
      return {};
    } catch (error) {
      // Unregistered again, so the next registry read tries it afresh rather than finding the name taken.
      this.#plugins = this.#plugins.filter((p) => p !== plugin);
      return { error };
    }
  }

  /**
   * A CONFIGURATION DETACH of one plugin (P0 C8), never a host shutdown. It leaves the registry only
   * once the plugin says it has detached; a plugin still serving workers stays, and is asked again.
   *
   * @returns {Promise<{detached: boolean, held: number, problem?: string}>}
   */
  async detach(name) {
    const plugin = this.#plugins.find((p) => p.name === name);
    if (!plugin) return { detached: true, held: 0 };
    if (typeof plugin.detach !== "function") {
      return { detached: false, held: 0, problem: `plugin "${name}" cannot be detached while this host runs` };
    }
    const result = await plugin.detach();
    if (result?.detached) {
      this.#plugins = this.#plugins.filter((p) => p !== plugin);
      this.#started = this.#started.filter((p) => p !== plugin);
    }
    return { detached: Boolean(result?.detached), held: Number(result?.held) || 0 };
  }

  /** Undo a pending detach the registry no longer asks for. @returns {boolean} whether it resumed */
  resume(name) {
    const plugin = this.#plugins.find((p) => p.name === name);
    return typeof plugin?.resume === "function" ? plugin.resume() === true : false;
  }

  /** @returns {Array<{name: string, error: Error}>} the ones that failed to stop. */
  async stopAll() {
    const failures = [];
    // Reverse order: a plugin started later may depend on one started earlier, and tearing down in
    // registration order would pull the ground from under it.
    for (const plugin of [...this.#started].reverse()) {
      try {
        await plugin.stop();
      } catch (error) {
        failures.push({ name: plugin.name, error });
      }
    }
    this.#started = [];
    return failures;
  }
}
