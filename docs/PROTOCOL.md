# The aify-env request contract

What a service may ask this environment to do. Phase 8 of the aify-comms separation is written against
this, so it is documented before it has a second caller rather than after.

**Loopback only, and not configurable.** `aify-env` binds `127.0.0.1`. This process starts programs on
request; reachable from another machine it is a remote shell with a JSON interface. There is
deliberately no `--host` flag — a guard that can be turned off is decoration.

Default port `8802`. `--port 0` takes an ephemeral one, which is how the tests avoid collisions.

HTTP also requires one strictly parsed loopback `Host`, or an authority explicitly granted in
`http.trustedAuthorities` in `~/.aify/config.json`, before body consumption or dispatch. Existing browser
checks remain. See [forwarded endpoint configuration](HTTP-AUTHORITY.md); this does not change the bind.

## `GET /health`

```json
{
  "status": "healthy",
  "version": "0.6.0",
  "processes": [{ "id": "p1", "pid": 4242, "service": "aify-comms", "terminal": true }],
  "unknown":   [{ "id": "p7", "pid": 991 }],
  "terminals": { "available": false, "reason": "node-pty did not load" },
  "traffic":   { "requests": 12, "bytesOut": 34567 }
}
```

`terminals` is stated rather than inferred. A consumer that has to work out whether it got a terminal
from output that looks slightly wrong is a consumer that will get it wrong.

**A registered service's self-report carries `status`, and may carry `version`, `build` and `detail`.**
Those four are the whole defined set, and aify-env reads nothing else -- a service volunteering agent
counts must not turn the environment tier into a second place that answers questions about agents.

`build` is there because a release version cannot distinguish two BUILDS of one release, which is the
case this stack actually hits: the fleet runs a checkout that has moved on since the tag. aify-comms'
own doctor exists because a healthy `/health` says nothing about which code is serving, and a relayed
self-report carrying only a release number inherits that weakness one layer out. Each field is rendered
only when the service sends a string, so a service sending a number or an object leaves no trace rather
than making this a parser of somebody else's mistakes.

**`processes` and `terminals` together IDENTIFY an aify-env, and that is now load-bearing.** A responder
that answers `/health` without both is not one, and `aify-env doctor` says so rather than counting it. This
is not decoration: on the host where the check was written, an unrelated FastAPI service occupied the
environment's port and answered `{"status": "healthy"}`, and the doctor called it a running environment
while the TUI, one command later, reported no terminals and no processes. `status: "healthy"` is the
most common health body in existence and identifies nobody. Reporting what you OWN does.

The consequence for this protocol: those two fields may gain members, but neither may become optional
without breaking every consumer's ability to tell an environment from a stranger on the same port.

`plugins` lists the service plugins that started. `pluginFailures` lists every registered service whose plugin is not
running now: `{service, stage, reason}`, with `stage` one of `build`, `interface` or `start`. The reason is one short
line with that service's keys taken out. An entry goes when the plugin starts or the service leaves the registry.

The host also reports its optional `ownerIdentity` (null when owning capture failed) and
`ownershipRecovery: {ready, state, problem, displacedPid, unresolvedRecords}`. A bound listener with
`ready:false` serves diagnostics but refuses managed/raw starts. `status:"healthy"` alone is not spawn
readiness. An explicit later start request rechecks a held predecessor's observed original identity;
there is no new periodic recovery timer. See [owned-record recovery](OWNED-PROCESS-RECOVERY-v1.md)
for the legacy switch and operator recovery path.

`traffic` is this environment's OWN io. It is the only traffic aify-env can honestly report -- it has
no visibility into what a service does elsewhere, and a number meaning anything wider would be
invented.

`turnEventTiming` reports local, cumulative `{samples, meanMs, maxMs}` since boot, with null durations
until the first sample. `phases.ingressMs` runs from the handler's entry to decoded turn dispatch;
`commitToResultMs` covers dispatch to an answer, including `refreshMs` and `admitAndPersistMs` when
those steps run. Admit/persist time includes waiting for the host's preceding turn write and any
retry waits; refresh can be sampled again on retry. A refused turn may never reach a write.
`replyFinishMs` ends when Node finishes
handing the response to the OS, not when the client receives it. An unfinished response adds no finish
sample. `eventLoopDelay` is process-wide. The read includes no agent IDs, events or payloads and does
not change turn ordering or admission.

