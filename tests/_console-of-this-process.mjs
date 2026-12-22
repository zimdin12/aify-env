// Prints which console this process has: `node _console-of-this-process.mjs [careless]`. With `careless` it then starts
// itself again WITHOUT windowsHide, but only when it has a console to share: without one, that would open a window on
// the desktop of whoever runs the tests.
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const koffi = createRequire(import.meta.url)('koffi');
const kernel = koffi.load('kernel32.dll'), user = koffi.load('user32.dll');
const processes = kernel.func('uint32_t __stdcall GetConsoleProcessList(_Out_ uint32_t *pids, uint32_t count)');
const pids = new Uint32Array(64), count = processes(pids, pids.length);
const window = kernel.func('void* __stdcall GetConsoleWindow()')();
const shown = window !== null && user.func('int __stdcall IsWindowVisible(void*)')(window) !== 0;
console.log(JSON.stringify({ console: count > 0, shown, withParent: pids.subarray(0, count).includes(process.ppid) }));
if (process.argv[2] === 'careless' && count > 0) {
  process.exitCode = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], { stdio: 'inherit' }).status;
}
