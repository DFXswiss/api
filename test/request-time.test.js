'use strict';

// request_time: every request leaves one `response-time` line on stderr with
// its full time and the name of its endpoint, and nothing the client sent
// (src/request-time/request-time.ts). The application runs in this process with
// a loopback stub as both upstreams.

const http = require('http');
const net = require('net');
const { dist, loadFrontApi } = require('./support/front-api');

const LINE = /^response-time \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z (\d+\.\d{3})ms (\d{3}) (.+)$/;
const SLOW_MS = 60;
const SECRET = 'secret-4711';

function fail(msg) {
  process.stderr.write('FAIL: request_time: ' + msg + '\n');
  process.exit(1);
}

function assert(condition, msg) {
  if (!condition) fail(msg);
}

const lines = [];
console.error = (...args) => lines.push(args.join(' '));

// Waits for the next line; the watchdog of 5 s names a line that never comes and
// only replaces a hang of the job, so a slow run never fails here.
async function nextRecord() {
  const until = Date.now() + 5000;
  while (Date.now() < until) {
    const index = lines.findIndex((line) => line.startsWith('response-time '));
    if (index >= 0) {
      const line = lines.splice(index, 1)[0];
      const match = LINE.exec(line);
      assert(match, 'form of the line');
      assert(!line.includes(SECRET), 'the line carries what the client sent');
      return { ms: Number(match[1]), status: match[2], endpoint: match[3] };
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return fail('no line for a request');
}

function send(port, method, path, onResponse) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path, method, headers: { 'x-example': SECRET, 'user-agent': SECRET }, agent: false }, (res) => {
      if (onResponse) onResponse(req);
      res.resume();
      res.on('close', resolve);
      res.on('error', () => undefined);
    });
    req.on('error', reject);
    req.end(method === 'PUT' ? SECRET : undefined);
  });
}

function sendRaw(port, target) {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1', () => socket.end('GET ' + target + ' HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'));
    socket.resume();
    socket.on('close', resolve);
  });
}

// The client leaves once the upstream has its request: a buffered answer gives it no head to wait for.
let onHeld = () => undefined;
function leaveUnanswered(port, path) {
  return new Promise((resolve) => {
    const req = http.get({ hostname: '127.0.0.1', port, path, agent: false });
    req.on('error', () => undefined);
    req.on('close', resolve);
    onHeld = () => req.destroy();
  });
}

// The upstream sends its head at once and the last byte SLOW_MS later, or never for a path with `hold`.
const upstream = http.createServer((req, res) => {
  if (req.url === '/v1/wallet/hold') onHeld();
  const isStream = req.url.startsWith('/v1/wallet/events');
  res.writeHead(200, { 'content-type': isStream ? 'text/event-stream' : 'application/json' });
  res.write(isStream ? ': hb\n\n' : '[');
  if (!req.url.includes('hold')) setTimeout(() => res.end(isStream ? '' : ']'), SLOW_MS);
});

async function main() {
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + upstream.address().port;
  process.env.BACKEND_URL = url;
  process.env.WALLET_API_URL = url;
  const front = await loadFrontApi();
  await new Promise((resolve) => front.server.listen(0, '127.0.0.1', resolve));
  const port = front.server.address().port;

  // [method, target, endpoint]
  for (const [method, target, endpoint] of [
    ['GET', '/version', 'GET /version'],
    ['HEAD', '/version', 'HEAD /version'],
    ['GET', '/v1/asset', 'GET /v1/asset'],
    ['GET', '/v1/statistic/status', 'GET /v1/statistic/status'],
    ['GET', '/v1/asset?x=' + SECRET, 'ANY /*'],
    ['PUT', '/v1/other/' + SECRET, 'ANY /*'],
    ['GET', '/v1/wallet/example/' + SECRET, 'ANY /v1/wallet/*'],
    ['GET', '/v1/wallet/events?x=' + SECRET, 'ANY /v1/wallet/* stream'],
  ]) {
    await send(port, method, target);
    const record = await nextRecord();
    assert(record.endpoint === endpoint, method + ' ' + target.replace(SECRET, 'x') + ' is ' + record.endpoint);
    // The time ends with the last byte, not with the head.
    if (endpoint.startsWith('ANY')) assert(record.ms >= SLOW_MS - 5, endpoint + ' waits for the last byte: ' + record.ms);
    if (endpoint !== 'GET /v1/asset' && endpoint !== 'GET /v1/statistic/status') assert(record.status === '200', endpoint + ' status ' + record.status);
  }

  // A nested path the swagger snapshot lists is known only at run time.
  front.setSwaggerSpec({ paths: { '/v1/bank/example': { get: {} } } });
  await send(port, 'GET', '/v1/bank/example');
  assert((await nextRecord()).endpoint === 'GET /v1/bank/*', 'a nested listed path has the name of its prefix');

  await sendRaw(port, '/v1//' + SECRET);
  const refused = await nextRecord();
  assert(refused.endpoint === 'GET unmatched' && refused.status === '400', 'a refused target is unmatched');

  // The client leaves before the last byte.
  await leaveUnanswered(port, '/v1/wallet/hold');
  assert((await nextRecord()).endpoint === 'ANY /v1/wallet/* aborted', 'a connection closed early is aborted');
  await send(port, 'GET', '/v1/wallet/events?hold', (req) => req.destroy());
  assert((await nextRecord()).endpoint === 'ANY /v1/wallet/* stream', 'an event stream its client left is a stream');

  // One line per request: none is left once every request has had its line.
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert(!lines.some((line) => line.startsWith('response-time ')), 'a request has more than one line');

  // Every listed path has a name of its own; the login records keep theirs.
  const { listedEndpoint } = dist('request-time/request-time.js');
  const { WALLET_LOGIN_METRICS_PATH } = dist('wallet-login-metrics/wallet-login-metrics.js');
  for (const url of [...front.EXACT_GET_PATHS, ...front.CACHE_PREFIXES, ...front.DERIVED_GET_PATHS]) {
    assert(listedEndpoint({ method: 'GET', url }) === 'GET ' + url, 'name of ' + url);
  }
  for (const method of ['POST', 'OPTIONS']) {
    assert(listedEndpoint({ method, url: WALLET_LOGIN_METRICS_PATH }) === method + ' ' + WALLET_LOGIN_METRICS_PATH, 'name of the login records');
  }
  // The preflight of a listed GET has the name of its path with its own method.
  assert(front.PREFLIGHT_PREFIXES.length > 0, 'the list of the prefixes with a preflight is read');
  for (const url of front.PREFLIGHT_PREFIXES) {
    assert(listedEndpoint({ method: 'OPTIONS', url }) === 'OPTIONS ' + url, 'name of the preflight of ' + url);
  }
  assert(listedEndpoint({ method: 'OPTIONS', url: '/v1/setting/example' }) === 'OPTIONS /v1/setting/*', 'name of the preflight of a nested path');

  process.stdout.write('ok request-time\n');
  process.exit(0);
}

main().catch((err) => fail(err.stack));
