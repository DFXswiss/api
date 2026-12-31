'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { MIN_GREEN_HOURS, isReleaseIntoMain, liveTestProblems, main, rowName } = require('./check');

const NOW = Date.parse('2026-01-31T12:00:00Z');
const HOUR = 3_600_000;
const at = (hours) => `${new Date(NOW + hours * HOUR).toISOString().slice(0, 19)}Z`;
const OLD = at(-MIN_GREEN_HOURS);
const YOUNG = at(-MIN_GREEN_HOURS + 1);
const RELEASE = { GITHUB_EVENT_NAME: 'pull_request', GITHUB_BASE_REF: 'main' };

const live = (greenSince = { dev: OLD, prd: OLD }, more = {}) => ({
  repo: 'DFXswiss/app',
  path: 'e2e-stack/specs/shared/front-api-asset.spec.ts',
  test: 'the buy page lists the assets',
  greenSince,
  ...more,
});
const row = (liveTest, more = {}) => ({ method: 'GET', path: '/v1/new', match: 'prefix', ...more, liveTest });
const gap = { gap: true, note: 'no live test' };

const problemsOf = (liveTest, options = {}) => liveTestProblems([row(liveTest)], { now: NOW, gapRows: [], ...options });

function run(t, rows, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-tests-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'offered-routes.json');
  fs.writeFileSync(file, JSON.stringify({ routes: rows }));
  const lines = [];
  const { args = [], ...rest } = options;
  const code = main(args, { env: {}, file, gapRows: [], log: (line) => lines.push(line), now: NOW, ...rest });
  return { code, text: lines.join('\n') };
}

test('a row whose live test has been green for 24 hours passes', () => {
  assert.deepEqual(problemsOf(live()), []);
  assert.deepEqual(problemsOf(live({ dev: OLD })), []);
  assert.deepEqual(problemsOf(live({ dev: OLD, prd: YOUNG })), []);
  assert.deepEqual(problemsOf(live(undefined, { note: 'the buy flow' })), []);
});

test('a listed row without liveTest fails', () => {
  for (const missing of [undefined, null, [], 'yes']) {
    assert.deepEqual(problemsOf(missing), ['GET /v1/new prefix: liveTest missing']);
  }
});

test('a malformed liveTest fails and names what is wrong', () => {
  const cases = [
    [live(undefined, { repo: 'DFXswiss/packages' }), /repo must be DFXswiss\/app/],
    [live(undefined, { repo: undefined }), /repo must be/],
    [live(undefined, { path: 'e2e-stack/specs/buy.spec.ts' }), /path must be a spec file/],
    [live(undefined, { path: 'e2e-stack/specs/shared/../buy.spec.ts' }), /path must be a spec file/],
    [live(undefined, { path: 'e2e-stack/specs/shared/buy.ts' }), /path must be a spec file/],
    [live(undefined, { path: undefined }), /path must be a spec file/],
    [live(undefined, { test: ' ' }), /title of the test/],
    [live(undefined, { test: undefined }), /title of the test/],
    [live(undefined, { pullRequest: 1 }), /unknown key pullRequest/],
    [live(undefined, { branch: 'x' }), /unknown key branch/],
    [live(null), /greenSince missing/],
    [live({}), /greenSince\.dev missing/],
    [live({ prd: OLD }), /greenSince\.dev missing/],
    [live({ dev: OLD, stg: OLD }), /unknown key stg/],
    [live({ dev: true }), /greenSince\.dev must be a UTC time/],
    [live({ dev: '2026-01-30' }), /greenSince\.dev must be a UTC time/],
    [live({ dev: '2026-01-30T12:00:00+01:00' }), /greenSince\.dev must be a UTC time/],
    [live({ dev: '2025-02-30T12:00:00Z' }), /greenSince\.dev must be a UTC time/],
    [live({ dev: '2025-13-01T12:00:00Z' }), /greenSince\.dev must be a UTC time/],
    [live({ dev: OLD, prd: null }), /greenSince\.prd must be a UTC time/],
    [live({ dev: at(1) }), /greenSince\.dev is in the future/],
    [live({ dev: OLD, prd: at(1) }), /greenSince\.prd is in the future/],
  ];
  for (const [liveTest, expected] of cases) {
    const problems = problemsOf(liveTest);
    assert.equal(problems.length, 1, JSON.stringify(liveTest));
    assert.match(problems[0], expected);
  }
});

