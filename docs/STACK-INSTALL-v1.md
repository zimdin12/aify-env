# The stack's own Node and commands, v1

Agreed in [aify-wrapper#39](https://github.com/zimdin12/aify-wrapper/issues/39). A version manager
such as nvm takes npm's global commands off PATH when it switches Node. So the stack keeps its own copy of Node and its
own commands. **aify-env's install is the only writer** of everything below. aify-comms' installer starts it, and
`aify-wrapper-check` only reads. None of the three installs into npm's global folder.

## Files

The root is `%LOCALAPPDATA%\aify` on Windows and `${XDG_DATA_HOME:-$HOME/.local/share}/aify` elsewhere. A value that is not
an absolute path is ignored, and the usual folder is used: `AppData\Local` or `.local/share` in the home folder. WSL is a host of
its own. The command folder is `~/.local/bin`.

| Path | What it is |
|---|---|
| `<root>/node/<version>/` | A copy of Node together with its npm. Never changed once a record names it. |
| `<root>/node/<version>.<process id>.partial/` | A copy that is being made, renamed when it is whole. One that is left over is of no use. |
| `<root>/install.lock` | Held by the install that is running: its process id and when that process started. |
| `<root>/packages/<UTC time>/` | An npm prefix holding aify-env and aify-wrapper, given to every npm call by name. Never changed once a record names it. |
| `<root>/stack.json` | The record: what the install wrote. |
| `<root>/backup/<UTC time>/` | Files that were taken over. |
| `<commands>/<name>`, `<commands>/<name>.cmd` | One command, for sh and for cmd (Windows only). Their bytes never change. |
| `<commands>/aify-commands.paths` | Where the commands find Node and their scripts. An update replaces only this file. |

An install puts in place the aify-env it runs from. It packs it and installs the archive, because npm only links a folder. npm then installs its dependencies as for any package.
Nothing it writes names the folder it ran from, so that folder may be deleted once the install has ended.

A developer can name a checkout in place instead: `--link` for the aify-env checkout the install runs in, and
`--link-wrapper <folder>` for one of aify-wrapper. That is a **linked checkout**: its `script` lies outside `<root>`, and a
change to it changes what is running. No installer replaces it. Once the record names a checkout, an install from it keeps
it linked without the flag.

## `aify-commands.paths`

ASCII text, one `key=value` per line, with CRLF or LF. `node` names the Node copy, `bash` a bash when a command needs
one, and every other key is a command's name with its script. On Windows, `bash` is Git's `bin/bash.exe`. Git's
`usr/bin/bash.exe` does not put Git's programs on PATH, and `System32/bash.exe` is WSL's.

```
node=../../AppData/Local/aify/node/22.20.0/node.exe
aify-env=../../AppData/Local/aify/packages/20261222T043000Z/node_modules/aify-env/bin/aify-env.mjs
```

- **A value is relative to the command folder, with forward slashes.** It is absolute only on another drive. cmd.exe reads
  the file in the console's code page, so an absolute path under a user name with non-English letters is not found. The
  command adds its own folder, which cmd.exe handles correctly.
- A value that still is not ASCII is refused by the install, by name.
- A command that finds no file, or no line for itself, prints one line naming the remedy and exits 78.

**Why a command's bytes never change:** cmd.exe reads a `.cmd` again when the program it started ends. A `.cmd` replaced
while it runs goes on in the middle of the new text.

## `stack.json`

```json
{
  "version": 1,
  "node": { "version": "22.20.0", "path": "<absolute>", "sha256": "<64 hex>" },
  "npmPrefix": "<absolute>",
  "commandsDir": "<absolute>",
  "paths": { "sha256": "<64 hex>" },
  "commands": {
    "aify-env": {
      "package": "aify-env",
      "type": "node",
      "script": "<absolute>",
      "files": { "aify-env": "<64 hex>", "aify-env.cmd": "<64 hex>" }
    }
  }
}
```

- UTF-8 without a byte order mark. Every key above is required, and no other key is allowed.
- A command name has only lowercase letters, digits and hyphens, and does not start with a hyphen. `type` is `node` or `bash`.
- Every path is absolute for its system, and a hash is 64 lowercase hex digits.
- `files` maps each file name in `commandsDir` to its SHA-256. `.cmd` files are there on Windows only.
- `npmPrefix` is the `packages/<UTC time>/` folder in use, or null when both packages are linked checkouts.
- `paths.sha256` is the hash of `aify-commands.paths`.
- The install step, `aify-env-install.mjs`, is in the same folder as the `script` of `aify-env`. The `package.json` with
  its version is one folder above that.

Good and bad records are in [stack-install-v1-examples.json](stack-install-v1-examples.json). Each has
the file's `text`, the `platform` (`win32` or `posix`) and the right `verdict` (`read` or `refused`). Every repository that
reads the record tests its reader against that file.

## Reading

- **No record:** the stack is not installed this way yet. That is not a fault.
- **A record that cannot be read, or whose version or keys differ:** refused by name. No fallback.
- **A command is ours** when its folder is `commandsDir`, the record names it, and the file has the recorded hash.
- A hash here shows that a file changed. It does not protect against somebody who can write to the user's own folders.

**aify-comms' installer** brings the aify-env it needs by itself, for a first install and for an update:

| What it finds | What it runs |
|---|---|
| A record whose aify-env can do what aify-comms needs | the recorded install step, with the recorded `node.path` |
| The same, but its files are not those of the aify-env that aify-comms was tested with | after a yes, the tested aify-env, as in the next row; otherwise the recorded install step, and its last lines say what stayed |
| No record, or a recorded aify-env that is too old or has files missing | it installs aify-env into a temporary folder, runs that copy's install step, and deletes the folder |
| A linked checkout that is too old | nothing: it stops and names the checkout to update |
| No record, and PATH finds a checkout that `npm link` put there | nothing: it stops and says to run that checkout's own `./install.sh` |

- The temporary copy runs with the recorded `node.path` and its npm. Only when there is no working recorded copy does the
  Node on PATH run it. So `nvm use` never moves the stack to another Node. To move it on purpose, run aify-env's own
  `./install.sh` with that Node active.
- "Too old" is judged by what that aify-env can do and by the minimum version aify-comms states, never by comparing commits.
- Whether the recorded aify-env is the tested one is judged by a hash of its package's files, `payloadDigest` in
  `lib/stack-packages.mjs`. aify-comms keeps the hash of the tested one beside its pin. A hash does not say which of two is
  newer, so the question names both and nothing is replaced without a yes. A linked checkout is not compared.
- `aify-env-install.mjs --supports-stack-install-v1` exits 0 when it installs in this format. aify-comms asks before it runs
  a temporary copy, and stops when the answer is anything else.
- `npm link` is seen only while the Node version that holds the link is active. After `nvm use`, aify-comms cannot see it
  and installs a copy.
- It passes `--take-over-commands` on when the user gives it. Otherwise the user could not get past a file that is not ours.
- When PATH then finds no `aify-env`, or first one in another folder, it reports that check as failed by name, with both
  paths and the exact step, and exits with an error. For an older one that npm installed, the step is
  `npm uninstall -g aify-env aify-wrapper`. The flag does not help there, because it covers only the command folder.

**`aify-wrapper-check`** fails, by name, when:
- PATH finds a recorded command nowhere, or first in another folder, such as a version manager's;
- another file beside a command has its name and an extension Windows or PowerShell also starts, such as `.ps1`;
- the Node copy, a command file or the paths file is missing or does not have its recorded hash;
- a recorded script is missing.

**Between steps 3 and 5 below, the paths file does not match the record.** `aify-wrapper-check` then fails with "run the
install again". aify-comms' installer does not compare that hash, because the step it runs is the repair. Every folder
the old record names still exists, so a reader of the old record finds working files.

## Writing

1. Copy Node with its npm, then run the copy once with `--version`. If that fails, stop with its message. An install that
   already runs from the recorded copy copies nothing. When the folder for this version holds another build of Node, it is
   used if the record names it and it has its recorded hash. Otherwise the install stops and says what to delete.
2. Install the packages with the copy, into a new `packages/<UTC time>/`. When no package changes and the recorded folder
   still has every dependency they declare, keep it. npm reports success when an optional dependency could not be
   installed, so the install checks for each one, and stops with its name when one is missing.
   **Then it asks everything that can be refused:** the approvals of the services' artifacts and Claude's channel policy.
   After a no, or without anybody to ask, it stops here. The new folders stay: the printed commands run from them, and
   the next install uses them instead of installing the same packages again.
3. Write `aify-commands.paths` to a temporary name, then rename it.
4. Write the command files that are missing.
5. Write `stack.json` to a temporary name, then rename it.
6. Render again each launcher that names an older folder under `packages/`, with the new aify-wrapper's own function. A
   launcher that somebody edited is left alone and named. One that cannot be rendered fails the install by name, and the
   old launcher stays.

**Nothing is installed over files in use.** A running aify-env and a running agent's hooks keep the folders they started
with. On Windows a loaded native module cannot be replaced, so installing over it could stop halfway.

**Launchers and hooks** name aify-wrapper's scripts by their folder, not through the paths file. A session's hooks come from
its launcher, so they change at the next launch. aify-comms renders its launchers and its Codex hook from the copy of
aify-wrapper in its own bridge folder, which this install does not write.

Stopped before step 3, also by a no, the old commands work as before. Stopped after it, running the install again completes it. So
two things count as ours although no record names them yet: a command file with exactly the bytes the install writes, and
a paths file whose `node` is a copy under `<root>/node/`.

**Two installs at once:** the second one stops and names the first. A lock whose process is gone does not count, and neither
does one whose process id now belongs to a process that started at another time.

**A record that cannot be used does not stop the install,** which is its repair. Without a usable record, a command file is
ours only with exactly the bytes the install writes. The install then puts in copies, says so, and `--link` has to be given
again for a linked checkout. It does not guess one from the old paths file.

**A file of the same name that is not ours** stops the install before step 1. It lists every such file. On Windows that
includes a file with another extension that Windows or PowerShell starts, such as `aify-env.ps1`. With
`--take-over-commands` it moves each one to `backup/` in step 4, just before its new file is written, and prints where.
So a copy or a package install that fails leaves the old commands in place. It never touches a name that is not in the
command list.

**The command folder is not on PATH, or PATH finds another file first:** the install still does everything it was asked to do,
including connecting services and rendering launchers. It then reports that check as failed by name and **exits 79**. Its last
lines say that everything is installed and connected, and that only the PATH step for this system is missing. On a new Linux
account that step is often just a new terminal. It never changes PATH itself. Exit 79 means nothing else: a run in which
anything else failed or was refused exits 78, as before, and names the PATH step beside it.

**Nothing deletes an old folder.** `aify-env doctor` lists each folder under `node/` and `packages/` that the record,
an installed launcher and the service registry all leave out, with its size, and says that a program started earlier may still use it.
While the running aify-env is another build than the installed one, it lists none of them and says that a restart is due.

## First start and updates

Both are one command, and it can come from either side:

- `./install.sh` of aify-comms, which brings aify-env as above;
- `./install.sh` in a clone of aify-env.

The install step takes `--connect` with its services, or `--packages-only` to connect nothing. Without either it lists its
options and changes nothing.

Until there is a copy, the Node on PATH runs it, whichever version manager provides it. The install copies the Node that
runs it. Supported are Node 22 from 22.20, Node 24 from 24.11 and Node 26 from 26.13. The install refuses any other version
by name. A newer major version is added once aify-env's full suite has passed on it.

## Commands in v1

| Package | Commands |
|---|---|
| aify-env | `aify-env` |
| aify-wrapper | `aify-wrapper-install` (bash), `aify-wrapper-check`, `aify-wrapper-connect`, `aify-herdr-pane`, `herdr-aify` |

They come from each package's `bin` in its `package.json`, not from a second list. The agent launchers take the `node` in
`aify-commands.paths` too, and hand it to the agent's session as `AIFY_NODE`; aify-wrapper's `docs/contracts/harness-wrapper.md`
says who uses it. Codex's hooks still use `node` from PATH. An MCP entry in the registry names the Node its service wrote there.
