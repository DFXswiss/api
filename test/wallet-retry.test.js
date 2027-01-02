'use strict';

// wallet_wait: a GET, HEAD or OPTIONS without a body forwarded to
// WALLET_API_URL whose connection was never made (it was refused, or the name
// does not resolve) waits for that upstream like a request forwarded to
// BACKEND_URL: the same wait (src/forward/upstream-wait.ts), the window of
// BACKEND_RETRY_WINDOW_MS counted from the start of the outage, and the same
// bound on the waiting requests, with an outage state of its own. A connection
// that was made and then closed and a request with a body are never sent again,
// and a client that leaves ends its wait. An event stream that breaks still
// breaks for its client; only the request that opens it again waits. Every path
// a case asks for is made up, and every upstream is a stand-in of this file.
// Runs against the compiled application in dist/ (npm run build). Only local
// sockets are used, and no name is asked of a resolver.
//
//   node test/wallet-retry.test.js            every case
//   node test/wallet-retry.test.js --cases    the names of the cases
//   WALLET_RETRY_CASE='<name>' node test/wallet-retry.test.js   one case

const dns = require('dns');
const http = require('http');
const net = require('net');
const { EventEmitter } = require('events');
const { Readable } = require('stream');

const { loadFrontApi, dist } = require('./support/front-api');
const forwardJs = dist('forward/backend-forward.service.js');
const { retryDelayMs } = forwardJs;
const outageJs = dist('forward/backend-outage.service.js');
const walletJs = dist('wallet/wallet-forward.service.js');
const requestTimeJs = dist('request-time/request-time.js');

const RETRY_WINDOW_MS = 1200;
const WALLET_PATH = '/v1/wallet/made-up';
const BACKEND_PATH = '/v9/made-up';
// A name no resolver is asked for: the lookup of this file answers it.
const MADE_UP_HOST = 'wallet-upstream.invalid';
const WALLET_UNAVAILABLE = JSON.stringify({ statusCode: 503, message: 'wallet-api unavailable', retryAfter: 30 });
const BACKEND_UNAVAILABLE = JSON.stringify({ statusCode: 503, message: 'backend-api unavailable', retryAfter: 30 });
const WAITED_ROW = 'WAITED /v1/wallet/*';
const FORWARDED_ROW = 'ANY /v1/wallet/*';

function fail(msg) {
  process.stderr.write('FAIL: wallet_wait: ' + msg + '\n');
  process.exit(1);
}

// Every logged line but the record each request leaves (request_time), and
// those records.
const errorLines = [];
const recordLines = [];
console.error = (...args) => {
  const line = args.join(' ');
  if (line.startsWith('response-time ')) recordLines.push(line);
  else errorLines.push(line);
};
const warnLines = [];
console.warn = (...args) => warnLines.push(args.join(' '));

function clearLines() {
  errorLines.length = 0;
  warnLines.length = 0;
  recordLines.length = 0;
}

// The line a request logs when its wait for the wallet upstream ends, with the
// time it waited: `wallet warn: waited for the wallet upstream GET /v1/wallet 100ms`.
const WAITED_LINE = /^wallet warn: waited for the wallet upstream (?:GET|HEAD|OPTIONS) \/v1\/wallet (\d+)ms$/;
const RECORD_LINE = /^response-time \S+ (\d+\.\d{3})ms (\d{3}) (.+)$/;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Waits for an event and gives up only after WATCHDOG_MS: a watchdog that names
// an event that never arrives replaces a hang of the job, never a time bound.
// It reads the real clock; main() takes over only the clock of the outages.
const WATCHDOG_MS = 5000;

async function waitFor(check) {
  const t0 = performance.now();
  while (!check()) {
    if (performance.now() - t0 > WATCHDOG_MS) return false;
    await sleep(5);
  }
  return true;
}

function listen(srv, port) {
  return new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(port, '127.0.0.1', () => resolve(srv.address().port));
  });
}

function close(srv) {
  return new Promise((resolve) => {
    if (!srv.listening) {
      resolve();
      return;
    }
    srv.close(() => resolve());
    if (srv.closeAllConnections) srv.closeAllConnections();
  });
}

