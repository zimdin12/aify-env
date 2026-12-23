// WHICH CODE IS RUNNING, as opposed to which release it claims to be.
//
// THE INCIDENT, 2026-08-28. A shutdown hang was fixed, the operator restarted aify-env, and reported
// "still same old version". They were reading the banner, and the banner was right to say what it
// said: `aify-env ${version}`, where version is the `VERSION` file. That file had not changed,
// because a bug fix is not a release. Two builds three days apart printed the same line, so the one
// indicator on the screen could not answer the only question being asked -- am I running the fix?
//
// The daemon already reported the right SHAPE of thing: the banner reads `version` out of the running
// process's own `/health`, not off disk, so it genuinely describes the running process. Only the
// FIELD was wrong. This adds the field that moves.
//
// A CONTENT HASH, NOT A GIT SHA. Three reasons, in order of how much they matter here:
//
//   * It answers the question actually being asked. "Is the process running the code on my disk?" is
//     a question about bytes, and a commit sha cannot answer it while the working tree is dirty --
//     which is the state a fix is IN for the minutes before it is committed, and exactly when the
//     operator restarts to try it.
//   * It needs no build step. aify-comms stamps a sha with `scripts/stamp.sh` because its code ships
//     inside a container with no repo root. aify-env is run from a checkout by npm link, or from a
//     published package with no `.git` at all; a stamp would be a step to forget in one case and
//     impossible in the other.
//   * It cannot go stale. A stamp is written by a command somebody runs; this is computed from the
//     files being loaded, at the moment they are loaded.
//
// The cost is that the value does not name a commit. That is a real loss and it is paid for by the
// pairing: the banner shows what the RUNNING daemon loaded, `aify-env --version` shows what is on
// DISK now, and they are computed the same way. Equal means current. Different means restart. Neither
// number has to mean anything on its own for that comparison to be exact.

import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join as joinPath } from "node:path";

/** How many hex characters of the digest to show. Long enough not to collide in practice, short
 *  enough to read off a screen and compare by eye, which is the only thing anyone does with it. */
export const BUILD_ID_LENGTH = 8;

/**
 * A short, stable identity for a set of source files.
 *
 * ORDER-INDEPENDENT BY CONSTRUCTION: the paths are sorted before hashing, so a directory listing that
 * comes back in a different order on a different filesystem still produces the same build. A hash
 * that changed with the readdir order would report a fresh build on every host and mean nothing.
 *
 * THE PATH IS HASHED WITH THE CONTENT. Renaming a module changes the build, which is correct -- the
 * loaded program is different -- and it stops two files swapping names from being invisible.
 *
 * @param {string[]} paths      absolute paths, in any order
 * @param {(path: string) => string} read
 * @param {(path: string) => string} [name] path -> the name to hash, so a caller can hash a stable
 *                                          relative name rather than an absolute one that differs per
 *                                          machine. Without it the same code installed in two places
 *                                          reports two builds.
 * @returns {string} lowercase hex, BUILD_ID_LENGTH characters
 */
export function buildIdentity(paths, read, name = (path) => path) {
  const digest = createHash("sha256");
  for (const path of [...paths].sort()) {
    // The NAME first, then a separator that cannot occur in either, then the bytes. Concatenating
    // without one lets a file called "ab" with content "c" hash the same as "a" with content "bc".
    digest.update(name(path));
    digest.update(String.fromCharCode(0));
    digest.update(read(path));
    digest.update(String.fromCharCode(0));
  }
  return digest.digest("hex").slice(0, BUILD_ID_LENGTH);
}

