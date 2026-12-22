// `npm run suite:linux`: the full suite of one commit on Linux, once for each Node version asked for.
// On Windows it runs in WSL, each version under its own turn of the host-wide lease. inside.sh is the Linux half.
//
// This process holds one end of a pipe that inside.sh watches as its standard input. When this process ends, for
// whatever reason, the pipe closes and inside.sh stops the suite and removes its folder.
import { spawn, spawnSync } from 'node:child_process';
import { createWriteStream, mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { options, report } from './plan.mjs';

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), '../..');
const WINDOWS = process.platform === 'win32';
const github = name => `https://github.com/zimdin12/${name}.git`;

function git(folder, ...args) {
  const run = spawnSync('git', ['-C', folder, ...args], { encoding: 'utf8', windowsHide: true });
  return run.status === 0 ? run.stdout.trim() : null;
}

// A linked worktree keeps its objects in the main checkout, so this asks git for the folder.
const gitFolder = folder => git(folder, 'rev-parse', '--path-format=absolute', '--git-common-dir');

/** A commit from the repository next door when it has it, and from GitHub otherwise. */
function source(name, folder, commit) {
  const sha = git(folder, 'rev-parse', '--verify', '--quiet', `${commit}^{commit}`);
  return sha ? { name, from: gitFolder(folder), commit: sha } : { name, from: github(name), commit };
}

function sources(asked) {
  const env = source('aify-env', ROOT, asked);
  if (env.from === github('aify-env')) throw new Error(`this repository has no commit ${asked}`);
  const { aifyWrapper } = JSON.parse(git(ROOT, 'show', `${env.commit}:package.json`));
  const beside = name => path.join(ROOT, '..', name);
  return [env,
    source('aify-wrapper', process.env.AIFY_WRAPPER_REPO || beside('aify-wrapper'), aifyWrapper.split('#')[1]),
    source('aify-comms', process.env.AIFY_COMMS_REPO || beside('aify-comms'), 'HEAD')];
}

const wsl = (distro, ...command) => [...(distro ? ['-d', distro] : []), '-e', ...command];

/** A path as Linux sees it. The first call also finds out whether there is a WSL to run in. */
function onLinux(distro, file) {
  if (!WINDOWS || file.startsWith('https:')) return file;
  const run = spawnSync('wsl.exe', wsl(distro, 'wslpath', '-a', file.replaceAll('\\', '/')), { encoding: 'utf8', windowsHide: true });
  if (run.status === 0) return run.stdout.trim();
  const said = `${run.stdout ?? ''}${run.stderr ?? ''}`.replaceAll('\0', '').trim() || run.error?.message;
  throw new Error(`missing: WSL with a Linux distribution such as Ubuntu (${distro ?? 'the default distribution'} did not answer: ${said})`);
}

const ended = child => new Promise((resolve, reject) => {
  child.once('error', reject);
  child.once('close', code => resolve(code ?? 1));
});

/** Under the lease: start inside.sh, keep all it says in the log, and show the lines meant for a person. */
async function insideTheLease(log, program, ...args) {
  const child = spawn(program, args, { stdio: ['inherit', 'pipe', 'pipe'], windowsHide: true });
  const file = createWriteStream(log);
  let rest = '';
  const take = chunk => {
    file.write(chunk);
    const lines = (rest + chunk).split('\n');
    rest = lines.pop();
    for (const line of lines) if (line.startsWith('suite-linux: ')) console.log(line.slice('suite-linux: '.length));
  };
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', take);
  const status = await ended(child);
  await new Promise(resolve => file.end(resolve));
  return status;
}

async function oneVersion(node, distro, script, parts, log) {
  const inside = ['setsid', '-w', 'bash', script, node, ...parts];
  const command = [process.execPath, SELF, '--inside-the-lease', log, ...(WINDOWS ? ['wsl.exe', ...wsl(distro, ...inside)] : inside)];
  const lease = [process.execPath, path.join(ROOT, 'bin/aify-env-lease.mjs'), 'run', 'host-heavy',
    '--class', 'exclusive', '--cores', '8', '--memory-mib', '4000', '--'];
  const [program, ...args] = WINDOWS ? [...lease, ...command] : command;
  const status = await ended(spawn(program, args, { stdio: ['pipe', 'inherit', 'inherit'], windowsHide: true }));

  const { totals, failures, passed } = report(readFileSync(log, { encoding: 'utf8', flag: 'a+' }), status);
  console.log(`Node ${node}: ${passed ? 'passed' : 'FAILED'}, exit ${status}. ` + (totals.tests === null ? 'The suite did not finish.'
    : Object.entries(totals).map(([name, count]) => `${name} ${count}`).join(', ')));
  for (const name of failures) console.log(`  failed: ${name}`);
  console.log(`  log: ${log}`);
  return passed ? 0 : status || 1;
}

async function main(argv) {
  if (argv[0] === '--inside-the-lease') return insideTheLease(...argv.slice(1));
  if (!WINDOWS && process.platform !== 'linux') throw new Error('this runs on Linux, or on Windows with WSL');
  const { commit, nodes, distro } = options(argv);
  const parts = sources(commit);
  for (const part of parts) console.log(`${part.name} ${part.commit} from ${part.from}`);
  if (commit === 'HEAD' && git(ROOT, 'status', '--porcelain')) console.log('This checkout has uncommitted changes. They are not in this run.');
  const script = onLinux(distro, path.join(ROOT, 'scripts/suite-linux/inside.sh'));
  const inside = parts.flatMap(part => [onLinux(distro, part.from), part.commit]);
  const logs = mkdtempSync(path.join(os.tmpdir(), 'aify-suite-linux-'));
  let worst = 0;
  for (const node of nodes) worst = await oneVersion(node, distro, script, inside, path.join(logs, `node-${node}.log`)) || worst;
  return worst;
}

try { process.exitCode = await main(process.argv.slice(2)); }
catch (error) {
  console.error(`suite:linux: ${error.message}`);
  process.exitCode = 2;
}
