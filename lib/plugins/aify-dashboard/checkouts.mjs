// Which folders are other checkouts of a watched project's repository, so that a file touched in one counts for the
// project (aify-dashboard docs/FILE-ACTIVITY-CONTRACT-v1.md, "Checkouts").
//
// A REPOSITORY ALREADY LISTS ITS LINKED WORKTREES. `<shared git directory>/worktrees/<name>/gitdir` holds one line: the
// path of that worktree's `.git` file. Reading those lines runs no git and opens nothing in the worktree itself, which
// may be outside the grant: only its name is used, and only when a file already being reported is under it.
//
// THE SAME RULE AS FOR REFS (git-dir-contents.mjs): nothing on the way is a link and no file has a second name, so what
// is read is this repository's own. Here that costs one entry, not the folder: a line that cannot be trusted is left
// out, and its files are placed as if this file did not exist.

import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { watchRootsFrom, withinWatchRoots } from "./host-functions.mjs";
import { isWindowsMountPath } from "./wsl-location.mjs";

/** The dashboard's bound on one path. A line over it is not read: an entry carrying it would have the whole batch refused. */
const MAX_PATH_BYTES = 16 * 1024;

/** The folders of the linked worktrees a shared git directory lists, as git wrote them. */
export function linkedWorktrees(commonDir, { lstat = lstatSync, readdir = readdirSync, readFile = readFileSync } = {}) {
  const list = join(commonDir, "worktrees");
  let names;
  try {
    if (!lstat(list).isDirectory()) return [];
    names = readdir(list);
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    try {
      const entry = join(list, name);
      const file = join(entry, "gitdir");
      if (!lstat(entry).isDirectory()) return [];
      const found = lstat(file);
      if (!found.isFile() || found.nlink > 1 || found.size > MAX_PATH_BYTES) return [];
      const text = String(readFile(file, "utf8")).trim();
      // git writes a path relative to the entry when `worktree.useRelativePaths` is set.
      const dotGit = isAbsolute(text) ? text : resolve(entry, text);
      return basename(dotGit) === ".git" ? [dirname(dotGit)] : [];
    } catch {
      return [];
    }
  });
}

/** A path as this host's file system compares it. */
const plain = (path) => (sep === "\\" ? path.replaceAll("/", "\\").toLowerCase() : path);

/**
 * The top of a watched folder's working tree, spelled the way the project is registered, or null when that spelling
 * does not lead to it. The project can be a folder inside its repository, and the registered path can go through a
 * junction, so the part below the top is taken from the real paths and cut from the registered one.
 */
export function registeredTop({ path, real, toplevel }) {
  const below = relative(toplevel, real);
  const spelled = path.replace(/[\\/]+$/, "");
  if (below === "") return spelled || null;
  if (below.startsWith("..") || isAbsolute(below)) return null;
  const tail = `${sep}${below}`;
  return plain(spelled).endsWith(plain(tail)) ? spelled.slice(0, -tail.length) || null : null;
}

/**
 * The checkouts one batch needs: `{root, sameAs}` for each linked worktree that holds one of its files.
 *
 * A PROJECT'S OWN FOLDER IS NEVER A CHECKOUT OF ANOTHER. A worktree can be registered as a project of its own, and its
 * files are that project's; so a worktree holding any listed folder is left out.
 *
 * TWO WATCHED CHECKOUTS OF ONE REPOSITORY: the main one speaks for its worktrees. With only linked ones watched there
 * is no saying which project a third belongs to, so none is named.
 *
 * @param {string[]} files     the canonical paths in the batch
 * @param {{path: string, real: string, toplevel: string, gitDir: string, commonDir: string}[]} folders  watched, as last judged
 * @param {string[]} listed    every folder the dashboard lists for this host, watched or not
 * @param {{platform: string, wsl?: object|null, worktrees?: typeof linkedWorktrees}} how
 */
export function checkoutsFor(files, folders, listed, { platform, wsl = null, worktrees = linkedWorktrees }) {
  if (files.length === 0) return [];
  const repositories = new Map();
  for (const folder of folders) {
    const top = registeredTop(folder);
    if (top === null) continue;
    const tops = repositories.get(folder.commonDir) ?? { main: new Map(), linked: new Map() };
    const kind = folder.gitDir === folder.commonDir ? tops.main : tops.linked;
    // Two projects in one checkout can spell its top differently; the first one registered is sent.
    if (!kind.has(plain(top))) kind.set(plain(top), top);
    repositories.set(folder.commonDir, tops);
  }
  const found = new Map();
  for (const [commonDir, { main, linked }] of repositories) {
    const tops = main.size > 0 ? main : linked;
    if (tops.size !== 1) continue;
    const [sameAs] = tops.values();
    for (const root of worktrees(commonDir)) {
      if (isWindowsMountPath(root, wsl)) continue;
      // The grant's own comparison, which takes a folder in the spelling it normalises to.
      const { roots } = watchRootsFrom(JSON.stringify({ watchRoots: [root] }), platform);
      const holds = (path) => withinWatchRoots(path, roots, platform);
      if (files.some(holds) && !listed.some(holds)) found.set(root, { root, sameAs });
    }
  }
  return [...found.values()];
}
