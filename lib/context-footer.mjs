// How much context room a managed agent has left, read only from its runtime's own status bar.
//
// ONLY THE FOOTER, never the last pair anywhere on screen. The transcript above it can hold anything,
// including an agent quoting a figure, an earlier bar, or its own brief back at itself, and a pair read
// from there is a guess with a number in it. A runtime with no status-bar pair Env knows gets no reading,
// with a reason.
//
// PURE: rows in, an answer out. Which screen, and when it was read, is the caller's.

export const CONTEXT_VERSION = 1;

// Why there is no reading. A closed set: the agent's brief renders fixed text per code, never ours.
export const CONTEXT_REASONS = Object.freeze([
  'resident',            // the agent runs outside an Env console
  'not-running',         // no live console for this lifetime
  'unsupported-runtime', // its console shows no figure Env reads (Claude and Codex today)
  'no-footer',           // a supported runtime, but the bottom of the screen shows no status-bar pair
  'screen-unreadable',   // the console's screen could not be read, or has not been read yet
]);

// One whole status-bar field: thousands of tokens used, a slash, thousands in the window, at most one decimal.
const PAIR = /^([0-9]{1,7}(?:\.[0-9])?)k\/([0-9]{1,7}(?:\.[0-9])?)k$/;
const tokens = text => Math.round(Number(text) * 1000);

// Hermes ends its screen with the status bar and, under it, the prompt (values here are invented):
//   ─ ready │ model-x │ 41.5k/128k │ [███░░░░░░░] 32% │ 1h 05m │ …
//   ❯ typed text
// So the prompt must be the LAST non-blank row, and the bar the row directly above it, holding exactly one
// pair field. An earlier bar and prompt left in the transcript, with anything drawn under them (a dialog,
// more output, wrapped input whose layout no capture shows), is not the footer.
function hermesBar(rows) {
  let last = rows.length - 1;
  while (last >= 0 && !rows[last].trim()) last -= 1;
  if (last < 1 || !/^\s*❯/u.test(rows[last])) return null;
  const bar = rows[last - 1];
  if (!/^\s*─ \S/u.test(bar)) return null;
  const pairs = bar.split('│').map(field => PAIR.exec(field.trim())).filter(Boolean);
  if (pairs.length !== 1) return null;
  const [, used, window] = pairs[0];
  return tokens(window) > 0 ? { used: tokens(used), window: tokens(window) } : null;
}

// The runtimes whose console shows a figure, by the screen manifest's id. Anything else has none.
const FOOTERS = Object.freeze({ hermes: hermesBar });

/**
 * The answer for one console: a reading, or a reason. `screen` is the last read, `{rows, at}`, with
 * `rows` null when that read failed; `at` is when it was read (ms since the epoch).
 */
export function contextReading(runtime, screen) {
  const footer = Object.hasOwn(FOOTERS, runtime) ? FOOTERS[runtime] : null;
  if (!footer) return { reading: null, reason: 'unsupported-runtime' };
  if (!Array.isArray(screen?.rows) || !Number.isFinite(screen.at)) return { reading: null, reason: 'screen-unreadable' };
  const pair = footer(screen.rows);
  if (!pair) return { reading: null, reason: 'no-footer' };
  // Over the window is a real state the bar can show: remaining goes negative rather than being clamped.
  return { reading: { ...pair, remaining: pair.window - pair.used, observedAt: new Date(screen.at).toISOString() } };
}
