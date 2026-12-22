// The stack's command files and the paths file they read (docs/STACK-INSTALL-v1.md).
//
// A COMMAND'S BYTES NEVER CHANGE: cmd.exe reads a `.cmd` again when the program it started ends, and one that was
// replaced meanwhile goes on in the middle of the new text. So a command knows only its own name and kind of program;
// where Node and its script are is in `aify-commands.paths` beside it, and an update replaces that file.

import path from 'node:path';

export const PATHS_FILE = 'aify-commands.paths';

const CMD = `@echo off
setlocal DisableDelayedExpansion
if not exist "%~dp0${PATHS_FILE}" goto :missing
for /f "usebackq tokens=1,* delims==" %%a in ("%~dp0${PATHS_FILE}") do (
  if "%%a"=="{program}" set "_p=%%b"
  if "%%a"=="%~n0" set "_s=%%b"
)
if not defined _p goto :missing
if not defined _s goto :missing
if not "%_p:~1,1%"==":" set "_p=%~dp0%_p%"
if not "%_s:~1,1%"==":" set "_s=%~dp0%_s%"
endlocal & "%_p%" "%_s%" %*
exit /b %ERRORLEVEL%
:missing
echo %~n0: its ${PATHS_FILE} names no program for it. Run aify-env's install again. 1>&2
exit /b 78
`.replaceAll('\n', '\r\n');

// In Git Bash a mount such as /tmp is not under its real parent, so `..` needs the Windows spelling of the folder.
const SH = `#!/bin/sh
self=$0
while [ -h "$self" ]; do
  to=$(readlink "$self"); case $to in /* | ?:*) self=$to ;; *) self=$(dirname "$self")/$to ;; esac
done
dir=$(cd "$(dirname "$self")" && pwd -P); name=$(basename "$self"); program= script= cr=$(printf '\\r')
command -v cygpath >/dev/null 2>&1 && dir=$(cygpath -m "$dir")
while IFS='=' read -r key value; do
  value=\${value%"$cr"}
  case $value in /* | ?:*) ;; *) value=$dir/$value ;; esac
  [ "$key" = {program} ] && program=$value; [ "$key" = "$name" ] && script=$value
done 2>/dev/null < "$dir/${PATHS_FILE}"
[ -n "$program" ] && [ -n "$script" ] || { echo "$name: its ${PATHS_FILE} names no program for it. Run aify-env's install again." >&2; exit 78; }
exec "$program" "$script" "$@"
`;

/** The files of one command, by name: for sh, and on Windows for cmd.exe too. `type` is `node` or `bash`. */
export function commandFiles(name, type, platform) {
  const files = { [name]: SH.replace('{program}', type) };
  if (platform === 'win32') files[`${name}.cmd`] = CMD.replace('{program}', type);
  return files;
}

/**
 * The paths file's text. Each value is relative to the command folder, so a user name that cmd.exe's code page cannot
 * hold is not in it; only another drive needs the whole path. Throws for a value that still is not ASCII.
 */
export function pathsText(values, commandsDir, platform) {
  const p = platform === 'win32' ? path.win32 : path.posix;
  return Object.entries(values).map(([key, file]) => {
    const value = p.relative(commandsDir, file).replaceAll(p.sep, '/');
    if (!/^[\x20-\x7e]+$/.test(value)) throw new Error(`${file} cannot be named in ${PATHS_FILE}: its path has a character that is not plain ASCII`);
    return `${key}=${value}\n`;
  }).join('');
}
