// A new agent's empty model and effort come from this computer's `agents.defaults` in ~/.aify/config.json (GitHub issue #113).
//
// The command runs as a child process in a private home; the store is the real one. What counts is the definition file
// each way of creating an agent leaves behind, with and without defaults on the host.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { parseAgentsArgs, runAgents } from "../bin/aify-env-agents.mjs";
import { DEFAULT_HARNESSES, agentDefaultsFrom, fillAgentDefaults, modelOverrides, readDefaultsText, unknownDefaultHarnesses,
  withAgentDefaults, writeAgentDefaults } from "../lib/agent-defaults.mjs";
import { DefinitionStore } from "../lib/agent-definitions.mjs";

const COMMAND = fileURLToPath(new URL("../bin/aify-env-agents.mjs", import.meta.url));
const LAUNCHER = ["#!/bin/bash", 'HARNESS_WRAPPER_VERSION="0.6.0"', ""].join(String.fromCharCode(10));
const INSTALLED = new Set(["claude", "codex"]);
const AGENT = { name: "N", role: "coder", harness: "claude", mode: "managed", workspace: "C:/w", model: "", effort: "", instructions: "", env: {}, herdrSpace: true };
const CONFIG = JSON.stringify({ version: 2, transport: { localSocket: false }, agents: { note: "kept", defaults: { claude: { model: "opus", effort: "high" }, codex: { effort: "low" } } } });

