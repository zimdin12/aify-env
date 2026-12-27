// The three calls this plugin makes to aify-comms, and the identity it makes them under.
//
// THIS IS THE ONLY FILE IN aify-env THAT NAMES AN aify-comms ENDPOINT. That is the boundary the
// whole plugin split exists to draw: a module that knows a service's URL belongs to that service,
// and everything else here is general host capability. A gate enforces it -- see the plugin's
// boundary test -- because the last boundary was prose and prose let a document claim completion for
// eight days while the thing it described was untrue.
//
// THE CREDENTIAL IS FETCHED PER CALL, never captured. A key can be rotated while this host runs, and
// a client holding a boot-time copy keeps presenting the old one until restarted. Measured
// 2026-09-02: a credential was stored, the process that needed it had read its absence at boot, and
// every request 401'd for hours while both sides reported healthy.

import { randomUUID } from "node:crypto";

import { HOST_PROOF_HEADER } from "../../host-secret.mjs";

/** How long a request may take before it is abandoned. A claim holds the connection open on purpose
 *  (long-poll), so it gets its own, larger budget rather than one shared number that must suit both. */
export const REQUEST_TIMEOUT_MS = 10_000;
export const CLAIM_TIMEOUT_MS = 35_000;

/** How long the service will hold a claim open waiting for work. Kept BELOW `CLAIM_TIMEOUT_MS`, so a
 *  quiet period ends with the service answering "nothing" rather than with this side timing out --
 *  a timeout and an idle claim look identical from here, and one of them is a fault. */
export const CLAIM_WAIT_MS = 25_000;

/** Where aify-comms mounts its API. Every call below is relative to it. */
const API_MOUNT = "/api/v1";

/** The one route both of this host's heartbeats reach: the claimer beat below and the host description. */
const HEARTBEAT_ROUTE = "/environments/heartbeat";

/**
 * WHERE THIS HOST DESCRIBES ITSELF to aify-comms -- the plugin's advertisement capability (lib/plugins/index.mjs).
 *
 * The host's advertiser beats every service that declares a route and never builds one itself: this path used to be
 * written in `lib/advertise.mjs`, which made the core name aify-comms' API (0.9.7, plan D13).
 */
export const ADVERTISEMENT_PATH = `${API_MOUNT}${HEARTBEAT_ROUTE}`;

/**
 * Who this host is, as a claimer.
 *
 * MINTED ONCE PER PROCESS. `bridgeId` is what the service arbitrates supersession on: two claimers
 * sharing an id are indistinguishable, and a new id per request would make every beat look like a
 * different claimer arriving. It is deliberately NOT derived from the machine -- restarting must
 * read as a new claimer, because the previous one's in-flight work is no longer being tracked.
 */
export function mintBridgeIdentity({ version = "", now = () => new Date() } = {}) {
  return {
    bridgeId: randomUUID(),
    bridgeVersion: String(version || ""),
    bridgeStartedAt: now().toISOString(),
    // WHAT KIND OF CLAIMER THIS IS, added 2026-09-04 (external review, Round 8 H4).
    //
    // Supersession arbitrated on START TIME alone, so a legacy aify-comms environment bridge -- one
    // on a host that has not re-run install.sh -- could start later than this host and take the
    // claimer role from it. It would then be the only party the service lets claim, which is the
    // collision the environment tier exists to end, arriving from the direction nobody was watching.
    //
    // The service cannot tell the two apart without being told: this identity and a legacy bridge's
    // carry exactly the same three fields. So it is told. `bridgeKind` reaches the service inside
    // `metadata` with the rest of the identity, and the service prefers a host tier over a bridge
    // regardless of start time -- which is what `TARGET_ARCHITECTURE.md` has said all along.
    //
    // BOTH ENDS OR NEITHER: a service that does not read this is unaffected, and a service that does
    // read it treats an absent value as "legacy", which is what every pre-0.6.2 sender is.
    bridgeKind: HOST_TIER_BRIDGE_KIND,
  };
}

/** What this host calls itself when it registers. The service prefers this over a legacy bridge. */
const HOST_TIER_BRIDGE_KIND = "aify-env";