test('a live test green on DEV for less than 24 hours fails in every run', () => {
  const expected = ['GET /v1/new prefix: green in dev for less than 24 hours, long enough from 2026-01-31T13:00:00.000Z'];
  assert.deepEqual(problemsOf(live({ dev: YOUNG })), expected);
  assert.deepEqual(problemsOf(live({ dev: YOUNG, prd: OLD }), { release: true }), expected);
});

test('a release into main needs 24 green hours on PRD as well', () => {
  assert.deepEqual(problemsOf(live(), { release: true }), []);
  assert.match(problemsOf(live({ dev: OLD }), { release: true })[0], /greenSince\.prd missing/);
  assert.match(problemsOf(live({ dev: OLD, prd: YOUNG }), { release: true })[0], /green in prd for less than 24 hours/);
});

test('a gap is allowed only for a row of the list, with a note', () => {
  const gapRows = ['GET /v1/new prefix'];
  assert.deepEqual(problemsOf(gap, { gapRows }), []);
  assert.deepEqual(problemsOf(gap, { gapRows, release: true }), []);
  assert.match(problemsOf(gap)[0], /a gap is not allowed here/);
  assert.match(problemsOf({ gap: true }, { gapRows })[0], /a gap needs a note/);
  assert.match(problemsOf({ gap: false, note: 'x' }, { gapRows })[0], /gap must be true or absent/);
  assert.match(problemsOf({ ...live(), ...gap }, { gapRows })[0], /unknown key repo/);
});

test('a row that answers more than before is no row of the list any more', () => {
  const gapRows = ['GET /v1/new exact'];
  assert.equal(rowName(row(gap, { match: 'exact' })), gapRows[0]);
  assert.deepEqual(liveTestProblems([row(gap, { match: 'exact' })], { now: NOW, gapRows }), []);
  for (const wider of [{ match: 'prefix' }, { match: 'exact', aliases: ['/v1/other'] }, { match: 'exact', method: 'POST' }]) {
    const problems = liveTestProblems([row(gap, wider)], { now: NOW, gapRows });
    assert.match(problems[0], /a gap is not allowed here/);
  }
});

test('a row that got its live test, or is gone, has to leave the list', () => {
  const gapRows = ['GET /v1/new prefix'];
  const expected = ['GET /v1/new prefix: no gap any more, take it off GAP_ROWS'];
  assert.deepEqual(problemsOf(live(), { gapRows }), expected);
  assert.deepEqual(liveTestProblems([], { now: NOW, gapRows }), expected);
});

test('only a pull request into main is the release into main', () => {
  assert.equal(isReleaseIntoMain(RELEASE), true);
  for (const env of [
    {},
    { ...RELEASE, GITHUB_BASE_REF: 'staging' },
    { ...RELEASE, GITHUB_EVENT_NAME: 'push' },
    { GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_BASE_REF: '' },
  ]) {
    assert.equal(isReleaseIntoMain(env), false, JSON.stringify(env));
  }
});

test('the command asks for PRD on the release pull request into main or with --release', (t) => {
  const rows = [row(live({ dev: OLD }))];
  assert.deepEqual(run(t, rows), { code: 0, text: '0 problems with the live tests of 1 rows (DEV); 0 gaps' });
  for (const options of [{ env: RELEASE }, { args: ['--release'] }]) {
    const { code, text } = run(t, rows, options);
    assert.equal(code, 1);
    assert.match(text, /greenSince\.prd missing/);
    assert.equal(run(t, [row(live())], options).code, 0);
  }
});

test('the command fails for a new row without liveTest, for a new gap and for an unknown option', (t) => {
  assert.equal(run(t, [row(undefined)]).code, 1);
  assert.equal(run(t, [row(gap)]).code, 1);
  assert.deepEqual(run(t, [row(live())], { args: ['--prd'] }), { code: 1, text: 'usage: check.js [--release]' });
});
