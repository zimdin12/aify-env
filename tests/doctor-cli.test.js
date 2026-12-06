#!/usr/bin/env node
// The verifier, run as a verifier is run.
//
// Everything it reports is unit-tested next door. What is only reachable here is the contract a
// caller depends on: the exit statuses, and that --strict actually treats unanswered as not-ok. That
// is the property the whole three-state design exists for, and it lives in one line at the bottom of
// a binary — exactly the kind of line that gets simplified back to a boolean by someone tidying up.
//
// Endpoints are the unused loopback address below, a loopback port the test bound and closed, or a listener owned
// by the test.

import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { sealedDoctorEnv } from "./_sealed-doctor-env.mjs";

const DOCTOR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "aify-env-doctor.mjs");
// Fetch refuses this port before opening a connection. A registered service still hasn't answered.
const NOWHERE = "http://127.0.0.2:1";
const runDoctorFile = promisify(execFile);

/** A loopback port this test bound and closed: a fetch to it is refused, which the doctor reads as a knowable no. */
async function refusedEndpoint() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return `http://127.0.0.1:${port}`;
}
const REFUSED = await refusedEndpoint();

for (const phase of ["headers", "body"]) {
  test(`a health timeout waiting for ${phase} is unanswered, and never advises starting Env`, { timeout: 20_000 }, async (t) => {
    const requests = [];
    const server = createServer((request, response) => {
      requests.push(`${request.method} ${request.url}`);
      if (phase === "body") {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.write('{"status":');
      }
      // Leave the response incomplete until the doctor aborts its own fetch.
    });
    const bound = once(server, "listening");
    server.listen(0, "127.0.0.1");
    t.after(() => new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    }));
    await bound;
    const endpoint = `http://127.0.0.1:${server.address().port}`;
    const env = sealedDoctorEnv({ AIFY_ENV_ENDPOINT: endpoint });
    delete env.AIFY_PROBE_TIMEOUT_MS;
    const { stdout } = await runDoctorFile(process.execPath, [DOCTOR, "--json"], { env, timeout: 15_000 });
    assert.deepEqual(requests, ["GET /health"], "the doctor reached only the owned fixture, exactly once");
    const row = JSON.parse(stdout).checks.find(c => c.id === "environment");
    assert.equal(row.state, "unanswered", JSON.stringify(row));
    assert.match(row.detail, /could not establish.*timed out/i);
    assert.match(row.detail, /check.*endpoint.*retry/i);
    assert.doesNotMatch(`${row.detail} ${row.fix}`, /start one|free .*endpoint/i);
  });
}

function spawnDoctor({ registry, args = [], endpoint = REFUSED }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aify-doc-"));
  const registryPath = path.join(dir, "services.json");
  if (registry !== undefined) fs.writeFileSync(registryPath, registry);

  const res = spawnSync(process.execPath, [DOCTOR, ...args], {
    encoding: "utf8",
    timeout: 120_000,
    // A home of its own (_sealed-doctor-env.mjs), so the operator's claude login and ~/.aify are not read.
    env: sealedDoctorEnv({
      AIFY_SERVICE_REGISTRY: registryPath,
      AIFY_ENV_ENDPOINT: endpoint,
      AIFY_PROBE_TIMEOUT_MS: "300",
    }),
  });
  fs.rmSync(dir, { recursive: true, force: true });
  return res;
}

// ONE SPAWN PER DISTINCT INVOCATION. Most tests here only read a report, and four of them spawned the identical
// `--json` run with no registry; identical runs now share one doctor process, read by each test for its own property.
const runs = new Map();
function runDoctor(invocation) {
  const key = JSON.stringify(invocation);
  if (!runs.has(key)) runs.set(key, spawnDoctor(invocation));
  return runs.get(key);
}

/** The registered-but-silent service the probing tests share. */
const ONE_SILENT_SERVICE = JSON.stringify({ version: 1, services: { "aify-comms": { endpoint: NOWHERE, mcp: [] } } });

test("--json emits the three-state shape with an exit code inside it", () => {
  const res = runDoctor({ registry: undefined, args: ["--json"] });
  const report = JSON.parse(res.stdout);
  assert.ok(Array.isArray(report.checks) && report.checks.length > 0);
  for (const check of report.checks) {
    assert.ok(["passed", "failed", "unanswered"].includes(check.state), check.state);
    assert.equal(typeof check.ok, "undefined", "a boolean would let the third state collapse");
  }
});

test("without --strict the exit is 0, even with failures to report", () => {
  // Looking at a report must not fail a script that only wanted to look.
  const res = runDoctor({ registry: undefined });
  assert.equal(res.status, 0);
  // The environment row, not any FAIL: a host-dependent row (claude-login on a host with claude-aify) once hid that
  // the environment row was never a failure here.
  assert.match(res.stdout, /^\s*FAIL\s+environment\b/m);
});

