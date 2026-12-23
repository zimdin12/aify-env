// A code provider worker whose language server builds an index: it says so twice, then the index is finished.
// Every other answer lists the lines it was given before. It ends with its input, and after a minute at the latest.
import { createInterface } from 'node:readline';
const lines = [], minute = setTimeout(() => process.exit(), 60_000);
let left = 2;
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  const answer = request.call === 'indexing' ? left-- > 0 ? { indexing: true, servers: [{ repoRoot: 'C:/w', language: 'cpp', since: '2026-01-02T03:04:05.000Z' }] } : { indexing: false } : { value: { worker: process.pid, lines: [...lines] }, provenance: null };
  lines.push(request);
  process.stdout.write(JSON.stringify({ id: request.id, ok: true, ...answer }) + '\n');
}
clearTimeout(minute);
