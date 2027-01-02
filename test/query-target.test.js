'use strict';

// query_target: the one request target with a query this process answers
// itself (QUERY_GET_TARGETS of src/listed-route/allowlist.ts): the asset list
// with the private assets that can be traded, as the app asks for it without
// a token. It has a copy of its own. The copy of the path without a query is
// never given for it, and it is never given for that path; every other query
// string and every request with a token is forwarded. The application runs in
// this process with a loopback stub as the upstream HTTP backend.

const http = require('http');
const { loadFrontApi } = require('./support/front-api');

function fail(msg) {
  process.stderr.write('FAIL: query_target: ' + msg + '\n');
  process.exit(1);
}

function assert(condition, msg) {
  if (!condition) fail(msg);
}

// Written out here and not read from src/.
const PLAIN = '/v1/asset';
const TARGET = '/v1/asset?includePrivate=true';

// What the upstream answers: the list without private assets, and with the
// query the same list and a private asset on top.
const PUBLIC_ASSET = { id: 1, name: 'PUBLIC-ONLY-ASSET' };
const PRIVATE_ASSET = { id: 2, name: 'PRIVATE-TRADEABLE-ASSET' };
const PUBLIC_MARK = PUBLIC_ASSET.name;
const PRIVATE_MARK = PRIVATE_ASSET.name;

// What a browser sends with the preflight of a GET of the app.
const BROWSER = {
  origin: 'https://app.example',
  'access-control-request-method': 'GET',
  'access-control-request-headers': 'authorization,content-type',
};

const lines = [];
console.error = (...args) => lines.push(args.join(' '));

const seen = [];
// The status the stub gives the fetch of the target (200, or a failure).
let targetStatus = 200;
const upstream = http.createServer((req, res) => {
  seen.push({ method: req.method, url: req.url, authorization: req.headers.authorization });
  const headers = { 'content-type': 'application/json', 'x-stub': 'upstream' };
  if (req.method === 'GET' && req.url === TARGET) {
    res.writeHead(targetStatus, headers);
    res.end(JSON.stringify(targetStatus === 200 ? [PUBLIC_ASSET, PRIVATE_ASSET] : { message: 'down' }));
    return;
  }
  res.writeHead(200, headers);
  res.end(JSON.stringify(req.method === 'GET' && req.url === PLAIN ? [PUBLIC_ASSET] : { upstream: req.url }));
});

