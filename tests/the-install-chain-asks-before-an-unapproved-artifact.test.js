// An artifact neither aify-wrapper's catalogue nor --approve covers used to refuse the run and ask for a rerun with
// --approve <digest>. In a terminal the chain now asks once, through the terminal (stdin carries the key), and a yes
// approves exactly that tuple for this run. --no-prompt, or no terminal, keeps the old refusal.
import assert from "node:assert/strict";
import { test } from "node:test";

import { EXIT_OK, EXIT_REFUSED, InstallChain } from "../lib/install-chain.mjs";
import { parseChainArgs } from "../lib/install-chain-args.mjs";
import { unapprovedArtifacts } from "../lib/install-chain-host.mjs";

const plan = (...extra) => parseChainArgs(["--connect", "aify-comms=http://comms.test:8800", "--client", "claude",
  "--secret", "aify-comms.credentialRef=/k", ...extra]);
const PREPARE = { file: "/usr/bin/node", args: ["/wrapper/channel-install.mjs", "prepare-policy", "--path", "/etc/policy.json"], elevate: true };
const BRIDGE = { id: "comms-bridge", source: "zimdin12/aify-comms@cab3ab20", digest: "D1" };

function host({ unapproved = [BRIDGE], answer = "y" } = {}) {
  const calls = [];
  const asked = [];
  const io = {
    env: {}, said: [],
    say(line) { this.said.push(line); },
    entry: () => ["/stack/node", "/stack/aify-env-install.mjs"],
    askTerminal: async (question) => { asked.push(question); return answer; },
    unapproved: async (name, url, approve) => { calls.push(["unapproved", name, [...approve]]); return unapproved.filter((u) => !approve.includes(u.digest)); },
    policyReadiness: () => ({ state: "ready", command: null, reason: "fixture ready" }),
    preparePolicy: async () => { throw new Error("unexpected policy preparation"); },
    windows: false,
    ensurePackages: async (admit) => admit?.() ?? true,
    approvedInstaller: async (name, url, approve) => { calls.push(["approvedInstaller", [...approve]]); return { path: "/src/install.sh" }; },
    installerSkillHandoff: () => null,
    runInstaller: async () => 0,
    connect: async (c) => { calls.push(["connect", [...c.approve]]); return { status: 0, installed: {} }; },
    render: async () => 0,
    cliPresent: () => true,
    packageAssets: async (name, url, approve) => { calls.push(["packageAssets", [...approve]]); return null; },
    registryHash: async () => "R",
    keyEnv: async () => [],
  };
  return { io, calls, asked };
}

test("a yes in the terminal approves exactly that tuple for acquire and connect, asked once, naming it", async () => {
  const given = host();
  const { exit } = await new InstallChain(plan(), given.io).run();
  assert.equal(exit, EXIT_OK);
  assert.equal(given.asked.length, 1);
  assert.match(given.asked[0], /comms-bridge/);
  assert.match(given.asked[0], /zimdin12\/aify-comms@cab3ab20/);
  assert.match(given.asked[0], /D1/);
  assert.deepEqual(given.calls.find((c) => c[0] === "approvedInstaller"), ["approvedInstaller", ["D1"]]);
  assert.deepEqual(given.calls.find((c) => c[0] === "connect"), ["connect", ["D1"]]);
});

test("anything but yes refuses the run, names the artifact, and connects nothing", async () => {
  for (const answer of ["n", "", "maybe"]) {
    const given = host({ answer });
    const { exit, report } = await new InstallChain(plan(), given.io).run();
    assert.equal(exit, EXIT_REFUSED, `answer ${JSON.stringify(answer)}`);
    assert.ok(report.problems.some((p) => p.includes("comms-bridge") && p.includes("not approved")), report.problems.join("; "));
    assert.ok(!given.calls.some((c) => c[0] === "connect"));
  }
});

test("everything that can be refused is asked before a command is replaced", async () => {
  // The bug (#94): a no came when the new commands were already in place.
  const missing = () => ({ state: "needs-action", command: PREPARE, reason: "absent policy" });
  for (const [answers, policy, replaced] of [[["n"], missing, false], [["y", "n"], missing, false], [["y"], undefined, true]]) {
    const given = host();
    if (policy) given.io.policyReadiness = policy;
    given.io.askTerminal = async () => answers.shift();
    given.io.ensurePackages = async (admit) => { const yes = await admit(); if (yes) given.calls.push(["replaced"]); return yes; };
    const { exit, report } = await new InstallChain(plan(), given.io).run();
    assert.equal(given.calls.some(([name]) => name === "replaced"), replaced);
    assert.equal(exit, replaced ? EXIT_OK : EXIT_REFUSED);
    assert.equal(report.problems.length, replaced ? 0 : 1, "the reason is told once");
  }
});

