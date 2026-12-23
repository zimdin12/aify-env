// What a service may ask this environment to do.
//
// Pure request in, response out. The transport lives in bin/aify-env.mjs; every rule lives here, where
// it is pinned by tests that do not have to bind a port. A test that binds a port fails for reasons
// unrelated to the rule it was checking.
//
// REGISTRATION IS NOT AUTHORISATION. A request from a registered service is allowlist-checked exactly
// like any other. A host that runs whatever a known caller asks for is one compromised service away
// from running anything, and "it came from aify-comms" is not evidence about the file being started.
//
// A KNOWN TOCTOU, written down rather than hidden: the launcher is read to be judged and then started
// by path, so a file swapped between those two moments would be judged as one thing and run as
// another. Closing it properly needs execution from the descriptor that was read, which node does not
// offer. On a host where an attacker can rewrite files in the launcher directory they can also write a
// marker, so this window is not the weakest link — but it is a window, and the next person should know
// it is there rather than discover it.

import { inputPayload } from "./input-encoding.mjs";
import { viewerFrom } from "./terminal-size-owner.mjs";
import { buildStartSpec } from "./start-spec.mjs";
import { SpawnFailure } from "./piped-spawn.mjs";
import { StartAdmissionRefusal } from './start-admission-refusal.mjs';
import { stopAndVerify } from "./verified-stop.mjs";
import { readAgentStates } from "./agent-state-read.mjs";
import { agentStartPort, herdrSpaceSetter } from './local-agent-starts.mjs';

const isPlainObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

const ok = (status, body) => ({ status, body });
const error = (status, message) => ({ status, body: { error: message } });

/**
 * The routes, as a table.
 *
 * This was one 74-line if-chain, and a router's whole job is to be readable at a glance: which paths
 * exist, which methods each takes, what answers. A reader who has to trace five nested branches to
 * learn that is reading an implementation instead of a specification.
 *
 * `match` returns the captured id, or null when the path is not this route. Order matters only for the
 * two `/processes/:id/...` routes, which must be tried before the bare `/processes/:id`.
 */
