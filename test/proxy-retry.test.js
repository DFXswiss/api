'use strict';

// proxy_cancel_retry: a forwarded request whose client goes away is not logged
// as a proxy error, and a GET/HEAD/OPTIONS without a body is retried while the
// upstream HTTP backend refuses connections, up to BACKEND_RETRY_WINDOW_MS.
// Runs against the compiled application in dist/ (npm run build). Only local
// sockets are used.

const http = require('http');
const net = require('net');
const { EventEmitter } = require('events');
const { Readable } = require('stream');
const { spawnSync } = require('child_process');

const { loadFrontApi, dist } = require('./support/front-api');
const { retryDelayMs } = dist('forward/backend-forward.service.js');

const supportJs = require.resolve('./support/front-api');
const RETRY_WINDOW_MS = 1200;
const UNAVAILABLE_BODY = JSON.stringify({ statusCode: 503, message: 'backend-api unavailable', retryAfter: 30 });

function fail(msg) {
  process.stderr.write('FAIL: proxy_cancel_retry: ' + msg + '\n');
  process.exit(1);
}

// Every logged line but the record each request leaves (request_time).
const errorLines = [];
console.error = (...args) => {
  const line = args.join(' ');
  if (!line.startsWith('response-time ')) errorLines.push(line);
};

function clearErrors() {
  errorLines.length = 0;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Waits for an event and gives up only after WATCHDOG_MS: a watchdog that names
// an event that never arrives replaces a hang of the job, never a time bound.
// It reads performance.now(), because main() takes over Date.now.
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
    srv.closeAllConnections();
  });
}

