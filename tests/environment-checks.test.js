#!/usr/bin/env node
// The checks aify-env makes about ITSELF.
//
// Each component answers only questions about itself. These are aify-env's: can it open a terminal,
// can it read the registry, and does it still know what it owns. Nothing here inspects another
// component — that is services.mjs, and it asks.

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  advertiseAttemptCause,
  advertiseCredentialCheck,
  credentialStoreCheck,
  terminalCheck,
  registryCheck,
  ownedProcessesCheck,
  environmentCheck,
  looksLikeEnvironment,
} from "../lib/environment-checks.mjs";
import { STATE } from "../lib/health.mjs";

test("a host with a terminal passes", () => {
  assert.equal(terminalCheck({ available: true, reason: "" }).state, STATE.PASSED);
});

test("a host WITHOUT a terminal FAILS, and says what stops working", () => {
  // Not unanswered: we know the answer and it is no. And it must not read as a shrug, because a
  // terminal is what a web console needs to render a TUI at all — this is a real capability loss, not
  // an inconvenience.
  const check = terminalCheck({ available: false, reason: "node-pty did not load: MODULE_NOT_FOUND" });
  assert.equal(check.state, STATE.FAILED);
  assert.match(check.detail, /MODULE_NOT_FOUND/);
  assert.ok(check.fix.length > 0);
});

test("a readable registry passes, naming how many services it found", () => {
  const check = registryCheck({ text: '{"version":1,"services":{"a":{"endpoint":"http://x"}}}' });
  assert.equal(check.state, STATE.PASSED);
  assert.match(check.detail, /1/);
});

test("an ABSENT registry passes: a host with no service is a legitimate host", () => {
  // The distinction that matters. Absent is not broken, and reporting it as a failure would make every
  // fresh install look damaged.
  const check = registryCheck({ text: null, missing: true });
  assert.equal(check.state, STATE.PASSED);
  assert.match(check.detail, /no services/i);
});

test("an UNREADABLE registry FAILS, because we know it is wrong", () => {
  const check = registryCheck({ text: "{not json" });
  assert.equal(check.state, STATE.FAILED);
  assert.ok(check.fix.length > 0);
});

test("a registry we could not READ AT ALL is unanswered, not failed", () => {
  // A permissions error is not the same as a corrupt file: one says the file is bad, the other says we
  // never saw it. Different remedies, so different states.
  const check = registryCheck({ readError: "EACCES" });
  assert.equal(check.state, STATE.UNANSWERED);
  assert.match(check.detail, /EACCES/);
});

test("owned processes pass with a count", () => {
  const check = ownedProcessesCheck({ owned: [{ id: "p1" }, { id: "p2" }], unknown: [] });
  assert.equal(check.state, STATE.PASSED);
  assert.match(check.detail, /2/);
});

test("owning nothing is a pass, not a problem", () => {
  assert.equal(ownedProcessesCheck({ owned: [], unknown: [] }).state, STATE.PASSED);
});

test("processes the reaper could not judge make this UNANSWERED", () => {
  // The reaper keeps what it cannot judge rather than reaping it, and the count has to surface
  // somewhere or that decision quietly becomes a leak nobody sees.
  const check = ownedProcessesCheck({ owned: [{ id: "p1" }], unknown: [{ id: "p1", pid: 5 }] });
  assert.equal(check.state, STATE.UNANSWERED);
  assert.match(check.detail, /p1|5/);
});

// A registry NEWER than this aify-env is not a broken registry.
//
// `readServices` never looked at `version`, so a v2 file was read with v1 assumptions. Both writers --
// aify-comms and aify-wrapper -- refuse a registry whose version they do not recognise, and the field
// exists precisely so a format change can be noticed. The only consumer that would have to notice one
// was the one not looking.
//
// What made this worth fixing is the ADVICE. A registry that fails to yield services is reported as
// "present but unreadable" with "Repair or remove ~/.aify/services.json". That file is SHARED: it holds
// every service's entry, and aify-comms' own writer refuses to rewrite it when unreadable for exactly
// that reason -- replacing it uninstalls other services silently. Telling the operator to delete it,
// when the file may simply be newer than we are, is the destructive half of a guess.

test("a registry declaring a NEWER version is unanswered, not read with today's assumptions", () => {
  const text = JSON.stringify({
    version: 2,
    services: { "aify-comms": { endpoint: "http://127.0.0.2:1" } },
  });
  const check = registryCheck({ text });

  assert.equal(check.state, "unanswered", `a v2 registry was reported as ${check.state}`);
  assert.match(
    `${check.detail ?? ""} ${check.reason ?? ""}`,
    /version/i,
    "the answer does not mention the version, so nobody can tell why it could not be read",
  );
});

