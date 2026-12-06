// The install chain's ports on a real host (lib/install-chain.mjs holds the order and the rules).
//
// NOTHING HERE STARTS aify-env. The chain installs packages, runs installers and aify-wrapper's connect; the host
// tier starts only when the operator starts it. A bare `aify-env` supersedes the running one and reaps its workers.
//
// A SERVICE'S CODE RUNS ONLY FROM AN APPROVED TUPLE. Before a service's installer is fetched and run, its spec is read
// with no key (aify-wrapper's fetchSpec: no redirect followed), judged for the selected name and origin, and its
// file-set artifact's tuple must be in aify-wrapper's catalogue or approved by `--approve` (S1, "Approval"). The
// checkout is made at the artifact's exact revision and read back before anything in it runs.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { CHAIN_MARK } from "./install-chain.mjs";
import { skillDirectory } from "./install-skills.mjs";
import { pinnedWrapperSource } from "./wrapper-pin.mjs";

const REVISION = /^[0-9a-f]{40}$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SKILLS_HANDOFF_HEADER = "# aify-env-skills-handoff-v1:";
const recordObject = value => value !== null && typeof value === "object" && !Array.isArray(value);

/** Read the opt-in from the exact shell installer the chain selected, without running it. */
export function installerSkillHandoff(file) {
  let script;
  try {
    if (!fs.statSync(file).isFile()) return { problem: "the selected installer is not a regular file" };
    script = fs.readFileSync(file, "utf8");
  } catch {
    return { problem: "the selected installer could not be read" };
  }
  const lines = script.split(/\r?\n/).filter(line => line.startsWith(SKILLS_HANDOFF_HEADER));
  if (lines.length === 0) return null;
  const artifact = /^ ([a-z0-9][a-z0-9-]*)$/.exec(lines[0].slice(SKILLS_HANDOFF_HEADER.length))?.[1];
  return lines.length === 1 && artifact ? { artifact } : { problem: "invalid skills handoff declaration" };
}

/** npm's installed package root, shared by chain and credential registration; failure is not a guessed path. */
export function globalNpmRoot({ run = spawnSync, platform = process.platform, env = process.env } = {}) {
  const result = run("npm", ["root", "-g"], { encoding: "utf8", shell: platform === "win32", timeout: 60_000, env });
  return result.status === 0 ? String(result.stdout || "").trim() : "";
}

/** The registry this chain publishes into: $AIFY_SERVICE_REGISTRY, else ~/.aify/services.json. */
export function registryPath(env, home) {
  return env.AIFY_SERVICE_REGISTRY || path.join(home, ".aify", "services.json");
}

/**
 * The installer of `name`'s approved git file-set artifact, checked out at its revision; null when the service has
 * none (a package artifact is installed by connect itself); `{problem}` when it may not run.
 *
 * @param {object} p
 * @param {(endpoint: string) => Promise<object>} p.fetchSpec  aify-wrapper's unauthenticated, no-redirect fetch
 * @param {Function} p.validateSpec  aify-wrapper's judge for a selected name and origin
 * @param {Function} p.tupleDigest   aify-wrapper's tuple digest
 * @param {string[]} p.catalogue     digests aify-wrapper approves without asking
 * @param {string[]} p.approve       digests the operator approved on this run
 * @param {(repo: string, revision: string, dir: string) => {ok: boolean, head?: string, problem?: string}} p.checkout
 * @param {string} p.sources         where checkouts are kept (one directory per service and revision)
 */
