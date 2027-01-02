'use strict';

// routing_matrix: one table-driven pin for the routing predicate.
//
// Every path of offered-routes.json, the derived path, a swagger-listed nested
// path, a swagger template, an unsupported nested path under every prefix row,
// a prefix boundary and a path outside the allowlist are crossed with method,
// Authorization (absent, empty, whitespace only, set), query string (none,
// empty, set, `includePrivate=true`, that with one parameter more) and
// swagger snapshot (none, loaded); an OPTIONS also with what
// it asks for (nothing, a GET, a POST). The expected outcome comes
// from the rules in CONTRIBUTING.md, written out here independently of the code
// in src/:
//
//   local  = GET or HEAD, no Authorization header or one that is empty or
//            whitespace only (it counts as absent), no `?` in the URL,
//            and the exact path can be filled here (exact path, prefix itself,
//            derived path, or a GET in the loaded swagger snapshot);
//            or OPTIONS that asks for a GET (`Access-Control-Request-Method:
//            GET`, the CORS preflight of a browser), no `?` in the URL, with or
//            without Authorization, on a path that can be filled here and is
//            an OPTIONS row of the catalog or below one (`/v1/fiat`,
//            `/v1/country`, `/v1/language`, `/v1/setting`);
//            or the request target is byte for byte
//            `/v1/asset?includePrivate=true`: GET or HEAD without a token as
//            above, answered from a copy of its own, or OPTIONS that asks for
//            a GET;
//            or, while the feature walletLoginMetrics is on, POST or OPTIONS of
//            exactly the wallet login records path, no `?`, with or without
//            Authorization
//   invalid = the path holds a character outside the RFC 3986 path set (README,
//            "Request paths"), here the literal braces of the swagger template:
//            a local 400 `invalid path` before routing
//   other  = forwarded to BACKEND_URL
//
// The matrix runs twice: in this process with every feature off (FEATURE_ENV
// unset), and in a child process with walletLoginMetrics on through the fixture
// of test/preload-wallet-login-metrics-on.js, never through the position of a
// real environment file.
//
// For every combination the test asserts isKnownLocalRequest and the real
// HTTP round-trip: a local answer never reaches the stub backend (how long it
// took is judged only by the measurement of the response times, never by this
// test); an invalid path is a local 400 that never reaches the stub; a
// forwarded request reaches the stub exactly once with its URL and
// Authorization header intact and never returns the local cache body, even
// when a cache entry exists for that path.

const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawnSync } = require('child_process');
const { dist, loadFrontApi } = require('./support/front-api');

const IS_METRICS_ON = process.env.ROUTING_MATRIX_POSITION === 'on';

function fail(msg) {
  console.error('FAIL: routing_matrix:', msg);
  process.exit(1);
}

const repoRoot = path.join(__dirname, '..');
const catalog = JSON.parse(fs.readFileSync(path.join(repoRoot, 'offered-routes.json'), 'utf8'));

const CACHED_MARKER = 'cached-public-body';
// The one request target with a query that is answered here, from a copy of
// its own, and the body of that copy.
const QUERY_TARGET = '/v1/asset?includePrivate=true';
const TARGET_MARKER = 'cached-body-with-private-assets';
const SWAGGER_NESTED = '/v1/setting/infoBanner';
const SWAGGER_TEMPLATE = '/v1/asset/{id}';
// The template as a client can send it: `{` and `}` percent-encoded. These are
// no unreserved characters, so the path is forwarded with the escapes kept.
const SWAGGER_TEMPLATE_ENCODED = '/v1/asset/%7Bid%7D';
// Paths the path check rejects before routing.
const INVALID_PATHS = new Set([SWAGGER_TEMPLATE]);

const seen = [];
const stub = http.createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    seen.push({ method: req.method, url: req.url, authorization: req.headers.authorization });
    res.writeHead(200, { 'content-type': 'application/json', 'x-stub': 'upstream' });
    res.end(JSON.stringify({ upstream: true }));
  });
});

function listen(srv) {
  return new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => resolve(srv.address().port));
  });
}

function close(srv) {
  return new Promise((resolve) => srv.close(() => resolve()));
}

