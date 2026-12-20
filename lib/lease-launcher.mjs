// Started by the monitor with a fresh claim. Never run a command on a stale handoff.
import { HeavyLease } from './heavy-lease.mjs';
const [directory, resource, id, ...command] = process.argv.slice(2);
try { process.exitCode = await new HeavyLease(directory).launch(resource, id, command); }
catch (error) { console.error(`aify-env lease: ${error.message}`); process.exitCode = 1; }
