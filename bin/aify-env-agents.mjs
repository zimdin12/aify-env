#!/usr/bin/env node
/**
 * `aify-env agents` -- this host's agent definitions, read and changed through DefinitionStore.
 *
 * OFFLINE BY DESIGN: every verb but `import` works with no service reachable. The store is the only
 * writer of ~/.aify/agent-definitions; this command is one of its callers and writes nothing itself.
 *
 * `import` IS THE ONE PULL (P0 C10): it asks the running aify-env, whose plugins hold each service's
 * credential, what every service knows of this machine's agents. A dry run unless `--write`.
 */

import { existsSync } from "node:fs";
import process from "node:process";
import { homedir } from "node:os";
import { join } from "node:path";
import { LifecycleJournal } from "../lib/agent-lifecycle.mjs";
import { ResidentStarts } from "../lib/resident-starts.mjs";

import { installedHarnesses } from "../lib/advertise.mjs";
import { DEFAULT_HARNESSES, agentDefaultsFrom, readDefaultsText, unknownDefaultHarnesses, writeAgentDefaults } from "../lib/agent-defaults.mjs";
import { DefinitionStore } from "../lib/agent-definitions.mjs";
import { DefinitionRefused, DefinitionStoreError } from "../lib/definition-errors.mjs";
import { aifyLauncherFilesOnPath } from "../lib/launcher-scan.mjs";
import { DECISION, definitionCheck, importPlan, parsePrefer, planLines } from "../lib/agent-import.mjs";
import { actualModel } from "../lib/actual-model.mjs";
import { forgetSessionFolder, importableAgents } from "../lib/client-actions.mjs";
import { sessionFolderLine, sessionsRoot } from "../lib/session-folders.mjs";
import { findEnvEndpoint } from "../lib/serving-endpoint.mjs";

const EOL = String.fromCharCode(10);
export const EXIT_OK = 0;
export const EXIT_USAGE = 64;
export const EXIT_FAILED = 65;

const USAGE = [
  "usage:",
  "  aify-env agents list",
  "  aify-env agents show <id>",
  "  aify-env agents resident-start-binding <id> <harness> <producer>  capture eligible startup; no reservation or clear",
  "  aify-env agents set <id> key=value ...     keys: name role harness mode workspace model effort",
  "                                               instructions herdrSpace env.<NAME>; -env.<NAME> unsets",
  "  aify-env agents set --all | --harness <h> | --ids a,b  model=X [effort=Y] [--yes]",
  "                                               many agents' model and effort; a dry run unless --yes",
  "  aify-env agents defaults                    the model and effort a new agent gets here when none is given",
  "  aify-env agents defaults <harness> model=X [effort=Y]   set them; an empty value removes one",
  "  aify-env agents models                      the model each agent is set to, and the one its session runs",
  "  aify-env agents remove <id>",
  "  aify-env agents import [--write] [--prefer <service>[:<id>]] ...",
  "                                               define the agents the services know on this machine; a dry run unless --write",
  "  aify-env agents unlock                      remove the lock of a store writer that is no longer running",
  "  aify-env agents recover --as-committed | --as-not-committed",
  "                                               settle a recovery conflict the store could not prove",
].join(EOL);

//: What a new definition starts with when `set` does not say. Everything else must be given.
const NEW_DEFINITION = Object.freeze({ model: "", effort: "", instructions: "", env: {}, herdrSpace: true });
const TEXT_KEYS = new Set(["name", "role", "harness", "mode", "workspace", "model", "effort", "instructions"]);
//: What `set` changes on many agents at once: the runtime choice, never an identity or a workspace.
const BULK_KEYS = new Set(["model", "effort"]);

/**
 * Parse argv into an intent. PURE, so the rules are testable without a store.
 * @returns {{verb: string, id?: string, changes?: Array, choice?: string, problem: string}}
 */
