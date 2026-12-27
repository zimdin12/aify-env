// The last conversation aify-comms' own hook saw an agent in on this computer, for a start made while the service is away.
//
// THE FILE IS AIFY-COMMS': its Claude hook writes `aify-claude-session-<agent>.json` at every session start and prompt
// (mcp/stdio/claude-session-store.js), in the same temporary folder this process and its agents share. Only Claude has
// one. The id is a claim: whether a model answered in that conversation is asked by the caller (local-agent-starts.mjs).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const fileOf = (agentId, env) => path.join(env.TEMP || env.TMP || os.tmpdir(),
  `aify-claude-session-${String(agentId).replace(/[^a-zA-Z0-9._-]/g, "_")}.json`);

/** The session id, or "" when nothing was captured for this agent. A capture that cannot be read or names another agent throws. */
export function lastConversationHere(agentId, { env = process.env, readFile = fs.readFileSync } = {}) {
  let text;
  try { text = readFile(fileOf(agentId, env), "utf8"); } catch (error) {
    if (error.code === "ENOENT") return "";
    throw error;
  }
  const { sessionId, agentId: whose } = JSON.parse(text);
  if (whose !== agentId) throw new Error(`the capture belongs to ${whose}`);
  return String(sessionId || "").trim();
}
