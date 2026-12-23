// Everything this environment can say about itself, COLLECTED — with nothing that prints or exits.
//
// `bin/aify-env-doctor.mjs` opens by naming its own seam: "A COLLECTOR AND A DISPLAY". Both halves
// lived in the script, so the collection could only be reached by RUNNING the doctor — which means
// the only consumer it could ever have is a terminal, and the only way to test it is to read stdout.
// This repo has made exactly this move once before, on aify-comms' `doctor.js`: its predicates were
// untestable until they moved out, and the first thing a test caught was a real bug.
//
// WHAT ASKED FOR IT. A3, the operator, 2026-08-24: the TUI should show what the doctor shows.
// `aify-env doctor` exists and works; the view could not call it, because there was nothing to call.
// Shelling out to the binary and parsing its text would have been the other option, and it is the
// worse one: a display parsing another display's output is a contract nobody declared, and it breaks
// the first time a column moves.
//
// EVERY INPUT IS INJECTED, and that is what makes this testable without a host. The doctor supplies
// the real readers; a test supplies fakes and drives the same code the operator runs. Nothing here
// reads an environment variable, opens a file, or holds a clock of its own.
//
// IT COLLECTS, IT DOES NOT JUDGE THE WHOLE. `summarise` decides the exit status and the counts; that
// is the display's business and the doctor still owns it. This returns the checks in the order they
// were gathered, because the order is the reading order and a set would lose it.

import { STATE, unanswered } from "./health.mjs";
import {
  advertiseCredentialCheck,
  claimingCheck,
  codeCurrentCheck,
  credentialStoreCheck,
  environmentCheck,
  looksLikeEnvironment,
  ownedProcessesCheck,
  pickerReadinessCheck,
  registryCheck,
  terminalCheck,
} from "./environment-checks.mjs";
import { probeService, readServices, registryReferences, registryVersion, serviceIdentity, SUPPORTED_REGISTRY_VERSION } from "./services.mjs";
import { agentsOutsideRootsCheck, definitionsCheck, launchRootsCheck, undefinedAgentsCheck } from "./definition-checks.mjs";
import { pluginNotesCheck, pluginProblemsCheck } from "./plugin-problems-check.mjs";
import { serviceContactCheck } from "./service-contacts.mjs";

/**
 * @param {object} deps
 * @param {string} deps.endpoint              where this host's environment should be listening
 * @param {(url: string) => Promise<object>} deps.knock   one HTTP question, already budgeted
 * @param {() => object} deps.readRegistry    `{text}` | `{missing}` | `{readError}`
 * @param {() => object} deps.terminalSupport can this process open a real terminal
 * @param {() => Promise<object>} deps.readCredentialStore `{problem}` | `{names}`
 * @returns {Promise<object[]>} the checks, in reading order
 */
