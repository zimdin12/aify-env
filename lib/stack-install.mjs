// `aify-env install` puts the stack's own Node, packages and commands in place (docs/STACK-INSTALL-v1.md, "Writing").
//
// NOTHING IN USE IS REPLACED. Node and the packages go into new folders that no command names yet, so an install that
// stops there changes nothing. The paths file moves every command to them in one rename, and the record comes last.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { cp } from 'node:fs/promises'; // never cpSync: on Windows it ends the process under a folder name with non-English letters
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { processAlive } from './definition-lock.mjs';
import { resolveExecutable } from './interpreter.mjs';
import { createWhole, removeIfStill } from './lock-break.mjs';
import { observedBirth, originalBirthState } from './process-birth.mjs';
import { ProcessIdentityProbe } from './process-identity.mjs';
import { npmFolder, packPackage, payloadDigest, readBins, supportedNode } from './stack-packages.mjs';
import { PATHS_FILE, commandFiles, pathsText } from './stack-commands.mjs';
import { readStackRecord, stackRoot } from './stack-record.mjs';

const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NAMES = ['aify-env', 'aify-wrapper'];
const sha256 = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const stamp = (now) => now.toISOString().replace(/[-:]|\.\d+/g, '');
const real = (file) => { try { return fs.realpathSync.native(file); } catch { return null; } };

export class StackInstall {
  #env; #home; #root; #commandsDir; #platform; #say; #now; #from; #before = null;

  /** `from` is the aify-env that is installed: the one this file belongs to, unless a test names its own. */
  constructor({ env = process.env, home = os.homedir(), platform = process.platform, say = () => {}, now = () => new Date(), from = HERE } = {}) {
    this.#env = env; this.#home = home; this.#platform = platform; this.#say = say; this.#now = now; this.#from = from;
    this.#root = stackRoot({ env, home, platform });
    this.#commandsDir = path.join(home, '.local', 'bin');
  }

