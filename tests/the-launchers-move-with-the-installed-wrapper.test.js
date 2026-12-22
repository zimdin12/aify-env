// After an update the launchers are rendered by the aify-wrapper that was just installed. The bug it catches: an update
// that leaves every launcher on the folder it was first rendered from, so no fix in aify-wrapper reaches an agent.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { moveLaunchers } from '../lib/stack-launchers.mjs';

test("the new aify-wrapper's own rule is asked, and only where a launcher can be", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aify-launchers-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const wrapperRoot = path.join(home, 'with space', 'aify-wrapper'), registry = path.join(home, 'services.json'), dest = path.join(home, 'bin');
  fs.mkdirSync(path.join(wrapperRoot, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(wrapperRoot, 'lib', 'launcher-rerender.mjs'), "export const rerenderLaunchers = (asked) => [{ name: 'claude-aify', state: 're-rendered', detail: '', asked }];\n");
  const where = { wrapperRoot, registry, dest, env: { MARK: '1' } };
  assert.deepEqual(await moveLaunchers(where), [], 'without a registry nothing was ever rendered');
  fs.writeFileSync(registry, '{}');
  const [{ name, asked }] = await moveLaunchers(where);
  assert.equal(name, 'claude-aify');
  assert.deepEqual(asked, { dest, registryPath: registry, wrapperRoot, env: { MARK: '1' } });
});
