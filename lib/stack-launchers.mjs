// After an update, the agent launchers move to the new aify-wrapper (docs/STACK-INSTALL-v1.md, step 6).
//
// A launcher names aify-wrapper's scripts by their folder, so without this step it would go on using the one it was
// rendered from, and a fix in aify-wrapper would never reach it. Which launchers move is aify-wrapper's own rule
// (its lib/launcher-rerender.mjs): only the stack's, and none that somebody edited.

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * @param {{wrapperRoot: string, registry: string, dest: string, env: object}} where the aify-wrapper just installed, and
 *   the service registry, which the launchers' records are kept beside
 * @returns {Promise<{name: string, state: 're-rendered'|'stale'|'failed', detail: string}[]>}
 */
export async function moveLaunchers({ wrapperRoot, registry, dest, env }) {
  if (!fs.existsSync(registry)) return []; // nothing was ever rendered here
  const { rerenderLaunchers } = await import(pathToFileURL(path.join(wrapperRoot, 'lib', 'launcher-rerender.mjs')).href);
  return rerenderLaunchers({ dest, registryPath: registry, wrapperRoot, env });
}