  /**
   * @param {{wrapper: {source: string, digest: string|null}}} what aify-wrapper's source, and the hash its files must have
   * @returns {Promise<{envRoot: string, wrapperRoot: string}>} where the two packages are now
   */
  async install({ wrapper }) {
    const problem = supportedNode(process.versions.node);
    if (problem) throw new Error(problem);
    fs.mkdirSync(this.#root, { recursive: true });
    const unlock = this.#lock();
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'aify-stack-install-'));
    try {
      this.#before = this.#recordBefore();
      const sources = this.#sources(wrapper, scratch);
      this.#refuseForeignFiles(sources);
      const bash = this.#bashFor(sources);
      const node = await this.#ownNode();
      const { npmPrefix, roots } = this.#ownPackages(node, sources);
      const commands = this.#commandsOf(roots);
      this.#writePaths({ node: node.path, ...bash }, commands);
      this.#writeCommands(commands);
      this.#writeRecord(node, npmPrefix, commands);
      return { envRoot: roots['aify-env'], wrapperRoot: roots['aify-wrapper'] };
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
      unlock();
    }
  }

  /** One install at a time: the second names the first. One that has ended holds nobody up, also when its id is used again. */
  #lock() {
    const file = path.join(this.#root, 'install.lock'), probe = new ProcessIdentityProbe();
    const ask = (pid) => probe.probeSync([pid]).get(pid);
    const mine = `${JSON.stringify(observedBirth(process.pid, ask(process.pid)) ?? { pid: process.pid })}\n`;
    for (let tries = 0; ; tries += 1) {
      try { createWhole(file, mine); return () => removeIfStill(file, mine, { processAlive }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      let held, since;
      try { held = fs.readFileSync(file, 'utf8'); since = fs.statSync(file).mtime.toISOString(); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; } // released meanwhile
      let holder = null;
      try { holder = JSON.parse(held); } catch { /* not a lock of ours: only a person can say */ }
      const now = ask(holder?.pid), gone = now?.alive === false || originalBirthState(holder, now) === 'gone';
      if (gone && (removeIfStill(file, held, { processAlive }) || tries < 10)) continue; // a guard somebody left is cleared by trying again
      throw new Error(`another install is running (process ${holder?.pid ?? 'unknown'}, since ${since}); if it is not, delete ${file}`);
    }
  }

  /** The record as it stands. One that cannot be used does not stop its own repair: then no file counts as recorded. */
  #recordBefore() {
    try { return readStackRecord({ env: this.#env, home: this.#home, platform: this.#platform }); }
    catch (error) {
      this.#say(`${error.message.split(';')[0]}; it is written again, and both packages are installed as copies`);
      return null;
    }
  }

  /** Both packages packed, so what is installed never names the folder it came from. */
  #sources(wrapper, scratch) {
    const packed = (name, source, digest) => {
      const folder = path.join(scratch, name);
      fs.mkdirSync(folder);
      const pack = packPackage({ name, source, scratch: folder, env: this.#env });
      if (digest && pack.digest !== digest) throw new Error(`${name} from ${source} is not the one this aify-env was tested with`);
      return pack;
    };
    return { 'aify-env': packed('aify-env', this.#from), 'aify-wrapper': packed('aify-wrapper', wrapper.source, wrapper.digest) };
  }

  #within(file) {
    const relative = path.relative(real(this.#root) ?? this.#root, real(file) ?? file);
    return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
  }

  /** Every name of ours in the command folder that holds somebody else's file stops the install before it changes anything. */
  #refuseForeignFiles(sources) {
    const foreign = NAMES.flatMap((name) => [...sources[name].bins].flatMap(([command, script]) => this.#foreign(command, typeOf(script))));
    const paths = path.join(this.#commandsDir, PATHS_FILE);
    if (fs.existsSync(paths) && !this.#ownPathsFile(paths)) foreign.push(paths);
    if (foreign.length) throw new Error(`these files are not from this install, so nothing was changed:\n${foreign.map((file) => `  ${file}`).join('\n')}`);
  }

  /** The bash for commands that need one, found before anything is changed. */
  #bashFor(sources) {
    if (!NAMES.some((name) => [...sources[name].bins.values()].some((script) => typeOf(script) === 'bash'))) return {};
    const bash = resolveExecutable('bash', { pathValue: this.#env.PATH });
    if (!path.isAbsolute(bash)) throw new Error('bash was not found on PATH, and a command of aify-wrapper needs it');
    // Git for Windows has two. The one in usr/bin finds no other program of Git when cmd.exe starts it; the one in bin does.
    const whole = path.resolve(path.dirname(bash), '..', '..', 'bin', 'bash.exe');
    return { bash: this.#platform === 'win32' && fs.existsSync(whole) ? whole : bash };
  }

  #foreign(command, type) {
    const texts = commandFiles(command, type, this.#platform);
    const started = this.#platform === 'win32' ? ['', '.cmd', '.ps1', ...(this.#env.PATHEXT ?? '.COM;.EXE;.BAT').toLowerCase().split(';')] : [''];
    return [...new Set(started)].map((end) => command + end).filter((base) => {
      const file = path.join(this.#commandsDir, base);
      if (!fs.lstatSync(file, { throwIfNoEntry: false })) return false;
      const isFile = fs.lstatSync(file).isFile();
      return !isFile || !(sha256(file) === this.#before?.commands[command]?.files[base] || fs.readFileSync(file, 'utf8') === texts[base]);
    }).map((base) => path.join(this.#commandsDir, base));
  }

  /** The recorded one, or one an install that was stopped before its record left: it names a Node of ours. */
  #ownPathsFile(file) {
    if (!fs.lstatSync(file).isFile()) return false;
    if (sha256(file) === this.#before?.paths.sha256) return true;
    const node = /^node=(.+)$/m.exec(fs.readFileSync(file, 'utf8'))?.[1].trim();
    return node !== undefined && this.#within(path.resolve(this.#commandsDir, node));
  }

  /** The Node that runs this, copied with its npm; or the recorded copy when that is what runs this. */
  async #ownNode() {
    const running = real(process.execPath), version = process.versions.node, windows = this.#platform === 'win32';
    const folder = path.join(this.#root, 'node', version), file = path.join(folder, ...(windows ? ['node.exe'] : ['bin', 'node']));
    const npm = path.join(folder, ...(windows ? [] : ['lib']), 'node_modules', 'npm');
    const own = { version, path: file, npmCli: path.join(npm, 'bin', 'npm-cli.js') };
    if (!fs.existsSync(folder)) {
      const partial = `${folder}.${process.pid}.partial`, at = (target) => path.join(partial, path.relative(folder, target));
      try {
        this.#say(`copying Node ${version}`);
        fs.rmSync(partial, { recursive: true, force: true }); // an earlier process with this id
        fs.mkdirSync(path.dirname(at(file)), { recursive: true });
        fs.copyFileSync(running, at(file));
        await cp(npmFolder(running, this.#env), at(npm), { recursive: true, verbatimSymlinks: true });
        this.#answers(at(file), ['--version'], `v${version}`);
        this.#answers(at(file), [at(own.npmCli), '--version'], '');
        fs.renameSync(partial, folder);
      } catch (error) {
        fs.rmSync(partial, { recursive: true, force: true });
        throw new Error(`the copy of Node ${version} could not be made: ${error.message}`);
      }
    }
    // One version can come in two builds. The copy the record vouches for is as good as the running one.
    const digest = sha256(file), { path: named, sha256: recorded } = this.#before?.node ?? {};
    if (digest !== sha256(running) && !(named === file && recorded === digest)) {
      throw new Error(`${folder} holds another build of Node ${version}, and no record names it. End every program that runs from it, delete that folder, and run the install again`);
    }
    return { ...own, sha256: digest };
  }

  #answers(program, args, expected) {
    const { status, stdout, stderr, error } = spawnSync(program, args, { env: this.#env, encoding: 'utf8', timeout: 60_000 });
    if (status !== 0 || (expected && stdout.trim() !== expected)) throw new Error(`${path.basename(args[0])} answered ${JSON.stringify((stderr || stdout || error?.message || '').trim().slice(0, 200))}`);
  }

  /** Both packages from their archives into a new folder, or the recorded folder when it already holds exactly them. */
  #ownPackages(node, sources) {
    const at = (prefix, name) => path.join(prefix, ...(this.#platform === 'win32' ? [] : ['lib']), 'node_modules', name);
    const holds = (prefix) => NAMES.every((name) => { try { return payloadDigest(at(prefix, name)) === sources[name].digest; } catch { return false; } });
    let npmPrefix = this.#before?.npmPrefix;
    if (!npmPrefix || !holds(npmPrefix)) {
      npmPrefix = path.join(this.#root, 'packages', stamp(this.#now()));
      fs.mkdirSync(path.dirname(npmPrefix), { recursive: true });
      fs.mkdirSync(npmPrefix); // never one that is there
      this.#say(`installing ${NAMES.join(' and ')} into ${npmPrefix}`);
      const env = { ...this.#env, PATH: [path.dirname(node.path), this.#env.PATH].join(path.delimiter) };
      const { status } = spawnSync(node.path, [node.npmCli, 'install', '-g', '--prefix', npmPrefix, '--no-audit', '--no-fund', '--', ...NAMES.map((name) => sources[name].archive)],
        { env, stdio: ['ignore', 'inherit', 'inherit'] });
      if (status !== 0 || !holds(npmPrefix)) {
        fs.rmSync(npmPrefix, { recursive: true, force: true });
        throw new Error(status === 0 ? 'npm did not install the packages it was given' : `npm could not install the packages (${status})`);
      }
    }
    return { npmPrefix, roots: Object.fromEntries(NAMES.map((name) => [name, at(npmPrefix, name)])) };
  }

  #commandsOf(roots) {
    return NAMES.flatMap((name) => [...readBins(roots[name], name)].map(([command, script]) => ({ command, package: name, type: typeOf(script), script: path.join(roots[name], script) })));
  }

  #writePaths(programs, commands) {
    const text = pathsText({ ...programs, ...Object.fromEntries(commands.map(({ command, script }) => [command, script])) }, this.#commandsDir, this.#platform);
    fs.mkdirSync(this.#commandsDir, { recursive: true });
    replace(path.join(this.#commandsDir, PATHS_FILE), text);
  }

  #writeCommands(commands) {
    for (const { command, type } of commands) {
      for (const [base, text] of Object.entries(commandFiles(command, type, this.#platform))) {
        const file = path.join(this.#commandsDir, base);
        if (!fs.existsSync(file)) replace(file, text, 0o755);
      }
    }
  }

  #writeRecord(node, npmPrefix, commands) {
    const at = (base) => sha256(path.join(this.#commandsDir, base));
    replace(path.join(this.#root, 'stack.json'), `${JSON.stringify({
      version: 1,
      node: { version: node.version, path: node.path, sha256: node.sha256 },
      npmPrefix,
      commandsDir: this.#commandsDir,
      paths: { sha256: at(PATHS_FILE) },
      commands: Object.fromEntries(commands.map(({ command, ...row }) => [command,
        { ...row, files: Object.fromEntries(Object.keys(commandFiles(command, row.type, this.#platform)).map((base) => [base, at(base)])) }])),
    }, null, 2)}\n`);
  }
}

const typeOf = (script) => (script.endsWith('.sh') ? 'bash' : 'node');

/** Whole or not at all: written beside the file, then renamed over it. One name for all runs, so a stopped one leaves nothing for good. */
function replace(file, text, mode) {
  const next = `${file}.new`;
  try { fs.writeFileSync(next, text, { flag: 'w', mode }); fs.renameSync(next, file); }
  catch (error) { fs.rmSync(next, { force: true }); throw error; }
}
