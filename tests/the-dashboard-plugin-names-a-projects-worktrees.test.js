// A file touched in a linked worktree of a watched project is sent with the checkout it was touched in.
//
// The bug: agents work in worktrees, whose folders are in no project, so the dashboard refused what they read and wrote
// there, and filed the ones kept inside a project's folder under the worktree's path instead of the repository's.
// Real repositories and real `git worktree add` throughout: the file read here is git's own, in git's own words.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";

import "./_dashboard-host-functions.mjs";
import { activityBatch } from "../lib/plugins/aify-dashboard/activity-protocol.mjs";
import { checkoutsFor, linkedWorktrees, registeredTop } from "../lib/plugins/aify-dashboard/checkouts.mjs";
import { GitReader } from "../lib/plugins/aify-dashboard/git-reader.mjs";
import { HeadWatcher } from "../lib/plugins/aify-dashboard/head-watcher.mjs";
import { grantedRoots, watchRootsFrom } from "../lib/watch-roots.mjs";
import { fixture, prerequisite, until } from "./_activity-fixture.mjs";

const PLATFORM = process.platform === "win32" ? "win32" : "linux";
const NAMESPACE = PLATFORM === "win32" ? "windows" : "linux";
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=t", ...args], { cwd, encoding: "utf8" }).trim();
const slashed = (path) => path.replace(/\\/g, "/");

/** A repository `main` with a linked worktree beside it (`side`) and one kept inside it (`main/.trees/inner`). */
function layout(t) {
  const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "aify-dash-worktrees-")));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const main = join(scratch, "main");
  mkdirSync(join(main, "app"), { recursive: true });
  git(main, "init", "-q", "-b", "main");
  writeFileSync(join(main, "app", "a.txt"), "a");
  git(main, "add", ".");
  git(main, "commit", "-q", "-m", "first");
  const add = (path) => { git(main, "worktree", "add", "-q", "--detach", path); return path; };
  return { scratch, main, add, side: add(join(scratch, "side")), inner: add(join(main, ".trees", "inner")) };
}

/** The nearest folder holding them all: `layout` keeps everything under one. */
const above = (folders) => folders.map(dirname).sort((a, b) => a.length - b.length)[0];

/** A real watcher, one tick old, over these folders. */
async function watching(folders, { announced = true, grant = above(folders), refused = /^$/ } = {}) {
  const watcher = new HeadWatcher({
    api: {
      watchList: async (hostKey) => ({ hostKey, ...(announced ? { fileActivityCheckouts: true } : {}),
        projects: folders.map((path, index) => ({ projectId: `p${index}`, name: `n${index}`, root: { fsNamespace: NAMESPACE, path: slashed(path) } })) }),
      reportHead: async ({ head }) => ({ ok: true, ackedHead: head, cursorRevision: 1 }),
    },
    git: new GitReader(),
    machineId: `${PLATFORM}:trees-host`,
    watchRoots: async () => grantedRoots(watchRootsFrom(JSON.stringify({ watchRoots: [grant] }), PLATFORM), [], PLATFORM),
    reporter: "aify-env:trees-host:r",
  });
  await watcher.tick();
  assert.match(watcher.state().problems.join("\n"), refused, "the control: every folder here is watched, but for the one a test refuses");
  return watcher;
}
const said = (checkouts) => checkouts.map(({ root, sameAs }) => [slashed(root), slashed(sameAs)]).sort();

test("a file in a worktree brings that worktree, and only that one; a file in the project brings none", async (t) => {
  const { main, side, inner } = layout(t);
  const watcher = await watching([main]);
  assert.deepEqual(said(watcher.checkoutsFor([join(side, "app", "a.txt")])), [[slashed(side), slashed(main)]]);
  assert.deepEqual(said(watcher.checkoutsFor([join(inner, "new", "b.txt"), join(side, "c.txt"), join(side, "d.txt")])),
    [[slashed(inner), slashed(main)], [slashed(side), slashed(main)]].sort(), "each once, with the one inside the project's folder");
  assert.deepEqual(watcher.checkoutsFor([join(main, "app", "a.txt"), `${side}-other/a.txt`]), [], "a folder whose name only starts the same is another folder");
  assert.deepEqual(watcher.checkoutsFor([]), []);
});

