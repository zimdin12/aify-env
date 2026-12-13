// An owned real child, never a daemon or a native agent runtime.
import fs from 'node:fs';
import path from 'node:path';
import { Runner } from '../../lib/runner.mjs';
import { buildStartSpec } from '../../lib/start-spec.mjs';

const [root, mode, specimen] = process.argv.slice(2);
const cwd = process.cwd();
const fixture = path.join(root, 'fixture-launcher.sh');
const childCode = specimen === 'clean' ? 0 : 42;
const fileText = `#!/bin/bash\nHARNESS_WRAPPER_VERSION="1"\nHARNESS_WRAPPER_LAUNCH_READY="1"\nexit ${childCode}\n`;
fs.writeFileSync(fixture, fileText, { mode: 0o700 });
const host = { startManaged() {}, endManaged() { return {}; } };
const runner = new Runner({ ...(mode === 'pipe' ? { openTerminal: null } : {}),
  managedHost: () => ({ host, instance: 'fixture', url: 'http://127.0.0.1:1' }) });
try {
  const built = buildStartSpec({ service: 'fixture', agentId: 'fixture', cwd, launcher: fixture, env: process.env },
    { readFile: name => fs.readFileSync(name, 'utf8') });
  if (built.error) throw Error(built.error.detail);
  const birth = await runner.start({ ...built.spec, definition: { storeId: 'fixture', incarnation: 1, revision: 1 } });
  const ready = await birth.launcherReady.result;
  console.log(JSON.stringify({ mode, terminal: birth.terminal, ready, exit: birth.exitFact() }));
  // node-pty can retain native handles even after the fixture's child is gone.
  process.exit(0);
} catch (error) {
  console.error(error);
  process.exit(2);
}
