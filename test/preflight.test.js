'use strict';

// local_preflight: the CORS preflight of a GET this process fills itself is
// answered here with the headers the upstream HTTP backend gives it, and every
// other OPTIONS is forwarded (src/listed-route/preflight.ts). The application
// runs in this process with a loopback stub as the upstream HTTP backend, which
// answers a preflight the way the upstream's CORS handler does.

const http = require('http');
const { dist, loadFrontApi } = require('./support/front-api');

function fail(msg) {
  process.stderr.write('FAIL: local_preflight: ' + msg + '\n');
  process.exit(1);
}

function assert(condition, msg) {
  if (!condition) fail(msg);
}

// What a browser sends with the preflight of a GET of the app.
const BROWSER = {
  origin: 'https://app.example',
  'access-control-request-method': 'GET',
  'access-control-request-headers': 'authorization,content-type',
};

// The CORS answer of the upstream to a preflight, written out here and not read
// from src/: every origin, its fixed list of methods, the requested headers as
// they were sent, no max-age, an empty body with its length.
function upstreamAnswer(requested) {
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET,HEAD,PUT,PATCH,POST,DELETE',
    vary: 'Access-Control-Request-Headers',
    ...(requested ? { 'access-control-allow-headers': requested } : {}),
    'access-control-expose-headers': 'content-disposition,age',
    'content-length': '0',
  };
}

const lines = [];
console.error = (...args) => lines.push(args.join(' '));

const seen = [];
const upstream = http.createServer((req, res) => {
  seen.push(req.method + ' ' + req.url);
  res.writeHead(204, { ...upstreamAnswer(req.headers['access-control-request-headers']), 'x-stub': 'upstream' });
  res.end();
});

function send(port, urlPath, headers, method) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: urlPath, method: method ?? 'OPTIONS', headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

// The headers of an answer without those of its connection and its time.
function answerOf(got) {
  const headers = { ...got.headers };
  for (const name of ['date', 'connection', 'keep-alive']) delete headers[name];
  return JSON.stringify(Object.entries(headers).sort());
}

const sorted = (headers) => JSON.stringify(Object.entries(headers).sort());

