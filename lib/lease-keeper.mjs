// `start` starts the keeper, waits until it holds the job, names it and ends, so the keeper has no living parent.
import { spawn } from 'node:child_process';
import { writeSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { HeavyLease } from './heavy-lease.mjs';
const [step, directory, resource, id] = process.argv.slice(2);
if (step === 'start') {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'keep', directory, resource, id],
    { cwd: directory, stdio: ['ignore', 'pipe', 'ignore'], detached: true, windowsHide: true });
  child.stdout.once('data', () => { writeSync(1, String(child.pid)); child.unref(); child.stdout.destroy(); });
} else new HeavyLease(directory).keep(resource, id, () => writeSync(1, 'holding'));
