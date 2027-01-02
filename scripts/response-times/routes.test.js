'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { listEndpoints } = require('./routes');
const { FILE, ROOT, formatCsv, readRows, renew } = require('./update');

const ALLOWLIST = `
export const CACHE_PREFIXES = [
  '/v1/asset',
];
export const EXACT_GET_PATHS = [
  '/',
];
export const DERIVED_GET_PATHS = [
  '/v1/asset/status',
];
export const PREFLIGHT_PREFIXES = [
  '/v1/asset',
];
export const QUERY_GET_TARGETS = [];
`;

function endpointsOf(allowlist, controller, others = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'response-times-'));
  try {
    for (const [file, text] of [
      ['listed-route/allowlist.ts', allowlist],
      ['wallet-login-metrics/wallet-login-metrics.controller.ts', controller],
      ...others,
    ]) {
      fs.mkdirSync(path.dirname(path.join(root, 'src', file)), {
        recursive: true,
      });
      fs.writeFileSync(path.join(root, 'src', file), text);
    }
    return listEndpoints(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('names the listed paths, the nested paths of a prefix, their preflights, the login records, the two forwarded groups and the wait', () => {
  // An exact path has no preflight here: its OPTIONS is forwarded.
  assert.deepEqual(endpointsOf(ALLOWLIST, `@Controller('v1/records')`), [
    'GET /',
    'GET /v1/asset',
    'GET /v1/asset/*',
    'GET /v1/asset/status',
    'OPTIONS /v1/asset',
    'OPTIONS /v1/asset/*',
    'OPTIONS /v1/asset/status',
    'POST /v1/records',
    'OPTIONS /v1/records',
    'ANY /v1/wallet/*',
    'ANY /*',
    'WAITED /*',
  ]);
});

test('fails when a list, its entries or the path of the login records is not found', () => {
  assert.throws(() => endpointsOf('', `@Controller('v1/records')`), /no list CACHE_PREFIXES/);
  assert.throws(() => endpointsOf(ALLOWLIST.replaceAll(`'`, '"'), ''), /cannot read an entry of CACHE_PREFIXES/);
  assert.throws(() => endpointsOf(ALLOWLIST, ''), /no controller path/);
});

test('names a preflight only on and below a prefix of PREFLIGHT_PREFIXES, which must be a listed prefix', () => {
  const two = ALLOWLIST.replace(`  '/v1/asset',\n`, `  '/v1/asset',\n  '/v1/fiat',\n`);
  const preflights = (names) => names.filter((name) => name.startsWith('OPTIONS '));

  // Two listed prefixes, one with a preflight: the other has its GETs alone.
  const names = endpointsOf(two, `@Controller('v1/records')`);
  assert.ok(names.includes('GET /v1/fiat') && names.includes('GET /v1/fiat/*'));
  assert.deepEqual(preflights(names), ['OPTIONS /v1/asset', 'OPTIONS /v1/asset/*', 'OPTIONS /v1/asset/status', 'OPTIONS /v1/records']);
  // A derived path below a prefix without a preflight has none either.
  const other = two.replace(`PREFLIGHT_PREFIXES = [\n  '/v1/asset',`, `PREFLIGHT_PREFIXES = [\n  '/v1/fiat',`);
  assert.deepEqual(preflights(endpointsOf(other, `@Controller('v1/records')`)), ['OPTIONS /v1/fiat', 'OPTIONS /v1/fiat/*', 'OPTIONS /v1/records']);
  const unlisted = ALLOWLIST.replace(`PREFLIGHT_PREFIXES = [\n  '/v1/asset',`, `PREFLIGHT_PREFIXES = [\n  '/v1/other',`);
  assert.throws(() => endpointsOf(unlisted, `@Controller('v1/records')`), /PREFLIGHT_PREFIXES names \/v1\/other, which is no entry of CACHE_PREFIXES/);
});

test('names a listed target with a query by its whole target, with its preflight', () => {
  const withTarget = ALLOWLIST.replace('QUERY_GET_TARGETS = [];', `QUERY_GET_TARGETS = [\n  '/v1/asset?kind=all',\n];`);
  const plain = endpointsOf(ALLOWLIST, `@Controller('v1/records')`);
  const names = endpointsOf(withTarget, `@Controller('v1/records')`);

  assert.deepEqual(
    names.filter((name) => !plain.includes(name)),
    ['GET /v1/asset?kind=all', 'OPTIONS /v1/asset?kind=all'],
  );
  // The other names and their order stay.
  assert.deepEqual(
    names.filter((name) => plain.includes(name)),
    plain,
  );
});

test('takes an empty list as one without a path', () => {
  const empty = ALLOWLIST.replaceAll(`  '/v1/asset',\n`, '');

  assert.deepEqual(
    endpointsOf(empty, `@Controller('v1/records')`),
    // Without the prefix also the derived path below it has no preflight.
    endpointsOf(ALLOWLIST, `@Controller('v1/records')`).filter((name) => !/asset(\/\*)?$/.test(name) && !name.startsWith('OPTIONS /v1/asset')),
  );
});

test('takes no path from a comment', () => {
  const commented = ALLOWLIST.replace(`  '/',`, `  '/', // not '/old'\n  /* nor\n  '/older', */`);

  assert.deepEqual(
    endpointsOf(commented, `@Controller('v1/records')`),
    endpointsOf(ALLOWLIST, `@Controller('v1/records')`),
  );
});

test('has a row in docs/response-times.csv for every endpoint of the code and no other', () => {
  const rows = readRows(FILE);

  assert.equal(
    formatCsv(renew(rows, listEndpoints(ROOT), []).rows),
    formatCsv(rows),
    'run node scripts/response-times/update.js',
  );
});

test('fails for a route in a place it does not read', () => {
  const login = `@Controller('v1/records')\nexport class A {\n  @Post()\n  a() {}\n`;
  assert.ok(endpointsOf(ALLOWLIST, login).length > 0);
  assert.throws(() => endpointsOf(ALLOWLIST, `${login}  @Get('new')\n  b() {}\n`), /@Get\('new'\) is a route/);
  const other = ['new/new.controller.ts', `@Controller('v1/new')\nexport class B {}\n`];
  assert.throws(() => endpointsOf(ALLOWLIST, login, [other]), /src\/new\/new\.controller\.ts: @Controller\('v1\/new'\)/);
});

test('lists every path of the usage catalog', () => {
  const endpoints = listEndpoints(ROOT);
  const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'offered-routes.json'), 'utf8'));
  const routes = catalog.routes ?? catalog.paths ?? catalog;

  assert.ok(routes.length > 0);
  for (const { method, path: route } of routes)
    assert.ok(endpoints.includes(`${method} ${route}`), `${method} ${route}`);
});
