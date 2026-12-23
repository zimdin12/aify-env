// Where each running agent stands in Herdr's sidebar, for the agents table's `herdr` order (GitHub issue #49).
//
// In: which process each pane was opened for, from lib/herdr-pane-opener.mjs, and Herdr's own two lists. Out: the process
// ids in sidebar order. ASKED WHEN A VIEW ASKS, over Herdr's socket: no timer, no `herdr` process, nothing remembered but
// the panes.
//
// `workspace.list` IS THE SIDEBAR'S ORDER. Seen with Herdr 0.9.5 on a server of its own (2026-12-23): it follows a
// `workspace.move` at once, the saved session gets the same order, and a restart keeps it.
//
// BY THE PANE'S TERMINAL, NOT ITS ID. A pane that is moved to another space gets a new id in `pane.list`, and its
// `terminal_id` stays. So an agent stands where its pane is now, not where it was opened.

const keyOf = (pane) => pane?.terminal_id || pane?.pane_id || null;

/** The keys of `opened` ([process id, pane key] pairs) in the order of the spaces, and of the panes in one space. PURE. */
export function inSidebarOrder(workspaces, panes, opened) {
  const space = new Map(workspaces.map((workspace, at) => [workspace?.workspace_id, at]));
  const place = new Map(panes.map((pane, at) => [keyOf(pane), { space: space.get(pane?.workspace_id), at }]));
  return [...opened]
    .map(([processId, key]) => ({ processId, ...place.get(key) }))
    .filter((row) => row.space !== undefined)
    .sort((a, b) => a.space - b.space || a.at - b.at)
    .map((row) => row.processId);
}

export class HerdrSpaceOrder {
  #connect;
  #opened = new Map();

  /**
   * @param {() => {call: (method: string) => Promise<object>}} connect  gives Herdr's socket (lib/herdr.mjs, HerdrClient). Called
   *   for each question, so a socket that cannot be used is a `problem` here and never stops a pane from opening.
   */
  constructor(connect) { this.#connect = connect; }

  opened(processId, pane) {
    if (processId && keyOf(pane)) this.#opened.set(processId, keyOf(pane));
  }

  closed(processId) { this.#opened.delete(processId); }

  /** @returns {Promise<{order: string[]|null, problem: string}>} an agent without a pane is not in `order`; null when Herdr could not say */
  async read() {
    try {
      const herdr = this.#connect();
      const [spaces, panes] = await Promise.all([herdr.call("workspace.list"), herdr.call("pane.list")]);
      if (!Array.isArray(spaces?.workspaces) || !Array.isArray(panes?.panes)) return { order: null, problem: "Herdr's answer has no list of spaces" };
      return { order: inSidebarOrder(spaces.workspaces, panes.panes, this.#opened), problem: "" };
    } catch (error) {
      return { order: null, problem: `Herdr did not answer (${String(error?.code || error?.message || error).slice(0, 80)})` };
    }
  }
}