/**
 * The files that make up this program, DERIVED from what is on disk rather than listed.
 *
 * A list would be a second place to remember: a module added to `lib/` and forgotten here would be
 * loaded by the daemon and absent from its build, so changing it would report no change -- the exact
 * failure this whole module exists to end, reintroduced one directory down.
 *
 * IT WAS REINTRODUCED ONE DIRECTORY DOWN. Measured 2026-09-03: this listed `lib/*` NON-RECURSIVELY
 * and one file out of `bin/`, so the whole of `lib/plugins/` -- the aify-comms plugin, its API
 * client, its claim pass and its terminal-control pass, which is where a day of work lived -- was
 * invisible. Four commits changed the running program and the build id did not move once. The
 * operator restarts and compares that number to decide whether the restart took, so the one
 * instrument on the critical path was answering about a subset of the program.
 *
 * The docstring above predicted this exactly, which is the argument for walking rather than naming:
 * every rule about what to include is a rule somebody has to remember at the moment they add a
 * directory, and nobody does.
 *
 * @param {string} root        the package root
 * @param {(dir: string) => Array<{name: string, isDirectory: () => boolean}>} list  a directory
 *        reader returning DIRENTS -- `readdirSync(dir, {withFileTypes: true})`. Dirents rather than
 *        names because recursion needs to tell a directory from a file, and a caller that answers
 *        that with a second stat can disagree with the listing it came from.
 * @param {(...parts: string[]) => string} join
 * @returns {{files: string[], complete: boolean}} the paths found, and whether every directory
 *          was readable. An INCOMPLETE walk is not a smaller program, it is an unanswered
 *          question, and the caller must not hash it into a confident answer.
 */
export function sourceFiles(root, list, join) {
  const found = [];
  let complete = true;
  const walk = (dir) => {
    let entries;
    try {
      entries = list(dir);
    } catch (error) {
      // A directory this process cannot read contributes nothing rather than throwing -- a build
      // id that could not be computed would take the daemon down at boot, which is a far worse
      // failure. But the CALLER MUST KNOW, because a hash over a subset is indistinguishable
      // from a hash over changed code, and the reader's remedy for `different` is a restart that
      // reaps this host's managed workers.
      //
      // ABSENT IS NOT UNREADABLE. A directory that is not there contributes nothing and the answer
      // is still COMPLETE -- a package with no `bin/` is a smaller program, not an unmeasured one.
      // A directory that exists and refuses to be read is the unanswered question. `readdirSync`
      // tells them apart by code, and conflating them would make every such package report `null`
      // for ever.
      if (error?.code !== "ENOENT") complete = false;
      return;
    }
    for (const entry of entries || []) {
      const name = typeof entry === "string" ? entry : entry?.name;
      if (!name || name === "node_modules") continue;
      const full = join(dir, name);
      const isDir = typeof entry === "object" && typeof entry.isDirectory === "function"
        ? entry.isDirectory()
        : false;
      if (isDir) walk(full);
      else if (name.endsWith(".mjs") || name.endsWith(".js")) found.push(full);
    }
  };
  // BOTH TREES. `bin/` holds the entry point -- its wiring, dependency bag and signal handlers are
  // the program as much as any module -- and also the doctor, the TUI and the credential command,
  // each of which is code an operator runs and would want to know the version of.
  walk(join(root, "lib"));
  walk(join(root, "bin"));
  return { files: found, complete };
}

/** How long a disk reading stays good. See `PackageBuild.onDisk`. */
export const DISK_BUILD_CACHE_MS = 10_000;

/**
 * This package's build identity, both halves of it, from ONE recipe.
 *
 * The comparison at the top of this file -- `Equal means current. Different means restart.` -- is
 * exact ONLY because both numbers are computed the same way. Writing the recipe out twice, once for
 * boot and once for disk, is therefore not a style question: two copies agree until somebody edits
 * one, and then the comparison keeps producing a verdict that no longer means anything. Composing
 * the walk, the read and the naming here makes divergence impossible rather than unlikely.
 *
 * `boot` IS READ ONCE, IN THE CONSTRUCTOR, and that is the whole point of it: it is the identity of
 * the files this process actually loaded. A boot value recomputed later would report whatever is on
 * disk now, which is the one answer that cannot tell an operator whether to restart.
 *
 * EVERY DEPENDENCY IS INJECTED so this can be exercised without touching a real tree -- and because
 * the only other home for it, `bin/aify-env.mjs`, cannot be imported at all: importing it starts the
 * daemon, which supersedes the running one and reaps its workers.
 */
export class PackageBuild {
  #root;
  #list;
  #read;
  #join;
  #now;
  #cacheMs;
  #boot;
  #cached;

