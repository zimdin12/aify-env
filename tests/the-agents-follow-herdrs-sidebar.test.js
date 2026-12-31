// The agents table can list its rows as the spaces stand in Herdr's sidebar (GitHub issue #49).
//
// THE BUG IT CATCHES: a list that says it follows Herdr and does not. After a reorder, for a pane that was moved to another
// space, or when Herdr does not answer.
//
// The answers of `workspace.list` and `pane.list` have the shape Herdr 0.9.5 gave on a server of its own: a moved pane has a
// new `pane_id` there and keeps its `terminal_id`.

import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { startDashboard } from "../lib/dashboard.mjs";
import { HerdrSpaceOrder, inSidebarOrder } from "../lib/herdr-space-order.mjs";
import { paneOpenerFor } from "../lib/herdr-pane-opener.mjs";
import { socketPath } from "../lib/herdr.mjs";
import { handleRequest } from "../lib/protocol.mjs";
import { layoutFrom } from "../lib/tui-layout.mjs";
import { nextSort, sortRows, whyNotHerdr, keptHerdrOrder } from "../lib/tui-panes/row-order.mjs";
import { collectSnapshot } from "../lib/view-snapshot.mjs";

const rows = (...labels) => labels.map((label) => ({ id: `p-${label}`, label }));
const labels = (list) => list.map((row) => row.label);

test("the rows stand as in Herdr, and an agent without a space comes after them, by name", () => {
  const list = rows("zulu", "alpha", "mike", "kilo");
  assert.deepEqual(labels(sortRows(list, {}, "herdr", { order: ["p-zulu", "p-gone", "p-kilo"] })), ["zulu", "kilo", "alpha", "mike"]);
  for (const none of [null, undefined, { order: null, problem: "x" }]) assert.deepEqual(labels(sortRows(list, {}, "herdr", none)), ["alpha", "kilo", "mike", "zulu"]);
  assert.deepEqual(labels(sortRows(list, {}, "name", { order: ["p-zulu"] })), ["alpha", "kilo", "mike", "zulu"], "another order took Herdr's");
});

test("two agents in one space stand as their panes do, and a pane without a listed space has no place", () => {
  const spaces = [{ workspace_id: "w2" }, { workspace_id: "w1" }];
  const panes = [{ pane_id: "w1:p1", terminal_id: "a", workspace_id: "w1" }, { pane_id: "w2:p1", terminal_id: "b", workspace_id: "w2" },
    { pane_id: "w2:p2", terminal_id: "c", workspace_id: "w2" }, { pane_id: "w9:p1", terminal_id: "d", workspace_id: "w9" }];
  assert.deepEqual(inSidebarOrder(spaces, panes, [["A", "a"], ["C", "c"], ["B", "b"], ["D", "d"], ["E", "e"]]), ["B", "C", "A"]);
});

test("why the rows are by name is said only where Herdr's order was asked for and is not there", () => {
  assert.equal(whyNotHerdr("name", null), "");
  assert.equal(whyNotHerdr("herdr", { order: [] }), "");
  assert.equal(whyNotHerdr("herdr", { order: null, problem: "no Herdr" }), "no Herdr");
  assert.equal(whyNotHerdr("herdr", null), "asking Herdr");
  assert.deepEqual(["name", "attention", "herdr", undefined].map(nextSort), ["attention", "herdr", "name", "attention"]);
});