async function freePort() {
  const srv = net.createServer();
  const port = await listen(srv, 0);
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

function sendTo(port, path, method, headers, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path, method, headers: headers ?? {}, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

// A request and a response that are not sockets, so a test decides when the
// client goes away.
function fakeExchange() {
  const req = new Readable({
    read() {
      this.push(null);
    },
  });
  req.method = 'GET';
  req.url = WALLET_PATH;
  req.headers = {};
  const res = new EventEmitter();
  res.headersSent = false;
  res.writableEnded = false;
  res.destroyed = false;
  res.writeHead = () => fail('this response must not be written');
  return { req, res };
}

// A stand-in for the wallet upstream that answers every request at once.
function answeringUpstream(status = 200) {
  const srv = http.createServer((req, res) => {
    srv.requests.push(req.method);
    res.writeHead(status, { 'content-type': 'application/json', 'x-upstream': 'wallet' });
    res.end(req.method === 'HEAD' ? undefined : '{"up":true}');
  });
  srv.requests = [];
  return srv;
}

// A stand-in of raw sockets: `onRequest(socket, index)` gets every request
// head, `index` counting the requests of its connection from 0.
function rawUpstream(onRequest) {
  const sockets = [];
  const srv = net.createServer((c) => {
    sockets.push(c);
    let index = 0;
    let head = '';
    c.on('error', () => {});
    c.on('data', (chunk) => {
      head += chunk;
      if (!head.includes('\r\n\r\n')) return;
      head = '';
      onRequest(c, index);
      index += 1;
    });
  });
  srv.sockets = sockets;
  return srv;
}

async function closeRaw(srv) {
  for (const c of srv.sockets) c.destroy();
  await close(srv);
}

const KEPT_ANSWER =
  'HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 4\r\n' +
  'connection: keep-alive\r\nkeep-alive: timeout=60\r\n\r\n"ok"';
const STREAM_HEAD = 'HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\n\r\n';
const STREAM_EVENT = '9\r\ndata: 1\n\n\r\n';

function assertUnavailable(got, label, method = 'GET') {
  if (got.status !== 503) fail(label + ': status ' + got.status);
  // The answer is pretty-printed, and a HEAD has no body.
  const body = method === 'HEAD' ? '' : JSON.stringify(JSON.parse(got.body));
  if (method !== 'HEAD' && body !== WALLET_UNAVAILABLE) fail(label + ': body ' + got.body);
  if (got.headers['x-front-api'] !== 'wallet') fail(label + ': x-front-api ' + got.headers['x-front-api']);
  if (got.headers['retry-after'] !== '30') fail(label + ': retry-after');
}

function assertAnswered(got, label, method = 'GET') {
  if (got.status !== 200 || got.headers['x-upstream'] !== 'wallet') fail(label + ': must be answered by the upstream, status ' + got.status + ' ' + got.body);
  if (method !== 'HEAD' && got.body !== '{"up":true}') fail(label + ': body ' + got.body);
}

// The one record the request of a case left since the last clearLines: its
// status and the row it is judged under.
async function takeRecord(label) {
  if (!(await waitFor(() => recordLines.length > 0))) fail(label + ': the request left no record');
  // A second record would follow at once; the pause lets it show.
  await sleep(20);
  if (recordLines.length !== 1) fail(label + ': one request leaves one record, got ' + JSON.stringify(recordLines));
  const match = RECORD_LINE.exec(recordLines.pop());
  if (!match) fail(label + ': form of the record');
  return match[2] + ' ' + match[3];
}

// How long the requests waited for the wallet upstream whose wait ended since
// the last clearLines, as each logged it.
function waitedMs() {
  return warnLines.map((line) => WAITED_LINE.exec(line)).filter((match) => match !== null).map((match) => Number(match[1]));
}

const sum = (list) => list.reduce((total, ms) => total + ms, 0);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

async function main() {
  const backendPort = await freePort();
  const walletPort = await freePort();
  const walletUrl = 'http://127.0.0.1:' + walletPort;
  process.env.BACKEND_URL = 'http://127.0.0.1:' + backendPort;
  process.env.WALLET_API_URL = walletUrl;
  process.env.BACKEND_RETRY_WINDOW_MS = String(RETRY_WINDOW_MS);
  delete process.env.BACKEND_NO_REPEAT_PATHS;
  delete process.env.SQL_HOST;

  // The attempts the forwards make, per upstream. `planned` holds what happens
  // to the next attempts for the wallet upstream, in their order: an attempt
  // that finds an entry here fails with it before it reached the upstream, or
  // cannot be built at all.
  const attempts = { wallet: 0, backend: 0 };
  const planned = [];
  const httpRequest = http.request;
  http.request = function request(opts, ...rest) {
    if (opts.port === backendPort) attempts.backend += 1;
    if (opts.port !== walletPort) return httpRequest.call(this, opts, ...rest);
    attempts.wallet += 1;
    const next = planned.shift();
    if (next === undefined) return httpRequest.call(this, opts, ...rest);
    if (next.isThrown) throw new Error('made-up failure of the send');
    const p = new http.ClientRequest({ hostname: '127.0.0.1', port: walletPort, agent: false });
    p.destroy(Object.assign(new Error('connection failed ' + next.code), next.code === undefined ? {} : { code: next.code }));
    return p;
  };

  // The name of the stand-in resolves only while a case says so; every other
  // name goes to the real lookup.
  const lookups = { count: 0, isKnown: false };
  const dnsLookup = dns.lookup;
  dns.lookup = function lookup(hostname, options, callback) {
    if (hostname !== MADE_UP_HOST) return dnsLookup.call(this, hostname, options, callback);
    lookups.count += 1;
    if (!lookups.isKnown) {
      const err = Object.assign(new Error('getaddrinfo ENOTFOUND ' + hostname), { code: 'ENOTFOUND', syscall: 'getaddrinfo', hostname });
      process.nextTick(callback, err);
      return {};
    }
    if (options.all) process.nextTick(callback, null, [{ address: '127.0.0.1', family: 4 }]);
    else process.nextTick(callback, null, '127.0.0.1', 4);
    return {};
  };

  const { app, config, server, proxyWallet } = await loadFrontApi();
  if (config.backendRetryWindowMs !== RETRY_WINDOW_MS) fail('BACKEND_RETRY_WINDOW_MS env');
  const port = await listen(server, 0);
  const walletForward = app.get(walletJs.WalletForwardService);
  const backendForward = app.get(forwardJs.BackendForwardService);

  // Each forward reads its retry window from the clock of its outage, a
  // monotonic one, and waits for a retry in setTimeout. The test owns both: one
  // clock for both upstreams that stands still unless a case moves it, so no
  // case misses the window because the run is slow, and a case decides what
  // happens to a retry timer. Every other timer is the real one.
  // The case on the two outage states names a missing one; the cases before it
  // take the states that are there.
  const backendOutage = app.get(outageJs.BackendOutageService);
  const walletOutage = outageJs.WalletOutageService === undefined ? undefined : app.get(outageJs.WalletOutageService);
  const outages = [backendOutage, walletOutage].filter((outage) => outage !== undefined);
  let now = 1000;
  for (const outage of outages) outage.now = () => now;
  // Ends the outages the requests before left behind, as an answer of each
  // upstream does.
  const endOutages = () => outages.forEach((outage) => outage.answered());
  const setTimer = global.setTimeout;
  const clearTimer = global.clearTimeout;
  const waitForReal = (run, ms) => setTimer(run, ms);
  // For a case without a retry: on the standing clock a wrong one would go on
  // forever, so the first one ends the case by name.
  const failOnRetry = (label) => () => fail(label + ': must not be sent again');
  // A retry that comes at once and moves the clock by the delay it asked for.
  const retryAtOnce = (retry, ms) =>
    setTimer(() => {
      now += ms;
      retry();
    }, 1);
  let onRetryTimer = waitForReal;
  const isRetryTimer = (stack) => stack.includes('wallet-forward') || stack.includes('backend-forward');
  global.setTimeout = (run, ms, ...args) => (isRetryTimer(new Error().stack) ? onRetryTimer(run, ms) : setTimer(run, ms, ...args));

  // A part of a case starts without lines, attempts, plans and outages.
  function clearCase() {
    clearLines();
    endOutages();
    attempts.wallet = 0;
    attempts.backend = 0;
    planned.length = 0;
    onRetryTimer = waitForReal;
  }

  function assertNoneWaiting(label) {
    if (walletForward.waiting !== 0) fail(label + ': no request may be left waiting for the wallet upstream, counted ' + walletForward.waiting);
    if (backendForward.waiting !== 0) fail(label + ': no request may be left waiting for the backend, counted ' + backendForward.waiting);
  }

  const send = (method = 'GET', headers, body) => sendTo(port, WALLET_PATH, method, headers, body);

  // Sends a request while its upstream is away. Every retry comes at once and
  // moves the clock by the delay it asked for, so the sum of `requested` is how
  // long the request waited on the clock of the forward.
  async function sendThroughOutage(label, path = WALLET_PATH) {
    const requested = [];
    onRetryTimer = (retry, ms) => {
      requested.push(ms);
      // Far more retries than any window of these cases holds would go on
      // forever on this clock, so they end the case by name.
      if (requested.length > 100) fail(label + ': the retries must end with the window, requested ' + requested.length);
      return retryAtOnce(retry, ms);
    };
    const got = await sendTo(port, path, 'GET');
    onRetryTimer = waitForReal;
    return { got, requested };
  }

  // Sends a request whose upstream is away and comes back as `back` says while
  // the retry number `backAt` is due.
  async function sendUntilBack(method, headers, backAt, back) {
    const requested = [];
    onRetryTimer = (retry, ms) => {
      requested.push(ms);
      const isBack = requested.length === backAt;
      return setTimer(async () => {
        if (isBack) await back();
        now += ms;
        retry();
      }, 1);
    };
    const got = await send(method, headers);
    onRetryTimer = waitForReal;
    return { got, requested };
  }

  // Starts an outage of the wallet upstream now: a request with a body finds it
  // away and is not sent again.
  async function startOutage(label) {
    onRetryTimer = failOnRetry(label);
    const got = await send('POST', { 'content-type': 'application/json' }, '{}');
    onRetryTimer = waitForReal;
    assertUnavailable(got, label + ', the request that starts the outage');
    // Its record follows at once; the pause lets it show before the lines go.
    await sleep(20);
    clearLines();
    attempts.wallet = 0;
  }

  // Lets `free` retries run and holds the next one (its timer gets a delay far
  // beyond the case) while `run` runs. `held.isCleared` tells whether the
  // forward cleared the held timer.
  async function withHeldRetry(free, run) {
    let started = 0;
    const held = { timer: null, isCleared: false, isArmedAgain: false };
    onRetryTimer = (retry, ms) => {
      started += 1;
      if (started <= free) return setTimer(retry, ms);
      if (held.timer !== null) held.isArmedAgain = true;
      held.timer = setTimer(retry, 600000);
      return held.timer;
    };
    global.clearTimeout = (timer) => {
      if (timer !== undefined && timer === held.timer) held.isCleared = true;
      return clearTimer(timer);
    };
    try {
      await run(held);
      await sleep(50);
      if (held.isArmedAgain) fail('no retry may be armed again after the client left');
    } finally {
      onRetryTimer = waitForReal;
      global.clearTimeout = clearTimer;
      if (held.timer !== null) clearTimer(held.timer);
    }
  }

  const cases = [];
  const add = (name, run) => cases.push([name, run]);

  // The connection is refused while the upstream is away: the request is sent
  // again with the backoff and gets the answer of the upstream once it is back.
  // The upstream gets the request exactly once.
  add('a refused connection is answered after the upstream is back', async () => {
    for (const [method, headers] of [
      ['GET', {}],
      ['HEAD', {}],
      ['OPTIONS', {}],
      ['GET', { 'content-length': '0' }],
    ]) {
      const label = method + ' ' + JSON.stringify(headers) + ' refused, then answered';
      clearCase();
      const up = answeringUpstream();
      const { got, requested } = await sendUntilBack(method, headers, 3, () => listen(up, walletPort));
      await close(up);
      http.globalAgent.destroy();
      assertAnswered(got, label, method);
      if (!same(requested, [0, 1, 2].map(retryDelayMs))) fail(label + ': the retries must follow the backoff, requested ' + JSON.stringify(requested));
      if (attempts.wallet !== 4) fail(label + ': expected 4 attempts, made ' + attempts.wallet);
      if (!same(up.requests, [method])) fail(label + ': the upstream must get the request exactly once, got ' + JSON.stringify(up.requests));
      const row = await takeRecord(label);
      if (row !== '200 ' + WAITED_ROW) fail(label + ': its record names ' + row);
      if (!same(waitedMs(), [sum(requested)])) fail(label + ': one line with its wait: ' + JSON.stringify(warnLines));
      if (errorLines.length !== 0) fail(label + ': must not log an error: ' + JSON.stringify(errorLines));
      assertNoneWaiting(label);
    }
  });

  // The name of the upstream does not resolve: no connection was made either,
  // so the request waits until the name resolves and is answered then.
  add('a name that does not resolve is answered after the upstream is back', async () => {
    const label = 'a name that does not resolve';
    const up = answeringUpstream();
    await listen(up, walletPort);
    process.env.WALLET_API_URL = 'http://' + MADE_UP_HOST + ':' + walletPort;
    lookups.count = 0;
    lookups.isKnown = false;
    try {
      const { got, requested } = await sendUntilBack('GET', {}, 2, () => {
        lookups.isKnown = true;
      });
      assertAnswered(got, label);
      if (!same(requested, [0, 1].map(retryDelayMs))) fail(label + ': the retries must follow the backoff, requested ' + JSON.stringify(requested));
      if (attempts.wallet !== 3 || lookups.count !== 3) fail(label + ': expected 3 attempts with a lookup each, made ' + attempts.wallet + ' and ' + lookups.count);
      if (!same(up.requests, ['GET'])) fail(label + ': the upstream must get the request exactly once, got ' + JSON.stringify(up.requests));
      const row = await takeRecord(label);
      if (row !== '200 ' + WAITED_ROW) fail(label + ': its record names ' + row);
      if (!same(waitedMs(), [sum(requested)])) fail(label + ': one line with its wait: ' + JSON.stringify(warnLines));
      assertNoneWaiting(label);
    } finally {
      process.env.WALLET_API_URL = walletUrl;
      await close(up);
      http.globalAgent.destroy();
    }
  });

  // The upstream stays away: the retries follow the backoff, the last one is
  // capped to the end of the window, and the client gets the unchanged 503.
  // The window is counted from the start of the outage, not from the arrival of
  // each request, and any answer of the upstream gives the whole window back.
  add('the window ends with the 503', async () => {
    let label = 'refused for the whole window';
    let through = await sendThroughOutage(label);
    assertUnavailable(through.got, label);
    const expected = [100, 200, 400, RETRY_WINDOW_MS - 700];
    if (!same(through.requested, expected)) fail(label + ': requested delays must be ' + JSON.stringify(expected) + ', got ' + JSON.stringify(through.requested));
    if (attempts.wallet !== expected.length + 1) fail(label + ': expected ' + (expected.length + 1) + ' attempts, made ' + attempts.wallet);
    let row = await takeRecord(label);
    if (row !== '503 ' + WAITED_ROW) fail(label + ': its record names ' + row);
    if (!same(waitedMs(), [RETRY_WINDOW_MS])) fail(label + ': one line with the wait of the window: ' + JSON.stringify(warnLines));
    assertNoneWaiting(label);

    label = 'arrived at two thirds of the window';
    clearCase();
    await startOutage(label);
    now += (RETRY_WINDOW_MS * 2) / 3;
    through = await sendThroughOutage(label);
    assertUnavailable(through.got, label);
    if (sum(through.requested) !== RETRY_WINDOW_MS / 3) {
      fail(`${label}: must wait for the ${RETRY_WINDOW_MS / 3} ms that are left of the window, waited ${sum(through.requested)}`);
    }

    label = 'arrived after the window';
    clearCase();
    await startOutage(label);
    now += RETRY_WINDOW_MS;
    onRetryTimer = failOnRetry(label);
    let got = await send('GET');
    onRetryTimer = waitForReal;
    assertUnavailable(got, label);
    if (attempts.wallet !== 1) fail(label + ': expected one attempt, made ' + attempts.wallet);
    // It did not wait, so it is judged like every other request forwarded there.
    row = await takeRecord(label);
    if (row !== '503 ' + FORWARDED_ROW) fail(label + ': its record names ' + row);
    if (waitedMs().length !== 0) fail(label + ': no wait to log: ' + JSON.stringify(warnLines));

    // Any answer of the upstream ends the outage, also a 5xx.
    label = 'after an answer the whole window is back';
    clearLines();
    const up = answeringUpstream(503);
    await listen(up, walletPort);
    onRetryTimer = failOnRetry(label);
    got = await send('GET');
    onRetryTimer = waitForReal;
    await close(up);
    http.globalAgent.destroy();
    if (got.status !== 503 || got.headers['x-upstream'] !== 'wallet') fail(label + ': the upstream answers with its own 503, got ' + got.status);
    through = await sendThroughOutage(label);
    assertUnavailable(through.got, label);
    if (sum(through.requested) !== RETRY_WINDOW_MS) fail(`${label}: the whole window of ${RETRY_WINDOW_MS} ms must be back, waited ${sum(through.requested)}`);

    // A window of 0 turns the wait off, as for the backend.
    label = 'a window of 0';
    clearCase();
    config.backendRetryWindowMs = 0;
    try {
      onRetryTimer = failOnRetry(label);
      got = await send('GET');
      onRetryTimer = waitForReal;
    } finally {
      config.backendRetryWindowMs = RETRY_WINDOW_MS;
    }
    assertUnavailable(got, label);
    if (attempts.wallet !== 1) fail(label + ': expected one attempt, made ' + attempts.wallet);
    assertNoneWaiting(label);
  });

  // A connection that was made and then closed without an answer may have
  // carried a request that ran: it is never sent again, whatever its method and
  // path, and gets the 503 at once.
  add('a connection that was made and then closed is not repeated', async () => {
    const requests = [];
    const breaking = http.createServer((req) => {
      requests.push(req.method);
      req.socket.destroy();
    });
    await listen(breaking, walletPort);
    for (const method of ['GET', 'HEAD', 'OPTIONS']) {
      const label = method + ' made and closed';
      clearCase();
      requests.length = 0;
      onRetryTimer = failOnRetry(label);
      const got = await send(method);
      onRetryTimer = waitForReal;
      assertUnavailable(got, label, method);
      if (attempts.wallet !== 1) fail(label + ': expected one attempt, made ' + attempts.wallet);
      if (!same(requests, [method])) fail(label + ': the upstream must get the request exactly once, got ' + JSON.stringify(requests));
      const row = await takeRecord(label);
      if (row !== '503 ' + FORWARDED_ROW) fail(label + ': its record names ' + row);
      if (waitedMs().length !== 0) fail(label + ': no wait to log: ' + JSON.stringify(warnLines));
      assertNoneWaiting(label);
    }
    await close(breaking);

    // A kept connection the upstream closes at the next request on it was made
    // as well: the request on it is not sent again either.
    const label = 'a kept connection that closed';
    clearCase();
    http.globalAgent.destroy();
    let seen = 0;
    const stale = rawUpstream((c, index) => {
      seen += 1;
      if (index > 0) c.destroy();
      else c.write(KEPT_ANSWER);
    });
    await listen(stale, walletPort);
    try {
      let got = await send('GET');
      if (got.status !== 200 || got.body !== '"ok"') fail(label + ': the request that leaves a kept connection, status ' + got.status);
      attempts.wallet = 0;
      onRetryTimer = failOnRetry(label);
      got = await send('GET');
      onRetryTimer = waitForReal;
      assertUnavailable(got, label);
      if (attempts.wallet !== 1) fail(label + ': expected one attempt, made ' + attempts.wallet);
      if (seen !== 2 || stale.sockets.length !== 1) fail(label + ': the request must go out once, on the kept connection: ' + seen + ' requests on ' + stale.sockets.length + ' connections');
      if (waitedMs().length !== 0) fail(label + ': no wait to log: ' + JSON.stringify(warnLines));
    } finally {
      await closeRaw(stale);
      http.globalAgent.destroy();
    }
  });

  // A request with a body keeps its 503 at once, also when no connection was
  // made, and so does every method but GET, HEAD and OPTIONS.
  add('a request with a body is not repeated', async () => {
    for (const [method, headers, body] of [
      ['POST', { 'content-type': 'application/json' }, '{}'],
      ['PUT', { 'content-type': 'application/json' }, '{}'],
      ['GET', { 'content-type': 'application/json', 'content-length': '2' }, '{}'],
      ['GET', { 'content-type': 'application/json', 'transfer-encoding': 'chunked' }, '{}'],
      ['OPTIONS', { 'content-type': 'application/json', 'content-length': '2' }, '{}'],
      ['DELETE', {}, undefined],
    ]) {
      const label = method + ' ' + JSON.stringify(headers) + ', connection refused';
      clearCase();
      onRetryTimer = failOnRetry(label);
      const got = await send(method, headers, body);
      onRetryTimer = waitForReal;
      assertUnavailable(got, label);
      if (attempts.wallet !== 1) fail(label + ': expected one attempt, made ' + attempts.wallet);
      const row = await takeRecord(label);
      if (row !== '503 ' + FORWARDED_ROW) fail(label + ': its record names ' + row);
      if (waitedMs().length !== 0) fail(label + ': no wait to log: ' + JSON.stringify(warnLines));
      assertNoneWaiting(label);
    }
  });

  // Only a failure of the connection is waited for: a request this process
  // could not send and bytes that are no answer get the 503 at once, and a
  // failure while the request is sent again ends that request only.
  add('a failure that is none of the connection is not repeated', async () => {
    for (const code of ['ERR_HTTP_INVALID_HEADER_VALUE', 'HPE_INVALID_CONSTANT', undefined]) {
      const label = 'a failure with the code ' + code;
      clearCase();
      planned.push({ code });
      onRetryTimer = failOnRetry(label);
      const got = await send('GET');
      onRetryTimer = waitForReal;
      assertUnavailable(got, label);
      if (attempts.wallet !== 1) fail(label + ': expected one attempt, made ' + attempts.wallet);
      assertNoneWaiting(label);
    }

    const label = 'the request cannot be sent again';
    clearCase();
    planned.push({ code: 'ECONNREFUSED' }, { isThrown: true });
    onRetryTimer = retryAtOnce;
    const got = await send('GET');
    onRetryTimer = waitForReal;
    assertUnavailable(got, label);
    if (attempts.wallet !== 2) fail(label + ': expected two attempts, made ' + attempts.wallet);
    if (!same(errorLines, ['wallet error GET ' + WALLET_PATH + ' made-up failure of the send'])) fail(label + ': one wallet error line: ' + JSON.stringify(errorLines));
    if (!same(waitedMs(), [retryDelayMs(0)])) fail(label + ': one line with its wait: ' + JSON.stringify(warnLines));
    assertNoneWaiting(label);
  });

  // A client that leaves ends its wait: the pending retry is cleared, its place
  // among the waiting requests is free at once, and the upstream never gets the
  // request.
  add('a client that leaves ends its wait', async () => {
    let label = 'a client that left while a retry was pending';
    await withHeldRetry(1, async (held) => {
      const req = http.request({ hostname: '127.0.0.1', port, path: WALLET_PATH, method: 'GET', agent: false });
      req.on('error', () => {});
      req.on('response', () => fail(label + ': a client that left must not get a response'));
      req.end();
      if (!(await waitFor(() => held.timer !== null))) fail(label + ': the request must have been sent again before the client left');
      if (walletForward.waiting !== 1) fail(label + ': the request must count as waiting, counted ' + walletForward.waiting);
      req.destroy();
      if (!(await waitFor(() => held.isCleared))) fail(label + ': the pending retry must be cleared');
      const up = answeringUpstream();
      await listen(up, walletPort);
      await sleep(150);
      await close(up);
      if (attempts.wallet !== 2 || up.requests.length !== 0) fail(label + ': the retries must stop, made ' + attempts.wallet + ' attempts, the upstream got ' + up.requests.length);
    });
    const row = await takeRecord(label);
    if (row !== '200 ' + WAITED_ROW + ' aborted') fail(label + ': its record names ' + row);
    if (waitedMs().length !== 1) fail(label + ': one line with its wait: ' + JSON.stringify(warnLines));
    if (errorLines.length !== 0) fail(label + ': must not log an error: ' + JSON.stringify(errorLines));
    assertNoneWaiting(label);

    // Each client-gone event alone (a response closed before it ended, or an
    // aborted request) stops a pending retry.
    for (const [event, emit] of [
      ['close', (q, r) => r.emit('close')],
      ['aborted', (q) => q.emit('aborted')],
    ]) {
      label = 'client gone (' + event + ') with a retry pending';
      clearCase();
      await withHeldRetry(0, async (held) => {
        const { req, res } = fakeExchange();
        proxyWallet(req, res);
        if (!(await waitFor(() => held.timer !== null))) fail(label + ': no retry pending');
        if (walletForward.waiting !== 1) fail(label + ': the request must count as waiting, counted ' + walletForward.waiting);
        emit(req, res);
        if (walletForward.waiting !== 0) fail(label + ': a client that left must free its place at once, counted ' + walletForward.waiting);
        if (!(await waitFor(() => held.isCleared))) fail(label + ': the client-gone event must clear the pending retry');
      });
      if (attempts.wallet !== 1) fail(label + ': expected one attempt, made ' + attempts.wallet);
      if (errorLines.length !== 0) fail(label + ': must not log an error: ' + JSON.stringify(errorLines));
    }

    // Each client-gone event alone ends the wait while an attempt is on its
    // way: the attempt is cut, no further one is made and nothing is written.
    for (const [event, emit] of [
      ['close', (q, r) => r.emit('close')],
      ['aborted', (q) => q.emit('aborted')],
    ]) {
      label = 'client gone (' + event + ') with an attempt on its way';
      clearCase();
      const held = [];
      let closed = 0;
      const hanging = net.createServer((c) => {
        held.push(c);
        // A connection whose data nobody reads does not notice its end.
        c.resume();
        c.on('error', () => {});
        c.on('close', () => {
          closed += 1;
        });
      });
      const { req, res } = fakeExchange();
      // The first attempt is refused, so the request waits; the upstream is
      // there for the second one and never answers it.
      onRetryTimer = (retry, ms) =>
        setTimer(async () => {
          await listen(hanging, walletPort);
          onRetryTimer = failOnRetry(label);
          now += ms;
          retry();
        }, 1);
      proxyWallet(req, res);
      if (!(await waitFor(() => held.length === 1))) fail(label + ': the second attempt must reach the upstream');
      if (walletForward.waiting !== 1) fail(label + ': the request must count as waiting, counted ' + walletForward.waiting);
      emit(req, res);
      if (walletForward.waiting !== 0) fail(label + ': a client that left must free its place at once, counted ' + walletForward.waiting);
      if (!(await waitFor(() => closed === 1))) fail(label + ': the attempt on its way must be cut');
      // A further attempt or a write would follow the cut at once.
      await sleep(100);
      onRetryTimer = waitForReal;
      if (attempts.wallet !== 2 || held.length !== 1) fail(label + ': no further attempt may be made, made ' + attempts.wallet);
      await close(hanging);
    }

    // A client that leaves cuts its own attempt: that is no failure of the
    // upstream, so the next outage has its whole window.
    label = 'after a client that left an upstream that is there';
    clearCase();
    let isReached = false;
    const hanging = http.createServer(() => {
      isReached = true;
    });
    await listen(hanging, walletPort);
    const leaving = http.request({ hostname: '127.0.0.1', port, path: WALLET_PATH, method: 'GET', agent: false });
    leaving.on('error', () => {});
    leaving.end();
    if (!(await waitFor(() => isReached))) fail(label + ': the request must reach the upstream');
    leaving.destroy();
    await sleep(50);
    await close(hanging);
    http.globalAgent.destroy();
    now += 2 * RETRY_WINDOW_MS;
    clearLines();
    const { got, requested } = await sendThroughOutage(label);
    assertUnavailable(got, label);
    if (sum(requested) !== RETRY_WINDOW_MS) fail(`${label}: no outage may be left behind, the request waited ${sum(requested)} of ${RETRY_WINDOW_MS} ms`);
  });

  // Each upstream has an outage state and a count of waiting requests of its
  // own: an outage of one neither starts, shortens nor ends the window of the
  // other.
  add('the outage states of the two upstreams do not touch each other', async () => {
    if (walletOutage === undefined) fail('the wallet upstream must have an outage state of its own (WalletOutageService)');
    if (walletOutage === backendOutage) fail('the two upstreams must not share one outage state');
    const sendBackend = (method, headers, body) => sendTo(port, BACKEND_PATH, method, headers, body);

    // The backend has been away for longer than the window: a request for the
    // wallet upstream, which goes away only now, has its whole window.
    let label = 'a long outage of the backend';
    onRetryTimer = failOnRetry(label);
    let got = await sendBackend('POST', { 'content-type': 'application/json' }, '{}');
    onRetryTimer = waitForReal;
    if (got.status !== 503 || got.body !== BACKEND_UNAVAILABLE) fail(label + ': the request that starts the outage of the backend, status ' + got.status);
    now += 2 * RETRY_WINDOW_MS;
    clearLines();
    let through = await sendThroughOutage(label);
    assertUnavailable(through.got, label);
    if (sum(through.requested) !== RETRY_WINDOW_MS) fail(`${label}: the wallet upstream must have its whole window, the request waited ${sum(through.requested)}`);
    if (attempts.backend !== 1) fail(label + ': a request for the wallet upstream must not reach the backend, attempts ' + attempts.backend);

    // The other way round.
    label = 'a long outage of the wallet upstream';
    clearCase();
    await startOutage(label);
    now += 2 * RETRY_WINDOW_MS;
    through = await sendThroughOutage(label, BACKEND_PATH);
    if (through.got.status !== 503 || through.got.body !== BACKEND_UNAVAILABLE) fail(label + ': the backend is away, status ' + through.got.status);
    if (sum(through.requested) !== RETRY_WINDOW_MS) fail(`${label}: the backend must have its whole window, the request waited ${sum(through.requested)}`);
    if (attempts.wallet !== 0) fail(label + ': a request for the backend must not reach the wallet upstream, attempts ' + attempts.wallet);

    // An answer of the backend does not end an outage of the wallet upstream.
    label = 'an answer of the backend during an outage of the wallet upstream';
    clearCase();
    await startOutage(label);
    now += (RETRY_WINDOW_MS * 2) / 3;
    const backend = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    await listen(backend, backendPort);
    got = await sendBackend('GET');
    await close(backend);
    http.globalAgent.destroy();
    if (got.status !== 200) fail(label + ': the backend answers, status ' + got.status);
    through = await sendThroughOutage(label);
    assertUnavailable(through.got, label);
    if (sum(through.requested) !== RETRY_WINDOW_MS / 3) {
      fail(`${label}: the outage of the wallet upstream goes on, ${RETRY_WINDOW_MS / 3} ms are left, the request waited ${sum(through.requested)}`);
    }

    // A request that waits for one upstream takes no place of the other.
    label = 'the waiting requests of each upstream';
    clearCase();
    await withHeldRetry(0, async (held) => {
      const { req, res } = fakeExchange();
      proxyWallet(req, res);
      if (!(await waitFor(() => held.timer !== null))) fail(label + ': no retry pending');
      if (walletForward.waiting !== 1 || backendForward.waiting !== 0) {
        fail(label + ': one request waits for the wallet upstream and none for the backend, counted ' + walletForward.waiting + ' and ' + backendForward.waiting);
      }
      res.emit('close');
    });
    assertNoneWaiting(label);
  });

  // The bound is the one of the backend: one request more than it gets the 503
  // at once, and a place that becomes free is taken again.
  add('bound of the waiting requests', async () => {
    const label = 'bound of the waiting requests';
    const max = forwardJs.BACKEND_RETRY_MAX_WAITING;
    const timers = [];
    onRetryTimer = (retry) => {
      const timer = setTimer(retry, 600000);
      timers.push(timer);
      return timer;
    };
    const waiting = [];
    const wait = () => {
      const exchange = fakeExchange();
      waiting.push(exchange);
      proxyWallet(exchange.req, exchange.res);
    };
    try {
      for (let i = 0; i < max; i += 1) wait();
      if (!(await waitFor(() => walletForward.waiting === max))) fail(label + ': ' + max + ' requests must wait, counted ' + walletForward.waiting);
      if (timers.length !== max) fail(label + ': each waiting request has one pending retry, got ' + timers.length);

      clearLines();
      attempts.wallet = 0;
      const got = await send('GET');
      assertUnavailable(got, label);
      if (attempts.wallet !== 1) fail(label + ': expected one attempt, made ' + attempts.wallet);
      if (timers.length !== max) fail(label + ': the request beyond the bound must not wait');
      if (!same(warnLines, ['wallet warn: too many requests wait for the wallet upstream, not sent again GET /v1/wallet'])) {
        fail(label + ': the request beyond the bound must warn once: ' + JSON.stringify(warnLines));
      }
      // It did not wait, so it is judged like every other request forwarded there.
      const row = await takeRecord(label);
      if (row !== '503 ' + FORWARDED_ROW) fail(label + ': its record names ' + row);
      if (backendForward.waiting !== 0) fail(label + ': none of them waits for the backend, counted ' + backendForward.waiting);

      // One client leaves: its place is free, and the next request waits.
      waiting[0].res.emit('close');
      if (walletForward.waiting !== max - 1) fail(label + ': a client that left must free its place, counted ' + walletForward.waiting);
      wait();
      if (!(await waitFor(() => walletForward.waiting === max))) fail(label + ': a free place must be taken again');
    } finally {
      for (const { res } of waiting) res.emit('close');
      for (const timer of timers) clearTimer(timer);
      onRetryTimer = waitForReal;
    }
    await sleep(50);
    assertNoneWaiting(label);
  });

  // An open event stream is passed on as it arrives and is neither held nor
  // hidden when it breaks: its client learns the break at once and nothing is
  // sent again. Only the request that opens the stream again waits, as a GET
  // whose connection was never made.
  add('an event stream that breaks still breaks for its client, and its reopening request waits', async () => {
    let label = 'an event stream that breaks';
    const streams = rawUpstream((c) => c.write(STREAM_HEAD + STREAM_EVENT));
    await listen(streams, walletPort);
    // Opens the stream and resolves with its first event; `ended` tells how it
    // ended for the client.
    const open = () =>
      new Promise((resolve, reject) => {
        const req = http.request({ hostname: '127.0.0.1', port, path: '/v1/wallet/made-up/events', method: 'GET', agent: false }, (res) => {
          const stream = { req, res, status: res.statusCode, type: res.headers['content-type'], text: '', isClosed: false };
          res.on('error', () => {});
          res.on('close', () => {
            stream.isClosed = true;
          });
          res.on('data', (chunk) => {
            stream.text += chunk;
            resolve(stream);
          });
        });
        req.on('error', reject);
        req.end();
      });
    onRetryTimer = failOnRetry(label);
    let stream = await open();
    if (stream.status !== 200 || stream.type !== 'text/event-stream' || stream.text !== 'data: 1\n\n') fail(label + ': the stream must be passed on, got ' + stream.status + ' ' + JSON.stringify(stream.text));
    // The upstream goes away in the middle of the stream.
    await closeRaw(streams);
    if (!(await waitFor(() => stream.isClosed))) fail(label + ': the client must learn the break');
    if (stream.res.complete) fail(label + ': a broken stream must not end like a finished one');
    // A retry would follow the break at once.
    await sleep(100);
    onRetryTimer = waitForReal;
    if (attempts.wallet !== 1) fail(label + ': nothing may be sent again, attempts ' + attempts.wallet);
    let row = await takeRecord(label);
    if (row !== '200 ' + FORWARDED_ROW + ' stream') fail(label + ': its record names ' + row);
    if (waitedMs().length !== 0) fail(label + ': no wait to log: ' + JSON.stringify(warnLines));

    // The client opens the stream again while the upstream is still away.
    label = 'the request that opens the stream again';
    clearLines();
    attempts.wallet = 0;
    const again = rawUpstream((c) => c.write(STREAM_HEAD + STREAM_EVENT));
    const requested = [];
    onRetryTimer = (retry, ms) => {
      requested.push(ms);
      const isBack = requested.length === 2;
      return setTimer(async () => {
        if (isBack) await listen(again, walletPort);
        now += ms;
        retry();
      }, 1);
    };
    try {
      stream = await open();
      onRetryTimer = waitForReal;
      if (stream.status !== 200 || stream.text !== 'data: 1\n\n') fail(label + ': the stream must open again, got ' + stream.status + ' ' + JSON.stringify(stream.text));
      if (attempts.wallet !== 3) fail(label + ': expected 3 attempts, made ' + attempts.wallet);
      if (!same(waitedMs(), [sum(requested)])) fail(label + ': one line with its wait: ' + JSON.stringify(warnLines));
      stream.req.destroy();
      row = await takeRecord(label);
      if (row !== '200 ' + WAITED_ROW + ' stream') fail(label + ': its record names ' + row);
      assertNoneWaiting(label);
    } finally {
      onRetryTimer = waitForReal;
      await closeRaw(again);
      http.globalAgent.destroy();
    }
  });

  // What a request really did decides the row its time is judged under
  // (docs/response-time-rule.md, item 3). The maximum of the row of the wait
  // follows from the default of the window and the maximum of an answer of this
  // upstream, which is the one of its row of forwarded requests.
  add('a request that waited for the wallet upstream has a row of its own', async () => {
    const { FORWARDED_WALLET, WAITED_WALLET } = requestTimeJs;
    if (FORWARDED_WALLET !== FORWARDED_ROW || WAITED_WALLET !== WAITED_ROW) {
      fail('the rows of a forward to the wallet upstream are ' + FORWARDED_ROW + ' and ' + WAITED_ROW + ': ' + FORWARDED_WALLET + ', ' + WAITED_WALLET);
    }
    const { DEFAULT_BACKEND_RETRY_WINDOW_MS } = dist('config/config.js');
    const { FILE, readRows } = require('../scripts/response-times/update');
    const rows = readRows(FILE);
    const answer = Number(rows.get(FORWARDED_ROW)?.max);
    const wait = DEFAULT_BACKEND_RETRY_WINDOW_MS + answer;
    if (rows.get(WAITED_ROW)?.max !== String(wait)) {
      fail(
        'the row ' + WAITED_ROW + ' of docs/response-times.csv must have the maximum of the default window and the maximum of ' +
          FORWARDED_ROW + ', ' + wait + ' ms (node scripts/response-times/update.js --max): ' + rows.get(WAITED_ROW)?.max,
      );
    }
    if (!rows.get(WAITED_ROW).reason.trim()) fail('the row ' + WAITED_ROW + ' must name the reason of its maximum');
  });

  if (process.argv[2] === '--cases') {
    process.stdout.write(cases.map(([name]) => name).join('\n') + '\n');
    process.exit(0);
  }
  const only = process.env.WALLET_RETRY_CASE;
  const chosen = cases.filter(([name]) => only === undefined || name === only);
  if (chosen.length === 0) fail('no case named ' + only);
  for (const [, run] of chosen) {
    // Every case starts without a connection kept from the one before it.
    http.globalAgent.destroy();
    clearCase();
    await run();
  }

  await close(server);
  await app.close();

  process.stdout.write('ok wallet_wait\n');
  process.exit(0);
}

main().catch((err) => fail(err && err.stack ? err.stack : String(err)));
