// A home with two small packages to install into it, and what its commands answer, for the tests of the stack's install.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveExecutable } from '../lib/interpreter.mjs';
import { PATHS_FILE } from '../lib/stack-commands.mjs';
import { readStackRecord, stackRoot } from '../lib/stack-record.mjs';

const CHILD = fileURLToPath(new URL('./_stack-install-child.mjs', import.meta.url));
export const windows = process.platform === 'win32';
export const sha256 = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** A home whose name has a letter cmd.exe's code page may not hold, and two packages to install into it. */
export function host(t) {
  const top = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'aify-stack-')));
  t.after(() => fs.rmSync(top, { recursive: true, force: true, maxRetries: 5 }));
  const home = path.join(top, 'home-ő'), data = path.join(home, 'data');
  const env = { LOCALAPPDATA: data, XDG_DATA_HOME: data, npm_config_offline: 'true', npm_config_cache: path.join(top, 'cache') };
  const root = stackRoot({ env, home }), commands = path.join(home, '.local', 'bin');
  const put = (file, text, mode) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, { mode }); return file; };
  const tell = (label) => `#!/usr/bin/env node\nconsole.log(JSON.stringify({ label: ${JSON.stringify(label)}, node: process.execPath, args: process.argv.slice(2) }));\n`;
  const source = (label) => {
    const from = path.join(top, label, 'aify-env'), wrapper = path.join(top, label, 'aify-wrapper');
    // What npm would fetch travels inside the package, so no test needs a network. Its script needs a program from PATH,
    // as building a native module does.
    put(path.join(from, 'package.json'), JSON.stringify({ name: 'aify-env', version: '1.0.0', bin: { 'aify-env': 'bin/aify-env.mjs' },
      optionalDependencies: { 'aify-fixture-dep': '1.0.0' }, bundleDependencies: ['aify-fixture-dep'], scripts: { postinstall: 'tar --version' } }));
    put(path.join(from, 'node_modules', 'aify-fixture-dep', 'package.json'), '{"name":"aify-fixture-dep","version":"1.0.0"}');
    put(path.join(from, 'node_modules', 'aify-fixture-dep', 'index.js'), '');
    put(path.join(from, 'bin', 'aify-env.mjs'), tell(label), 0o755);
    put(path.join(wrapper, 'package.json'), JSON.stringify({ name: 'aify-wrapper', version: '1.0.0', bin: { 'aify-wrapper-check': 'check.mjs', 'aify-wrapper-install': 'install.sh' } }));
    put(path.join(wrapper, 'check.mjs'), tell(`${label} check`), 0o755);
    put(path.join(wrapper, 'install.sh'), `#!/usr/bin/env bash\nprintf '%s|' ${label} "$(basename "$0")" "$@"\n`, 0o755);
    return { from, wrapper };
  };
  const install = (packages, { node = process.execPath, extra = {}, ...more } = {}) => {
    const { status, stdout, stderr } = spawnSync(node, [CHILD, JSON.stringify({ home, env: { ...env, ...extra }, ...packages, ...more })], { encoding: 'utf8' });
    return { status, out: stdout + stderr };
  };
  return { top, home, env, root, commands, put, source, install,
    record: () => readStackRecord({ env, home }), paths: path.join(commands, PATHS_FILE), backup: () => fs.readdirSync(path.join(root, 'backup')).flatMap((time) => fs.readdirSync(path.join(root, 'backup', time))).sort() };
}

/** What a command prints, started as sh starts it, and as cmd.exe does with nothing of Git or Node on PATH. */
export function outputs(file, ...args) {
  const sh = spawnSync(resolveExecutable('bash'), ['-c', '"$0" "$@"', file, ...args], { encoding: 'utf8' });
  const bare = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'PATH'));
  const cmd = windows && spawnSync('cmd.exe', ['/d', '/s', '/c', `""${file}.cmd" ${args.map((arg) => `"${arg}"`).join(' ')}"`], { env: { ...bare, PATH: path.join(process.env.SystemRoot, 'System32') }, encoding: 'utf8', windowsVerbatimArguments: true });
  return [sh, ...(cmd ? [cmd] : [])].map(({ status, stdout, stderr }) => { assert.equal(status, 0, stderr + stdout); return stdout; });
}
/** What `aify-env doctor` prints when it is found on PATH: the stack's commands first, then npm's folder. */
export function doctorOnPath(h) {
  const npm = path.join(h.top, 'npm-global');
  if (!fs.existsSync(npm)) {
    h.put(path.join(npm, 'aify-env'), '#!/bin/sh\necho npm "$@"\n', 0o755);
    if (windows) h.put(path.join(npm, 'aify-env.cmd'), '@echo npm %*\r\n');
  }
  const bare = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'PATH'));
  const run = (program, args, more, options) => {
    const { status, stdout, stderr } = spawnSync(program, args, { env: { ...bare, PATH: [h.commands, npm, more].join(path.delimiter) }, encoding: 'utf8', ...options });
    assert.equal(status, 0, stderr + stdout);
    return stdout.startsWith('npm doctor') ? 'npm' : JSON.parse(stdout).label;
  };
  const answers = [run(resolveExecutable('bash'), ['-c', 'aify-env doctor'], process.env.PATH)];
  if (windows) answers.push(run('cmd.exe', ['/d', '/s', '/c', '"aify-env doctor"'], path.join(process.env.SystemRoot, 'System32'), { windowsVerbatimArguments: true }));
  return answers;
}

export const labels = (file) => outputs(file).map((text) => JSON.parse(text).label);