export function parseAgentsArgs(argv) {
  const [verb = "", ...rest] = Array.isArray(argv) ? argv.map(String) : [];
  const fail = (problem) => ({ verb, problem });
  if (verb === "resident-start-binding") return rest.length === 3
    ? { verb, id: rest[0], harness: rest[1], producer: rest[2], problem: "" }
    : fail("resident-start-binding needs an id, harness and native producer");
  if (verb === "list" || verb === "unlock" || verb === "models") return rest.length ? fail(`${verb} takes no arguments`) : { verb, problem: "" };
  if (verb === "defaults") return parseDefaults(rest);
  if (verb === "recover") {
    const choice = { "--as-committed": "committed", "--as-not-committed": "not-committed" }[rest[0]];
    return rest.length === 1 && choice ? { verb, choice, problem: "" } : fail("recover needs --as-committed or --as-not-committed");
  }
  if (verb === "show" || verb === "remove") return rest.length === 1 ? { verb, id: rest[0], problem: "" } : fail(`${verb} needs exactly one id`);
  if (verb === "import") {
    const prefer = [];
    let write = false;
    for (let at = 0; at < rest.length; at += 1) {
      if (rest[at] === "--write") write = true;
      else if (rest[at] === "--prefer" && !String(rest[at + 1] ?? "").startsWith("--") && parsePrefer(rest[at + 1])) {
        prefer.push(parsePrefer(rest[(at += 1)]));
      }
      else return fail(rest[at] === "--prefer" ? "--prefer needs <service> or <service>:<id>" : `import does not take '${rest[at]}'`);
    }
    return { verb, write, prefer, problem: "" };
  }
  if (verb !== "set") return fail(verb ? `unknown verb '${verb}'` : "no verb given");
  if (String(rest[0] ?? "").startsWith("--")) return parseBulkSet(rest);
  const [id, ...pairs] = rest;
  if (!id) return fail("set needs an id");
  if (pairs.length === 0) return fail("set needs at least one key=value");
  const changes = [];
  for (const pair of pairs) {
    if (pair.startsWith("-env.")) { changes.push({ unsetEnv: pair.slice("-env.".length) }); continue; }
    const at = pair.indexOf("=");
    if (at < 1) return fail(`'${pair}' is not key=value`);
    const key = pair.slice(0, at);
    const value = pair.slice(at + 1);
    if (key.startsWith("env.")) changes.push({ env: key.slice("env.".length), value });
    else if (key === "herdrSpace") {
      if (value !== "true" && value !== "false") return fail("herdrSpace is true or false");
      changes.push({ key, value: value === "true" });
    } else if (TEXT_KEYS.has(key)) changes.push({ key, value });
    else return fail(`unknown key '${key}'`);
  }
  return { verb, id, changes, problem: "" };
}

/** `set --all | --harness <h> | --ids a,b model=X [effort=Y] [--yes]`. PURE, like `parseAgentsArgs`. */
function parseBulkSet(rest) {
  const fail = (problem) => ({ verb: "set", problem });
  let select = null;
  let write = false;
  const changes = [];
  for (let at = 0; at < rest.length; at += 1) {
    const arg = rest[at];
    if (arg === "--yes") write = true;
    else if (arg === "--all" || arg === "--harness" || arg === "--ids") {
      if (select) return fail("set takes one of --all, --harness <h>, --ids a,b");
      const value = arg === "--all" ? "" : String(rest[(at += 1)] ?? "");
      if (arg !== "--all" && (!value || value.startsWith("--") || value.includes("="))) return fail(`${arg} needs a value`);
      select = arg === "--all" ? { all: true } : arg === "--harness" ? { harness: value } : { ids: value.split(",").filter(Boolean) };
    } else {
      const eq = arg.indexOf("=");
      if (eq < 1) return fail(`'${arg}' is not key=value`);
      if (!BULK_KEYS.has(arg.slice(0, eq))) return fail(`many agents at once take model and effort only, not '${arg.slice(0, eq)}'`);
      changes.push({ key: arg.slice(0, eq), value: arg.slice(eq + 1) });
    }
  }
  if (!select) return fail("set needs an id, or one of --all, --harness <h>, --ids a,b");
  if (changes.length === 0) return fail("set needs at least one key=value");
  return { verb: "set", select, changes, write, problem: "" };
}

