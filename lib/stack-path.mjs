// Does PATH find the stack's commands? The install never changes PATH, so it says which step is left (docs/STACK-INSTALL-v1.md).

import fs from 'node:fs';
import path from 'node:path';

const real = (dir) => { try { return fs.realpathSync.native(dir); } catch { return path.resolve(dir); } };

/**
 * What a new command would run instead of the stack's, and the step that puts it right; "" when PATH finds them all.
 *
 * @param {{commands: string[], commandsDir: string, env: Record<string, string|undefined>, platform?: string}} where
 */
export function pathProblem({ commands, commandsDir, env, platform = process.platform }) {
  const windows = platform === 'win32';
  const folders = (env.PATH ?? '').split(path.delimiter).map((dir) => (windows ? dir.replace(/^"(.*)"$/, '$1') : dir)).filter(Boolean);
  const ends = windows ? [...new Set(['.ps1', ...(env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').toLowerCase().split(';').filter(Boolean), ''])] : [''];
  const first = (command) => folders.flatMap((dir) => ends.map((end) => path.join(dir, command + end))).find((file) => fs.existsSync(file));
  const found = commands.map((command) => [command, first(command)]);
  const elsewhere = found.filter(([, file]) => file && real(path.dirname(file)) !== real(commandsDir));
  if (elsewhere.length) {
    return `PATH finds another ${elsewhere[0][0]} first: ${elsewhere.map(([, file]) => file).join(', ')}\n`
      + 'If npm installed it, run: npm uninstall -g aify-env aify-wrapper\n'
      + `Otherwise put ${commandsDir} before that folder on PATH. Then open a new terminal.`;
  }
  if (found.every(([, file]) => file)) return '';
  return `${commandsDir} is not on PATH. ${windows
    ? `In PowerShell, run this once, and then open a new terminal:\n[Environment]::SetEnvironmentVariable('Path', '${commandsDir.replaceAll("'", "''")};' + [Environment]::GetEnvironmentVariable('Path', 'User'), 'User')`
    : `Open a new terminal. If aify-env is still not found there, run this once and open another one:\necho 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.profile`}`;
}
