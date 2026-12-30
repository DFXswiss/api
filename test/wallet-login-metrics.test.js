'use strict';

// wallet_login_metrics: the intake of the privacy-safe wallet login records
// (feature walletLoginMetrics). The checks of
// src/wallet-login-metrics/wallet-login-metrics.ts (compiled to dist/) run in
// this process; the answers of the application run against a real server
// process with the feature on (the fixture configuration of
// test/preload-wallet-login-metrics-on.js), off (FEATURE_ENV unset, every
// feature off) and with FEATURE_ENV test, with a loopback stub as the upstream
// HTTP backend.

const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const {
  WALLET_LOGIN_METRICS_PATH,
  MAX_BODY_BYTES,
  BODY_TIMEOUT_MS,
  PHASES,
  OUTCOMES,
  checkedWalletLoginMetric,
  createRateLimiter,
} = require('./support/front-api').dist('wallet-login-metrics/wallet-login-metrics.js');

const repoRoot = path.join(__dirname, '..');

function fail(msg) {
  console.error('FAIL:', msg);
  process.exit(1);
}

function assert(condition, msg) {
  if (!condition) fail(msg);
}

function record(overrides) {
  return Object.assign(
    {
      v: 1,
      attemptId: '0123456789abcdef',
      outcome: 'success',
      phase: 'session',
      timings: { discovery: 400, permission: 1230, signing: 2000, auth: 120, session: 30 },
      walletFamily: 'rabby',
      walletSource: 'eip6963',
      walletCount: 2,
      browserFamily: 'chrome',
      browserVersion: 131,
      mobile: false,
      flow: 'login',
      retry: 0,
    },
    overrides || {},
  );
}

// --- the checks --- //

function checks() {
  const valid = checkedWalletLoginMetric(record({ apiCode: 'INVALID_SIGNATURE', outcome: 'api', phase: 'auth' }));
  assert(valid && valid.apiCode === 'INVALID_SIGNATURE', 'a valid record with an API code is kept');
  assert(
    JSON.stringify(Object.keys(checkedWalletLoginMetric(record({ timings: { session: 1, discovery: 2 } })).timings)) ===
      JSON.stringify(['discovery', 'session']),
    'timings are rebuilt in phase order',
  );
  assert(!('apiCode' in checkedWalletLoginMetric(record())), 'no API code without one');
  for (const outcome of OUTCOMES) assert(checkedWalletLoginMetric(record({ outcome })), 'outcome ' + outcome);
  for (const phase of PHASES) assert(checkedWalletLoginMetric(record({ phase })), 'phase ' + phase);
  assert(checkedWalletLoginMetric(record({ mobile: true, flow: 'connect', retry: 5, walletCount: 0 })), 'edges kept');

  const refused = [
    null,
    [],
    'text',
    record({ address: '0x1234567890123456789012345678901234567890' }),
    record({ userAgent: 'Mozilla/5.0' }),
    record({ error: 'Invalid signature for 0xabc' }),
    record({ v: 2 }),
    record({ attemptId: '0x12345678901234' }),
    record({ attemptId: 7 }),
    record({ outcome: 'boom' }),
    record({ phase: 'x' }),
    record({ timings: [] }),
    record({ timings: null }),
    record({ timings: { other: 1 } }),
    record({ timings: { auth: -1 } }),
    record({ timings: { auth: 600001 } }),
    record({ timings: { auth: 1.5 } }),
    record({ walletFamily: 'Rabby Wallet' }),
    record({ walletSource: 'x' }),
    record({ walletCount: 6 }),
    record({ browserFamily: 'netscape' }),
    record({ browserVersion: 1000 }),
    record({ mobile: 'no' }),
    record({ flow: 'x' }),
    record({ retry: -1 }),
    record({ apiCode: 'has spaces' }),
    record({ apiCode: 5 }),
  ];
  const withoutRetry = record();
  delete withoutRetry.retry;
  refused.push(withoutRetry);
  refused.forEach((input, i) => assert(checkedWalletLoginMetric(input) === null, 'record ' + i + ' must be refused'));

  let now = 0;
  const take = createRateLimiter(2, 3, () => now);
  assert(take() && take() && take(), 'the burst passes');
  assert(!take(), 'beyond the burst is refused');
  now = 500;
  assert(take() && !take(), 'the bucket refills with the rate');
  now = 100000;
  assert(take() && take() && take() && !take(), 'the bucket holds at most the burst');
  assert(typeof createRateLimiter(1, 1)() === 'boolean', 'the default clock works');
}