const ROUTES = [
  {
    name: "/agents/:id/launcher-ready",
    methods: ["POST"],
    match: (path) => path.match(/^\/agents\/([^/]+)\/launcher-ready$/)?.[1] ?? null,
    handle: (agentId, { body }, { runner }) => runner?.acknowledgeLauncher?.(agentId, body) === true
      ? ok(200, { acknowledged: true, agentId, instance: body.instance, lifetime: body.lifetime })
      : error(409, "no matching pending launcher birth"),
  },
  {
    name: "/agents/:id/resident-started",
    methods: ["POST"],
    match: (path) => path.match(/^\/agents\/([^/]+)\/resident-started$/)?.[1] ?? null,
    handle: (id, request, deps) => typeof deps.lifecycle?.residentStarted === "function"
      ? deps.lifecycle.residentStarted(id, request.body)
      : ok(503, { agentId: id, consumed: false, reason: "startup-unavailable" }),
  },
  {
    name: "/agents/state",
    methods: ["GET"],
    match: (path) => path === "/agents/state" ? "" : null,
    handle: (_id, _request, deps) => readAgentStates(deps),
  },
  {
    // Existing loopback/no-key posture refuses browser origins, not forged reports from same-user local code.
    name: "/agents/:id/turn-event",
    methods: ["POST"],
    turnEvent: true,
    match: (path) => path.match(/^\/agents\/([^/]+)\/turn-event$/)?.[1] ?? null,
    handle: (id, request, deps) => deps.turnEvents
      ? deps.turnEvents.receive(id, request.body, deps.measureTurnPhase)
      : ok(503, { agentId: id, applied: false, reason: "state-unavailable" }),
  },
  {
    name: "/agents/:id/model-selection",
    methods: ["POST"],
    match: (path) => path.match(/^\/agents\/([^/]+)\/model-selection$/)?.[1] ?? null,
    handle: (id, request, deps) => typeof deps.modelSelections?.receive === "function"
      ? deps.modelSelections.receive(id, request.body)
      : ok(503, { agentId: id, applied: false, reason: "model-selection-unavailable" }),
  },
  {
    // An agent's session folder, asked after `aify-env agents remove` (lib/session-folders.mjs); same posture as turn-event.
    name: "/agents/:id/session-folder",
    methods: ["DELETE"],
    match: (path) => path.match(/^\/agents\/([^/]+)\/session-folder$/)?.[1] ?? null,
    handle: async (id, _request, deps) => deps.sessionFolders
      ? ok(200, await deps.sessionFolders.forget(id))
      : ok(503, { agentId: id, removed: false, reason: "state-unavailable" }),
  },
  {
    // The agent's hermes gateway, for its current lifetime only (lib/agent-gateways.mjs); same posture as turn-event.
    name: "/agents/:id/gateway",
    methods: ["POST"],
    match: (path) => path.match(/^\/agents\/([^/]+)\/gateway$/)?.[1] ?? null,
    handle: (id, request, deps) => deps.gateways
      ? deps.gateways.receive(id, request.body)
      : ok(503, { agentId: id, ok: false, reason: "state-unavailable" }),
  },
  {
    // The agent's own context room for its turn-start brief (lib/agent-contexts.mjs); instance and lifetime in headers.
    name: "/agents/:id/context",
    methods: ["GET"],
    match: (path) => path.match(/^\/agents\/([^/]+)\/context$/)?.[1] ?? null,
    handle: (id, request, deps) => deps.contexts && deps.runner?.screenContext
      ? deps.contexts.read(id, request.headers ?? {}, lifetime => deps.runner.screenContext(lifetime))
      : ok(503, { version: 1, agentId: id, refused: "state-unavailable" }),
  },
  {
    name: "/health",
    methods: ["GET"],
    match: (path) => (path === "/health" ? "" : null),
    handle: (_id, _request, deps) => ok(200, {
      status: "healthy",
      version: deps.version,
      // WHICH CODE, not which release. `version` is the VERSION file and does not move for a fix;
      // this does. The TUI reads both from here rather than off disk, so what it shows is what
      // this process loaded -- the only reading that can answer "did my restart take?".
      build: deps.build ?? "",
      // AND WHAT IS ON DISK NOW, so the comparison does not need a second command and a human eye.
      // `build` is what this process LOADED; equal means current, different means a restart would
      // pick something up. Both travel rather than a boolean: an operator told to restart -- which
      // reaps this daemon's managed workers -- is owed the two identities behind the advice.
      // EMPTY WHEN UNKNOWN, never a guess: a caller that cannot compute it omits it, and a reader
      // must treat the absence as `cannot tell` rather than as a mismatch.
      codeOnDisk: deps.codeOnDisk ?? "",
      // WHERE THIS DAEMON WILL START WORK: the folders it was started in. The doctor names the defined agents outside
      // them (`agents-outside-roots`). Null when the daemon does not say, never a guess.
      cwdRoots: Array.isArray(deps.cwdRoots) ? [...deps.cwdRoots] : null,
      // AND WHAT ~/.aify/launch-roots.json ADDED to them, or why it added nothing (lib/launch-roots.mjs); the doctor's
      // `launch-roots` row. Null when the daemon does not say.
      launchRootsFile: deps.launchRootsFile && typeof deps.launchRootsFile === "object"
        ? { file: String(deps.launchRootsFile.file ?? ""), stored: [...(deps.launchRootsFile.stored ?? [])], problem: String(deps.launchRootsFile.problem ?? "") }
        : null,
      // WHERE KEYSTROKES CAN GO FASTER, advertised rather than guessed. Empty means this daemon has
      // no local socket -- switched off, older, or it failed to listen -- and a client uses HTTP.
      // A client on another host or in WSL cannot open it whatever it says here, which is why the
      // client always keeps the HTTP path it arrived on.
      inputSocket: deps.inputSocket ?? "",
      // WHO IS ANSWERING. A replacement instance has to be able to stop the incumbent, and asking it
      // beats scanning the process table: the port tells you which process to ask, and the answer says
      // whether it is one of ours at all. Killing whatever happens to hold a port is how you end
      // somebody else's server.
      pid: deps.pid ?? process.pid,
      ...(Object.hasOwn(deps, 'ownerIdentity') ? { ownerIdentity: deps.ownerIdentity } : {}),
      ...(deps.ownershipRecovery ? { ownershipRecovery: deps.ownershipRecovery } : {}),
      // WHICH INSTANCE MINTED THE HANDLES BELOW. Process ids are unique within an instance and
      // nowhere else -- a restart used to mint `p1` again, for a different agent on a different pid,
      // and a consumer holding a handle across the outage got YES to "is p1 still listed" about a
      // stranger. The id itself carries this now, so a stale handle simply does not match; this field
      // is here so a consumer can SAY which instance answered rather than only fail to match.
      instance: typeof deps.runner.instance === "function" ? deps.runner.instance() : "",
      // Uptime is DERIVED HERE, where a clock is allowed. The view is pure and must not hold one,
      // and it was reading a `uptimeMs` nobody supplied -- which is why every row read "up -".
      processes: deps.runner.list().map((entry) => ({
        ...entry,
        uptimeMs: Number.isFinite(entry.startedAtMs) ? Date.now() - entry.startedAtMs : null,
      })),
      unknown: deps.unknown ?? [],
      // LIFETIME, beside the current list. An empty `processes` is ambiguous exactly where it
      // matters -- idle, or broken -- and the operator read it as broken. Reported from this
      // environment's own counters; nothing here asks a service what its agents are doing.
      history: typeof deps.runner.history === "function"
        ? deps.runner.history()
        : { startedTotal: 0, lastExitAtMs: null },
      // Stated rather than inferred. A consumer that has to work out whether it got a terminal from
      // output that looks slightly wrong is a consumer that will get it wrong.
      terminals: deps.terminals ?? { available: false, reason: "not reported" },
      // WHETHER THIS DAEMON HOLDS THE RESIDENTS ROLE for its home, and why not when it does not (B1): the generation and
      // the publisher instance it publishes residents under while it does. Null from a daemon that does not say.
      residents: deps.residents ?? null,
      // WHO IS ADVERTISING THIS HOST. Exactly one tier may describe a host's runtimes and roots --
      // two writing the same last-writer-wins fields flap the row, and none leaves it stale. The
      // aify-comms bridge omits host facts when this is true, and resumes sending them when it is
      // false or when this daemon does not answer at all. Defaults to FALSE: a daemon too old to
      // report it is one that is not advertising, and the bridge must keep the job.
      advertising: deps.advertising === true,
      // PER SERVICE, because "am I advertising?" has no single answer once there is more than one
      // consumer. The scalar above was `enabled && targets.length > 0` and consulted no result, so
      // a target answering 401 or 500 still reported true and its bridge stood down for a beat it
      // never received. Each entry records the last ACCEPTED beat, so a consumer can ask about
      // ITSELF: `advertisingTo["aify-comms"].fresh`. A consumer that does not find its own name
      // must keep advertising -- absence is not evidence that it was told.
      advertisingTo: deps.advertisingTo ?? {},
      // WHETHER ADVERTISING IS ARMED AT ALL, which is a different question from whether it is being
      // heard. `AIFY_ADVERTISE=0` hands the job back to the bridge deliberately, so a host with no
      // credential is configured exactly as intended and must not be reported as broken.
      //
      // NULL WHEN NOT REPORTED, never `false`. A daemon too old to send this has said nothing, and
      // defaulting to `false` would turn that silence into "advertising is off" -- which reads as a
      // PASS and hides the very host the credential rows exist to find.
      advertisingEnabled: deps.advertisingEnabled ?? null,
      // NAMES AND A BOOLEAN, never a key.
      //
      // THESE THREE WERE COMPUTED AND DROPPED HERE, which is why `advertise-cred` read `??` on every
      // host. `bin/aify-env.mjs` builds all of them and passes them as deps; this handler forwarded
      // `advertising` and `advertisingTo` and let the rest fall on the floor, so
      // `environment-report.mjs` read `body.advertiseCredentials` and got `undefined` forever. The
      // check then said "restart it on a build that does" -- advice for a build that has never
      // existed, sending an operator to reap their own managed workers for nothing.
      //
      // A producer and a reader pointed at different carriers, with a middle layer that drops the
      // field: both ends had tests and both were green, because each supplied the other's side.
      advertiseCredentials: deps.advertiseCredentials ?? null,
      // The outcome of the last beat per target, so a reader can tell a refusal from an outage.
      advertiseAttempts: deps.advertiseAttempts ?? null,
      serviceContacts: deps.serviceContacts ?? [],
      rosterRevision: deps.rosterRevision ?? null,
      // The entries this host is silent to because they said `"advertise": false`, and any `advertise` value that
      // was not a boolean and so changed nothing. Null when not reported, like the three above, and forwarded here
      // for the reason they are: a field built in the daemon and dropped in this handler is a field nobody sees.
      advertiseOptedOut: deps.advertiseOptedOut ?? null,
      advertiseIgnored: deps.advertiseIgnored ?? null,
      // WHAT EACH SERVICE PLUGIN IS DOING, which `advertising` above does NOT answer. Advertising
      // DESCRIBES this machine; a plugin CLAIMS work on it, and those are separate capabilities on
      // purpose -- the split exists so a host with no claimer stops reading as ready. On 2026-09-02
      // the advertiser was healthy for hours while the aify-comms plugin's every heartbeat was
      // discarded, `/spawn` refused six times, and this endpoint reported only the half that worked.
      // An operator asking "is aify-env working" got yes.
      //
      // AN EMPTY ARRAY IS A REAL ANSWER -- no plugin started -- and is distinguishable from a daemon
      // too old to have the field at all, which is what a reader gets for `undefined`.
      plugins: deps.plugins ?? [],
      // The services whose plugin is not running now, and where it failed (plugin-failures.mjs). `plugins` lists only
      // started ones, so without this a plugin that failed looked like one nobody registered.
      pluginFailures: deps.pluginFailures ?? [],
      diagnosticNotices: deps.diagnosticNotices ?? [],
      ...(deps.turnEventTiming ? { turnEventTiming: deps.turnEventTiming() } : {}),
      // This environment's OWN io, the only traffic it can honestly report.

      traffic: deps.traffic ?? { requests: 0, bytesOut: 0 },
    }),
  },
  {
    name: "/processes/:id/output",
    methods: ["GET"],
    match: (path) => captureId(path, "/output"),
    handle: (id, _request, deps) => {
      // Answered here, streamed by the transport. A caller must be able to tell "no such process" from
      // "a process that has printed nothing yet": one is a 404, the other an open stream that is simply
      // quiet, and conflating them makes a console look broken for a reason nobody can see.
      if (!deps.runner.canStream(id)) return error(404, `no such process: ${id}`);
      return { status: 200, body: null, stream: id };
    },
  },
  {
    // WHO THIS IS, ARRIVING LATE. `POST /processes` takes a label because the caller usually knows
    // the answer at spawn time. It does not always: a launcher can start with no identity and
    // register itself mid-conversation, and the operator's rule is that a wrapper registered later
    // must end up indistinguishable from one registered at launch. So the label is a value that can
    // be corrected, not a fact fixed at birth.
    //
    // STILL MEANINGLESS TO THIS TIER. aify-env stores and displays it and reads nothing into it,
    // exactly as at spawn. What changed is when it may be told, not what it understands.
    name: "/processes/:id/label",
    methods: ["POST"],
    match: (path) => captureId(path, "/label"),
    handle: (id, request, deps) => {
      const body = request.body;
      if (!isPlainObject(body)) {
        return error(400, "a label request must be a JSON object");
      }
      if (typeof body.label !== "string") {
        return error(400, "a label request must carry a string label");
      }
      // NOT FOUND IS A 404, not a silent success. A caller reconciling labels has to be able to
      // tell 'I relabelled it' from 'that process is gone', or it will keep trying forever.
      if (!deps.runner.relabel(id, body.label)) {
        return error(404, `no such process: ${id}`);
      }
      return { status: 204, body: null };
    },
  },
  {
    name: "/processes/:id/input",
    methods: ["POST"],
    match: (path) => captureId(path, "/input"),
    handle: (id, request, deps) => {
      if (!isPlainObject(request.body)) return error(400, "an input request must carry a string `data`");
      // WHAT THE BYTES MEAN IS THE SENDER'S TO SAY. A raw-stdin client sends latin1 bytes and the
      // dashboard sends text; writing both as text double-encodes one of them. See input-encoding.mjs.
      const payload = inputPayload(request.body);
      if (!payload.ok) return error(400, payload.error);
      // WHO IS TYPING, so the terminal takes that viewer's size first (terminal-size-owner.mjs).
      const viewer = viewerFrom(request.body);
      if (!viewer.ok) return error(400, viewer.error);
      const written = deps.runner.write(id, payload.value, viewer.value);
      // Refused rather than silently dropped: a console typing into a process that has gone must be
      // told, or the operator types into a void and concludes the agent is ignoring them.
      // 404 only when the process is gone; a key withheld from a live one is a 409.
      if (!written.ok) return error(/no such process/i.test(written.error) ? 404 : 409, written.error);
      return { status: 204, body: null };
    },
  },
  {
    name: "/processes/:id/resize",
    methods: ["POST"],
    match: (path) => captureId(path, "/resize"),
    handle: (id, request, deps) => {
      if (!isPlainObject(request.body)) return error(400, "a resize request must be a JSON object");
      const viewer = viewerFrom(request.body);
      if (!viewer.ok) return error(400, viewer.error);
      const resized = deps.runner.resize(id, request.body.cols, request.body.rows, viewer.value);
      // 409 rather than 404 when there is simply no terminal: the process exists, the request does not
      // apply to it, and a console must tell those apart before it decides to retry.
      if (!resized.ok) {
        return error(/no such process/i.test(resized.error) ? 404 : 409, resized.error);
      }
      return { status: 204, body: null };
    },
  },
  {
    name: "/processes",
    methods: ["GET", "POST"],
    match: (path) => (path === "/processes" ? "" : null),
    handle: (_id, request, deps) => (request.method === "GET"
      ? ok(200, { processes: deps.runner.list() })
      : startProcess(request.body, deps)),
  },
  // ── STARTING A KNOWN AGENT ───────────────────────────────────────────────────────────────────
  //
  // WHY THE ROUTES EXIST AT ALL, given the client could ask aify-comms itself: it has no credential
  // and no endpoint. The service plugin holds both, this daemon holds the plugin, and the TUI is a
  // client on the other side of loopback -- so the capability lives where the credential does and
  // both tiers reach one implementation. The alternative is a second credential resolver in a
  // process whose whole job is drawing a screen.
  //
  // A DAEMON WITH NO SUCH PLUGIN ANSWERS 503, not an empty list. Those two render identically and
  // one of them means the operator should look at their plugin configuration rather than at their
  // agents. The body still carries `agents` and `problem` in both cases, so a view has one shape to
  // render whatever happened.
  {
    // The running agents in the order of Herdr's sidebar (lib/herdr-space-order.mjs). A view asks only while it lists them so.
    name: "/agents/herdr-order",
    methods: ["GET"],
    match: (path) => (path === "/agents/herdr-order" ? "" : null),
    handle: async (_id, _request, deps) => ok(200, deps.herdrOrder ? await deps.herdrOrder()
      : { order: null, problem: "this aify-env does not run in a Herdr of its own" }),
  },
  {
    name: "/agents/startable",
    methods: ["GET"],
    match: (path) => (path === "/agents/startable" ? "" : null),
    handle: async (_id, _request, deps) => {
      const agents = agentStartPort(deps.agents, deps.lifecycle?.localStarts);
      // THE SAME SHAPE ON BOTH PATHS, `service` included. A field present on one status and absent on
      // the other is two shapes for a view to render, which is the thing this route's own comment
      // promises it will not be -- and the reader would meet the difference only on the failing path.
      if (!agents) {
        return ok(503, { agents: [], skipped: [], problem: "no service plugin on this host can start agents", service: "" });
      }
      const answer = await agents.list();
      // THE CAPABILITY NAMES ITSELF; this daemon does not name it. Empty when the capability does not
      // say, which a view renders as an unattributed wait rather than as a guess.
      return ok(200, {
        agents: answer?.agents ?? [],
        //: WHAT IT REFUSED, so a view can say why a known agent is absent. Same shape on both paths.
        skipped: answer?.skipped ?? [],
        problem: String(answer?.problem || ""),
        service: String(answer?.service ?? agents.service ?? ""),
      });
    },
  },
  {
    name: "/agents/importable",
    methods: ["GET"],
    match: (path) => (path === "/agents/importable" ? "" : null),
    // WHAT EACH SERVICE KNOWS OF THIS MACHINE'S AGENTS, read as definitions (P0 C10), and which ids this
    // host already defines. `aify-env agents import` plans from it and the doctor reports from it.
    //
    // EVERY SERVICE IS ASKED AND ANSWERS FOR ITSELF: one that fails is a report carrying its problem,
    // never a reason to drop the others, whose disagreement is the thing an import must show.
    handle: async (_id, _request, deps) => {
      const offers = (deps.agentServices ?? []).filter((offer) => typeof offer?.importable === "function");
      let defined = null;
      let definedProblem = deps.definitions ? "" : "this aify-env holds no definition store";
      if (deps.definitions) {
        try {
          // An unreadable file is still an id this host defines, and an import must not overwrite it.
          const listed = await deps.definitions.list();
          defined = [...listed.definitions.map((entry) => entry.id), ...listed.unreadable];
        } catch (failure) {
          definedProblem = String(failure?.message || failure);
        }
      }
      if (!offers.length) {
        return ok(503, { services: [], defined, definedProblem, problem: "no service plugin on this host can report its agents" });
      }
      const services = [];
      for (const offer of offers) {
        const service = String(offer.service || "");
        try {
          const answer = await offer.importable();
          services.push({ service, agents: Array.isArray(answer?.agents) ? answer.agents : [], problem: String(answer?.problem || "") });
        } catch (failure) {
          services.push({ service, agents: [], problem: String(failure?.message || failure) });
        }
      }
      return ok(200, { services, defined, definedProblem, problem: "" });
    },
  },
  {
    name: "/agents/:id/start",
    methods: ["POST"],
    match: (path) => captureIdUnder(path, "/agents/", "/start"),
    // THE STATUS AND THE BODY AGREE, deliberately. A refusal is an ordinary answer here -- the agent
    // came up in between, it has no session, the service said no -- and it carries a reason no HTTP
    // code can express. Answering 200 with `started: false` would read as success to a caller that
    // checks only `response.ok`; answering 409 with no body would lose the reason. So both travel,
    // and a caller reading either signal alone still gets the right answer.
    handle: async (id, _request, deps) => {
      const agents = agentStartPort(deps.agents, deps.lifecycle?.localStarts);
      if (!agents) {
        return ok(503, { started: false, agentId: id, sessionId: "", problem: "no service plugin on this host can start agents" });
      }
      const result = await agents.start(id);
      return ok(result?.started ? 200 : 409, {
        started: Boolean(result?.started),
        agentId: String(result?.agentId || id),
        sessionId: String(result?.sessionId || ""),
        problem: String(result?.problem || ""),
        ...(result?.notice ? { notice: result.notice } : {}),
        ...(result?.outcomeUnknown === true ? { outcomeUnknown: true } : {}),
      });
    },
  },
  {
    name: "/agents/:id/herdr-space",
    methods: ["POST"],
    match: (path) => captureIdUnder(path, "/agents/", "/herdr-space"),
    // WHETHER AN AGENT GETS A HERDR SPACE FROM ITS NEXT START, kept by the service the plugin speaks
    // for. The status and the body agree for the reason the start route gives.
    handle: async (id, request, deps) => {
      if (!isPlainObject(request.body) || typeof request.body.show !== "boolean") {
        return error(400, "a herdr-space request must be a JSON object with a boolean show");
      }
      const write = herdrSpaceSetter(deps.agents, deps.lifecycle?.localStarts);
      const result = await write?.(id, request.body.show);
      if (!result) return ok(503, { ok: false, agentId: id, problem: "neither a local definition nor a service plugin keeps that setting" });
      return ok(result.ok ? 200 : 409, { ok: Boolean(result.ok), agentId: id, problem: String(result.problem || ""),
        ...(typeof result.herdrSpace === "boolean" ? { herdrSpace: result.herdrSpace } : {}) });
    },
  },
  {
    name: "/processes/:id",
    methods: ["DELETE"],
    match: (path) => (path.startsWith("/processes/") ? path.slice("/processes/".length) : null),
    handle: async (id, _request, deps) => {
      // Idempotent: a caller retrying a stop, or a reaper racing one, must not get an error for having
      // been second. But a process that SURVIVED its kill is not stopped, and saying 204 about it
      // told `aify-env tui` to report "stopped" (v0.7.1 review, E8), so that one answers 500.
      const { stopped, problem } = await stopAndVerify(deps.runner, id, deps.isAlive ? { isAlive: deps.isAlive } : {});
      return stopped ? { status: 204, body: null } : { status: 500, body: { stopped: false, problem } };
    },
  },
];