/** `defaults` alone shows them; `defaults <harness> model=X [effort=Y]` changes one harness's. PURE. */
function parseDefaults([harness, ...pairs]) {
  const fail = (problem) => ({ verb: "defaults", problem });
  if (harness === undefined) return { verb: "defaults", problem: "" };
  if (harness.includes("=") || !pairs.length) return fail("defaults needs a harness and model=X or effort=Y");
  const changes = {};
  for (const pair of pairs) {
    const at = pair.indexOf("=");
    if (at < 1 || !BULK_KEYS.has(pair.slice(0, at))) return fail(`defaults takes model=X and effort=Y, not '${pair}'`);
    changes[pair.slice(0, at)] = pair.slice(at + 1);
  }
  return { verb: "defaults", harness, changes, problem: "" };
}

/**
 * The agent `set` writes: the current definition (or a new one's defaults) with the changes applied.
 * The env is carried as a Map and rebuilt with Object.fromEntries, which defines own properties: an
 * assignment would run Object.prototype's `__proto__` setter, and `env.__proto__=x` would vanish.
 */
export function applyChanges(current, changes) {
  const { id: _id, env: currentEnv, ...fields } = { ...NEW_DEFINITION, ...(current ?? {}) };
  const env = new Map(Object.entries(currentEnv ?? {}));
  for (const change of changes) {
    if (change.unsetEnv !== undefined) env.delete(change.unsetEnv);
    else if (change.env !== undefined) env.set(change.env, change.value);
    else fields[change.key] = change.value;
  }
  return { ...fields, env: Object.fromEntries(env) };
}

function describe(entry) {
  if (entry.problems?.length) return `${entry.id}  INVALID  ${entry.problems.join("; ")}`;
  const a = entry.agent;
  return `${entry.id}  ${a.harness}/${a.mode}  incarnation ${entry.incarnation} revision ${entry.revision}  ${a.workspace}`;
}

function conflictLines(conflict) {
  return [
    "RECOVERY CONFLICT: the store could not prove whether an interrupted operation ran.",
    `  operation ${conflict.intent?.operation} (${conflict.intent?.op} ${conflict.intent?.id ?? ""})`,
    `  before: ${conflict.before ?? "?"}   now: ${conflict.current?.present ? conflict.current.digest : "absent"}`,
    "  Nothing is written or published until you settle it: aify-env agents recover --as-committed | --as-not-committed",
  ];
}

const orHarnessDefault = (value) => value || "(harness default)";
/** What a new definition took from this computer's defaults, for the line that says it was written. */
const filledNote = (filled = {}) => (Object.keys(filled).length
  ? ` (${Object.entries(filled).map(([key, value]) => `${key} ${value}`).join(", ")} from this computer's defaults)` : "");

/** `aify-env agents defaults`: set one harness's when asked, then show them all as the file now says. */
function agentDefaults({ harness, changes }, { read, write }) {
  if (harness) write(harness, changes);
  const text = read();
  const lines = DEFAULT_HARNESSES.map((name) => {
    try {
      const { model, effort } = agentDefaultsFrom(text, name);
      return `${name}  model: ${orHarnessDefault(model)}  effort: ${orHarnessDefault(effort)}`;
    } catch (error) {
      if (!(error instanceof DefinitionRefused)) throw error;
      return `${name}  UNUSABLE  ${error.message}`;
    }
  });
  const unusable = lines.some((line) => line.includes("  UNUSABLE  "));
  const strangers = unusable ? [] : unknownDefaultHarnesses(text);
  lines.push(...strangers.map((name) => `${name}  UNUSABLE  no harness here has this name`),
    "Used when an agent is created without them; agents that exist keep theirs. Kept in ~/.aify/config.json.");
  return { code: unusable || strangers.length ? EXIT_FAILED : EXIT_OK, lines };
}