// --- the server --- //

function freePort() {
  return new Promise((resolve) => {
    const probe = http.createServer();
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

function send(port, method, urlPath, body, headers) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        method,
        headers: Object.assign(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}, headers || {}),
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

// isOn true: the fixture configuration (feature on); false: FEATURE_ENV unset;
// a string: that versioned switch set of config/features/ (only `test`, as the
// app's E2E stack selects it).
async function startServer(isOn, backendPort) {
  const port = await freePort();
  // the application in a process of its own that leaves through process.exit, so c8 gets its coverage
  // The rate limit of the records reads Date.now. A message stops this clock
  // ('stop'), moves the stopped one by some ms (a number), or lets it go on ('go').
  const script =
    "const now=Date.now;let at=null,ahead=0;Date.now=()=>at??now()+ahead;process.on('message',(m)=>{if(m==='stop')at=Date.now();else if(m==='go'){ahead=at-now();at=null;}else at+=m;process.send(m);});" +
    "process.on('SIGTERM',()=>process.exit(0));require('./test/support/front-api').loadFrontApi().then((s)=>s.server.listen(+process.env.PORT,'127.0.0.1'));";
  const preload = isOn === true ? ['-r', './test/preload-wallet-login-metrics-on.js'] : [];
  const child = spawn(process.execPath, [...preload, '-e', script], {
    cwd: repoRoot,
    env: Object.assign({}, process.env, {
      PORT: String(port),
      BACKEND_URL: 'http://127.0.0.1:' + backendPort,
      FEATURE_ENV: typeof isOn === 'string' ? isOn : '',
    }),
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const stderr = [];
  child.stderr.on('data', (c) => stderr.push(String(c)));
  child.stdout.on('data', () => undefined);
  // The watchdog only replaces a hang of the job; a slow start never fails here.
  const watchdog = setTimeout(() => {
    child.kill('SIGKILL');
    fail('server did not answer /version: ' + stderr.join(''));
  }, 30000);
  while (child.exitCode === null && child.signalCode === null) {
    try {
      const got = await send(port, 'GET', '/version');
      if (got.status === 200) {
        clearTimeout(watchdog);
        return { port, child, stderr };
      }
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  fail('server ended before it answered: ' + stderr.join(''));
}

// Waits until the server's stderr holds `count` record lines, however long the
// run takes: a test never fails because the run was slow.
async function recordLines(server, count) {
  for (;;) {
    const lines = server.stderr.join('').split('\n').filter((l) => l.startsWith('wallet-login '));
    if (lines.length >= count) return lines;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

// Sends a message to the clock of the server process and waits until it is done.
function setClock(server, message) {
  return new Promise((resolve) => {
    const ended = () => fail('the server ended before its clock was set');
    server.child.once('exit', ended);
    server.child.once('message', () => {
      server.child.off('exit', ended);
      resolve();
    });
    server.child.send(message);
  });
}

// Sends records until one is refused and returns how many were taken.
async function takenRecords(server) {
  for (let taken = 0; taken < 1000; taken++) {
    const { status } = await send(server.port, 'POST', WALLET_LOGIN_METRICS_PATH, record());
    if (status === 429) return taken;
    assert(status === 204, 'a record of the flood is answered 204 or 429, got ' + status);
  }
  return fail('a flood is answered 429');
}

function stop(server) {
  return new Promise((resolve) => {
    server.child.once('exit', resolve);
    server.child.kill('SIGTERM');
  });
}

async function serverChecks() {
  const forwarded = [];
  const backend = http.createServer((req, res) => {
    forwarded.push(req.method + ' ' + req.url);
    req.resume();
    req.on('end', () => {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"statusCode":404,"message":"Cannot POST"}');
    });
  });
  await new Promise((resolve) => backend.listen(0, '127.0.0.1', resolve));
  const backendPort = backend.address().port;

  // feature on
  const on = await startServer(true, backendPort);

  const preflight = await send(on.port, 'OPTIONS', WALLET_LOGIN_METRICS_PATH);
  assert(preflight.status === 204, 'preflight 204');
  assert(preflight.headers['access-control-allow-origin'] === '*', 'preflight origin');
  assert(preflight.headers['access-control-allow-methods'] === 'POST, OPTIONS', 'preflight methods');
  assert(preflight.headers['access-control-allow-headers'] === 'authorization, content-type', 'preflight headers');

  const ok = await send(on.port, 'POST', WALLET_LOGIN_METRICS_PATH, record(), { authorization: '' });
  assert(ok.status === 204 && ok.headers['x-front-api'] === 'local', 'a valid record is answered 204 locally');
  assert(ok.headers['access-control-allow-origin'] === '*', 'the answer allows the app origin');
  const lines = await recordLines(on, 1);
  assert(lines.length === 1, 'one log line per record');
  assert(JSON.stringify(JSON.parse(lines[0].slice('wallet-login '.length))) === JSON.stringify(checkedWalletLoginMetric(record())), 'the line holds the checked record only');

  const leaky = await send(on.port, 'POST', WALLET_LOGIN_METRICS_PATH, record({ address: '0x1234567890123456789012345678901234567890' }));
  assert(leaky.status === 400 && JSON.parse(leaky.body).message === 'invalid record', 'a record with an address is refused');
  assert(!on.stderr.join('').includes('0x1234567890'), 'a refused record is never logged');

  const notJson = await send(on.port, 'POST', WALLET_LOGIN_METRICS_PATH, Buffer.from('{nope'));
  assert(notJson.status === 400, 'a body that is no JSON is refused');

  const large = await send(on.port, 'POST', WALLET_LOGIN_METRICS_PATH, Buffer.alloc(MAX_BODY_BYTES + 1000, 0x20));
  assert(large.status === 413, 'a body above the limit is answered 413');

  // a body above the limit that keeps coming after the answer is answered once
  const chunked = await new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port: on.port, path: WALLET_LOGIN_METRICS_PATH, method: 'POST', headers: { 'transfer-encoding': 'chunked' } },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      },
    );
    req.on('error', () => undefined);
    req.write(Buffer.alloc(MAX_BODY_BYTES + 1, 0x20));
    setTimeout(() => {
      req.write(Buffer.alloc(100, 0x20));
      req.end();
    }, 30);
    // A watchdog that names an answer that never comes; it only replaces a hang of the job.
    setTimeout(() => reject(new Error('no answer to the chunked body')), 5000).unref();
  });
  assert(chunked === 413, 'a chunked body above the limit is answered 413 once');

  const slow = await new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port: on.port, path: WALLET_LOGIN_METRICS_PATH, method: 'POST', headers: { 'content-length': 100 } },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      },
    );
    req.on('error', reject);
    req.write('{');
  });
  assert(slow === 408, 'a record that is not complete in time is answered 408');

  // The clock stands still during the flood and moves only by what the test
  // adds, so the limit refills by exactly that, however long the run takes.
  await setClock(on, 'stop');
  await setClock(on, 60000);
  const burst = await takenRecords(on);
  assert(burst === 100, 'a flood is answered 429 after the burst of 100, got ' + burst);
  await setClock(on, 1000);
  const refilled = await takenRecords(on);
  assert(refilled === 20, 'one second refills 20 records, got ' + refilled);
  await setClock(on, 'go');

  forwarded.length = 0;
  await send(on.port, 'POST', WALLET_LOGIN_METRICS_PATH + '?x=1', record());
  await send(on.port, 'GET', WALLET_LOGIN_METRICS_PATH);
  await send(on.port, 'POST', '/v1/telemetry/other', record());
  assert(
    JSON.stringify(forwarded) ===
      JSON.stringify(['POST ' + WALLET_LOGIN_METRICS_PATH + '?x=1', 'GET ' + WALLET_LOGIN_METRICS_PATH, 'POST /v1/telemetry/other']),
    'a query, another method and another path are forwarded: ' + JSON.stringify(forwarded),
  );

  // path_canonical: a non-canonical form of the records path is a local 400
  // before routing, neither answered as a record nor forwarded.
  forwarded.length = 0;
  for (const target of ['/v1//telemetry/wallet-login', '/v1/telemetry/./wallet-login', '/v1/telemetry%2fwallet-login', '/v1/telemetry/wallet-login;x', '/v1/telemetry/%%377allet-login']) {
    const bad = await send(on.port, 'POST', target, record());
    assert(bad.status === 400 && bad.headers['x-front-api'] === 'local', 'non-canonical ' + target + ' is a local 400');
    assert(JSON.parse(bad.body).message === 'invalid path', 'non-canonical ' + target + ' says invalid path');
  }
  assert(forwarded.length === 0, 'a non-canonical records path is never forwarded: ' + JSON.stringify(forwarded));
  // An escaped unreserved character is decoded once: the canonical path is the
  // records path. The wait lets the rate limit of the flood above refill.
  await new Promise((resolve) => setTimeout(resolve, 1100));
  const escaped = await send(on.port, 'POST', '/v1/telemetry/%77allet-login', record());
  assert(escaped.status === 204 && escaped.headers['x-front-api'] === 'local', 'an escaped records path is answered on its canonical form');
  await stop(on);

  // feature off: the path is not listed and goes to the upstream HTTP backend
  const off = await startServer(false, backendPort);
  forwarded.length = 0;
  const offAnswer = await send(off.port, 'POST', WALLET_LOGIN_METRICS_PATH, record());
  const offPreflight = await send(off.port, 'OPTIONS', WALLET_LOGIN_METRICS_PATH);
  assert(offAnswer.status === 404 && offPreflight.status === 404, 'off: answered by the upstream');
  assert(forwarded.length === 2, 'off: both requests forwarded');
  assert(!off.stderr.join('').includes('wallet-login '), 'off: nothing logged');
  await stop(off);

  // The switch set of the app's full-stack E2E (DFXswiss/app e2e-stack/compose.yml
  // runs this process with FEATURE_ENV test): the browser's preflight and the
  // record exactly as the app sends them (connect-injected.tsx through
  // wallet-login-metrics.ts, from the app's origin) are answered here, without
  // an address in the logged line. ("Every feature on in test.json" is a
  // structural rule; the positions of the deployed environments are pinned by
  // no test, see CONTRIBUTING.md, "Switch changes".)
  const harness = await startServer('test', backendPort);
  forwarded.length = 0;
  const appOrigin = { origin: 'http://localhost:3001' };
  const browserPreflight = await send(harness.port, 'OPTIONS', WALLET_LOGIN_METRICS_PATH, undefined, {
    ...appOrigin,
    'access-control-request-method': 'POST',
    'access-control-request-headers': 'content-type',
  });
  assert(browserPreflight.status === 204, 'test: the browser preflight is answered 204');
  assert(browserPreflight.headers['access-control-allow-origin'] === '*', 'test: the preflight allows the app origin');
  const cancelled = record({ outcome: 'cancelled', phase: 'permission', timings: { discovery: 400, permission: 5000 } });
  for (const sent of [record(), cancelled]) {
    const answer = await send(harness.port, 'POST', WALLET_LOGIN_METRICS_PATH, sent, appOrigin);
    assert(answer.status === 204 && answer.headers['x-front-api'] === 'local', 'test: a record of the app is answered 204 locally');
  }
  const harnessLines = await recordLines(harness, 2);
  assert(harnessLines.length === 2, 'test: one line per record');
  assert(harnessLines.every((l) => !/0x[0-9a-f]{40}/i.test(l)), 'test: no address in a line');
  assert(forwarded.length === 0, 'test: nothing forwarded');
  await stop(harness);

  await new Promise((resolve) => backend.close(resolve));
  assert(BODY_TIMEOUT_MS === 80 && MAX_BODY_BYTES === 2048, 'limits as documented');
}

checks();
serverChecks()
  .then(() => console.log('ok wallet-login-metrics'))
  .catch((err) => fail(err.stack));