/** `/processes/<id><suffix>` -> id, or null. */
function captureId(path, suffix) {
  if (!path.startsWith("/processes/") || !path.endsWith(suffix)) return null;
  const id = path.slice("/processes/".length, -suffix.length);
  return id === "" ? null : id;
}

/**
 * `<prefix><id><suffix>` -> id, or null.
 *
 * AN EMPTY ID IS NOT A MATCH, which is the rule `captureId` above already carries and the reason
 * this is a function rather than two inline slices: `/agents//start` would otherwise reach a handler
 * with an empty name, and every guard downstream would have to remember to refuse it.
 */
function captureIdUnder(path, prefix, suffix) {
  if (!path.startsWith(prefix) || !path.endsWith(suffix)) return null;
  const id = path.slice(prefix.length, -suffix.length);
  return id === "" ? null : id;
}

/**
 * @param {{method: string, path: string, body?: unknown}} request
 * @param {{runner: object, readFile: (path: string) => string, version: string, unknown?: object[]}} deps
 */
export async function handleRequest(request, deps) {
  return matchRequest(request).dispatch(deps);
}

/** Resolve once, before the HTTP caller chooses which dependencies are needed. */
export function matchRequest(request) {
  for (const route of ROUTES) {
    const id = route.match(request.path);
    if (id === null) continue;
    // An unsupported verb on a real path is 405, not a narrow turn-event request.
    if (!route.methods.includes(request.method)) {
      return { dispatch: () => error(405, `${request.method} is not supported on ${route.name}`) };
    }
    return { turnEvent: route.turnEvent, dispatch: deps => route.handle(id, request, deps) };
  }
  return { dispatch: () => error(404, `no such endpoint: ${request.path}`) };
}

