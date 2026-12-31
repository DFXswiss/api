'use strict';

/*
 * Judges the field `liveTest` of every row of offered-routes.json (CONTRIBUTING.md, "Live test before an endpoint
 * moves here"). It reads that file only: no network, no secret, no foreign test.
 *
 * A row names its live test and since when that test has been green without a break, per environment:
 *
 *   { "repo": "DFXswiss/app", "path": "e2e-stack/specs/shared/<file>.spec.ts", "test": "<title of the test>",
 *     "greenSince": { "dev": "2026-01-31T12:00:00Z", "prd": "2026-02-02T12:00:00Z" } }
 *
 * or, for the rows of GAP_ROWS only, the gap: { "gap": true, "note": "<what is missing>" }.
 *
 *   node scripts/live-tests/check.js [--release]     exit 0 passed, 1 a problem
 *
 * `--release` asks for Production as well. On the release pull request into main that holds without the option.
 */

const fs = require('node:fs');
const path = require('node:path');

const CATALOG = path.resolve(__dirname, '..', '..', 'offered-routes.json');
const MIN_GREEN_HOURS = 24;
const HOUR = 3_600_000;
const LIVE_REPO = 'DFXswiss/app';
// Only a file directly in this folder can run against a running system (docs/test-environments.md of DFXswiss/app).
const LIVE_PATH = /^e2e-stack\/specs\/shared\/[\w-]+(\.[\w-]+)*\.spec\.ts$/;
const TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;

// The rows answered here without a live test. The list only gets shorter: a row that has its live test leaves it, and
// no row is added. test/offered-routes.test.js pins its names and its length.
const GAP_ROWS = [
  'GET / exact',
  'GET /version exact',
  'GET /v1/asset prefix',
  'GET /v1/fiat prefix',
  'GET /v1/country prefix',
  'GET /v1/language prefix',
  'GET /v1/statistic prefix',
  'GET /v1/coin prefix',
  'GET /v1/setting prefix',
  'GET /v1/bank prefix',
  'POST /v1/telemetry/wallet-login exact',
];

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value) => typeof value === 'string' && value.trim() !== '';

// The match and the aliases belong to the name, so a row that answers more than before is another row.
const rowName = (row) => [row.method, row.path, row.match, ...(row.aliases ?? [])].join(' ');

function unknownKey(value, known) {
  const key = Object.keys(value).find((name) => !known.includes(name));
  return key === undefined ? null : `unknown key ${key}`;
}

// What is wrong with the time since when the test has been green in one environment, or null.
function greenProblem(environment, since, now, mustBeOld) {
  const time = typeof since === 'string' && TIME.test(since) ? Date.parse(since) : NaN;
  // The second half refuses a day that does not exist, which Date.parse may move to the next month.
  if (Number.isNaN(time) || new Date(time).toISOString() !== since.replace('Z', '.000Z')) {
    return `greenSince.${environment} must be a UTC time like 2026-01-31T12:00:00Z`;
  }
  if (time > now) return `greenSince.${environment} is in the future`;
  if (mustBeOld && now - time < MIN_GREEN_HOURS * HOUR) {
    const due = new Date(time + MIN_GREEN_HOURS * HOUR).toISOString();
    return `green in ${environment} for less than ${MIN_GREEN_HOURS} hours, long enough from ${due}`;
  }
  return null;
}

function liveTestProblem(name, liveTest, { now, release, gapRows }) {
  if (!isObject(liveTest)) return 'liveTest missing';
  if ('gap' in liveTest) {
    if (liveTest.gap !== true) return 'gap must be true or absent';
    if (!isText(liveTest.note)) return 'a gap needs a note';
    if (!gapRows.includes(name)) return 'a gap is not allowed here; an endpoint is answered here only with a live test';
    return unknownKey(liveTest, ['gap', 'note']);
  }
  if (liveTest.repo !== LIVE_REPO) return `repo must be ${LIVE_REPO}`;
  if (typeof liveTest.path !== 'string' || !LIVE_PATH.test(liveTest.path)) {
    return 'path must be a spec file in e2e-stack/specs/shared/';
  }
  if (!isText(liveTest.test)) return 'test must be the title of the test';
  const { greenSince } = liveTest;
  if (!isObject(greenSince)) return 'greenSince missing';
  if (greenSince.dev === undefined) return 'greenSince.dev missing';
  if (release && greenSince.prd === undefined) return 'greenSince.prd missing, which a release into main needs';
  return (
    unknownKey(liveTest, ['repo', 'path', 'test', 'greenSince', 'note']) ??
    unknownKey(greenSince, ['dev', 'prd']) ??
    greenProblem('dev', greenSince.dev, now, true) ??
    (greenSince.prd === undefined ? null : greenProblem('prd', greenSince.prd, now, release))
  );
}

// Every problem of the rows, one line each.
function liveTestProblems(routes, { now = Date.now(), release = false, gapRows = GAP_ROWS } = {}) {
  const problems = [];
  for (const row of routes) {
    const problem = liveTestProblem(rowName(row), row.liveTest, { now, release, gapRows });
    if (problem) problems.push(`${rowName(row)}: ${problem}`);
  }
  const gaps = routes.filter((row) => row.liveTest?.gap === true).map(rowName);
  for (const name of gapRows) {
    if (!gaps.includes(name)) problems.push(`${name}: no gap any more, take it off GAP_ROWS`);
  }
  return problems;
}

// GitHub names the event and, on a pull request, its base branch.
const isReleaseIntoMain = (env) => env.GITHUB_EVENT_NAME === 'pull_request' && env.GITHUB_BASE_REF === 'main';

function main(args, { env = process.env, file = CATALOG, gapRows = GAP_ROWS, log = console.log, now = Date.now() } = {}) {
  if (args.some((arg) => arg !== '--release')) {
    log('usage: check.js [--release]');
    return 1;
  }
  const release = args.includes('--release') || isReleaseIntoMain(env);
  const { routes } = JSON.parse(fs.readFileSync(file, 'utf8'));
  const problems = liveTestProblems(routes, { now, release, gapRows });
  const scope = release ? 'DEV and PRD, for a release into main' : 'DEV';
  log(`${problems.length} problems with the live tests of ${routes.length} rows (${scope}); ${gapRows.length} gaps`);
  for (const problem of problems) log(`- ${problem}`);
  return problems.length ? 1 : 0;
}

module.exports = { GAP_ROWS, MIN_GREEN_HOURS, isReleaseIntoMain, liveTestProblems, main, rowName };

if (require.main === module) process.exitCode = main(process.argv.slice(2));
