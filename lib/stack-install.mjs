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
import { scriptBash } from './interpreter.mjs';
import { createWhole, removeIfStill } from './lock-break.mjs';
import { observedBirth, originalBirthState } from './process-birth.mjs';
import { ProcessIdentityProbe } from './process-identity.mjs';
import { missingDependencies, npmFolder, packPackage, payloadDigest, readBins, supportedNode } from './stack-packages.mjs';
import { PATHS_FILE, commandFiles, pathsText } from './stack-commands.mjs';
import { packageRoot, readStackRecord, stackRoot } from './stack-record.mjs';

const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NAMES = ['aify-env', 'aify-wrapper'];
/** In a packages folder that no record names, because somebody said no: it is whole, and the next install may use it. */
const WHOLE = 'whole';
const sha256 = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const stamp = (now) => now.toISOString().replace(/[-:]|\.\d+/g, '');
const real = (file) => { try { return fs.realpathSync.native(file); } catch { return null; } };

export class StackInstall {
  #env; #home; #root; #commandsDir; #platform; #say; #now; #from; #stamp; #before; #foreign = new Set();

  /** `from` is the aify-env that is installed: the one this file belongs to, unless a test names its own. */
  constructor({ env = process.env, home = os.homedir(), platform = process.platform, say = () => {}, now = () => new Date(), from = HERE } = {}) {
    this.#env = onePath(env, platform); this.#home = home; this.#platform = platform; this.#say = say; this.#now = now; this.#from = from;
    this.#root = stackRoot({ env, home, platform });
    this.#commandsDir = path.join(home, '.local', 'bin');
  }

