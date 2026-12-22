// A code provider worker that keeps a language server and does not end when its input does: the forced end's subject.
// Each answer names both processes. Everything here ends by itself after a minute, so a failed test leaves nothing.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
const minute = "setTimeout(() => process.exit(), 60_000)";
const server = spawn(process.execPath, ['-e', minute], { stdio: 'ignore', windowsHide: true });
setTimeout(() => process.exit(), 60_000);
createInterface({ input: process.stdin }).on('line', (line) => {
  process.stdout.write(JSON.stringify({ id: JSON.parse(line).id, ok: true, value: { worker: process.pid, server: server.pid }, provenance: null }) + '\n');
});
