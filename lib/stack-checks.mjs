// What `aify-env doctor` says about the stack's own Node, packages and commands (docs/STACK-INSTALL-v1.md). It only reads.

import fs from 'node:fs';
import path from 'node:path';

import { failed, passed } from './health.mjs';
import { pathProblem } from './stack-path.mjs';
import { readStackRecord, stackRoot } from './stack-record.mjs';

/**
 * @param {{env: object, home: string, registry: string, restartDue?: boolean}} where `restartDue`: the running aify-env is not the
 *   installed one, so it runs from a folder that nothing names, and no folder is called unused until it has been restarted
 * @returns the checks; none when the stack is not installed this way
 */
export function stackChecks({ env, home, registry, restartDue = false }) {
  let record;
  try { record = readStackRecord({ env, home }); }
  catch (error) { return [failed('stack', error.message.split(';')[0], "Run aify-env's ./install.sh again.")]; }
  if (!record) return [];
  const problem = pathProblem({ commands: Object.keys(record.commands), commandsDir: record.commandsDir, env });
  const [what, ...fix] = problem.split('\n');
  return [problem ? failed('stack', what, fix.join('\n')) : passed('stack', `PATH finds its commands in ${record.commandsDir}`), ...(restartDue ? [] : unused({ record, env, home, registry }))];
}

/** The copies nothing names any more. Nothing deletes them: a program that was started earlier can still run from one. */
function unused({ record, env, home, registry }) {
  const root = stackRoot({ env, home }), read = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };
  if (fs.existsSync(path.join(root, 'install.lock'))) return []; // what an install is putting in place is named only at its end
  const list = (dir) => { try { return fs.readdirSync(dir); } catch { return []; } };
  // A launcher spells its folder as Git Bash does and the registry as Windows does, so only the last two names are compared.
  const naming = [JSON.stringify(record), read(registry), ...list(record.commandsDir).filter((name) => name.endsWith('-aify')).map((name) => read(path.join(record.commandsDir, name)))]
    .map((text) => text.replaceAll('\\\\', '/').replaceAll('\\', '/'));
  const left = ['node', 'packages'].flatMap((kind) => list(path.join(root, kind)).map((name) => `${kind}/${name}`))
    .filter((folder) => !naming.some((text) => text.includes(`/${folder}/`)));
  if (!left.length) return [];
  const size = (folder) => fs.readdirSync(path.join(root, folder), { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
    .reduce((sum, entry) => sum + fs.statSync(path.join(entry.parentPath, entry.name)).size, 0);
  return [passed('stack-unused', `nothing names these copies in ${root} any more: ${left.map((folder) => `${folder} (${Math.round(size(folder) / 1e6)} MB)`).join(', ')}. `
    + 'You may delete them once no program or agent that was started earlier still uses them')];
}