`serviceContacts` carries `{name, endpoint, channel, at, ok, error}` from work this daemon already did.
`at` is the attempt time in milliseconds since epoch. An older attempt is history, not a fresh health
probe. Match name and endpoint to the current registration. Use `aify-env doctor` for a direct probe.
`diagnosticNotices` contains the structured watcher subset of the host's bounded recent notice ring,
including on a headless host. Match `terminalId` to the current terminal. Folder-trust entries carry
`dialog`, `step`, `outcome`, `reason`, `count`, and `atMs`. `answered` means the runner accepted the
write, not that the runtime moved the cursor. `still-waiting` means the watcher saw the dialog and did
not write. The ring is not durable across restart; absence does not prove that no dialog appeared.
Screen text, raw errors and ordinary log lines are not returned through this field.

`rosterRevision` is an opaque local invalidation token, not a roster or a verdict. The picker compares
it for equality only while open; it still obtains its authoritative list through `/agents/startable`.

`GET /agents/herdr-order` answers `{order, problem}`: the ids of the running processes in the order of their spaces in Herdr's
sidebar. A process without a space is not in it. `order` is null when this aify-env does not run in a Herdr of its own or Herdr did
not answer, and `problem` then says why. The view asks only while it lists the agents by that order.

`unknown` is what the last sweep could not judge. The reaper keeps rather than reaps those, because
dropping a live process out of the only place that knows about it is worse than the leak — but the
decision has to surface here, or it quietly becomes a leak nobody sees.

**There is no agent status in this body, and there will not be.** aify-env knows processes. Alive is
not working, and a field here would make this a second place that answers for agents. There is a test
asserting the health body carries no agent verdict.

## `POST /processes`

```json
{ "service": "aify-comms", "launcher": "/home/you/.local/bin/claude-aify",
  "args": ["--managed"], "cwd": "/work", "env": { "AIFY_AGENT_ID": "coder-1" } }
```

`201` with `{ id, pid, terminal, service }`. **`terminal` is part of the answer, not a detail:** a PTY
renders a TUI and pipes do not, so a caller that silently gets pipes sees output that looks slightly
wrong and no reason why.

| status | when |
|---|---|
| `400` | no `service` (every process has an owner), no `launcher`, or a body that is not an object |
| `403` | the launcher is refused by the allowlist, **or could not be read at all** |
| `422` | OS process creation failed; `{error: "spawn failed: ENOENT"}` names the sanitized errno |
| `201` | started |

**Registration is not authorisation.** A request from a registered service is allowlist-checked
exactly like any other: a host that runs whatever a known caller asks for is one compromised service
away from running anything, and "it came from aify-comms" says nothing about the file being started.

**A launcher that cannot be read is refused.** "I could not open it" must never become "go ahead".

This raw local route deliberately does **not** enforce launch roots: it is the operator's `aify-env run`
and launcher `--shared` path. Cooperative service starts through `PluginProcesses` and the configured
core lifecycle are bounded separately, including after checkpoint/admission waits; see
[service launch roots](SERVICE-LAUNCH-ROOTS.md). A local process can call this route or edit host grants,
so launch roots are not a sandbox against that process. The provider's watched-folder grant is independent.

Piped starts wait for the OS `spawn` event before registry, managed-lifetime or owned-record success
bookkeeping. A rejected creation records no PID zero, even transiently. In-process callers receive
the same typed `SpawnFailure` with its sanitized `code`; unrelated failures are not converted to 422.
A `201` confirms creation, not runtime readiness: a successfully spawned process may exit immediately.
Existing lifecycle unknown-execution receipts and reservation custody remain unchanged.

## How a launcher is actually started

The interpreter is **derived from the file that was just judged**, not from its name. The launchers are
bash scripts with a shebang; on unix the kernel reads it and the path alone is enough, but on Windows
nothing does, so a launcher spawned by path simply does not start and the failure arrives as "the agent
did not start" with no reason attached.