test("a newer registry is never answered with advice to delete the shared file", () => {
  const text = JSON.stringify({ version: 2, services: {} });
  const check = registryCheck({ text });

  assert.doesNotMatch(
    `${check.fix ?? ""}`,
    /remove|delete|rm /i,
    "the remedy tells an operator to delete a registry that holds every other service's entry",
  );
});

test("a genuinely CORRUPT registry does not advise deleting the shared file either", () => {
  // The same harm, reached the other way. Repairing it is fine advice; removing it is not, because the
  // file is shared and the services whose entries vanish are not the one being diagnosed.
  const check = registryCheck({ text: "{ this is not json" });

  assert.equal(check.state, "failed", "a corrupt registry should still be a failure");
  assert.doesNotMatch(
    `${check.fix ?? ""}`,
    /\bremove\b|\bdelete\b/i,
    "the remedy still tells an operator to delete a file holding other services' entries",
  );
});

// "Something answered" is not "an environment is running", and the difference was invisible.
//
// FOUND BY RUNNING THE TOOL, not by reading it. On this host aify-env-doctor reported
//   ok  environment   an environment is running at http://127.0.0.1:8801
// and the TUI, one command later, said terminals were UNAVAILABLE and no processes were owned. The
// thing on 8801 is a FastAPI service belonging to something else entirely: it answers /health with a
// bare {"status":"healthy"} and 404s everything else.
//
// The doctor believed it because `knock` reports ok for ANY response -- a 404 and a 500 included -- and
// the check asked nothing beyond that. The row after it then read "0 process(es) owned by this
// environment", which is what a healthy idle environment looks like. Two green rows, no environment.
//
// This is the exact false-green this repo has paid for twice before, and health.mjs states the rule it
// breaks: a verifier whose green means "some of this was unverifiable" stops being worth running.
//
// An aify-env identifies itself by SHAPE: /health carries a processes array and a terminals object, not
// just a status string. Anything else answering there is a port collision, and the operator needs to
// know that rather than be told their environment is fine.

const envAnswer = (body, status = 200) => ({ ok: true, status, body });

const REAL = {
  status: "healthy",
  version: "0.6.0",
  processes: [],
  unknown: [],
  terminals: { available: true },
  traffic: { requests: 0, bytesOut: 0 },
};

test("a real aify-env answer passes", () => {
  const check = environmentCheck("http://127.0.0.2:1", envAnswer(REAL));
  assert.equal(check.state, STATE.PASSED);
  assert.equal(looksLikeEnvironment(envAnswer(REAL)), true);
});

test("a FOREIGN service answering /health does not pass as an environment", () => {
  // The live case. A bare status string is what the impostor on this host returns.
  const answer = envAnswer({ status: "healthy" });
  assert.equal(looksLikeEnvironment(answer), false);

  const check = environmentCheck("http://127.0.0.2:1", answer);
  assert.equal(check.state, STATE.FAILED, "a foreign service was reported as a running environment");
  assert.match(check.detail, /not an aify-env|is not/i);
  assert.ok(check.fix, "a failure must carry a remedy");
});

test("a NON-2xx answer is not an environment either", () => {
  // `knock` reports ok for any response it could parse, so without this a 404 or a 500 reads as
  // "an environment is running".
  for (const status of [404, 500, 301]) {
    assert.equal(looksLikeEnvironment(envAnswer(REAL, status)), false, `${status} passed as healthy`);
  }
});

test("nothing listening is still a failure that says to start one", () => {
  const check = environmentCheck("http://127.0.0.2:1", { ok: false, error: "ECONNREFUSED" });
  assert.equal(check.state, STATE.FAILED);
  assert.equal(check.fix, "Start one with: aify-env");
});

test("an absent answer or a transport error other than connection refusal is not proof of absence", () => {
  const endpoint = "http://127.0.0.2:1";
  for (const answer of [undefined, { ok: false, error: "ECONNRESET" }]) {
    const check = environmentCheck(endpoint, answer);
    assert.equal(check.state, STATE.UNANSWERED);
    assert.ok(check.detail.includes(endpoint));
    assert.match(check.detail, /check.*endpoint.*retry/i);
    assert.equal(check.fix, "");
  }
});

test("a body that is not an object at all is refused rather than probed", () => {
  for (const body of [null, "healthy", 42, []]) {
    assert.equal(looksLikeEnvironment(envAnswer(body)), false, `${JSON.stringify(body)} passed`);
  }
});

// The terminal row must say WHOSE terminal it is talking about.
//
// Seen side by side on this host: the doctor said "a real terminal is available for processes that
// need one" while the TUI, reading the environment's own /health, said terminals were UNAVAILABLE.
// Both were right about different subjects. The doctor loads node-pty in ITS OWN process; the
// environment that will actually spawn agents answers for itself, and it need not be the same install,
// the same node, or the same machine state.
//
// "for processes that need one" reads as a promise about the agents. It is a fact about the doctor.
// Naming the subject costs a few words and removes a contradiction an operator would otherwise have to
// resolve by reading two codebases.

