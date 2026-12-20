import { HeavyLease, resources } from '../lib/heavy-lease.mjs';

const [verb, resource, option, ...command] = process.argv.slice(2);
const choices = resources.join('|');
try {
  if (verb === 'status' && resource === undefined) {
    const rows = new HeavyLease().list();
    console.log(JSON.stringify(rows));
    if (rows.some(row => row.state === 'unknown')) process.exitCode = 1;
  } else if (verb === 'release' && resources.includes(resource) && option === '--orphaned' &&
      (!command.length || (command.length === 2 && command[0] === '--claim' && command[1]))) {
    new HeavyLease().release(resource, message => console.error(message), command[1]);
  } else if (verb === 'run' && resources.includes(resource) && option === '--' && command[0]) {
    process.exitCode = await new HeavyLease().run(resource, command, name => console.error(`Waiting for ${name}`));
  } else {
    console.error(`Usage: aify-env lease status | run ${choices} -- <program> [args...] | release ${choices} --orphaned [--claim <id>]`);
    process.exitCode = 64;
  }
} catch (error) {
  console.error(`aify-env lease: ${error.message}`);
  process.exitCode = 1;
}