export async function collectEnvironmentChecks({
  endpoint,
  knock,
  readRegistry,
  terminalSupport,
  readCredentialStore,
  //: The private registries of the `herdr-aify env` daemons that may still run (liveInvocationRegistries).
  readInvocationRegistries = () => [],
  //: Finds a `herdr-aify env` daemon when `endpoint` is silent: resolves to {endpoint, unchecked}.
  discoverEndpoint = null,
  //: This host's agent definitions, as `DefinitionStore.list()` answers. The doctor passes it; the view, which refreshes
  //: this on a timer and shows the startup warning in its notices, does not, and gets no `agents-outside-roots` row.
  listDefinitions = null,
  //: The host checks that moved here from `aify-comms doctor` (lib/host-checks.mjs), given the registry's
  //: services and the environment found serving. The doctor passes it; the view does not, and gets none.
  hostChecks = null,
  //: WHETHER THIS COLLECTION ASKS ANYONE BUT THE DAEMON (env #30). The doctor does: it knocks on every service and asks
  //: the daemon for its picker and import rosters, each of which reaches a service. The view, which collects on every
  //: refresh, passes false: services are reported from what the daemon's own channels last heard (`serviceContacts`),
  //: and the two roster rows are left to the doctor and to the start list, which asks when it is opened.
  probe = true,
  //: The reference point for how long ago a channel last heard from its service. Read by the caller, as the view's is.
  nowMs = Number.NaN,
  windows = process.platform === "win32",
  //: The build of the `aify-env` command that asks. The doctor passes it; the view is the daemon itself and does not.
  commandBuild = null,
}) {
  const checks = [];
  checks.push(terminalCheck(terminalSupport()));
  // READ ONCE, whether or not an aify-env answers: `claude-login` needs to know which harnesses this host runs.
  let listed = null;
  if (listDefinitions) {
    try { listed = await listDefinitions(); } catch { listed = null; }
  }

  const source = readRegistry();
  checks.push(registryCheck(source));

  // A refused connection and a foreign health response are failures. Silence without a refusal
  // leaves liveness unanswered; it does not license starting another daemon.
  let envAnswer = await knock(`${endpoint}/health`);
  // A SILENT CONFIGURED ADDRESS IS NOT "NO ENVIRONMENT" when a `herdr-aify env` daemon serves the host
  // on a port the OS picked (external review, T3). Everything below then asks the daemon found.
  let unchecked = 0;
  if (!looksLikeEnvironment(envAnswer) && discoverEndpoint) {
    const found = await discoverEndpoint();
    unchecked = found?.unchecked ?? 0;
    if (found?.endpoint) {
      endpoint = found.endpoint;
      envAnswer = await knock(`${endpoint}/health`);
    }
  }
  // A PARTIAL LOOK DOES NOT PROVE ABSENCE: with receipts left unchecked, an older daemon may be live.
  // And a daemon found among the receipts checked is said to be unique only among those.
  const notChecked = `${unchecked} older herdr-aify env receipt${unchecked === 1 ? " was" : "s were"} not checked`;
  const environment = !looksLikeEnvironment(envAnswer) && unchecked > 0
    ? unanswered("environment", `nothing answered at ${endpoint}, and ${notChecked}, so an environment may still be running`)
    : environmentCheck(endpoint, envAnswer);
  if (environment.state === STATE.PASSED && unchecked > 0) {
    environment.detail += `; ${notChecked} for a second daemon`;
  }
  checks.push(environment);

  if (looksLikeEnvironment(envAnswer)) {
    if (probe) checks.push(pickerReadinessCheck(await knock(`${endpoint}/agents/startable`)));
    const owned = Array.isArray(envAnswer.body?.processes) ? envAnswer.body.processes : [];
    const unknown = Array.isArray(envAnswer.body?.unknown) ? envAnswer.body.unknown : [];
    checks.push(ownedProcessesCheck({ owned, unknown }));
    // Reads what the daemon reports about ITSELF. The credential lives in its process environment, and
    // this doctor runs in a different process -- so asking our own environment would answer a question
    // nobody has, and would answer it wrongly whenever the two shells differ.
    checks.push(advertiseCredentialCheck({
      answered: true,
      enabled: envAnswer.body?.advertisingEnabled ?? null,
      credentials: envAnswer.body?.advertiseCredentials ?? null,
      attempts: envAnswer.body?.advertiseAttempts ?? null,
    }));
    // ADVERTISING AND CLAIMING ARE DIFFERENT CAPABILITIES, and this doctor only reported the first.
    // On 2026-09-02 the advertiser was healthy while every claim heartbeat was discarded, `/spawn`
    // refused six times, and a green `aify-env doctor` was part of what told the operator it was fine.
    checks.push(claimingCheck({ answered: true, plugins: envAnswer.body?.plugins ?? null }));
    // WHETHER THE RESTART TOOK, which is the question asked after every fix and which this doctor
    // could not answer. Both halves come from the daemon's own /health, so this compares what ONE
    // process says about itself rather than a report against a file somebody else read.
    checks.push(codeCurrentCheck({
      answered: true,
      build: envAnswer.body?.build ?? null,
      codeOnDisk: envAnswer.body?.codeOnDisk ?? null,
      commandBuild,
    }));
    checks.push(definitionsCheck({ answered: true, plugins: envAnswer.body?.plugins ?? null }));
    const problemsRow = pluginProblemsCheck({ answered: true, plugins: envAnswer.body?.plugins ?? null,
      failures: envAnswer.body?.pluginFailures ?? [] });
    if (problemsRow) checks.push(problemsRow);
    const notesRow = pluginNotesCheck(envAnswer.body?.plugins);
    if (notesRow) checks.push(notesRow);
    if (probe) checks.push(undefinedAgentsCheck(await knock(`${endpoint}/agents/importable`)));
    checks.push(launchRootsCheck({ answered: true, roots: envAnswer.body?.cwdRoots ?? null, file: envAnswer.body?.launchRootsFile ?? null }));
    if (listDefinitions) {
      checks.push(agentsOutsideRootsCheck({ answered: true, roots: envAnswer.body?.cwdRoots ?? null, listed, windows }));
    }
  } else {
    // Not a guess of zero, and the distinction is load-bearing: "0 processes owned" is what a healthy
    // idle environment looks like, so reporting it when no environment answered turns an absent
    // environment into a calm one.
    if (probe) checks.push(pickerReadinessCheck(null));
    checks.push(unanswered("processes", "no aify-env answered, so what it owns is unknown"));
    checks.push(advertiseCredentialCheck({ answered: false }));
    checks.push(claimingCheck({ answered: false }));
    checks.push(codeCurrentCheck({ answered: false }));
    checks.push(definitionsCheck({ answered: false }));
    checks.push(pluginProblemsCheck({ answered: false }));
    if (probe) checks.push(undefinedAgentsCheck(null));
    checks.push(launchRootsCheck({ answered: false }));
    if (listDefinitions) checks.push(agentsOutsideRootsCheck({ answered: false }));
  }

  // Only when the registry announces a format we understand. Probing entries pulled out of one we do
  // not is acting on a guess the registry check has just announced it would not make -- the report would
  // carry a row saying the file cannot be read and further rows naming services read out of it.
  const declaredVersion = registryVersion(source.text ?? "");
  const registryUnderstood = declaredVersion === null || declaredVersion === SUPPORTED_REGISTRY_VERSION;
  if (registryUnderstood) {
    const heard = { answered: looksLikeEnvironment(envAnswer), contacts: envAnswer?.body?.serviceContacts };
    for (const service of readServices(source.text ?? "")) {
      checks.push(probe
        ? probeService(service, await knock(`${serviceIdentity(service).endpoint}/health`))
        : serviceContactCheck(service, heard, nowMs));
    }
  }

  // THE CREDENTIAL STORE, compared against what the registry references. Reported, never deleted: a
  // file nobody references today may be referenced by a registry that is briefly unreadable, and
  // deleting a population on that reasoning is how a cleanup becomes an outage.
  // The references come from the whole registry, not the services probed above (`registryReferences`).
  // A `herdr-aify env` daemon reads its own copy of the registry, so what that copy names is held too.
  const store = await readCredentialStore();
  const referenced = registryReferences(source);
  const copies = readInvocationRegistries().map((copy) => ({ invocation: copy.invocation, read: registryReferences(copy) }));
  const unknownCopy = copies.find((copy) => copy.read.unknown);
  checks.push(credentialStoreCheck({
    storeProblem: store.problem,
    storeNames: store.problem ? null : store.names,
    references: referenced.references ?? null,
    registryUnknown: referenced.unknown
      ?? (unknownCopy ? `herdr-aify env invocation ${unknownCopy.invocation}: ${unknownCopy.read.unknown}` : ""),
    heldByDaemons: copies.flatMap((copy) => (copy.read.references ?? []).map((owner) => owner.ref)),
  }));

  // AFTER the service rows, because their failures point at them: "check the `aify-comms` row above".
  if (hostChecks) {
    checks.push(...await hostChecks({
      services: registryUnderstood ? readServices(source.text ?? "") : [],
      endpoint,
      roots: looksLikeEnvironment(envAnswer) ? envAnswer.body?.cwdRoots ?? null : null,
      definitions: listed,
    }));
  }

  return checks;
}