`#!/usr/bin/env bash` resolves to `bash`, since env is the lookup and not the program. The script path
goes after the interpreter's own arguments and before the launcher's: `bash --managed script` is a
different command from `bash script --managed`, and one of them is not the agent anybody asked for.

## `GET /processes`

`{ "processes": [...] }` — the same rows as `/health`.

## `GET /processes/:id/output`

Server-sent events, one event per chunk:

```
data: "FIRST-LINE
"

data: "SECOND-LINE
"
```

**A subscriber gets a replay first, then the live feed.** Attaching late is the normal case for a
console, not the exceptional one: an agent that prints its prompt during startup and gets a viewer a
second later must not show an empty pane, because that reads as a hung agent and somebody restarts a
perfectly healthy one.

The replay is **bounded** (64 KB by default, most-recent-first). A process that runs for a week must
not be holding a week of scrollback in the environment's memory, and truncating from the other end
would give a console the start of a session and none of what is happening now.

**Before any of it, one `meta` event** says what the bytes are: `cols` and `rows`, `truncated` (the
replay lost its head), `resized` (the PTY changed size inside the retained replay) and `replayBytes`.
A later `meta` is sent on each resize; a consumer takes only its geometry, because `truncated` and
`resized` describe the replay that subscriber was handed when it joined.

**For a PTY, the replay is replaced by a screen checkpoint** when the optional `@xterm/headless`,
`@xterm/addon-unicode11` and `@xterm/addon-serialize` are installed. The daemon feeds each PTY's
output and resizes, in order, to its own emulator; a new subscriber gets `meta` with
`"checkpoint": true` and the geometry the screen was taken at, then one `data` event holding the
serialized screen, then exactly the live bytes after it, with nothing skipped or repeated. `truncated`
and `resized` still describe the retained replay; `checkpoint` is what makes the screen sound. It is
taken only where the parser is between escape sequences. It does not carry scroll margins, a saved
cursor, cursor visibility or character sets. A process that has exited, or a host without the
packages, gets the replay as before.

Each chunk is JSON-encoded inside the event, because a newline in the output would otherwise end the
event early -- a newline is this protocol's frame delimiter.

`404` when there is no such process. That is deliberately distinct from an open stream that is simply
quiet: one means look elsewhere, the other means wait, and conflating them makes a console look broken
for a reason nobody can see.

Closing the connection releases the subscription. SSE rather than a socket because a console only ever
reads: no framing to get wrong, no upgrade handshake, and it reconnects by itself.


### The stream ends with an `exit` event

```
event: exit
data: {"code":7}
```

Then the server closes it. **A NAMED event**, so a consumer reading `data:` frames as output cannot
mistake an exit for a line the process printed.

Until this existed the stream ended only when the CLIENT disconnected, and a delegated process that
died was indistinguishable from one that was thinking: an open, silent stream either way. That is fine
for a human watching a console and fatal for a consumer driving an agent's lifecycle — aify-comms ends
a turn, releases the terminal row and decides whether to heal a session off exactly this signal.

The code is REMEMBERED, so a subscriber attaching after the process is gone is told at once rather than
left waiting. Late attachment is the normal case for a console, not the exceptional one.

## `POST /processes/:id/input`

```json
{ "data": "yes
" }
```

`204` on delivery. **`404` when the process is gone** — refused rather than silently dropped, because a
console typing into a void leaves the operator concluding the agent is ignoring them. `400` when
`data` is not a string.

## `POST /processes/:id/resize`

```json
{ "cols": 120, "rows": 40 }
```

`204` when applied. **`409` when the process has no terminal to resize**, which is deliberately not a
404: the process exists and the request does not apply to it, and a console has to tell that apart
from "gone" before deciding whether a retry is worth anything. Accepting it silently would let a
console believe it had set a width while the agent kept wrapping at the default, with nothing anywhere
explaining the difference.

`409` too for a nonsense size. A zero or negative winsize has thrown out of node-pty's ioctl before,
and a console sending one should be told rather than taking the environment down with it.