async function startProcess(body, deps) {
  if (!isPlainObject(body)) {
    return error(400, "a start request must be a JSON object");
  }
  if (!body.service || typeof body.service !== "string") {
    // Every process has an owner, or the registry cannot say whose work it is and nothing downstream
    // can reason about orphans.
    return error(400, "a start request must name the service it is for");
  }
  // ONE SPEC BUILDER, shared with the service plugins that run inside this process. Two copies
  // would agree only until one was fixed, and the half that rots is the one nobody runs by hand.
  const built = buildStartSpec({
    service: body.service,
    launcher: body.launcher,
    args: body.args,
    cwd: body.cwd,
    env: isPlainObject(body.env) ? body.env : undefined,
    label: body.label,
    agentId: isPlainObject(body.env) && Object.hasOwn(body.env, "AIFY_AGENT_ID") ? body.env.AIFY_AGENT_ID : undefined,
  }, { readFile: deps.readFile, platform: deps.platform ?? process.platform });
  if (built.error) return error(built.error.status, built.error.detail);

  let handle;
  try { handle = await deps.runner.start(built.spec); }
  catch (cause) {
    if (cause instanceof StartAdmissionRefusal) return error(503, cause.message);
    if (cause instanceof SpawnFailure) return error(422, cause.message);
    throw cause;
  }

  return ok(201, {
    id: handle.id,
    pid: handle.pid,
    // The caller has to know which it got: a PTY renders a TUI, pipes do not.
    terminal: handle.terminal,
    service: handle.service,
  });
}