test("the terminal row says where it was measured, not just what it found", () => {
  const check = terminalCheck({ available: true });
  assert.equal(check.state, STATE.PASSED);
  assert.match(
    check.detail,
    /this process|this host/i,
    "the detail promises something about spawned processes that it did not measure",
  );
});

test("advertiseAttemptCause separates a refusal from an outage", () => {
  // The distinction the first version of this check did not make, and the reason it was revised: a
  // service that refused our key is a fault on THIS host; a service that is down is somebody else's.
  assert.equal(advertiseAttemptCause({ ok: true, status: 200 }), "accepted");
  assert.equal(advertiseAttemptCause({ ok: false, status: 401 }), "refused-credential");
  // A 403 is not the key: the service answers a wrong or missing key with 401 (0.8.5 review, F8).
  assert.equal(advertiseAttemptCause({ ok: false, status: 403, error: "machine m proves itself with a host proof" }), "refused-host-proof");
  assert.equal(advertiseAttemptCause({ ok: false, status: 403, error: "only the operator may do that" }), "refused-forbidden");
  assert.equal(advertiseAttemptCause({ ok: false, status: 403 }), "refused-forbidden");
  assert.equal(advertiseAttemptCause({ ok: false, status: 0, error: "ECONNREFUSED" }), "unreachable");
  assert.equal(advertiseAttemptCause({ ok: false, status: 500 }), "refused-other");
  // NEVER ATTEMPTED is not a failed attempt: a daemon that has not beaten yet gathered no evidence.
  assert.equal(advertiseAttemptCause(null), "never-attempted");
  assert.equal(advertiseAttemptCause(undefined), "never-attempted");
});

test("only a 401/403 blames the credential", () => {
  const credentials = {
    "aify-comms": { keyEnv: ["CLAUDE_MCP_API_KEY", "AIFY_API_KEY"], hasCredential: false },
  };
  const verdict = (attempts) => advertiseCredentialCheck({
    answered: true, enabled: true, credentials, attempts,
  });

  const refused = verdict({ "aify-comms": { ok: false, status: 401 } });
  assert.equal(refused.state, "failed");
  assert.match(refused.detail, /CLAUDE_MCP_API_KEY or AIFY_API_KEY/);
  assert.match(refused.fix, /STARTS aify-env/);

  // A SERVICE THAT IS DOWN IS NOT A CREDENTIAL FAULT. This is the conflation the review caught: we
  // ARE unheard, and there is no evidence about why, so it is unanswered rather than a verdict.
  for (const attempt of [
    { ok: false, status: 0, error: "ECONNREFUSED" },
    { ok: false, status: 500 },
    null,
  ]) {
    const check = verdict({ "aify-comms": attempt });
    assert.equal(check.state, "unanswered", JSON.stringify(attempt));
    assert.doesNotMatch(check.detail, /set one of/, "it named a key on evidence it does not have");
  }

  assert.equal(verdict({ "aify-comms": { ok: true, status: 200 } }).state, "passed");
});

test("a credential that IS set and still refused is named as WRONG, not missing", () => {
  // Telling an operator to set a variable they have already set sends them to check the wrong thing.
  const credentials = { "aify-comms": { keyEnv: ["AIFY_API_KEY"], hasCredential: true } };
  const check = advertiseCredentialCheck({
    answered: true, enabled: true, credentials,
    attempts: { "aify-comms": { ok: false, status: 401, error: '{"error":"Invalid or missing API key."}' } },
  });
  assert.equal(check.state, "failed");
  assert.match(check.detail, /wrong value, not a missing one/);
});

// 0.8.5 review, F8. The doctor read every 403 as a wrong key and said so; the service answers a wrong or missing
// key with 401, and a 403 means a host proof, an operator claim or a scope. Each test holds the key SET, the case
// in which the old row said "it is the wrong value".
const keySet = { "aify-comms": { keyEnv: ["AIFY_API_KEY"], hasCredential: true } };
const checkFor = (attempt) => advertiseCredentialCheck({
  answered: true, enabled: true, credentials: keySet, attempts: { "aify-comms": attempt },
});
const PROOF_REFUSAL = '{"detail":"environment heartbeat refused: machine win32:abc proves itself with a host proof and this request presents a different one. If this is that machine\'s aify-env after its ~/.aify/host-secret was replaced, an operator resets it: POST /host-proofs/win32:abc/reset"}';

