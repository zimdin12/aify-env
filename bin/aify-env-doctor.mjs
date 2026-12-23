#!/usr/bin/env node
// aify-env-doctor: what this environment can say about itself, and what each registered service said.
//
// A COLLECTOR AND A DISPLAY, not an inspector. It answers its own questions — can this host open a
// terminal, can it read the registry, is an environment running — and for everything else it knocks
// and relays. A component that inspects another component's internals has taken on that component's
// concern, and across four repos that is how one of them ends up unable to ship without the others.
//
//   aify-env-doctor            human-readable
//   aify-env-doctor --json     {summary, counts, exitCode, checks:[{id, state, detail, fix}]}
//   aify-env-doctor --strict   exit non-zero when anything failed OR went unanswered
//
// Exit statuses are the contract: 0 all passed, 1 something failed, 2 something could not be answered.
// The third one exists because a check that gathered no evidence has not passed, and a verifier whose
// green means "some of this was unverifiable" stops being worth running.

import { readFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { EXIT, summarise } from "../lib/health.mjs";
// THE COLLECTION LIVES IN A MODULE so something other than a terminal can have it -- the TUI asks
// for exactly this (A3) and could not call a script. What stays here is the DISPLAY, which is the
// seam this file's own header has always named.
import { DefinitionStore } from "../lib/agent-definitions.mjs";
import { collectEnvironmentChecks } from "../lib/environment-report.mjs";
import { discoverServingEndpoint, liveInvocationRegistries, readyReceipts } from "../lib/serving-endpoint.mjs";
import { credentialRoot, listCredentialStore } from "../lib/credential-fs.mjs";
import { terminalSupport } from "../lib/runner.mjs";
import { readEnvEndpoint } from "../lib/env-endpoint-names.mjs";
// THE HOST CHECKS that moved here from `aify-comms doctor` (plan D11). Every reader below only reads:
// the process listing, the credential resolution and the service GETs start, write and kill nothing.
import { collectHostChecks } from "../lib/host-checks.mjs";
import { listHostProcesses } from "../lib/process-list.mjs";
import { machineIdFor } from "../lib/advertise.mjs";
import { hostIsWsl } from "../lib/host-wsl.mjs";
import { stackChecks } from "../lib/stack-checks.mjs";
import { packageBuildAt } from "../lib/build-identity.mjs";
import { credentialForTarget } from "../lib/credential-resolve.mjs";
import { pluginCredential } from "../lib/plugin-bootstrap.mjs";

const args = process.argv.slice(2);
const asJson = args.includes("--json");
const strict = args.includes("--strict");

const REGISTRY_PATH = process.env.AIFY_SERVICE_REGISTRY || join(homedir(), ".aify", "services.json");
const NAMED_ENDPOINT = readEnvEndpoint();
const ENV_ENDPOINT = NAMED_ENDPOINT || "http://127.0.0.1:8802";
/** Where `herdr-aify env` daemons leave their ready.json receipts (lib/serving-endpoint.mjs). */
const HERDR_PROFILE = join(homedir(), ".aify", "herdr");
/** Short: a probe that hangs is a probe that turned a verifier into a wait. */
const PROBE_TIMEOUT_MS = Number(process.env.AIFY_PROBE_TIMEOUT_MS || 2000);

function readRegistry() {
  try {
    return { text: readFileSync(REGISTRY_PATH, "utf8") };
  } catch (error) {
    if (error.code === "ENOENT") return { missing: true };
    return { readError: `${error.code ?? error.message}` };
  }
}

/** One HTTP knock, reduced to the three things a check cares about. */
async function knock(url) {
  try {
    const signal = AbortSignal.timeout(PROBE_TIMEOUT_MS);
    const response = await fetch(url, { signal });
    let body = null;
    try {
      body = await response.json();
    } catch {
      // A stalled body is still a timeout, not a complete response from a foreign service.
      if (signal.aborted) throw signal.reason;
    }
    return { ok: true, body, status: response.status };
  } catch (error) {
    return { ok: false, error: error.name === "TimeoutError" ? "timed out" : (error.cause?.code ?? error.cause?.message ?? error.message) };
  }
}

const checks = await collectEnvironmentChecks({
  endpoint: ENV_ENDPOINT,
  // ONLY WHEN NO ENDPOINT WAS NAMED. An explicitly named endpoint is the one to judge: judging a
  // daemon found elsewhere instead reported a stopped environment as running.
  discoverEndpoint: NAMED_ENDPOINT ? null : () => discoverServingEndpoint({
    ...readyReceipts(HERDR_PROFILE),
    fetchHealth: async (endpoint) => {
      const answer = await knock(`${endpoint}/health`);
      return answer.ok ? answer.body : null;
    },
  }),
  commandBuild: packageBuildAt(join(dirname(fileURLToPath(import.meta.url)), "..")).boot,
  knock,
  readRegistry,
  terminalSupport,
  readCredentialStore: () => listCredentialStore(credentialRoot()),
  readInvocationRegistries: () => liveInvocationRegistries(HERDR_PROFILE),
  // list() makes the store's folders, so a host that has none is answered as having no definitions.
  listDefinitions: () => {
    const store = new DefinitionStore();
    return store.exists() ? store.list() : { definitions: [], unreadable: [], conflict: null, enumerationFailed: null };
  },
  hostChecks: ({ services, endpoint, roots, definitions }) => collectHostChecks({
    services,
    endpoint,
    roots,
    definitions,
    knock,
    machineId: machineIdFor({ platform: process.platform, hostname: hostname(), env: process.env, isWsl: hostIsWsl() }),
    listProcesses: () => listHostProcesses(),
    credentialFor: (service) => pluginCredential(service, (target) => credentialForTarget(target, { env: process.env, root: credentialRoot() })),
  }),
});

if (process.platform === 'win32') {
  const { leaseChecks } = await import('../lib/heavy-lease.mjs');
  checks.push(...leaseChecks());
}
checks.push(...stackChecks({ env: process.env, home: homedir(), registry: REGISTRY_PATH,
  restartDue: checks.some(({ id, code }) => id === "code-current" && code === "stale") }));
const result = summarise(checks);

if (asJson) {
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
} else {
  const mark = { passed: "  ok  ", failed: " FAIL ", unanswered: "  ??  " };
  for (const check of result.checks) {
    process.stdout.write(`${mark[check.state]} ${check.id.padEnd(14)} ${check.detail}\n`);
    if (check.fix) process.stdout.write(`${" ".repeat(8)}${" ".repeat(15)}fix: ${check.fix}\n`);
  }
  process.stdout.write(`\n${result.summary}\n`);
}

// Without --strict the exit is always 0: a report you run to look at should not fail a shell script
// that merely wanted to look. With it, unanswered counts, because that is the whole point of having
// the state at all.
process.exit(strict ? result.exitCode : EXIT.OK);