export async function approvedInstaller(name, endpoint, p) {
  let spec;
  try {
    spec = await p.fetchSpec(endpoint);
  } catch (error) {
    return { problem: `its spec could not be read: ${error.message}` };
  }
  const judged = p.validateSpec(spec, { name, endpoint });
  if (!judged.ok) return { problem: `its spec is refused: ${judged.errors.join("; ")}` };
  const sets = (spec.artifacts ?? []).filter((a) => a.kind === "file-set" && a.source?.git);
  if (!sets.length) return null;
  if (sets.length > 1) return { problem: "it serves more than one git file-set; the chain acquires one" };
  const artifact = sets[0];
  const { repo, revision } = artifact.source.git;
  if (!REPO.test(String(repo)) || !REVISION.test(String(revision))) return { problem: `artifact ${artifact.id} names no exact repo and 40-hex revision` };
  const digest = p.tupleDigest(artifact);
  if (!p.catalogue.includes(digest) && !p.approve.includes(digest)) {
    return { problem: `artifact ${artifact.id} (${repo}@${revision}) is not approved; to approve exactly this tuple, rerun with --approve ${digest}` };
  }
  const dir = path.join(p.sources, name, revision);
  const out = p.checkout(repo, revision, dir);
  if (!out.ok) return { problem: `checking out ${repo}@${revision} failed: ${out.problem}` };
  if (out.head !== revision) return { problem: `the checkout of ${repo} is at ${out.head}, not ${revision}` };
  const installer = path.join(dir, "install.sh");
  if (!fs.existsSync(installer)) return { problem: `${repo}@${revision} has no install.sh` };
  return { path: installer };
}

/**
 * The artifacts of `name`'s spec that neither aify-wrapper's catalogue nor this run's approvals cover, as
 * `{id, source, digest}`; the digest is aify-wrapper's own tuple digest, the one connect checks. A spec that cannot be
 * read or is refused yields none: acquire and connect refuse it themselves, with the reason.
 */
export async function unapprovedArtifacts(name, endpoint, p) {
  let spec;
  try { spec = await p.fetchSpec(endpoint); } catch { return []; }
  if (!p.validateSpec(spec, { name, endpoint }).ok) return [];
  return (spec.artifacts ?? []).filter((a) => a.source?.pending === undefined).map((a) => {
    const git = a.source?.git;
    return { id: a.id, source: git ? `${git.repo}@${git.revision}` : String(a.source?.package ?? a.id), digest: p.tupleDigest(a) };
  }).filter((a) => !p.catalogue.includes(a.digest) && !p.approve.includes(a.digest));
}

