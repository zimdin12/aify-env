// How to actually start a launcher, which is not the same as its path.
//
// The launchers are bash scripts with a shebang. On unix the kernel reads that and the path alone is
// enough. On Windows nothing reads it: spawning the script directly fails, and the failure arrives as
// "the agent did not start" with no reason attached to it.
//
// So the interpreter is DERIVED FROM THE FILE. The shebang is the file saying how it wants to be run,
// and the file is already being read for the allowlist, so this costs nothing extra and cannot
// disagree with the bytes that were judged. Deriving it from the extension instead is how a launcher
// gets run by the wrong shell — a `.sh` that asks for `sh` and one that asks for `bash` are not
// interchangeable, and the difference shows up as a syntax error in somebody else's file.

import { accessSync, constants, existsSync } from "node:fs";
import path from "node:path";

const SHEBANG = /^#![ \t]*(\S+)([^\n]*)/;

/**
 * Turn a command into something the operating system can open.
 *
 * `child_process` searches PATH for you. **node-pty does not**: handed `bash` it throws
 * `File not found:` with nothing else in it, and on the daemon that surfaced as a 500 with no clue
 * attached. So an interpreter plan has to end in a real path rather than in something a shell would
 * have found.
 *
 * Returns the input UNCHANGED when it cannot be resolved, rather than null. The caller may still be
 * using child_process, which does its own lookup, and returning nothing would break the path that
 * already worked in order to fix the one that did not.
 */
// POSIX shells that will be handed a WINDOWS path to run. Windows ships its own `bash.exe` in
// System32 -- the WSL launcher -- and that one cannot open C:\dir\launcher: it eats the backslashes
// during quote removal and reports "No such file or directory", exit 127. A host may legitimately have
// both, so the right move is to skip it and keep walking PATH, not to fail.
//
// Found on a live host. The suite could not see it because tests start their daemon from a Git-Bash
// parent, inheriting a PATH where Git bash comes first -- the same code taking the other branch.
const POSIX_SHELLS = new Set(["bash", "sh", "dash", "zsh"]);

// EVERY WSL ENTRY POINT, not just the first one found.
//
// This host has THREE bashes on PATH: Git's, System32's, and an App Execution Alias at
// AppData/Local/Microsoft/WindowsApps. The first version of this skip knew only System32, so a daemon
// whose PATH put WindowsApps first picked the alias -- and a delegated spawn died with
//
//   /bin/bash: C:/Users/user/.local/bin/claude-aify: No such file or directory
//
// on a path that was perfectly correct. Measured directly: that bash answers "no" to
// `test -f C:/Users/.../claude-aify` for a file which is plainly there, because a WSL shell has no C:
// drive at that path.
//
// Matched on the DIRECTORY rather than by asking the shell anything: running a candidate to interview
// it would start WSL, and this function is called on the way to starting an agent.
// WHERE GIT FOR WINDOWS PUTS ITS SHELL, tried only after PATH has failed to yield a usable one.
//
// An operator starting `aify-env` from a plain cmd prompt has a PATH with System32 and WindowsApps and
// no Git. Both bashes there are WSL doorways, both are skipped -- correctly -- and the resolver then
// fell back to the bare name "bash". node-pty needs a real path, so it threw `File not found:` and the
// spawn came back as HTTP 500 "internal error", with nothing naming the actual problem.
//
// Reproduced exactly by starting an environment with a Git-less PATH.
const WINDOWS_SHELL_FALLBACKS = (() => {
  // Built rather than typed: a backslash in a JS string literal is an escape, and writing these by
  // hand produced `Invalid Unicode escape sequence` on the first attempt.
  const B = String.fromCharCode(92);
  const join = (...parts) => parts.join(B);
  return [
    join("C:", "Program Files", "Git", "usr", "bin"),
    join("C:", "Program Files", "Git", "bin"),
    join("C:", "Program Files (x86)", "Git", "usr", "bin"),
    join("C:", "Program Files (x86)", "Git", "bin"),
  ];
})();

const WSL_SHELL_DIRECTORIES = ["/windows/system32/", "/microsoft/windowsapps/"];

function isWslShell(candidate) {
  const lower = String(candidate).toLowerCase().split(String.fromCharCode(92)).join("/");
  return WSL_SHELL_DIRECTORIES.some((directory) => lower.includes(directory));
}

export function resolveExecutable(command, env = {}) {
  const name = String(command ?? "");
  if (name === "" || name.includes("/") || name.includes(String.fromCharCode(92))) return name;

  const win = (env.sep ?? (process.platform === "win32" ? ";" : ":")) === ";";
  const sep = env.sep ?? (win ? ";" : ":");
  const joiner = win ? String.fromCharCode(92) : "/";
  const pathValue = env.pathValue ?? process.env.PATH ?? "";
  const pathExt = env.pathExt ?? (win
    ? ["", ...(process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)]
    : [""]);
  const exists = env.exists ?? ((candidate) => {
    try {
      accessSync(candidate, constants.F_OK);
      return true;
    } catch {
      return false;
    }
  });

  // PATH first, then the well-known places. A shell an operator put on PATH is the one they meant.
  const searchDirs = String(pathValue).split(sep).map((d) => d.trim()).filter(Boolean);
  if (win && POSIX_SHELLS.has(name.toLowerCase())) searchDirs.push(...WINDOWS_SHELL_FALLBACKS);
  for (const dir of searchDirs) {
    const base = dir.endsWith(joiner) ? dir.slice(0, -1) : dir;
    for (const ext of pathExt) {
      const candidate = `${base}${joiner}${name}${ext}`;
      try {
        if (!exists(candidate)) continue;
        // LOOKED AT, then rejected -- the existence check runs first on purpose. A shell skipped
        // without being examined is indistinguishable from one that was never on PATH, and the
        // difference is the whole finding: WSL's bash IS there, and IS wrong for this job.
        if (win && POSIX_SHELLS.has(name.toLowerCase()) && isWslShell(candidate)) continue;
        return candidate;
      } catch {
        // One unreadable directory must not make every later directory unsearchable.
      }
    }
  }
  return name;
}