function send(port, method, url, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: url, method, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

async function main() {
  const stubPort = await listen(stub);
  process.env.BACKEND_URL = 'http://127.0.0.1:' + stubPort;
  delete process.env.SQL_HOST;
  if (!IS_METRICS_ON) process.env.FEATURE_ENV = '';
  const s = await loadFrontApi();
  const { CACHE_PREFIXES, EXACT_GET_PATHS, DERIVED_GET_PATHS, isKnownLocalRequest, putCache, cache, setSwaggerSpec, server } = s;
  const { WALLET_LOGIN_METRICS_PATH } = dist('wallet-login-metrics/wallet-login-metrics.js');

  // Inventory: the rows of offered-routes.json, not a second hand-written list.
  const getRows = catalog.routes.filter((row) => row.method === 'GET');
  const postRows = catalog.routes.filter((row) => row.method === 'POST').map((row) => row.path);
  if (JSON.stringify(postRows) !== JSON.stringify([WALLET_LOGIN_METRICS_PATH])) fail('the POST rows must be the wallet login records path');
  // A row whose path holds a query is a listed target with a query: one exact
  // request target with a copy of its own, written out here.
  const hasQuery = (row) => row.path.includes('?');
  const targetRows = getRows.filter(hasQuery);
  if (JSON.stringify(targetRows.map((row) => [row.path, row.match])) !== JSON.stringify([[QUERY_TARGET, 'exact']])) {
    fail('the GET rows with a query must be exactly ' + QUERY_TARGET + ', got ' + JSON.stringify(targetRows.map((row) => row.path)));
  }
  const targetPreflightRows = catalog.routes.filter((row) => row.method === 'OPTIONS' && hasQuery(row));
  if (JSON.stringify(targetPreflightRows.map((row) => [row.path, row.match])) !== JSON.stringify([[QUERY_TARGET, 'exact']])) {
    fail('the OPTIONS rows with a query must be exactly the preflight of ' + QUERY_TARGET);
  }
  const exactRows = getRows.filter((row) => row.match === 'exact' && !hasQuery(row)).map((row) => row.path);
  const prefixRows = getRows.filter((row) => row.match === 'prefix').map((row) => row.path);
  if (prefixRows.length !== CACHE_PREFIXES.length) fail('every CACHE_PREFIXES entry must be a prefix row');
  const preflightRows = catalog.routes.filter((row) => row.method === 'OPTIONS' && !hasQuery(row)).map((row) => row.path);
  // The preflight is answered for the prefixes the app asks for without a
  // query, written out here: /v1/asset (asked with a query only) and the three
  // the app never asks for have no OPTIONS row and stay forwarded.
  if (JSON.stringify(preflightRows) !== JSON.stringify(['/v1/fiat', '/v1/country', '/v1/language', '/v1/setting'])) {
    fail('the OPTIONS rows must be the preflights of /v1/fiat, /v1/country, /v1/language and /v1/setting, got ' + JSON.stringify(preflightRows));
  }
  if (JSON.stringify(prefixRows.filter((p) => preflightRows.includes(p))) !== JSON.stringify(preflightRows)) fail('every OPTIONS row must be the preflight of a prefix row, in their order');
  for (const p of EXACT_GET_PATHS) if (!exactRows.includes(p)) fail('exact path missing from the catalog: ' + p);

  const fillable = new Set([...exactRows, ...prefixRows, ...DERIVED_GET_PATHS]);
  // A sibling of a prefix that only shares its characters. The loaded snapshot
  // lists it with a GET, so a prefix check without the `/` boundary would make
  // it local; it must stay forwarded.
  const prefixBoundary = prefixRows[0] + 'foo';
  const LOADED_SWAGGER = {
    paths: {
      [SWAGGER_NESTED]: { get: {} },
      [SWAGGER_TEMPLATE]: { get: {} },
      [prefixBoundary]: { get: {} },
    },
  };
  const paths = [
    ...exactRows,
    ...prefixRows,
    ...DERIVED_GET_PATHS,
    SWAGGER_NESTED,
    SWAGGER_TEMPLATE,
    SWAGGER_TEMPLATE_ENCODED,
    ...prefixRows.map((p) => p + '/unsupported-nested'),
    prefixBoundary,
    '/v1/other',
    ...postRows,
  ];
  const methods = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];
  const auths = [
    { name: 'no-auth', headers: {} },
    { name: 'empty-auth', headers: { authorization: '' } },
    { name: 'whitespace-auth', headers: { authorization: ' \t ' } },
    { name: 'auth', headers: { authorization: 'Bearer matrix' } },
  ];
  // The fourth one makes the listed target on /v1/asset and a forwarded query
  // on every other path; the fifth one is that query with one parameter more.
  const queries = ['', '?', '?x=1', '?includePrivate=true', '?includePrivate=true&x=1'];
  const snapshots = [
    { name: 'no-swagger', spec: null },
    { name: 'swagger', spec: LOADED_SWAGGER },
  ];
  // What an OPTIONS asks for. A browser sends the second one before a GET of
  // the app; every other method runs with the first one alone.
  const NO_ASK = { name: 'no-ask', headers: {} };
  const asks = [
    NO_ASK,
    { name: 'asks-get', headers: { 'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization,content-type' } },
    { name: 'asks-post', headers: { 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization,content-type' } },
  ];

  function isMetricsRequest(method, urlPath, query) {
    return IS_METRICS_ON && postRows.includes(urlPath) && query === '' && (method === 'POST' || method === 'OPTIONS');
  }

  function isFilled(urlPath, snapshot) {
    if (fillable.has(urlPath)) return true;
    return snapshot.spec !== null && urlPath === SWAGGER_NESTED;
  }

  // The preflight of a GET this process fills, whatever its Authorization.
  function isGetPreflight(method, urlPath, query, snapshot, ask) {
    if (method !== 'OPTIONS' || ask.headers['access-control-request-method'] !== 'GET') return false;
    if (urlPath + query === QUERY_TARGET) return true;
    if (query !== '') return false;
    const isBelowPreflightRow = preflightRows.some((row) => urlPath === row || urlPath.startsWith(row + '/'));
    return isBelowPreflightRow && isFilled(urlPath, snapshot);
  }

  function expectLocal(method, urlPath, auth, query, snapshot, ask) {
    if (isMetricsRequest(method, urlPath, query)) return true;
    if (isGetPreflight(method, urlPath, query, snapshot, ask)) return true;
    if (method !== 'GET' && method !== 'HEAD') return false;
    const authorization = auth.headers.authorization;
    if (authorization !== undefined && !/^[ \t]*$/.test(authorization)) return false;
    if (urlPath + query === QUERY_TARGET) return true;
    if (query !== '') return false;
    return isFilled(urlPath, snapshot);
  }

  const port = await listen(server);
  let rows = 0;
  let localRows = 0;
  let invalidRows = 0;
  let preflightRowsLocal = 0;
  let targetRowsLocal = 0;
  try {
    for (const snapshot of snapshots) {
      setSwaggerSpec(snapshot.spec);
      for (const urlPath of paths) {
        for (const method of methods) {
          for (const auth of auths) {
            for (const query of queries) {
             for (const ask of method === 'OPTIONS' ? asks : [NO_ASK]) {
              const url = urlPath + query;
              const label = [snapshot.name, method, url, auth.name, ask.name].join(' ');
              const headers = { ...auth.headers, ...ask.headers };
              const local = expectLocal(method, urlPath, auth, query, snapshot, ask);
              rows += 1;
              if (local) localRows += 1;

              const predicate = isKnownLocalRequest({ method, url, headers: { ...headers } });
              if (predicate !== local) fail(label + ': isKnownLocalRequest ' + predicate + ', expected ' + local);

              // A cache entry for the path must never make it local: it is
              // only read for a request that is local by the rule above.
              cache.clear();
              if (urlPath !== '/') {
                putCache('GET ' + urlPath, 200, { 'content-type': 'application/json' }, Buffer.from(JSON.stringify({ marker: CACHED_MARKER })));
              }
              // The copy of the listed target with a query is always there: no
              // other request may ever get it.
              putCache('GET ' + QUERY_TARGET, 200, { 'content-type': 'application/json' }, Buffer.from(JSON.stringify({ marker: TARGET_MARKER })));
              const isTarget = url === QUERY_TARGET;
              const before = seen.length;
              const got = await send(port, method, url, headers);
              const upstreamCalls = seen.length - before;
              if (INVALID_PATHS.has(urlPath)) {
                invalidRows += 1;
                if (upstreamCalls !== 0) fail(label + ': an invalid path must not reach the backend');
                if (got.status !== 400 || got.headers['x-front-api'] !== 'local') fail(label + ': an invalid path must be a local 400');
                if (method !== 'HEAD' && !got.body.includes('invalid path')) fail(label + ': the 400 body must say invalid path');
                continue;
              }
              if (local) {
                if (upstreamCalls !== 0) fail(label + ': a local request must not reach the backend');
                if (got.headers['x-stub'] !== undefined) fail(label + ': a local request must not return the backend answer');
                if (isMetricsRequest(method, urlPath, query)) {
                  // a POST without a record is refused locally, the preflight answered
                  const expected = method === 'OPTIONS' ? 204 : 400;
                  if (got.status !== expected || got.headers['x-front-api'] !== 'local') {
                    fail(label + ': the wallet login records path must answer ' + expected + ' locally, got ' + got.status);
                  }
                  continue;
                }
                if (method === 'OPTIONS') {
                  // the preflight of a listed GET: answered without reading the cache
                  preflightRowsLocal += 1;
                  if (got.status !== 204 || got.headers['x-front-api'] !== 'local' || got.body !== '') {
                    fail(label + ': the preflight of a listed GET must be a local 204, got ' + got.status);
                  }
                  if (got.headers['access-control-allow-origin'] !== '*' || got.headers['access-control-allow-headers'] !== 'authorization,content-type') {
                    fail(label + ': the preflight must allow every origin and the requested headers');
                  }
                  continue;
                }
                if (urlPath === '/') {
                  if (got.status !== 302 || got.headers.location !== 'swagger') fail(label + ': / must 302 to swagger');
                } else if (urlPath === '/version') {
                  if (got.status !== 200 || got.headers['x-front-api'] !== 'local') fail(label + ': /version must be local');
                } else if (got.status !== 200 || got.headers['x-front-api'] !== 'hit') {
                  fail(label + ': a local path with a fresh cache entry must be a cache hit');
                }
                // Each of the two copies of /v1/asset only for its own request.
                if (got.body.includes(TARGET_MARKER) !== (isTarget && method === 'GET')) fail(label + ': the copy of the target with a query is for that target alone');
                if (isTarget && got.body.includes(CACHED_MARKER)) fail(label + ': the target with a query must not get the copy of its path');
                if (isTarget) targetRowsLocal += 1;
                if (method === 'HEAD' && got.body !== '') fail(label + ': HEAD must have an empty body');
                continue;
              }
              if (upstreamCalls !== 1) fail(label + ': a forwarded request must reach the backend once, got ' + upstreamCalls);
              const hit = seen[seen.length - 1];
              if (hit.method !== method || hit.url !== url) fail(label + ': forwarded as ' + hit.method + ' ' + hit.url);
              // HTTP drops the optional whitespace around a header value, so a
              // whitespace-only header arrives as an empty one.
              const sent = auth.headers.authorization === undefined ? undefined : auth.headers.authorization.trim();
              if (hit.authorization !== sent) fail(label + ': Authorization must be forwarded unchanged');
              if (got.headers['x-stub'] !== 'upstream') fail(label + ': must return the backend answer');
              if (got.headers['x-front-api'] !== undefined) fail(label + ': a forwarded answer must not carry x-front-api');
              if (got.body.includes(CACHED_MARKER) || got.body.includes(TARGET_MARKER)) fail(label + ': a forwarded request must not read the local cache');
             }
            }
          }
        }
      }
    }

    // A listed path with no fresh cache entry is a local 503, never forwarded.
    setSwaggerSpec(LOADED_SWAGGER);
    cache.clear();
    for (const urlPath of [...prefixRows, ...DERIVED_GET_PATHS, SWAGGER_NESTED]) {
      for (const method of ['GET', 'HEAD']) {
        const label = 'miss ' + method + ' ' + urlPath;
        const before = seen.length;
        const got = await send(port, method, urlPath, {});
        if (seen.length !== before) fail(label + ': a local miss must not reach the backend');
        if (got.status !== 503 || got.headers['x-front-api'] !== 'local') fail(label + ': a local miss must be 503 not served');
        if (method === 'GET' && !got.body.includes('not served')) fail(label + ': a local miss body must say not served');
      }
    }
  } finally {
    setSwaggerSpec(null);
    cache.clear();
    await close(server);
    await s.app.close();
    await close(stub);
  }

  if (localRows === 0 || localRows + invalidRows === rows) fail('the matrix must contain local and forwarded rows');
  if (invalidRows === 0) fail('the matrix must contain invalid-path rows');
  if (preflightRowsLocal === 0) fail('the matrix must contain local preflight rows');
  // GET and HEAD, three forms of no token, two snapshots.
  if (targetRowsLocal !== 12) fail('the matrix must contain the 12 local rows of the target with a query, got ' + targetRowsLocal);
  console.log('ok routing matrix', IS_METRICS_ON ? 'walletLoginMetrics on' : 'every feature off', rows, 'rows,', localRows, 'local,', invalidRows, 'invalid');

  if (!IS_METRICS_ON) {
    const child = spawnSync(process.execPath, ['-r', './test/preload-wallet-login-metrics-on.js', __filename], {
      cwd: repoRoot,
      env: { ...process.env, ROUTING_MATRIX_POSITION: 'on', BACKEND_URL: '', FEATURE_ENV: '' },
      stdio: 'inherit',
    });
    if (child.status !== 0) fail('the matrix with walletLoginMetrics on failed');
  }
}

main().catch((err) => {
  console.error('FAIL: routing_matrix:', err && err.stack ? err.stack : err);
  process.exit(1);
});
