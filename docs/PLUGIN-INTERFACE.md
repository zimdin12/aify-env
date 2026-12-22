# Plugin interface 2

For the author of a service plugin. A plugin uses aify-env's core only through what it is handed, and imports none of
its files, so it can live in its service's own repository. The loader for such plugins is not built yet
([#27](https://github.com/zimdin12/aify-env/issues/27)). Today both plugins ship in `lib/plugins/`, and only the
aify-dashboard plugin keeps this rule.

## The number

A plugin sets `interface: 2` on the object its factory returns. aify-env refuses a plugin asking for another number, by
name, and does not start it. The plugins beside it run normally.

The number covers the functions below and the shapes in `lib/plugins/ports.mjs`. Adding a function keeps the number.
Removing one, or changing what one takes or answers, raises it.

## The functions

The factory gets them as `hostFunctions`, with the number as `hostFunctions.interface`. Check both before using them:
`lib/plugins/aify-dashboard/host-functions.mjs` is an example.

| Function | What it does |
|---|---|
| `withinWatchRoots`, `watchRootsFrom` | Judge a path against the folders the operator granted, and read such a grant |
| `resolveExecutable` | Finds a program on `PATH` |
| `installedWrapperRoot` | The folder of the installed aify-wrapper: from the [stack's record](STACK-INSTALL-v1.md), or under npm's global folder when there is no record. Throws when it cannot say |
| `linuxStartTokenFrom`, `sameLinuxStartToken`, `validLinuxPidScope` | Check a Linux process's birth evidence |
| `verifyLifetime` | Whether a recorded process is still the same one |
| `withOperationLock(file, action)` | Takes a lock on `file`, runs the synchronous `action`, releases the lock and returns the action's answer. It never waits: when another holder has the lock it throws `state-busy` |
| `endOwnedChildTree`, `PosixProcessGroup` | End a child process the plugin started, with everything it started ([rules](PROCESS-TERMINATION-v1.md)) |

**`endOwnedChildTree` and `PosixProcessGroup` must come from the same copy of aify-env.** `endOwnedChildTree` accepts
only a group made by its own copy's class, and refuses any other before it signals anything. So take both from
`hostFunctions`. Never mix one of them with an aify-env installed as the plugin's own dependency, in tests either.

`withOperationLock` uses a native package that aify-env ships. A plugin needs no native package for it.

## Testing a plugin

A plugin's own tests may load aify-env through its `exports`: `aify-env/plugin-host-functions` for the functions above,
and `aify-env/plugin-config` and `aify-env/watch-roots` to read a settings section or a grant as the host does. Hand the
functions over from the same installed copy the test loads. A path inside `lib/` is not part of the interface.

## Child processes

The functions exist only in the process they were handed to. A Node child that loads one of the plugin's files has none
of them until they are handed over there too.
