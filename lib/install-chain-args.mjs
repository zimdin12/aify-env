// The options of `aify-env install`: what each one means, and why a combination is refused. The chain that runs them is
// lib/install-chain.mjs.

import { HARNESS_FACTS } from './agent-definition-schema.mjs';

export const CLIENTS = Object.freeze(Object.entries(HARNESS_FACTS).filter(([, facts]) => facts.install === true).map(([name]) => name));

export const USAGE = [
  "usage: aify-env install --connect <service>=<url> ... --client <runtime> ... [options]",
  "       aify-env install --packages-only [options]",
  "  --packages-only                    install aify-env and aify-wrapper, and connect nothing",
  "  --connect <service>=<url>          a service to install and connect; repeatable",
  `  --client <${CLIENTS.join('|')}>     a runtime to set up; repeatable (PATH is never a selection)`,
  "  --secret <service>.<field>=<file>  a key for that service, read from a file; repeatable",
  "  --secret-stdin <service>.<field>   one key, read from stdin",
  "  --drop <service>=keyEnv           remove that service's legacy keyEnv only when its spec no longer sets it",
  "  --approve <digest>                 approve an artifact tuple, exactly as connect printed it; repeatable",
  "  --installer <service>=<install.sh> that service's installer, from a checkout the operator already chose",
  "  --take-over-commands               move files in ~/.local/bin that have one of our names to a backup folder",
  "  --link                             use this aify-env checkout in place, instead of a copy of it",
  "  --link-wrapper <folder>            use that aify-wrapper checkout in place",
  "  --no-prompt                        never ask; anything that needs a person fails",
].join("\n");

const NAME = /^[a-z0-9][a-z0-9-]*$/;
const FIELD = /^(?:c|[a-z][A-Za-z0-9]*C)redentialRef$/;
/** The one field --drop can remove: variables that named a key before credentials had references. */
export const LEGACY_KEY_FIELD = "keyEnv";

/** The chain's arguments, or the problem with them. A flag that would carry a key in argv is refused by name. */
export function parseChainArgs(argv) {
  const out = { argv: [...argv], connects: [], clients: [], secretFiles: [], secretStdin: null, drops: [], approve: [], installers: {}, noPrompt: false, packagesOnly: false, link: false, linkWrapper: undefined, takeOver: false, problem: "" };
  const fail = (problem) => ({ ...out, problem });
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i]);
    if (/^--(key|value|password|token)(=|$)/.test(arg) || /^--secret=/.test(arg)) {
      return fail(`${arg.split("=")[0]} would put a key in argv, where every process on this host can read it; use --secret <service>.<field>=<file> or --secret-stdin`);
    }
    if (arg === "--no-prompt") { out.noPrompt = true; continue; }
    if (arg === "--packages-only") { out.packagesOnly = true; continue; }
    if (arg === "--link") { out.link = true; continue; }
    if (arg === "--take-over-commands") { out.takeOver = true; continue; }
    const valued = ["--connect", "--client", "--secret", "--secret-stdin", "--approve", "--installer", "--drop", "--link-wrapper"];
    if (!valued.includes(arg)) return fail(`unknown option ${arg}`);
    const value = argv[i + 1];
    if (value === undefined || String(value).startsWith("--")) return fail(`${arg} needs a value`);
    i += 1;
    if (arg === "--client") {
      if (!CLIENTS.includes(value)) return fail(`unknown client ${value} (${CLIENTS.join(", ")})`);
      if (!out.clients.includes(value)) out.clients.push(value);
    } else if (arg === "--link-wrapper") {
      out.linkWrapper = value;
    } else if (arg === "--approve") {
      out.approve.push(value);
    } else if (arg === "--secret-stdin") {
      const key = secretKey(value);
      if (!key) return fail(`--secret-stdin takes <service>.<field>, with a credential reference field`);
      // connect reads only a service's key from stdin; any other field would need a file this chain writes, which it
      // does not do (a plaintext file has no Windows ACL custody here).
      if (key.field !== "credentialRef") return fail(`--secret-stdin carries only a service's key (credentialRef); give ${value} with --secret ${value}=<file>`);
      if (out.secretStdin) return fail("only one key can come from stdin");
      out.secretStdin = key;
    } else {
      const at = value.indexOf("=");
      if (at < 1) return fail(`${arg} takes <name>=<value>`);
      const left = value.slice(0, at), right = value.slice(at + 1);
      if (!right) return fail(`${arg} ${left}= has no value`);
      if (arg === "--secret") {
        const key = secretKey(left);
        if (!key) return fail(`--secret takes <service>.<field>=<file>, with a credential reference field`);
        out.secretFiles.push({ ...key, file: right });
      } else if (!NAME.test(left)) {
        return fail(`${left} is not a service name`);
      } else if (arg === "--installer") {
        out.installers[left] = right;
      } else if (arg === "--drop") {
        if (right !== LEGACY_KEY_FIELD) return fail("--drop takes <service>=keyEnv");
        if (out.drops.includes(left)) return fail(`a drop is requested twice for ${left}`);
        out.drops.push(left);
      } else {
        try {
          const url = new URL(right);
          if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error();
        } catch {
          return fail(`${right} is not an http(s) url without credentials`);
        }
        if (out.connects.some((c) => c.name === left)) return fail(`${left} is connected twice`);
        out.connects.push({ name: left, url: right });
      }
    }
  }
  if (!out.connects.length && !out.packagesOnly) return fail("name at least one --connect <service>=<url>, or --packages-only");
  if (out.packagesOnly && (out.connects.length || out.clients.length || out.approve.length)) return fail("--packages-only connects nothing; leave out --connect, --client and --approve");
  const named = new Set(out.connects.map((c) => c.name));
  for (const s of [...out.secretFiles, ...(out.secretStdin ? [out.secretStdin] : [])]) {
    if (!named.has(s.service)) return fail(`a key is given for ${s.service}, which is not connected`);
  }
  for (const s of Object.keys(out.installers)) if (!named.has(s)) return fail(`an installer is given for ${s}, which is not connected`);
  for (const s of out.drops) if (!named.has(s)) return fail(`a drop is requested for ${s}, which is not connected`);
  const keys = [...out.secretFiles, ...(out.secretStdin ? [out.secretStdin] : [])].map((s) => `${s.service}.${s.field}`);
  if (new Set(keys).size !== keys.length) return fail("one key is given twice");
  return out;
}

function secretKey(text) {
  const at = String(text).lastIndexOf(".");
  const service = String(text).slice(0, at), field = String(text).slice(at + 1);
  return at > 0 && NAME.test(service) && FIELD.test(field) ? { service, field } : null;
}