test("--no-prompt refuses an unknown artifact before connect with one complete digest-bound command", async () => {
  const given = host();
  const { exit } = await new InstallChain(plan("--no-prompt"), given.io).run();
  assert.equal(exit, EXIT_REFUSED);
  assert.equal(given.asked.length, 0);
  assert.equal(given.calls.some(c => c[0] === "connect"), false);
  const commands = given.io.said.join("\n").split("\n").filter(line => line.startsWith("'/stack/node' '/stack/aify-env-install.mjs'"));
  assert.equal(commands.length, 1);
  assert.equal(commands[0], "'/stack/node' '/stack/aify-env-install.mjs' '--connect' 'aify-comms=http://comms.test:8800' '--client' 'claude' '--secret' 'aify-comms.credentialRef=/k' '--no-prompt' '--approve' 'D1'");
});

test("with no terminal, an unknown artifact refuses before connect and prints the same runnable action", async () => {
  const given = host({ answer: null });
  const { exit } = await new InstallChain(plan(), given.io).run();
  assert.equal(exit, EXIT_REFUSED);
  assert.equal(given.asked.length, 1);
  assert.equal(given.calls.some(c => c[0] === "connect"), false);
  assert.equal(given.io.said.join("\n").split("\n").filter(line => line.startsWith("'/stack/node' '/stack/aify-env-install.mjs'")).length, 1);
});

const SKILLS = { id: "comms-skills", source: "zimdin12/aify-comms@cab3ab20", digest: "D2" };

