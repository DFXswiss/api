'use strict';

const fs = require('fs');
const path = require('path');

function fail(msg) {
  console.error('FAIL:', msg);
  process.exit(1);
}

const repoRoot = path.resolve(__dirname, '..');
const catalogPath = path.join(repoRoot, 'offered-routes.json');
if (!fs.existsSync(catalogPath)) fail('missing offered-routes.json');

const catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
if (!Array.isArray(catalog.routes) || catalog.routes.length === 0) fail('catalog.routes must be a non-empty array');

const { GAP_ROWS, liveTestProblems } = require('../scripts/live-tests/check');
const { dist } = require('./support/front-api');
const { CACHE_PREFIXES, EXACT_GET_PATHS, PREFLIGHT_PREFIXES, QUERY_GET_TARGETS, isServedPath } = dist('listed-route/allowlist.js');
const { WALLET_LOGIN_METRICS_PATH } = dist('wallet-login-metrics/wallet-login-metrics.js');

// The one path this process answers for a POST (feature walletLoginMetrics).
const POST_PATHS = [WALLET_LOGIN_METRICS_PATH];

const PUBLIC_REPOS = new Set([
  'DFXswiss/app',
  'DFXswiss/packages',
  'DFXswiss/dfx-wallet',
  'RealUnitCH/app',
]);
const METHODS = new Set(['GET', 'POST', 'OPTIONS']);

// A pointer names a file in a listed public repository: repo + path on the
// repository's default branch, repo + branch + path on a branch of that
// repository, or repo + pullRequest + path at the head of that pull request
// (its head branch may live in a fork). branch and pullRequest exclude each
// other. unidentified: true with a note sets none of these keys.
function pointerProblem(ref) {
  if (!ref || typeof ref !== 'object' || Array.isArray(ref)) return 'pointer must be an object';
  if (ref.unidentified === true) {
    if (typeof ref.note !== 'string' || !ref.note) return 'unidentified pointer needs note';
    for (const k of ['repo', 'path', 'branch', 'pullRequest']) {
      if (ref[k] !== undefined) return 'unidentified pointer must not set ' + k;
    }
    return null;
  }
  if (typeof ref.repo !== 'string' || !PUBLIC_REPOS.has(ref.repo)) {
    return 'repo must be a listed public consumer: ' + ref.repo;
  }
  if (typeof ref.path !== 'string' || !ref.path) return 'bad pointer path';
  if (ref.branch !== undefined && ref.pullRequest !== undefined) {
    return 'pointer sets both branch and pullRequest; name one of them';
  }
  if (ref.branch !== undefined && (typeof ref.branch !== 'string' || !ref.branch.trim())) {
    return 'branch must be a non-empty string';
  }
  if (ref.pullRequest !== undefined && !(Number.isInteger(ref.pullRequest) && ref.pullRequest > 0)) {
    return 'pullRequest must be a positive integer';
  }
  return null;
}

// Self-check of the pointer forms.
const POINTER_CASES = [
  ['default branch', { repo: 'DFXswiss/app', path: 'e2e/a.spec.ts' }, true],
  ['branch', { repo: 'DFXswiss/app', branch: 'e2e-x', path: 'e2e/a.spec.ts' }, true],
  ['pull request', { repo: 'DFXswiss/app', pullRequest: 1847, path: 'e2e/a.spec.ts' }, true],
  ['unidentified', { unidentified: true, note: 'none named' }, true],
  ['branch and pull request', { repo: 'DFXswiss/app', branch: 'e2e-x', pullRequest: 1847, path: 'e2e/a.spec.ts' }, false],
  ['pull request without path', { repo: 'DFXswiss/app', pullRequest: 1847 }, false],
  ['branch without path', { repo: 'DFXswiss/app', branch: 'e2e-x' }, false],
  ['pull request without repo', { pullRequest: 1847, path: 'e2e/a.spec.ts' }, false],
  ['pull request as string', { repo: 'DFXswiss/app', pullRequest: '1847', path: 'e2e/a.spec.ts' }, false],
  ['pull request zero', { repo: 'DFXswiss/app', pullRequest: 0, path: 'e2e/a.spec.ts' }, false],
  ['pull request fraction', { repo: 'DFXswiss/app', pullRequest: 18.5, path: 'e2e/a.spec.ts' }, false],
  ['empty branch', { repo: 'DFXswiss/app', branch: ' ', path: 'e2e/a.spec.ts' }, false],
  ['unlisted repo', { repo: 'example/other', pullRequest: 1, path: 'a.ts' }, false],
  ['unidentified with pull request', { unidentified: true, note: 'x', pullRequest: 1847 }, false],
  ['unidentified with branch', { unidentified: true, note: 'x', branch: 'e2e-x' }, false],
];
for (const [name, ref, ok] of POINTER_CASES) {
  const problem = pointerProblem(ref);
  if (ok && problem) fail('pointer self-check "' + name + '" must pass: ' + problem);
  if (!ok && !problem) fail('pointer self-check "' + name + '" must be refused');
}

