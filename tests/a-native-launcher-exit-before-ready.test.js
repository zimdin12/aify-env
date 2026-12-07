import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const fixture = fileURLToPath(new URL('./fixtures/native-managed-start-exit.mjs', import.meta.url));
const modes = process.platform === 'win32' ? ['pipe', 'pty', 'conpty-dll'] : ['pipe', 'pty'];
for (const mode of modes) for (const [specimen, code] of [['clean', 0], ['refusal', 42]]) {
  test(`${mode}: a real immediate launcher exit ${code} reaches the managed birth`, t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'env-native-start-exit-'));
    // Native ConPTY teardown can briefly retain this private cwd after the child's exit.
    t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    const got = spawnSync(process.execPath, [fixture, root, mode, specimen], { cwd: root, encoding: 'utf8',
      env: { ...process.env, HOME: root, USERPROFILE: root, TMP: root, TEMP: root, TMPDIR: root,
        AIFY_ENV_CONPTY_DLL: mode === 'conpty-dll' ? '1' : '0' } });
    assert.ifError(got.error);
    assert.equal(got.status, 0, got.stderr);
    assert.deepEqual(JSON.parse(got.stdout), { mode, terminal: mode !== 'pipe', ready: 'ended',
      exit: { code, signal: '', stopRequested: false } }, `${mode} failed to observe exactly this child's exit`);
  });
}
