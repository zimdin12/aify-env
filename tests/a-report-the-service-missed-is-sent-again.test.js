// The bug (#98): aify-comms was starting again when the report "it is typed" came. The report was dropped, so the message
// stayed "running" for half an hour and then failed, although the agent had it.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";

import { CommsApi } from "../lib/plugins/aify-comms/api.mjs";
import { ControlReports, reportsTo } from "../lib/plugins/aify-comms/control-reports.mjs";
import { createHandleBook, runTerminalControlPass } from "../lib/plugins/aify-comms/terminal-controls.mjs";

/** A service over HTTP. While `down`, it takes a request and gives no answer, as one that is being stopped. */
async function service(t) {
  const s = { down: false, asked: [], controls: [] };
  const server = createServer((request, response) => {
    let text = "";
    request.on("data", (part) => { text += part; }).on("end", () => {
      const path = request.url.replace(/^.*\/terminals/, "/terminals");
      if (s.down) { request.socket.destroy(); return; }
      s.asked.push([request.method, path, text ? JSON.parse(text) : null]);
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(path.endsWith("/claim") ? { ok: true, controls: s.controls.splice(0) } : { ok: true }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  s.api = new CommsApi({ endpoint: `http://127.0.0.1:${server.address().port}`, credential: async () => "k", identity: { bridgeId: "b" } });
  return s;
}

test("the service is gone between the typing and the report: the message is typed once and reported when it is back", async (t) => {
  const s = await service(t), typed = [], handles = createHandleBook();
  handles.remember("term-1", "proc-1", "agent-1");
  const processes = { list: () => [], write: (handle, text) => { typed.push([handle, text]); s.down = true; return { ok: true }; } };
  const pass = () => runTerminalControlPass({ api: s.api, processes, environmentId: "env", handles });
  s.controls = [{ id: "ctl-1", terminalId: "term-1", action: "input", body: "hello" }];
  await pass();
  assert.deepEqual(typed, [["proc-1", "hello"]]);
  assert.equal((await pass()).outcome, "unreachable");
  s.down = false; s.asked = [];
  await pass(); await pass();
  const reports = s.asked.filter(([method]) => method === "PATCH");
  assert.deepEqual(reports, [["PATCH", "/terminals/controls/ctl-1", { status: "completed" }]], "once, and nothing about the terminal as it was then");
  assert.equal(s.asked.indexOf(reports[0]), 0, "before the pass asks for controls");
  assert.equal(typed.length, 1);
});

/** Reports to a service that answers each one with the next of `answers`: a status, 0 for no answer, or "ok". */
function scene(...answers) {
  const sent = [], logs = [];
  const reports = new ControlReports({ async reportControl(id, patch) {
    const answer = answers.shift() ?? "ok";
    sent.push([id, patch, answer]);
    if (answer !== "ok") throw Object.assign(new Error(`-> ${answer}`), { status: answer });
  } });
  reports.log = (line) => logs.push(line);
  return { reports, sent, logs, ids: () => sent.map(([id, , answer]) => `${id} ${answer}`) };
}

test("kept reports go out in the order they were made, and a newer one waits behind them", async () => {
  const s = scene(0, 503, 503);
  const landed = await Promise.all([s.reports.send("a", { status: "completed" }), s.reports.send("b", { status: "failed" }), s.reports.send("c", { status: "completed" })]);
  assert.deepEqual(landed, [false, false, false]);
  assert.deepEqual(s.ids(), ["a 0", "a 503", "a 503"], "b and c never overtake a");
  await s.reports.resend(); await s.reports.resend();
  assert.deepEqual(s.ids().slice(3), ["a ok", "b ok", "c ok"]);
  assert.ok(s.logs.some((line) => /could not report control a as completed: -> 0/.test(line)) && s.logs.some((line) => /control c .* waits behind 2/.test(line)), s.logs.join("\n"));
});

test("an answer that refuses a report is final, also for a kept one; one that says nothing about it is not", async () => {
  for (const answer of [400, 403, 404, 409, 422, 500]) {
    const s = scene(answer);
    assert.equal(await s.reports.send("a", { status: "completed" }), false);
    await s.reports.resend();
    assert.deepEqual(s.ids(), [`a ${answer}`]);
  }
  for (const answer of [0, 408, 429, 502, 503, 504]) {
    const s = scene(answer, 409);
    await s.reports.send("a", { status: "completed" });
    assert.equal(await s.reports.send("b", { status: "completed" }), true);
    assert.deepEqual(s.ids(), [`a ${answer}`, "a 409", "b ok"]);
  }
});

test("a late report does not open an ended terminal, and a failure still says what the terminal was", async () => {
  const s = scene(0, 0);
  await s.reports.send("typed", { status: "completed", terminalStatus: "attached" });
  await s.reports.send("held", { status: "failed", error: "x", terminalStatus: "attached" });
  await s.reports.resend();
  assert.deepEqual(s.sent.slice(2).map(([id, patch]) => [id, patch]),
    [["typed", { status: "completed" }], ["held", { status: "failed", error: "x", terminalStatus: "attached" }]]);
  const kept = scene(0, 0);
  await kept.reports.send("stop", { status: "completed", terminalStatus: "stopped" });
  await kept.reports.send("start", { status: "completed", terminalStatus: "attached" }, { keep: false });
  await kept.reports.resend(); await kept.reports.resend();
  assert.deepEqual(kept.sent.at(-1).slice(0, 2), ["stop", { status: "completed", terminalStatus: "stopped" }]);
  assert.ok(!kept.sent.some(([id]) => id === "start"), "a start has one chance: it is treated as unknown at once");
});

test("each service has its own kept reports, and the next pass finds them again", async () => {
  const sent = [], service = (name) => ({ down: true, async reportControl(id) {
    if (this.down) throw Object.assign(new Error("no answer"), { status: 0 });
    sent.push(`${name} ${id}`);
  } });
  const one = service("one"), other = service("other");
  await reportsTo(one).send("a", { status: "completed" });
  one.down = other.down = false;
  await reportsTo(other).resend();
  assert.deepEqual(sent, [], "a report never goes to a service it was not made for");
  await reportsTo(one).resend();
  assert.deepEqual(sent, ["one a"]);
});
