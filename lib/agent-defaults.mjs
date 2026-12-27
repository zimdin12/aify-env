// The model and effort a NEW agent gets on this computer when nobody gives one: `agents.defaults` in ~/.aify/config.json,
// by harness, e.g. `{"agents": {"defaults": {"claude": {"model": "opus", "effort": "high"}}}}` (GitHub issue #113).
//
// THEY BELONG TO THE COMPUTER, because the subscription, the provider's model names and the installed harnesses do.
// DefinitionStore asks once, as it creates a definition, so it holds for the command line, a service's request and an
// import alike. A given value wins, and a definition that exists is never changed by a default.
//
// A SECTION THAT CANNOT BE USED REFUSES the creation that needs it. An agent started on the harness's own default instead
// can run a model nobody chose, and nothing would say so.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { HARNESS_FACTS } from "./agent-definition-schema.mjs";
import { DefinitionRefused } from "./definition-errors.mjs";
import { writeFileDurably } from "./durable-file.mjs";
import { hostConfigPath } from "./host-config.mjs";

const KEYS = Object.freeze(["model", "effort"]);
/** The harnesses a definition may name, so the ones that can have defaults. */
export const DEFAULT_HARNESSES = Object.freeze(Object.keys(HARNESS_FACTS).filter((name) => HARNESS_FACTS[name].definition === true));
const PLACE = "agents.defaults in ~/.aify/config.json";
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

const refuse = (why) => { throw new DefinitionRefused(why); };
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** The file as an object, {} when there is none. */
function rootOf(text) {
  if (typeof text !== "string" || !text.trim()) return {};
  let root;
  try { root = JSON.parse(text); } catch { return refuse("~/.aify/config.json is not valid JSON; correct it first"); }
  return isObject(root) ? root : refuse("~/.aify/config.json must hold an object; correct it first");
}

/** `parent[key]` as an object, {} when absent. */
function sectionOf(parent, key, name) {
  if (!Object.hasOwn(parent, key)) return {};
  return isObject(parent[key]) ? parent[key] : refuse(`${name} in ~/.aify/config.json must be an object`);
}

function checkedEntry(harness, entry) {
  if (!DEFAULT_HARNESSES.includes(harness)) refuse(`'${harness}' has no agent definitions, so it takes no defaults; it can be ${DEFAULT_HARNESSES.join(", ")}`);
  for (const [key, value] of Object.entries(entry)) {
    if (!KEYS.includes(key)) refuse(`${PLACE}: ${harness} takes model and effort, not '${key}'`);
    if (typeof value !== "string" || !value.isWellFormed() || CONTROL.test(value)) refuse(`${PLACE}: ${harness}.${key} must be plain text, with no control character`);
  }
  return entry;
}

/** PURE. One harness's defaults from the config file's text; a key nobody set is absent. Throws DefinitionRefused. */
export function agentDefaultsFrom(text, harness) {
  const defaults = sectionOf(sectionOf(rootOf(text), "agents", "agents"), "defaults", "agents.defaults");
  return { ...checkedEntry(harness, sectionOf(defaults, harness, `agents.defaults.${harness}`)) };
}

/** PURE. The names under `agents.defaults` that are no harness here: a typing mistake that would never apply. */
export function unknownDefaultHarnesses(text) {
  return Object.keys(sectionOf(sectionOf(rootOf(text), "agents", "agents"), "defaults", "agents.defaults")).filter((name) => !DEFAULT_HARNESSES.includes(name));
}

/** PURE. The file's text with one harness's defaults changed and everything else kept; "" removes a default. */
export function withAgentDefaults(text, harness, changes) {
  const root = rootOf(text);
  const agents = sectionOf(root, "agents", "agents");
  const defaults = sectionOf(agents, "defaults", "agents.defaults");
  const merged = { ...sectionOf(defaults, harness, `agents.defaults.${harness}`), ...changes };
  const entry = checkedEntry(harness, Object.fromEntries(Object.entries(merged).filter(([, value]) => value !== "")));
  return `${JSON.stringify({ version: 1, ...root, agents: { ...agents, defaults: { ...defaults, [harness]: entry } } }, null, 2)}\n`;
}

/** The Claude model overrides an agent's own env carries: each one is a model it was given. */
export const modelOverrides = (env) => Object.entries(env ?? {}).filter(([key, value]) =>
  key.toUpperCase() === "ANTHROPIC_MODEL" && String(value).trim());

/**
 * A new agent with its empty model and effort filled, and what was filled. `readText` is asked only when one is empty.
 * An agent whose harness is missing or unknown comes back as it is: the store's own check says that better.
 */
export function fillAgentDefaults(agent, readText) {
  if (!isObject(agent)) return { agent, filled: {} };
  const given = (key) => agent[key] !== "" || (key === "model" && agent.harness === "claude" && modelOverrides(agent.env).length > 0);
  const empty = KEYS.filter((key) => !given(key));
  if (!empty.length || !DEFAULT_HARNESSES.includes(agent.harness)) return { agent, filled: {} };
  const defaults = agentDefaultsFrom(readText(), agent.harness);
  const filled = Object.fromEntries(empty.filter((key) => defaults[key]).map((key) => [key, defaults[key]]));
  return { agent: { ...agent, ...filled }, filled };
}

/** The config file's text, or null when there is none. Any other failure refuses: somebody wrote it. */
export function readDefaultsText({ home = os.homedir(), readFile = fs.readFileSync } = {}) {
  try { return readFile(hostConfigPath(home), "utf8"); } catch (error) {
    return error.code === "ENOENT" ? null : refuse(`~/.aify/config.json could not be read (${error.code || "read error"})`);
  }
}

/** Change one harness's defaults in the file, in one rename, so a reader never sees half of it. */
export function writeAgentDefaults(harness, changes, { home = os.homedir() } = {}) {
  const file = hostConfigPath(home);
  const text = withAgentDefaults(readDefaultsText({ home }), harness, changes);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileDurably(file, text);
}