function namesOf(row) {
  return [row.path].concat(Array.isArray(row.aliases) ? row.aliases : []);
}

function rowFor(method, urlPath, match) {
  return catalog.routes.find((row) => row.method === method && row.path === urlPath && row.match === match);
}

function catalogCovers(method, urlPath) {
  return catalog.routes.some((row) => {
    if (row.method !== method) return false;
    const names = namesOf(row);
    if (row.match === 'prefix') {
      return names.some((n) => urlPath === n || urlPath.startsWith(n + '/'));
    }
    return names.includes(urlPath);
  });
}

const seen = new Set();
for (const row of catalog.routes) {
  if (!METHODS.has(row.method)) fail('bad method: ' + row.method);
  if (typeof row.path !== 'string' || !row.path.startsWith('/')) fail('bad path: ' + row.path);
  if (row.match !== 'exact' && row.match !== 'prefix') fail('bad match for ' + row.path);
  const key = row.method + ' ' + row.path;
  if (seen.has(key)) fail('duplicate catalog row: ' + key);
  seen.add(key);

  if (row.method === 'POST') {
    if (row.match !== 'exact' || !POST_PATHS.includes(row.path)) fail('POST row is not an answered POST path: ' + row.path);
  } else if (row.path.includes('?')) {
    // A listed target with a query (QUERY_GET_TARGETS): the whole target, as
    // an exact row, for its GET and for its preflight.
    if (row.match !== 'exact' || !QUERY_GET_TARGETS.includes(row.path)) fail(row.method + ' row with a query is not a listed target with a query: ' + row.path);
    if (row.aliases !== undefined) fail('a target with a query has no alias: ' + row.path);
  } else if (row.method === 'OPTIONS') {
    // The preflight of a listed GET is answered for the prefixes of
    // PREFLIGHT_PREFIXES only, never for an exact path
    // (src/listed-route/preflight.ts).
    if (row.match !== 'prefix' || !PREFLIGHT_PREFIXES.includes(row.path)) fail('OPTIONS row is not the preflight of a prefix answered here: ' + row.path);
  } else if (!isServedPath(row.path)) fail('catalog path is not served: ' + row.path);
  if (row.match === 'prefix' && !isServedPath(row.path + '/x')) {
    fail('catalog prefix subpath is not served: ' + row.path + '/x');
  }
  for (const alias of row.aliases ?? []) {
    if (!isServedPath(alias)) fail('catalog alias is not served: ' + alias);
  }

  if (!Array.isArray(row.usedIn) || row.usedIn.length === 0) fail('usedIn missing: ' + key);
  if (!Array.isArray(row.e2e) || row.e2e.length === 0) fail('e2e missing: ' + key);

  for (const ref of row.usedIn.concat(row.e2e)) {
    const problem = pointerProblem(ref);
    if (problem) fail(problem + ' on ' + key);
  }
}

