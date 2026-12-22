// `node in-a-terminal.mjs <script>`: runs a Node script in a terminal of its own and prints {exitCode, shown} as JSON.
// Out-of-process because node-pty can keep its owner running after the target has ended. It ends the target after 20 s.
import { createRequire } from 'node:module';
const terminal = createRequire(import.meta.url)('node-pty').spawn(process.execPath, [process.argv[2]], { cols: 80, rows: 30 });
let shown = '';
terminal.onData((text) => { shown += text; });
const limit = setTimeout(() => terminal.kill(), 20000);
terminal.onExit(({ exitCode }) => {
  clearTimeout(limit);
  process.stdout.write(JSON.stringify({ exitCode, shown }), () => process.exit(0));
});
