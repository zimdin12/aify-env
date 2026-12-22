#!/usr/bin/env node
// `aify-env install`: the guided-install chain (lib/install-chain.mjs holds its order and rules). This file supplies the
// host -- argv, stdin, npm, git, aify-wrapper's connect and installer -- and starts nothing: the host tier starts only
// when the operator starts `aify-env`.
//
//   aify-env install --connect aify-comms=http://host:8800 --client claude --secret aify-comms.credentialRef=<file>
//
// With --packages-only it installs aify-env and aify-wrapper and stops there (lib/stack-install.mjs).
//
// Exit codes: 0 complete, 79 complete except that PATH does not find the commands yet, 78 refused or incomplete (each
// problem and pending client is named). Set as exitCode, never by
// process.exit(): the dispatcher (bin/aify-env.mjs) flushes stdout before it exits, and a pipe would lose the report.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { ReadStream } from "node:tty";

import { InstallChain } from "../lib/install-chain.mjs";
import { USAGE, parseChainArgs } from "../lib/install-chain-args.mjs";
import { SkillPlacer } from "../lib/install-skills.mjs";
import { resolveSkillRoot, spawnRun } from "../lib/skill-roots.mjs";
import { scriptBash } from "../lib/interpreter.mjs";
import { pinnedWrapperPayload, wrapperInstallSource } from "../lib/wrapper-pin.mjs";
import { StackInstall } from "../lib/stack-install.mjs";
import { moveLaunchers } from "../lib/stack-launchers.mjs";
import { pathProblem } from "../lib/stack-path.mjs";
import { readStackRecord } from "../lib/stack-record.mjs";
import { approvedInstaller, connectRecorded, envWithout, gitCheckout, installerSkillHandoff, packageAssets, registryKeyEnv, registryPath, runMarked, unapprovedArtifacts, wrapperModules } from "../lib/install-chain-host.mjs";

const args = process.argv.slice(2);
const checkOnly = args[0] === "--check-guided-install-args";
if (args.length === 1 && ["--supports-skills-handoff-v1", "--supports-guided-drop-v1", "--supports-stack-install-v1"].includes(args[0])) {
  process.exitCode = 0;
} else if (args.length === 1 && args[0] === "--is-linked-checkout") {
  process.exitCode = new StackInstall().linked ? 0 : 1; // install.sh asks: a linked checkout needs its own dependencies
} else {
  const plan = parseChainArgs(checkOnly ? args.slice(1) : args);
  if (plan.problem) process.stderr.write(`aify-env install: ${plan.problem}\n${USAGE}\n`);
  process.exitCode = plan.problem ? 78 : checkOnly ? 0 : await runChain(plan);
}

