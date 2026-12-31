// A real terminal for a test, opened as the product opens one: closing it ends no later owner of its pid
// (lib/pty-late-kill.mjs). Files of this suite run side by side, so that later owner was another file's process.
import { createRequire } from "node:module";

import { withoutLateKill } from "../lib/pty-late-kill.mjs";

/** node-pty's own `spawn`. Throws when node-pty is not installed. */
export function openTerminal(command, args, options) {
  return withoutLateKill(createRequire(import.meta.url)("node-pty").spawn(command, args, options));
}
