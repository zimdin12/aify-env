// A stack folder prepared by hand, for tests of what comes AFTER the packages: connect, render, assets.
//
// IT IS NO PROOF THAT AN INSTALL WORKS. A real install copies Node and npm and installs both packages, which takes about
// 20 seconds and is the same in each of those tests. Here the Node folder is a hard link to the Node that runs the tests
// and a link to its npm, and the record names two checkouts in place, so the install step finds nothing to copy. The
// real installs are in tests/the-stack-is-installed-into-its-own-folder.test.js and
// tests/install-sh-installs-the-stack.test.js.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { npmFolder } from '../../lib/stack-packages.mjs';
import { stackRoot } from '../../lib/stack-record.mjs';

const windows = process.platform === 'win32';

/** @param {{home: string, env: object, scripts: Record<string, string>}} what a script of each package, by its name */
export function prepareStack({ home, env, scripts }) {
  const node = fs.realpathSync.native(process.execPath), root = stackRoot({ env, home }), folder = path.join(root, 'node', process.versions.node);
  const own = path.join(folder, ...(windows ? ['node.exe'] : ['bin', 'node'])), npm = path.join(folder, ...(windows ? [] : ['lib']), 'node_modules', 'npm');
  for (const file of [own, npm]) fs.mkdirSync(path.dirname(file), { recursive: true });
  try { fs.linkSync(node, own); } catch { fs.copyFileSync(node, own); } // another disk, or a Node owned by root
  fs.symlinkSync(npmFolder(node, process.env), npm, 'junction');
  const none = '0'.repeat(64), commandsDir = path.join(home, '.local', 'bin');
  const files = (name) => Object.fromEntries([name, ...(windows ? [`${name}.cmd`] : [])].map((file) => [file, none]));
  fs.writeFileSync(path.join(root, 'stack.json'), JSON.stringify({
    version: 1, npmPrefix: null, commandsDir, paths: { sha256: none },
    node: { version: process.versions.node, path: own, sha256: createHash('sha256').update(fs.readFileSync(own)).digest('hex') },
    commands: Object.fromEntries(Object.entries(scripts).map(([name, script]) => [name, { package: name, type: 'node', script, files: files(name) }])),
  }));
  return commandsDir;
}