## `DELETE /processes/:id`

`204` when the process is gone. Stopping is idempotent: a caller retrying, or a reaper racing one, must
not get an error for having been second, so an id this environment does not hold is `204` too.

**`500` with `{stopped: false, problem}` when cleanup is unconfirmed.** An owned piped POSIX group's
present/unknown refusal cannot be overwritten by a dead root PID. Legacy Windows/PTY and untyped stop
answers retain the existing subsequent PID-absence verification. See
[owned process termination](PROCESS-TERMINATION-v1.md) for the typed group result and release contract.

## Known limitation: a TOCTOU window

The launcher is read to be judged and then started by path, so a file swapped between those two moments
would be judged as one thing and run as another. Closing it properly needs execution from the
descriptor that was read, which node does not offer.

On a host where an attacker can rewrite files in the launcher directory they can equally write a
contract marker, so this is not the weakest link. It is written down because the next person should
know it is there rather than find it.

## What this environment owns, and what dies with it

aify-env writes every process it starts to a record — `~/.aify/env-processes.json`, or wherever
`AIFY_ENV_PROCESS_RECORD` points. The in-memory registry answers "what do I own" only while the process
that holds it is alive, and the question that matters is the one asked by the instance REPLACING one
that died.

**Shutdown and recovery are separate.** Shutdown handlers attempt to stop managed processes on a
graceful exit; a hard kill runs no handler. On ordinary startup the next instance first binds its
listening port, then reads the record and attempts to reap verified leftovers before starting service
plugins. A dedicated `--instance-context` daemon skips that shared-record reap. Processes whose
ownership cannot be confirmed are left running and reported.

**Piped POSIX cleanup owns a group, not just a root PID.** Spawn creates a detached group without
unref. Stop uses one bounded TERM/KILL budget and confirms absence only on ESRCH, even when the root
has already closed; unknown cleanup retains custody. A child whose exit was seen before a new
attempt cannot authorize a new numeric-group kill. Descendants that leave the group are outside its
guarantee; numeric PGID custody is not a held-handle identity lease. Windows/PTY Runner stop keeps
its existing owned ConPTY taskkill exception. Plugins use the released core live-child group/held
ports. The separate [recovered-record contract](OWNED-PROCESS-RECOVERY-v1.md) binds owner/child birth,
recorded group scope and cleanup confirmation. It never manufactures live-child custody from an old PID.

**The killing decision fails closed.** A recorded pid is only ended if the OS still reports it running
the launcher we recorded. Pid reuse is real, and ending a stranger's process is a far worse failure
than the leak being fixed — anything unconfirmed is left running and reported on stderr, where an
operator can act on it.

**A dead root cannot renew ownership of survivors.** A PID-tree walk cannot find an already orphaned
subtree. A surviving numeric group without its original live-root or durable surviving-member witness
stays recorded as unverified and is never signalled by a successor. #17 closes silent custody loss,
not automatic survivor cleanup; a stronger durable group witness or OS containment is separate work.

**On Windows there is no graceful path from another process.** `SIGTERM` there is `TerminateProcess`:
the target dies immediately and no handler runs. So every external stop is the ungraceful one, and the
record is not a backstop — it is the whole mechanism.

## `POST /agents/:id/model-selection`

An admitted Claude producer reports an explicit launch argument or a completed native choice. The
receiver changes only the existing definition's model through DefinitionStore CAS; it never changes
the running model. The strict body, instance/lifetime admission, native position fence, response
semantics and restart/delivery limits are specified in [MODEL-SELECTION-v1.md](MODEL-SELECTION-v1.md).

## Explicit starts and resident startup acknowledgment

An explicit managed Start or Spawn also clears a matching already-running agent's host stop.
The host rechecks the definition and exact current lifetime under the definition lock before clearing;
it does not create a second worker. A cold managed start still clears only after verified attachment.