  /**
   * @param {object} what
   * @param {{source: string, digest: string|null}} what.wrapper aify-wrapper's source, and the hash its files must have
   * @param {boolean} [what.link] name this aify-env checkout in place, instead of a copy of it
   * @param {string} [what.linkWrapper] an aify-wrapper checkout to name in place
   * @param {boolean} [what.takeOver] move files of our names that are not ours to the backup folder
   * @param {(installed: object) => Promise<boolean>} [what.admit] asked when the new folders are whole and no command names
   *   them yet, so a no leaves the commands and the record as they were
   * @returns {Promise<{node: string, envRoot: string, wrapperRoot: string}|null>} the Node and where the two packages are now, or null after a no
   */
  async install({ wrapper, link = false, linkWrapper, takeOver = false, admit = async () => true }) {
    const problem = supportedNode(process.versions.node);
    if (problem) throw new Error(problem);
    this.#stamp = stamp(this.#now());
    fs.mkdirSync(this.#root, { recursive: true });
    const unlock = this.#lock();
    let scratch;
    try {
      scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'aify-stack-install-'));
      this.#before = this.#recordBefore(); // again, now that no other install writes it
      const sources = this.#sources({ wrapper, link, linkWrapper, scratch });
      this.#findForeignFiles(sources, takeOver);
      const bash = this.#bashFor(sources);
      const node = await this.#ownNode();
      const { npmPrefix, roots } = this.#ownPackages(node, sources);
      const installed = { node: node.path, envRoot: roots['aify-env'], wrapperRoot: roots['aify-wrapper'] };
      if (!(await admit(installed))) {
        if (npmPrefix) fs.writeFileSync(path.join(npmPrefix, WHOLE), '');
        return null;
      }
      const commands = this.#commandsOf(roots);
      this.#writePaths({ node: node.path, ...bash }, commands);
      this.#writeCommands(commands);
      this.#writeRecord(node, npmPrefix, commands);
      return installed;
    } finally {
      unlock();
      if (scratch) this.#tidy(scratch);
    }
  }

  /** Delete a folder of ours that is of no more use. One that will not go is a line, never the install's result. */
  #tidy(folder) {
    try { fs.rmSync(folder, { recursive: true, force: true }); }
    catch (error) { this.#say(`${folder} could not be deleted (${error.code}) and is of no use; delete it when you like`); }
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
      this.#say(`${error.message.split(';')[0]}; it is written again, and both packages are installed as copies. For a linked checkout, give --link again`);
      return null;
    }
  }

  /** Is the aify-env this runs from a checkout that the record names in place? */
  get linked() {
    if (this.#before === undefined) this.#before = this.#recordBefore();
    const script = this.#script('aify-env');
    return script !== '' && !this.#within(script) && real(script) === real(path.join(this.#from, readBins(this.#from, 'aify-env').get('aify-env')));
  }

  #script(name) { return Object.values(this.#before?.commands ?? {}).find((row) => row.package === name)?.script ?? ''; }

  /** Each package packed, so what is installed never names the folder it came from; or a checkout, named in place. */
  #sources({ wrapper, link, linkWrapper, scratch }) {
    const packed = (name, source, digest) => {
      const folder = path.join(scratch, name);
      fs.mkdirSync(folder);
      const pack = packPackage({ name, source, scratch: folder, env: this.#env });
      if (digest && pack.digest !== digest) throw new Error(`${name} from ${source} is not the one this aify-env was tested with (${wrapper.source})`);
      return pack;
    };
    // A checkout that the record names stays linked, so a forgotten flag does not turn it into a copy.
    const env = link || this.linked, before = this.#script('aify-wrapper');
    const checkout = linkWrapper ? path.resolve(linkWrapper) : env && before && !this.#within(before) ? packageRoot(before, 'aify-wrapper') : null;
    // A linked aify-wrapper has to be the tested one too, so it is packed and compared, and then named in place.
    const pack = packed('aify-wrapper', checkout ?? wrapper.source, wrapper.digest);
    for (const root of [env && this.#from, checkout].filter(Boolean)) {
      const missing = missingDependencies(root); // npm answers 0 without an optional one here too
      if (missing.length) throw new Error(`the linked checkout ${root} lacks ${missing.join(', ')}.${buildTools(missing, this.#platform)} Run npm install there, and then this install again`);
    }
    return {
      'aify-env': env ? { root: this.#from, bins: readBins(this.#from, 'aify-env') } : packed('aify-env', this.#from),
      'aify-wrapper': checkout ? { root: checkout, bins: pack.bins } : pack,
    };
  }

  #within(file) {
    const relative = path.relative(real(this.#root) ?? this.#root, real(file) ?? file);
    return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
  }

  /** Somebody else's file at a name of ours stops the install before it changes anything, unless it may be taken over. */
  #findForeignFiles(sources, takeOver) {
    const foreign = NAMES.flatMap((name) => [...sources[name].bins].flatMap(([command, script]) => this.#foreignFiles(command, typeOf(script))));
    const paths = path.join(this.#commandsDir, PATHS_FILE);
    if (fs.existsSync(paths) && !this.#ownPathsFile(paths)) foreign.push(paths);
    if (foreign.length && !takeOver) {
      throw new Error(`these files are not from this install, so nothing was changed:\n${foreign.map((file) => `  ${file}`).join('\n')}\nto move them to a backup folder, add --take-over-commands`);
    }
    this.#foreign = new Set(foreign);
  }

  /** Move a file that is taken over to the backup folder, just before its place is written. */
  #setAside(file) {
    if (!this.#foreign.delete(file)) return;
    const backup = path.join(this.#root, 'backup', this.#stamp, path.basename(file));
    fs.mkdirSync(path.dirname(backup), { recursive: true });
    try { fs.renameSync(file, backup); }
    catch (error) {
      if (error.code !== 'EXDEV') throw error; // the data folder can be on another disk
      fs.copyFileSync(file, backup);
      fs.rmSync(file);
    }
    this.#say(`moved ${file} to ${backup}`);
  }

  /** The bash for commands that need one, found before anything is changed. */
  #bashFor(sources) {
    if (!NAMES.some((name) => [...sources[name].bins.values()].some((script) => typeOf(script) === 'bash'))) return {};
    const bash = scriptBash(this.#env, { platform: this.#platform });
    if (!bash) throw new Error(`no bash was found, and a command of aify-wrapper needs it${this.#platform === 'win32' ? '; install Git for Windows' : ''}`);
    return { bash };
  }

  #foreignFiles(command, type) {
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
        this.#tidy(partial);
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

  /** The packages from their archives into a new folder; or a whole folder that is there, when it holds exactly them and all they need. */
  #ownPackages(node, sources) {
    const at = (prefix, name) => path.join(prefix, ...(this.#platform === 'win32' ? [] : ['lib']), 'node_modules', name);
    const copies = NAMES.filter((name) => sources[name].archive);
    const holds = (prefix) => copies.every((name) => { try { return payloadDigest(at(prefix, name)) === sources[name].digest && !missingDependencies(at(prefix, name)).length; } catch { return false; } });
    let npmPrefix = copies.length ? this.#wholeFolders().find(holds) ?? null : null;
    if (copies.length && !npmPrefix) {
      npmPrefix = path.join(this.#root, 'packages', this.#stamp);
      fs.mkdirSync(path.dirname(npmPrefix), { recursive: true });
      fs.mkdirSync(npmPrefix); // never one that is there
      this.#say(`installing ${copies.join(' and ')} into ${npmPrefix}`);
      const env = { ...this.#env, PATH: [path.dirname(node.path), this.#env.PATH].join(path.delimiter) };
      // From npm 12 both have to be allowed: a dependency from git, as aify-wrapper's aify-env is, and by its name a package's
      // install script, which is what builds node-pty.
      const { optionalDependencies = {} } = JSON.parse(fs.readFileSync(path.join(this.#from, 'package.json'), 'utf8'));
      const { status } = spawnSync(node.path, [node.npmCli, 'install', '-g', '--prefix', npmPrefix, '--no-audit', '--no-fund', '--allow-git=all', `--allow-scripts=${Object.keys(optionalDependencies)}`, '--', ...copies.map((name) => sources[name].archive)],
        { env, stdio: ['ignore', 'inherit', 'inherit'] });
      if (status !== 0 || !holds(npmPrefix)) {
        // npm answers 0 when an optional dependency could not be installed, and aify-env starts no agent without node-pty.
        const missing = status === 0 ? [...new Set(copies.flatMap((name) => missingDependencies(at(npmPrefix, name))))] : [];
        this.#tidy(npmPrefix);
        throw new Error(status !== 0 ? `npm could not install the packages (${status})`
          : missing.length ? `npm did not install ${missing.join(', ')}.${buildTools(missing, this.#platform)} Without it aify-env does not work, so nothing was changed`
            : 'npm did not install the packages it was given');
      }
    }
    return { npmPrefix, roots: Object.fromEntries(NAMES.map((name) => [name, sources[name].archive ? at(npmPrefix, name) : sources[name].root])) };
  }

  /** The recorded packages folder, then each one that waits for a yes. A folder of an install that was stopped is neither. */
  #wholeFolders() {
    const packages = path.join(this.#root, 'packages');
    const waiting = fs.existsSync(packages) ? fs.readdirSync(packages).map((time) => path.join(packages, time)).filter((folder) => fs.existsSync(path.join(folder, WHOLE))) : [];
    return [...new Set([this.#before?.npmPrefix, ...waiting].filter(Boolean))];
  }

  #commandsOf(roots) {
    return NAMES.flatMap((name) => [...readBins(roots[name], name)].map(([command, script]) => ({ command, package: name, type: typeOf(script), script: path.join(roots[name], script) })));
  }

  #writePaths(programs, commands) {
    const text = pathsText({ ...programs, ...Object.fromEntries(commands.map(({ command, script }) => [command, script])) }, this.#commandsDir, this.#platform);
    const file = path.join(this.#commandsDir, PATHS_FILE);
    fs.mkdirSync(this.#commandsDir, { recursive: true });
    this.#setAside(file);
    replace(file, text);
  }

  #writeCommands(commands) {
    for (const { command, type } of commands) {
      for (const file of [...this.#foreign].filter((each) => path.parse(each).name === command || path.basename(each) === command)) this.#setAside(file);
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

/** The same variables with PATH under that one name: a copy of Windows' environment can hold it as `Path`. */
function onePath(env, platform) {
  if (platform !== 'win32') return env;
  const others = Object.entries(env).filter(([name]) => name.toUpperCase() !== 'PATH');
  return { ...Object.fromEntries(others), PATH: env.PATH ?? env[Object.keys(env).find((name) => name.toUpperCase() === 'PATH')] };
}

const buildTools = (missing, platform) => (missing.includes('node-pty') && platform !== 'win32'
  ? ' node-pty is built here, which takes python3, make and a C++ compiler. Debian and Ubuntu: sudo apt install python3 build-essential. Fedora: sudo dnf install python3 make gcc-c++. The build also fails when the path of the home folder has a space or an &.' : '');

const typeOf = (script) => (script.endsWith('.sh') ? 'bash' : 'node');

/** Whole or not at all: written beside the file, then renamed over it. One name for all runs, so a stopped one leaves nothing for good. */
function replace(file, text, mode) {
  const next = `${file}.new`;
  try { fs.writeFileSync(next, text, { flag: 'w', mode }); fs.renameSync(next, file); }
  catch (error) { fs.rmSync(next, { force: true }); throw error; }
}
