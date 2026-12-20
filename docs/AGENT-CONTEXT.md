# Context room for a managed agent

`GET /agents/<agentId>/context` tells an agent how much context room it has left. aify-wrapper's turn-start brief reads it.
The code is `lib/agent-contexts.mjs` and `lib/context-footer.mjs`. The shared answers both sides test against are
`tests/fixtures/agent-context-answers.json`, and `tests/agent-context-contract.test.js` fails when the contract breaks.

## Request

- Send it to the URL in the Env descriptor, with no body and no query string.
- `X-Aify-Env-Instance` is the agent's `AIFY_ENV_INSTANCE`.
- `X-Aify-Lifetime` is the agent's `AIFY_LIFETIME`.
- Env answers only when the instance is its own, or `residents` while it holds that role, and only when the lifetime is
  the agent's current one. The daemon's browser-origin gate applies, as on every route.

## Answer

A 200 answer is exactly one of these two forms:

```
{"version":1,"agentId":"<id>","lifetime":"<lifetime>","reading":{"used":<int>,"window":<int>,"remaining":<int>,"observedAt":"<ISO UTC>"}}
{"version":1,"agentId":"<id>","lifetime":"<lifetime>","reading":null,"reason":"<code>"}
```

- **`used`, `window`.** Whole tokens from the runtime's own status bar. For hermes that is the bar on the row directly
  above the prompt, with one `used k/window k` field. A pair anywhere else on screen gives no reading.
- **`remaining`.** `window - used`. It goes negative over the window. It is the raw window, not the room before an
  auto-compact.
- **`observedAt`.** When Env last read that screen.
- **`reason` codes:**
  - `resident`: the agent runs outside an Env console.
  - `not-running`: no live console for this lifetime.
  - `unsupported-runtime`: the console shows no figure Env reads. This is Claude and Codex.
  - `no-footer`: the current screen shows no status-bar pair.
  - `screen-unreadable`: the screen could not be read, or has not been read yet.
- **Reset.** A reading never outlives its screen. An unreadable screen, an absent bar, or the process ending clears it,
  and a new process starts unread.
- **Refusals.** These carry no reading: `{"version":1,"agentId":"<id>","refused":"<code>"}`.
  - 400 `malformed-request`
  - 409 `wrong-instance`, `not-owner`, `not-current`
  - 503 `state-unavailable`

A reader adds no line for a refusal, a 404 from an older Env, a redirect, or any answer that is not exactly one of the
two forms above.
