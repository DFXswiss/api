'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { main } = require('./app-e2e');
const { MAX_AGE_HOURS } = require('./check');
const { HEADER } = require('./run');

const NOW = Date.parse('2026-01-31T12:00:00Z');
const HOUR = 3_600_000;
const at = (ms) => `${new Date(NOW + ms).toISOString().slice(0, 19)}Z`;
const pass = (name, ms = -HOUR, until = '') => `${name},${at(ms)},9.0,4,pass,${until}`;
const fail = (name, until = '') => `${name},${at(-HOUR)},9.0,4,fail,${until}`;

// The exit code and the report for a checkout of the app with these rows and entries.
function judged(t, rows, { names = ['e2e/a', 'e2e/b', 'visual/a'], entries = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'app-e2e-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  put('scripts/test-runs/runs.json', JSON.stringify({ runs: names.map((name) => ({ name })) }));
  if (rows) put('docs/test-results.csv', `${[HEADER, ...rows].join('\n')}\n`);
  for (const [name, text] of Object.entries(entries)) put(`docs/test-results/${name}`, text);
  const lines = [];
  const code = main(['--root', root], { log: (line) => lines.push(line), now: NOW });
  return { code, text: lines.join('\n') };
}

test('green rows of up to 72 hours pass, and rows of other kinds of runs count for nothing', (t) => {
  const { code, text } = judged(t, [pass('e2e/a', -MAX_AGE_HOURS * HOUR), pass('e2e/b'), fail('visual/a')]);
  assert.equal(code, 0);
  assert.equal(text, '0 of 2 runs of the full-stack E2E of DFXswiss/app due; 0 ignored');
});

test('a red row, an old one, one of the future and one that never ran are red', (t) => {
  const reasons = [
    [fail('e2e/b'), 'red'],
    [pass('e2e/b', -MAX_AGE_HOURS * HOUR - 1000), 'older than 72 h'],
    [pass('e2e/b', 1000), 'in the future'],
    ['e2e/b,0,0,0,,', 'never run'],
  ];
  for (const [row, reason] of reasons) {
    const { code, text } = judged(t, [pass('e2e/a'), row]);
    assert.equal(code, 1, reason);
    assert.match(text, new RegExp(`^1 of 2 .*\\n- e2e/b: ${reason}$`));
  }
});

test('an ignored row holds nothing back until its time, and a time over 30 days is red', (t) => {
  assert.equal(judged(t, [pass('e2e/a'), fail('e2e/b', at(HOUR))]).code, 0);
  assert.equal(judged(t, [pass('e2e/a'), fail('e2e/b', at(-1000))]).code, 1);
  assert.equal(judged(t, [pass('e2e/a'), pass('e2e/b', -HOUR, at(31 * 24 * HOUR))]).code, 1);
});

test('the entries beside the file count: a newer red run makes a green row red', (t) => {
  const entries = { '20260131T115959Z-0123abcd.csv': `0123abcd,${at(-1000)},9.0,4,fail,,e2e/b\n` };
  const { code, text } = judged(t, [pass('e2e/a'), pass('e2e/b')], { entries });
  assert.equal(code, 1);
  assert.match(text, /- e2e\/b: red$/);
});

test('what cannot be judged never passes', (t) => {
  const rows = [pass('e2e/a'), pass('e2e/b')];
  assert.equal(judged(t, undefined).code, 2);
  assert.equal(judged(t, rows.slice(0, 1)).code, 2, 'a run without a row');
  assert.equal(judged(t, [...rows, pass('e2e/c')]).code, 2, 'a row without a run');
  assert.equal(judged(t, [...rows, pass('e2e/b')]).code, 2, 'a row that stands twice');
  assert.equal(judged(t, [rows[0], 'e2e/b,soon,9.0,4,pass,']).code, 2, 'an unreadable row');
  assert.equal(judged(t, rows, { names: ['visual/a'] }).code, 2, 'no run e2e/');
  const quiet = { log: () => {}, now: NOW };
  assert.equal(main(['--root', path.join(os.tmpdir(), 'no-such-checkout')], quiet), 2);
  assert.equal(main([], quiet), 2);
});