`POST /agents/:id/resident-started` accepts `{instance, lifetime, harness, producer, sessionId}`.
This stage supports resident Claude launches with the native `SessionStart` producer. The launcher
must first have accepted resident replace intent outside an agent session and captured a current
host definition and journal snapshot before publishing its lifetime record. The callback must match
that verified current lifetime and the record's `operatorStart` metadata. Adoption and ordinary turn
completion do not clear a stop. Restore/start intent, legacy metadata, unanswered or conflicting
process identity, moved definitions, later Stop and replay cannot consume the old binding.

The successful response is `200` with `{agentId, consumed:true, reason:"resident-start"}`. Refusals
return `400` for malformed callback data or `409` for an unavailable producer, identity, binding,
role, changed stop or pending lifecycle reservation. An unavailable host dependency returns `503`.
The consumer holds the existing resident role and definition fence through the journal's guarded
replacement. The journal stays version 1 with optional stop revisions; its receipt fingerprint also
fences old writers that cannot advance those revisions. Any intervening receipt for the same agent
conservatively invalidates capture.

Hermes and Codex resident startup clearing is not supported in this stage. Their resident launches
remain non-clearing. There is no runtime preload, marker-file acknowledgment or turn-end fallback.

## Automatic managed lifecycle starts

A cold dispatch request carries `action: "start"`, `startIntent: "automatic"`, `expectedLifetime: null`
and the existing exact definition binding. Explicit requests omit `startIntent`. A lifecycle claim
advertises `capabilities: ["automatic-start-v1"]`; the service must never hand an automatic row,
including a reclaim, to a host that did not advertise it. Never drop the intent to make an old host run it.

The host checks the durable stop fact while reserving, before any launch preparation. A hold refuses
with `stopped-by-operator`; an already moved lifetime refuses without a second worker. Automatic
completion and replay never change the stop fact. Explicit Start retains its existing behavior.
The journal binds `startIntent` on the row so replays cannot change permission, without changing the
legacy intent tuple. `freshContext` changes only resume policy; the service chooses the native session.

## Pending lifecycle reservations after daemon death

The lifecycle journal, `~/.aify/agent-lifecycle.json`, is shared across daemon scopes. A new production
reservation records `owner` with its scope, publication generation, PID and process creation time in
microseconds. The creation time is null when the existing OS probe cannot establish it.

A standalone scope is the actual bound loopback endpoint, including its resolved port. A dedicated
scope is its instance-context scope. Neither scope has proven operation exclusivity at recovery:
dedicated readiness is claimed after state boot, and a standalone listener closes before its daemon's
shutdown drain finishes. An earlier generation or a successful replacement bind does not prove the
old lifecycle operation ended. Scope and generation identify the saved owner; they do not authorize
settlement by themselves.

Boot settles a pending row only when a fresh OS probe proves the saved PID absent, or
proves that PID now has a different creation time. A live or unanswered owner stays reserved. On
platforms where the existing process probe is unsupported, that branch remains unanswered. Neither
receipt age nor a new generation in another scope authorizes settlement. Recovery compares the exact
observed row intent and owner again under the journal lock before writing; a row that changed or
completed during the probe is left alone.

Settlement sets `phase` to `terminal` and `result` to that row's existing `unknown` receipt. It does
not replay an effect, rewrite the receipt, change operator-stop facts, or delete history. Retrying
the abandoned request ID still returns its original `failed` / `execution-unknown` result. A new
request ID can be admitted, subject to the normal definition and identity checks.

### Ownerless legacy rows require manual recovery

A refusal with `agent-reserved` can be a live operation, an unanswered owner or a legacy reservation.
An ownerless row provides no automatic proof of which daemon held it. The operator must establish
that the operation cannot still complete before recovering it; age alone is insufficient.

With the relevant lifecycle writers stopped or otherwise excluded, acquire the journal's existing
`agent-lifecycle.json.lock` by exclusive creation. If that lock is held, leave it intact and resolve
its owner rather than deleting it by age. While holding the acquired lock, read and back up the
journal, identify the exact abandoned pending row, set only its `phase` to `terminal` and its `result`
to a copy of its existing `unknown`, then validate and durably replace the journal. Preserve its
`intent`, `unknown`, owner if present, all other rows and `stops`. Release only the lock this recovery
acquired. Submit a new request ID after recovery; replaying the old ID remains execution-unknown.
