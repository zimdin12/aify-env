// The record of the stack's own Node, packages and commands (docs/STACK-INSTALL-v1.md), and what is read from it.
//
// NO RECORD IS NOT A FAULT: the stack is not installed that way yet, and the reader's earlier rule applies. A record
// that is there and cannot be trusted is refused by name, never passed over: falling back would use another copy of a
// program than the one the user installed, and say nothing.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { globalNpmRoot } from './install-chain-host.mjs';

const HASH = /^[0-9a-f]{64}$/;
const COMMAND = /^[a-z0-9][a-z0-9-]*$/;

/** The folder everything of the stack is kept in. */
export function stackRoot({ env = process.env, home = os.homedir(), platform = process.platform } = {}) {
  return platform === 'win32' ? path.win32.join(path.win32.isAbsolute(env.LOCALAPPDATA ?? '') ? env.LOCALAPPDATA : path.win32.join(home, 'AppData', 'Local'), 'aify')
    : path.posix.join(path.posix.isAbsolute(env.XDG_DATA_HOME ?? '') ? env.XDG_DATA_HOME : path.posix.join(home, '.local', 'share'), 'aify');
}

/** A record's text, checked in full. Throws with what is wrong. */
export function parseStackRecord(text, platform = process.platform) {
  const { isAbsolute } = platform === 'win32' ? path.win32 : path.posix;
  const need = (ok, what) => { if (!ok) throw new Error(what); };
  const exact = (value, keys, where) => need(value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).sort().join() === [...keys].sort().join(), `${where} must have exactly: ${keys.join(', ')}`);
  const filled = (value, where) => need(typeof value === 'string' && value !== '', `${where} must be a text`);
  const absolute = (value, where) => need(typeof value === 'string' && isAbsolute(value), `${where} must be an absolute path`);
  const hash = (value, where) => need(typeof value === 'string' && HASH.test(value), `${where} must be a SHA-256 in lowercase`);

  let record;
  try { record = JSON.parse(text); } catch { throw new Error('it is not JSON'); }
  // The version before the keys: a later version has other keys, and its number says more than which ones differ.
  need(!Object.hasOwn(Object(record), 'version') || record.version === 1, `version ${JSON.stringify(record?.version)} is not 1`);
  exact(record, ['version', 'node', 'npmPrefix', 'commandsDir', 'paths', 'commands'], 'the record');
  exact(record.node, ['version', 'path', 'sha256'], 'node');
  filled(record.node.version, 'node.version');
  absolute(record.node.path, 'node.path');
  hash(record.node.sha256, 'node.sha256');
  if (record.npmPrefix !== null) absolute(record.npmPrefix, 'npmPrefix');
  absolute(record.commandsDir, 'commandsDir');
  exact(record.paths, ['sha256'], 'paths');
  hash(record.paths.sha256, 'paths.sha256');
  const { commands } = record;
  need(commands && typeof commands === 'object' && !Array.isArray(commands) && Object.keys(commands).length > 0, 'commands must name at least one command');
  for (const [name, command] of Object.entries(commands)) {
    need(COMMAND.test(name), `${JSON.stringify(name)} is not a command name`);
    exact(command, ['package', 'type', 'script', 'files'], name);
    filled(command.package, `${name}: package`);
    need(command.type === 'node' || command.type === 'bash', `${name}: type must be node or bash`);
    absolute(command.script, `${name}: script`);
    exact(command.files, platform === 'win32' ? [name, `${name}.cmd`] : [name], `${name}: files`);
    for (const [file, value] of Object.entries(command.files)) hash(value, `${name}: ${file}`);
  }
  return record;
}

/** This host's record, or null when there is none. Throws, naming the file, for one that cannot be read or trusted. */
export function readStackRecord({ platform = process.platform, ...where } = {}) {
  const file = path.join(stackRoot({ platform, ...where }), 'stack.json');
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error(`the stack's record ${file} cannot be read (${error.code}); run aify-env's install again`);
  }
  try { return parseStackRecord(text, platform); }
  catch (error) { throw new Error(`the stack's record ${file} is not usable: ${error.message}; run aify-env's install again`); }
}

/**
 * Where the installed aify-wrapper is: the one the record's commands belong to, a linked checkout included. Without a
 * record, the one under npm's global folder. Throws when neither says.
 */
export function installedWrapperRoot({ npmRoot = globalNpmRoot, ...where } = {}) {
  const record = readStackRecord(where);
  if (!record) {
    const root = npmRoot({ env: where.env });
    if (!path.isAbsolute(root)) throw new Error('npm did not say where its global packages are, so aify-wrapper was not found');
    return path.join(root, 'aify-wrapper');
  }
  return recordedRoot(record, 'aify-wrapper');
}

/** The folder of the package whose commands the record names. Throws when it names none, or their package is gone. */
export function recordedRoot(record, name) {
  const command = Object.values(record.commands).find((row) => row.package === name);
  if (!command) throw new Error(`the stack's record names no command of ${name}; run aify-env's install again`);
  const root = packageRoot(command.script, name);
  if (!root) throw new Error(`${command.script} is in no ${name} package; run aify-env's install again`);
  return root;
}

/** The folder of the package of that name which holds `script`, or null. */
export function packageRoot(script, name) {
  for (let folder = path.dirname(script); ; folder = path.dirname(folder)) {
    try { if (JSON.parse(fs.readFileSync(path.join(folder, 'package.json'), 'utf8')).name === name) return folder; } catch { /* not this one */ }
    if (folder === path.dirname(folder)) return null;
  }
}