async function freePort() {
  const srv = net.createServer();
  const port = await listen(srv, 0);
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

function send(port, method, headers, body) {
  return new Promise((resolve, reject) => {
    const t0 = performance.now();
    const req = http.request(
      { hostname: '127.0.0.1', port, path: '/v1/other', method, headers: headers ?? {}, agent: false },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
            ms: performance.now() - t0,
          });
        });
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

function sendAndLeave(port, leaveWhen) {
  const req = http.request({ hostname: '127.0.0.1', port, path: '/v1/other', method: 'GET', agent: false });
  req.on('error', () => {});
  req.on('response', () => fail('a client that left must not get a response'));
  req.end();
  return leaveWhen.then(() => req.destroy());
}

// A request and a response that are not sockets, so a test decides when the
// client goes away or the response stops being writable.
function fakeExchange() {
  const req = new Readable({
    read() {
      this.push(null);
    },
  });
  req.method = 'GET';
  req.url = '/v1/other';
  req.headers = {};
  const res = new EventEmitter();
  res.headersSent = false;
  res.writableEnded = false;
  res.destroyed = false;
  res.writeHead = () => fail('this response must not be written');
  return { req, res };
}

function assertUnavailable(got, label) {
  if (got.status !== 503) fail(label + ': status ' + got.status);
  if (got.body !== UNAVAILABLE_BODY) fail(label + ': body ' + got.body);
  if (got.headers['retry-after'] !== '30') fail(label + ': retry-after');
  if (got.headers['content-type'] !== 'application/json') fail(label + ': content-type');
  if (got.headers['access-control-allow-origin'] !== '*') fail(label + ': access-control-allow-origin');
}

// A proxy error line names method, area route, connection state and time
// before the error message: `proxy error GET /v1/other reused=false retry=true after=1200ms connect ECONNREFUSED ...`.
const REFUSED_LINE = /^proxy error [A-Z]+ \/v1\/other reused=false retry=(true|false) after=\d+ms connect ECONNREFUSED /;

function assertOneRefusedLine(label) {
  if (errorLines.length !== 1 || !REFUSED_LINE.test(errorLines[0])) {
    fail(label + ': expected one refused proxy error line, got ' + JSON.stringify(errorLines));
  }
}

function assertAttempts(attemptTimes, n, label) {
  if (attemptTimes.length !== n) fail(label + ': expected ' + n + ' forward attempt(s), made ' + attemptTimes.length);
}

// Runs `script` in a child process with the compiled application loaded from
// test/support/front-api.js as `support`.
function child(script, timeout) {
  return spawnSync(process.execPath, ['-e', `const support=require(${JSON.stringify(supportJs)});\n${script}`], {
    encoding: 'utf8',
    timeout,
  });
}

async function main() {
  const backendPort = await freePort();
  process.env.BACKEND_URL = 'http://127.0.0.1:' + backendPort;
  process.env.BACKEND_RETRY_WINDOW_MS = String(RETRY_WINDOW_MS);
  delete process.env.SQL_HOST;
  delete process.env.WALLET_API_URL;
  const attemptTimes = [];
  const httpRequest = http.request;
  http.request = function request(opts, ...rest) {
    if (opts.port === backendPort) attemptTimes.push(performance.now());
    return httpRequest.call(this, opts, ...rest);
  };
  const { app, config, server, proxy } = await loadFrontApi();
  if (config.backendRetryWindowMs !== RETRY_WINDOW_MS) fail('BACKEND_RETRY_WINDOW_MS env');
  const delays = [0, 1, 2, 3, 4, 5, 10].map(retryDelayMs);
  if (JSON.stringify(delays) !== JSON.stringify([100, 200, 400, 800, 1000, 1000, 1000])) {
    fail('retry backoff must be 100, 200, 400, 800 ms, then 1000 ms steps: ' + JSON.stringify(delays));
  }
  const port = await listen(server, 0);

  // The forward reads its retry window from Date.now and waits for a retry in
  // setTimeout. The test owns both: the clock stands still unless a case moves
  // it, so no case misses the window because the run is slow, and a case decides
  // what happens to a retry timer. Every other timer is the real one.
  let now = Date.now();
  Date.now = () => now;
  const setTimer = global.setTimeout;
  const clearTimer = global.clearTimeout;
  const waitForReal = (run, ms) => setTimer(run, ms);
  // For a case without a retry: on the standing clock a wrong one would go on
  // forever, so the first one ends the case by name.
  const failOnRetry = (label) => () => fail(label + ': must not be retried');
  let onRetryTimer = waitForReal;
  global.setTimeout = (run, ms, ...args) =>
    new Error().stack.includes('backend-forward') ? onRetryTimer(run, ms) : setTimer(run, ms, ...args);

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

  // Client cancels while the upstream is still working: no proxy error line.
  let isUpstreamReached = false;
  let upstreamClosed = false;
  const hanging = http.createServer((req, res) => {
    isUpstreamReached = true;
    res.on('close', () => {
      upstreamClosed = true;
    });
  });
  await listen(hanging, backendPort);
  clearErrors();
  await sendAndLeave(port, waitFor(() => isUpstreamReached));
  if (!isUpstreamReached) fail('client cancel: the request must have reached the upstream');
  if (!(await waitFor(() => upstreamClosed))) fail('client cancel must close the upstream request');
  // A line would follow the close at once; the pause lets it show.
  await sleep(150);
  if (errorLines.length !== 0) fail('client cancel must not log: ' + JSON.stringify(errorLines));
  await close(hanging);

  // Upstream fails while the client is connected: line and response unchanged,
  // and a failure other than a refused connection is not retried.
  const breaking = http.createServer((req) => req.socket.destroy());
  await listen(breaking, backendPort);
  clearErrors();
  attemptTimes.length = 0;
  onRetryTimer = failOnRetry('upstream error with client connected');
  let got = await send(port, 'GET');
  onRetryTimer = waitForReal;
  assertUnavailable(got, 'upstream error with client connected');
  if (errorLines.length !== 1 || !/^proxy error GET \/v1\/other reused=false retry=false after=\d+ms socket hang up$/.test(errorLines[0])) {
    fail('upstream error with client connected must log one proxy error line: ' + JSON.stringify(errorLines));
  }
  assertAttempts(attemptTimes, 1, 'upstream error with client connected');
  await close(breaking);

  // Refused, then accepted inside the window: the client gets the backend
  // answer. It comes after 700 ms, so the default maximum of a listed route does
  // not cut forwards.
  // The clock moves by what each retry waited, and the backend comes back while
  // the third retry is due, so it is inside the window however long the run takes.
  const retried = [
    ['GET', {}],
    ['HEAD', {}],
    ['OPTIONS', {}],
    ['GET', { 'content-length': '0' }],
  ];
  for (const [method, headers] of retried) {
    const label = method + ' ' + JSON.stringify(headers) + ' refused then accepted';
    clearErrors();
    const late = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'x-backend': 'late' });
      res.end(method === 'HEAD' ? undefined : '{"late":true}');
    });
    attemptTimes.length = 0;
    let retries = 0;
    onRetryTimer = (retry, ms) => {
      retries += 1;
      const isBack = retries === 3;
      return setTimer(async () => {
        if (isBack) await listen(late, backendPort);
        now += ms;
        retry();
      }, ms);
    };
    got = await send(port, method, headers);
    onRetryTimer = waitForReal;
    assertAttempts(attemptTimes, 4, label);
    await close(late);
    if (got.status !== 200 || got.headers['x-backend'] !== 'late') fail(label + ': status ' + got.status);
    if (method !== 'HEAD' && got.body !== '{"late":true}') fail(label + ': body ' + got.body);
    if (got.ms < 690) fail(label + ': answered before the backend was back');
    if (errorLines.length !== 0) fail(label + ': must not log: ' + JSON.stringify(errorLines));
  }

  // Refused for the whole window: the unchanged 503 and line, once. The
  // attempts follow the backoff, the last one capped to the end of the window.
  // A timer may fire a moment early; the second round makes each one do so.
  // The clock moves by exactly the time each retry waited, so the delays the
  // forward asks for are the same however slow the run is.
  for (const earlyMs of [0, 20]) {
    const label = 'refused for the whole window, timers ' + earlyMs + 'ms early';
    clearErrors();
    attemptTimes.length = 0;
    const requested = [];
    onRetryTimer = (retry, ms) => {
      requested.push(ms);
      // One wait more than the backoff and the window end allow would go on
      // forever on this clock, so it ends the case by name.
      if (requested.length > 4) fail(label + ': the retries must end with the window, requested ' + JSON.stringify(requested));
      return setTimer(() => {
        now += ms - earlyMs;
        retry();
      }, ms - earlyMs);
    };
    got = await send(port, 'GET');
    onRetryTimer = waitForReal;
    assertUnavailable(got, label);
    assertOneRefusedLine(label);
    // Every delay but the last is the backoff; the last one is cut to the end
    // of the window.
    const backoff = [0, 1, 2].map(retryDelayMs);
    const waitedMs = backoff.reduce((sum, ms) => sum + ms - earlyMs, 0);
    const expected = [...backoff, RETRY_WINDOW_MS - waitedMs];
    if (JSON.stringify(requested) !== JSON.stringify(expected)) {
      fail(label + ': requested delays must be ' + JSON.stringify(expected) + ', got ' + JSON.stringify(requested));
    }
    assertAttempts(attemptTimes, expected.length + 1, label);
    // Lower bounds only: a test never fails because the run was slow. No attempt
    // comes before its delay, and the answer not before the end of the window.
    const gaps = attemptTimes.slice(1).map((t, i) => t - attemptTimes[i]);
    if (gaps.some((gap, i) => gap < expected[i] - earlyMs - 5)) {
      fail(label + ': no attempt may come before its delay, got ' + JSON.stringify(gaps));
    }
    if (got.ms < RETRY_WINDOW_MS - earlyMs - 10) fail(label + ': answered after ' + got.ms + 'ms');
  }

  // Other methods and requests with a body: immediate 503, no retry.
  const immediate = [
    ['POST', { 'content-type': 'application/json' }, '{}'],
    ['PUT', { 'content-type': 'application/json' }, '{}'],
    ['PATCH', { 'content-type': 'application/json' }, '{}'],
    ['POST', { 'content-length': '0' }, undefined],
    ['PUT', { 'content-length': '0' }, undefined],
    ['DELETE', {}, undefined],
    ['GET', { 'content-length': '3' }, 'abc'],
    ['GET', { 'transfer-encoding': 'chunked' }, 'abc'],
  ];
  for (const [method, headers, body] of immediate) {
    const label = method + ' ' + JSON.stringify(headers) + ' refused';
    clearErrors();
    attemptTimes.length = 0;
    onRetryTimer = failOnRetry(label);
    got = await send(port, method, headers, body);
    onRetryTimer = waitForReal;
    assertUnavailable(got, label);
    assertOneRefusedLine(label);
    assertAttempts(attemptTimes, 1, label);
  }

  // Client leaves during the retry window: retries stop, no line. The client
  // leaves after one retry, while the next one is pending.
  clearErrors();
  attemptTimes.length = 0;
  await withHeldRetry(1, async (held) => {
    await sendAndLeave(port, waitFor(() => held.timer !== null));
    if (held.timer === null) fail('client leaving: the request must have been retried before it left');
    if (!(await waitFor(() => held.isCleared))) fail('client leaving must clear the pending retry');
    const reached = [];
    const after = http.createServer((req, res) => {
      reached.push(req.method);
      res.end();
    });
    await listen(after, backendPort);
    await sleep(150);
    await close(after);
    if (attemptTimes.length !== 2 || reached.length !== 0) fail('retries must stop when the client leaves');
  });
  if (errorLines.length !== 0) fail('client leaving during retries must not log: ' + JSON.stringify(errorLines));

  // Each client-gone event alone (a response closed before it ended, or an
  // aborted request) stops a pending retry, without a line.
  for (const [event, emit] of [
    ['close', (q, r) => r.emit('close')],
    ['aborted', (q) => q.emit('aborted')],
  ]) {
    const label = 'client gone (' + event + ') with a retry pending';
    clearErrors();
    attemptTimes.length = 0;
    await withHeldRetry(0, async (held) => {
      const { req, res } = fakeExchange();
      proxy(req, res);
      if (!(await waitFor(() => held.timer !== null))) fail(label + ': no retry pending');
      emit(req, res);
      if (!(await waitFor(() => held.isCleared))) fail(label + ': the client-gone event must clear the pending retry');
    });
    assertAttempts(attemptTimes, 1, label);
    if (errorLines.length !== 0) fail(label + ': must not log: ' + JSON.stringify(errorLines));
  }

  // A response that closes after it ended is no client cancel: the failure of
  // its upstream request is still logged.
  clearErrors();
  const ended = fakeExchange();
  proxy(ended.req, ended.res);
  ended.res.writableEnded = true;
  ended.res.emit('close');
  // The line may take as long as it needs; the pause lets a second one show.
  await waitFor(() => errorLines.length > 0);
  await sleep(150);
  if (errorLines.length !== 1 || !errorLines[0].startsWith('proxy error')) {
    fail('a response closed after it ended is no client cancel: ' + JSON.stringify(errorLines));
  }

  // The response can no longer be written: no retry, the unchanged line.
  clearErrors();
  attemptTimes.length = 0;
  const blocked = fakeExchange();
  proxy(blocked.req, blocked.res);
  blocked.res.headersSent = true;
  await waitFor(() => errorLines.length > 0);
  await sleep(150);
  assertOneRefusedLine('response no longer writable');
  assertAttempts(attemptTimes, 1, 'response no longer writable');

  // Wallet routes: a client cancel logs nothing.
  let walletReached = false;
  const wallet = http.createServer(() => {
    walletReached = true;
  });
  const walletPort = await listen(wallet, 0);
  process.env.WALLET_API_URL = 'http://127.0.0.1:' + walletPort;
  clearErrors();
  const walletReq = http.request({ hostname: '127.0.0.1', port, path: '/v1/wallet/health', method: 'GET', agent: false });
  walletReq.on('error', () => {});
  walletReq.end();
  if (!(await waitFor(() => walletReached))) fail('wallet request must reach the wallet upstream');
  walletReq.destroy();
  await sleep(150);
  if (errorLines.length !== 0) fail('wallet client cancel must not log: ' + JSON.stringify(errorLines));
  delete process.env.WALLET_API_URL;
  await close(wallet);

  await close(server);
  await app.close();

  const defaults = child(
    `process.env.BACKEND_URL='http://127.0.0.1:9';
delete process.env.BACKEND_RETRY_WINDOW_MS;
support.loadFrontApi().then((s)=>process.exit(s.config.backendRetryWindowMs === 6000 ? 0 : 2));`,
    30000,
  );
  if (defaults.status !== 0) fail('BACKEND_RETRY_WINDOW_MS default must be 6000: ' + (defaults.stderr || defaults.status));

  // BACKEND_RETRY_WINDOW_MS=0 turns the retry off: one attempt, immediate
  // unchanged 503. The clock is frozen so the refusal arrives with no time
  // used of the window, as it can on a fast machine.
  const zeroBackendPort = await freePort();
  const zeroWindow = child(
    `process.env.BACKEND_URL='http://127.0.0.1:${zeroBackendPort}';
process.env.BACKEND_RETRY_WINDOW_MS='0';
delete process.env.SQL_HOST;
const http=require('http');
let attempts=0;
const httpRequest=http.request;
http.request=function request(opts,...rest){
  if(opts.port===${zeroBackendPort}) attempts+=1;
  return httpRequest.call(this,opts,...rest);
};
const lines=[];
console.error=(...args)=>{ const line=args.join(' '); if (!line.startsWith('response-time ')) lines.push(line); };
support.loadFrontApi().then((s)=>s.server.listen(0,'127.0.0.1',()=>{
  const frozen=Date.now();
  Date.now=()=>frozen;
  http.get({hostname:'127.0.0.1',port:s.server.address().port,path:'/v1/other',agent:false},(res)=>{
    const chunks=[];
    res.on('data',(c)=>chunks.push(c));
    res.on('end',()=>{
      setTimeout(()=>{
        process.stdout.write(JSON.stringify({status:res.statusCode,body:Buffer.concat(chunks).toString('utf8'),lines,attempts}));
        process.exit(0);
      },300);
    });
  }).on('error',()=>process.exit(3));
}));`,
    30000,
  );
  if (zeroWindow.status !== 0) fail('zero window run: ' + (zeroWindow.stderr || zeroWindow.status));
  const zero = JSON.parse(zeroWindow.stdout);
  if (zero.status !== 503 || zero.body !== UNAVAILABLE_BODY) fail('zero window must answer the unchanged 503: ' + zeroWindow.stdout);
  if (zero.attempts !== 1) fail('zero window must make exactly one attempt, made ' + zero.attempts);
  if (zero.lines.length !== 1 || !/^proxy error GET \/v1\/other reused=false retry=false after=0ms connect ECONNREFUSED /.test(zero.lines[0])) {
    fail('zero window must log one refused proxy error line: ' + JSON.stringify(zero.lines));
  }

  // A pending retry does not keep the process alive: with a long window and
  // nothing else running, the process ends on its own after it was retried. The
  // child holds itself open until the third attempt; a retry that kept it alive
  // would do so for the 60 s of the window, twice the watchdog.
  const unrefBackendPort = await freePort();
  const unref = child(
    `process.env.BACKEND_URL='http://127.0.0.1:${unrefBackendPort}';
process.env.BACKEND_RETRY_WINDOW_MS='60000';
delete process.env.SQL_HOST;
const http=require('http');
const { EventEmitter } = require('events');
const { Readable } = require('stream');
let attempts=0;
const httpRequest=http.request;
http.request=function request(opts,...rest){
  if(opts.port===${unrefBackendPort}) attempts+=1;
  return httpRequest.call(this,opts,...rest);
};
console.error=()=>{};
process.on('exit',()=>process.stdout.write(JSON.stringify({attempts})));
support.loadFrontApi().then(async (s)=>{
  await s.app.close();
  const req=new Readable({read(){this.push(null);}});
  req.method='GET';
  req.url='/v1/other';
  req.headers={};
  const res=new EventEmitter();
  res.headersSent=false;
  res.writableEnded=false;
  res.destroyed=false;
  s.proxy(req,res);
  const hold=setInterval(()=>{ if(attempts>=3) clearInterval(hold); },10);
});`,
    30000,
  );
  if (unref.status !== 0) fail('three attempts must be made and a pending retry must not keep the process alive: ' + (unref.stderr || unref.signal || unref.status));
  const unrefRun = JSON.parse(unref.stdout);
  if (unrefRun.attempts < 3) fail('unref run: the forward must have been retried, made ' + unrefRun.attempts);

  process.stdout.write('ok proxy_cancel_retry\n');
  process.exit(0);
}

main().catch((err) => fail(err && err.stack ? err.stack : String(err)));
