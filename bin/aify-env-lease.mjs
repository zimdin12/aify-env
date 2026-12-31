import { HeavyLease, classes, declarations, resources } from '../lib/heavy-lease.mjs';

const [verb, resource, ...rest] = process.argv.slice(2);
const choices = resources.join('|');
const kinds = Object.keys(classes);
const count = text => /^[1-9][0-9]{0,8}$/.test(text ?? '') ? Number(text) : null;

// What a run declares before `--`: nothing for gpu, exactly class, cores and memory for host-heavy. Class long declares
// no cores, since it runs beside every other job.
// undefined means the declaration is malformed.
function declaration(flags) {
  if (resource === 'gpu') return flags.length ? undefined : null;
  if (flags.length % 2) return undefined;
  const given = new Map();
  for (let i = 0; i < flags.length; i += 2) given.set(flags[i], flags[i + 1]);
  const cores = count(given.get('--cores')), memory = count(given.get('--memory-mib'));
  const kind = given.get('--class');
  if (kind === 'long' && flags.length === 4 && given.size === 2 && memory) return { class: kind, cores: 0, memory };
  if (flags.length !== 6 || given.size !== 3 || kind === 'long' || !kinds.includes(kind) || !cores || !memory) return undefined;
  return { class: kind, cores, memory };
}

try {
  const stop = rest.indexOf('--');
  const demand = verb === 'run' && resources.includes(resource) && stop !== -1 ? declaration(rest.slice(0, stop)) : undefined;
  const command = stop === -1 ? [] : rest.slice(stop + 1);
  if (verb === 'status' && resource === undefined) {
    const rows = new HeavyLease().list();
    console.log(JSON.stringify(rows));
    if (rows.some(row => row.state === 'unknown')) process.exitCode = 1;
  } else if (verb === 'release' && resources.includes(resource) && rest[0] === '--orphaned' &&
      (rest.length === 1 || (rest.length === 3 && rest[1] === '--claim' && rest[2]))) {
    new HeavyLease().release(resource, message => console.error(message), rest[2]);
  } else if (demand !== undefined && command[0]) {
    process.exitCode = await new HeavyLease().run(resource, command,
      (name, why) => console.error(`Waiting for ${name}: ${why}`), demand);
  } else {
    console.error('Usage: aify-env lease status\n' +
      declarations.map(flags => `       aify-env lease run host-heavy ${flags} -- <program> [args...]\n`).join('') +
      '       aify-env lease run gpu -- <program> [args...]\n' +
      `       aify-env lease release ${choices} --orphaned [--claim <id>]`);
    process.exitCode = 64;
  }
} catch (error) {
  console.error(`aify-env lease: ${error.message}`);
  process.exitCode = error.exitCode ?? 1;
}