const exactGetNames = new Set();
for (const row of catalog.routes) {
  if (row.method === 'GET' && row.match === 'exact') {
    for (const n of namesOf(row)) exactGetNames.add(n);
  }
}
for (const p of EXACT_GET_PATHS) {
  if (!exactGetNames.has(p)) fail('served GET path missing from exact catalog names: ' + p);
}
for (const p of CACHE_PREFIXES) {
  const row = rowFor('GET', p, 'prefix');
  if (!row) fail('CACHE_PREFIX missing as prefix row: ' + p);
  if (!catalogCovers('GET', p + '/x')) fail('CACHE_PREFIX subpath must be catalogued as served: ' + p + '/x');
}
if (PREFLIGHT_PREFIXES.length === 0) fail('PREFLIGHT_PREFIXES must not be empty');
for (const p of PREFLIGHT_PREFIXES) {
  if (!CACHE_PREFIXES.includes(p)) fail('a preflight is answered only for a CACHE_PREFIX: ' + p);
  if (!rowFor('OPTIONS', p, 'prefix')) fail('the preflight of this prefix is answered here and missing as OPTIONS prefix row: ' + p);
}
for (const p of EXACT_GET_PATHS) {
  if (catalogCovers('OPTIONS', p)) fail('the OPTIONS of an exact path is forwarded and must not be in the catalog: ' + p);
}

const expectedKeys = new Set();
for (const p of CACHE_PREFIXES) expectedKeys.add('GET ' + p);
for (const p of PREFLIGHT_PREFIXES) expectedKeys.add('OPTIONS ' + p);
for (const p of ['/', '/version']) expectedKeys.add('GET ' + p);
// Each listed target with a query: its GET and its preflight, written out.
if (JSON.stringify(QUERY_GET_TARGETS) !== JSON.stringify(['/v1/asset?includePrivate=true'])) fail('QUERY_GET_TARGETS must be the asset list with private assets alone');
for (const target of QUERY_GET_TARGETS) {
  for (const method of ['GET', 'OPTIONS']) {
    expectedKeys.add(method + ' ' + target);
    if (!rowFor(method, target, 'exact')) fail('a listed target with a query is answered here and missing as exact ' + method + ' row: ' + target);
  }
}
for (const p of POST_PATHS) {
  expectedKeys.add('POST ' + p);
  if (!seen.has('POST ' + p)) fail('answered POST path missing from the catalog: ' + p);
}
for (const key of seen) {
  if (!expectedKeys.has(key)) fail('unexpected catalog row: ' + key);
}

// liveTest (CONTRIBUTING.md, "Live test before an endpoint moves here"): the
// rows of the catalog, and the two ways past the rule that must stay shut.
function expectLiveTestProblem(routes, expected, what) {
  if (!liveTestProblems(routes).some((problem) => expected.test(problem))) fail(what);
}
const liveProblems = liveTestProblems(catalog.routes);
if (liveProblems.length) fail('liveTest: ' + liveProblems.join('; '));
const NEW_ROW = { method: 'GET', path: '/v1/new', match: 'prefix' };
expectLiveTestProblem(
  [...catalog.routes, NEW_ROW],
  /^GET \/v1\/new prefix: liveTest missing$/,
  'a new listed route without liveTest must be refused',
);
expectLiveTestProblem(
  [...catalog.routes, { ...NEW_ROW, liveTest: { gap: true, note: 'none yet' } }],
  /^GET \/v1\/new prefix: a gap is not allowed here/,
  'a new gap must be refused',
);
for (const [index, row] of catalog.routes.entries()) {
  const { liveTest, ...without } = row;
  expectLiveTestProblem(catalog.routes.with(index, without), /: liveTest missing$/, 'a row without liveTest must be refused: ' + row.path);
}

// The list of the gaps only gets shorter. FIRST_GAP_ROWS never changes;
// GAP_COUNT goes down with every gap that is closed and never up.
const FIRST_GAP_ROWS = [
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
const GAP_COUNT = 11;
for (const name of GAP_ROWS) {
  if (!FIRST_GAP_ROWS.includes(name)) fail('GAP_ROWS must not grow: ' + name);
}
if (new Set(GAP_ROWS).size !== GAP_ROWS.length) fail('GAP_ROWS names a row twice');
if (GAP_ROWS.length !== GAP_COUNT) {
  fail('GAP_ROWS has ' + GAP_ROWS.length + ' rows, GAP_COUNT is ' + GAP_COUNT + '; lower GAP_COUNT with a closed gap, never raise it');
}

if (isServedPath('/v1/other')) fail('isServedPath unexpectedly true outside the allowlist');
if (catalogCovers('GET', '/v1/other')) fail('a path outside the allowlist must not be in the catalog');

console.log('ok offered-routes.json', catalog.routes.length, 'rows');
