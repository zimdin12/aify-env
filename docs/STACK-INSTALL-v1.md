# The stack's own Node and commands, v1

Agreed format, not built yet ([aify-wrapper#39](https://github.com/zimdin12/aify-wrapper/issues/39)). A version manager
such as nvm takes npm's global commands off PATH when it switches Node. So the stack keeps its own copy of Node and its
own commands. **`aify-env install` is the only writer** of everything below. aify-comms' installer and
`aify-wrapper-check` only read it.

## Files

The root is `%LOCALAPPDATA%\aify` on Windows and `${XDG_DATA_HOME:-$HOME/.local/share}/aify` elsewhere. WSL is a host of
its own. The command folder is `~/.local/bin`.

| Path | What it is |
|---|---|
| `<root>/node/<version>/` | A copy of Node together with its npm. Never changed once a record names it. |
| `<root>/packages/` | The npm prefix for aify-env and aify-wrapper, given to every npm call by name. |
| `<root>/stack.json` | The record: what the install wrote. |
| `<root>/backup/<UTC time>/` | Files that were taken over. |
| `<commands>/<name>`, `<commands>/<name>.cmd` | One command, for sh and for cmd (Windows only). Their bytes never change. |
| `<commands>/aify-commands.paths` | Where the commands find Node and their scripts. An update replaces only this file. |

A linked checkout is not copied into `packages/`: its scripts are named where they are.

## `aify-commands.paths`

ASCII text, one `key=value` per line, with CRLF or LF. `node` names the Node copy, `bash` a bash when a command needs
one, and every other key is a command's name with its script.

```
node=../../AppData/Local/aify/node/22.20.0/node.exe
aify-env=../../AppData/Local/aify/packages/node_modules/aify-env/bin/aify-env.mjs
```

- **A value is relative to the command folder, with forward slashes.** It is absolute only on another drive. cmd.exe reads
  the file in the console's code page, so an absolute path under a user name such as `Jõgi` is not found. The command
  adds its own folder, which cmd.exe handles correctly.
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
- `type` is `node` or `bash`.
- `files` maps each file name in `commandsDir` to its SHA-256. `.cmd` files are there on Windows only.
- `paths.sha256` is the hash of `aify-commands.paths`.

## Reading

- **No record:** the stack is not installed this way, and the reader's earlier rule applies.
- **A record that cannot be read, or whose version or keys differ:** refused by name. No fallback.
- **A command is ours** when its folder is `commandsDir`, the record names it, and the file has the recorded hash.
- A hash here shows that a file changed. It does not protect against somebody who can write to the user's own folders.

**aify-comms' installer** accepts the `aify-env` it finds on PATH when it is ours by that rule and `node.path` and `script`
exist. It also still accepts npm's own bin, as today.

**`aify-wrapper-check`** fails, by name, when:
- a stack command found on PATH is not ours, and so also when it is found only in a version manager's folder;
- the Node copy is missing, or a recorded script is missing;
- a command file or the paths file does not have its recorded hash.

## Writing

1. Copy Node with its npm, then run the copy once with `--version`. If that fails, stop with its message.
2. Install the packages with the copy, into `packages/`.
3. Write `aify-commands.paths` to a temporary name, then rename it.
4. Write the command files that are missing.
5. Write `stack.json` to a temporary name, then rename it.

Stopped before step 3, the old commands work as before. Stopped after it, running the install again completes it. A
paths file with the content this run would write counts as ours, although the record does not name it yet.

**A file of the same name that is not ours** stops the install before step 1. It lists every such file. With
`--take-over-commands` it moves each one to `backup/` in step 4, just before its new file is written, and prints where.
So a copy or a package install that fails leaves the old commands in place. It never touches a name that is not in the command
list.

**The command folder is not on PATH:** the install finishes its files, reports that check as failed by name, prints the
exact step for this system, and exits with an error. It never changes PATH itself.

**A new Node version** gets its own folder. Then step 3 moves the commands to it, and running programs keep the old one.
Nothing deletes a copy. `aify-env doctor` lists the copies that the record does not name, with their size.

## First start

Before the copy exists, the user's own Node runs the install once, from a clone of aify-env:

```
node bin/aify-env.mjs install
```

Any Node the install supports will do, whichever version manager provides it. The install copies the Node that runs it.

## Commands in v1

| Package | Commands |
|---|---|
| aify-env | `aify-env` |
| aify-wrapper | `aify-wrapper-install` (bash), `aify-wrapper-check`, `aify-wrapper-connect`, `aify-herdr-pane`, `herdr-aify` |

They come from each package's `bin` in its `package.json`, not from a second list. The agent launchers, hooks and MCP
entries still use `node` from PATH. They change in a second step.
