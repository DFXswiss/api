'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { main, release } = require('./app-e2e');
const { MAX_AGE_HOURS } = require('./check');
const { HEADER } = require('./run');

const NOW = Date.parse('2026-01-31T12:00:00Z');
const HOUR = 3_600_000;
const at = (ms) => `${new Date(NOW + ms).toISOString().slice(0, 19)}Z`;
const pass = (name, ms = -HOUR, until = '') => `${name},${at(ms)},9.0,4,pass,${until}`;
const fail = (name, until = '') => `${name},${at(-HOUR)},9.0,4,fail,${until}`;
const RUNS = ['e2e/a', 'e2e/b', 'visual/a'].map((name) => ({ name }));

// The exit code and the report for a checkout of the app with these rows and entries.
function judged(t, rows, { runs = RUNS, entries = {}, end = '\n', routes } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'app-e2e-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  put('scripts/test-runs/runs.json', JSON.stringify({ runs }));
  if (rows) put('docs/test-results.csv', `${[HEADER, ...rows].join('\n')}${end}`);
  for (const [name, text] of Object.entries(entries)) put(`docs/test-results/${name}`, text);
  const lines = [];
  const options = { log: (line) => lines.push(line), now: NOW };
  if (routes) {
    put('offered-routes.json', JSON.stringify({ routes }));
    Object.assign(options, { file: path.join(root, 'offered-routes.json'), gapRows: [] });
  }
  const code = (routes ? release : main)(['--root', root], options);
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

test('a row whose run is gone is only named, whatever its result', (t) => {
  const rows = [pass('e2e/a'), pass('e2e/b')];
  const note = '- e2e/c: a row without a run, not judged';
  for (const left of [
    pass('e2e/c'),
    fail('e2e/c'),
    pass('e2e/c', -1000 * HOUR),
    pass('e2e/c', HOUR),
    'e2e/c,0,0,0,,',
    'e2e/c,2026-02-30T08:00:00Z,9.0,4,,',
    fail('e2e/c', at(HOUR)),
    fail('e2e/c', at(31 * 24 * HOUR)),
    fail('e2e/c', 'soon'),
  ]) {
    assert.deepEqual(judged(t, [left, ...rows]), {
      code: 0,
      text: `0 of 2 runs of the full-stack E2E of DFXswiss/app due; 0 ignored\n${note}`,
    });
  }
  // Also one that only an entry holds.
  const entries = { '20260131T115959Z-0123abcd.csv': `0123abcd,${at(-1000)},9.0,4,fail,,e2e/c\n` };
  assert.equal(judged(t, rows, { entries }).code, 0);
  assert.match(judged(t, rows, { entries }).text, new RegExp(`${note}$`));
  // It hides no run that is due, and it is no row for one.
  const red = judged(t, [rows[0], fail('e2e/b'), pass('e2e/c')]);
  assert.equal(red.code, 1);
  assert.match(red.text, new RegExp(`^1 of 2 .*\\n- e2e/b: red\\n${note}$`));
  assert.equal(judged(t, [rows[0], pass('e2e/c')]).code, 2);
});

test('a run without a name is an error, so that its red row does not look left over', (t) => {
  const rows = [pass('e2e/a'), fail('e2e/b')];
  for (const run of [{}, { name: '' }, { name: ' ' }, { name: 1 }, { name: ['e2e/b'] }, 'e2e/b', null]) {
    const { code, text } = judged(t, rows, { runs: [{ name: 'e2e/a' }, run] });
    assert.equal(code, 2, JSON.stringify(run));
    assert.match(text, /\n\nscripts\/test-runs\/runs\.json: run 2 of 2 has no name$/);
  }
  for (const runs of [null, 'e2e/a', { name: 'e2e/a' }]) {
    const { code, text } = judged(t, rows, { runs });
    assert.equal(code, 2);
    assert.match(text, /\n\nscripts\/test-runs\/runs\.json has no list of runs$/);
  }
});

test('an entry hides no row that stands twice or cannot be read', (t) => {
  const older = at(-2 * HOUR);
  const entries = { '20260131T100001Z-0123abcd.csv': `0123abcd,${older},9.0,4,pass,,e2e/b\n` };
  const [green, red] = [pass('e2e/b', -3 * HOUR), fail('e2e/b')];
  assert.equal(judged(t, [pass('e2e/a'), green], { entries }).code, 0);
  for (const lines of [[green, red], [red, green], [`${red},`]]) {
    const { code, text } = judged(t, [pass('e2e/a'), ...lines], { entries });
    assert.equal(code, 2);
    assert.match(text, /\n\nnot one readable row in docs\/test-results\.csv: e2e\/b$/);
  }
  // One that an entry took away is no row any more.
  const gone = { '20260131T100001Z-0123abcd.csv': '0123abcd,0,0,0,,gone,e2e/c\n' };
  const rows = [pass('e2e/a'), pass('e2e/b'), pass('e2e/c'), fail('e2e/c')];
  assert.deepEqual(judged(t, rows, { entries: gone }), {
    code: 0,
    text: '0 of 2 runs of the full-stack E2E of DFXswiss/app due; 0 ignored',
  });
});

test('a release also needs 24 green hours of every live test on PRD, and the worse result counts', (t) => {
  const green = [pass('e2e/a'), pass('e2e/b')];
  const red = [pass('e2e/a'), fail('e2e/b')];
  const routes = (prd) => {
    const greenSince = { dev: at(-48 * HOUR), prd };
    const liveTest = { repo: 'DFXswiss/app', path: 'e2e-stack/specs/shared/a.spec.ts', test: 'a', greenSince };
    return [{ method: 'GET', path: '/v1/new', match: 'prefix', liveTest }];
  };
  const old = routes(at(-24 * HOUR));
  assert.equal(judged(t, green, { routes: old }).code, 0);
  assert.equal(judged(t, red, { routes: old }).code, 1);
  assert.equal(judged(t, undefined, { routes: old }).code, 2);
  assert.match(judged(t, green, { routes: routes(undefined) }).text, /greenSince\.prd missing/);
  for (const prd of [undefined, at(-23 * HOUR)]) {
    assert.equal(judged(t, green, { routes: routes(prd) }).code, 1);
    assert.equal(judged(t, undefined, { routes: routes(prd) }).code, 2);
  }
  // Both report, so a red row hides no missing time.
  assert.match(judged(t, red, { routes: routes(undefined) }).text, /- e2e\/b: red\n[^]*greenSince\.prd missing/);
});

test('what cannot be judged never passes', (t) => {
  const rows = [pass('e2e/a'), pass('e2e/b')];
  assert.equal(judged(t, undefined).code, 2);
  assert.equal(judged(t, rows.slice(0, 1)).code, 2, 'a run without a row');
  assert.equal(judged(t, [...rows, pass('e2e/b')]).code, 2, 'a row that stands twice');
  assert.equal(judged(t, [...rows, pass('e2e/c'), fail('e2e/c')]).code, 2, 'a left-over row that stands twice');
  assert.equal(judged(t, [rows[0], 'e2e/b,soon,9.0,4,pass,']).code, 2, 'an unreadable row');
  for (const line of ['e2e/c', 'e2e/c,soon,9.0,4,pass,', 'e2e/C,0,0,0,,', 'e2e/c,0,0,0,,,']) {
    assert.equal(judged(t, [...rows, line]).code, 2, `no row: ${line}`);
  }
  // The last row ends in `,pass,` without a line break, so only the end of the file tells that it is cut.
  assert.equal(judged(t, rows, { end: '' }).code, 2, 'a list that is cut off');
  const entries = { '20260131T115959Z-0123abcd.csv': `0123abcd,${at(-1000)},9.0,4,pass,,e2e/a\n` };
  assert.equal(judged(t, rows, { entries }).code, 0);
  assert.equal(judged(t, rows, { entries, end: '' }).code, 2, 'a list that is cut off, with an entry');
  assert.equal(judged(t, rows, { entries: { '20260131T115959Z-0123abcd.csv': 'x\n' } }).code, 2, 'an unreadable entry');
  assert.equal(judged(t, rows, { runs: [{ name: 'visual/a' }] }).code, 2, 'no run e2e/');
  const quiet = { log: () => {}, now: NOW };
  assert.equal(main(['--root', path.join(os.tmpdir(), 'no-such-checkout')], quiet), 2);
  assert.equal(main([], quiet), 2);
});
