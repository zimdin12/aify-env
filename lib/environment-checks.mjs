// What aify-env can say about itself.
//
// Each component answers only questions about itself; nothing here reaches into another one. The
// distinctions below all come down to the same discipline: a state must say what KIND of not-fine
// something is, because the remedies differ and a reader who is given the wrong kind goes looking in
// the wrong place.
//
//   absent     -> passed      a host with no services registered is a legitimate host
//   corrupt    -> failed      we read it and it is wrong
//   unreadable -> unanswered  we never saw it; that is a permissions problem, not a content problem

import { credentialOrphans } from "./credential-store.mjs";
import { failed, passed, permissionAwareFix, unanswered } from "./health.mjs";
import { readServices, registryVersion, serviceIdentity, SUPPORTED_REGISTRY_VERSION } from "./services.mjs";

/**
 * Can this host give a process a real terminal?
 *
 * Unavailable is a FAILURE rather than a shrug. We know the answer and it is no, and the consequence is
 * concrete: without a PTY a console cannot render a TUI, so terminal-backed runtimes lose the thing
 * that makes them watchable. Reporting a known capability loss as "could not tell" is how it gets
 * ignored until somebody opens a console and finds it empty.
 */
export function terminalCheck(support) {
  if (support?.available) {
    // NAMES ITS SUBJECT. This is node-pty loading in THIS process, which is not the same claim as
    // "agents will get a TUI": the environment that spawns them answers for itself on /health, and it
    // need not be the same install. The two were seen disagreeing on one host, and a reader had no way
    // to know they were answering different questions.
    return passed("terminal", "this process can open a real terminal (the environment reports its own)");
  }
  return failed(
    "terminal",
    `no terminal support: ${support?.reason ?? "unknown"}`,
    "Install node-pty in this environment. Until then processes run with piped stdio and a console "
    + "cannot render a TUI for them.",
  );
}

/**
 * Does this registry text parse AND genuinely hold no services?
 *
 * The distinction the check above turns on. `readServices` is deliberately tolerant, so zero from it
 * means either "parsed, nothing registered" or "did not parse at all" -- and those want opposite
 * things said to an operator.
 */
