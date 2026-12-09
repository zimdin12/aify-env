// What a VIEW does when the operator confirms an action, for a client that owns no processes.
//
// TWO TIERS, TWO EXECUTORS, ONE VOCABULARY. The daemon renders this same view and can call its own
// runner; `aify-env tui` is a client on the other side of HTTP and has to ask. The words mean the
// same thing to an operator and the mechanism is completely different, which is exactly the split
// `quit` and `interrupt` already use -- so the view says WHICH action was chosen and the caller
// decides what that means.
//
// EXTRACTED SO IT CAN FAIL A TEST. Inside `bin/aify-env-tui.mjs` this logic is unreachable: importing
// that file STARTS a view that talks to a daemon, so nothing there has ever been exercised except by
// reading it. A source regex would prove the line was written, which is not the same as proving it
// does the right thing -- and this repo has been caught by that difference before.

//: How long `importableAgents` waits for the daemon's whole answer, body included. The daemon asks each service in
//: turn, each within its own bound, so this is generous; it exists so a stall ends.
const IMPORTABLE_DEADLINE_MS = 30_000;

/** Actions a client can perform. Restart is absent from BOTH tiers -- see `performClientAction`. */
export const CLIENT_ACTIONS = Object.freeze(["attach", "stop"]);

/**
 * Which agents this host could start, asked of the daemon.
 *
 * THE CLIENT HAS NO CREDENTIAL AND NO SERVICE ENDPOINT, which is the whole reason this is one hop
 * rather than a call to aify-comms. The daemon holds the plugin that holds both.
 *
 * NEVER THROWS, AND NEVER RETURNS A BARE EMPTY LIST FOR A FAILURE. "Nothing to start" and "the
 * daemon did not answer" render identically as an empty array, and one of them means the operator
 * should look somewhere else entirely -- so a failure comes back with its reason attached.
 *
 * @returns {Promise<{agents: Array<object>, skipped: Array<object>, problem: string}>}
 */
export async function listStartableAgents({ endpoint, fetchImpl = fetch } = {}) {
  const base = String(endpoint || "").replace(/\/+$/, "");
  try {
    const response = await fetchImpl(`${base}/agents/startable`, { redirect: "manual" });
    const body = await response.json().catch(() => null);
    // THE BODY IS AUTHORITATIVE WHERE IT EXISTS, and it exists for both statuses this route uses:
    // 200 with a list, and 503 with the reason no plugin can answer. Reading only `response.ok`
    // would throw away the one sentence that says what to do about it.
    if (body && typeof body === "object") {
      return {
        agents: Array.isArray(body.agents) ? body.agents : [],
        //: WHAT THE HOST REFUSED. Dropped here, a `tui` client would draw the same unexplained list
        //: the daemon's own view explains -- one question with two answers depending on who asked.
        skipped: Array.isArray(body.skipped) ? body.skipped : [],
        problem: String(body.problem || (response.ok ? "" : `the environment answered ${response.status}`)),
        //: Passed through, never defaulted. This process has no idea which service is behind the
        //: daemon and must not invent one.
        service: String(body.service || ""),
      };
    }
    return { agents: [], skipped: [], problem: `the environment answered ${response.status} with no list` };
  } catch (error) {
    return { agents: [], skipped: [], problem: `the environment did not answer: ${error?.message || error}` };
  }
}

/**
 * What every service knows of this machine's agents, and which ids this host defines (P0 C10), asked
 * of the daemon for the reason `listStartableAgents` gives. Never throws: a failure is a `problem`.
 *
 * @returns {Promise<{services: Array<object>, defined: string[]|null, definedProblem: string, problem: string}>}
 */