test("a project and a folder in it are one checkout however each is spelled", { skip: PLATFORM !== "win32" && "only Windows compares paths without regard to case and slash" }, async (t) => {
  // The bug (review of 406fb3c): two spellings of one top counted as two checkouts, so none was named and nothing said so.
  const { main, side } = layout(t);
  const app = join(main, "app");
  const otherDrive = (path) => (path[0] === path[0].toUpperCase() ? path[0].toLowerCase() : path[0].toUpperCase()) + path.slice(1);
  for (const [what, folder] of [["the same", slashed(app)], ["backslashes", app], ["the drive in another case", otherDrive(slashed(app))]]) {
    const places = (path) => ({ path, real: path === folder ? app : main, toplevel: main, gitDir: join(main, ".git"), commonDir: join(main, ".git") });
    const listed = [slashed(main), folder];
    assert.deepEqual(checkoutsFor([join(side, "a.txt")], listed.map(places), listed, { platform: PLATFORM }).map(({ root, sameAs }) => [slashed(root), sameAs]),
      [[slashed(side), slashed(main)]], `${what}: named once, spelled as the first is registered`);
  }
});

test("a repository outside the grant is not asked for its worktrees", async (t) => {
  const { scratch, add, side } = layout(t);
  const third = add(join(scratch, "third"));
  const watcher = await watching([side], { grant: side, refused: /side: this folder is not read: its git directory is .*outside every granted root/ });
  assert.deepEqual(watcher.checkoutsFor([join(third, "a.txt")]), []);
});

test("nothing is sent to a dashboard that does not say it takes checkouts", async (t) => {
  const { main, side } = layout(t);
  const watcher = await watching([main], { announced: false });
  assert.deepEqual(watcher.checkoutsFor([join(side, "a.txt")]), []);
});

test("a project that is a folder inside its repository is spoken for by the repository's top", async (t) => {
  const { main, side } = layout(t);
  const watcher = await watching([join(main, "app")]);
  assert.deepEqual(said(watcher.checkoutsFor([join(side, "app", "a.txt")])), [[slashed(side), slashed(main)]]);
});

test("the top is spelled as the project is registered, and one that spelling does not lead to is left out", () => {
  const at = (...parts) => join(tmpdir(), ...parts);
  assert.equal(registeredTop({ path: at("listed", "app", "web"), real: at("real", "app", "web"), toplevel: at("real") }), at("listed"));
  assert.equal(registeredTop({ path: at("listed"), real: at("real"), toplevel: at("real") }), at("listed"));
  assert.equal(registeredTop({ path: at("shortcut"), real: at("real", "app"), toplevel: at("real") }), null);
});

test("a worktree that is a project of its own keeps its files, and the main checkout still speaks for the others", async (t) => {
  const { main, side, inner } = layout(t);
  const watcher = await watching([main, side]);
  assert.deepEqual(watcher.checkoutsFor([join(side, "a.txt")]), []);
  assert.deepEqual(said(watcher.checkoutsFor([join(inner, "a.txt")])), [[slashed(inner), slashed(main)]]);
});

test("with only linked worktrees watched, one speaks for the rest and two name none", async (t) => {
  const { scratch, add, side } = layout(t);
  const third = add(join(scratch, "third")), other = add(join(scratch, "other"));
  assert.deepEqual(said((await watching([side])).checkoutsFor([join(third, "a.txt")])), [[slashed(third), slashed(side)]]);
  assert.deepEqual((await watching([side, other])).checkoutsFor([join(third, "a.txt")]), []);
});

test("a worktree git no longer lists is not named, and one listed by a relative path is", (t) => {
  const { scratch, main, side, inner } = layout(t);
  const common = join(main, ".git");
  const names = () => linkedWorktrees(common).map(slashed).sort();
  assert.deepEqual(names(), [slashed(side), slashed(inner)].sort());
  git(main, "worktree", "remove", "--force", inner);
  assert.deepEqual(names(), [slashed(side)]);
  const entry = join(common, "worktrees", "side");
  writeFileSync(join(entry, "gitdir"), `${slashed(relative(entry, join(side, ".git")))}\n`);
  assert.deepEqual(names(), [slashed(side)]);
  writeFileSync(join(entry, "gitdir"), `${slashed(side)}\n`);
  assert.deepEqual(names(), [], "a line that names no .git file is not git's");
  writeFileSync(join(entry, "gitdir"), `${slashed(scratch)}/${"x".repeat(16 * 1024)}/.git\n`);
  assert.deepEqual(names(), [], "a path the dashboard would refuse the whole batch for");
  assert.deepEqual(linkedWorktrees(join(side, "nowhere")), []);
});

for (const [what, at] of [["the list of worktrees", (common) => join(common, "worktrees")], ["one worktree's entry", (common) => join(common, "worktrees", "side")]]) {
  test(`${what} is not read through a link`, (t) => {
    const { scratch, main } = layout(t);
    const path = at(join(main, ".git")), moved = join(scratch, "moved");
    renameSync(path, moved);
    symlinkSync(moved, path, "junction");
    assert.equal(linkedWorktrees(join(main, ".git")).map(slashed).includes(slashed(join(scratch, "side"))), false);
  });
}

