// Started by the lease for every command: `node lease-command.mjs <program> [argument...]`. It has the console that the
// command and everything below it share, and that console has no window.
//
// WHY A PROCESS OF ITS OWN. The command has to outlive the lease's monitor and launcher, and Node ends an ordinary child
// with its parent. The other kind, a detached child, has no console on Windows, and then `windowsHide` does nothing:
// each console program below it opened a window on the desktop. So this process is the detached one, and the command is
// its ordinary child. Input, output and the exit code are the command's own.
import { spawn } from 'node:child_process';
const [program, ...args] = process.argv.slice(2);
const child = spawn(program, args, { stdio: 'inherit', windowsHide: true });
child.once('error', error => { console.error(`aify-env lease: ${error.message}`); process.exitCode = 1; });
child.once('exit', code => { process.exitCode = code ?? 1; });