function declaresNoServices(text) {
  let parsed;
  try { parsed = JSON.parse(String(text)); }
  catch { return false; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const services = parsed.services;
  if (!services || typeof services !== "object" || Array.isArray(services)) return false;
  return Object.keys(services).length === 0;
}

/**
 * Can aify-env tell which services are registered?
 *
 * @param {{text?: string|null, missing?: boolean, readError?: string}} source
 */
export function registryCheck(source) {
  if (source?.readError) {
    return unanswered("registry", `could not read the service registry: ${source.readError}`);
  }
  if (source?.missing || source?.text == null || String(source.text).trim() === "") {
    return passed("registry", "no services are registered on this host yet");
  }

  // A registry NEWER than this build is not a broken one, and must not be reported as though it were.
  // Reading a format we do not know with the assumptions of one we do is a guess, and the answer it
  // produces looks exactly like a real one.
  const declared = registryVersion(source.text);
  if (declared !== null && declared !== SUPPORTED_REGISTRY_VERSION) {
    return unanswered(
      "registry",
      `the service registry declares version ${declared}; this aify-env understands `
      + `${SUPPORTED_REGISTRY_VERSION}, so what is registered cannot be read. Upgrade aify-env.`,
    );
  }

  const services = readServices(source.text);
  // AN EMPTY REGISTRY IS A CONFIGURATION, NOT CORRUPTION, and saying otherwise sent an operator
  // looking for damage that was not there. A dedicated `herdr-aify` instance is admitted only with
  // an explicitly empty registry -- that is the scoped-service contract in `instance-bootstrap.mjs`
  // -- so the most common way to see this row is the one case where nothing is wrong at all. The
  // "did not parse" inference below is only sound for text that actually declares services.
  if (services.length === 0 && declaresNoServices(source.text)) {
    return passed("registry", "no services are registered here");
  }
  if (services.length === 0) {
    // readServices is deliberately tolerant, so zero from non-empty text means it did not parse.
    //
    // REPAIR, NEVER REMOVE. This file is shared: it holds every service's entry, and the services whose
    // entries vanish are not the one being diagnosed. aify-comms' own writer refuses to rewrite an
    // unreadable registry for that exact reason, so advising a delete here would have told the operator
    // to do by hand what the writer declines to do for them.
    return failed(
      "registry",
      "the service registry is present but unreadable, so no service can be located",
      "Repair ~/.aify/services.json — it holds every service's entry, so replacing it uninstalls the "
      + "others. Re-run each service's installer to rebuild entries you lose.",
    );
  }
  return passed("registry", `${services.length} service(s) registered: ${services.map((s) => serviceIdentity(s).name).join(", ")}`);
}

/**
 * Does aify-env still know what it owns?
 *
 * Unknown entries make this UNANSWERED. The reaper keeps what it cannot judge rather than reaping it,
 * which is the right call — dropping a live process out of the only place that knows about it is worse
 * than the leak. But that decision has to surface somewhere, or it quietly becomes a leak nobody sees.
 */
export function ownedProcessesCheck({ owned = [], unknown = [] } = {}) {
  if (unknown.length > 0) {
    const ids = unknown.map((entry) => `${entry.id}(pid ${entry.pid})`).join(", ");
    return unanswered(
      "processes",
      `${owned.length} owned, ${unknown.length} whose liveness could not be determined: ${ids}`,
    );
  }
  return passed("processes", `${owned.length} process(es) owned by this environment`);
}

/** An object, and not an array or null. Both of those pass a naive typeof check. */
const isPlainObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * What a takeover would destroy, given the incumbent's own account of what it is running.
 *
 * SUPERSESSION IS FATAL TO THE INCUMBENT'S WORK, and on this platform it cannot be made otherwise.
 * Starting aify-env stops whatever holds the port and its processes die with it -- measured twice on
 * 2026-09-01, five agents each time, three of them mid-work. Adoption was built and does not work:
 * a child spawned with `detached: false` dies when its parent is killed, and node-pty offers no way
 * to detach, so a PTY-backed agent is bound to a ConPTY the daemon owns. Agents run on the PTY path
 * because a visible TUI is a hard requirement, which makes the case that matters the one that cannot
 * be rescued.
 *
 * So the remedy is not to make the kill survivable. It is to STOP DOING IT BY ACCIDENT. The operator's
 * words were "i had to start because i needed to see what is going on" -- observing the fleet required
 * the one action that destroys it, and nothing said so beforehand.
 *
 * The incumbent already publishes the answer: `/health` lists what it owns. Asking costs one request
 * that has already been made.
 *
 * RETURNS WHAT WOULD DIE, never a verdict. The caller decides what to do about it, and a list is the
 * only shape that lets it say WHICH agents rather than how many. Empty means nothing is in the way,
 * which is the ordinary case and must stay silent.
 *
 * @param {unknown} processes the incumbent's `processes` array, as it reported it
 * @param {{force?: boolean}} [options] `force` is the operator saying they meant it
 * @returns {object[]} the entries a takeover would end, empty when there is nothing to lose
 */
export function workLostToSupersession(processes, { force = false } = {}) {
  if (force) return [];
  // A malformed or absent list is NOT evidence that nothing is running. But refusing on it would make
  // an unreachable incumbent unkillable, and the caller has already established this IS an aify-env by
  // shape -- which required the array. So an unusable list means the shape check would have failed
  // first, and treating it as empty here cannot strand anything the caller did not already accept.
  if (!Array.isArray(processes)) return [];
  return processes.filter((entry) => entry && typeof entry === "object");
}

/**
 * Is this answer from an aify-env, or merely from something that answered?
 *
 * THE DISTINCTION IS THE WHOLE POINT. `knock` reports ok for any response it could parse, including a
 * 404 and a 500, so "somebody is listening" was being read as "an environment is running". On the host
 * where this was found, a FastAPI service on the environment's port answered /health with a bare
 * `{"status":"healthy"}` and the doctor called it an environment. The next row then reported zero owned
 * processes, which is exactly what a healthy idle environment looks like.
 *
 * Identified by SHAPE rather than by a status string, because `status: "healthy"` is the most common
 * health body in existence and says nothing about who sent it. An aify-env reports what it OWNS: a
 * processes array and a terminals object. Nothing else on a host has reason to.
 *
 * @param {{ok?: boolean, status?: number, body?: unknown}} answer
 * @returns {boolean}
 */
export function looksLikeEnvironment(answer) {
  if (!answer?.ok) return false;
  const status = Number(answer.status ?? 0);
  if (status < 200 || status >= 300) return false;
  const body = answer.body;
  if (!isPlainObject(body)) return false;
  return Array.isArray(body.processes) && isPlainObject(body.terminals);
}

/** Read-only picker readiness, separate from a daemon's liveness and claim loop. */
export function pickerReadinessCheck(answer) {
  const id = "agent-picker";
  if (!answer?.ok) return unanswered(id, `picker readiness unknown: ${answer?.error || "no environment answered"}`);
  const status = Number(answer.status || 0);
  const body = answer.body;
  if (!Number.isFinite(status)) return unanswered(id, "the environment returned no usable picker HTTP status");
  if (status >= 400) {
    return failed(id, `picker unavailable (HTTP ${status}): ${body?.problem || "request refused"}`,
      "Check the environment's service plugin and its reported error.");
  }
  if (status < 200 || status >= 300 || !Array.isArray(body?.agents) || typeof body?.problem !== "string") {
    return unanswered(id, "the environment returned no usable picker readiness answer");
  }
  if (body.problem) {
    return failed(id, body.problem, permissionAwareFix(body.problem, "Check the environment's machine identity and service plugin."));
  }
  return passed(id, "the agent picker can list this host's startable agents");
}

/**
 * Is an environment running where we were told to look?
 *
 * A refusal tells us nothing accepted the connection. A timeout does not tell us that: starting
 * a new daemon on that evidence could supersede a live one and stop its managed workers.
 *
 * @param {string} endpoint
 * @param {{ok?: boolean, status?: number, body?: unknown, error?: string}} answer
 */
export function environmentCheck(endpoint, answer) {
  if (!answer?.ok) {
    if (answer?.error === "ECONNREFUSED") {
      return failed("environment", `no environment is running at ${endpoint}: ${answer.error}`, "Start one with: aify-env");
    }
    if (answer?.error === "bad port") {
      // Fetch's cause does not identify a redirect target. Name the probe, not an unverified target port.
      return failed("environment", `fetch refused a port while probing ${endpoint}: ${answer.error}`,
        "Choose another port for the environment endpoint or its redirect target.");
    }
    return unanswered("environment", `could not establish whether an environment is running at ${endpoint}: `
      + `${answer?.error ?? "no answer"}. Check the endpoint and retry the doctor.`);
  }
  if (!looksLikeEnvironment(answer)) {
    return failed(
      "environment",
      `something is listening at ${endpoint}, but it is not an aify-env: its /health does not report `
      + "the processes and terminals an environment owns",
      `Free ${endpoint} or point AIFY_ENV_ENDPOINT at the real environment. Managed spawns cannot run `
      + "against whatever is there now.",
    );
  }
  return passed("environment", `an environment is running at ${endpoint}`);
}

/**
 * Why is this daemon not being heard by one service?
 *
 * ONE ATTEMPT, CLASSIFIED. The first version of this check keyed on "silent AND keyless" and called
 * that a credential fault, which conflated a service that REFUSED us with one that was DOWN. They
 * have different owners: the first is a key to set on this host, the second is somebody else's
 * outage, and a doctor row that blames the wrong one sends the operator to the wrong machine.
 *
 * The evidence to separate them was already being thrown away. `advertiseTo` has always returned
 * `{ok, status, error}` per target and it was only ever printed to stderr. A `status` of 0 with a
 * transport error is a connection that never got an answer; a real HTTP status is an answer we did
 * not like.
 *
 * ONLY A 401 IS THE KEY. aify-comms answers a wrong or missing key with 401; a 403 is a refusal of
 * something else, and reading it as a wrong key told an operator whose key was right to change it
 * (0.8.5 review, F8). The refusal's own text (`error`, kept by `advertiseTo`) says which: a host
 * proof -- the service already holds one for this machine that the beat did not match -- or
 * anything else, reported in the service's words.
 */
export function advertiseAttemptCause(attempt) {
  if (attempt === null || attempt === undefined) return "never-attempted";
  if (attempt.ok === true) return "accepted";
  const status = Number(attempt.status || 0);
  if (status === 401) return "refused-credential";
  if (status === 403) return HOST_PROOF_REFUSAL.test(String(attempt.error || "")) ? "refused-host-proof" : "refused-forbidden";
  if (status === 0) return "unreachable";
  return "refused-other";
}

/** How aify-comms words a host-proof refusal (service/api_core/host_proof.py), and the route it names to reset one. */
const HOST_PROOF_REFUSAL = /host proof/i;
const HOST_PROOF_RESET = /POST \/host-proofs\/[^\s"'\\]+\/reset/;
const HOST_PROOF_MACHINE = /machine (\S+) proves itself with a host proof/;

/**
 * The reset the refusal named. Its text is cut at 300 characters and the route comes last, so a long machine id
 * loses it (measured: 296 characters for a 15-character Windows host name); the id is also named first.
 */
function hostProofReset(error) {
  const text = String(error || "");
  const named = text.match(HOST_PROOF_RESET)?.[0];
  if (named) return named;
  const machine = text.match(HOST_PROOF_MACHINE)?.[1];
  return `POST /host-proofs/${machine || "<machineId>"}/reset`;
}

/**
 * Does this daemon hold the credential its advertisements need, and is that why it is unheard?
 *
 * THE FAILURE THIS MAKES VISIBLE. The credential comes from this daemon's own process environment,
 * under the names the registry declares. Nothing on the host puts it there: the aify-comms bridge
 * does not start this daemon -- its own doctor says "Start aify-env on this host" -- so a key is
 * present only if whoever launched it exported one. Set `API_KEY` on that service and every
 * advertisement is refused, `advertising` stays false, and the bridge correctly keeps describing the
 * host. That chain is SAFE and completely silent: the daemon runs, answers `/health`, and is never
 * believed, three components away from anything that looks wrong.
 *
 * IT ONLY BLAMES THE CREDENTIAL WHEN THE SERVICE SAID SO. A 401 or 403 is the service telling us our
 * key is wrong or absent, and that is a fault on this host. Anything else -- unreachable, a 500, a
 * beat not yet attempted -- is `unanswered`: real evidence that we are not being heard, and no
 * evidence about why. Reporting those as a missing key would be a guess wearing a verdict's clothes.
 *
 * ADVERTISING OFF IS NOT A FAULT. `AIFY_ADVERTISE=0` hands the job back to the bridge deliberately,
 * and every target is silent by design.
 */
export function advertiseCredentialCheck({
  answered = false, enabled = null, credentials = null, attempts = null,
} = {}) {
  // THE SAME OVERLOADED NULL as `claimingCheck` below, and this row is where it was found: it read
  // "no aify-env answered" directly under a row saying one was running at 127.0.0.1:8802. A daemon
  // that ANSWERED but predates this field is a different situation from nothing listening, and it
  // has a different remedy -- restart it, rather than start one.
  if (answered && (credentials === null || typeof credentials !== "object")) {
    return unanswered(
      "advertise-cred",
      "this aify-env is running but does not report its advertisement credentials, so whether it "
      + "holds one is unknown — restart it on a build that does",
    );
  }
  if (!answered || credentials === null || typeof credentials !== "object") {
    return unanswered(
      "advertise-cred",
      "no aify-env answered, so whether it holds an advertisement credential is unknown",
    );
  }

  const names = Object.keys(credentials);
  if (names.length === 0) {
    return passed("advertise-cred", "no advertisement targets, so no credential is needed");
  }
  if (enabled === false) {
    return passed(
      "advertise-cred",
      `advertising is off, so none of the ${names.length} target(s) needs a credential`,
    );
  }

  // OWN KEYS ONLY: a service named `constructor` must read its own row, or none -- never Object.prototype's.
  const attemptOf = (name) => (attempts !== null && typeof attempts === "object" && Object.hasOwn(attempts, name)
    ? attempts[name] : null);
  const credentialOf = (name) => (Object.hasOwn(credentials, name) ? credentials[name] : null);
  const causeFor = (name) => advertiseAttemptCause(attemptOf(name));
  const describe = (name) => {
    const declared = credentialOf(name)?.keyEnv ?? [];
    if (credentialOf(name)?.hasCredential === true) {
      return `${name} (a credential IS set and was refused -- it is the wrong value, not a missing one)`;
    }
    return declared.length > 0
      ? `${name} (no credential; set one of ${declared.join(" or ")})`
      : `${name} (no credential, and its registry entry declares no key variable, so none can be supplied)`;
  };

  // A HOST-PROOF REFUSAL IS NOT THE KEY (F8): the key may be right, and changing it changes nothing.
  const refused = names.filter((name) => causeFor(name) === "refused-credential");
  const proofRefused = names.filter((name) => causeFor(name) === "refused-host-proof");
  if (refused.length > 0 || proofRefused.length > 0) {
    const details = [];
    const fixes = [];
    if (refused.length > 0) {
      details.push(`refused on credentials by: ${refused.map(describe).join("; ")}`);
      fixes.push("Export the variable in the environment that STARTS aify-env, not in a shell that merely "
        + "talks to it. A daemon already running will not pick it up.");
    }
    if (proofRefused.length > 0) {
      details.push(`refused on this machine's host proof by: ${proofRefused.map((name) => `${name} (it already holds a `
        + "different host proof for this machine, and this daemon's beat did not present it)").join("; ")}`);
      const resets = [...new Set(proofRefused.map((name) => hostProofReset(attemptOf(name)?.error)))];
      fixes.push("This aify-env's ~/.aify/host-secret was replaced or could not be read. If that is meant, an "
        + `operator resets the proof the service holds: ${resets.join(", ")}.`);
    }
    return failed("advertise-cred", details.join("; "), fixes.join(" "));
  }

  const unheard = names.filter((name) => causeFor(name) !== "accepted");
  if (unheard.length === 0) {
    const held = names.filter((name) => credentialOf(name)?.hasCredential === true).length;
    return passed(
      "advertise-cred",
      `every target is accepting beats (${held}/${names.length} with a credential configured)`,
    );
  }

  // EVIDENCE THAT WE ARE UNHEARD, AND NONE ABOUT WHY. Naming the cause we observed keeps this from
  // reading as "no problem found" while a service is down.
  const detail = unheard
    .map((name) => {
      const cause = causeFor(name);
      const status = Number(attemptOf(name)?.status || 0);
      if (cause === "never-attempted") return `${name} (no beat attempted yet)`;
      if (cause === "unreachable") return `${name} (no answer: ${attemptOf(name)?.error || "unreachable"})`;
      if (cause === "refused-forbidden") return `${name} (refused (403): ${attemptOf(name)?.error || "no reason given"})`;
      return `${name} (answered ${status}, which is not a credential refusal)`;
    })
    .join("; ");
  return unanswered(
    "advertise-cred",
    `not being heard by ${unheard.length} of ${names.length} target(s), and not on credentials: ${detail}`,
  );
}

/** What a stored credential is for, by the registry field naming it. Wording only: any other field gets none. */
const CREDENTIAL_PURPOSE = {
  credentialRef: (service) => `an operation that authenticates to ${service} with its API key cannot use it until it is stored`,
  secretsCredentialRef: (service) => "a start whose definition names secrets cannot use this fetch credential until it "
    + `is stored; ${service}'s API credential is separate and unaffected`,
};

/** Every owner of a dangling ref, joined by the store's case-folded identity (`credentialOrphans`). PURE. */
function danglingOwners(dangling, references) {
  const missing = new Set(dangling.map((ref) => ref.trim().toLowerCase()));
  return references.filter((owner) => missing.has(String(owner.ref).trim().toLowerCase()));
}

/**
 * An `aify-env credential` command, built as argv, as one Bash command line, or why it cannot be printed. PURE.
 *
 * SUPPORTED: Bash 4+, Git for Windows' or a POSIX host's, running aify-env through npm's `sh` bin launcher. A token
 * of a bare-word class is printed as it is; any other printable ASCII without a `'` or a backtick is single-quoted
 * whole; anything else makes the command non-actionable, with its argv as JSON. ⛔ EVERY LINE STARTS WITH
 * `MSYS2_ARG_CONV_EXCL='*'`: Git Bash rewrites path-shaped arguments when it starts a native program, so a service
 * called `/x` reached node as `C:/Program Files/Git/x`. On a POSIX Bash the assignment is an unused variable.
 * PowerShell, cmd and npm's .cmd/.ps1 launchers are not supported.
 */
function commandText(args) {
  const argv = ["aify-env", "credential", ...args];
  const words = [];
  for (const token of argv) {
    if (/^[A-Za-z0-9._/:@%+=,-]+$/.test(token)) words.push(token);
    else if (/^[\x20-\x26\x28-\x5f\x61-\x7e]+$/.test(token)) words.push(`'${token}'`);
    else return `The command cannot be printed safely for a shell; its arguments, as JSON, are ${JSON.stringify(argv)}`;
  }
  return `In Bash: \`MSYS2_ARG_CONV_EXCL='*' ${words.join(" ")}\``;
}

/** One owner's remedy: what it is for, and the command that stores exactly that ref. PURE. */
function storeRemedy({ service, field, ref }) {
  const purpose = Object.hasOwn(CREDENTIAL_PURPOSE, field) ? `: ${CREDENTIAL_PURPOSE[field](service)}` : "";
  return `${ref}, named by ${service}'s ${field}${purpose}. Store it, with the key piped on stdin. `
    + `${commandText(["set", `--service=${service}`, `--ref=${ref}`, "--stdin"])}.`;
}

/**
 * What is in the credential store that nothing references, and what is referenced but absent.
 *
 * REPORTS, NEVER DELETES. A file nobody references today may be referenced by a registry that is
 * currently unreadable, and deleting a population on that reasoning is how a cleanup becomes an
 * outage. The custody ruling is explicit: an orphan is a doctor finding, and a purge is an explicit
 * act against an exact reference.
 *
 * A STORE THAT COULD NOT BE LISTED IS `unanswered`, not clean. That distinction is the whole reason
 * `listCredentialStore` returns a typed problem instead of an empty array: a check that reports "no
 * orphans" because it could not look is worse than one that says nothing, since it closes the
 * question.
 *
 * DANGLING IS THE URGENT HALF. An orphan is a secret nobody presents; a dangling reference is a
 * credential something will need and cannot use -- but only once something tries.
 *
 * EACH REFERENCE CARRIES ITS OWNER, `{service, field, ref}`, so the remedy names what the missing
 * credential is for and the exact command that stores it. A flat list of refs cannot say whether a
 * missing file was an API key or a secrets fetch key, and the remedy for one is wrong for the other.
 */
export function credentialStoreCheck({
  storeProblem = "", storeNames = null, references = null, registryUnknown = "",
  //: Refs a running `herdr-aify env` daemon's own registry copy names: never orphans, and never dangling here,
  //: since a dead launch's copy may name a file long removed (liveInvocationRegistries).
  heldByDaemons = [],
} = {}) {
  if (storeProblem) {
    return unanswered("credentials", `the credential store could not be read: ${storeProblem}`);
  }
  // UNKNOWN IS NOT EMPTY: what the registry references cannot be known, so nothing is called unreferenced or missing.
  if (registryUnknown) {
    return unanswered("credentials", `which credentials the registry references is unknown: ${registryUnknown}`);
  }
  if (storeNames === null || references === null) {
    return unanswered("credentials", "the credential store or the registry was not readable");
  }

  const registryRefs = references.map((owner) => owner.ref);
  const { dangling } = credentialOrphans({ storeNames, registryRefs });
  const { orphans } = credentialOrphans({ storeNames, registryRefs: [...registryRefs, ...heldByDaemons] });

  if (dangling.length) {
    return failed(
      "credentials",
      `${dangling.length} registry reference(s) name a credential that is not stored: `
        + `${dangling.join(", ")}`,
      `${danglingOwners(dangling, references).map(storeRemedy).join(" ")} Or clear the reference.`,
    );
  }
  if (orphans.length) {
    return failed(
      "credentials",
      `${orphans.length} stored credential(s) that no registry entry references: ${orphans.join(", ")}`,
      "These are secrets nothing will present. They are reported, never deleted: a registry that is "
        + "briefly unreadable would otherwise look like permission to delete everything. After checking "
        + `which service each belonged to, remove one. ${orphans.map((name) => commandText(["remove", `--ref=${name}`])).join(" ")}`,
    );
  }
  return passed(
    "credentials",
    storeNames.length === 0
      ? "no credentials stored"
      : `${storeNames.length} stored credential(s), each referenced by the registry`
        + (heldByDaemons.length ? " or a running herdr-aify env daemon's own copy of it" : ""),
  );
}

/**
 * `code-current`: is this daemon running the code that is on its disk?
 *
 * THE COMPARISON ALREADY EXISTED AND ONLY A HUMAN COULD MAKE IT. The banner showed what the running
 * daemon LOADED and `aify-env --version` showed what is on DISK, computed the same way, and the
 * operator was left to run a command and compare two hashes by eye. They said what that was worth:
 * they would never do it. So the daemon reports both on `/health` and this row does the comparing.
 *
 * IT NAMES A RESTART AND NOTHING ELSE, because a restart is what a stale process needs and the files
 * are already correct -- reinstalling would change nothing. And it says so carefully: restarting
 * aify-env supersedes the running daemon and REAPS ITS MANAGED WORKERS, so this row is an operator's
 * decision to make with the agents in front of them, not an instruction to follow.
 *
 * BOTH IDENTITIES ARE PRINTED, not just the verdict. Advice with that cost attached has to be
 * arguable, and an operator who suspects the row is wrong needs the two numbers to check it with.
 *
 * IT IS ALSO WHERE `aify-comms doctor`'s `env-code-currency` WENT in 0.9.7 (plan D11). That row asked
 * the same daemon the same question off the same two fields, so it was retired rather than ported: a
 * second implementation of one question agrees only until one of them is fixed. Its codes came with
 * it -- `current`, `stale`, `unknown` -- so a reader of `--json` that parsed them still can.
 *
 * `commandBuild` is the build of the `aify-env` command that asks. An install puts each version in a folder of its own, so a
 * daemon started from an older folder always matches its own disk, and only the command knows that something newer is there.
 */
export function codeCurrentCheck({ answered = false, build = null, codeOnDisk = null, commandBuild = null } = {}) {
  if (!answered) {
    return { ...unanswered("code-current", "no aify-env answered, so what it is running is unknown"), code: "unknown" };
  }
  const running = String(build || "").trim();
  const onDisk = String(codeOnDisk || "").trim();
  // A DAEMON TOO OLD TO REPORT THE PAIR IS UNANSWERED, NOT CURRENT. This is the failure this
  // project has shipped twice -- a check that gathered no evidence reporting a pass -- and it would
  // land here in the exact case the row exists for: an operator upgrading from a build that predates
  // the field, asking whether their restart took.
  if (!running || !onDisk) {
    return { ...unanswered(
      "code-current",
      "this aify-env does not report both what it loaded and what is on disk, so whether it is running current code is unknown — restart it on a build that does",
    ), code: "unknown" };
  }
  const restart = "restart aify-env to pick it up — but this reaps the managed workers it is running, so do it when losing them is acceptable, or leave the row red until it is";
  if (running === onDisk && commandBuild && commandBuild !== running) {
    return { ...failed(
      "code-current",
      `running build ${running}, but the aify-env command is build ${commandBuild} — this daemon was started from another `
      + "folder, so what was installed since is not running",
      restart,
    ), code: "stale" };
  }
  if (running === onDisk) {
    return { ...passed("code-current", `running the code on disk (build ${running})`), code: "current" };
  }
  return { ...failed(
    "code-current",
    `running build ${running}, but the code on disk is ${onDisk} — this daemon loaded its files `
    + "before they changed, so a fix on disk is not a fix that is running",
    restart,
  ), code: "stale" };
}

/**
 * Is this host actually CLAIMING work for the services it serves?
 *
 * THE QUESTION NOTHING ANSWERED, and the reason a day was lost on 2026-09-02. `advertising` says
 * this daemon DESCRIBES the machine; claiming is a separate capability, deliberately, so that a host
 * with no claimer stops reading as ready. For hours the advertiser was healthy, the aify-comms
 * plugin's every heartbeat was discarded by supersession arbitration while answering `ok: true`,
 * `/spawn` refused six times, and every instrument reported the half that worked. The operator ran
 * exactly what they were told to and was refused; two agents read the same signals and told them the
 * fleet was ready.
 *
 * FOUR STATES, and collapsing any pair puts the reader in the wrong place:
 *   - no plugin started      -> nothing here claims anything. FAILED: the spawn path is dead.
 *   - accepted               -> passed, and it names the service.
 *   - refused                -> FAILED, and it names who holds the row. Restarting this daemon does
 *                               not help if another claimer legitimately owns it.
 *   - not yet / cannot say   -> UNANSWERED. A plugin that has not beaten, or a service too old to
 *                               answer, has produced no evidence -- and this project's two worst
 *                               false greens were both checks that reported no evidence as a pass.
 *
 * PURE: it is handed what `/health` said and returns a check. The doctor runs in a different process
 * from the daemon, so anything it worked out for itself would be answering a question nobody asked.
 */
export function claimingCheck({ answered = false, plugins = null } = {}) {
  // TWO REASONS TO HAVE NO ANSWER, and they send the reader to different places: nothing is running,
  // or something is running and is too old to say. Both arrive here as `null`, and collapsing them
  // is not hypothetical -- it printed "no aify-env answered" one line under a row reporting an
  // environment running at 127.0.0.1:8802, in this doctor's own output, while diagnosing this very
  // problem. Two rows of one report contradicting each other is worse than either row alone.
  if (!answered) {
    return unanswered("claiming", "no aify-env answered, so what it claims for is unknown");
  }
  if (!Array.isArray(plugins)) {
    // Running, and too old to report plugins. NOT a failure: it may be claiming perfectly well and
    // simply cannot say, and calling that broken would fire on every host mid-upgrade.
    return unanswered(
      "claiming",
      "this aify-env is running but does not report its plugins, so whether it claims is unknown"
      + " — restart it on a build that does",
    );
  }
  // ONLY A PLUGIN THAT CLAIMS IS COUNTED, by the `claimer` key in its state, as `definitionsCheck` counts
  // only plugins that carry `definitions`. A plugin that never claims (one that watches folders) would
  // otherwise sit in "not yet answered" forever and turn this row amber on every host that loads it.
  const claimers = plugins.filter((entry) => entry?.state && typeof entry.state === "object" && "claimer" in entry.state);
  if (claimers.length === 0) {
    return failed(
      "claiming",
      "no service plugin is running, so nothing here claims work — spawns for this host will be refused",
      "check the boot output for 'registered but no plugin to host their work', and that "
      + "~/.aify/services.json lists the service",
    );
  }

  const refused = [];
  const accepted = [];
  const silent = [];
  const pending = [];
  for (const entry of claimers) {
    const name = String(entry?.name || "(unnamed)");
    const claimer = entry?.state?.claimer;
    // A PLUGIN KEPT FOR ITS WORKERS after the registry moved on (P0 C8) is still the accepted claimer,
    // and claims and starts nothing: counted as claiming, it is a green row over refused spawns.
    if (entry?.state?.phase && entry.state.phase !== "running") {
      pending.push(`${name} (${Number(entry.state.heldWorkers) || 0} worker(s) still held)`);
    } else if (claimer && claimer.accepted === true) accepted.push(name);
    else if (claimer && claimer.accepted === false) {
      refused.push(`${name} (held by ${claimer.holder || "unknown"}: ${claimer.reason || "no reason given"})`);
    } else silent.push(name);
  }

  if (refused.length) {
    return failed(
      "claiming",
      `refused as the claimer for: ${refused.join("; ")}`,
      "another claimer holds that environment. Stop it, or check that this host's heartbeat carries "
      + "metadata.bridgeStartedAt — a beat without it loses every arbitration and is answered ok",
    );
  }
  if (pending.length) {
    return failed(
      "claiming",
      `registry change pending: ${pending.join("; ")}; it starts nothing until it detaches`,
      "it detaches, and the registry change applies, when its last worker ends. Stop those workers to "
      + "apply it now, or put the service back in ~/.aify/services.json to keep it",
    );
  }
  if (accepted.length) {
    const trailing = silent.length ? `; not yet answered for: ${silent.join(", ")}` : "";
    return passed("claiming", `claiming work for: ${accepted.join(", ")}${trailing}`);
  }
  return unanswered(
    "claiming",
    `${silent.join(", ")} started but has not been told whether it is the claimer yet`,
  );
}


/**
 * When a takeover is refused, should the view be OPENED rather than described?
 *
 * A4, the operator 2026-08-24: "bare `aify-env` opens the tui". Their reason for starting a second
 * environment was *"i had to start because i needed to see what is going on"*, so a refusal that
 * names a second command to type is one step short of the answer.
 *
 * A PREDICATE RATHER THAN AN `if` IN THE ENTRY SCRIPT, because the true branch cannot be reached by
 * a test: proving it needs a real TTY, and a spawned child has a pipe. Left inline, the only tested
 * arm would be the one that changes nothing -- which is how this repo's doctor predicates came to
 * live in a module, and the first thing that move caught was a real bug.
 *
 * BOTH INPUTS MUST BE TRUE-ISH IN THE RIGHT DIRECTION and neither defaults to yes. A view belongs in
 * a terminal and nowhere else: escapes in a log are noise, a service manager parses this output, and
 * anything reading the exit status must keep reading the same one. `AIFY_NO_DASHBOARD` already means
 * "no view" for the daemon's own banner and has to mean the same thing here, or an operator who
 * turned it off gets one at the least welcome moment.
 *
 * @param {{isTty?: unknown, noDashboard?: unknown}} where
 */
export function showViewInsteadOfRefusing({ isTty = false, noDashboard = "" } = {}) {
  if (isTty !== true) return false;
  return String(noDashboard ?? "").trim() !== "1";
}
