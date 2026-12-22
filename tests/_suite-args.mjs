// The `node --test` arguments tests/run-in-a-temp-root.mjs starts the suite with: its own module, so a test can read
// the argv the runner will use without starting a suite.
//
// AT MOST FOUR FILES AT ONCE by default. Unbounded, Node runs availableParallelism - 1 files at once, each free to start
// daemons, git and node children, which takes nearly every core of a shared host. AIFY_TEST_CONCURRENCY sets another
// bound; a value that is not a whole number of 1 or more is refused rather than read as the default, so a typo cannot
// quietly put the suite back on every core.
//
// THE TIMEOUT IS LOAD-BEARING (see the runner): it ends a hang, and a list that dropped it would bring the
// two-and-a-half-hour leftover daemons back while looking like a pure refactor.

// THE REPORT'S FORMAT IS NAMED, because Node's default changed: with no terminal attached, Node 22 prints TAP and Node
// 24 its own format. A log reads the same whichever Node ran it.

export const DEFAULT_CONCURRENCY = 4;

/**
 * @param {string[]} files  the test files to run
 * @param {Record<string, string|undefined>} env  where AIFY_TEST_CONCURRENCY is read
 * @param {boolean} terminal  whether a person is watching
 * @returns {string[]} the arguments after the node binary
 */
export function suiteArgs(files, env = process.env, terminal = Boolean(process.stdout.isTTY)) {
  const asked = env.AIFY_TEST_CONCURRENCY;
  const concurrency = asked === undefined || asked === '' ? DEFAULT_CONCURRENCY : Number(asked);
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new Error(`AIFY_TEST_CONCURRENCY must be a whole number of 1 or more, not ${JSON.stringify(asked)}`);
  }
  return ['--test', '--test-timeout=600000', `--test-concurrency=${concurrency}`, `--test-reporter=${terminal ? 'spec' : 'tap'}`, ...files];
}