test("a 403 naming a host proof says the service holds another proof for this machine, and names the reset route", () => {
  const check = checkFor({ ok: false, status: 403, error: PROOF_REFUSAL });
  assert.equal(check.state, "failed");
  assert.match(check.detail, /already holds a different host proof for this machine/);
  assert.match(`${check.detail} ${check.fix}`, /POST \/host-proofs\/win32:abc\/reset/, "the route the service named");
  assert.doesNotMatch(`${check.detail} ${check.fix}`, /wrong value|set one of|Export the variable/, "the key is not the cause");
  // The text is kept to 300 characters and the route comes last: a long machine id loses it, and the row still
  // names the reset for the machine the refusal named first.
  const long = "linux:0123456789abcdef0123456789abcdef";
  const cut = PROOF_REFUSAL.replaceAll("win32:abc", long).slice(0, 300);
  assert.doesNotMatch(cut, /\/reset/, "the fixture really is cut before the route");
  assert.match(checkFor({ ok: false, status: 403, error: cut }).fix, new RegExp(`POST /host-proofs/${long}/reset`));
});

test("any other 403 is reported as the service's refusal, in its own words, not as a credential", () => {
  const check = checkFor({ ok: false, status: 403, error: "only the operator may change this" });
  assert.notEqual(check.state, "passed");
  assert.match(check.detail, /refused \(403\): only the operator may change this/);
  assert.doesNotMatch(`${check.detail} ${check.fix || ""}`, /wrong value|set one of|host proof/);
});

test("advertising switched OFF is a configuration, not a missing credential", () => {
  const credentials = { "aify-comms": { keyEnv: ["AIFY_API_KEY"], hasCredential: false } };
  assert.equal(advertiseCredentialCheck({
    answered: true, enabled: false, credentials, attempts: {},
  }).state, "passed");
});

test("a daemon that did not answer is UNANSWERED, never a tidy zero", () => {
  // "no credential configured" and "nobody asked" are different answers and only one is a fact.
  // The third input pins the `!answered` guard specifically. Without it the case is covered only by
  // the null check, and a mutation deleting `!answered` stays green -- a guard nothing reaches.
  for (const input of [
    { answered: false },
    { answered: true, credentials: null },
    { answered: false, credentials: { "aify-comms": { keyEnv: [], hasCredential: true } } },
  ]) {
    assert.equal(advertiseCredentialCheck(input).state, "unanswered", JSON.stringify(input));
  }
});

test("no advertisement targets needs no credential", () => {
  assert.equal(advertiseCredentialCheck({
    answered: true, enabled: true, credentials: {}, attempts: {},
  }).state, "passed");
});

test("A STORE THAT COULD NOT BE READ IS UNANSWERED, never clean", () => {
  // The distinction `listCredentialStore` exists for. A check reporting "no orphans" because it
  // could not look is worse than one that says nothing, because it closes the question.
  const answer = credentialStoreCheck({ storeProblem: "EACCES" });
  assert.equal(answer.state, "unanswered");
  assert.match(answer.detail, /could not be read/);
  // Missing inputs are the same kind of no-evidence rather than a tidy zero.
  assert.equal(credentialStoreCheck({ storeNames: null, references: [] }).state, "unanswered");
  assert.equal(credentialStoreCheck({ storeNames: [], references: null }).state, "unanswered");
});

test("a dangling reference outranks an orphan, because it is the one breaking something now", () => {
  // An orphan is a secret nobody presents. A dangling reference is a service that cannot advertise
  // until somebody fixes it, so it is the finding an operator should see first.
  const both = credentialStoreCheck({
    storeNames: ["stale.key"], references: [{ service: "s", field: "credentialRef", ref: "gone.key" }],
  });
  assert.equal(both.state, "failed");
  assert.match(both.detail, /not stored/);
  assert.match(both.fix, /In Bash: `MSYS2_ARG_CONV_EXCL='\*' aify-env credential set --service=s --ref=gone\.key --stdin`/);
});

test("an orphan is REPORTED, and the fix says why it is not deleted", () => {
  const answer = credentialStoreCheck({ storeNames: ["a.key", "stale.key"], references: [{ service: "s", field: "credentialRef", ref: "a.key" }] });
  assert.equal(answer.state, "failed");
  assert.match(answer.detail, /stale\.key/);
  // Never auto-deleted: a registry that is briefly unreadable would otherwise look like permission
  // to delete everything.
  assert.match(answer.fix, /reported, never deleted/);
});

test("a store whose every file is referenced passes, and an empty one says so", () => {
  assert.equal(credentialStoreCheck({ storeNames: ["a.key"], references: [{ service: "s", field: "credentialRef", ref: "a.key" }] }).state, "passed");
  const empty = credentialStoreCheck({ storeNames: [], references: [] });
  assert.equal(empty.state, "passed");
  assert.match(empty.detail, /no credentials stored/);
});