test("a line with a second name somewhere else is not read", (t) => {
  const { scratch, main, side } = layout(t);
  const file = join(main, ".git", "worktrees", "side", "gitdir"), elsewhere = join(scratch, "elsewhere");
  writeFileSync(elsewhere, readFileSync(file));
  unlinkSync(file);
  linkSync(elsewhere, file);
  assert.equal(linkedWorktrees(join(main, ".git")).map(slashed).includes(slashed(side)), false);
});

test("a worktree on a Windows drive mount is not named from inside WSL", () => {
  const folder = { path: "/home/u/main", real: "/home/u/main", toplevel: "/home/u/main", gitDir: "/home/u/main/.git", commonDir: "/home/u/main/.git" };
  const from = (wsl) => checkoutsFor(["/mnt/c/side/a.txt"], [folder], [], { platform: "linux", wsl, worktrees: () => ["/mnt/c/side"] });
  assert.equal(from(null).length, 1, "the control: named when nothing says it is a mount");
  assert.deepEqual(from({ driveMounts: [{ mountPoint: "/mnt/c", drive: "C" }] }), []);
});

test("checkouts that do not fit are left out, and the events go all the same", () => {
  const event = (index) => ({ record: { event: { eventId: `e${index}`, path: { raw: "r", canonical: `/w${index}/a` } } } });
  const read = { source: {}, generation: 1, coverage: "supported", gaps: [], records: [event(0), event(1), { record: { event: { eventId: "e2", path: { raw: "r", canonical: null } } } }] };
  const asked = [];
  const one = { root: "/w0", sameAs: "/main" };
  const batch = activityBatch(read, "id", (files) => { asked.push(files); return [one]; });
  assert.deepEqual(asked, [["/w0/a", "/w1/a"]], "a file with no canonical path is not asked about");
  assert.deepEqual(batch.checkouts, [one]);
  assert.equal(Object.hasOwn(activityBatch(read, "id", () => []), "checkouts"), false, "a batch that needs none looks as it always did");

  const long = (index) => ({ root: `/${index}${"x".repeat(16_000)}`, sameAs: `/${"y".repeat(16_000)}` });
  const full = activityBatch(read, "id", () => Array.from({ length: 12 }, (_, index) => long(index)));
  assert.equal(full.events.length, 3);
  assert.equal(full.checkouts.length, 8, "as many as 256 KiB holds");
  assert.ok(Buffer.byteLength(JSON.stringify(full)) <= 256 * 1024);
  assert.equal(activityBatch(read, "id", () => Array.from({ length: 129 }, (_, index) => ({ root: `/${index}`, sameAs: "/m" }))).checkouts.length, 128);
});

test("the real plugin sends a worktree's file with its checkout", { skip: prerequisite }, async (t) => {
  const { scratch, main, side } = layout(t);
  const file = join(side, "app", "a.txt");
  const f = await fixture(t, { records: 1, cwd: side, filePath: () => file });
  f.watchList({ hostKey: "fixture", fileActivityCheckouts: true, projects: [{ projectId: "p", name: "n", root: { fsNamespace: NAMESPACE, path: slashed(main) } }] });
  const { roots } = watchRootsFrom(JSON.stringify({ watchRoots: [scratch] }), PLATFORM);
  const plugin = f.plugin({ shared: { machineId: `${PLATFORM}:fixture`, watchRoots: async () => ({ roots, problems: [] }) } });
  await plugin.start(f.host);
  try { await until(() => f.bodies.length === 1, "the batch is sent", 15_000); } finally { await plugin.stop(); }
  assert.deepEqual(said(f.bodies[0].checkouts), [[slashed(side), slashed(main)]]);
  assert.equal(slashed(f.bodies[0].events[0].path.canonical).toLowerCase(), slashed(file).toLowerCase(), "the file is still sent as itself");
});

test("activity waits for the first watch list, which says how a worktree's files are to be sent", { skip: prerequisite }, async (t) => {
  // The bug (review of 406fb3c): with the list unread after a start, a waiting batch went without its checkouts, and the
  // refusal of its files is final.
  const f = await fixture(t);
  f.watchList({ hostKey: "somebody-else", projects: [] });
  const waiting = await f.pass();
  assert.equal(f.bodies.length, 0);
  assert.match(waiting.state().problems.join("\n"), /file activity: the watch list has not been read yet/);
  f.watchList({ hostKey: "fixture", projects: [] });
  await f.pass();
  assert.equal(f.bodies.length, 1, "nothing was lost by waiting");
  assert.equal(f.bodies[0].events.length, f.events.length);
});
