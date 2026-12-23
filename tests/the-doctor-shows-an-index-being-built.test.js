// A code worker stays open while a language server builds its index (#97), for as long as that takes. A server that hangs
// in the middle would keep it, and its memory, with nothing saying so. So the doctor names the project and the time.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { collectEnvironmentChecks } from "../lib/environment-report.mjs";
import { STATE } from "../lib/health.mjs";
import { pluginNotesCheck } from "../lib/plugin-problems-check.mjs";
import { createDashboardPlugin } from "../lib/plugins/aify-dashboard/index.mjs";
import { SCRIPT } from "../lib/plugins/aify-dashboard/provider-runner.mjs";
import { grantedRoots, watchRootsFrom } from "../lib/watch-roots.mjs";
import { providerFetch, providerWatchList, scriptedRun } from "./fixtures/provider-host.mjs";

const SINCE = "2026-01-02T03:04:05.000Z";

test("from the worker's answer to the doctor: a row that names the project and since when, does not fail, and goes with the index", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "aify-dash-index-row-"))), checkout = join(root, "apg"), project = join(root, "proj").replace(/\\/g, "/");
  mkdirSync(join(checkout, "bin"), { recursive: true });
  writeFileSync(join(checkout, SCRIPT), "");
  mkdirSync(project);
  const projects = providerWatchList(t, "p1", project), endpoint = "http://127.0.0.1:9";
  if (projects.length > 0) {
    for (const args of [["init", "-q"], ["commit", "-q", "--allow-empty", "-m", "p"]]) execFileSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=t", ...args], { cwd: project });
  }
  let queued = 1, building = true;
  const fetch = async (url) => {
    const at = String(url);
    if (at.endsWith("/host/h/watch-list")) return Response.json({ hostKey: "h", projects });
    if (at.endsWith("/host/h/provider/pending")) return Response.json({ hostKey: "h", projects: queued ? [{ projectId: "p1", queued }] : [] });
    if (at.endsWith("/reports/head")) return Response.json({ ok: true, ackedHead: "", cursorRevision: 1 });
    return Response.json({ error: "not here", code: "no_route" }, { status: 404 });
  };
  const servers = [{ repoRoot: project, language: "cpp", since: SINCE }, { repoRoot: project, language: "cpp" }, null];
  const run = scriptedRun(async ({ request }) => {
    if (request.call !== "indexing") queued = 0;
    return { code: 0, frame: JSON.stringify({ id: request.id, ok: true, ...(request.call !== "indexing" ? { value: {}, provenance: null } : building ? { indexing: true, servers } : { indexing: false }) }) + "\n" };
  });
  const plugin = createDashboardPlugin({
    name: "aify-dashboard", endpoint, service: { name: "aify-dashboard", endpoint }, machineId: `${process.platform}:h`,
    watchRoots: async () => grantedRoots(watchRootsFrom(JSON.stringify({ watchRoots: [root] })), []),
    config: () => ({ config: { providerCheckout: checkout }, problem: "" }),
  }, { fetch: providerFetch(fetch), runChild: run, runEveryMs: 25, tickMs: 25 });
  t.after(() => plugin.stop());
  const doctor = async () => (await collectEnvironmentChecks({
    readRegistry: () => ({ missing: true }), terminalSupport: () => ({ supported: true, reason: "" }), readCredentialStore: async () => ({ names: [] }), endpoint: "http://127.0.0.1:8802",
    knock: async () => ({ ok: true, status: 200, body: { status: "healthy", pid: 1, instance: "i1", processes: [], unknown: [], terminals: {}, plugins: [{ name: "aify-dashboard", state: plugin.state() }] } }),
  })).filter(({ id }) => id === "plugin-notes");
  const until = async (done) => {
    for (const end = Date.now() + 30_000; !done(); await new Promise((resolve) => setTimeout(resolve, 25))) assert.ok(Date.now() < end, JSON.stringify(plugin.state()));
  };

  await plugin.start({ credential: async () => "key" });
  await until(() => plugin.state().notes?.length);
  const rows = await doctor();
  assert.deepEqual(rows.map(({ state }) => state), [STATE.PASSED]);
  assert.equal(rows[0].detail, `aify-dashboard: the code provider has been building the cpp index of ${project} since ${SINCE}, and stays open until it is done`, "one line: the two entries without a time say nothing");
  building = false;
  await until(() => plugin.state().notes.length === 0);
  assert.deepEqual(await doctor(), []);
});

test("an aify-env whose plugins have no notes gets no row", () => {
  for (const plugins of [null, undefined, [], [null], [{ name: "aify-comms", state: {} }], [{ name: "aify-dashboard", state: { notes: [] } }]]) assert.equal(pluginNotesCheck(plugins), null);
});