/** The chain on this host; resolves to its exit status. */
async function runChain(plan) {
  const env = process.env;
  const home = os.homedir();
  const registry = registryPath(env, home);
  const windows = process.platform === "win32";
  const bash = scriptBash(env);
  const say = (line) => process.stdout.write(`[aify-env] ${line}\n`);
  const stdinKey = plan.secretStdin ? fs.readFileSync(0, "utf8") : undefined;

  const wrapperSource = wrapperInstallSource(env);
  const skillPlacer = new SkillPlacer({ home });
  let envRoot, wrapperRoot, wrapper;

  const io = {
    env,
    say,
    ask: async (question) => {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try { return await rl.question(question); } finally { rl.close(); }
    },
    // The terminal itself, never stdin: stdin may carry the service key. Null when there is none to ask through.
    askTerminal: (question) => askTerminal(question, { windows }),
    unapproved: (name, url, approve) => unapprovedArtifacts(name, url, { ...wrapper, approve }),
    windows,
    root: process.geteuid?.() === 0,
    policyReadiness: clients => wrapper.channelPolicyReadiness({ clients, env }),
    // Its last line tells the reader to run the installer again as another user, which is wrong for root.
    preparePolicy: ({ file, args, elevate }) => spawnSync(elevate ? "sudo" : file,
      elevate ? [file, ...args] : args, { env, stdio: ["inherit", elevate ? "inherit" : "ignore", "inherit"] }).status,
    ensurePackages: async () => {
      const { link, linkWrapper, takeOver } = plan;
      const digest = env.AIFY_INSTALL_WRAPPER_SOURCE ? null : pinnedWrapperPayload();
      try { ({ envRoot, wrapperRoot } = await new StackInstall({ env, home, say }).install({ wrapper: { source: wrapperSource, digest }, link, linkWrapper, takeOver })); }
      catch (error) { return { problem: error.message }; }
      if (plan.packagesOnly) return true;
      wrapper = await wrapperModules(wrapperRoot, { requireDrop: plan.drops.length > 0 });
      return wrapper.problem ? wrapper : true;
    },
    moveLaunchers: () => moveLaunchers({ wrapperRoot, registry, dest: path.join(home, ".local", "bin"), env }),
    pathProblem: () => {
      const { commands, commandsDir } = readStackRecord({ env, home });
      return pathProblem({ commands: Object.keys(commands), commandsDir, env });
    },
    approvedInstaller: (name, url, approve) => approvedInstaller(name, url, {
      ...wrapper, approve,
      checkout: (repo, revision, dir) => gitCheckout(repo, revision, dir, { base: env.AIFY_INSTALL_GIT_BASE || undefined }),
      sources: path.join(path.dirname(registry), "sources"),
    }),
    installerSkillHandoff,
    // An install.sh runs under bash; a package's assets entry is `{command, args}`.
    runInstaller: (installer, args, { without = [], quiet = false } = {}) => (typeof installer === "string"
      ? runMarked(bash, [installer, ...args], { env: envWithout(env, without), quiet })
      : runMarked(installer.command, [...installer.args, ...args], { env: envWithout(env, without), quiet })),
    keyEnv: async (names) => registryKeyEnv(registry, names),
    placeSkills: async (assets, client, { without }) => {
      const probeEnv = envWithout(env, without);
      // Placement is user-wide. The checkout that launched the installer must not add project search roots.
      const roots = await resolveSkillRoot(client, { home, env: probeEnv, windows, cwd: home,
        find: windows ? undefined : name => wrapper.resolveOnPath(name, { env: probeEnv }).found ?? "",
        run: spawnRun,
      });
      if (roots.problem) throw new Error(roots.problem);
      skillPlacer.place(assets, client, roots);
    },
    packageAssets: (name, url, approve, accepted, options) => packageAssets(name, url, {
      ...wrapper, ...options, approve, accepted, packageRoot: path.join(home, ".aify", "packages"),
      npmLs: (prefix) => JSON.parse(wrapper.npmTool(wrapper.npmCliBeside(process.execPath), env, Error)(["ls", "--prefix", prefix, "--json", "--long", "--depth=0"]) || "{}"),
    }),
    connect: ({ name, url, keys, stdin, approve, noPrompt, drop }) => {
      const args = [path.join(wrapperRoot, "bin", "aify-wrapper-connect.mjs"), name, url, "--registry", registry,
        "--aify-env", path.join(envRoot, "bin", "aify-env.mjs")];
      for (const key of keys) args.push(...(key.field === "credentialRef" ? ["--key-file", key.file] : ["--secret-file", `${key.field}=${key.file}`]));
      if (stdin?.field === "credentialRef") args.push("--key-stdin");
      for (const digest of approve) args.push("--approve", digest);
      for (const field of drop ?? []) args.push("--drop", field);
      if (noPrompt) args.push("--no-prompt");
      // Only a service's key comes on stdin (parseChainArgs refuses any other field), so nothing is written to a file.
      return connectRecorded(process.execPath, args, { env, input: stdin ? stdinKey : undefined,
        drop: drop && { name, requested: drop } });
    },
    render: async (client, coordinator, { without }) => {
      let owner;
      if (coordinator) {
        owner = ["--service", coordinator.name, "--endpoint", coordinator.url];
      } else {
        const dest = path.join(home, ".local", "bin");
        // Connect already refreshes eligible render records. Never replace an existing launcher's mode.
        try {
          if (fs.lstatSync(path.join(dest, `${client}-aify`), { throwIfNoEntry: false })) return "preserved";
          if (!(await registryOnlyContent(wrapperRoot, registry))) return "no-content";
        } catch (error) {
          say(`render: cannot decide ${client}-aify (${error.code || error.message})`);
          return 78;
        }
        owner = ["--no-own-service", "--dest", dest];
      }
      return runMarked(bash, [path.join(wrapperRoot, "install.sh"), "--client", client, ...owner, "--registry", registry], { env: envWithout(env, without) });
    },
    registryHash: () => {
      try { return createHash("sha256").update(fs.readFileSync(registry)).digest("hex"); } catch { return "absent"; }
    },
    cliPresent: (client) => wrapper.resolveOnPath(client, { env }).ok === true,
  };
  const { exit } = await new InstallChain(plan, io).run();
  return exit;
}

/** Ask the pinned renderer's readers what an ownerless Claude launcher would receive. */
async function registryOnlyContent(root, file) {
  const load = name => import(pathToFileURL(path.join(root, "lib", name)).href);
  const { parseRegistry, sessionMcpEntriesFor } = await load("registry.mjs");
  const parsed = parseRegistry(fs.readFileSync(file, "utf8"));
  if (!parsed.ok) throw new Error("the committed registry is not usable");
  const registry = parsed.registry;
  if (Object.values(registry.services).some(service => service.channel)) {
    const { selectDeclaredChannel } = await load("channel-selection.mjs");
    const channel = selectDeclaredChannel(registry, "");
    // A refused declaration is not an empty registry, even when separate tools are present.
    if (channel.state !== "declared") throw new Error(channel.problem || "launcher channel selection was not established");
    return true;
  }
  const { sessionHttpServices } = await load("session-http.mjs");
  return sessionMcpEntriesFor(registry).length > 0 || sessionHttpServices(registry).length > 0;
}

/** One answer read from the controlling terminal, or null when this process has none (a pipe, a service, mintty). */
async function askTerminal(question, { windows }) {
  if (!process.stdout.isTTY) return null;
  let input, output;
  try {
    input = new ReadStream(fs.openSync(windows ? "\\\\.\\CONIN$" : "/dev/tty", "r"));
    output = fs.createWriteStream(null, { fd: fs.openSync(windows ? "\\\\.\\CONOUT$" : "/dev/tty", "w") });
  } catch {
    input?.destroy();
    return null;
  }
  const rl = createInterface({ input, output });
  try { return await rl.question(question); } finally { rl.close(); input.destroy(); output.destroy(); }
}