/** A git checkout of `repo` at exactly `revision` in `dir`, read back. `base` is where repos live (GitHub by default). */
export function gitCheckout(repo, revision, dir, { base = "https://github.com/", run = spawnSync, env, exact = false } = {}) {
  const url = `${base}${repo}${base.startsWith("http") ? ".git" : ""}`;
  const gitEnv = exact ? envWithout(env ?? process.env, ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_QUARANTINE_PATH"]) : undefined;
  const git = (args, cwd) => run("git", exact ? ["-c", "core.autocrlf=false", ...args] : args,
    { cwd, encoding: "utf8", ...(exact ? { env: gitEnv } : { timeout: 300_000 }) });
  if (exact) {
    // Bootstrap owns this new directory. Fetch only the pinned object; there is no branch fallback or retry.
    fs.mkdirSync(dir);
    const initialized = git(["init", "--quiet"], dir);
    if (initialized.status !== 0) return { ok: false, problem: (initialized.stderr || initialized.error?.message || "git init failed").trim() };
    const fetched = git(["fetch", "--quiet", "--no-tags", "--depth=1", "--", url, revision], dir);
    if (fetched.status !== 0) return { ok: false, problem: (fetched.stderr || fetched.error?.message || "git fetch failed").trim() };
  } else if (!fs.existsSync(path.join(dir, ".git"))) {
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    const clone = git(["clone", "--quiet", "--no-checkout", url, dir]);
    if (clone.status !== 0) return { ok: false, problem: (clone.stderr || clone.error?.message || "git clone failed").trim() };
  }
  const checkout = git(["-c", "advice.detachedHead=false", "checkout", "--quiet", "--force", "--detach", revision], dir);
  if (checkout.status !== 0) {
    if (exact) return { ok: false, problem: (checkout.stderr || checkout.error?.message || "git checkout failed").trim() };
    git(["fetch", "--quiet", "origin", revision], dir);
    const again = git(["-c", "advice.detachedHead=false", "checkout", "--quiet", "--force", "--detach", revision], dir);
    if (again.status !== 0) return { ok: false, problem: (again.stderr || "git checkout failed").trim() };
  }
  const head = git(["rev-parse", "HEAD"], dir);
  return { ok: head.status === 0, head: String(head.stdout ?? "").trim(), problem: head.stderr };
}

/**
 * Skills or the legacy `<service>-assets` bin in the package connect installed at its exact revision. A service
 * with a file-set installer asks for skills only, checking just the artifacts this connect actually accepted.
 * The package is the one npm lists at depth 0 in the artifact's prefix; its hoisted dependencies are not candidates.
 */
export async function packageAssets(name, endpoint, {
  fetchSpec, validateSpec, packageRoot, execPath = process.execPath, npmLs, installedCommit, binFiles,
  tupleDigest, catalogue = [], approve = [], accepted = {}, skillsOnly = false, requiredSkillArtifact,
}) {
  let spec;
  try {
    spec = await fetchSpec(endpoint);
  } catch (error) {
    return { problem: `its spec could not be read: ${error.message}` };
  }
  const judged = validateSpec(spec, { name, endpoint });
  if (!judged.ok) return { problem: `its spec is refused: ${judged.errors.join("; ")}` };
  const entry = `${name}-assets`;
  for (const artifact of spec.artifacts ?? []) {
    if (requiredSkillArtifact && artifact.id !== requiredSkillArtifact) continue;
    if (artifact.kind !== "package" || !artifact.source?.git || (skillsOnly && !Object.hasOwn(accepted, artifact.id))) continue;
    const revision = String(artifact.source.git.revision);
    const prefix = path.join(packageRoot, name, String(artifact.id), revision);
    if (!fs.existsSync(path.join(prefix, "node_modules"))) return { problem: `${artifact.id} is not installed under ${prefix}` };
    let installed;
    try {
      installed = installedCommit(npmLs(prefix));
    } catch (error) {
      return { problem: `${artifact.id}: npm could not list ${prefix}: ${error.message}` };
    }
    if (installed.problem) return { problem: `${artifact.id}: ${installed.problem}` };
    if (installed.commit !== revision) return { problem: `${artifact.id}: npm reports ${installed.commit}, not the spec's revision ${revision}` };
    const dir = path.join(prefix, "node_modules", installed.name);
    const manifest = path.join(dir, "package.json");
    let pkg;
    try {
      if (!fs.lstatSync(manifest).isFile()) return { problem: `${artifact.id}: package.json is not a regular file` };
      pkg = JSON.parse(fs.readFileSync(manifest, "utf8"));
    } catch (error) {
      return { problem: `${artifact.id}: package.json could not be read (${error.code ?? error.name})` };
    }
    if (!pkg || typeof pkg !== "object" || Array.isArray(pkg)) return { problem: `${artifact.id}: package.json is not an object` };
    const declared = Object.hasOwn(pkg, "aifySkills");
    const legacy = pkg.bin && typeof pkg.bin === "object" && entry in pkg.bin;
    if (!declared && (skillsOnly || !legacy)) continue; // never select a second executable assets owner
    // BOUND TO WHAT CONNECT ACCEPTED IN THIS RUN. The spec is read again here, so the package must be one this run
    // approves now (the catalogue, or --approve), and the very directory connect reported installing it at in this run
    // (`accepted`, from connect's own report). Registry text is not evidence: a row's name can spell any directory, and
    // rows from earlier connects are kept.
    const digest = tupleDigest(artifact);
    if (!catalogue.includes(digest) && !approve.includes(digest)) return { problem: `${artifact.id} (${artifact.source.git.repo}) is not approved for this run` };
    if (accepted?.[artifact.id] !== dir.split(path.sep).join("/")) {
      return { problem: `${artifact.id}: ${dir} is not the package connect installed in this run for ${name}` };
    }
    if (declared) {
      const directory = skillDirectory(pkg.aifySkills);
      if (!directory) return { problem: `${artifact.id}: aifySkills needs one portable package-relative directory` };
      if (legacy) return { problem: `${artifact.id}: declares both a skill tree and an assets bin` };
      if (pkg.name !== installed.name || !REVISION.test(revision) || !REPO.test(String(artifact.source.git.repo))) {
        return { problem: `${artifact.id}: the declared skill package does not match its accepted identity` };
      }
      return { skills: { service: name, packageDir: dir, directory, source: { artifact: artifact.id, revision, approval: digest } } };
    }
    const { files, problems } = binFiles(pkg, [entry]);
    if (problems.length) return { problem: problems.join("; ") };
    const file = path.join(dir, files[entry]);
    if (!fs.existsSync(file)) return { problem: `${entry}'s bin ${files[entry]} is not on disk in ${installed.name}` };
    return { command: execPath, args: [file] };
  }
  return null;
}

/** The key variables the named services declare (`keyEnv`) in the registry connect wrote. Throws on a registry it cannot parse. */
export function registryKeyEnv(registry, names) {
  let document;
  try { document = JSON.parse(fs.readFileSync(registry, "utf8")); }
  catch { throw new Error("the registry is unreadable or invalid"); }
  if (document?.version !== 1 || !recordObject(document.services)) throw new Error("the registry has no version 1 services object");
  return names.flatMap(name => {
    const entry = Object.hasOwn(document.services, name) ? document.services[name] : null;
    if (!recordObject(entry)) throw new Error(`the registry has no connected entry for ${name}`);
    const variables = entry.keyEnv;
    if (variables === undefined) return [];
    if (!Array.isArray(variables) || !variables.every(variable => typeof variable === "string" && variable.trim())) {
      throw new Error(`the registry has an invalid keyEnv for ${name}`);
    }
    return variables.map(variable => variable.trim());
  });
}

/** `env` without the named variables, matched whatever their case, as Windows reads names. */
export function envWithout(env, names) {
  const drop = new Set(names.map((name) => name.toUpperCase()));
  return Object.fromEntries(Object.entries(env).filter(([key]) => !drop.has(key.toUpperCase())));
}

// Only the matching committed receipt proves whether an explicit drop was applied or was a no-op.
function committedDrop(record, { name, requested }) {
  const drop = record?.drop;
  if (record?.service !== name || record.result !== "committed" || !recordObject(drop)) return null;
  const { requested: echoed, removed, retiredKeyEnv } = drop;
  if (!Array.isArray(echoed) || echoed.length !== requested.length || !requested.every((field, at) => echoed[at] === field)
      || !Array.isArray(removed) || new Set(removed).size !== removed.length || !removed.every(field => requested.includes(field))
      || !Array.isArray(retiredKeyEnv) || !retiredKeyEnv.every(name => typeof name === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
      || (retiredKeyEnv.length > 0 && !removed.includes("keyEnv"))) return null;
  return { requested: echoed, removed, retiredKeyEnv };
}

/**
 * Run aify-wrapper's connect and read what it installed THIS run from its own record (`--report-file`, a fresh file in a
 * private directory removed afterwards), by artifact id. The record is data built from connect's report object; its
 * printed report is prose a spec can shape, so nothing here reads it. No record, or an unreadable one, is nothing
 * installed: assets then refuse rather than guess (packageAssets).
 */
export function connectRecorded(command, args, { env, run = spawnSync, input, drop } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aify-env-connect-"));
  try {
    const file = path.join(dir, "record.json");
    const status = runMarked(command, [...args, "--report-file", file], { env, run, input });
    let record = null;
    try {
      record = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      record = null;
    }
    const installed = {};
    for (const row of Array.isArray(record?.installed) ? record.installed : []) {
      // defineProperty, not assignment: a legal id such as `__proto__` must be this run's own key, not a prototype write.
      if (row && typeof row.id === "string" && typeof row.at === "string") {
        Object.defineProperty(installed, row.id, { value: row.at, enumerable: true, writable: true, configurable: true });
      }
    }
    const pending = (Array.isArray(record?.pending) ? record.pending : []).filter(row => row && typeof row.name === "string" && typeof row.reason === "string");
    return { status, installed, pending, ...(drop ? { drop: status === 0 ? committedDrop(record, drop) : null } : {}) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Run a child with the chain's mark, so it can never hand back to the chain. Resolves to its exit status. `quiet`: it
 * may not ask, so stdin is closed and the installers' no-prompt contract (AIFY_NO_PROMPT=1) is set.
 */
export function runMarked(command, args, { env, run = spawnSync, input, quiet = false } = {}) {
  const stdin = quiet ? "ignore" : input === undefined ? "inherit" : "pipe";
  const result = run(command, args, { stdio: [stdin, "inherit", "inherit"], input: quiet ? undefined : input, env: { ...env, ...(quiet ? { AIFY_NO_PROMPT: "1" } : {}), [CHAIN_MARK]: "1" } });
  return result.status ?? 1;
}

/**
 * aify-wrapper's modules from its global install, loaded by path (never from this package); `{problem}` naming the
 * first one an installed or linked wrapper lacks, with what to do. A developer's link is never replaced here.
 */
export async function wrapperModules(wrapperRoot, { requireDrop = false } = {}) {
  const update = `update it with npm install -g ${pinnedWrapperSource()}, or git pull in a linked checkout`;
  const out = {};
  for (const [rel, names] of Object.entries(WRAPPER_INTERFACE)) {
    let mod;
    try {
      mod = await import(pathToFileURL(path.join(wrapperRoot, rel)).href);
    } catch (error) {
      return { problem: `the installed aify-wrapper at ${wrapperRoot} lacks ${rel} (${error.code ?? error.message}); ${update}` };
    }
    for (const name of names) {
      if (typeof mod[name] !== "function") return { problem: `the installed aify-wrapper at ${wrapperRoot}: ${rel} does not export ${name}; ${update}` };
      out[name] = mod[name];
    }
  }
  if (!Array.isArray(out.connectRecord({}).pending)) return { problem: `the installed aify-wrapper at ${wrapperRoot}: its record omits pending entries; ${update}` };
  // The chain reads what connect installed from connect's own record, so its connect must accept --report-file.
  let connectArgs;
  try {
    connectArgs = await import(pathToFileURL(path.join(wrapperRoot, "lib", "connect-args.mjs")).href);
  } catch (error) {
    return { problem: `the installed aify-wrapper at ${wrapperRoot} lacks lib/connect-args.mjs (${error.code ?? error.message}); ${update}` };
  }
  if (typeof connectArgs.parseConnectArgs !== "function" || connectArgs.parseConnectArgs(["svc", "http://x.invalid", "--report-file", "r.json"])?.problem !== "") {
    return { problem: `the installed aify-wrapper at ${wrapperRoot}: its connect does not accept --report-file, which the chain reads what connect installed from; ${update}` };
  }
  if (requireDrop) {
    const request = { name: "fixture", requested: ["keyEnv"] };
    const argv = connectArgs.parseConnectArgs([request.name, "http://x.invalid", "--drop", ...request.requested]);
    const projected = out.connectRecord({ service: request.name, result: "committed",
      drop: { requested: request.requested, removed: request.requested, retiredKeyEnv: ["FIXTURE_KEY"] } });
    if (argv?.problem !== "" || argv.drop?.length !== 1 || argv.drop[0] !== "keyEnv"
        || !committedDrop(projected, request)?.retiredKeyEnv.includes("FIXTURE_KEY")) {
      return { problem: `the installed aify-wrapper at ${wrapperRoot} cannot receipt an explicit keyEnv drop; ${update}` };
    }
  }
  let catalogue;
  try {
    catalogue = JSON.parse(fs.readFileSync(path.join(wrapperRoot, "lib", "artifact-catalogue.json"), "utf8")).approved;
  } catch (error) {
    return { problem: `the installed aify-wrapper at ${wrapperRoot} lacks lib/artifact-catalogue.json (${error.code ?? error.message}); ${update}` };
  }
  if (!Array.isArray(catalogue) || !catalogue.every((d) => typeof d === "string")) {
    return { problem: `the installed aify-wrapper at ${wrapperRoot}: lib/artifact-catalogue.json holds no approved list; ${update}` };
  }
  return { ...out, catalogue };
}

/** Every aify-wrapper function the chain calls, by module: the interface a usable wrapper has, checked by name. */
const WRAPPER_INTERFACE = {
  "lib/connect-http.mjs": ["fetchSpec"],
  "lib/connect-report.mjs": ["connectRecord"],
  "lib/service-spec.mjs": ["validateSpec", "tupleDigest"],
  "lib/path-lookup.mjs": ["resolveOnPath"],
  "lib/channel-install.mjs": ["channelPolicyReadiness"],
  "lib/package-install.mjs": ["installedCommit", "binFiles", "npmTool", "npmCliBeside"],
};
