// The folders a plugin may READ on this host: `watchRoots` in `~/.aify/config.json`.
//
// A GRANT, SO IT FAILS CLOSED. The host settings beside it (lib/host-config.mjs) fail open to their defaults, which
// is right for a transport preference and wrong here: a missing, unreadable or malformed list grants nothing, and an
// invalid entry refuses the whole list rather than granting the rest of it. The default is no roots, never the
// daemon's working directory, which is only where it happened to start.
//
// NO ENVIRONMENT OVERRIDE. A variable a child inherits must not be able to widen what the host lets a service read.
//
// Read on every call, so a grant edited into the file reaches a running plugin without a restart.

import fs from "node:fs";
import path from "node:path";

import { hostConfigPath } from "./host-config.mjs";

/** One spelling per folder: forward slashes, no trailing slash, case-folded where the filesystem folds case. */
function normalizeRoot(value, platform = process.platform) {
  return platform === "win32" ? normalizeWindowsRoot(value) : normalizePosixRoot(value);
}

function normalizeWindowsRoot(value) {
  if (typeof value !== "string" || !value.trim() || !path.win32.isAbsolute(value.trim())) return null;
  let normal = path.win32.normalize(value.trim()).split(String.fromCharCode(92)).join("/");
  if (!/^[a-zA-Z]:\//.test(normal)) return null;  // a drive path, not `/x` or a UNC share
  if (normal.length > 1 && normal.endsWith("/") && !/^[a-zA-Z]:\/$/.test(normal)) normal = normal.slice(0, -1);
  return normal.toLowerCase();
}

/**
 * aify-dashboard's POSIX rule (server/src/locations/normalize.ts normalizePosixPath), so both sides name one folder
 * alike. Only `/` separates: a backslash is part of a name, and case is kept. Refused rather than repaired: edge
 * whitespace, a control character, a leading `//` (implementation-defined), and a `..` above the root, which
 * clamped to `/` would grant the whole filesystem.
 */
function normalizePosixRoot(value) {
  // eslint-disable-next-line no-control-regex
  if (typeof value !== "string" || value !== value.trim() || /[\u0000-\u001f]/.test(value)) return null;
  if (!value.startsWith("/") || value.startsWith("//")) return null;
  const segments = [];
  for (const segment of value.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment !== "..") segments.push(segment);
    else if (segments.pop() === undefined) return null;
  }
  return `/${segments.join("/")}`;
}

/**
 * The granted roots from the config file's text. PURE.
 *
 * @returns {{roots: string[], problem: string}} `problem` is "" unless the file or the list is malformed: no list is no grant, not a fault
 */
export function watchRootsFrom(text, platform = process.platform) {
  if (typeof text !== "string" || !text.trim()) return { roots: [], problem: "" };
  let parsed;
  try { parsed = JSON.parse(text); } catch { return { roots: [], problem: "~/.aify/config.json is not JSON" }; }
  // A config that is a list, null or a bare value holds no settings at all, which is a fault, not "no list".
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { roots: [], problem: "~/.aify/config.json is not an object" };
  const list = parsed.watchRoots;
  if (list === undefined) return { roots: [], problem: "" };
  if (!Array.isArray(list)) return { roots: [], problem: "watchRoots is not a list" };
  const roots = [];
  for (const entry of list) {
    const root = normalizeRoot(entry, platform);
    if (!root) return { roots: [], problem: `watchRoots entry ${JSON.stringify(entry)} is not an absolute path; nothing is granted` };
    if (!roots.includes(root)) roots.push(root);
  }
  return { roots, problem: "" };
}

/** Whether `candidate` is one of `roots` or inside one, by whole path segments: `c:/docker` holds `c:/docker/x`, never `c:/dockerx`. */
export function withinWatchRoots(candidate, roots, platform = process.platform) {
  const target = normalizeRoot(candidate, platform);
  if (!target) return false;
  return roots.some((root) => target === root || target.startsWith(root.endsWith("/") ? root : `${root}/`));
}

/**
 * Everything granted: each VALID agent definition's workspace, plus the explicit list. PURE.
 *
 * A defined agent's workspace is a folder the operator already chose for it, and definitions are operator-protected,
 * so where an agent works is where its project is read (the operator, 2026-10-02). An invalid definition grants
 * nothing; a workspace that is not an absolute path is skipped and named. The explicit list keeps its own rule (one
 * invalid entry voids the list) without voiding the workspaces. `problems` lists what granted nothing, beside
 * whatever did. No agent and no list is not a problem but a new PC: a plugin that is asked to read a folder there
 * names that folder itself.
 *
 * @param {{roots: string[], problem: string}} listed  watchRootsFrom's answer
 * @param {Array<{id: string, problems: string[], agent?: {workspace?: string}}>|null} readings  null = unreadable
 * @param {string} [platform]
 * @param {string[]} [unreadable]  ids of definitions the store found and could not read: they grant nothing, and say so
 * @returns {{roots: string[], problems: string[]}}
 */
export function grantedRoots(listed, readings, platform = process.platform, unreadable = []) {
  const roots = [...listed.roots];
  const problems = listed.problem ? [listed.problem] : [];
  if (readings === null) problems.push("agent definitions are unreadable, so no workspace is granted");
  for (const id of unreadable) problems.push(`agent ${id}: its definition is unreadable, so its workspace is not granted`);
  for (const reading of readings ?? []) {
    if (reading.problems?.length || !reading.agent) continue;
    const root = normalizeRoot(reading.agent.workspace, platform);
    if (!root) { problems.push(`agent ${reading.id}: workspace ${JSON.stringify(reading.agent.workspace ?? "")} is not an absolute path`); continue; }
    if (!roots.includes(root)) roots.push(root);
  }
  return { roots, problems };
}

/** The whole grant, read now: the config file and the definition store. Never throws. */
export async function readGrantedRoots({ definitions = null, ...options } = {}) {
  let readings = null;
  let unreadable = [];
  try {
    const listing = definitions ? await definitions.list() : { definitions: [] };
    readings = listing.definitions;
    // The store lists what it found and could not read beside what it read (lib/agent-definitions.mjs #view). Dropped,
    // a definition the operator wrote granted nothing and said nothing (review of 1d30a1f, B2).
    unreadable = Array.isArray(listing.unreadable) ? listing.unreadable : [];
  } catch {
    readings = null;
  }
  return grantedRoots(readWatchRoots(options), readings, options.platform, unreadable);
}

/**
 * Read from disk. Never throws. A missing file is no list; a file that exists but cannot be read grants nothing AND
 * says so, because "unreadable" is not "absent": read as absent, the operator's list was dropped without a word
 * while the workspaces were still granted (review of 1d30a1f).
 */
export function readWatchRoots({ home, env = process.env, readFile = fs.readFileSync, platform = process.platform } = {}) {
  let text;
  try {
    text = readFile(hostConfigPath(home ?? (env.USERPROFILE || env.HOME || "")), "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return { roots: [], problem: "" };
    return { roots: [], problem: `~/.aify/config.json is unreadable (${error?.code || "error"}), so watchRoots grants nothing` };
  }
  return watchRootsFrom(text, platform);
}