test("nobody to ask: one refusal names every artifact of every service and the missing policy, with the commands in order", async () => {
  const other = parseChainArgs(["--connect", "aify-comms=http://comms.test:8800", "--connect", "other=http://other.test", "--client", "claude", "--no-prompt"]);
  for (const [answer, chosen] of [[undefined, other], [null, parseChainArgs(other.argv.filter((word) => word !== "--no-prompt"))]]) {
    const given = host({ answer });
    given.io.unapproved = async (name, url, approve) => (name === "other" ? [SKILLS] : [BRIDGE, SKILLS]).filter((u) => !approve.includes(u.digest));
    given.io.policyReadiness = () => ({ state: "needs-action", command: PREPARE, reason: "absent policy" });
    const { exit, report } = await new InstallChain(chosen, given.io).run();
    assert.equal(exit, EXIT_REFUSED);
    assert.equal(given.asked.length, answer === null ? 1 : 0, "without a terminal it tries to ask once");
    assert.equal(report.problems.length, 1);
    const lines = report.problems[0].split("\n");
    assert.deepEqual(lines.slice(0, -1), [
      "aify-comms: comms-bridge from zimdin12/aify-comms@cab3ab20 is not approved (tuple D1)",
      "aify-comms: comms-skills from zimdin12/aify-comms@cab3ab20 is not approved (tuple D2)",
      "other: comms-skills from zimdin12/aify-comms@cab3ab20 is not approved (tuple D2)",
      "policy: absent policy", "first run:", "'sudo' '/usr/bin/node' '/wrapper/channel-install.mjs' 'prepare-policy' '--path' '/etc/policy.json'",
      "then, to approve what is listed above and install, run:"]);
    assert.match(lines.at(-1), /^'\/stack\/node' '\/stack\/aify-env-install\.mjs' .*'--approve' 'D1' '--approve' 'D2'$/);
    // The printed command, taken as typed, gets past the approvals.
    const again = parseChainArgs([...lines.at(-1).matchAll(/'([^']*)'/g)].map((word) => word[1]).slice(2));
    assert.deepEqual(again.approve, ["D1", "D2"]);
  }
});

test("a policy that refuses the channel is named beside the approvals, without a command for it", async () => {
  const given = host();
  given.io.policyReadiness = () => ({ state: "refused", command: null, reason: "an admin policy refuses it" });
  const { report } = await new InstallChain(plan("--no-prompt"), given.io).run();
  assert.match(report.problems[0], /\npolicy: an admin policy refuses it\nto approve what is listed above/);
  assert.doesNotMatch(report.problems[0], /first run/);
});

test("root prepares the policy without a question, only after the approvals, and one line names the file", async () => {
  for (const noPrompt of [[], ["--no-prompt"]]) {
    for (const unapproved of [[], [BRIDGE]]) {
      const given = host({ unapproved, answer: null });
      given.io.root = true;
      let prepared = 0;
      given.io.policyReadiness = () => (prepared ? { state: "ready" } : { state: "needs-action", command: { ...PREPARE, elevate: false }, reason: "absent" });
      given.io.preparePolicy = async () => { prepared++; return 0; };
      const { exit, report } = await new InstallChain(plan(...noPrompt), given.io).run();
      assert.equal(exit, unapproved.length ? EXIT_REFUSED : EXIT_OK);
      assert.equal(prepared, unapproved.length ? 0 : 1, "nothing is written by a run that is refused");
      assert.equal(given.asked.some((question) => /policy/.test(question)), false);
      assert.equal(given.io.said.filter((line) => /root/.test(line)).length, prepared);
      if (prepared) assert.ok(given.io.said.includes("running as root: wrote Claude's channel policy, /etc/policy.json"));
      else assert.doesNotMatch(report.problems[0], /policy|first run/);
    }
  }
});

test("CONTROL: an already approved artifact is not asked about", async () => {
  const given = host({ unapproved: [] });
  const { exit } = await new InstallChain(plan(), given.io).run();
  assert.equal(exit, EXIT_OK);
  assert.equal(given.asked.length, 0);
});

for (const answer of [null, "n", "yes"]) {
  test(`policy-only preparation requires consent and a fresh owner read, answer ${answer}`, async () => {
    const given = host({ unapproved: [], answer });
    let reads = 0, preparations = 0;
    given.io.policyReadiness = clients => {
      assert.deepEqual(clients, ["claude"]);
      reads++;
      return preparations ? { state: "ready", command: null, reason: "prepared" }
        : { state: "needs-action", command: PREPARE, reason: "absent policy" };
    };
    given.io.preparePolicy = async command => { assert.equal(command, PREPARE); preparations++; return 0; };
    const { exit } = await new InstallChain(plan(), given.io).run();
    const yes = answer === "yes";
    assert.equal(exit, yes ? EXIT_OK : EXIT_REFUSED);
    assert.equal(preparations, yes ? 1 : 0);
    assert.equal(reads, yes ? 2 : 1);
    assert.equal(given.calls.some(c => c[0] === "connect"), yes);
    if (!yes) assert.equal(given.io.said.join("\n").split("\n").filter(line => line.startsWith("'sudo' '/usr/bin/node'")).length, 1);
  });
}

test("noninteractive policy absence never prompts, prepares or publishes", async () => {
  const given = host({ unapproved: [] });
  given.io.policyReadiness = () => ({ state: "needs-action", command: PREPARE, reason: "absent" });
  const { exit } = await new InstallChain(plan("--no-prompt"), given.io).run();
  assert.equal(exit, EXIT_REFUSED);
  assert.equal(given.asked.length, 0);
  assert.equal(given.calls.some(c => c[0] === "connect"), false);
});

test("a preparation exit zero without owner readiness still refuses before publication", async () => {
  const given = host({ unapproved: [], answer: "yes" });
  given.io.policyReadiness = () => ({ state: "needs-action", command: PREPARE, reason: "still absent" });
  given.io.preparePolicy = async () => 0;
  const { exit } = await new InstallChain(plan(), given.io).run();
  assert.equal(exit, EXIT_REFUSED);
  assert.equal(given.calls.some(c => c[0] === "connect"), false);
});

test("an unknown or owner-refused policy result cannot authorize connect", async () => {
  for (const result of [null, { state: "unknown" }, { state: "refused", command: null, reason: "admin policy" }]) {
    const given = host({ unapproved: [] });
    given.io.policyReadiness = () => result;
    const { exit } = await new InstallChain(plan(), given.io).run();
    assert.equal(exit, EXIT_REFUSED);
    assert.equal(given.calls.some(c => c[0] === "connect"), false);
  }
});

test("unapprovedArtifacts lists what neither the catalogue nor --approve covers, and skips a pending source", async () => {
  const spec = { artifacts: [
    { id: "a", kind: "file-set", source: { git: { repo: "o/a", revision: "r1" } } },
    { id: "b", kind: "package", source: { git: { repo: "o/b", revision: "r2" } } },
    { id: "c", kind: "file-set", source: { git: { repo: "o/c", revision: "r3" } } },
    { id: "d", kind: "package", source: { pending: "published later" } },
  ] };
  const p = { fetchSpec: async () => spec, validateSpec: () => ({ ok: true }), tupleDigest: (a) => `T-${a.id}`,
    catalogue: ["T-a"], approve: ["T-b"] };
  assert.deepEqual(await unapprovedArtifacts("svc", "http://x", p), [{ id: "c", source: "o/c@r3", digest: "T-c" }]);
  const refused = { ...p, validateSpec: () => ({ ok: false, errors: ["bad"] }) };
  assert.deepEqual(await unapprovedArtifacts("svc", "http://x", refused), []);
});
