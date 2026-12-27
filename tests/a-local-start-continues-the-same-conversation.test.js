// An agent started here while its service is away is the same agent: it continues its last conversation, or it does not start (#45).
//
// PROVEN on throwaway stacks, 2026-12-27: such a start began an empty conversation, and once contact was back the service
// saved that one as the agent's, so the old one was lost to every later restart. Which conversation was the last is
// aify-comms' own capture on this computer; that a model answered in it is read from Claude's transcript.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { composeDefinedLaunch } from "../lib/defined-launch.mjs";
import { agentStartPort, localAgentStarts } from "../lib/local-agent-starts.mjs";
import { claudeProjectSlug } from "../lib/actual-model.mjs";
import { lastConversationHere } from "../lib/plugins/aify-comms/last-conversation.mjs";
import { createCommsPlugin } from "../lib/plugins/aify-comms/index.mjs";

const LAST = "11111111-2222-4333-8444-555555555555";
const AGENT = { id: "lead", name: "Lead", role: "coder", harness: "claude", mode: "managed", workspace: "C:/w", model: "", effort: "", instructions: "", env: {}, herdrSpace: true };
const away = { service: "aify-comms", start: async () => ({ started: false, problem: "refused", notSent: true }), list: async () => ({ notSent: true }) };

/** The real start port over a store of one agent; `requests` is what reached the lifecycle. */
function port({ agent = AGENT, remote = {}, ...deps }) {
  const requests = [];
  const local = localAgentStarts({ machineId: "m", installed: () => new Set(["claude", "codex"]), launchedHere: () => true, ...deps,
    definitions: { list: async () => ({ storeId: "s", definitions: [{ id: agent.id, incarnation: 1, revision: 1, problems: [], agent }], unreadable: [] }) },
    identity: async () => ({ conflict: false, unknown: false, current: null }),
    lifecycle: { execute: async (request) => { requests.push(request); return { status: "done", outcome: "start", resultLifetime: "l" }; } } });
  return { requests, start: () => agentStartPort({ ...away, ...remote }, local).start(agent.id) };
}

test("the last conversation continues when a model answered in it", async () => {
  const asked = [];
  const f = port({ remote: { lastConversation: async (id) => { asked.push(id); return LAST; } }, answered: async (q) => { asked.push(q); return { model: "claude-x" }; } });
  assert.deepEqual([(await f.start()).started, f.requests[0].resumeHandle], [true, LAST]);
  assert.deepEqual(asked, ["lead", { harness: "claude", workspace: "C:/w", handle: LAST }]);
});

test("an agent never launched on this computer has none, so it starts new", async () => {
  const f = port({ launchedHere: () => false, remote: { lastConversation: async () => "" }, answered: () => assert.fail("nothing to look up") });
  assert.equal((await f.start()).started, true);
  assert.equal(Object.hasOwn(f.requests[0], "resumeHandle"), false);
});

test("anything that leaves the last conversation in doubt starts nothing, and says why", async () => {
  for (const [what, remote, answered, why] of [
    ["launched before, no capture", { lastConversation: async () => "" }, null, /does not know its last conversation/],
    ["launched before, a service that cannot say", {}, null, /does not know its last conversation/],
    ["a capture that cannot be read", { lastConversation: async () => { throw new Error("EACCES"); } }, null, /could not be read \(EACCES\)/],
    ["no answer in it", { lastConversation: async () => LAST }, async () => ({ unknown: "no transcript at x" }), /cannot be continued here \(no transcript at x\)/],
  ]) {
    const f = port({ remote, answered });
    const result = await f.start();
    assert.deepEqual([result.started, f.requests.length], [false, 0], what);
    assert.match(result.problem, why, what);
    assert.match(result.problem, /^aify-comms did not answer, and lead was not started locally: .*start it when its service is back$/, what);
  }
});

test("a captured conversation outranks a missing session folder", async () => {
  const f = port({ launchedHere: () => false, remote: { lastConversation: async () => LAST }, answered: async () => ({ unknown: "gone" }) });
  assert.equal((await f.start()).started, false);
});

test("the defaults: this computer's session folder, Claude's transcript, and a codex conversation that cannot be read here", async (t) => {
  const home = os.homedir();
  assert.match(home, /testrun/, "the runner's private home");
  const folder = path.join(home, ".aify", "sessions", "lead");
  const transcripts = path.join(home, ".claude", "projects", claudeProjectSlug("C:/w"));
  t.after(() => { for (const dir of [folder, transcripts]) fs.rmSync(dir, { recursive: true, force: true }); });
  const real = (over = {}) => port({ launchedHere: undefined, answered: undefined, remote: { lastConversation: async () => LAST }, ...over });
  assert.equal((await port({ launchedHere: undefined, remote: { lastConversation: async () => "" } }).start()).started, true, "control: no folder, no capture");
  fs.mkdirSync(folder, { recursive: true });
  assert.match((await port({ launchedHere: undefined, remote: { lastConversation: async () => "" } }).start()).problem, /does not know/);
  fs.mkdirSync(transcripts, { recursive: true });
  const file = path.join(transcripts, `${LAST}.jsonl`);
  fs.writeFileSync(file, `${JSON.stringify({ type: "user", message: { role: "user", content: "<command-name>/clear</command-name>" } })}\n`);
  assert.match((await real().start()).problem, /no model answered/, "a conversation with nothing but /clear is not one to continue");
  fs.appendFileSync(file, `${JSON.stringify({ type: "assistant", timestamp: "2026-12-27T00:00:00Z", message: { role: "assistant", model: "claude-x", content: [] } })}\n`);
  const f = real();
  assert.deepEqual([(await f.start()).started, f.requests[0]?.resumeHandle], [true, LAST]);
  assert.match((await real({ agent: { ...AGENT, harness: "codex" } }).start()).problem, /codex sessions are not read yet/);
});

test("aify-comms' capture: its file by agent, none, and one that is somebody else's", () => {
  const seen = [];
  const read = (body) => (file) => { seen.push(file); if (body === null) throw Object.assign(new Error("none"), { code: "ENOENT" }); return JSON.stringify(body); };
  const env = { TEMP: "/tmp/x" };
  assert.equal(lastConversationHere("a.b c", { env, readFile: read({ sessionId: LAST, agentId: "a.b c" }) }), LAST);
  assert.equal(path.basename(seen[0]), "aify-claude-session-a.b_c.json");
  assert.equal(lastConversationHere("lead", { env, readFile: read(null) }), "");
  assert.throws(() => lastConversationHere("lead", { env, readFile: read({ sessionId: LAST, agentId: "other" }) }), /belongs to other/);
  assert.equal(typeof createCommsPlugin({ endpoint: "http://fixture.invalid" }).capabilities.agents.lastConversation, "function");
});

test("the launcher is told to resume it, and only then", async () => {
  const compose = async (request) => (await composeDefinedLaunch(AGENT, { agentId: "lead", storeId: "s", expectedIncarnation: 1, expectedRevision: 1, ...request }, {
    definitions: { boundReading: async () => ({ agent: AGENT }) }, checkCwd: async () => {}, windows: false, platform: "linux", baseEnv: { PATH: "" },
    resolve: () => ["/bin/claude-aify"], readFile: () => '#!/bin/bash\nHARNESS_WRAPPER_VERSION="1.0"\n' })).args;
  assert.deepEqual((await compose({ resumeHandle: LAST })).slice(-4), ["--aify-agent", "lead", "--resume", LAST]);
  assert.equal((await compose({})).includes("--resume"), false);
});
