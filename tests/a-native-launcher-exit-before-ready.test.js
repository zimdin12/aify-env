import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const runFixture = promisify(execFile);
const fixture = fileURLToPath(new URL('./fixtures/native-managed-start-exit.mjs', import.meta.url));
const modes = process.platform === 'win32' ? ['pipe', 'pty', 'conpty-dll'] : ['pipe', 'pty'];
for (const mode of modes) for (const [specimen, code] of [['clean', 0], ['refusal', 42]]) {
  test(`${mode}: a real immediate launcher exit ${code} reaches the managed birth`, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'env-native-start-exit-'));
    // ConPTY can keep its cwd open after the launcher exits. Run from the stable fixture directory;
    // the launcher script, home and temp files stay private to this case.
    const cwd = process.platform === 'win32' && mode !== 'pipe' ? path.dirname(fixture) : root;
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const { stdout } = await runFixture(process.execPath, [fixture, root, mode, specimen], { cwd, signal: t.signal,
      env: { ...process.env, HOME: root, USERPROFILE: root, TMP: root, TEMP: root, TMPDIR: root,
        AIFY_ENV_CONPTY_DLL: mode === 'conpty-dll' ? '1' : '0' } });
    assert.deepEqual(JSON.parse(stdout), { mode, terminal: mode !== 'pipe', ready: 'ended',
      exit: { code, signal: '', stopRequested: false } }, `${mode} failed to observe exactly this child's exit`);
  });
}
