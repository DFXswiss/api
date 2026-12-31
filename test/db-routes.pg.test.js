'use strict';

// The database routes against a real Postgres (arm db_routes_pg of
// test/test-server.sh). TEST_SQL_HOST, TEST_SQL_PORT, TEST_SQL_DB,
// TEST_SQL_USERNAME and TEST_SQL_PASSWORD name an administrator of a
// throw-away database (the postgres service of the test workflow): this test
// creates the two tables, fills them, and creates the read-only role
// front_api with SELECT on exactly these tables, the way the deployment
// environment does. The process then connects as front_api.

const http = require('http');
const { Client } = require('pg');
const { CountryDtoMapper, LanguageDtoMapper } = require('@dfx.swiss/api-core');
const { loadFrontApi, withEnv, dist } = require('./support/front-api');
const { mustFinish } = require('./support/must-finish');

const { DB_STATEMENT_TIMEOUT_MS, openDataSource } = dist('db-read/data-source.js');

function fail(msg) {
  console.error('FAIL: db_routes_pg:', msg);
  process.exit(1);
}

// A software test never fails for the time a request or a statement took: the
// maximum response time is judged only by the measurement of the response times
// (scripts/response-times/).
function request(port, method, urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: urlPath, method, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

// The connection has a limit for the connect and for each statement, so
// on a slow machine a single attempt may be cut off. Like the background timer
// of the process, the test then tries again; that it takes several attempts is
// no verdict. The watchdog names what never succeeds instead of a hang.
const WATCHDOG_MS = 60000;

async function repeatUntil(what, attempt) {
  const watchdog = setTimeout(() => fail(what + ' never happened'), WATCHDOG_MS);
  for (;;) {
    const result = await attempt();
    if (result) {
      clearTimeout(watchdog);
      return result;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

// The outcome of one statement; null when a limit of the connection cut it off
// before the outcome this check is about.
async function outcome(dataSource, sql, cut) {
  try {
    return { rows: await dataSource.query(sql) };
  } catch (error) {
    return cut.test(error.message) ? null : { error };
  }
}
const CONNECT_CUT = /connection timeout|timeout exceeded when trying to connect/;
const ANY_CUT = /connection timeout|timeout exceeded when trying to connect|statement timeout/;

// One background pass with nothing left of an earlier one, and the lines it
// logged. It runs again only when a limit of the connection cut it off; every
// other outcome is the one the checks judge.
function refreshOnce(s) {
  return repeatUntil('a refresh that no limit of the connection cuts off', async () => {
    const lines = [];
    const orig = console.error;
    console.error = (...args) => {
      lines.push(args.join(' '));
      orig(...args);
    };
    s.dbRead.snapshots.clear();
    try {
      await s.dbRead.refresh();
    } finally {
      console.error = orig;
    }
    return lines.some((line) => ANY_CUT.test(line)) ? null : lines;
  });
}

function listen(srv) {
  return new Promise((resolve, reject) => {
    srv.listen(0, '127.0.0.1', () => resolve(srv.address().port));
    srv.on('error', reject);
  });
}

const admin = {
  host: process.env.TEST_SQL_HOST,
  port: +(process.env.TEST_SQL_PORT ?? 5432),
  database: process.env.TEST_SQL_DB ?? 'postgres',
  user: process.env.TEST_SQL_USERNAME ?? 'postgres',
  password: process.env.TEST_SQL_PASSWORD ?? '',
};
const READER = 'front_api';
const READER_PASSWORD = 'front-api-test';

// The columns of the upstream schema that the routes read, plus columns the
// routes must not read.
const SCHEMA = `
DROP TABLE IF EXISTS country;
DROP TABLE IF EXISTS language;
CREATE TABLE language (
  id SERIAL PRIMARY KEY,
  updated TIMESTAMP NOT NULL DEFAULT now(),
  created TIMESTAMP NOT NULL DEFAULT now(),
  symbol VARCHAR(10) NOT NULL UNIQUE,
  name VARCHAR(256) NOT NULL,
  "foreignName" VARCHAR(256) NOT NULL,
  enable BOOLEAN NOT NULL DEFAULT true
);
CREATE TABLE country (
  id SERIAL PRIMARY KEY,
  updated TIMESTAMP NOT NULL DEFAULT now(),
  created TIMESTAMP NOT NULL DEFAULT now(),
  symbol VARCHAR(10) NOT NULL UNIQUE,
  symbol3 VARCHAR(10) NOT NULL UNIQUE,
  name VARCHAR(256) NOT NULL,
  "foreignName" VARCHAR(256),
  "dfxEnable" BOOLEAN NOT NULL DEFAULT true,
  "dfxOrganizationEnable" BOOLEAN NOT NULL DEFAULT false,
  "lockEnable" BOOLEAN NOT NULL DEFAULT true,
  "ipEnable" BOOLEAN NOT NULL DEFAULT true,
  "fatfEnable" BOOLEAN NOT NULL DEFAULT true,
  "nationalityEnable" BOOLEAN NOT NULL DEFAULT true,
  "nationalityStepEnable" BOOLEAN NOT NULL DEFAULT true,
  "bankEnable" BOOLEAN NOT NULL DEFAULT true,
  "cryptoEnable" BOOLEAN NOT NULL DEFAULT true,
  "checkoutEnable" BOOLEAN NOT NULL DEFAULT true,
  "realunitResidence" VARCHAR(32) NOT NULL DEFAULT 'Other',
  "realunitNationality" VARCHAR(32) NOT NULL DEFAULT 'Ok',
  "realunitResidenceExisting" BOOLEAN,
  "realunitNationalityExisting" BOOLEAN,
  "realunitIpEnable" BOOLEAN,
  "realunitIpExisting" BOOLEAN,
  "realunitTaxEnable" BOOLEAN,
  "realunitTaxExisting" BOOLEAN,
  "taxTinIndividual" VARCHAR(256) NOT NULL DEFAULT 'Required' CHECK ("taxTinIndividual" IN ('Required', 'Optional', 'NotIssued')),
  "taxTinEntity" VARCHAR(256) NOT NULL DEFAULT 'Required' CHECK ("taxTinEntity" IN ('Required', 'Optional', 'NotIssued')),
  "taxTinFormat" VARCHAR(256),
  "taxTinFormatDescription" VARCHAR(256),
  "carfEnable" BOOLEAN NOT NULL DEFAULT false,
  "carfReciprocal" BOOLEAN,
  "internalNote" VARCHAR(256)
);
INSERT INTO language (symbol, name, "foreignName", enable) VALUES
  ('EN', 'English', 'English', true), ('DE', 'German', 'Deutsch', true), ('FR', 'French', 'Français', false);
INSERT INTO country (symbol, symbol3, name, "foreignName", "dfxEnable", "checkoutEnable", "realunitResidence", "realunitIpEnable", "carfEnable", "carfReciprocal", "internalNote") VALUES
  ('CH', 'CHE', 'Switzerland', 'Schweiz', true, true, 'Switzerland', true, false, NULL, 'x'),
  ('DE', 'DEU', 'Germany', NULL, false, true, 'Other', NULL, true, false, 'y'),
  ('LI', 'LIE', 'Liechtenstein', 'Liechtenstein', true, false, 'Other', false, true, true, 'z');
-- An update writes a new row version at the end of the table: the rows are
-- no longer in id order, like on a long-lived database.
UPDATE country SET "foreignName" = 'Svizzera' WHERE id = 1;
UPDATE country SET "taxTinIndividual" = 'Optional', "taxTinEntity" = 'NotIssued', "taxTinFormat" = '\\d{11}', "taxTinFormatDescription" = '11 digits' WHERE id = 2;
UPDATE language SET enable = true WHERE id = 1;
`;

async function main() {
  if (!admin.host) fail('TEST_SQL_HOST unset');
  const db = new Client(admin);
  await db.connect();
  await db.query(SCHEMA);
  await db.query(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${READER}') THEN
      CREATE ROLE ${READER} LOGIN PASSWORD '${READER_PASSWORD}';
    END IF;
  END $$;`);
  await db.query(`ALTER ROLE ${READER} PASSWORD '${READER_PASSWORD}'`);
  await db.query(`GRANT SELECT ON country, language TO ${READER}`);
  // The upstream's own query: a find without an order.
  const upstreamCountries = (await db.query('SELECT * FROM country')).rows;
  const upstreamLanguages = (await db.query('SELECT * FROM language')).rows;
  const countryIds = upstreamCountries.map((r) => r.id);
  if (countryIds.join(',') === '1,2,3') fail('fixture: the updated row must have moved in the table');

  const sqlEnv = {
    SQL_HOST: admin.host,
    SQL_PORT: String(admin.port),
    SQL_DB: admin.database,
    SQL_USERNAME: READER,
    SQL_PASSWORD: READER_PASSWORD,
    SQL_SSL: undefined,
    BACKEND_URL: 'http://127.0.0.1:9',
    FRONT_API_DB_ROUTES: '/v1/country,/v1/language',
  };
  await withEnv(sqlEnv, async () => {
    const dataSource = openDataSource();
    const s = await loadFrontApi({ featureSelection: { env: 'dev', config: { dbMasterData: true } }, dataSource });
    const port = await listen(s.server);

    await refreshOnce(s);
    if (!dataSource.isInitialized) fail('the refresh must connect');
    const expectedCountry = JSON.stringify(CountryDtoMapper.entitiesToDto(upstreamCountries));
    const expectedLanguage = JSON.stringify(LanguageDtoMapper.entitiesToDto(upstreamLanguages));
    let got = await request(port, 'GET', '/v1/country');
    if (got.status !== 200 || got.headers['x-front-api'] !== 'db') fail('country from Postgres: ' + got.status);
    if (got.body !== expectedCountry) fail('country body differs:\n' + got.body + '\n' + expectedCountry);
    if (JSON.parse(got.body).map((c) => c.id).join(',') !== countryIds.join(',')) fail('row order must be the unordered scan order');
    const carf = JSON.parse(got.body).map((c) => [c.symbol, c.carfEnable, c.carfReciprocal].join(' ')).sort();
    if (carf.join(',') !== 'CH false ,DE true false,LI true true') fail('CARF settings: ' + carf);
    if (got.body.includes('internalNote') || got.body.includes('"created"')) fail('unselected columns must not reach the body');
    got = await request(port, 'GET', '/v1/language');
    if (got.status !== 200 || got.body !== expectedLanguage) fail('language body differs:\n' + got.body + '\n' + expectedLanguage);

    // The role and the limits of every connection.
    const { rows: timeout, error: showError } = await repeatUntil('SHOW statement_timeout', () => outcome(dataSource, 'SHOW statement_timeout', ANY_CUT));
    if (showError) fail('SHOW statement_timeout: ' + showError.message);
    const limit = DB_STATEMENT_TIMEOUT_MS + 'ms';
    if (timeout[0].statement_timeout !== limit) fail('statement_timeout must be ' + limit + ': ' + JSON.stringify(timeout));
    const slow = 'SELECT pg_sleep(' + (DB_STATEMENT_TIMEOUT_MS * 4) / 1000 + ')';
    const { error: slowError } = await repeatUntil('a statement of four times the limit', () => outcome(dataSource, slow, CONNECT_CUT));
    if (!slowError || !/statement timeout/.test(slowError.message)) fail('a statement over ' + limit + ' must be cancelled: ' + (slowError && slowError.message));
    const { error: writeError } = await repeatUntil('the refused write', () =>
      outcome(dataSource, "INSERT INTO language (symbol, name, \"foreignName\") VALUES ('XX', 'x', 'x')", ANY_CUT),
    );
    if (!writeError || !/permission denied/.test(writeError.message)) fail('the role front_api must not write');

    await s.server.close();
    await s.app.close();
    await dataSource.destroy();
  });

  // A country table without a column the core reads (a database before the
  // upstream migration that adds it): the country read fails and is logged,
  // /v1/country stays 503 not served (no fallback to the cache), and
  // /v1/language is still answered from the database.
  await db.query('ALTER TABLE country DROP COLUMN "taxTinFormatDescription"');
  await withEnv(sqlEnv, async () => {
    const dataSource = openDataSource();
    const s = await loadFrontApi({ featureSelection: { env: 'dev', config: { dbMasterData: true } }, dataSource });
    const port = await listen(s.server);
    const errors = await refreshOnce(s);
    if (!errors.some((line) => line.startsWith('db read /v1/country ') && line.includes('taxTinFormatDescription'))) fail('a missing column must be logged by the country read: ' + errors);
    let got = await request(port, 'GET', '/v1/country');
    if (got.status !== 503 || got.headers['x-front-api'] !== 'local' || !got.body.includes('not served')) fail('a missing column must leave /v1/country 503 not served: ' + got.status);
    got = await request(port, 'GET', '/v1/language');
    if (got.status !== 200 || got.headers['x-front-api'] !== 'db') fail('a missing country column must not stop /v1/language: ' + got.status);
    await s.server.close();
    await s.app.close();
    await dataSource.destroy();
  });

  // A database that does not answer: the boot and the requests do not wait.
  await withEnv({ ...sqlEnv, SQL_PORT: '1' }, async () => {
    const dataSource = openDataSource();
    const s = await loadFrontApi({ featureSelection: { env: 'dev', config: { dbMasterData: true } }, dataSource });
    const port = await listen(s.server);
    const errors = [];
    const orig = console.error;
    console.error = (...args) => errors.push(args.join(' '));
    await s.dbRead.refresh();
    console.error = orig;
    if (!errors.some((line) => line.startsWith('db connect '))) fail('a refused connect must be logged');
    const got = await request(port, 'GET', '/v1/country');
    if (got.status !== 503) fail('database down must be 503');
    await s.server.close();
    await s.app.close();
  });

  await db.end();
  console.log('ok front-api db routes on Postgres');
  finished();
  // A connect that was cut off may leave a pool behind that ends only later.
  process.exit(0);
}

const finished = mustFinish('db_routes_pg');
main().catch((err) => {
  console.error('FAIL: db_routes_pg:', err && err.stack ? err.stack : err);
  process.exit(1);
});