  /**
   * @param {object} deps
   * @param {string} deps.root      the package root
   * @param {(dir: string) => Array<{name: string, isDirectory: () => boolean}>} deps.list
   * @param {(path: string) => string} deps.read
   * @param {(...parts: string[]) => string} deps.join
   * @param {() => number} [deps.now]
   * @param {number} [deps.cacheMs]
   */
  constructor({ root, list, read, join, now = () => Date.now(), cacheMs = DISK_BUILD_CACHE_MS }) {
    this.#root = root;
    this.#list = list;
    this.#read = read;
    this.#join = join;
    this.#now = now;
    this.#cacheMs = cacheMs;
    // `null` SURVIVES HERE TOO. A process that could not read its own source at boot has no
    // identity to report, and inventing one would make every later comparison a lie. The
    // advertisement omits the field rather than sending an identity nothing computed.
    //
    // AND IT MUST NOT THROW. `sourceFiles` guards the LISTING, but `buildIdentity` calls `read`
    // unguarded and the daemon passes a raw `readFileSync`. This runs while a top-level `const` in
    // `bin/aify-env.mjs` is being evaluated, so a throw is an unhandled module-evaluation error:
    // aify-env does not start AT ALL, and neither does `--version`, `doctor` or the TUI. A
    // dangling symlink named `*.mjs` under `lib/` does it deterministically -- the walk sees a
    // non-directory and `readFileSync` throws ENOENT every time -- and npm-link installs make one
    // entirely plausible. `onDisk()` was guarded from the first line; this was not.
    this.#boot = this.#safeIdentity();
    this.#cached = { at: this.#now(), value: this.#boot };
  }

  /** What this process LOADED. Fixed for the life of the process. */
  get boot() {
    return this.#boot;
  }

  /**
   * What is on disk NOW.
   *
   * CACHED, because this is asked on every heartbeat and answered by hashing every source file in
   * the package. The window is short enough that an operator who has just pulled sees it on the
   * next beat, and long enough that a fleet of beats does not re-hash the package continuously.
   *
   * NEVER THROWS, and answers `boot` when it cannot read. That direction is deliberate: an
   * unreadable tree then reads as `current` rather than as `restart me`, and an operator who acts
   * on a spurious restart loses the agents that were running.
   */
  onDisk() {
    const at = this.#now();
    if (at - this.#cached.at < this.#cacheMs) return this.#cached.value;
    const value = this.#safeIdentity();
    // AN ABSENCE FALLS BACK TO BOOT, which reads as `current`. See the constructor for why zero
    // files is an absence, and why this direction is the safe one.
    this.#cached = { at, value: value ?? this.#boot };
    return this.#cached.value;
  }

  /** `#identity()` that can never throw. Both halves need it, for different reasons. */
  #safeIdentity() {
    try {
      return this.#identity();
    } catch {
      return null;
    }
  }

  /**
   * THE ONE RECIPE. Both halves above are this, called at different moments.
   *
   * `null` WHEN THE WALK FOUND NOTHING, because zero files is an absence and not an identity.
   * `sourceFiles` swallows a directory it cannot read on purpose, so an unreadable tree does not
   * throw -- it yields `[]`, and hashing nothing returns the sha256 of the empty string, which is
   * a well-formed build id that differs from every real one. A host whose package directory went
   * briefly unreadable would then advertise `different`, and the reader's verdict is `restart`.
   * Restarting this daemon reaps its managed workers, so the cost of that false alarm is a fleet.
   */
  #identity() {
    const scan = sourceFiles(this.#root, this.#list, this.#join);
    // AN INCOMPLETE WALK IS AN ABSENCE, exactly like an empty one, and this is the commoner case:
    // the `lib` and `bin` walks are independent and every subdirectory is its own chance to fail.
    // A hash over a subset is a well-formed eight-hex digest that DIFFERS from the real one, so
    // the service reads `stale` and the badge sends the operator to restart -- reaping the workers
    // of a host that was running current code all along.
    if (!scan.complete || scan.files.length === 0) return null;
    return buildIdentity(
      scan.files,
      this.#read,
      // Hashed under its path RELATIVE to the package, so the same code installed in two places
      // reports the same build. An absolute path would make every install look different.
      (path) => path.slice(this.#root.length).split(String.fromCharCode(92)).join("/"),
    );
  }
}

/** The build identity of the package in this folder. The daemon and the doctor both ask here, so their answers compare. */
export const packageBuildAt = (root) => new PackageBuild({
  root,
  // DIRENTS, so the walk can tell a directory from a file. Names alone made it non-recursive,
  // which left the whole of `lib/plugins/` out of the build id for four commits.
  list: (dir) => readdirSync(dir, { withFileTypes: true }),
  read: (path) => readFileSync(path, "utf8"),
  join: joinPath,
});
