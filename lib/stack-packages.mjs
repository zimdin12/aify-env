// A package as the stack installs it: packed into a private folder, read, and known by the bytes of its files.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { gitCheckout } from './install-chain-host.mjs';
import { resolveExecutable } from './interpreter.mjs';
import { wrapperGitPin } from './wrapper-pin.mjs';

const stat = (file) => fs.lstatSync(file, { throwIfNoEntry: false });

/** The lowest minor version of each major one. A major version is added once aify-env's full suite passed on it. */
const LOWEST = { 22: 20, 24: 11, 26: 13 };

/** Why the stack cannot be installed with this Node, or "". */
export function supportedNode(version) {
  const [major, minor] = version.split('.').map(Number);
  if (Object.hasOwn(LOWEST, major) && minor >= LOWEST[major]) return '';
  return `Node ${version} is not supported: use a later Node ${Object.keys(LOWEST).join(', ')}, at least ${Object.entries(LOWEST).map((each) => each.join('.')).join(', ')}`;
}

/** npm's own folder: beside this Node, or the one the npm on PATH is started from. */
export function npmFolder(node, env) {
  const folder = path.dirname(node), onPath = resolveExecutable('npm', { pathValue: env.PATH });
  const near = [path.join(folder, 'node_modules', 'npm'), path.join(folder, '..', 'lib', 'node_modules', 'npm'),
    ...(path.isAbsolute(onPath) ? [path.join(path.dirname(onPath), 'node_modules', 'npm'), path.resolve(path.dirname(fs.realpathSync(onPath)), '..')] : [])];
  const found = near.find((each) => fs.existsSync(path.join(each, 'bin', 'npm-cli.js')));
  if (!found) throw new Error('npm was not found, beside this Node or on PATH');
  return found;
}

/** The commands a package declares: name -> its script, relative to the package and checked to be a file in it. */
export function readBins(root, name) {
  const file = path.join(root, 'package.json');
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (manifest?.name !== name || !manifest.bin || Array.isArray(manifest.bin) || typeof manifest.bin !== 'object') {
    throw new Error(`${file} does not declare ${name} and its commands`);
  }
  const bins = Object.entries(manifest.bin).map(([command, script]) => {
    const parts = typeof script === 'string' ? script.replace(/^\.\//, '').split('/') : [];
    if (!/^[a-z0-9][a-z0-9-]*$/.test(command) || !parts.length || parts.some((part) => !/^[a-z0-9_-][a-z0-9_.-]*$/i.test(part))) {
      throw new Error(`${file} declares an invalid command ${JSON.stringify(command)}`);
    }
    if (!stat(path.join(root, ...parts))?.isFile()) throw new Error(`${file} declares ${command} without its script`);
    return [command, parts.join('/')];
  });
  if (!bins.length) throw new Error(`${file} declares no commands`);
  return new Map(bins);
}

/** The package's files as one hash, without what npm installs into it and Python's leftovers. */
export function payloadDigest(root) {
  const walk = (dir, prefix = '') => fs.readdirSync(dir).sort().flatMap((name) => {
    if (!prefix && name === 'node_modules') return [];
    const file = path.join(dir, name), relative = prefix + name, found = stat(file);
    // npm's files list can include bytecode that Python generated inside a shipped source directory.
    if ((found?.isDirectory() && name === '__pycache__') || (found?.isFile() && name.endsWith('.pyc'))) return [];
    if (found?.isDirectory()) return walk(file, `${relative}/`);
    if (!found?.isFile()) throw new Error(`${file} is neither a file nor a folder`);
    return [[relative, createHash('sha256').update(fs.readFileSync(file)).digest('hex')]];
  });
  return createHash('sha256').update(JSON.stringify(walk(root))).digest('hex');
}

/**
 * What the installed package at `root` declares and cannot use, by name; also for an aify-env that it brings itself.
 * An optional one is loaded too: npm leaves a native package in place, not built, when it did not run its install script.
 */
export function missingDependencies(root) {
  const { dependencies, optionalDependencies = {} } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const missing = Object.keys({ ...dependencies, ...optionalDependencies }).flatMap((name) => {
    let folder = root;
    const at = () => path.join(folder, 'node_modules', name);
    while (!fs.existsSync(path.join(at(), 'package.json'))) {
      if (folder === path.dirname(folder)) return [name];
      folder = path.dirname(folder);
    }
    return name === 'aify-env' ? missingDependencies(at()) : [];
  });
  const present = Object.keys(optionalDependencies).filter((name) => !missing.includes(name));
  if (!present.length) return missing;
  const load = "for (const name of process.argv.slice(1)) try { require(name); } catch { require('fs').writeSync(1, `${name}\\n`); } process.exit();";
  const loaded = spawnSync(process.execPath, ['-e', load, ...present], { cwd: root, encoding: 'utf8' });
  return [...missing, ...(loaded.status === 0 ? loaded.stdout.split(/\r?\n/).filter(Boolean) : present)];
}

/**
 * Pack `source`, a folder or aify-wrapper's pinned commit, into `scratch`, which is empty and only ours.
 *
 * @returns {{archive: string, bins: Map<string, string>, digest: string}}
 */
export function packPackage({ name, source, scratch, env = process.env }) {
  const pin = wrapperGitPin(source);
  // npm 10's Git fetcher cannot pack a hosted commit. Pack its exact, read-back checkout instead.
  const input = pin ? path.join(scratch, 'source') : path.resolve(source);
  if (pin) {
    const checkout = gitCheckout(pin.repo, pin.revision, input, { env, exact: true });
    if (!checkout.ok) throw new Error(`could not check out ${source}: ${checkout.problem}`);
    if (checkout.head !== pin.revision) throw new Error(`checked out ${checkout.head}, not the pinned ${pin.revision}`);
  }
  const packed = spawnSync(process.execPath, [path.join(npmFolder(process.execPath, env), 'bin', 'npm-cli.js'),
    'pack', '--ignore-scripts', '--json', '--pack-destination', scratch, '--', input], { env, encoding: 'utf8' });
  if (packed.status !== 0) throw new Error(`npm could not pack ${source}: ${(packed.stderr || packed.error?.message || '').trim().slice(-300)}`);
  // A list up to npm 11, and an object with the packages' names as its keys from npm 12.
  const [report, ...more] = Object.values(JSON.parse(packed.stdout));
  if (more.length || report?.name !== name || !/^[a-z0-9_.+-]+\.tgz$/i.test(report.filename)) throw new Error(`npm did not pack ${name} from ${source}`);
  if (spawnSync('tar', ['-xf', report.filename], { cwd: scratch, env }).status !== 0) throw new Error('tar could not read the package npm made; check that tar is installed');
  const root = path.join(scratch, 'package');
  return { archive: path.join(scratch, report.filename), bins: readBins(root, name), digest: payloadDigest(root) };
}