function send(port, method, url, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: url, method, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function main() {
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  process.env.BACKEND_URL = 'http://127.0.0.1:' + upstream.address().port;
  delete process.env.SQL_HOST;
  process.env.FEATURE_ENV = '';
  const front = await loadFrontApi();
  await new Promise((resolve) => front.server.listen(0, '127.0.0.1', resolve));
  const port = front.server.address().port;
  const json = { 'content-type': 'application/json', 'access-control-allow-origin': '*' };
  const fillPlain = () => front.putCache('GET ' + PLAIN, 200, json, Buffer.from(JSON.stringify([PUBLIC_ASSET])));
  const fillTarget = () => front.putCache('GET ' + TARGET, 200, json, Buffer.from(JSON.stringify([PUBLIC_ASSET, PRIVATE_ASSET])));

  assert(JSON.stringify(front.QUERY_GET_TARGETS) === JSON.stringify([TARGET]), 'the listed targets with a query: ' + JSON.stringify(front.QUERY_GET_TARGETS));

  // An answer of this process that never reached the upstream.
  async function local(method, url, headers, what) {
    const before = seen.length;
    const got = await send(port, method, url, headers ?? {});
    assert(seen.length === before, what + ': ' + method + ' ' + url + ' must not reach the upstream');
    assert(got.headers['x-stub'] === undefined, what + ': must not be the answer of the upstream');
    return got;
  }

  async function expectNotServed(method, url, headers, what) {
    const got = await local(method, url, headers, what);
    assert(got.status === 503 && got.headers['x-front-api'] === 'local', what + ': ' + method + ' ' + url + ' must be the local 503, got ' + got.status);
    if (method === 'GET') assert(got.body.includes('not served'), what + ': the body must say not served');
    assert(!got.body.includes(PUBLIC_MARK) && !got.body.includes(PRIVATE_MARK), what + ': a 503 must hold no asset');
    return got;
  }

  async function expectHit(method, url, headers, what) {
    const got = await local(method, url, headers, what);
    assert(got.status === 200 && got.headers['x-front-api'] === 'hit', what + ': ' + method + ' ' + url + ' must be a hit of the copy, got ' + got.status);
    assert(got.headers['content-type'] === 'application/json' && got.headers['access-control-allow-origin'] === '*', what + ': headers of the copy');
    return got;
  }

  // The answer for the target: the copy with the private asset.
  async function expectPrivateList(method, headers, what) {
    const got = await expectHit(method, TARGET, headers, what);
    const full = JSON.stringify([PUBLIC_ASSET, PRIVATE_ASSET]);
    assert(got.headers['content-length'] === String(Buffer.byteLength(full)), what + ': the length of the copy with private assets');
    if (method === 'HEAD') assert(got.body === '', what + ': HEAD has no body');
    else assert(got.body === full, what + ': the target must get the copy with the private asset: ' + got.body);
  }

  // The answer for the path without a query: never a private asset.
  async function expectPlainList(method, headers, what) {
    const got = await expectHit(method, PLAIN, headers, what);
    const plain = JSON.stringify([PUBLIC_ASSET]);
    assert(got.headers['content-length'] === String(Buffer.byteLength(plain)), what + ': the length of the copy without private assets');
    assert(!got.body.includes(PRIVATE_MARK), what + ': the request without a query must never get a private asset');
    if (method === 'GET') assert(got.body === plain, what + ': the request without a query must get its own copy: ' + got.body);
  }

  async function expectForwarded(method, url, headers, what) {
    const before = seen.length;
    const got = await send(port, method, url, headers ?? {});
    const label = what + ': ' + method + ' ' + url;
    assert(seen.length === before + 1, label + ' must reach the upstream once, got ' + (seen.length - before));
    const hit = seen[seen.length - 1];
    assert(hit.method === method && hit.url === url, label + ' must be forwarded unchanged, was ' + hit.method + ' ' + hit.url);
    assert(hit.authorization === (headers ?? {}).authorization, label + ' must keep its Authorization');
    assert(got.headers['x-stub'] === 'upstream' && got.headers['x-front-api'] === undefined, label + ' must return the answer of the upstream');
    return got;
  }

  const NO_TOKEN = [{}, { authorization: '' }, { authorization: ' \t ' }];

  // 1. Both copies cold: each request is the local 503 a cold copy gets today,
  // never a forward.
  front.cache.clear();
  for (const method of ['GET', 'HEAD']) {
    for (const headers of NO_TOKEN) {
      await expectNotServed(method, TARGET, headers, 'both cold');
      await expectNotServed(method, PLAIN, headers, 'both cold');
    }
  }

  // 2. Only the copy without private assets is filled: the target never gets it.
  front.cache.clear();
  fillPlain();
  for (const method of ['GET', 'HEAD']) {
    for (const headers of NO_TOKEN) {
      await expectNotServed(method, TARGET, headers, 'only the plain copy');
      await expectPlainList(method, headers, 'only the plain copy');
    }
  }

  // 3. Only the copy with private assets is filled: the request without a
  // query never gets it.
  front.cache.clear();
  fillTarget();
  for (const method of ['GET', 'HEAD']) {
    for (const headers of NO_TOKEN) {
      await expectNotServed(method, PLAIN, headers, 'only the private copy');
      await expectPrivateList(method, headers, 'only the private copy');
    }
  }

  // 4. Both filled: each request gets its own copy.
  fillPlain();
  for (const method of ['GET', 'HEAD']) {
    for (const headers of NO_TOKEN) {
      await expectPrivateList(method, headers, 'both filled');
      await expectPlainList(method, headers, 'both filled');
    }
  }
  // The path may come with an escape of an unreserved character, which the
  // path check decodes before routing, as for every listed path; the query
  // string is compared as it was sent.
  const escaped = await local('GET', '/v1/%61sset?includePrivate=true', {}, 'escaped path');
  assert(escaped.status === 200 && escaped.body.includes(PRIVATE_MARK), 'an unreserved escape in the path is the same target');

  // 5. A request with a token is forwarded, whatever the copies hold.
  for (const authorization of ['Bearer token-4711', 'x', ' Bearer y ']) {
    for (const method of ['GET', 'HEAD']) {
      const sent = { authorization };
      const before = seen.length;
      const got = await send(port, method, TARGET, sent);
      assert(seen.length === before + 1 && seen[seen.length - 1].url === TARGET, 'a token must forward ' + method + ' ' + TARGET);
      assert(seen[seen.length - 1].authorization === authorization.trim(), 'the token must reach the upstream');
      assert(got.headers['x-stub'] === 'upstream' && got.headers['x-front-api'] === undefined, 'a token must get the answer of the upstream');
    }
  }

  // 6. Every other query string is forwarded: the comparison is byte for byte.
  const OTHER_QUERIES = [
    '?includePrivate=false',
    '?includePrivate=TRUE',
    '?includePrivate=True',
    '?IncludePrivate=true',
    '?includeprivate=true',
    '?includePrivate=1',
    '?includePrivate=',
    '?includePrivate',
    '?includePrivate=true&blockchains=Ethereum',
    '?blockchains=Ethereum&includePrivate=true',
    '?includePrivate=true&includePrivate=true',
    '?includePrivate=true&includePrivate=false',
    '?includePrivate=true&',
    '?&includePrivate=true',
    '?includePrivate=true?',
    '??includePrivate=true',
    '?includePrivate=%74rue',
    '?include%50rivate=true',
    '?includePrivate%3Dtrue',
    '?includePrivate=true%20',
    '?includePrivate=true+',
    '?includePrivate=true;',
    '?includePrivate[]=true',
    '?x=1',
    '?',
  ];
  for (const query of OTHER_QUERIES) {
    for (const method of ['GET', 'HEAD']) {
      const got = await expectForwarded(method, PLAIN + query, {}, 'another query');
      assert(!got.body.includes(PRIVATE_MARK) && !got.body.includes(PUBLIC_MARK), 'another query must read no copy: ' + query);
    }
    assert(!front.isKnownLocalRequest({ method: 'GET', url: PLAIN + query, headers: {} }), 'another query must not be known: ' + query);
    await expectForwarded('OPTIONS', PLAIN + query, BROWSER, 'the preflight of another query');
  }
  // The query on any other path stays a query that is forwarded.
  for (const url of ['/v1/fiat?includePrivate=true', '/v1/asset/?includePrivate=true', '/v1/asset/1?includePrivate=true', '/v1/assets?includePrivate=true', '/v1/other?includePrivate=true', '/?includePrivate=true', '/version?includePrivate=true']) {
    await expectForwarded('GET', url, {}, 'another path');
    await expectForwarded('OPTIONS', url, BROWSER, 'the preflight of another path');
  }
  // Another method on the target is forwarded.
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) await expectForwarded(method, TARGET, {}, 'another method');

  // 7. The preflight of the target is answered here in the form of every local
  // preflight: the headers of the upstream and x-front-api, from no state.
  front.cache.clear();
  for (const headers of [BROWSER, { ...BROWSER, authorization: 'Bearer token-4711' }, { 'access-control-request-method': 'GET' }]) {
    const got = await local('OPTIONS', TARGET, headers, 'preflight');
    assert(got.status === 204 && got.body === '' && got.headers['x-front-api'] === 'local', 'the preflight of the target must be the local 204, got ' + got.status);
    assert(got.headers['access-control-allow-origin'] === '*', 'the preflight allows every origin');
    assert(got.headers['access-control-allow-methods'] === 'GET,HEAD,PUT,PATCH,POST,DELETE', 'the methods of the upstream');
    assert(got.headers['access-control-allow-headers'] === headers['access-control-request-headers'], 'the requested headers come back as sent');
    assert(got.headers.vary === 'Access-Control-Request-Headers' && got.headers['content-length'] === '0', 'vary and length of the upstream');
    assert(got.headers['access-control-expose-headers'] === 'content-disposition,age' && got.headers['access-control-max-age'] === undefined, 'exposed headers, no max-age');
  }
  await expectForwarded('OPTIONS', TARGET, {}, 'an OPTIONS that asks for nothing');
  for (const requested of ['POST', 'HEAD', 'get', '']) {
    await expectForwarded('OPTIONS', TARGET, { ...BROWSER, 'access-control-request-method': requested }, 'an OPTIONS that asks for ' + JSON.stringify(requested));
  }
  // The preflight of the path without a query stays forwarded (no live test).
  await expectForwarded('OPTIONS', PLAIN, BROWSER, 'the preflight without the query');

  // 8. The predicate and the key of each copy.
  const line = (method, url, headers) => ({ method, url, headers: headers ?? {} });
  for (const method of ['GET', 'HEAD']) {
    assert(front.isKnownLocalRequest(line(method, TARGET)), method + ' of the target is known');
    assert(front.isKnownLocalRequest(line(method, TARGET, { authorization: ' ' })), method + ' with an empty token is known');
    assert(!front.isKnownLocalRequest(line(method, TARGET, { authorization: 'Bearer x' })), method + ' with a token is not known');
  }
  assert(front.isKnownLocalRequest(line('OPTIONS', TARGET, BROWSER)), 'the preflight of the target is known');
  assert(!front.isKnownLocalRequest(line('OPTIONS', TARGET)), 'an OPTIONS of the target that asks for nothing is not known');
  assert(!front.isKnownLocalRequest(line('POST', TARGET)), 'a POST of the target is not known');
  assert(front.cacheKey({ method: 'GET', url: TARGET }) === 'GET ' + TARGET, 'the key of the copy with private assets is the whole target');
  assert(front.cacheKey({ method: 'HEAD', url: TARGET }) === 'GET ' + TARGET, 'HEAD shares the copy of the target');
  assert(front.cacheKey({ method: 'GET', url: PLAIN }) === 'GET ' + PLAIN, 'the key of the copy without private assets');
  assert(front.cacheKey({ method: 'GET', url: PLAIN }) !== front.cacheKey({ method: 'GET', url: TARGET }), 'two keys');
  for (const query of OTHER_QUERIES) {
    assert(front.cacheKey({ method: 'GET', url: PLAIN + query }) === 'GET ' + PLAIN, 'another query has no key of its own: ' + query);
  }

  // 9. The refresh fetches both copies, the target with its query and without
  // a token, and each lands under its own key.
  for (const spec of [null, { paths: { '/v1/setting/infoBanner': { get: {} } } }]) {
    front.setSwaggerSpec(spec);
    const paths = front.cacheRefreshPaths();
    assert(paths.filter((p) => p === TARGET).length === 1 && paths.filter((p) => p === PLAIN).length === 1, 'the refresh fetches both, each once: ' + JSON.stringify(paths));
    assert(paths.filter((p) => p.includes('?')).length === 1, 'the refresh fetches no other query');
  }
  front.setSwaggerSpec(null);
  front.cache.clear();
  seen.length = 0;
  await front.refreshCache();
  const fetched = seen.filter((hit) => hit.url.startsWith(PLAIN));
  assert(JSON.stringify(fetched.map((hit) => hit.url).sort()) === JSON.stringify([PLAIN, TARGET]), 'the refresh asks for both lists: ' + JSON.stringify(fetched));
  assert(seen.every((hit) => hit.method === 'GET' && hit.authorization === undefined), 'the refresh sends no token');
  assert(front.getCached('GET ' + PLAIN).body.toString() === JSON.stringify([PUBLIC_ASSET]), 'the copy without private assets after the refresh');
  assert(front.getCached('GET ' + TARGET).body.toString() === JSON.stringify([PUBLIC_ASSET, PRIVATE_ASSET]), 'the copy with private assets after the refresh');
  await expectPrivateList('GET', {}, 'after the refresh');
  await expectPlainList('GET', {}, 'after the refresh');

  // A failed fetch of the target fills nothing: with the plain copy fresh, the
  // target is still not served from it.
  front.cache.clear();
  targetStatus = 500;
  await front.refreshCache();
  targetStatus = 200;
  assert(front.getCached('GET ' + TARGET) === null, 'a failed fetch must not fill the copy with private assets');
  assert(front.getCached('GET ' + PLAIN) !== null, 'the copy without private assets is filled all the same');
  await expectNotServed('GET', TARGET, {}, 'after a failed fetch');
  await expectPlainList('GET', {}, 'after a failed fetch');

  // An expired copy is not served, and the other one is not taken for it.
  fillTarget();
  front.getCached('GET ' + TARGET).exp = Date.now() - 1;
  await expectNotServed('GET', TARGET, {}, 'an expired copy');
  await expectPlainList('GET', {}, 'an expired copy of the other');

  // 10. Each request has one line with the name of its endpoint: the target as
  // the code lists it, and the forward for every other query.
  fillTarget();
  lines.length = 0;
  await send(port, 'GET', TARGET, {});
  await send(port, 'HEAD', TARGET, {});
  await send(port, 'OPTIONS', TARGET, BROWSER);
  await send(port, 'GET', PLAIN, {});
  await send(port, 'GET', PLAIN + '?includePrivate=false', {});
  const until = Date.now() + 5000; // a watchdog for lines that never come, no bound on a time
  const records = () => lines.filter((text) => text.startsWith('response-time ')).map((text) => text.split(' ').slice(3).join(' '));
  while (records().length < 5 && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 5));
  assert(
    JSON.stringify(records().sort()) ===
      JSON.stringify(['200 ANY /*', '200 GET /v1/asset', '200 GET /v1/asset?includePrivate=true', '200 HEAD /v1/asset?includePrivate=true', '204 OPTIONS /v1/asset?includePrivate=true']),
    'the lines of the requests: ' + JSON.stringify(records()),
  );
  assert(!lines.some((text) => text.includes('ERROR')), 'no error line: ' + JSON.stringify(lines.filter((text) => text.includes('ERROR'))));

  front.cache.clear();
  await new Promise((resolve) => front.server.close(resolve));
  await front.app.close();
  await new Promise((resolve) => upstream.close(resolve));
  process.stdout.write('ok query_target\n');
  process.exit(0);
}

main().catch((err) => fail(err.stack));