/** Run one parsed intent against a store. Returns the lines to print and the exit code. */
export async function runAgents(intent, { store, installed, unlock = () => DefinitionStore.unlock(), importable = null,
  actual = actualModel, residentStarts = null, sessionFolder = null, defaults = { read: readDefaultsText, write: writeAgentDefaults } }) {
  if (intent.verb === "resident-start-binding") {
    const captured = await residentStarts?.capture(intent.id, intent.harness, intent.producer);
    return !captured || captured.refused
      ? { code: EXIT_FAILED, lines: [captured?.refused ?? "resident-start-binding-unavailable"] }
      : { code: EXIT_OK, lines: [JSON.stringify(captured)] };
  }
  if (intent.verb === "import") return importAgents(intent, { store, installed, importable });
  if (intent.verb === "defaults") return agentDefaults(intent, defaults);
  if (intent.verb === "models") return agentModels({ store, importable, actual });
  if (intent.verb === "unlock") {
    const removed = unlock();
    return { code: EXIT_OK, lines: [removed ? `removed the lock left by process ${removed.pid ?? "unknown"}, which is not running` : "the store is not locked"] };
  }
  if (intent.verb === "recover") {
    const settled = await store.settleConflict(intent.choice);
    return { code: EXIT_OK, lines: [`operation ${settled.settled} settled as ${settled.outcome}`] };
  }
  if (intent.verb === "list" || intent.verb === "show") {
    const listed = await store.list();
    const lines = [];
    if (listed.conflict) lines.push(...conflictLines(listed.conflict));
    for (const settled of listed.recovered) lines.push(`recovered an interrupted ${settled.op} of ${settled.id}: ${settled.outcome}`);
    if (listed.unreadable.length) lines.push(`could not read: ${listed.unreadable.join(", ")}`);
    if (intent.verb === "list") {
      lines.push(...(listed.definitions.length ? listed.definitions.map(describe) : ["no agents are defined on this host"]));
      return { code: EXIT_OK, lines };
    }
    const entry = listed.definitions.find((d) => d.id === intent.id);
    if (!entry) return { code: EXIT_FAILED, lines: [...lines, `${intent.id} is not defined`] };
    return { code: EXIT_OK, lines: [...lines, JSON.stringify(entry, null, 2)] };
  }
  if (intent.verb === "set" && intent.select) return setMany(intent, { store, installed });
  if (intent.verb === "set") {
    // Read and write are two lock holds, so the write is conditional on what was read: the pair seen,
    // or null for "not defined". A change that lands in between is refused, never overwritten.
    const { definitions } = await store.list();
    const seen = definitions.find((d) => d.id === intent.id);
    const expect = seen?.incarnation ? { incarnation: seen.incarnation, revision: seen.revision } : null;
    const result = await store.set(intent.id, applyChanges(seen?.agent, intent.changes), { installed, expect });
    return { code: EXIT_OK, lines: [`${result.id}: incarnation ${result.incarnation} revision ${result.revision}${filledNote(result.filled)}`] };
  }
  const removed = await store.remove(intent.id);
  // The running aify-env decides whether the agent's session folder can go now (lib/session-folders.mjs).
  const folder = sessionFolder ? sessionFolderLine(removed.id, await sessionFolder(removed.id),
    existsSync(join(sessionsRoot(homedir()), removed.id))) : "";
  return { code: EXIT_OK, lines: [`${removed.id} removed to .trash/${removed.trashName}`, ...(folder ? [folder] : [])] };
}

/**
 * `aify-env agents models`: each defined agent's model as set, and the one its current session last ran, read from
 * the harness's record of the session the services name. Read-only. Nothing is compared: an alias such as `opus`
 * resolves to an id only the harness knows, and a session it cannot read is UNKNOWN with the reason.
 */
