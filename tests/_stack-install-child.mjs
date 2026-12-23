// One run of the stack's install in its own process, which a test can end at a rename: `node _stack-install-child.mjs <json>`.
// {home, env, from, wrapper, digest, end: {before|after: <file name>}, no: true}. A process that ends there runs no cleanup.
// `no` answers no when the install asks whether the new packages may be used.

import fs from 'node:fs';
import path from 'node:path';

const { home, env, from, wrapper, digest = null, end = {}, no = false, ...flags } = JSON.parse(process.argv[2]);
const rename = fs.renameSync;
fs.renameSync = (source, target) => {
  if (path.basename(target) === end.before) process.exit(9);
  rename(source, target);
  if (path.basename(target) === end.after) process.exit(9);
};
const { StackInstall } = await import('../lib/stack-install.mjs');
try {
  // As PowerShell and cmd.exe hand it on: a copy of their environment holds PATH as `Path`.
  const all = { ...process.env, ...env, PATH: env.PATH ?? process.env.PATH };
  const given = process.platform === 'win32' ? Object.fromEntries([...Object.entries(all).filter(([name]) => name.toUpperCase() !== 'PATH'), ['Path', all.PATH]]) : all;
  const roots = await new StackInstall({ home, env: given, from, say: (line) => console.log(line) }).install({ wrapper: { source: wrapper, digest }, ...(no ? { admit: async (installed) => { console.log(`ASKED ${JSON.stringify(installed)}`); return false; } } : {}), ...flags });
  console.log(`ROOTS ${JSON.stringify(roots)}`);
} catch (error) {
  console.log(`REFUSED ${error.message}`);
  process.exitCode = 78;
}