/**
 * @param {string} fileText   the launcher's contents, already read for the allowlist
 * @param {string} launcherPath
 * @param {string} platform   process.platform
 * @param {string[]} extraArgs  arguments for the launcher itself
 * @returns {{command: string, args: string[]}}
 */
export function interpreterFor(fileText, launcherPath, platform, extraArgs = []) {
  const direct = { command: launcherPath, args: [...extraArgs] };

  // Only Windows needs the help. Everywhere else the kernel already does this, and second-guessing it
  // would break launchers that work today.
  if (platform !== "win32") return direct;

  const match = SHEBANG.exec(String(fileText ?? ""));
  if (!match) return direct;

  const interpreterPath = match[1];
  const shebangArgs = match[2].trim().split(/\s+/).filter(Boolean);

  // `#!/usr/bin/env bash` means bash; env is the lookup, not the program.
  const parts = interpreterPath.split("/").filter(Boolean);
  let program = parts[parts.length - 1];
  let args = shebangArgs;
  if (program === "env" && shebangArgs.length > 0) {
    program = shebangArgs[0];
    args = shebangArgs.slice(1);
  }

  if (!program) return direct;

  // The script path goes AFTER the interpreter's own arguments and BEFORE the launcher's. Order is the
  // whole meaning: `bash --managed script` is a different command from `bash script --managed`, and
  // one of them is not the agent anybody asked for.
  // Resolved, because the plan may be handed to node-pty, which does no PATH lookup of its own.
  // THE PATH LOSES ITS BACKSLASHES ON THE WAY TO A POSIX SHELL, so hand it one that has none.
  //
  // Measured 2026-08-25 by delegating a real spawn. The plan was correct -- bash.EXE with the launcher
  // as an argv element -- and bash reported:
  //
  //   /bin/bash: C:Usersuser.localbinclaude-aify: No such file or directory
  //
  // Every separator gone. Windows builds a command LINE out of argv, and by the time a POSIX shell
  // parses it back a backslash is an escape character. Exit 127, and what an operator sees is "the
  // agent did not start" with a path in the message that looks almost right.
  //
  // Forward slashes rather than quoting: Git Bash opens C:/Users/... perfectly well, and a path with no
  // backslashes cannot be mangled by any layer between here and the shell. Only the LAUNCHER path is
  // converted -- the interpreter is spawned directly and is never parsed by a shell.
  const shellSafeLauncher = String(launcherPath ?? "").split(String.fromCharCode(92)).join("/");
  return { command: resolveExecutable(program), args: [...args, shellSafeLauncher, ...extraArgs] };
}

/**
 * The full path of a bash that can run this stack's scripts whoever starts it, or null when there is none.
 *
 * GIT FOR WINDOWS HAS TWO. `usr/bin/bash.exe` is the one Git Bash itself finds first, and started from cmd.exe it finds
 * none of Git's other programs: "dirname: command not found". `bin/bash.exe` puts them on PATH itself. A cmd.exe or
 * PowerShell window normally has only Git's `cmd` folder on PATH, which holds git.exe and no bash, so git.exe leads
 * there too. Null, never the bare name: on Windows that name starts WSL's.
 *
 * On Windows only PATH, ProgramFiles, ProgramFiles(x86) and LOCALAPPDATA are read from `env`.
 */
export function scriptBash(env = process.env, { platform = process.platform } = {}) {
  if (platform !== "win32") {
    const found = resolveExecutable("bash", { sep: ":", pathValue: env.PATH ?? "" });
    return path.posix.isAbsolute(found) ? found : null;
  }
  // A copy of Windows' environment is an ordinary object, which can hold PATH as `Path`.
  const value = (name) => env[name] ?? env[Object.keys(env).find((key) => key.toUpperCase() === name.toUpperCase())];
  const onPath = String(value("PATH") ?? "").split(";").map((dir) => dir.trim().replace(/^"(.*)"$/, "$1")).filter((dir) => path.win32.isAbsolute(dir));
  const having = (file) => onPath.map((dir) => path.win32.join(dir, file)).filter((each) => existsSync(each) && !isWslShell(each));
  // From `cmd` or `bin` it is one folder up, from `mingw64/bin` and `usr/bin` two. Never one from a bash: that is itself.
  const up = (file, ...ups) => path.win32.join(path.win32.dirname(file), ...ups, "bin", "bash.exe");
  const beside = [...having("git.exe").flatMap((file) => [up(file, ".."), up(file, "..", "..")]), ...having("bash.exe").map((file) => up(file, "..", ".."))];
  const usual = [["ProgramFiles"], ["ProgramFiles(x86)"], ["LOCALAPPDATA", "Programs"]]
    .flatMap(([name, ...under]) => (value(name) ? [path.win32.join(value(name), ...under, "Git", "bin", "bash.exe")] : []));
  return [...beside, ...usual, ...having("bash.exe")].find((file) => existsSync(file)) ?? null;
}
