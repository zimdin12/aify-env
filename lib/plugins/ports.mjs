// The plugin interface: what the host gives a service plugin, and what a plugin must be (0.9 plan P0 C10).
//
// TWO PHASES, as the host has always run them. A factory in `PLUGINS` (index.mjs) is called with the shared
// context and the plugin's own registry entry, and returns a plugin; `start(host)` is then called with a
// `PluginHost` (service-plugins.mjs). This file states both shapes so a plugin is written against a contract, not
// against whatever the comms plugin happens to read, and `pluginProblem` in service-plugins.mjs refuses one that
// does not meet it. tests/every-plugin-meets-the-interface.test.js builds every factory's product and checks it.
//
// Nothing here runs: the typedefs are the contract, and the conformance test is its proof.

/**
 * What every factory is handed (bin/aify-env.mjs builds it once per daemon).
 *
 * @typedef {object} SharedContext
 * @property {string} version                  this aify-env's version
 * @property {string} machineId                `<platform or wsl>:<host>`, lowercased (machineIdFor)
 * @property {(options?: {signal?: AbortSignal}) => Promise<boolean>} servedElsewhere   another aify-env serves this
 *                                             host, so a once-per-host plugin defers to it; asked each time, since that
 *                                             one may start or stop, with the plugin's stop signal
 * @property {() => Promise<object>} advertisement   what this host advertises, read when asked
 * @property {() => Promise<string[]>} cwdRoots      where launches may run
 * @property {() => Promise<{roots: string[], problems: string[]}>} watchRoots   what a plugin may read (a grant)
 * @property {boolean} windows
 * @property {object} definitions              the DefinitionStore (list, snapshot, applyRequest, admitStart, onMoved)
 * @property {() => Promise<Set<string>>} installedHarnesses
 * @property {string} endpoint                 the plugin's own service endpoint
 * @property {object} service                  the plugin's own registry entry
 * @property {object} hostFunctions            the core functions a plugin uses instead of importing them, with the
 *                                             number of the interface they belong to (host-functions.mjs)
 */

/**
 * What `start(host)` is handed (service-plugins.mjs `PluginHost`).
 *
 * @typedef {object} PluginHostPorts
 * @property {object} processes                start, stop and list the PTY processes this plugin owns
 * @property {string} environmentId
 * @property {(entry: object) => Promise<string>} credential   the key for this plugin's own entry, resolved per call
 * @property {(line: string) => void} log
 */

/**
 * What a plugin must be.
 *
 * @typedef {object} ServicePlugin
 * @property {string} name                     the registry name it serves
 * @property {number} [interface]              the plugin interface it was written against; another number than this
 *                                             host's is refused (docs/PLUGIN-INTERFACE.md)
 * @property {(host: PluginHostPorts) => Promise<void>} start
 * @property {() => Promise<void>} stop        safe before start and safe twice
 * @property {() => {problems?: string[]}} [state]   what a doctor reads: an object; `problems`, when present, an array
 *                                             of strings; the optional keys `claimer` and `definitions` mark the
 *                                             plugins those checks consider; the claim check reads `claimer.accepted`,
 *                                             `claimer.reason` and `claimer.holder` (who holds the claim when refused)
 * @property {Object<string, object>} [capabilities] what it offers the host, by name (e.g. `agents`)
 */

/** @typedef {(context: SharedContext) => ServicePlugin} PluginFactory */

// Released live-child ending ports. No recovered PID or expired child witness may use these APIs.
export { PosixProcessGroup, endPosixGroup } from '../posix-process-group.mjs';
export { heldKill } from '../held-process-tree.mjs';
export { endOwnedChildTree } from '../owned-process-tree.mjs';