async function agentModels({ store, importable, actual }) {
  const listed = await store.list();
  const report = await importable();
  const lines = [];
  if (report.problem) lines.push(`no service could name the sessions: ${report.problem}`);
  for (const service of report.services ?? []) if (service.problem) lines.push(`${service.service || "a service"} did not answer: ${service.problem}`);
  const handles = new Map();
  for (const service of report.services ?? []) {
    for (const record of service.agents ?? []) {
      if (record.sessionHandle) handles.set(record.id, new Set([...(handles.get(record.id) ?? []), record.sessionHandle]));
    }
  }
  for (const entry of listed.definitions) {
    if (entry.problems?.length) { lines.push(`${entry.id}  INVALID  ${entry.problems.join("; ")}`); continue; }
    const { harness, workspace, model } = entry.agent;
    const sessions = [...(handles.get(entry.id) ?? [])];
    const runs = sessions.length > 1 ? { unknown: `the services name different sessions: ${sessions.join(", ")}` }
      : await actual({ harness, workspace, handle: sessions[0] ?? "" });
    lines.push(`${entry.id}  ${harness}  set: ${orHarnessDefault(model)}  runs: `
      + (runs.model ? `${runs.model} (last answered ${runs.at || "at an unknown time"})` : `UNKNOWN, ${runs.unknown}`));
  }
  if (!listed.definitions.length) lines.push("no agents are defined on this host");
  return { code: EXIT_OK, lines };
}

/**
 * `aify-env agents set --all | --harness | --ids`: each chosen agent's before and after, and with `--yes` each write
 * conditional on the definition it was planned from, so one changed in between is not overwritten. A running agent
 * keeps its model until its next start, which reads the definition.
 */
async function setMany(intent, { store, installed }) {
  const listed = await store.list();
  if (listed.conflict) return { code: EXIT_FAILED, lines: conflictLines(listed.conflict) };
  const { select } = intent;
  const byId = new Map(listed.definitions.map((entry) => [entry.id, entry]));
  const chosen = select.ids
    ? select.ids.map((id) => byId.get(id) ?? { id, problems: ["not defined on this host"] })
    : listed.definitions.filter((entry) => select.all || entry.agent?.harness === select.harness);
  if (!chosen.length) return { code: EXIT_FAILED, lines: [`no agent defined on this host has harness ${select.harness}`] };
  const lines = [];
  const plan = [];
  let skipped = 0;
  for (const entry of chosen) {
    if (entry.problems?.length) {
      skipped += 1;
      lines.push(`${entry.id}  skipped: ${entry.problems.join("; ")}`);
      continue;
    }
    const after = applyChanges(entry.agent, intent.changes);
    const moved = [...BULK_KEYS].filter((key) => (entry.agent[key] ?? "") !== after[key]);
    lines.push(`${entry.id}  ${moved.length ? moved.map((key) => `${key}: ${orHarnessDefault(entry.agent[key])} -> ${orHarnessDefault(after[key])}`).join("  ") : "unchanged"}`);
    if (moved.length) plan.push({ entry, after });
  }
  if (!intent.write) return { code: EXIT_OK, lines: [`DRY RUN: nothing is written; --yes writes the ${plan.length} change(s) below.`, ...lines] };
  for (const { entry, after } of plan) {
    try {
      const result = await store.set(entry.id, after, { installed, expect: { incarnation: entry.incarnation, revision: entry.revision } });
      lines.push(`written: ${result.id} revision ${result.revision}`);
    } catch (error) {
      if (!(error instanceof DefinitionRefused)) throw error;
      skipped += 1;
      lines.push(`not written: ${entry.id} (${error.message})`);
    }
  }
  lines.push("Each agent runs the new value from its next start.");
  return { code: skipped ? EXIT_FAILED : EXIT_OK, lines };
}

/**
 * `aify-env agents import`: plan from what the services report, print it, and with `--write` define each
 * row marked import through the store, conditional on the id still being undefined (`expect: null`).
 */