/**
 * Who the service records as having asked for a session control from here.
 *
 * THIS TIER, BY NAME. The field ends up on the control row and in the operator's history, so it has
 * to answer "who did this" truthfully. It is not a person and must never be guessed from an
 * environment variable: a control attributed to whichever agent happened to be in `AIFY_AGENT_ID`
 * would put somebody else's name on a restart they did not ask for.
 */
const HOST_TIER_CONTROL_ACTOR = "aify-env";

/** A failed call, carrying the status so a caller can tell "refused" from "unreachable". */
export class CommsApiError extends Error {
  /** `unanswered`: the request ended without any response, whatever the cause. A status of 0 alone does not say that. */
  constructor(message, { status = 0, path = "", causeCode = "", unanswered = false } = {}) {
    super(message);
    this.name = "CommsApiError";
    this.status = status;
    this.path = path;
    this.causeCode = causeCode;
    this.unanswered = unanswered;
  }
}

export class CommsApi {
  #endpoint;
  #credential;
  #hostProof;
  #fetch;
  #identity;

  /**
   * @param {object} deps
   * @param {string} deps.endpoint      the service root, e.g. http://127.0.0.1:8800
   * @param {() => Promise<string>} deps.credential  resolved per call, never cached here
   * @param {() => string} [deps.hostProof]  this host's proof for this service (lib/host-secret.mjs)
   * @param {object} deps.identity      from `mintBridgeIdentity`
   * @param {Function} [deps.fetchImpl] injected so tests reach no network
   */
  constructor({ endpoint, credential, identity, hostProof = null, fetchImpl = globalThis.fetch } = {}) {
    this.#endpoint = String(endpoint || "").replace(/\/+$/, "");
    if (!this.#endpoint) throw new TypeError("CommsApi needs an endpoint");
    if (typeof credential !== "function") throw new TypeError("CommsApi needs a credential resolver");
    if (!identity || !identity.bridgeId) throw new TypeError("CommsApi needs a bridge identity");
    this.#credential = credential;
    this.#hostProof = hostProof;
    this.#identity = identity;
    this.#fetch = fetchImpl;
  }

  #readProof() {
    try { return String(this.#hostProof?.() || ""); } catch { return ""; }
  }

  /** The identity every call carries, exposed so a caller can report which claimer it is. */
  get identity() { return { ...this.#identity }; }

  async #send(method, path, body, timeoutMs = REQUEST_TIMEOUT_MS, requireJson = false, cancel = null) {
    const key = String((await this.#credential()) || "");
    const headers = { "Content-Type": "application/json" };
    // A host with no key sends none rather than an empty header: an empty `X-API-Key` is a WRONG
    // key to a service that requires one, and the two produce different diagnoses.
    if (key) headers["X-API-Key"] = key;
    // WHICH HOST THIS IS, beyond holding the key (external review of 0.8.1, HIGH 2). A proof that cannot be
    // read is left off rather than failing the call: the service names a missing proof on the routes that
    // need one, and the rest of this host's work goes on.
    const proof = this.#readProof();
    if (proof) headers[HOST_PROOF_HEADER] = proof;
    const redact = text => [key, proof].filter(Boolean).reduce((clean, secret) => clean.split(secret).join('[redacted]'), String(text));
    let response;
    try {
      const deadline = AbortSignal.timeout(timeoutMs);
      const signal = cancel ? AbortSignal.any([cancel, deadline]) : deadline;
      signal.throwIfAborted();
      response = await this.#fetch(`${this.#endpoint}${API_MOUNT}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        // Carries X-API-Key, so it must never follow a redirect to wherever a 3xx points.
        redirect: "manual",
        signal,
      });
    } catch (error) {
      // Unreachable is not the same as refused, and a caller must be able to tell them apart: one
      // means retry, the other means a person has to change something.
      throw new CommsApiError(redact(error?.message || error), { status: 0, path, causeCode: error?.cause?.code, unanswered: true });
    }
    if (!response.ok) {
      const detail = redact(await response.text().catch(() => ""));
      throw new CommsApiError(
        `${method} ${path} -> ${response.status}${detail ? `: ${detail.slice(0, 300)}` : ""}`,
        { status: response.status, path },
      );
    }
    if (response.status === 204 && !requireJson) return {};
    return response.json().catch(() => {
      if (requireJson) throw new CommsApiError(`${method} ${path} returned no valid JSON`,
        { status: response.status, path });
      return {};
    });
  }

  /**
   * Say this host is a CLAIMER for this environment.
   *
   * THE `bridgeId` IS THE WHOLE POINT. The service stamps `metadata.bridgeLastSeen` only for a
   * heartbeat carrying one, and `/spawn` reads that field to decide whether anything can claim. This
   * host's ordinary advertisement omits the id by design -- it describes the host rather than
   * offering to run things -- so without this call the row reads `online` and every spawn is refused.
   */
  //: `heldTerminals`, when given as a list, is every terminal this host holds a live process for.
  //: The service ends this environment's other confirmed terminals on it, so it travels ONLY as a
  //: list: a caller that cannot say sends nothing, and the service reads absent as "an older host,
  //: do nothing" -- never as "holds nothing".
  async heartbeat(advertisement = {}, { heldTerminals } = {}) {
    // `bridgeId` TOP-LEVEL, the rest inside `metadata`, because that is where the service reads
    // them. Sending `bridgeStartedAt` alongside `bridgeId` at the top level looked right and failed
    // silently: supersession arbitration reads the incoming start time from `metadata`, found none,
    // and took the "keep the existing bridge" branch -- returning `ok: true` while stamping nothing.
    // A heartbeat that is accepted and ignored is indistinguishable from one that worked, which is
    // why this cost a live debugging session rather than a test.
    const { bridgeId, ...bridgeMetadata } = this.#identity;
    return this.#send("POST", HEARTBEAT_ROUTE, {
      ...advertisement,
      bridgeId,
      metadata: {
        ...(advertisement.metadata || {}),
        ...bridgeMetadata,
        ...(Array.isArray(heldTerminals) ? { heldTerminals: heldTerminals.map(String) } : {}),
      },
    });
  }

  /** Ask for one spawn request, waiting up to `CLAIM_WAIT_MS` for one to appear. */
  async claim({ environmentId, machineId = "" } = {}) {
    return this.#send("POST", "/spawn-requests/claim", {
      environmentId,
      machineId,
      bridgeId: this.#identity.bridgeId,
      waitMs: CLAIM_WAIT_MS,
    }, CLAIM_TIMEOUT_MS);
  }

  /**
   * Ask for the terminal work this environment has been given.
   *
   * A SECOND LONG-POLL, beside the spawn claim, because they answer different questions. A spawn
   * claim asks "is there an agent to register here"; this asks "is there a process to run". The
   * aify-comms bridge kept them as two loops for the same reason, and merging them would make one
   * quiet queue delay the other.
   */
  // `inputGuards` names the guarded input versions this host carries out (#74) and `guardedRuntimes` the runtimes it can
  // judge one for. Sent only together and only when there are both, so the service hands a guarded control only to a
  // claim that can honour it for that runtime; a service that predates them ignores the fields.
  async claimControls({ environmentId, waitMs = CLAIM_WAIT_MS, inputGuards = [], guardedRuntimes = [] } = {}) {
    return this.#send("POST", "/terminals/controls/claim", {
      environmentId,
      bridgeId: this.#identity.bridgeId,
      waitMs,
      ...(inputGuards.length && guardedRuntimes.length ? { inputGuards: [...inputGuards], guardedRuntimes: [...guardedRuntimes] } : {}),
    }, CLAIM_TIMEOUT_MS);
  }

  /** Whether an agent gets a herdr space from its next start; the service keeps the setting. */
  async setHerdrSpace(agentId, show) {
    return this.#send("PATCH", `/agents/${encodeURIComponent(agentId)}/herdr-space`, { show: show === true });
  }

  /**
   * EVERYTHING NEEDED TO RUN ONE TERMINAL, from the tier that composed it.
   *
   * The service owns the launch -- the program, its argv, and the aify-owned environment -- because
   * it is the tier that knows what a runtime needs. This host adds only what the service cannot
   * know: its own base environment, and any directory that must exist on this machine. Asking for
   * it is what makes aify-env a process host rather than a second implementation of aify-comms.
   */
  async launch(terminalId) {
    return this.#send("GET", `/terminals/${encodeURIComponent(terminalId)}/launch`, undefined);
  }

  /**
   * A terminal's output, and eventually how it ended.
   *
   * THE SERVICE LEARNS A WORKER IS ALIVE ONLY FROM THIS. Nothing else reports it: the process runs
   * on this host, and the row the service reconciles against is written by these posts. Measured
   * 2026-09-03, when this call did not exist: fourteen workers ran perfectly, the service heard
   * nothing, reconciled every terminal as a dead ghost, and asked for a replacement — which this
   * host dutifully started beside the one still running.
   *
   * `bridgeId` travels so the service can tell whose terminal this is, the same identity the
   * heartbeat and the claim carry.
   */
  async terminalOutput(terminalId, body = {}) {
    return this.#send("POST", `/terminals/${encodeURIComponent(terminalId)}/output`, {
      ...body,
      bridgeId: this.#identity.bridgeId,
    });
  }

  /** Say what became of one terminal control. Every claimed control is reported, including the ones
   *  that failed: a control the service never hears about again is one it hands to nobody else. */
  async reportControl(controlId, patch = {}) {
    return this.#send("PATCH", `/terminals/controls/${encodeURIComponent(controlId)}`, patch);
  }

  /**
   * Every agent this service knows, so an operator on this host can be shown the ones it could
   * start. Read-only, and the only call here that asks about agents rather than about work.
   */
  async agents() {
    // Validate before the picker filters the table into an array. A valid empty
    // table is evidence; missing data or a refusal must not become that same [].
    const roster = await this.#send("GET", "/agents", undefined, REQUEST_TIMEOUT_MS, true);
    if (roster?.ok === false) {
      throw new CommsApiError(`agent roster refused: ${roster.error || "no reason given"}`, { path: "/agents" });
    }
    if (!roster || typeof roster !== "object" || Array.isArray(roster)
        || !roster.agents || typeof roster.agents !== "object" || Array.isArray(roster.agents)) {
      throw new CommsApiError("aify-comms returned no usable agent roster", { path: "/agents" });
    }
    return roster;
  }

  // ── reads for the doctor rows this plugin answers (`doctor-checks.mjs`) ──────────────────────
  // Read-only GETs, one method per route so the service's route gate can drive each one.

  /** The terminals the service holds live. LIVE explicitly: `env-processes` means nothing over ended ones. */
  async liveTerminals() {
    return this.#send("GET", "/terminals?status=live&limit=500", undefined, REQUEST_TIMEOUT_MS, true);
  }

  /** Every environment, with its claimer stamp (`spawnClaim`) and machine id. */
  async environments() {
    return this.#send("GET", "/environments", undefined, REQUEST_TIMEOUT_MS, true);
  }

  /** The bridges beating now. */
  async bridges() {
    return this.#send("GET", "/bridges", undefined, REQUEST_TIMEOUT_MS, true);
  }

  /** The last `lines` of one agent's console, with `live` and `reconstructed`. */
  async agentConsole(agentId, lines = 6) {
    return this.#send("GET", `/agents/${encodeURIComponent(agentId)}/console?lines=${encodeURIComponent(lines)}`,
      undefined, REQUEST_TIMEOUT_MS, true);
  }

  /**
   * Start a DEFINED agent: the service builds its spawn from the definition it holds, whether or not
   * the agent has ever run (P0 C7).
   *
   * NO `body` FIELD, EVER. A control's body once became the new worker's first message, and measured on
   * this fleet all 21 self-issued spawn requests followed one, 45 to 75 seconds later: a freshly-started
   * agent read the receipt as an instruction and restarted itself. The signature takes none.
   */
  async startAgent(agentId) {
    return this.#send("POST", `/agents/${encodeURIComponent(agentId)}/control`, {
      action: "start",
      from_agent: HOST_TIER_CONTROL_ACTOR,
    }, REQUEST_TIMEOUT_MS, true);
  }

  /**
   * Publish this host's complete agent-definition snapshot (P0 C3). The service fences it to this
   * environment's current claimer and to its machine, which is why both travel.
   */
  async pushDefinitions(environmentId, { machineId, storeId, revision, snapshotDigest, entries }) {
    return this.#send("PUT", `/environments/${encodeURIComponent(environmentId)}/agent-definitions`, {
      bridgeId: this.#identity.bridgeId, machineId, storeId, revision, snapshotDigest, entries,
    });
  }

  /** The change requests this machine's current store should apply, marked claimed (C4). */
  async claimDefinitionRequests(environmentId, machineId, { signal } = {}) {
    return this.#send("POST", `/environments/${encodeURIComponent(environmentId)}/definition-requests/claim`, {
      bridgeId: this.#identity.bridgeId, machineId, waitMs: CLAIM_WAIT_MS,
    }, CLAIM_TIMEOUT_MS, true, signal);
  }

  /** Claim only requests whose action and optional intent this host can honor. */
  async claimLifecycleRequests(environmentId, machineId, actions, capabilities, { signal } = {}) {
    return this.#send("POST", `/environments/${encodeURIComponent(environmentId)}/lifecycle-requests/claim`, {
      bridgeId: this.#identity.bridgeId, machineId, actions, capabilities, waitMs: CLAIM_WAIT_MS,
    }, CLAIM_TIMEOUT_MS, true, signal);
  }

  /** The model reads asked for this machine's agents, waiting up to `CLAIM_WAIT_MS` for one (0.9.1 3B). */
  async claimModelReads(environmentId, machineId) {
    return this.#send("POST", `/environments/${encodeURIComponent(environmentId)}/model-reads/claim`, {
      bridgeId: this.#identity.bridgeId, machineId, waitMs: CLAIM_WAIT_MS,
    }, CLAIM_TIMEOUT_MS);
  }

  /** What each agent's session runs, by agent id: `{model, at}` or `{unknown}`. */
  async answerModelRead(environmentId, readId, machineId, results) {
    return this.#send("POST", `/environments/${encodeURIComponent(environmentId)}/model-reads/${encodeURIComponent(readId)}/answer`,
      { bridgeId: this.#identity.bridgeId, machineId, results });
  }

  async prepareLifecycleLaunch(environmentId, requestId, machineId) {
    return this.#send("POST", `/environments/${encodeURIComponent(environmentId)}/lifecycle-requests/${encodeURIComponent(requestId)}/launch`,
      { bridgeId: this.#identity.bridgeId, machineId });
  }

  async reportLifecycleAttachment(environmentId, requestId, machineId, attachment) {
    return this.#send("POST", `/environments/${encodeURIComponent(environmentId)}/lifecycle-requests/${encodeURIComponent(requestId)}/attachment`,
      { ...attachment, bridgeId: this.#identity.bridgeId, machineId });
  }

  async reportLifecycleRequest(environmentId, requestId, machineId, result) {
    return this.#send("POST", `/environments/${encodeURIComponent(environmentId)}/lifecycle-requests/${encodeURIComponent(requestId)}/result`,
      { ...result, bridgeId: this.#identity.bridgeId, machineId });
  }

  /** What this host did with one claimed request: `{status, outcome, resultIncarnation?, resultRevision?}`. */
  async reportDefinitionRequest(environmentId, requestId, machineId, result) {
    const path = `/environments/${encodeURIComponent(environmentId)}/definition-requests/${encodeURIComponent(requestId)}/result`;
    return this.#send("POST", path, { ...result, bridgeId: this.#identity.bridgeId, machineId });
  }

  /** Report what became of a claimed request. Carries the bridgeId so the service can tell whether
   *  the claimer reporting is still the one it handed the work to. */
  async report(spawnRequestId, patch = {}) {
    return this.#send("PATCH", `/spawn-requests/${encodeURIComponent(spawnRequestId)}`, {
      ...patch,
      bridgeId: this.#identity.bridgeId,
    });
  }
}
