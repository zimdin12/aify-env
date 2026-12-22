// What `npm run suite:linux` was asked, and what a finished run's log says. No files, no processes.

export const USAGE = 'Usage: npm run suite:linux -- [commit] [--node <version>]... [--distro <WSL distribution>]';

/** @returns {{commit: string, nodes: string[], distro: string|null}} defaults: HEAD, the Node running this, WSL's own */
export function options(argv, runningNode = process.versions.node) {
  const asked = { commit: null, nodes: [], distro: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--node' && /^\d+\.\d+\.\d+$/.test(argv[i + 1] ?? '')) asked.nodes.push(argv[i += 1]);
    else if (argv[i] === '--distro' && argv[i + 1]) asked.distro = argv[i += 1];
    else if (!argv[i].startsWith('-') && asked.commit === null) asked.commit = argv[i];
    else throw new Error(`${argv[i] === '--node' ? '--node needs a full version such as 24.24.0' : `not understood: ${argv[i]}`}\n${USAGE}`);
  }
  return { ...asked, commit: asked.commit ?? 'HEAD', nodes: asked.nodes.length ? asked.nodes : [runningNode] };
}

/**
 * The totals and failed test names in a log, from either of Node's two report formats.
 * `passed` needs the suite's own totals: a run that was cut off has none, whatever it exited with.
 */
export function report(log, status) {
  const count = name => {
    const found = [...log.matchAll(new RegExp(`^(?:#|ℹ) ${name} (\\d+)\\r?$`, 'gm'))].at(-1);
    return found ? Number(found[1]) : null;
  };
  const totals = Object.fromEntries(['tests', 'pass', 'fail', 'cancelled', 'skipped'].map(name => [name, count(name)]));
  const failures = [...log.matchAll(/^\s*(?:not ok \d+ - (.*?)|✖ (.*?) \([\d.]+ms\))\r?$/gm)]
    .map(([, tap, spec]) => tap ?? spec).filter(name => !/ # (?:TODO|SKIP)\b/i.test(name));
  return { totals, failures: [...new Set(failures)],
    passed: status === 0 && totals.tests > 0 && totals.fail === 0 && totals.cancelled === 0 };
}