function home(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-defaults-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
const storeWith = (t, text) => new DefinitionStore({ dir: path.join(home(t), "defs"), defaultsText: () => text });
const picked = async (store, id) => {
  const { model, effort } = (await store.list()).definitions.find((entry) => entry.id === id).agent;
  return { model, effort };
};
async function requestFor(store, agentId, patch, pair = [0, 0]) {
  const { storeId } = await store.snapshot({ installed: INSTALLED });
  return { id: `r-${agentId}-${pair}`, agentId, storeId, expectedIncarnation: pair[0], expectedRevision: pair[1], patch };
}

test("the command: set the defaults, create with and without them, and an existing agent keeps its own", (t) => {
  const root = home(t);
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  for (const name of ["claude-aify", "codex-aify"]) fs.writeFileSync(path.join(bin, name), LAUNCHER);
  const env = { ...process.env, PATH: bin, HOME: root, USERPROFILE: root, AIFY_AGENT_DEFINITIONS_DIR: path.join(root, "defs") };
  const run = (...args) => spawnSync(process.execPath, [COMMAND, ...args], { env, encoding: "utf8" });
  const create = (id, ...more) => run("set", id, "name=N", "role=coder", "harness=claude", "mode=managed", "workspace=C:/w", ...more);
  const shown = (id) => { const { model, effort } = JSON.parse(run("show", id).stdout).agent; return { model, effort }; };

  assert.equal(create("before").stdout.trim(), "before: incarnation 1 revision 1", "no config file: nothing is filled and nothing is said");
  const made = run("defaults", "claude", "model=opus", "effort=high");
  assert.equal(made.status, 0, made.stderr);
  assert.match(made.stdout, /^claude {2}model: opus {2}effort: high$/m);
  assert.match(made.stdout, /^codex {2}model: \(harness default\) {2}effort: \(harness default\)$/m);

  assert.match(create("plain").stdout, /plain: incarnation 2 revision 1 \(model opus, effort high from this computer's defaults\)/);
  assert.deepEqual(shown("plain"), { model: "opus", effort: "high" });
  create("own", "model=haiku");
  assert.deepEqual(shown("own"), { model: "haiku", effort: "high" }, "a given model wins, and the empty effort is still filled");
  run("set", "before", "role=reviewer");
  assert.deepEqual(shown("before"), { model: "", effort: "" }, "an agent that existed is never changed by a default");
  run("set", "plain", "model=");
  assert.deepEqual(shown("plain"), { model: "", effort: "high" }, "and its model can be cleared again");

  assert.match(run("defaults", "claude", "effort=").stdout, /^claude {2}model: opus {2}effort: \(harness default\)$/m);
  const refused = run("defaults", "pi", "model=x");
  assert.equal(refused.status, 65);
  assert.match(refused.stderr, /'pi' has no agent definitions/);
});

test("a service's request: created without a model, with its own, and a later change", async (t) => {
  const store = storeWith(t, CONFIG);
  const apply = async (...args) => store.applyRequest(await requestFor(store, ...args), { installed: INSTALLED });
  assert.equal((await apply("empty", AGENT)).status, "done");
  assert.deepEqual(await picked(store, "empty"), { model: "opus", effort: "high" });
  await apply("own", { ...AGENT, model: "haiku", effort: "low" });
  assert.deepEqual(await picked(store, "own"), { model: "haiku", effort: "low" });
  await apply("other", { ...AGENT, harness: "codex" });
  assert.deepEqual(await picked(store, "other"), { model: "", effort: "low" }, "another harness has its own defaults");
  assert.equal((await apply("empty", { model: null }, [1, 1])).status, "done");
  assert.deepEqual(await picked(store, "empty"), { model: "", effort: "high" }, "a change to an agent that exists fills nothing");

  const bare = storeWith(t, null);
  await bare.applyRequest(await requestFor(bare, "empty", AGENT), { installed: INSTALLED });
  assert.deepEqual(await picked(bare, "empty"), { model: "", effort: "" }, "a host without defaults");
});

test("an import fills them, says so, and warns of it in the dry run", async (t) => {
  const store = storeWith(t, CONFIG);
  const importable = async () => ({ services: [{ service: "s", agents: [{ id: "known", agent: AGENT }] }] });
  const ask = (...args) => runAgents(parseAgentsArgs(["import", ...args]), { store, installed: INSTALLED, importable });
  assert.match((await ask()).lines.at(-1), /empty model or effort gets this computer's default/);
  assert.match((await ask("--write")).lines.at(-1), /written: known incarnation 1 revision 1 \(model opus, effort high from/);
  assert.deepEqual(await picked(store, "known"), { model: "opus", effort: "high" });
});

test("a Claude model given as ANTHROPIC_MODEL counts as given", async (t) => {
  const store = storeWith(t, CONFIG);
  await store.set("pinned", { ...AGENT, env: { ANTHROPIC_MODEL: "sonnet" } }, { installed: INSTALLED });
  assert.deepEqual(await picked(store, "pinned"), { model: "", effort: "high" });
});

test("defaults that cannot be used refuse the creation that needs them, and only that one", async (t) => {
  for (const [text, why] of [
    ["{ cut", /not valid JSON/], ["[]", /must hold an object/], ['{"agents":[]}', /agents in ~\/\.aify\/config\.json must be an object/],
    ['{"agents":{"defaults":{"claude":"opus"}}}', /agents\.defaults\.claude .*must be an object/],
    ['{"agents":{"defaults":{"claude":{"modle":"opus"}}}}', /not 'modle'/],
    ['{"agents":{"defaults":{"claude":{"model":5}}}}', /claude\.model must be plain text/],
    ['{"agents":{"defaults":{"claude":{"model":"op\\u0007us"}}}}', /claude\.model must be plain text/],
  ]) {
    const store = storeWith(t, text);
    await assert.rejects(store.set("a", AGENT, { installed: INSTALLED }), (error) => error.name === "DefinitionRefused" && why.test(error.message), text);
    assert.deepEqual((await store.list()).definitions, [], "nothing was written");
    const report = await store.applyRequest(await requestFor(store, "a", AGENT), { installed: INSTALLED });
    assert.equal(report.status, "refused");
    assert.match(report.outcome, why, "the service is told why");
    await store.set("b", { ...AGENT, model: "opus", effort: "low" }, { installed: INSTALLED });
    assert.deepEqual(await picked(store, "b"), { model: "opus", effort: "low" }, "control: an agent that needs no default is created");
  }
});

test("setting a default keeps the rest of the file and never replaces one it cannot read", () => {
  const after = JSON.parse(withAgentDefaults(CONFIG, "codex", { model: "gpt" }));
  assert.deepEqual(after, { version: 2, transport: { localSocket: false },
    agents: { note: "kept", defaults: { claude: { model: "opus", effort: "high" }, codex: { effort: "low", model: "gpt" } } } });
  assert.equal(JSON.parse(withAgentDefaults(null, "claude", { model: "opus" })).version, 1);
  assert.deepEqual(agentDefaultsFrom(withAgentDefaults(CONFIG, "claude", { model: "", effort: "" }), "claude"), {});
  assert.throws(() => withAgentDefaults("{ cut", "claude", { model: "opus" }), /not valid JSON/);
  assert.throws(() => withAgentDefaults(null, "claude", { model: "a\nb" }), /plain text/);
  assert.deepEqual(unknownDefaultHarnesses('{"agents":{"defaults":{"claude-code":{"model":"x"},"codex":{}}}}'), ["claude-code"]);
});

test("the arguments, and a section nobody can use is shown as unusable", async () => {
  assert.deepEqual(parseAgentsArgs(["defaults"]), { verb: "defaults", problem: "" });
  assert.deepEqual(parseAgentsArgs(["defaults", "claude", "model=a=b"]), { verb: "defaults", harness: "claude", changes: { model: "a=b" }, problem: "" });
  for (const argv of [["defaults", "claude"], ["defaults", "model=x"], ["defaults", "claude", "role=x"], ["defaults", "claude", "opus"]]) {
    assert.match(parseAgentsArgs(argv).problem, /^defaults /, argv.join(" "));
  }
  const show = (text) => runAgents({ verb: "defaults" }, { defaults: { read: () => text } });
  const typo = await show('{"agents":{"defaults":{"claude-code":{"model":"x"},"codex":{"modle":"x"}}}}');
  assert.equal(typo.code, 65);
  assert.match(typo.lines.join("\n"), /^codex {2}UNUSABLE .*'modle'/m);
  const stranger = await show('{"agents":{"defaults":{"claude-code":{"model":"x"}}}}');
  assert.equal(stranger.code, 65);
  assert.match(stranger.lines.join("\n"), /^claude-code {2}UNUSABLE {2}no harness here has this name$/m);
});

test("the file is asked only when something is empty, and a file that is there but cannot be read refuses", (t) => {
  const asked = [];
  const read = () => { asked.push(1); return CONFIG; };
  assert.deepEqual(fillAgentDefaults({ ...AGENT, model: "haiku", effort: "low" }, read).filled, {});
  assert.deepEqual(fillAgentDefaults({ ...AGENT, harness: "pi" }, read).filled, {}, "a harness without definitions is the store's to refuse");
  assert.equal(asked.length, 0);
  assert.deepEqual(fillAgentDefaults(AGENT, read).filled, { model: "opus", effort: "high" });
  assert.deepEqual(modelOverrides({ anthropic_model: "sonnet", ANTHROPIC_MODEL: " ", OTHER: "x" }), [["anthropic_model", "sonnet"]], "any case, and a blank one is none");

  const root = home(t);
  assert.equal(readDefaultsText({ home: root }), null, "no file");
  writeAgentDefaults(DEFAULT_HARNESSES[0], { model: "opus" }, { home: root });
  assert.deepEqual(agentDefaultsFrom(readDefaultsText({ home: root }), DEFAULT_HARNESSES[0]), { model: "opus" });
  assert.deepEqual(fs.readdirSync(path.join(root, ".aify")), ["config.json"], "no temporary file is left");
  const denied = () => { throw Object.assign(new Error("no"), { code: "EACCES" }); };
  assert.throws(() => readDefaultsText({ home: root, readFile: denied }), /could not be read \(EACCES\)/);
});
