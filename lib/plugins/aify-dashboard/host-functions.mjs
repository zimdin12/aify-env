// Everything this plugin uses of aify-env's core, received from the host and imported from nowhere else.
//
// This is the plugin's ONE door to the core: every other file here imports these names from this file, so the plugin can
// live in another repository. The bindings are set once, when the host builds the plugin, and are the same for every
// dashboard one process serves. Nothing here may use one while its module loads.

/** The number of the host's plugin interface this plugin is written against (aify-env docs/PLUGIN-INTERFACE.md). */
export const INTERFACE = 2;

const NAMES = ["installedWrapperRoot", "resolveExecutable", "linuxStartTokenFrom", "sameLinuxStartToken", "validLinuxPidScope",
  "verifyLifetime", "watchRootsFrom", "withinWatchRoots", "withOperationLock", "endOwnedChildTree", "PosixProcessGroup"];

export let installedWrapperRoot, resolveExecutable, linuxStartTokenFrom, sameLinuxStartToken, validLinuxPidScope, verifyLifetime,
  watchRootsFrom, withinWatchRoots, withOperationLock, endOwnedChildTree, PosixProcessGroup;

/**
 * Take the host's functions, all or none. Answers why they were not taken, or "" when they were.
 *
 * @param {object} given  aify-env's `hostFunctions`
 */
export function receive(given) {
  if (given?.interface !== INTERFACE) return `this plugin needs aify-env's plugin interface ${INTERFACE}`;
  const missing = NAMES.filter((name) => typeof given[name] !== "function");
  if (missing.length) return `aify-env did not hand over: ${missing.join(", ")}`;
  ({ installedWrapperRoot, resolveExecutable, linuxStartTokenFrom, sameLinuxStartToken, validLinuxPidScope, verifyLifetime,
    watchRootsFrom, withinWatchRoots, withOperationLock, endOwnedChildTree, PosixProcessGroup } = given);
  return "";
}

/** Why this plugin cannot run yet, or "" once the functions are here. */
export function notReceived() {
  return typeof withinWatchRoots === "function" ? "" : "aify-env handed this plugin none of its functions";
}
