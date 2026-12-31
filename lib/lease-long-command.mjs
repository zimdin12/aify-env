// Started by the launcher of a long run in place of lease-command.mjs: enters the run's Job and lowers the priority, which
// everything started below inherits, then does what lease-command.mjs does. No Job, no command: it would run unseen.
import { constants, getPriority, setPriority } from 'node:os';
import { WindowsLease } from './windows-lease.mjs';
import { JOB_VARIABLE } from './long-runs.mjs';
const os = new WindowsLease();
const job = os.job(process.env[JOB_VARIABLE]);
if (!job) throw new Error('the lease of this long run is gone');
os.join(job);
os.close(job);
const { PRIORITY_BELOW_NORMAL } = constants.priority;
try { if (getPriority() < PRIORITY_BELOW_NORMAL) setPriority(PRIORITY_BELOW_NORMAL); }
catch (error) { console.error(`aify-env lease: this long run keeps its normal priority: ${error.message}`); }
await import('./lease-command.mjs');