async function main() {
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  process.env.BACKEND_URL = 'http://127.0.0.1:' + upstream.address().port;
  delete process.env.SQL_HOST;
  process.env.FEATURE_ENV = '';
  const front = await loadFrontApi();
  await new Promise((resolve) => front.server.listen(0, '127.0.0.1', resolve));
  const port = front.server.address().port;
  const { CACHE_PREFIXES, DERIVED_GET_PATHS, EXACT_GET_PATHS, PREFLIGHT_PREFIXES } = front;

  const NESTED = '/v1/setting/infoBanner';
  // A nested GET this process fills, below a prefix whose preflight it does not answer.
  const NESTED_FORWARDED = '/v1/coin/listed';
  const SWAGGER = { paths: { [NESTED]: { get: {} }, [NESTED_FORWARDED]: { get: {} }, '/v1/asset/{id}': { get: {} }, '/v1/coin/write-only': { post: {} } } };
  front.setSwaggerSpec(SWAGGER);
  // The answer reads no state: no cache entry exists for any path.
  front.cache.clear();

  async function expectLocal(urlPath, headers, requested, what) {
    const before = seen.length;
    const got = await send(port, urlPath, headers);
    const label = what + ' OPTIONS ' + urlPath;
    assert(seen.length === before, label + ' must not reach the upstream');
    assert(got.status === 204 && got.body === '', label + ' must be an empty 204, got ' + got.status);
    assert(got.headers['x-front-api'] === 'local', label + ' must carry x-front-api: local');
    // Equal to the upstream's answer, with x-front-api as the one header more.
    assert(
      answerOf(got) === sorted({ ...upstreamAnswer(requested), 'x-front-api': 'local' }),
      label + ' must have the headers of the upstream and x-front-api: ' + answerOf(got),
    );
    return got;
  }

  async function expectForwarded(urlPath, headers, what, method) {
    const before = seen.length;
    const got = await send(port, urlPath, headers, method);
    const label = what + ' ' + (method ?? 'OPTIONS') + ' ' + urlPath;
    assert(seen.length === before + 1, label + ' must reach the upstream once');
    assert(seen[seen.length - 1] === (method ?? 'OPTIONS') + ' ' + urlPath, label + ' must be forwarded unchanged');
    assert(got.headers['x-stub'] === 'upstream', label + ' must return the answer of the upstream');
    assert(got.headers['x-front-api'] === undefined, label + ' must not carry x-front-api');
  }

  // Answered here: the preflight of the listed prefixes the app asks for with
  // a GET without a query, and of a filled path below one, as a browser sends
  // it. The list is written out here and not only read from src/.
  assert(
    JSON.stringify(PREFLIGHT_PREFIXES) === JSON.stringify(['/v1/fiat', '/v1/country', '/v1/language', '/v1/setting']),
    'the prefixes with a local preflight: ' + JSON.stringify(PREFLIGHT_PREFIXES),
  );
  assert(PREFLIGHT_PREFIXES.every((prefix) => CACHE_PREFIXES.includes(prefix)), 'a preflight is answered only for a listed prefix');
  for (const urlPath of [...PREFLIGHT_PREFIXES, NESTED]) await expectLocal(urlPath, BROWSER, BROWSER['access-control-request-headers'], 'browser');
  // Forwarded: the preflight of every other path whose GET this process fills.
  // The app asks for /v1/asset with a query only and never for the others, so
  // no live test can cover a local answer there.
  const unasked = [...CACHE_PREFIXES.filter((prefix) => !PREFLIGHT_PREFIXES.includes(prefix)), ...DERIVED_GET_PATHS, NESTED_FORWARDED];
  assert(JSON.stringify(unasked) === JSON.stringify(['/v1/asset', '/v1/statistic', '/v1/coin', '/v1/bank', '/v1/statistic/status', NESTED_FORWARDED]), 'the listed paths without a local preflight: ' + JSON.stringify(unasked));
  for (const urlPath of unasked) {
    assert(front.isKnownLocalRequest({ method: 'GET', url: urlPath, headers: {} }), 'the GET of ' + urlPath + ' is filled here');
    await expectForwarded(urlPath, BROWSER, 'a listed path the app does not ask for without a query');
  }

  // The local answer and the upstream's answer to the same preflight differ in
  // x-front-api alone: the same request once answered here and once forwarded
  // (a query string makes it unlisted).
  const local = await send(port, '/v1/fiat', BROWSER);
  const forwarded = await send(port, '/v1/fiat?x=1', BROWSER);
  delete local.headers['x-front-api'];
  delete forwarded.headers['x-stub'];
  assert(local.status === forwarded.status && answerOf(local) === answerOf(forwarded), 'local and forwarded answers must be equal: ' + answerOf(local) + ' / ' + answerOf(forwarded));

  // The requested headers come back as they were sent; none requested, none allowed.
  const method = { 'access-control-request-method': 'GET' };
  await expectLocal('/v1/fiat', { ...method, 'access-control-request-headers': 'Authorization, X-Example , b' }, 'Authorization, X-Example , b', 'echo');
  await expectLocal('/v1/fiat', { ...method, 'access-control-request-headers': 'caf\u00e9' }, 'caf\u00e9', 'echo of a byte above ASCII');
  await expectLocal('/v1/fiat', { ...method, 'access-control-request-headers': '' }, '', 'empty request headers');
  await expectLocal('/v1/fiat', method, '', 'no request headers');
  // No origin is needed: the upstream allows every origin and never reads it.
  await expectLocal('/v1/country', { ...BROWSER, origin: 'https://other.example' }, BROWSER['access-control-request-headers'], 'another origin');
  // A browser sends no Authorization with a preflight. One that comes anyway
  // is not read: the answer is the same with a token, an empty header and none.
  for (const authorization of ['Bearer secret-4711', '', ' \t ']) {
    await expectLocal('/v1/language', { ...BROWSER, authorization }, BROWSER['access-control-request-headers'], 'authorization ' + JSON.stringify(authorization));
  }

  // Forwarded as before: every OPTIONS that is not the preflight of a GET this
  // process fills.
  await expectForwarded('/v1/fiat', {}, 'no requested method');
  await expectForwarded('/v1/fiat', { origin: BROWSER.origin }, 'an origin alone');
  for (const requested of ['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'get', 'GET, POST', '']) {
    await expectForwarded('/v1/fiat', { ...BROWSER, 'access-control-request-method': requested }, 'requested method ' + JSON.stringify(requested));
  }
  for (const query of ['?', '?x=1']) await expectForwarded('/v1/fiat' + query, BROWSER, 'query');
  // An exact path is opened by a navigation, which sends no preflight.
  for (const urlPath of EXACT_GET_PATHS) await expectForwarded(urlPath, BROWSER, 'exact path');
  for (const urlPath of ['/v1/other', '/v1/asset/1', '/v1/asset/%7Bid%7D', '/v1/coin/write-only', '/v1/fiatfoo', '/v1/fiat/unlisted', '/v1/telemetry/wallet-login']) {
    await expectForwarded(urlPath, BROWSER, 'a path this process does not fill');
  }
  // A nested path is filled only while the swagger snapshot lists its GET.
  front.setSwaggerSpec(null);
  await expectForwarded(NESTED, BROWSER, 'no swagger snapshot');
  for (const urlPath of PREFLIGHT_PREFIXES) await expectLocal(urlPath, BROWSER, BROWSER['access-control-request-headers'], 'no swagger snapshot');
  front.setSwaggerSpec(SWAGGER);
  // The headers of a preflight change nothing for another method: the GET is
  // still the listed GET (no cache entry: not served), a POST is forwarded.
  const before = seen.length;
  const miss = await send(port, '/v1/fiat', BROWSER, 'GET');
  assert(miss.status === 503 && miss.headers['x-front-api'] === 'local' && seen.length === before, 'a GET with the headers of a preflight stays the listed GET');
  await expectForwarded('/v1/fiat', BROWSER, 'another method', 'POST');

  // The predicate, and its part for the preflight alone.
  const allowlist = front.app.get(dist('listed-route/swagger-allowlist.service.js').SwaggerAllowlistService);
  const line = (url, headers, requestMethod) => ({ method: requestMethod ?? 'OPTIONS', url, headers: headers ?? method });
  assert(allowlist.isLocalPreflight(line('/v1/fiat')) && front.isKnownLocalRequest(line('/v1/fiat')), 'the preflight of a listed prefix is known');
  assert(allowlist.isLocalPreflight(line(NESTED)), 'a filled nested path below a prefix with a preflight');
  for (const urlPath of unasked) assert(!allowlist.isLocalPreflight(line(urlPath)) && !front.isKnownLocalRequest(line(urlPath)), 'no local preflight of ' + urlPath);
  assert(!allowlist.isLocalPreflight(line('/v1/fiat', method, 'GET')), 'a GET is no preflight');
  assert(!allowlist.isLocalPreflight(line('/v1/fiat', {})) && !front.isKnownLocalRequest(line('/v1/fiat', {})), 'no requested method');
  assert(!allowlist.isLocalPreflight(line('/v1/fiat?x=1')) && !front.isKnownLocalRequest(line('/v1/fiat?')), 'a query');
  for (const urlPath of EXACT_GET_PATHS) assert(!front.isKnownLocalRequest(line(urlPath)), 'exact path ' + urlPath);
  assert(!front.isKnownLocalRequest(line('/v1/other')) && !front.isKnownLocalRequest(line('/v1/asset/1')), 'unfilled paths');

  // The writer refuses once the response has started (for example after the
  // deadline answered first). Called directly: a fake response cannot pass
  // through the Express router.
  const blocked = { headersSent: true, writableEnded: false, destroyed: false, writeHead: () => fail('a started response must not be written again') };
  front.listedRouteController.answerPreflight({ method: 'OPTIONS', url: '/v1/fiat', headers: BROWSER }, blocked);

  // Every local preflight has its own line with the name of its endpoint, a
  // forwarded one the name of the forward.
  lines.length = 0;
  await send(port, '/v1/fiat', BROWSER);
  await send(port, NESTED, BROWSER);
  await send(port, '/v1/statistic/status', BROWSER);
  await send(port, '/v1/fiat', {});
  const until = Date.now() + 5000; // a watchdog for lines that never come, no bound on a time
  const records = () => lines.filter((text) => text.startsWith('response-time ')).map((text) => text.split(' ').slice(3).join(' '));
  while (records().length < 4 && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 5));
  assert(
    JSON.stringify(records().sort()) === JSON.stringify(['204 ANY /*', '204 ANY /*', '204 OPTIONS /v1/fiat', '204 OPTIONS /v1/setting/*']),
    'the lines of the preflights: ' + JSON.stringify(records()),
  );
  assert(!lines.some((text) => text.includes('ERROR')), 'no error line: ' + JSON.stringify(lines.filter((text) => text.includes('ERROR'))));

  front.setSwaggerSpec(null);
  await new Promise((resolve) => front.server.close(resolve));
  await front.app.close();
  await new Promise((resolve) => upstream.close(resolve));
  process.stdout.write('ok local_preflight\n');
  process.exit(0);
}

main().catch((err) => fail(err.stack));
