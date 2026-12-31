// node-pty 1.1.0 ends a Windows terminal in two steps: it closes the console, and it asks a helper process which others
// were in that console, to end those too. The helper mostly comes too late and answers nothing. Then, 5 s after the
// kill, node-pty calls `process.kill` on the terminal's own first pid (lib/windowsPtyAgent.js, `_getConsoleProcessList`;
// microsoft/node-pty#952). That process has long ended, and Windows may have given its number to somebody else's.
// Seen in this suite: a doctor of another test ended without a word, and numbers were in use again within a second.
//
// A list the helper did read arrives at once and names the helper too, so it never holds the first pid alone. That
// list stays as it is. The stop of a managed process ends its tree itself (lib/runner-stop.mjs).

/** `terminal` as node-pty opened it, without that late kill. Anything that is not a Windows terminal is left alone. */
export function withoutLateKill(terminal) {
  const agent = terminal?._agent;
  if (typeof agent?._getConsoleProcessList !== "function") return terminal;
  const listed = agent._getConsoleProcessList.bind(agent);
  agent._getConsoleProcessList = async () => {
    const pids = await listed();
    return pids.length === 1 && pids[0] === agent.innerPid ? [] : pids;
  };
  return terminal;
}
