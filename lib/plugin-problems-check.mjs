// One doctor row for the plugins that are not running, and for what every running one says it could not do.
//
// THE HOST NAMES NO SERVICE. A plugin that has something to say puts sentences in `state.problems`;
// this row repeats them under the plugin's own name. A plugin whose state has no `problems` key says
// nothing here. When no running plugin reports problems at all there is no row: nothing is being asked,
// and a row that passed would be a green on no evidence while one left unanswered would sit amber on
// every host that loads only plugins without problems to tell.
//
// `state.notes` is the same for what is not a fault but should be seen, such as work that keeps memory in use. It gets
// a row of its own that never fails, and none while there is nothing to say.

import { failed, passed, unanswered } from "./health.mjs";
import { FAILED_AT } from "./plugin-failures.mjs";

/**
 * @param {{answered?: boolean, plugins?: Array<{name: string, state: object}>|null,
 *   failures?: Array<{service: string, stage: string, reason: string}>}} input  from the daemon's `/health`
 * @returns {object|null} the row, or null when every plugin runs and none reports problems
 */
export function pluginProblemsCheck({ answered = false, plugins = null, failures = [] } = {}) {
  const id = "plugin-problems";
  if (!answered) return unanswered(id, "no aify-env answered, so what its plugins could not do is unknown");
  if (!Array.isArray(plugins)) return unanswered(id, "this aify-env does not report its plugins, so what they could not do is unknown");
  const reporting = plugins.filter((plugin) => Array.isArray(plugin?.state?.problems));
  const notRunning = (Array.isArray(failures) ? failures : [])
    .map(({ service, stage, reason }) => `${service}: ${FAILED_AT[stage] ?? "its plugin is not running"}: ${reason}`);
  if (!reporting.length && !notRunning.length) return null;
  const lines = reporting.flatMap((plugin) => plugin.state.problems.map((problem) => `${plugin.name}: ${problem}`));
  if (notRunning.length) {
    return failed(id, [...notRunning, ...lines].join("; "),
      "a plugin that is not running does none of its service's work here; aify-env's own terminal has the full message");
  }
  if (lines.length) return failed(id, lines.join("; "), "each line says what to change; the plugin tries again on its own");
  return passed(id, `no problems reported by ${reporting.map((plugin) => plugin.name).join(", ")}`);
}

/** @returns {object|null} the row of what the running plugins want seen, or null when they have nothing to say */
export function pluginNotesCheck(plugins) {
  const lines = (Array.isArray(plugins) ? plugins : [])
    .flatMap((plugin) => (Array.isArray(plugin?.state?.notes) ? plugin.state.notes : []).map((note) => `${plugin.name}: ${note}`));
  return lines.length ? passed("plugin-notes", lines.join("; ")) : null;
}
