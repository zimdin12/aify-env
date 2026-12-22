// Which bash runs the stack's scripts on Windows. The bug it catches, seen on 2026-12-22: Git's usr/bin/bash.exe,
// started from cmd.exe, runs install.sh without dirname or basename, and System32's bash is WSL's.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { scriptBash } from '../lib/interpreter.mjs';

test("Git's bin/bash.exe is found from any of its folders, and WSL's never", { skip: process.platform !== 'win32' && 'Windows paths only' }, (t) => {
  const top = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'aify-bash-')));
  t.after(() => fs.rmSync(top, { recursive: true, force: true }));
  const put = (...parts) => { const file = path.join(top, ...parts); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, ''); return file; };
  const git = (root) => { put(root, 'cmd', 'git.exe'); put(root, 'bin', 'git.exe'); put(root, 'mingw64', 'bin', 'git.exe'); put(root, 'usr', 'bin', 'bash.exe'); return put(root, 'bin', 'bash.exe'); };
  const other = git('elsewhere/Git'), machine = git('pf/Git'), user = git('local/Programs/Git');
  const msys = put('msys64', 'usr', 'bin', 'bash.exe'), wsl = put('Windows', 'System32', 'bash.exe');
  const at = (...parts) => path.join(top, ...parts), system = path.dirname(wsl);
  const find = (PATH, more = {}) => scriptBash({ PATH: [system, ...PATH].join(';'), ...more }, { platform: 'win32' });

  for (const folder of ['cmd', 'mingw64/bin', 'usr/bin', 'bin']) assert.equal(find([at('elsewhere/Git', folder)], { ProgramFiles: at('pf') }), other, folder);
  assert.equal(find([], { ProgramFiles: at('pf'), LOCALAPPDATA: at('local') }), machine);
  assert.equal(find([], { ProgramFiles: at('nothing'), LOCALAPPDATA: at('local') }), user, 'installed for one user');
  assert.equal(find([path.dirname(msys)], { ProgramFiles: at('pf') }), machine);
  assert.equal(find([path.dirname(msys)]), msys, 'another bash, when Git is not there');
  assert.equal(find([]), null, "WSL's is no answer, and neither is the bare name");
  assert.equal(scriptBash({ Path: at('elsewhere/Git/cmd') }, { platform: 'win32' }), other, 'a copy of the environment names it Path');
});

test('elsewhere it is the first bash on PATH, by its full path', { skip: process.platform === 'win32' && 'not for Windows' }, () => {
  assert.match(scriptBash({ PATH: '/nowhere:/usr/bin:/bin' }), /^\/(usr\/)?bin\/bash$/);
  assert.equal(scriptBash({ PATH: '/nowhere' }), null);
});
