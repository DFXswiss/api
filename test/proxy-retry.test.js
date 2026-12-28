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

async function waitFor(check, ms) {
  const t0 = Date.now();
  while (!check()) {
    if (Date.now() - t0 > ms) return false;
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
    const t0 = Date.now();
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
            ms: Date.now() - t0,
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
    if (opts.port === backendPort) attemptTimes.push(Date.now());
    return httpRequest.call(this, opts, ...rest);
  };
  const { app, config, server, proxy } = await loadFrontApi();
  if (config.backendRetryWindowMs !== RETRY_WINDOW_MS) fail('BACKEND_RETRY_WINDOW_MS env');
  const delays = [0, 1, 2, 3, 4, 5, 10].map(retryDelayMs);
  if (JSON.stringify(delays) !== JSON.stringify([100, 200, 400, 800, 1000, 1000, 1000])) {
    fail('retry backoff must be 100, 200, 400, 800 ms, then 1000 ms steps: ' + JSON.stringify(delays));
  }
  const port = await listen(server, 0);

  // Client cancels while the upstream is still working: no proxy error line.
  let upstreamClosed = false;
  const hanging = http.createServer((req, res) => {
    res.on('close', () => {
      upstreamClosed = true;
    });
  });
  await listen(hanging, backendPort);
  clearErrors();
  await sendAndLeave(port, new Promise((resolve) => hanging.once('request', resolve)));
  await sleep(150);
  if (!upstreamClosed) fail('client cancel must close the upstream request');
  if (errorLines.length !== 0) fail('client cancel must not log: ' + JSON.stringify(errorLines));
  await close(hanging);

  // Upstream fails while the client is connected: line and response unchanged,
  // and a failure other than a refused connection is not retried.
  const breaking = http.createServer((req) => req.socket.destroy());
  await listen(breaking, backendPort);
  clearErrors();
  attemptTimes.length = 0;
  let got = await send(port, 'GET');
  assertUnavailable(got, 'upstream error with client connected');
  if (errorLines.length !== 1 || !/^proxy error GET \/v1\/other reused=false retry=false after=\d+ms socket hang up$/.test(errorLines[0])) {
    fail('upstream error with client connected must log one proxy error line: ' + JSON.stringify(errorLines));
  }
  assertAttempts(attemptTimes, 1, 'upstream error with client connected');
  await close(breaking);

  // Refused, then accepted inside the window: the client gets the backend
  // answer. It comes after 300 ms, so the 100 ms budget does not cut forwards.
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
    const pending = send(port, method, headers);
    await sleep(300);
    await listen(late, backendPort);
    got = await pending;
    await close(late);
    if (got.status !== 200 || got.headers['x-backend'] !== 'late') fail(label + ': status ' + got.status);
    if (method !== 'HEAD' && got.body !== '{"late":true}') fail(label + ': body ' + got.body);
    if (got.ms < 300) fail(label + ': answered before the backend was back');
    if (errorLines.length !== 0) fail(label + ': must not log: ' + JSON.stringify(errorLines));
  }

  // Refused for the whole window: the unchanged 503 and line, once. The
  // attempts follow the backoff, the last one capped to the end of the window.
  // A timer may fire a moment early; the second round makes each one do so.
  const setTimer = global.setTimeout;
  for (const earlyMs of [0, 20]) {
    const label = 'refused for the whole window, timers ' + earlyMs + 'ms early';
    clearErrors();
    attemptTimes.length = 0;
    // The delays the forward asks for are recorded, so the backoff and the cap
    // at the window end are checked by the requested timers, not by elapsed time.
    const requested = [];
    global.setTimeout = (run, ms, ...args) => {
      if (new Error().stack.includes('backend-forward')) requested.push(ms);
      return setTimer(run, ms > 50 ? ms - earlyMs : ms, ...args);
    };
    got = await send(port, 'GET');
    global.setTimeout = setTimer;
    assertUnavailable(got, label);
    // Lower bounds only: a test never fails because the run was slow.
    if (got.ms < RETRY_WINDOW_MS - earlyMs - 10) {
      fail(label + ': answered after ' + got.ms + 'ms');
    }
    assertOneRefusedLine(label);
    // Lower bounds only: no attempt comes before its backoff, and the last one
    // not before the end of the window.
    const gaps = attemptTimes.slice(1).map((t, i) => t - attemptTimes[i]);
    const lastAttemptMs = attemptTimes[attemptTimes.length - 1] - attemptTimes[0];
    if (
      gaps.length !== requested.length ||
      gaps.slice(0, -1).some((gap, i) => gap < retryDelayMs(i) - earlyMs - 5) ||
      lastAttemptMs < RETRY_WINDOW_MS - earlyMs - 10
    ) {
      fail(label + ': attempt gaps must follow the backoff up to the window end, got ' + JSON.stringify(gaps));
    }
    // Every delay but the last is the backoff; the last one is cut to the end of
    // the window and so lies below its backoff. This holds however slow the run is.
    const last = requested.length - 1;
    if (
      requested.length < 1 ||
      requested.slice(0, last).some((ms, i) => ms !== retryDelayMs(i)) ||
      !(requested[last] > 0 && requested[last] < retryDelayMs(last))
    ) {
      fail(label + ': requested delays must follow the backoff with the last one capped at the window end, got ' + JSON.stringify(requested));
    }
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
    got = await send(port, method, headers, body);
    assertUnavailable(got, label);
    assertOneRefusedLine(label);
    assertAttempts(attemptTimes, 1, label);
  }

  // Client leaves during the retry window: retries stop, no line.
  clearErrors();
  attemptTimes.length = 0;
  // The client leaves once the request was retried, however long that takes.
  await sendAndLeave(port, waitFor(() => attemptTimes.length >= 2, 5000));
  const attemptsWhenLeft = attemptTimes.length;
  const reached = [];
  const after = http.createServer((req, res) => {
    reached.push(req.method);
    res.end();
  });
  await listen(after, backendPort);
  await sleep(RETRY_WINDOW_MS);
  await close(after);
  if (attemptsWhenLeft < 2) fail('client leaving: the request must have been retried before it left');
  if (attemptTimes.length !== attemptsWhenLeft || reached.length !== 0) fail('retries must stop when the client leaves');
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
    // The pending retry is held (its timer gets a delay far beyond the case),
    // and the case checks that the client-gone event clears that timer: no
    // part of it depends on how fast the run is.
    const setTimer = global.setTimeout;
    const clearTimer = global.clearTimeout;
    let retryHandle = null;
    const cleared = new Set();
    global.setTimeout = (run, ms, ...args) => {
      if (!new Error().stack.includes('backend-forward')) return setTimer(run, ms, ...args);
      retryHandle = setTimer(run, 600000, ...args);
      retryHandle.unref();
      return retryHandle;
    };
    global.clearTimeout = (handle) => {
      cleared.add(handle);
      return clearTimer(handle);
    };
    const { req, res } = fakeExchange();
    let retryCleared;
    try {
      proxy(req, res);
      if (!(await waitFor(() => retryHandle !== null, 5000))) fail(label + ': no retry pending');
      emit(req, res);
      retryCleared = await waitFor(() => cleared.has(retryHandle), 5000);
    } finally {
      global.setTimeout = setTimer;
      global.clearTimeout = clearTimer;
      if (retryHandle !== null) clearTimer(retryHandle);
    }
    if (!retryCleared) fail(label + ': the client-gone event must clear the pending retry');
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
  await sleep(300);
  if (errorLines.length !== 1 || !errorLines[0].startsWith('proxy error')) {
    fail('a response closed after it ended is no client cancel: ' + JSON.stringify(errorLines));
  }

  // The response can no longer be written: no retry, the unchanged line.
  clearErrors();
  attemptTimes.length = 0;
  const blocked = fakeExchange();
  proxy(blocked.req, blocked.res);
  blocked.res.headersSent = true;
  await sleep(300);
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
  await new Promise((resolve) => wallet.once('request', resolve));
  walletReq.destroy();
  await sleep(150);
  if (!walletReached) fail('wallet request must reach the wallet upstream');
  if (errorLines.length !== 0) fail('wallet client cancel must not log: ' + JSON.stringify(errorLines));
  delete process.env.WALLET_API_URL;
  await close(wallet);

  await close(server);
  await app.close();

  const defaults = child(
    `process.env.BACKEND_URL='http://127.0.0.1:9';
delete process.env.BACKEND_RETRY_WINDOW_MS;
support.loadFrontApi().then((s)=>process.exit(s.config.backendRetryWindowMs === 6000 ? 0 : 2));`,
    10000,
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
    10000,
  );
  if (zeroWindow.status !== 0) fail('zero window run: ' + (zeroWindow.stderr || zeroWindow.status));
  const zero = JSON.parse(zeroWindow.stdout);
  if (zero.status !== 503 || zero.body !== UNAVAILABLE_BODY) fail('zero window must answer the unchanged 503: ' + zeroWindow.stdout);
  if (zero.attempts !== 1) fail('zero window must make exactly one attempt, made ' + zero.attempts);
  if (zero.lines.length !== 1 || !/^proxy error GET \/v1\/other reused=false retry=false after=0ms connect ECONNREFUSED /.test(zero.lines[0])) {
    fail('zero window must log one refused proxy error line: ' + JSON.stringify(zero.lines));
  }

  // A pending retry does not keep the process alive: with a long window and
  // nothing else running, the process ends on its own after it was retried.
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
  setTimeout(()=>{},500);
});`,
    5000,
  );
  if (unref.status !== 0) fail('a pending retry must not keep the process alive: ' + (unref.stderr || unref.signal || unref.status));
  const unrefRun = JSON.parse(unref.stdout);
  if (unrefRun.attempts < 3) fail('unref run: the forward must have been retried, made ' + unrefRun.attempts);

  process.stdout.write('ok proxy_cancel_retry\n');
  process.exit(0);
}

main().catch((err) => fail(err && err.stack ? err.stack : String(err)));
