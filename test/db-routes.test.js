'use strict';

// Pins for the database routes (src/db-read/): the feature dbMasterData and the
// list FRONT_API_DB_ROUTES in both positions, the answer from the last
// background read (x-front-api: db, compact JSON like the upstream), 503 while
// there is none or it is older than CACHE_TTL_MS, a database that is down,
// failing or slow, and routes that keep the cache behaviour. The database is a
// stand-in here; test/db-routes.pg.test.js runs the same reads against a real
// Postgres.

const http = require('http');
const { loadFrontApi, withEnv, dist } = require('./support/front-api');
const { COUNTRY_DTO_COLUMNS, CountryDtoMapper, LanguageDtoMapper } = require('@dfx.swiss/api-core');

const dbRoutes = dist('db-read/db-routes.js');
const { CountryEntity, LanguageEntity } = dist('db-read/entities.js');
const { DB_MASTER_DATA_FEATURE } = dist('db-read/db-read.service.js');

function fail(msg) {
  console.error('FAIL: db_routes:', msg);
  process.exit(1);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sameJson(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

// A software test never fails for the time a request took: the maximum response
// time is judged only by the measurement of the response times (scripts/response-times/).
function request(port, method, urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: urlPath, method, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

function listen(srv) {
  return new Promise((resolve, reject) => {
    srv.listen(0, '127.0.0.1', () => resolve(srv.address().port));
    srv.on('error', reject);
  });
}

function close(srv) {
  return new Promise((resolve) => {
    if (!srv.listening) {
      resolve();
      return;
    }
    srv.close(() => resolve());
  });
}

async function captureErrors(fn) {
  const lines = [];
  const orig = console.error;
  console.error = (...args) => lines.push(args.join(' '));
  try {
    await fn();
  } finally {
    console.error = orig;
  }
  return lines;
}

async function captureLogs(fn) {
  const lines = [];
  const orig = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  try {
    await fn();
  } finally {
    console.log = orig;
  }
  return lines;
}

// Rows as TypeORM returns them for the selected columns.
const countryRows = [
  {
    id: 2,
    symbol: 'DE',
    symbol3: 'DEU',
    name: 'Germany',
    foreignName: 'Deutschland',
    ipEnable: true,
    fatfEnable: true,
    dfxEnable: true,
    dfxOrganizationEnable: false,
    nationalityStepEnable: true,
    bankEnable: true,
    checkoutEnable: false,
    cryptoEnable: true,
    realunitResidence: 'Other',
    realunitNationality: 'Ok',
    realunitResidenceExisting: null,
    realunitNationalityExisting: true,
    realunitIpEnable: null,
    realunitIpExisting: false,
    realunitTaxEnable: null,
    realunitTaxExisting: null,
    taxTinIndividual: 'Required',
    taxTinEntity: 'Optional',
    taxTinFormat: '\\d{11}',
    taxTinFormatDescription: '11 digits',
    carfEnable: true,
    carfReciprocal: false,
  },
  {
    id: 1,
    symbol: 'CH',
    symbol3: 'CHE',
    name: 'Switzerland',
    foreignName: null,
    ipEnable: false,
    fatfEnable: true,
    dfxEnable: false,
    dfxOrganizationEnable: true,
    nationalityStepEnable: false,
    bankEnable: true,
    checkoutEnable: true,
    cryptoEnable: false,
    realunitResidence: 'Other',
    realunitNationality: 'Ok',
    realunitResidenceExisting: true,
    realunitNationalityExisting: null,
    realunitIpEnable: true,
    realunitIpExisting: null,
    realunitTaxEnable: false,
    realunitTaxExisting: true,
    taxTinIndividual: 'NotIssued',
    taxTinEntity: 'NotIssued',
    taxTinFormat: null,
    taxTinFormatDescription: null,
    carfEnable: false,
    carfReciprocal: null,
  },
];
const languageRows = [
  { id: 3, name: 'German', symbol: 'DE', foreignName: 'Deutsch', enable: true },
  { id: 1, name: 'English', symbol: 'EN', foreignName: 'English', enable: false },
];
const tables = { CountryEntity: countryRows, LanguageEntity: languageRows };

// A stand-in for the TypeORM DataSource of src/db-read/data-source.ts.
function fakeSource(options) {
  const opts = options ?? {};
  return {
    isInitialized: false,
    initCalls: 0,
    finds: [],
    initError: opts.initError,
    readError: opts.readError,
    gate: undefined,
    initGate: opts.initGate,
    destroyCalls: 0,
    destroyError: opts.destroyError,
    async initialize() {
      this.initCalls += 1;
      if (this.initGate) await this.initGate;
      if (this.initError) throw new Error(this.initError);
      this.isInitialized = true;
      return this;
    },
    async destroy() {
      this.destroyCalls += 1;
      if (this.destroyError) throw new Error(this.destroyError);
      this.isInitialized = false;
    },
    getRepository(entity) {
      return {
        find: async (findOptions) => {
          this.finds.push({ entity: entity.name, options: findOptions });
          if (this.gate) await this.gate;
          if (this.readError) throw new Error(this.readError);
          return tables[entity.name];
        },
      };
    },
  };
}

// The lifetime of a read body: far beyond the test, so no answer from the last
// read expires because the run is slow.
const CACHE_TTL_MS = 600000;

const FEATURE_ON = { env: 'dev', config: { dbMasterData: true } };
const FEATURE_OFF = { env: 'prd', config: { dbMasterData: false } };

async function app(featureSelection, dataSource, routes, extraEnv) {
  return withEnv({ FRONT_API_DB_ROUTES: routes, ...(extraEnv ?? {}) }, () => loadFrontApi({ featureSelection, dataSource }));
}

async function main() {
  process.env.BACKEND_URL = 'http://127.0.0.1:9';
  process.env.CACHE_TTL_MS = String(CACHE_TTL_MS);
  delete process.env.SQL_HOST;
  delete process.env.FRONT_API_DB_REFRESH_MS;

  // The feature and its accessor name.
  if (DB_MASTER_DATA_FEATURE !== 'dbMasterData') fail('feature name');
  if (!sameJson(dbRoutes.DB_ROUTE_PATHS, ['/v1/country', '/v1/language'])) fail('database routes must be /v1/country and /v1/language only');

  // selectDbRoutes: the feature is the upper bound, the list only narrows.
  const both = '/v1/country,/v1/language';
  const sel = dbRoutes.selectDbRoutes;
  if (!sameJson(sel(true, true, both), { routes: ['/v1/country', '/v1/language'], ignored: [], reason: 'FRONT_API_DB_ROUTES' })) fail('feature on, list with both');
  if (!sameJson(sel(false, true, both).routes, [])) fail('feature off must answer no route from the database');
  if (sel(false, true, both).reason !== 'feature dbMasterData off') fail('feature off reason');
  if (!sameJson(sel(true, false, both).routes, []) || sel(true, false, both).reason !== 'SQL_HOST unset') fail('without a database no route');
  for (const raw of [undefined, '', ' , ,']) {
    const none = sel(true, true, raw);
    if (none.routes.length !== 0 || none.reason !== 'FRONT_API_DB_ROUTES names none') fail('unset or empty list must answer no route: ' + JSON.stringify(raw));
  }
  const narrowed = sel(true, true, ' /v1/language , /v1/asset,/v1/language,/v1/country/x ');
  if (!sameJson(narrowed.routes, ['/v1/language'])) fail('the list must narrow to its known paths: ' + JSON.stringify(narrowed));
  if (!sameJson(narrowed.ignored, ['/v1/asset', '/v1/country/x'])) fail('unknown entries must be reported as ignored');
  if (!sameJson(sel(false, true, '/v1/fiat').ignored, ['/v1/fiat'])) fail('ignored entries are reported also while the feature is off');

  // The reads: explicit projection of the mapper columns, no ORDER BY (the
  // upstream's unordered find), the core mappers, compact JSON.
  if (!sameJson(dbRoutes.selectColumns(['id', 'name']), { id: true, name: true })) fail('selectColumns');
  if (!sameJson(dbRoutes.LANGUAGE_DTO_COLUMNS, ['id', 'name', 'symbol', 'foreignName', 'enable'])) fail('language columns');
  const readSource = fakeSource();
  const countries = await dbRoutes.DB_ROUTES['/v1/country'].read(readSource);
  const languages = await dbRoutes.DB_ROUTES['/v1/language'].read(readSource);
  const [countryFind, languageFind] = readSource.finds;
  if (countryFind.entity !== 'CountryEntity' || languageFind.entity !== 'LanguageEntity') fail('entities read');
  if (!sameJson(Object.keys(countryFind.options), ['select']) || !sameJson(Object.keys(languageFind.options), ['select'])) {
    fail('the reads must select columns only: no order, no where, no relations');
  }
  if (!sameJson(Object.keys(countryFind.options.select), COUNTRY_DTO_COLUMNS)) fail('country projection must be COUNTRY_DTO_COLUMNS');
  if (!sameJson(Object.keys(languageFind.options.select), dbRoutes.LANGUAGE_DTO_COLUMNS)) fail('language projection');
  if (!sameJson(countries, CountryDtoMapper.entitiesToDto(countryRows))) fail('country mapping must be the core mapper');
  if (!sameJson(languages, LanguageDtoMapper.entitiesToDto(languageRows))) fail('language mapping must be the core mapper');
  const countryKeys = ['id', 'symbol', 'symbol3', 'name', 'foreignName', 'locationAllowed', 'ibanAllowed', 'kycAllowed', 'kycOrganizationAllowed', 'nationalityAllowed', 'bankAllowed', 'cardAllowed', 'cryptoAllowed', 'realunit', 'tinIndividual', 'tinEntity', 'tinFormat', 'tinFormatDescription', 'carfEnable', 'carfReciprocal'];
  if (!sameJson(Object.keys(countries[0]), countryKeys)) fail('country body keys and order (with symbol3, realunit, the TIN and the CARF settings): ' + Object.keys(countries[0]));
  if (!sameJson(countries.map((c) => [c.tinIndividual, c.tinEntity, c.tinFormat, c.tinFormatDescription]), [['Required', 'Optional', '\\d{11}', '11 digits'], ['NotIssued', 'NotIssued', null, null]])) {
    fail('country TIN settings: ' + JSON.stringify(countries));
  }
  if (!sameJson(countries.map((c) => [c.carfEnable, c.carfReciprocal]), [[true, false], [false, null]])) fail('country CARF settings: ' + JSON.stringify(countries));
  if (!sameJson(Object.keys(countries[0].realunit), ['residence', 'nationality', 'residenceExisting', 'nationalityExisting', 'ipEnable', 'ipExisting', 'taxEnable', 'taxExisting'])) fail('realunit keys');
  if (!sameJson(Object.keys(languages[0]), ['id', 'name', 'symbol', 'foreignName', 'enable'])) fail('language body keys and order');
  if (!sameJson(countries.map((c) => c.id), [2, 1]) || !sameJson(languages.map((l) => l.id), [3, 1])) fail('row order must be the order the database returns');
  if (countries[1].foreignName !== null) fail('a NULL column stays null');
  if (!(CountryEntity.prototype instanceof require('@dfx.swiss/api-core').CountryBase)) fail('CountryEntity must extend CountryBase');
  if (!(LanguageEntity.prototype instanceof require('@dfx.swiss/api-core').LanguageBase)) fail('LanguageEntity must extend LanguageBase');

  const countryBody = JSON.stringify(CountryDtoMapper.entitiesToDto(countryRows));
  const languageBody = JSON.stringify(LanguageDtoMapper.entitiesToDto(languageRows));

  // Feature on, both routes listed: 503 before the first read, then the body
  // of the last read, compact, with today's db headers; HEAD has no body.
  {
    const source = fakeSource();
    const s = await app(FEATURE_ON, source, both);
    const port = await listen(s.server);
    const { dbRead } = s;
    if (!sameJson(dbRead.routes, ['/v1/country', '/v1/language'])) fail('routes on');
    if (source.initCalls !== 0) fail('creating the application must not connect');
    let got = await request(port, 'GET', '/v1/country');
    if (got.status !== 503 || got.headers['x-front-api'] !== 'local' || got.body.indexOf('not served') < 0) fail('no read yet must be 503 not served');
    got = await request(port, 'HEAD', '/v1/language');
    if (got.status !== 503 || got.body !== '') fail('HEAD without a read must be 503 with no body');
    s.putCache('GET /v1/country', 200, { 'content-type': 'application/json' }, Buffer.from('[{"upstream":1}]'));
    got = await request(port, 'GET', '/v1/country');
    if (got.status !== 503 || got.body.includes('upstream')) fail('a database route must not answer from the upstream cache');

    await dbRead.refresh();
    if (source.initCalls !== 1) fail('the first refresh connects once');
    got = await request(port, 'GET', '/v1/country');
    if (got.status !== 200 || got.headers['x-front-api'] !== 'db') fail('db country: ' + got.status + ' ' + got.headers['x-front-api']);
    if (got.body !== countryBody) fail('db country body must be the compact mapped JSON');
    if (got.headers['content-type'] !== 'application/json; charset=utf-8') fail('db content-type');
    if (got.headers['access-control-allow-origin'] !== '*' || got.headers['x-content-type-options'] !== 'nosniff') fail('db headers');
    if (+got.headers['content-length'] !== Buffer.byteLength(countryBody)) fail('db content-length');
    const head = await request(port, 'HEAD', '/v1/country');
    if (head.status !== 200 || head.body !== '' || head.headers['x-front-api'] !== 'db' || head.headers['content-length'] !== got.headers['content-length']) fail('db HEAD');
    got = await request(port, 'GET', '/v1/language');
    if (got.status !== 200 || got.body !== languageBody) fail('db language body');

    // A later failing read keeps the last body; a failing connect is logged.
    source.readError = 'read boom';
    const readErrors = await captureErrors(() => dbRead.refresh());
    if (!readErrors.includes('db read /v1/country read boom') || !readErrors.includes('db read /v1/language read boom')) fail('failed reads must be logged: ' + readErrors);
    got = await request(port, 'GET', '/v1/country');
    if (got.status !== 200 || got.body !== countryBody) fail('a failed read must keep the last body');

    // Never older than CACHE_TTL_MS.
    if (dbRead.freshBody('/v1/country') === null) fail('fresh body');
    const readAt = dbRead.snapshots.get('/v1/country').readAt;
    if (dbRead.freshBody('/v1/country', readAt + CACHE_TTL_MS) === null) fail('a body exactly CACHE_TTL_MS old is still fresh');
    if (dbRead.freshBody('/v1/country', readAt + CACHE_TTL_MS + 1) !== null) fail('a body older than CACHE_TTL_MS must not be served');
    dbRead.snapshots.get('/v1/country').readAt = Date.now() - CACHE_TTL_MS - 1;
    got = await request(port, 'GET', '/v1/country');
    if (got.status !== 503 || got.body.includes('"symbol3"')) fail('an expired database body must be 503');
    if (dbRead.freshBody('/v1/nothing') !== null) fail('no body for an unknown path');

    // A slow database delays only the background read; requests answer from the
    // last body while the read still hangs. The read is held by a gate, not by a
    // time, so the case does not depend on how fast the test run is.
    source.readError = undefined;
    let openGate;
    source.gate = new Promise((resolve) => {
      openGate = resolve;
    });
    let readDone = false;
    const slow = dbRead.refresh().then(() => {
      readDone = true;
    });
    const during = await request(port, 'GET', '/v1/language');
    if (during.status !== 200 || during.body !== languageBody || readDone) fail('a slow read must not delay a request');
    const before = source.finds.length;
    await dbRead.refresh();
    if (source.finds.length !== before) fail('a refresh must not start while one is running');
    openGate();
    await slow;
    source.gate = undefined;
    if (!dbRead.freshBody('/v1/country')) fail('the slow read must still renew the body');
    await close(s.server);
    await s.app.close();
  }

  // The database is down since boot: every request is 503 at once.
  {
    const source = fakeSource({ initError: 'connect ECONNREFUSED' });
    const s = await app(FEATURE_ON, source, both);
    const port = await listen(s.server);
    const errors = await captureErrors(() => s.dbRead.refresh());
    if (!errors.includes('db connect connect ECONNREFUSED')) fail('a failed connect must be logged: ' + errors);
    for (const p of ['/v1/country', '/v1/language']) {
      const got = await request(port, 'GET', p);
      if (got.status !== 503 || got.headers['x-front-api'] !== 'local') fail('database down must be 503 on ' + p);
    }
    // It connects as soon as the database is back.
    source.initError = undefined;
    await s.dbRead.refresh();
    if (source.initCalls !== 2) fail('the next refresh must retry the connect');
    const got = await request(port, 'GET', '/v1/country');
    if (got.status !== 200 || got.body !== countryBody) fail('after the database is back the route answers');
    await close(s.server);
    await s.app.close();
  }

  // The list narrows: only /v1/country from the database, /v1/language keeps
  // the cache behaviour.
  {
    const source = fakeSource();
    const s = await app(FEATURE_ON, source, '/v1/country, /v1/asset');
    const port = await listen(s.server);
    if (!sameJson(s.dbRead.routes, ['/v1/country'])) fail('narrowed routes');
    if (s.dbRead.describe() !== 'db routes: /v1/country; ignored /v1/asset') fail('describe narrowed: ' + s.dbRead.describe());
    await s.dbRead.refresh();
    if (source.finds.some((f) => f.entity === 'LanguageEntity')) fail('a route outside the list must not be read');
    let got = await request(port, 'GET', '/v1/language');
    if (got.status !== 503 || got.headers['x-front-api'] !== 'local') fail('route outside the list: miss must be 503');
    s.putCache('GET /v1/language', 200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' }, Buffer.from('[{"cached":1}]'));
    got = await request(port, 'GET', '/v1/language');
    if (got.status !== 200 || got.headers['x-front-api'] !== 'hit' || got.body !== '[{"cached":1}]') fail('route outside the list must serve the cache');
    got = await request(port, 'GET', '/v1/country');
    if (got.status !== 200 || got.headers['x-front-api'] !== 'db') fail('listed route must stay on the database');
    await close(s.server);
    await s.app.close();
  }

  // Off positions: feature off with the full list, no database, an empty
  // list. Nothing connects and both routes keep the cache behaviour.
  for (const [label, featureSelection, source, routes, reason] of [
    ['feature off', FEATURE_OFF, fakeSource(), both, 'feature dbMasterData off'],
    ['no database', FEATURE_ON, null, both, 'SQL_HOST unset'],
    ['empty list', FEATURE_ON, fakeSource(), '', 'FRONT_API_DB_ROUTES names none'],
    ['unset list', FEATURE_ON, fakeSource(), undefined, 'FRONT_API_DB_ROUTES names none'],
  ]) {
    const s = await app(featureSelection, source, routes);
    const port = await listen(s.server);
    if (s.dbRead.routes.length !== 0) fail(label + ': no database route');
    if (s.dbRead.describe() !== 'db routes: none (' + reason + ')') fail(label + ': describe ' + s.dbRead.describe());
    await s.dbRead.refresh();
    const logs = await captureLogs(() => s.dbRead.startBackgroundRefresh());
    if (!sameJson(logs, ['db routes: none (' + reason + ')'])) fail(label + ': boot log ' + logs);
    if (source && (source.initCalls !== 0 || source.finds.length !== 0)) fail(label + ': nothing may connect or read');
    for (const p of ['/v1/country', '/v1/language']) {
      s.putCache('GET ' + p, 200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' }, Buffer.from('[{"cached":1}]'));
      const got = await request(port, 'GET', p);
      if (got.status !== 200 || got.headers['x-front-api'] !== 'hit') fail(label + ': ' + p + ' must keep the cache behaviour');
    }
    await close(s.server);
    await s.app.close();
  }

  // The background timer: the first read at boot, then every
  // FRONT_API_DB_REFRESH_MS, off the request path.
  {
    const source = fakeSource();
    const s = await app(FEATURE_ON, source, both, { FRONT_API_DB_REFRESH_MS: '40' });
    if (s.config.dbRefreshMs !== 40) fail('FRONT_API_DB_REFRESH_MS');
    const logs = await captureLogs(() => s.dbRead.startBackgroundRefresh());
    if (!sameJson(logs, ['db routes: /v1/country,/v1/language'])) fail('boot log: ' + logs);
    // Waits for the second pass of the timer (two reads each), however long the
    // run takes; the timer runs on its own, so the wait needs no bound.
    while (source.finds.length < 4) await sleep(5);
    if (source.initCalls !== 1) fail('the timer must connect once');
    if (source.finds.length < 4) fail('the timer must read again: ' + source.finds.length);
    if (!s.dbRead.freshBody('/v1/language')) fail('timer body');
    await s.app.close();
  }

  // Graceful shutdown: the drain stops the background read and closes the
  // connection pool; no read starts afterwards.
  {
    const { ShutdownService } = dist('shutdown/shutdown.service.js');
    const source = fakeSource();
    const s = await app(FEATURE_ON, source, both, { FRONT_API_DB_REFRESH_MS: '30', SHUTDOWN_GRACE_MS: '1000' });
    // Waits for the timer (30 ms) to connect, however long the run takes.
    await captureLogs(async () => {
      s.dbRead.startBackgroundRefresh();
      while (!source.isInitialized) await sleep(5);
    });
    const shutdown = s.app.get(ShutdownService);
    const exits = [];
    shutdown.exit = (code) => exits.push(code);
    await listen(s.server);
    const errors = await captureErrors(async () => {
      shutdown.onSignal('SIGTERM');
      await sleep(0);
      if (!s.dbRead.stopped) fail('drain: the signal must stop the database read');
      // The grace (1000 ms) ends the drain at the latest, so the wait needs no bound of its own.
      while (exits.length === 0) await sleep(10);
    });
    if (!sameJson(exits, [0])) fail('drain: exit 0 expected: ' + JSON.stringify(exits) + ' ' + errors);
    if (source.destroyCalls !== 1 || source.isInitialized) fail('drain: the connection pool must be closed once');
    const finds = source.finds.length;
    await sleep(80);
    if (source.finds.length !== finds) fail('drain: the timer must not read after the stop');
    await s.dbRead.refresh();
    if (source.finds.length !== finds || source.initCalls !== 1) fail('drain: a refresh after the stop must neither connect nor read');
    await s.dbRead.stopBackgroundRefresh();
    if (source.destroyCalls !== 1) fail('drain: a closed pool is not closed again');
    await s.app.close();
  }
  // Stop without a timer and without a connection; and without a database.
  {
    const source = fakeSource();
    const s = await app(FEATURE_ON, source, both);
    await s.dbRead.stopBackgroundRefresh();
    if (source.destroyCalls !== 0 || source.initCalls !== 0) fail('drain: nothing to close before the first connect');
    await s.app.close();
    const none = await app(FEATURE_ON, null, both);
    await none.dbRead.stopBackgroundRefresh();
    await none.app.close();
  }
  // A read still connecting when the drain begins closes the pool when it ends.
  // The connect is held by a gate, so it is still running however slow the run is.
  {
    let openGate;
    const source = fakeSource({
      initGate: new Promise((resolve) => {
        openGate = resolve;
      }),
    });
    const s = await app(FEATURE_ON, source, both);
    const running = s.dbRead.refresh();
    if (source.initCalls !== 1) fail('drain: the read must be connecting');
    await s.dbRead.stopBackgroundRefresh();
    if (source.destroyCalls !== 0) fail('drain: a running read closes the pool itself');
    openGate();
    await running;
    if (source.destroyCalls !== 1 || source.isInitialized) fail('drain: the running read must close the pool when it ends');
    await s.app.close();
  }
  // A failing close is logged, not thrown.
  {
    const source = fakeSource({ destroyError: 'close boom' });
    const s = await app(FEATURE_ON, source, both);
    await s.dbRead.refresh();
    const errors = await captureErrors(() => s.dbRead.stopBackgroundRefresh());
    if (!errors.includes('db close close boom')) fail('drain: a failing close must be logged: ' + errors);
    await s.app.close();
  }
  await withEnv({ FRONT_API_DB_REFRESH_MS: undefined, FRONT_API_DB_ROUTES: undefined }, () => {
    const cfg = dist('config/config.js').readConfig();
    if (cfg.dbRefreshMs !== 30000 || cfg.dbRoutes !== '') fail('defaults: refresh 30 s, no route');
  });

  // The shadow comparison (test/shadow/compare-master-data.js) finds every
  // kind of difference it reports.
  const shadow = require('./shadow/compare-master-data');
  if (shadow.jsonDiff([{ a: 1, b: 2 }], [{ a: 1, b: 2 }], 'body', []).length !== 0) fail('shadow: equal bodies');
  if (!shadow.jsonDiff({ a: 1, b: 2 }, { b: 2, a: 1 }, 'body', [])[0].includes('key order')) fail('shadow: key order');
  if (!shadow.jsonDiff([1, 2], [2, 1], 'body', []).length) fail('shadow: row order');
  if (!shadow.jsonDiff({ a: 1 }, { a: 1, symbol3: 'x' }, 'body', [])[0].includes('front lacks symbol3')) fail('shadow: missing key');
  if (!shadow.jsonDiff({ a: null }, { a: false }, 'body', []).length) fail('shadow: null vs false');
  if (shadow.mediaType('application/json') !== shadow.mediaType('application/json; charset=utf-8')) fail('shadow: JSON is UTF-8');
  if (shadow.mediaType('text/html') === shadow.mediaType('application/json')) fail('shadow: media type');
  const nested = shadow.nestedPaths({ paths: { '/v1/asset': { get: {} }, '/v1/asset/x': { get: {} }, '/v1/asset/{id}': { get: {} }, '/v1/fiat/y': { put: {} }, '/v1/countryfoo': { get: {} }, '/v1/language/z': { get: {} }, '/v1/bank/q': { get: {} } } });
  if (!sameJson(nested, ['/v1/asset/x', '/v1/language/z'])) fail('shadow: nested paths follow the allowlist rule: ' + nested);
  const ok = { status: 200, headers: { 'content-type': 'application/json', 'content-length': '2' }, body: '[]' };
  if (shadow.compareGet(ok, { ...ok, headers: { 'content-type': 'application/json; charset=utf-8' } }).length !== 0) fail('shadow: equal GET');
  if (!shadow.compareGet({ ...ok, status: 503 }, ok).length) fail('shadow: status');
  if (!shadow.compareHead({ ...ok, body: '' }, { ...ok, body: '', headers: { ...ok.headers, 'content-length': '3' } }).length) fail('shadow: HEAD content-length');

  console.log('ok front-api db routes');
}

main().catch((err) => {
  console.error('FAIL: db_routes:', err && err.stack ? err.stack : err);
  process.exit(1);
});