/** A Herdr on a real socket, named by a path as Herdr names its own; its spaces and panes are `state`. */
async function herdrOnASocket(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hso-")), socket = path.join(root, "herdr-tui.sock");
  const state = { spaces: [], panes: [], asked: [] };
  const server = net.createServer((stream) => {
    let text = "";
    stream.on("error", () => {});
    stream.on("data", (chunk) => {
      text += chunk;
      if (!text.includes("\n")) return;
      const { id, method } = JSON.parse(text);
      state.asked.push(method);
      const result = method === "workspace.list" ? { type: "workspace_list", workspaces: state.spaces.map((workspace_id) => ({ workspace_id })) }
        : { type: "pane_list", panes: state.panes };
      stream.end(`${JSON.stringify({ id, result })}\n`);
    });
  });
  server.listen(socketPath(socket));
  await once(server, "listening");
  t.after(() => { server.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, socket, state, close: () => new Promise((resolve) => server.close(resolve)) };
}

test("THE OPENER'S ORDER over Herdr's socket: a reorder, a moved pane, an ended worker and a Herdr that is gone", async (t) => {
  const herdr = await herdrOnASocket(t), exits = new Map();
  const open = paneOpenerFor({ env: { HERDR_SOCKET_PATH: herdr.socket }, dedicatedRoot: herdr.root, base: "http://127.0.0.1:65000", node: "/node", script: "/aify-env.mjs",
    bin: "herdr", defer: () => {}, watchExit: (id, gone) => { exits.set(id, gone); return () => {}; },
    call: (_bin, argv) => {
      if (argv[1] !== "create") return { result: { process_info: { shell_pid: 1 } } };
      const at = `w${herdr.state.spaces.length + 1}`, pane = { pane_id: `${at}:p1`, terminal_id: `term-${argv[3]}`, workspace_id: at };
      herdr.state.spaces.push(at); herdr.state.panes.push(pane);
      return { result: { root_pane: { ...pane }, workspace: { workspace_id: at } } };
    } });
  for (const name of ["alpha", "bravo", "charlie"]) await open({ id: `p-${name}`, label: name, terminal: true }, { agentId: name });
  assert.deepEqual(herdr.state.asked, [], "Herdr was asked for an order nobody wanted");
  assert.deepEqual(await open.order(), { order: ["p-alpha", "p-bravo", "p-charlie"], problem: "" });

  herdr.state.spaces = ["w3", "w1", "w2"];
  assert.deepEqual((await open.order()).order, ["p-charlie", "p-alpha", "p-bravo"], "the reorder did not show at the next question");

  Object.assign(herdr.state.panes.find((pane) => pane.terminal_id === "term-alpha"), { pane_id: "w2:p2", workspace_id: "w2" });
  herdr.state.spaces = ["w2", "w3"];
  assert.deepEqual((await open.order()).order, ["p-alpha", "p-bravo", "p-charlie"], "a moved pane has to stand where it is now");

  exits.get("p-alpha")();
  assert.deepEqual((await open.order()).order, ["p-bravo", "p-charlie"], "an ended worker kept its place");

  await herdr.close();
  const gone = await open.order();
  assert.equal(gone.order, null);
  assert.match(gone.problem, /^Herdr did not answer \(E[A-Z]+\)$/);
});

test("a socket that cannot be used costs the order, never the pane", async () => {
  const open = paneOpenerFor({ env: { HERDR_SOCKET_PATH: "root/bad\nname" }, dedicatedRoot: "root", base: "http://127.0.0.1:65000", node: "/node", script: "/aify-env.mjs", bin: "herdr", defer: () => {},
    call: (_bin, argv) => (argv[1] === "create" ? { result: { root_pane: { pane_id: "w1:p1" } } } : { result: { process_info: { shell_pid: 1 } } }) });
  assert.equal((await open({ id: "p-1", label: "alpha", terminal: true })).paneId, "w1:p1");
  assert.match((await open.order()).problem, /^Herdr did not answer \(Set HERDR_SOCKET_PATH/);
});

test("an answer without a list is no order, rather than an empty one", async () => {
  const order = new HerdrSpaceOrder(() => ({ call: async (method) => (method === "pane.list" ? { panes: [] } : {}) }));
  assert.deepEqual(await order.read(), { order: null, problem: "Herdr's answer has no list of spaces" });
});

test("the route gives the opener's answer, and says so when there is no Herdr", async () => {
  const ask = (deps) => handleRequest({ method: "GET", path: "/agents/herdr-order" }, { runner: { list: () => [] }, readFile: () => "", version: "1", ...deps });
  assert.deepEqual((await ask({ herdrOrder: async () => ({ order: ["p-1"], problem: "" }) })).body, { order: ["p-1"], problem: "" });
  const none = await ask({ herdrOrder: null });
  assert.equal(none.status, 200);
  assert.equal(none.body.order, null);
  assert.match(none.body.problem, /does not run in a Herdr of its own/);
});

/** The view on a fake environment, refreshing often; `answer` is what it says about Herdr's order. */
async function view(t, { sort, answer }) {
  const written = [], asked = [];
  const { stop } = await startDashboard({ endpoint: "http://127.0.0.2:1", registryPath: "/nonexistent/services.json", clearScreen: false, intervalMs: 10, columns: 160, rows: 60,
    write: (text) => written.push(text), readFile: () => { throw new Error("no registry"); }, readDefinitions: () => new Map(), readCredentialStore: async () => ({ names: [] }),
    layout: layoutFrom(JSON.stringify({ sort })),
    fetchImpl: async (url) => {
      const route = new URL(url).pathname;
      asked.push(route);
      if (route === "/agents/herdr-order") return answer();
      return { ok: true, status: 200, json: async () => (route === "/agents/state" ? { agents: [], complete: true }
        : { processes: rows("alpha", "bravo", "charlie").map((row) => ({ ...row, terminal: true })) }) };
    } });
  t.after(stop);
  const seen = async (wanted) => {
    const has = () => ["alpha", "bravo", "charlie"].sort((a, b) => written.at(-1).indexOf(a) - written.at(-1).indexOf(b)).join(" ");
    for (let i = 0; i < 400 && has() !== wanted; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(has(), wanted);
    return written.at(-1);
  };
  return { seen, asked };
}

test("THROUGH THE VIEW: a reorder in Herdr shows at the next refresh, and a lost Herdr is said", async (t) => {
  let body = { order: ["p-charlie", "p-alpha"], problem: "" }, status = 200;
  const { seen } = await view(t, { sort: "herdr", answer: async () => ({ ok: status === 200, status, json: async () => body }) });
  assert.doesNotMatch(await seen("charlie alpha bravo"), /not in Herdr's order/);
  body = { order: ["p-bravo", "p-charlie", "p-alpha"], problem: "" };
  await seen("bravo charlie alpha");
  body = { order: null, problem: "Herdr did not answer (ENOENT)" };
  assert.match(await seen("alpha bravo charlie"), /by name, not in Herdr's order: Herdr did not answer \(ENOENT\)/);
  body = { error: "no such route" }; status = 404;
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.match(await seen("alpha bravo charlie"), /by name, not in Herdr's order: the running aify-env is older/);
});

test("an answer that is only late leaves the last order standing, and the next one counts again", async (t) => {
  // Seen 2026-12-31: a busy computer answered this in up to 3.6 s, the view waits 1.5, and the list jumped to names and back.
  const late = async () => { throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); };
  const says = (body) => async () => ({ ok: true, status: 200, json: async () => body });
  let answer = late, asks = 0;
  const { seen } = await view(t, { sort: "herdr", answer: () => { asks += 1; return answer(); } });
  assert.match(await seen("alpha bravo charlie"), /by name, not in Herdr's order: timed out/, "nothing to keep yet");
  const refreshed = async () => { for (const from = asks; asks < from + 3; ) await new Promise((resolve) => setTimeout(resolve, 5)); };
  answer = says({ order: ["p-charlie", "p-alpha", "p-bravo"], problem: "" });
  await seen("charlie alpha bravo");
  answer = late;
  await refreshed();
  assert.doesNotMatch(await seen("charlie alpha bravo"), /not in Herdr's order/);
  answer = says({ order: ["p-bravo", "p-charlie", "p-alpha"], problem: "" });
  await seen("bravo charlie alpha");
  answer = says({ order: null, problem: "Herdr did not answer (ENOENT)" });
  await seen("alpha bravo charlie");
  answer = late;
  await refreshed();
  assert.match(await seen("alpha bravo charlie"), /by name, not in Herdr's order: Herdr did not answer/, "a late answer after a lost Herdr brings nothing back");
});

test("a refresh in which aify-env itself is late loses no order either; one it refuses does", async () => {
  const shot = (error) => collectSnapshot({ endpoint: "http://127.0.0.2:1", registryPath: "/nonexistent/services.json", sort: "herdr", readFile: () => "",
    readDefinitions: () => new Map(), readCredentialStore: async () => ({ names: [] }), readInvocationRegistries: () => [], fetchImpl: async () => { throw error; } });
  const last = { order: ["p-1"], problem: "" };
  assert.equal(keptHerdrOrder(last, (await shot(new DOMException("late", "TimeoutError"))).herdrOrder), last);
  assert.equal(keptHerdrOrder(last, (await shot(new Error("ECONNREFUSED"))).herdrOrder).order, null);
  assert.equal(keptHerdrOrder(last, null), null, "a view that no longer lists by Herdr keeps nothing");
});

test("a view in another order never asks for Herdr's", async (t) => {
  const { seen, asked } = await view(t, { sort: "name", answer: async () => assert.fail("asked") });
  await seen("alpha bravo charlie");
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.ok(asked.filter((route) => route === "/health").length > 1, "control: the view refreshed");
  assert.equal(asked.includes("/agents/herdr-order"), false);
});
