// `npm run suite:linux` gives one line per Node version instead of a five-thousand-line log. That line must not call a
// run good when a test failed, when the suite was cut off, or when the version asked for was misread as something else.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { options, report } from '../scripts/suite-linux/plan.mjs';

const tap = (fail, cancelled = 0) => ['ok 1 - reads a record', '    not ok 1 - keeps the lock', 'not ok 2 - known gap # TODO',
  '# tests 12', '# pass 11', `# fail ${fail}`, `# cancelled ${cancelled}`, '# skipped 0', ''].join('\n');

test('a run passes only with totals, without a failure and with exit 0', () => {
  assert.equal(report(tap(0), 0).passed, true);
  assert.equal(report(tap(1), 0).passed, false, 'a failed test');
  assert.equal(report(tap(0, 1), 0).passed, false, 'a cancelled test');
  assert.equal(report(tap(0), 1).passed, false, 'a non-zero exit');
  assert.equal(report('# tests 0\n# fail 0\n# cancelled 0\n', 0).passed, false, 'a run without tests');
  const cutOff = report('ok 1 - reads a record\n', 0);
  assert.equal(cutOff.passed, false, 'a log without totals');
  assert.equal(cutOff.totals.tests, null);
});

test('failed tests are named, from both report formats', () => {
  assert.deepEqual(report(tap(1), 1).failures, ['keeps the lock']);
  const spec = report('✔ reads a record (1.2ms)\n  ✖ keeps the lock (3.4ms)\nℹ tests 2\nℹ fail 1\n', 1);
  assert.deepEqual(spec.failures, ['keeps the lock']);
  assert.equal(spec.totals.tests, 2);
});

test('the command takes a commit and several versions, and refuses what it does not understand', () => {
  assert.deepEqual(options([], '22.1.0'), { commit: 'HEAD', nodes: ['22.1.0'], distro: null });
  assert.deepEqual(options(['main', '--node', '24.24.0', '--node', '26.15.1']).nodes, ['24.24.0', '26.15.1']);
  for (const wrong of [['--node', '24'], ['--node'], ['main', 'other'], ['--fast']]) assert.throws(() => options(wrong), /Usage/);
});