async function importAgents(intent, { store, installed, importable }) {
  const report = await importable();
  if (report.problem && !report.services.length) return { code: EXIT_FAILED, lines: [`no service could be asked: ${report.problem}`] };
  const silent = report.services.filter((service) => service.problem);
  const lines = silent.map((service) => `${service.service || "a service"} did not answer: ${service.problem}`);
  const listed = await store.list();
  if (listed.conflict) return { code: EXIT_FAILED, lines: [...lines, ...conflictLines(listed.conflict)] };
  const rows = importPlan({
    reports: report.services, defined: [...listed.definitions.map((entry) => entry.id), ...listed.unreadable],
    prefer: intent.prefer, check: definitionCheck(installed),
  });
  lines.push(...(rows.length ? planLines(rows) : ["no service reports an agent on this machine"]));
  if (!intent.write) return { code: EXIT_OK, lines: ["DRY RUN: nothing is written; --write writes the rows marked import.",
    ...lines, ...(rows.some(({ decision, agent }) => decision === DECISION.IMPORT && !(agent.model && agent.effort))
      ? ["An empty model or effort gets this computer's default, if it has one: aify-env agents defaults"] : [])] };
  // A SERVICE THAT DID NOT ANSWER may describe these agents differently, and its conflict would not show.
  if (silent.length) return { code: EXIT_FAILED, lines: [...lines, "nothing written: ask again when every service answers"] };
  let refused = 0;
  for (const row of rows.filter((candidate) => candidate.decision === DECISION.IMPORT)) {
    try {
      const result = await store.set(row.id, row.agent, { installed, expect: null });
      lines.push(`written: ${result.id} incarnation ${result.incarnation} revision ${result.revision}${filledNote(result.filled)}`);
    } catch (error) {
      if (!(error instanceof DefinitionRefused)) throw error;
      refused += 1;
      lines.push(`not written: ${row.id} (${error.message}${error.problems?.length ? `: ${error.problems.join("; ")}` : ""})`);
    }
  }
  return { code: refused ? EXIT_FAILED : EXIT_OK, lines };
}

async function main() {
  const intent = parseAgentsArgs(process.argv.slice(2));
  if (intent.problem) {
    process.stderr.write(`aify-env agents: ${intent.problem}${EOL}${USAGE}${EOL}`);
    process.exitCode = EXIT_USAGE;
    return;
  }
  const store = new DefinitionStore();
  const installed = new Set(installedHarnesses(aifyLauncherFilesOnPath()).map((h) => h.client));
  try {
    const { code, lines } = await runAgents(intent, { store, installed,
      residentStarts: new ResidentStarts({ definitions: store,
        journal: new LifecycleJournal({ file: join(homedir(), ".aify", "agent-lifecycle.json") }) }),
      importable: async () => {
        const found = await findEnvEndpoint();
        return found.problem ? { problem: found.problem, services: [] } : importableAgents({ endpoint: found.endpoint });
      },
      sessionFolder: async (agentId) => {
        const found = await findEnvEndpoint();
        return found.problem ? { problem: found.problem } : forgetSessionFolder({ endpoint: found.endpoint, agentId });
      } });
    process.stdout.write(lines.join(EOL) + EOL);
    process.exitCode = code;
  } catch (error) {
    if (!(error instanceof DefinitionRefused || error instanceof DefinitionStoreError)) throw error;
    const detail = error.problems?.length ? ` (${error.problems.join("; ")})` : "";
    process.stderr.write(`aify-env agents: ${error.message}${detail}${EOL}`);
    if (error.conflict) process.stderr.write(conflictLines(error.conflict).join(EOL) + EOL);
    process.exitCode = EXIT_FAILED;
  }
}

// Run only as a command: tests import the parsing and `runAgents` without touching the operator's store.
if (process.argv[1] && /aify-env-agents\.mjs$/.test(process.argv[1])) await main();