export async function importableAgents({ endpoint, fetchImpl = fetch, deadlineMs = IMPORTABLE_DEADLINE_MS } = {}) {
  const base = String(endpoint || "").replace(/\/+$/, "");
  const none = (problem) => ({ services: [], defined: null, definedProblem: "", problem });
  const controller = new AbortController();
  const ask = async () => {
    try {
      const response = await fetchImpl(`${base}/agents/importable`, { redirect: "manual", signal: controller.signal });
      const body = await response.json().catch(() => null);
      if (!body || typeof body !== "object") return none(`the environment answered ${response.status} with no report`);
      return {
        services: Array.isArray(body.services) ? body.services : [],
        defined: Array.isArray(body.defined) ? body.defined : null,
        definedProblem: String(body.definedProblem || ""),
        problem: String(body.problem || (response.ok ? "" : `the environment answered ${response.status}`)),
      };
    } catch (error) {
      return none(`the environment did not answer: ${error?.message || error}`);
    }
  };
  // THE BODY TOO, not only the headers: a daemon that answers and then stalls mid-body held the command for ever
  // (review of 0.9.1, ENV-4). The race settles it; the abort frees the connection.
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(none(`the environment did not finish answering within ${deadlineMs / 1000} s`));
    }, deadlineMs);
  });
  try {
    return await Promise.race([ask(), late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Start one known agent through the daemon.
 *
 * A REFUSAL IS A NORMAL ANSWER, and it carries a reason no status code can express: the agent came
 * up in between, it has no session to restart, the service said no. The route answers 409 for those
 * and 200 for a start, so the two signals agree -- and this reads the body either way, because the
 * reason is the part the operator needs.
 *
 * @returns {Promise<{started: boolean, problem: string}>}
 */
export async function startKnownAgent(agentId, { endpoint, fetchImpl = fetch } = {}) {
  const id = String(agentId || "");
  if (!id) return { started: false, problem: "no agent was named" };
  const base = String(endpoint || "").replace(/\/+$/, "");
  try {
    const response = await fetchImpl(`${base}/agents/${encodeURIComponent(id)}/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      // NO BRIEF TRAVELS FROM HERE EITHER. The daemon's route takes none, and sending one would be
      // a field it ignores today and a message the new worker answers the day somebody forwards it.
      body: "{}",
      redirect: "manual",
    });
    const body = await response.json().catch(() => null);
    if (body && typeof body === "object") {
      return { started: Boolean(body.started), problem: String(body.problem || ""),
        ...(typeof body.notice === "string" && body.notice ? { notice: body.notice } : {}),
        ...(body.outcomeUnknown === true ? { outcomeUnknown: true } : {}) };
    }
    return { started: false, problem: `the environment answered ${response.status}` };
  } catch (error) {
    return { started: false, problem: `the environment did not answer: ${error?.message || error}` };
  }
}

/**
 * Whether an agent gets a herdr space from its next start, set through the daemon. Never throws.
 *
 * @returns {Promise<{ok: boolean, problem: string}>}
 */
export async function setAgentHerdrSpace(agentId, show, { endpoint, fetchImpl = fetch } = {}) {
  const id = String(agentId || "");
  if (!id) return { ok: false, problem: "no agent was named" };
  const base = String(endpoint || "").replace(/\/+$/, "");
  try {
    const response = await fetchImpl(`${base}/agents/${encodeURIComponent(id)}/herdr-space`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ show: show === true }),
      redirect: "manual",
    });
    const body = await response.json().catch(() => null);
    if (body && typeof body === "object" && "ok" in body) return { ok: Boolean(body.ok), problem: String(body.problem || ""),
      ...(typeof body.herdrSpace === "boolean" ? { herdrSpace: body.herdrSpace } : {}) };
    return { ok: false, problem: `the environment answered ${response.status}` };
  } catch (error) {
    return { ok: false, problem: `the environment did not answer: ${error?.message || error}` };
  }
}

/**
 * Perform a confirmed action, or do nothing.
 *
 * ALREADY CONFIRMED BY THE TIME IT ARRIVES. `keys.mjs` turns a destructive choice into a question and
 * reports nothing until `y`, and the session resolves the target by IDENTITY against the current list
 * -- so this is handed a process the operator chose and that still exists, or it is not called at all.
 * It does not re-ask, and it must not: a second confirmation in a different layer is a prompt nobody
 * designed.
 *
 * ONLY `stop` REACHES THE WIRE. `attach` is the view's own business -- it moves the keyboard, it does
 * not touch the daemon -- and `restart` is nobody's here: respawning a managed agent is the service's
 * work and neither tier has a primitive for it. Running the one branch for every verb is how a future
 * `restart` would silently become a stop, which is the worst possible way to be wrong about a word.
 *
 * DELETE, AND IDEMPOTENT BY DESIGN. The daemon's route says so in as many words: a caller retrying a
 * stop, or a reaper racing one, must not get an error for having been second.
 *
 * NEVER THROWS. This runs inside a keyboard handler, and a request that did not land must not take
 * the operator's screen down. A failed stop shows as the process still being listed on the next
 * refresh, which is the honest signal -- the pane's own status is what reports a daemon that has
 * stopped answering.
 *
 * THE DAEMON'S REASON TRAVELS (v0.7.1 review, E8). A stop whose process survived the kill answers
 * 500 with `{problem}`, and that sentence -- which pid is still running -- is what the operator needs.
 *
 * @returns {Promise<{ok: boolean, problem: string}>} whether the daemon stopped it, and why not
 */
export async function performClientAction({ action, process: target }, { endpoint, fetchImpl = fetch } = {}) {
  const refused = (problem) => ({ ok: false, problem });
  if (action !== "stop") return refused(`${action} is not something this client can do`);
  const id = String(target?.id ?? "");
  if (!id) return refused("no process was named");
  const base = String(endpoint || "").replace(/\/+$/, "");
  try {
    const response = await fetchImpl(`${base}/processes/${encodeURIComponent(id)}`, {
      method: "DELETE",
      // NEVER FOLLOWED, for the same reason every other request in this product refuses: a 302 would
      // re-send this DELETE to whatever it points at, and a delete is not something to repeat at an
      // address nobody chose.
      redirect: "manual",
    });
    if (response?.ok) return { ok: true, problem: "" };
    const body = await Promise.resolve(response?.json?.()).catch(() => null);
    return refused(String(body?.problem || `the environment answered ${response?.status ?? "nothing"}`));
  } catch (error) {
    return refused(`the environment did not answer: ${error?.message || error}`);
  }
}

/**
 * Ask the running aify-env to remove an agent's session folder if its rule allows it now (lib/session-folders.mjs),
 * after `aify-env agents remove`. Never throws: a failure is a `problem`, and the folder then stays.
 * @returns {Promise<{agentId: string, removed: boolean, reason: string, problem: string}>}
 */
export async function forgetSessionFolder({ endpoint, agentId, fetchImpl = fetch, deadlineMs = IMPORTABLE_DEADLINE_MS } = {}) {
  const base = String(endpoint || "").replace(/\/+$/, "");
  const none = (problem) => ({ agentId, removed: false, reason: "", problem });
  try {
    // One signal for the headers and the body: a daemon that answers and then stalls cannot hold the command.
    const response = await fetchImpl(`${base}/agents/${encodeURIComponent(agentId)}/session-folder`,
      { method: "DELETE", redirect: "manual", signal: AbortSignal.timeout(deadlineMs) });
    const body = await response.json().catch(() => null);
    if (!response.ok || !body || typeof body !== "object") return none(`the environment answered ${response.status}`);
    return { agentId, removed: body.removed === true, reason: String(body.reason || ""), problem: "" };
  } catch (error) {
    return none(`the environment did not answer: ${error?.message || error}`);
  }
}