test("--strict exits non-zero when a check FAILED", () => {
  // A refused loopback port is a knowable no: no environment is running there.
  const res = runDoctor({ registry: undefined, args: ["--strict"] });
  assert.match(res.stdout, /^\s*FAIL\s+environment\b/m, "CONTROL: the failure this exit depends on");
  assert.equal(res.status, 1);
});

test("a port blocked by fetch is a configuration failure, not evidence to start Env", () => {
  const res = runDoctor({ endpoint: NOWHERE, args: ["--json", "--strict"] });
  const row = JSON.parse(res.stdout).checks.find(check => check.id === "environment");
  assert.equal(row.state, "failed", JSON.stringify(row));
  assert.match(row.detail, /fetch.*bad port/i);
  assert.match(row.detail, /127\.0\.0\.2:1\b/);
  assert.match(row.fix, /choose another port/i);
  assert.doesNotMatch(row.fix, /start/i);
  assert.equal(res.status, 1);
});

test("a refused environment port still reports ECONNREFUSED and advises starting Env", () => {
  const res = runDoctor({ args: ["--json"] });
  const row = JSON.parse(res.stdout).checks.find(check => check.id === "environment");
  assert.equal(row.state, "failed");
  assert.match(row.detail, /ECONNREFUSED/);
  assert.match(row.fix, /start one with/i);
});

test("--strict does NOT exit 0 when a registered service is merely SILENT", () => {
  // The property the third state exists for. If unanswered exited 0 here, a fleet of silent services
  // would look exactly like a healthy one.
  const res = runDoctor({ registry: ONE_SILENT_SERVICE, args: ["--strict", "--json"] });
  const report = JSON.parse(res.stdout);
  const service = report.checks.find((check) => check.id === "aify-comms");
  assert.equal(service.state, "unanswered", "a silent service must not read as failed or passed");
  assert.notEqual(res.status, 0);
});

test("a registered service is actually probed, not assumed", () => {
  // Without this, the check could be reporting on nothing at all and still look right.
  const report = JSON.parse(runDoctor({ registry: ONE_SILENT_SERVICE, args: ["--strict", "--json"] }).stdout);
  assert.ok(report.checks.some((check) => check.id === "aify-comms"), "the service was never probed");
});

test("a host with NO registry still produces a report", () => {
  // A fresh machine is a legitimate machine, and a verifier that refuses to run on one is useless
  // exactly when somebody is trying to work out why nothing is installed.
  const report = JSON.parse(runDoctor({ registry: undefined, args: ["--json"] }).stdout);
  const registryCheck = report.checks.find((check) => check.id === "registry");
  assert.equal(registryCheck.state, "passed");
  assert.match(registryCheck.detail, /no services/i);
});

test("every failed check carries a fix", () => {
  // A failure without a remedy is a complaint. Enforced at construction, asserted here end to end.
  const report = JSON.parse(runDoctor({ registry: undefined, args: ["--json"] }).stdout);
  for (const check of report.checks.filter((c) => c.state === "failed")) {
    assert.ok(check.fix && check.fix.length > 0, `${check.id} failed without a fix`);
  }
});

test("the human output names the state of every check", () => {
  const res = runDoctor({ registry: undefined });
  const report = JSON.parse(runDoctor({ registry: undefined, args: ["--json"] }).stdout);
  for (const check of report.checks) {
    assert.match(res.stdout, new RegExp(check.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
});

// A report must not contradict itself.
//
// The registry check now says an unrecognised version means "what is registered cannot be read". The
// per-service probes were built by reading that same file anyway, so a v2 registry produced one row
// saying it could not be read and further rows naming services read out of it. Both cannot be true,
// and an operator has no way to tell which line to believe.
//
// Probing entries pulled from a format we just disclaimed is acting on a guess we announced we would
// not make. The registry row already explains the silence, so the services are simply not claimed.

test("an unreadable-version registry yields no per-service rows to contradict it", () => {
  const registry = JSON.stringify({
    version: 2,
    services: { "aify-comms": { endpoint: NOWHERE }, "aify-other": { endpoint: NOWHERE } },
  });
  const report = JSON.parse(runDoctor({ registry, args: ["--json"] }).stdout);
  const ids = report.checks.map((check) => check.id);

  assert.ok(ids.includes("registry"), "the registry check is missing entirely");
  assert.equal(
    ids.includes("aify-comms"),
    false,
    "a service row was built from a registry the report says it cannot read",
  );
  assert.equal(ids.includes("aify-other"), false, "same, for the second service");
});

test("a SUPPORTED-version registry still produces its per-service rows", () => {
  // The negative control. Skipping the probes whenever anything looked odd would make the test above
  // pass while quietly disabling the service checks altogether.
  const report = JSON.parse(runDoctor({ registry: ONE_SILENT_SERVICE, args: ["--strict", "--json"] }).stdout);
  assert.ok(
    report.checks.map((check) => check.id).includes("aify-comms"),
    "a valid registry produced no service row, so the probes are off for everyone",
  );
});
