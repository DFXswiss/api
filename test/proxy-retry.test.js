'use strict';

// proxy_cancel_retry: a forwarded request whose client goes away is not logged
// as a proxy error, and a GET/HEAD/OPTIONS without a body that gets no first
// answer byte because the connection to the upstream HTTP backend fails is
// asked again, whatever the connection failure is, up to
// BACKEND_RETRY_WINDOW_MS. An answer of the backend, a request with a body and
// an answer that began are never asked again; a client that goes away ends the
// wait, and at most BACKEND_RETRY_MAX_WAITING requests wait at the same time.
// A request that must not run twice (src/forward/never-repeated.ts) is sent
// again only while its connection was never made.
// Runs against the compiled application in dist/ (npm run build). Only local
// sockets are used.
//
//   node test/proxy-retry.test.js            every case
//   node test/proxy-retry.test.js --cases    the names of the cases
//   PROXY_RETRY_CASE='<name>' node test/proxy-retry.test.js   one case

const http = require('http');
const net = require('net');
const { EventEmitter } = require('events');
const { Readable } = require('stream');
const { spawnSync } = require('child_process');

const { loadFrontApi, dist } = require('./support/front-api');
const forwardJs = dist('forward/backend-forward.service.js');
const { retryDelayMs } = forwardJs;
// Loaded by its case: the file is part of the change that brought the list.
const neverRepeatedJs = () => dist('forward/never-repeated.js');

const supportJs = require.resolve('./support/front-api');
const RETRY_WINDOW_MS = 1200;
const UNAVAILABLE_BODY = JSON.stringify({ statusCode: 503, message: 'backend-api unavailable', retryAfter: 30 });

function fail(msg) {
  process.stderr.write('FAIL: proxy_cancel_retry: ' + msg + '\n');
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

function clearErrors() {
  errorLines.length = 0;
  warnLines.length = 0;
  recordLines.length = 0;
}

// The line a request logs when its wait for the backend ends, with the time it
// waited: `proxy warn: waited for the backend GET /v1/other 100ms`.
const WAITED_LINE = /^proxy warn: waited for the backend (?:GET|HEAD|OPTIONS) \/v1\/other (\d+)ms$/;
const RECORD_LINE = /^response-time \S+ (\d+\.\d{3})ms (\d{3}) (.+)$/;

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
    if (srv.closeAllConnections) srv.closeAllConnections();
  });
}

async function freePort() {
  const srv = net.createServer();
  const port = await listen(srv, 0);
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

function send(port, method, headers, body, path = '/v1/other') {
  return new Promise((resolve, reject) => {
    const t0 = performance.now();
    const req = http.request(
      { hostname: '127.0.0.1', port, path, method, headers: headers ?? {}, agent: false },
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

// A backend of raw sockets: `onRequest(socket, index)` gets every request head,
// `index` counting the requests of its connection from 0.
function rawBackend(onRequest) {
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
// The beginning of an answer: its status line and a part of a header.
const BEGUN_ANSWER = 'HTTP/1.1 200 OK\r\ncontent-type: appl';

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

function assertOneErrorLine(label, pattern) {
  if (errorLines.length !== 1 || !pattern.test(errorLines[0])) {
    fail(label + ': expected one proxy error line like ' + pattern + ', got ' + JSON.stringify(errorLines));
  }
}

// The one record the request of a case left since the last clearErrors: its
// status and the row it is judged under, and its time.
async function takeRecord(label) {
  if (!(await waitFor(() => recordLines.length > 0))) fail(label + ': the request left no record');
  // A second record would follow at once; the pause lets it show.
  await sleep(20);
  if (recordLines.length !== 1) fail(label + ': one request leaves one record, got ' + JSON.stringify(recordLines));
  const match = RECORD_LINE.exec(recordLines.pop());
  if (!match) fail(label + ': form of the record');
  return { ms: Number(match[1]), row: match[2] + ' ' + match[3] };
}

// How long the requests waited for the backend whose wait ended since the last
// clearErrors, as each logged it.
function waitedMs() {
  return warnLines.map((line) => WAITED_LINE.exec(line)).filter((match) => match !== null).map((match) => Number(match[1]));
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

// The connection failures before a first answer byte: a refused, reset or
// broken connection, a connect that timed out (of the system, or of Node's
// attempts over several addresses), a host or network that cannot be reached,
// and a name that does not resolve.
const CONNECTION_FAILURES = [
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
  'ERR_SOCKET_CONNECTION_TIMEOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
];
// No failure of the connection: the request could not be built or sent here, or
// the backend sent something that is no answer.
const OTHER_FAILURES = ['ERR_HTTP_INVALID_HEADER_VALUE', 'HPE_INVALID_CONSTANT', undefined];

async function main() {
  const backendPort = await freePort();
  process.env.BACKEND_URL = 'http://127.0.0.1:' + backendPort;
  process.env.BACKEND_RETRY_WINDOW_MS = String(RETRY_WINDOW_MS);
  delete process.env.SQL_HOST;
  delete process.env.WALLET_API_URL;
  const attemptTimes = [];
  // The failures of the next attempts, in their order: an attempt that finds an
  // entry here fails with it before it reached the backend.
  const failures = [];
  const httpRequest = http.request;
  http.request = function request(opts, ...rest) {
    if (opts.port !== backendPort) return httpRequest.call(this, opts, ...rest);
    attemptTimes.push(performance.now());
    if (failures.length === 0) return httpRequest.call(this, opts, ...rest);
    const { code } = failures.shift();
    const p = new http.ClientRequest({ hostname: '127.0.0.1', port: backendPort, agent: false });
    p.destroy(Object.assign(new Error('connection failed ' + code), code === undefined ? {} : { code }));
    return p;
  };
  const { app, config, server, proxy } = await loadFrontApi();
  const forward = app.get(forwardJs.BackendForwardService);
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
  // A retry that comes at once and moves the clock by the delay it asked for.
  const retryAtOnce = (retry, ms) =>
    setTimer(() => {
      now += ms;
      retry();
    }, 1);
  let onRetryTimer = waitForReal;
  global.setTimeout = (run, ms, ...args) =>
    new Error().stack.includes('backend-forward') ? onRetryTimer(run, ms) : setTimer(run, ms, ...args);

  // Nobody waits for the backend between two cases.
  function assertNoneWaiting(label) {
    if (forward.waiting !== 0) fail(label + ': no request may be left waiting, counted ' + forward.waiting);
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

  // Client cancels while the upstream is still working: no proxy error line.
  add('client cancel while the upstream works', async () => {
    let isUpstreamReached = false;
    let upstreamClosed = false;
    const hanging = http.createServer((req, res) => {
      isUpstreamReached = true;
      res.on('close', () => {
        upstreamClosed = true;
      });
    });
    await listen(hanging, backendPort);
    await sendAndLeave(port, waitFor(() => isUpstreamReached));
    if (!isUpstreamReached) fail('client cancel: the request must have reached the upstream');
    if (!(await waitFor(() => upstreamClosed))) fail('client cancel must close the upstream request');
    // A line would follow the close at once; the pause lets it show.
    await sleep(150);
    if (errorLines.length !== 0) fail('client cancel must not log: ' + JSON.stringify(errorLines));
    await close(hanging);
  });

  // The upstream closes the connection after the request was written and before
  // any answer byte: a bodyless read is asked again like after a refused
  // connection, with the same backoff, and gets the unchanged 503 and one line
  // when the window ends.
  add('closed before an answer byte: asked again to the end of the window', async () => {
    const label = 'closed before an answer byte';
    const breaking = http.createServer((req) => req.socket.destroy());
    await listen(breaking, backendPort);
    const requested = [];
    onRetryTimer = (retry, ms) => {
      requested.push(ms);
      if (requested.length > 4) fail(label + ': the retries must end with the window, requested ' + JSON.stringify(requested));
      return retryAtOnce(retry, ms);
    };
    const got = await send(port, 'GET');
    onRetryTimer = waitForReal;
    assertUnavailable(got, label);
    const expected = [100, 200, 400, RETRY_WINDOW_MS - 700];
    if (JSON.stringify(requested) !== JSON.stringify(expected)) {
      fail(label + ': requested delays must be ' + JSON.stringify(expected) + ', got ' + JSON.stringify(requested));
    }
    assertAttempts(attemptTimes, expected.length + 1, label);
    assertOneErrorLine(label, /^proxy error GET \/v1\/other reused=false retry=true after=1200ms (socket hang up|read ECONNRESET)$/);
    assertNoneWaiting(label);
    await close(breaking);
  });

  // The same failure twice, then the backend answers inside the window: the
  // client gets the answer of the backend, and nothing is logged.
  add('closed before an answer byte, then answered', async () => {
    const label = 'closed before an answer byte, then answered';
    let requests = 0;
    const flaky = http.createServer((req, res) => {
      requests += 1;
      if (requests <= 2) {
        req.socket.destroy();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', 'x-backend': 'back' });
      res.end('{"back":true}');
    });
    await listen(flaky, backendPort);
    onRetryTimer = retryAtOnce;
    const got = await send(port, 'GET');
    onRetryTimer = waitForReal;
    await close(flaky);
    if (got.status !== 200 || got.headers['x-backend'] !== 'back' || got.body !== '{"back":true}') {
      fail(label + ': status ' + got.status + ' body ' + got.body);
    }
    assertAttempts(attemptTimes, 3, label);
    if (errorLines.length !== 0) fail(label + ': must not log: ' + JSON.stringify(errorLines));
    assertNoneWaiting(label);
  });

  // Refused, then accepted inside the window: the client gets the backend
  // answer. It comes after 700 ms, so the default maximum of a listed route does
  // not cut forwards.
  // The clock moves by what each retry waited, and the backend comes back while
  // the third retry is due, so it is inside the window however long the run takes.
  add('refused, then accepted', async () => {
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
      const got = await send(port, method, headers);
      onRetryTimer = waitForReal;
      assertAttempts(attemptTimes, 4, label);
      await close(late);
      if (got.status !== 200 || got.headers['x-backend'] !== 'late') fail(label + ': status ' + got.status);
      if (method !== 'HEAD' && got.body !== '{"late":true}') fail(label + ': body ' + got.body);
      if (got.ms < 690) fail(label + ': answered before the backend was back');
      if (errorLines.length !== 0) fail(label + ': must not log: ' + JSON.stringify(errorLines));
    }
  });

  // Refused for the whole window: the unchanged 503 and line, once. The
  // attempts follow the backoff, the last one capped to the end of the window.
  // A timer may fire a moment early; the second round makes each one do so.
  // The clock moves by exactly the time each retry waited, so the delays the
  // forward asks for are the same however slow the run is.
  add('refused for the whole window', async () => {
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
      const got = await send(port, 'GET');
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
  });

  // Every failure of the connection before a first answer byte is asked again,
  // not only a refused connection: two attempts fail with it, the third reaches
  // the backend.
  add('every connection failure is asked again', async () => {
    const { isConnectionFailure } = forwardJs;
    if (typeof isConnectionFailure !== 'function') fail('isConnectionFailure missing');
    for (const code of CONNECTION_FAILURES) {
      if (!isConnectionFailure({ code })) fail(code + ' must count as a connection failure');
    }
    for (const code of OTHER_FAILURES) {
      if (isConnectionFailure({ code })) fail(code + ' must not count as a connection failure');
    }
    const back = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'x-backend': 'back' });
      res.end(req.method === 'HEAD' ? undefined : '{"back":true}');
    });
    await listen(back, backendPort);
    for (const code of CONNECTION_FAILURES) {
      for (const method of ['GET', 'HEAD', 'OPTIONS']) {
        const label = method + ' after ' + code;
        clearErrors();
        attemptTimes.length = 0;
        failures.push({ code }, { code });
        onRetryTimer = retryAtOnce;
        const got = await send(port, method);
        onRetryTimer = waitForReal;
        if (got.status !== 200 || got.headers['x-backend'] !== 'back') fail(label + ': status ' + got.status + ' ' + got.body);
        if (method !== 'HEAD' && got.body !== '{"back":true}') fail(label + ': body ' + got.body);
        assertAttempts(attemptTimes, 3, label);
        if (errorLines.length !== 0) fail(label + ': must not log: ' + JSON.stringify(errorLines));
        assertNoneWaiting(label);
      }
    }
    await close(back);
  });

  // A failure that is none of the connection is not asked again: the request
  // could not be built or sent here, or the backend sent something that is no
  // answer.
  add('a failure that is none of the connection is not asked again', async () => {
    const back = http.createServer((req, res) => res.end('{}'));
    await listen(back, backendPort);
    for (const code of OTHER_FAILURES) {
      const label = 'GET after ' + code;
      clearErrors();
      attemptTimes.length = 0;
      failures.push({ code });
      onRetryTimer = failOnRetry(label);
      const got = await send(port, 'GET');
      onRetryTimer = waitForReal;
      assertUnavailable(got, label);
      assertAttempts(attemptTimes, 1, label);
      assertOneErrorLine(label, /^proxy error GET \/v1\/other reused=false retry=false after=0ms connection failed /);
    }
    await close(back);
  });

  // A reused keep-alive connection the backend closed is sent again at once on
  // a new connection; when that one is closed as well, the request goes on
  // inside the window until the backend answers.
  add('reused connection closed, then asked again in the window', async () => {
    const label = 'reused connection closed';
    let drops = 0;
    const stale = rawBackend((c, index) => {
      if (index > 0 || drops > 0) {
        if (index === 0) drops -= 1;
        c.destroy();
        return;
      }
      c.write(KEPT_ANSWER);
    });
    await listen(stale, backendPort);
    let got = await send(port, 'GET');
    if (got.status !== 200 || got.body !== '"ok"') fail(label + ': first answer ' + got.status);
    clearErrors();
    attemptTimes.length = 0;
    drops = 1;
    onRetryTimer = retryAtOnce;
    got = await send(port, 'GET');
    onRetryTimer = waitForReal;
    await closeRaw(stale);
    if (got.status !== 200 || got.body !== '"ok"') fail(label + ': status ' + got.status + ' ' + got.body);
    // The reused connection, the new one sent at once, and one retry.
    assertAttempts(attemptTimes, 3, label);
    // One line for the request sent again at once, one for the wait that followed.
    if (warnLines.length !== 2 || !warnLines[0].includes('reused connection closed, sent again GET /v1/other') || !WAITED_LINE.test(warnLines[1])) {
      fail(label + ': the request sent again at once must warn once, and its wait once: ' + JSON.stringify(warnLines));
    }
    if (errorLines.length !== 0) fail(label + ': must not log: ' + JSON.stringify(errorLines));
    assertNoneWaiting(label);
  });

  // After a first answer byte there is never a second request: not when the
  // answer breaks in its head, not on a reused connection, not in its body.
  add('an answer that began is not asked again', async () => {
    // A new connection: the beginning of the head, then the connection closes.
    let label = 'answer broken in its head';
    let requests = 0;
    const begun = rawBackend((c) => {
      requests += 1;
      c.write(BEGUN_ANSWER, () => c.destroy());
    });
    await listen(begun, backendPort);
    onRetryTimer = () => fail(label + ': must not be retried');
    let got = await send(port, 'GET');
    assertUnavailable(got, label);
    assertAttempts(attemptTimes, 1, label);
    if (requests !== 1) fail(label + ': the backend must get one request, got ' + requests);
    assertOneErrorLine(label, /^proxy error GET \/v1\/other reused=false retry=false after=0ms /);
    await closeRaw(begun);

    // A reused connection: its second answer begins and breaks. A request that
    // came again would get the whole answer of a new connection.
    label = 'answer broken in its head on a reused connection';
    requests = 0;
    const reused = rawBackend((c, index) => {
      requests += 1;
      if (index === 0) c.write(KEPT_ANSWER);
      else c.write(BEGUN_ANSWER, () => c.destroy());
    });
    await listen(reused, backendPort);
    got = await send(port, 'GET');
    if (got.status !== 200 || got.body !== '"ok"') fail(label + ': first answer ' + got.status);
    clearErrors();
    attemptTimes.length = 0;
    got = await send(port, 'GET');
    assertUnavailable(got, label);
    assertAttempts(attemptTimes, 1, label);
    if (requests !== 2) fail(label + ': the backend must get no further request, got ' + requests);
    if (warnLines.length !== 0) fail(label + ': must not be sent again: ' + JSON.stringify(warnLines));
    assertOneErrorLine(label, /^proxy error GET \/v1\/other reused=true retry=false after=0ms /);
    await closeRaw(reused);

    // The whole head and a part of the body, then the connection closes.
    label = 'answer broken in its body';
    clearErrors();
    attemptTimes.length = 0;
    requests = 0;
    const partial = http.createServer((req, res) => {
      requests += 1;
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': 64 });
      res.write('{"partial":');
      setTimeout(() => res.socket.destroy(), 20);
    });
    await listen(partial, backendPort);
    got = await send(port, 'GET');
    onRetryTimer = waitForReal;
    assertUnavailable(got, label);
    assertAttempts(attemptTimes, 1, label);
    if (requests !== 1) fail(label + ': the backend must get one request, got ' + requests);
    assertOneErrorLine(label, /^proxy error GET \/v1\/other upstream closed before the end of its answer$/);
    await close(partial);
    assertNoneWaiting(label);
  });

  // An answer of the backend itself, also a 5xx, is passed on and never asked
  // again.
  add('an answer of the backend is passed on, also a 5xx', async () => {
    let requests = 0;
    let status = 500;
    const failing = http.createServer((req, res) => {
      requests += 1;
      res.writeHead(status, { 'content-type': 'application/json', 'x-backend': 'own' });
      res.end(JSON.stringify({ statusCode: status, message: 'own answer' }));
    });
    await listen(failing, backendPort);
    for (status of [500, 502, 503, 504]) {
      const label = 'backend answer ' + status;
      attemptTimes.length = 0;
      requests = 0;
      onRetryTimer = failOnRetry(label);
      const got = await send(port, 'GET');
      onRetryTimer = waitForReal;
      if (got.status !== status || got.headers['x-backend'] !== 'own') fail(label + ': status ' + got.status);
      if (got.body !== JSON.stringify({ statusCode: status, message: 'own answer' })) fail(label + ': body ' + got.body);
      assertAttempts(attemptTimes, 1, label);
      if (requests !== 1) fail(label + ': the backend must get one request, got ' + requests);
    }
    if (errorLines.length !== 0) fail('backend answers must not log: ' + JSON.stringify(errorLines));
    await close(failing);
  });

  // Other methods and requests with a body: immediate 503, no retry, whether
  // the connection is refused or closed after the request was written.
  add('a request with a body is not asked again', async () => {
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
      const got = await send(port, method, headers, body);
      onRetryTimer = waitForReal;
      assertUnavailable(got, label);
      assertOneRefusedLine(label);
      assertAttempts(attemptTimes, 1, label);
    }
    let requests = 0;
    const breaking = http.createServer((req) => {
      requests += 1;
      req.socket.destroy();
    });
    await listen(breaking, backendPort);
    for (const [method, headers, body] of immediate) {
      const label = method + ' ' + JSON.stringify(headers) + ' closed before an answer byte';
      clearErrors();
      attemptTimes.length = 0;
      requests = 0;
      onRetryTimer = failOnRetry(label);
      const got = await send(port, method, headers, body);
      onRetryTimer = waitForReal;
      assertUnavailable(got, label);
      assertAttempts(attemptTimes, 1, label);
      if (requests !== 1) fail(label + ': the backend must get one request, got ' + requests);
      if (errorLines.length === 0 || !errorLines.every((line) => line.startsWith('proxy error ' + method + ' /v1/other '))) {
        fail(label + ': must log a proxy error: ' + JSON.stringify(errorLines));
      }
    }
    await close(breaking);
  });

  // Client leaves during the retry window: retries stop, no line. The client
  // leaves after one retry, while the next one is pending.
  add('client leaves during the retry window', async () => {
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
  });

  // Each client-gone event alone (a response closed before it ended, or an
  // aborted request) stops a pending retry, without a line.
  add('client gone with a retry pending', async () => {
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
  });

  // Each client-gone event alone ends the wait while an attempt is on its way:
  // the attempt is cut, no further one is made, nothing is written or logged,
  // and the place among the waiting requests is free again.
  add('client gone with an attempt on its way', async () => {
    for (const [event, emit] of [
      ['close', (q, r) => r.emit('close')],
      ['aborted', (q) => q.emit('aborted')],
    ]) {
      const label = 'client gone (' + event + ') with an attempt on its way';
      clearErrors();
      attemptTimes.length = 0;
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
      // The first attempt is refused, so the request waits; the backend is
      // there for the second one and never answers it.
      onRetryTimer = (retry, ms) =>
        setTimer(async () => {
          await listen(hanging, backendPort);
          onRetryTimer = failOnRetry(label);
          now += ms;
          retry();
        }, 1);
      proxy(req, res);
      if (!(await waitFor(() => held.length === 1))) fail(label + ': the second attempt must reach the backend');
      if (forward.waiting !== 1) fail(label + ': the request must count as waiting, counted ' + forward.waiting);
      emit(req, res);
      if (forward.waiting !== 0) fail(label + ': a client that left must free its place at once, counted ' + forward.waiting);
      if (!(await waitFor(() => closed === 1))) fail(label + ': the attempt on its way must be cut');
      // A further attempt or a line would follow the cut at once.
      await sleep(100);
      onRetryTimer = waitForReal;
      assertAttempts(attemptTimes, 2, label);
      if (held.length !== 1) fail(label + ': no further attempt may reach the backend, got ' + held.length);
      if (errorLines.length !== 0) fail(label + ': must not log: ' + JSON.stringify(errorLines));
      await close(hanging);
    }
  });

  // At most BACKEND_RETRY_MAX_WAITING requests wait at the same time: one more
  // gets the 503 at once, as before the retry existed, and a place that becomes
  // free is taken again.
  add('bound of the waiting requests', async () => {
    const label = 'bound of the waiting requests';
    const max = forwardJs.BACKEND_RETRY_MAX_WAITING;
    if (max !== 100) fail(label + ': BACKEND_RETRY_MAX_WAITING must be 100, is ' + max);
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
      proxy(exchange.req, exchange.res);
    };
    try {
      for (let i = 0; i < max; i += 1) wait();
      if (!(await waitFor(() => forward.waiting === max))) fail(label + ': ' + max + ' requests must wait, counted ' + forward.waiting);
      if (timers.length !== max) fail(label + ': each waiting request has one pending retry, got ' + timers.length);

      clearErrors();
      attemptTimes.length = 0;
      const got = await send(port, 'GET');
      assertUnavailable(got, label);
      assertAttempts(attemptTimes, 1, label);
      assertOneRefusedLine(label);
      if (timers.length !== max) fail(label + ': the request beyond the bound must not wait');
      if (warnLines.length !== 1 || !warnLines[0].includes('too many requests wait for the backend, not sent again GET /v1/other')) {
        fail(label + ': the request beyond the bound must warn once: ' + JSON.stringify(warnLines));
      }
      if (forward.waiting !== max) fail(label + ': the count must stay at the bound, counted ' + forward.waiting);
      // It did not wait, so it is judged like every other forwarded request.
      const beyond = await takeRecord(label);
      if (beyond.row !== '503 ANY /*') fail(label + ': the request beyond the bound did not wait, its record names ' + beyond.row);

      // One client leaves: its place is free, and the next request waits.
      waiting[0].res.emit('close');
      if (forward.waiting !== max - 1) fail(label + ': a client that left must free its place, counted ' + forward.waiting);
      wait();
      if (!(await waitFor(() => forward.waiting === max))) fail(label + ': a free place must be taken again');
      if (timers.length !== max + 1) fail(label + ': the request in the free place must wait');
    } finally {
      for (const { res } of waiting) res.emit('close');
      for (const timer of timers) clearTimer(timer);
      onRetryTimer = waitForReal;
    }
    await sleep(50);
    assertNoneWaiting(label);
    if (errorLines.length !== 1) fail(label + ': clients that left must not log: ' + JSON.stringify(errorLines));
  });

  // A response that closes after it ended is no client cancel: the failure of
  // its upstream request is still logged.
  add('a response closed after it ended is no client cancel', async () => {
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
  });

  // The response can no longer be written: no retry, the unchanged line.
  add('response no longer writable', async () => {
    const blocked = fakeExchange();
    proxy(blocked.req, blocked.res);
    blocked.res.headersSent = true;
    await waitFor(() => errorLines.length > 0);
    await sleep(150);
    assertOneRefusedLine('response no longer writable');
    assertAttempts(attemptTimes, 1, 'response no longer writable');
  });

  // Wallet routes: a client cancel logs nothing.
  add('wallet client cancel', async () => {
    let walletReached = false;
    const wallet = http.createServer(() => {
      walletReached = true;
    });
    const walletPort = await listen(wallet, 0);
    process.env.WALLET_API_URL = 'http://127.0.0.1:' + walletPort;
    const walletReq = http.request({ hostname: '127.0.0.1', port, path: '/v1/wallet/health', method: 'GET', agent: false });
    walletReq.on('error', () => {});
    walletReq.end();
    if (!(await waitFor(() => walletReached))) fail('wallet request must reach the wallet upstream');
    walletReq.destroy();
    await sleep(150);
    if (errorLines.length !== 0) fail('wallet client cancel must not log: ' + JSON.stringify(errorLines));
    delete process.env.WALLET_API_URL;
    await close(wallet);
  });

  // The requests that must not run twice (src/forward/never-repeated.ts). The
  // list is pinned here entry by entry, and so is how a path is read: as the
  // router of the backend reads it, so that no spelling gets past the list.
  add('the list of the requests that must not run twice', async () => {
    const { NEVER_REPEATED_PATHS, REPEATED_PATHS, isNeverRepeated } = neverRepeatedJs();
    const list = [
      '/v1/auth/mail/redirect',
      '/v1/lnurla',
      '/v1/lnurla/**',
      '/v1/lnurlp/**',
      '/pl',
      '/v1/paymentlink/payment',
      '/v1/plp',
      '/v1/transaction/csv',
      '/v1/history/csv',
      '/v1/ikna/bfs/**',
      '/v1/realunit/confirm-aktionariat',
      '/v1/hbl/**',
      '/v1/transaction/*/refund',
      '/v1/transaction/uid/*/*/refund',
      '/v1/sell/address-check',
      '/v1/app',
      '/v1/app/*',
    ];
    if (JSON.stringify(NEVER_REPEATED_PATHS) !== JSON.stringify(list)) {
      fail('the list of the requests that must not run twice changed: ' + JSON.stringify(NEVER_REPEATED_PATHS));
    }
    const repeated = ['/v1/app/announcements', '/v1/app/advertisements'];
    if (JSON.stringify(REPEATED_PATHS) !== JSON.stringify(repeated)) {
      fail('the paths taken off an entry with a parameter changed: ' + JSON.stringify(REPEATED_PATHS));
    }

    const isListed = (method, path) => {
      const answer = isNeverRepeated(method, path);
      if (typeof answer !== 'boolean') fail('isNeverRepeated must answer true or false for ' + method + ' ' + path);
      return answer;
    };
    // A GET of such a path must not run twice; a HEAD runs the handler of the
    // GET and counts as one; an OPTIONS runs no handler and is never listed,
    // and no other method is.
    const assertListed = (path, label) => {
      for (const method of ['GET', 'HEAD']) {
        if (!isListed(method, path)) fail(label + ': ' + method + ' ' + path + ' must not run twice');
      }
      for (const method of ['OPTIONS', 'POST', 'PUT', 'DELETE', undefined]) {
        if (isListed(method, path)) fail(label + ': ' + method + ' ' + path + ' is never listed');
      }
    };
    const spellings = {
      'a route of the list': [
        '/v1/auth/mail/redirect',
        '/v1/lnurla',
        '/v1/lnurla/status',
        '/v1/lnurlp/abc',
        '/v1/lnurlp/cb/abc',
        '/v1/lnurlp/tx/abc',
        '/v1/lnurlp/wallet/abc',
        '/pl',
        '/v1/paymentLink/payment',
        '/v1/plp',
        '/v1/transaction/csv',
        '/v1/history/csv',
        '/v1/ikna/bfs/abc',
        '/v1/realunit/confirm-aktionariat',
        '/v1/hbl/keys/letter',
        '/v1/hbl/download',
        '/v1/hbl/info',
        '/v1/transaction/12/refund',
        '/v1/transaction/uid/abc/def/refund',
        '/v1/sell/address-check',
        '/v1/app',
        '/v1/app/btc',
      ],
      'upper and lower case': ['/V1/PLP', '/v1/PAYMENTLINK/Payment', '/PL', '/v1/Transaction/12/REFUND', '/v1/LNURLP/abc'],
      'a slash at the end': ['/v1/plp/', '/pl/', '/v1/lnurlp/abc/', '/v1/app/'],
      'repeated slashes': ['/v1//plp', '//pl', '/v1/lnurlp//abc'],
      'percent-encoding': [
        '/v1/pl%70',
        '/v1/%50LP',
        '/%70l',
        '/v1/lnurlp/%41',
        // An escaped slash stays inside its segment, as in the router.
        '/v1/transaction/a%2Fb/refund',
        '/v1/lnurlp/a%2Fb',
        // What cannot be decoded counts as listed, whatever the path is.
        '/v1/other/%FF',
        '/v1/other/%E0%A4%A',
        '/v1/other/%',
      ],
      'a dot segment': ['/v1/x/../plp', '/v1/other/.', '/v1/other/%2e%2e', '/v1/other/%2E'],
      'a query string': [
        '/v1/plp?x=1',
        '/pl?lightning=abc',
        '/v1/app?code=abc',
        '/v1/app/btc?orig=abc',
        '/v1/transaction/csv?key=abc',
        '/v1/plp/?x=/v1/other',
        '/v1/plp?',
        '/v1/plp#x',
      ],
    };
    for (const [label, paths] of Object.entries(spellings)) {
      for (const path of paths) assertListed(path, label);
    }

    // A path that only starts like a listed one, a neighbour of a listed
    // route, and the reads that stay repeated by decision.
    const others = [
      '/',
      '/v1/other',
      '/v1/plpx',
      '/v1/lnurlpx',
      '/v1/lnurlpx/abc',
      '/v1/lnurlax',
      '/platform',
      '/plp',
      '/v1/pl',
      '/pl/x',
      '/v2/plp',
      '/v1/lnurlp',
      '/v1/lnurlp%2Fabc',
      '/v1/hbl',
      '/v1/hblx/info',
      '/v1/ikna/bfs',
      '/v1/ikna/tag',
      '/v1/paymentLink',
      '/v1/paymentLink/payment/wait',
      '/v1/transaction/refund',
      '/v1/transaction/12/refund/x',
      '/v1/transaction/12/refundx',
      '/v1/transaction/uid/abc/def/ghi/refund',
      '/v1/sell/12',
      '/v1/sell/address-checks',
      '/v1/auth/mail',
      '/v1/auth/mail/redirect/x',
      '/v1/realunit/confirm-aktionariatx',
      '/v1/history/CT',
      '/v1/app/announcements',
      '/v1/App/Advertisements/',
      '/v1/app/settings/flags',
      '/v1/app/btc/x',
      '/v2/kyc',
      '/v2/kyc/abc',
      '/v1/other?x=/v1/plp',
    ];
    for (const path of others) {
      for (const method of ['GET', 'HEAD', 'OPTIONS', 'POST', undefined]) {
        if (isListed(method, path)) fail(method + ' ' + path + ' is not on the list');
      }
    }
  });

  // A backend that takes a connection, reads the request and closes without an
  // answer byte: the request may have run. `drops` of them are closed that way
  // (Infinity: all), the others are answered.
  function closingBackend(drops) {
    const srv = http.createServer((req, res) => {
      srv.requests += 1;
      if (srv.drops > 0) {
        srv.drops -= 1;
        req.socket.destroy();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', 'x-backend': 'back' });
      res.end(req.method === 'HEAD' ? undefined : '{"back":true}');
    });
    srv.requests = 0;
    srv.drops = drops;
    return srv;
  }

  function assertBack(got, label) {
    if (got.status !== 200 || got.headers['x-backend'] !== 'back') fail(label + ': status ' + got.status + ' ' + got.body);
  }

  const NOT_REPEATED_LINE = /^proxy error (GET|HEAD) \S+ reused=false retry=(true|false) after=\d+ms not-repeated (socket hang up|read ECONNRESET)$/;

  // The window: a connection that was made and closed without an answer byte.
  // A request that must not run twice gets the 503 at once and reaches the
  // backend exactly once, in every spelling the backend routes to it; it did
  // not wait, so it is judged like every other forwarded request. Every other
  // bodyless read, and an OPTIONS of a listed path, is asked again as before.
  add('a request that must not run twice is sent once: connection made and closed', async () => {
    const { FORWARDED_BACKEND, WAITED_BACKEND } = dist('request-time/request-time.js');
    const breaking = closingBackend(Infinity);
    await listen(breaking, backendPort);
    const once = [
      ['GET', '/v1/plp', 'a listed path'],
      ['HEAD', '/v1/plp', 'a HEAD counts as a GET'],
      ['GET', '/V1/PLP', 'upper case'],
      ['GET', '/v1/plp/', 'a slash at the end'],
      ['GET', '/v1/pl%70', 'percent-encoding'],
      ['GET', '/v1/plp?x=1', 'a query string'],
      ['GET', '/v1/lnurlp/abc', 'below a listed prefix'],
      ['HEAD', '/v1/LNURLP/abc/?x=1', 'all of them'],
      ['GET', '/v1/transaction/12/refund', 'a parameter'],
      ['GET', '/pl?lightning=abc', 'without a version'],
    ];
    for (const [method, path, what] of once) {
      const label = what + ' (' + method + ' ' + path + ')';
      clearErrors();
      attemptTimes.length = 0;
      breaking.requests = 0;
      onRetryTimer = failOnRetry(label);
      const got = await send(port, method, {}, undefined, path);
      onRetryTimer = waitForReal;
      if (method === 'HEAD') {
        if (got.status !== 503 || got.headers['retry-after'] !== '30') fail(label + ': status ' + got.status);
      } else {
        assertUnavailable(got, label);
      }
      assertAttempts(attemptTimes, 1, label);
      if (breaking.requests !== 1) fail(label + ': the backend must get the request exactly once, got ' + breaking.requests);
      assertOneErrorLine(label, NOT_REPEATED_LINE);
      if (warnLines.length !== 0) fail(label + ': nothing is sent again and nothing waits: ' + JSON.stringify(warnLines));
      const record = await takeRecord(label);
      if (record.row !== '503 ' + FORWARDED_BACKEND) fail(label + ': it did not wait, its record names ' + record.row);
      assertNoneWaiting(label);
    }
    await close(breaking);

    // A spelling this process refuses never reaches the backend at all.
    const refused = closingBackend(0);
    await listen(refused, backendPort);
    for (const path of ['/v1//plp', '/v1/x/../plp', '/v1/plp/%2e', '/v1/lnurlp/a%2Fb']) {
      const label = 'refused here: ' + path;
      clearErrors();
      const got = await send(port, 'GET', {}, undefined, path);
      if (got.status !== 400) fail(label + ': status ' + got.status);
      if (refused.requests !== 0) fail(label + ': must not reach the backend');
      await takeRecord(label);
    }
    await close(refused);

    // Not on the list: asked again until the backend answers.
    const flaky = closingBackend(0);
    await listen(flaky, backendPort);
    const again = [
      ['GET', '/v1/other'],
      ['GET', '/v1/plpx'],
      ['GET', '/v1/lnurlpx'],
      ['GET', '/platform'],
      ['HEAD', '/v1/plpx'],
      ['GET', '/v1/app/announcements'],
      ['GET', '/v2/kyc'],
      // An OPTIONS runs no handler of the backend, also on a listed path.
      ['OPTIONS', '/v1/plp'],
      ['OPTIONS', '/v1/lnurlp/abc'],
      ['OPTIONS', '/pl'],
    ];
    for (const [method, path] of again) {
      const label = 'asked again: ' + method + ' ' + path;
      // No connection kept from the answer before: every attempt is a new one.
      http.globalAgent.destroy();
      clearErrors();
      attemptTimes.length = 0;
      flaky.requests = 0;
      flaky.drops = 2;
      onRetryTimer = retryAtOnce;
      const got = await send(port, method, {}, undefined, path);
      onRetryTimer = waitForReal;
      assertBack(got, label);
      assertAttempts(attemptTimes, 3, label);
      if (flaky.requests !== 3) fail(label + ': the backend must get the request three times, got ' + flaky.requests);
      if (errorLines.length !== 0) fail(label + ': must not log: ' + JSON.stringify(errorLines));
      const record = await takeRecord(label);
      if (record.row !== '200 ' + WAITED_BACKEND) fail(label + ': it waited, its record names ' + record.row);
      assertNoneWaiting(label);
    }
    await close(flaky);
  });

  // The window: a connect that failed made no connection, so the backend got
  // nothing, and a request that must not run twice is asked again like every
  // other bodyless read. What decides is whether the socket of the attempt
  // ever connected, not the error code. Once a later attempt's connection was
  // made and closed, the request is not sent again.
  add('a request that must not run twice is asked again while its connect fails', async () => {
    const { WAITED_BACKEND } = dist('request-time/request-time.js');
    const listed = '/v1/plp';

    // Nothing listens for the whole window.
    let label = 'listed, refused for the whole window';
    const requested = [];
    onRetryTimer = (retry, ms) => {
      requested.push(ms);
      if (requested.length > 4) fail(label + ': the retries must end with the window, requested ' + JSON.stringify(requested));
      return retryAtOnce(retry, ms);
    };
    let got = await send(port, 'GET', {}, undefined, listed);
    onRetryTimer = waitForReal;
    assertUnavailable(got, label);
    assertAttempts(attemptTimes, 5, label);
    assertOneErrorLine(label, /^proxy error GET \/v1\/plp reused=false retry=true after=1200ms connect ECONNREFUSED /);
    let record = await takeRecord(label);
    if (record.row !== '503 ' + WAITED_BACKEND) fail(label + ': it waited, its record names ' + record.row);
    assertNoneWaiting(label);

    // Refused twice, then the backend is back and answers.
    for (const method of ['GET', 'HEAD']) {
      label = 'listed ' + method + ', refused then answered';
      http.globalAgent.destroy();
      clearErrors();
      attemptTimes.length = 0;
      const back = closingBackend(0);
      let retries = 0;
      onRetryTimer = (retry, ms) => {
        retries += 1;
        const isBack = retries === 2;
        return setTimer(async () => {
          if (isBack) await listen(back, backendPort);
          now += ms;
          retry();
        }, 1);
      };
      got = await send(port, method, {}, undefined, listed);
      onRetryTimer = waitForReal;
      await close(back);
      assertBack(got, label);
      assertAttempts(attemptTimes, 3, label);
      if (back.requests !== 1) fail(label + ': the backend must get the request exactly once, got ' + back.requests);
      if (errorLines.length !== 0) fail(label + ': must not log: ' + JSON.stringify(errorLines));
      await takeRecord(label);
    }

    // An attempt that fails before it has a connection, whatever its code says.
    const back = closingBackend(0);
    await listen(back, backendPort);
    for (const code of ['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND']) {
      label = 'listed, never connected, ' + code;
      http.globalAgent.destroy();
      clearErrors();
      attemptTimes.length = 0;
      back.requests = 0;
      failures.push({ code }, { code });
      onRetryTimer = retryAtOnce;
      got = await send(port, 'GET', {}, undefined, listed);
      onRetryTimer = waitForReal;
      assertBack(got, label);
      assertAttempts(attemptTimes, 3, label);
      if (back.requests !== 1) fail(label + ': the backend must get the request exactly once, got ' + back.requests);
      await takeRecord(label);
    }
    await close(back);

    // Refused once, then a connection is made and closed without an answer
    // byte: from there on the request may have run and is not sent again. It
    // waited before, so its record is one of the wait.
    label = 'listed, refused, then connection made and closed';
    http.globalAgent.destroy();
    clearErrors();
    attemptTimes.length = 0;
    const breaking = closingBackend(Infinity);
    onRetryTimer = (retry, ms) =>
      setTimer(async () => {
        await listen(breaking, backendPort);
        onRetryTimer = failOnRetry(label);
        now += ms;
        retry();
      }, 1);
    got = await send(port, 'GET', {}, undefined, listed);
    onRetryTimer = waitForReal;
    await close(breaking);
    assertUnavailable(got, label);
    assertAttempts(attemptTimes, 2, label);
    if (breaking.requests !== 1) fail(label + ': the backend must get the request exactly once, got ' + breaking.requests);
    assertOneErrorLine(label, NOT_REPEATED_LINE);
    record = await takeRecord(label);
    if (record.row !== '503 ' + WAITED_BACKEND) fail(label + ': it waited, its record names ' + record.row);
    if (warnLines.length !== 1 || !/^proxy warn: waited for the backend GET \/v1\/plp 100ms$/.test(warnLines[0])) {
      fail(label + ': one line with its wait: ' + JSON.stringify(warnLines));
    }
    assertNoneWaiting(label);
  });

  // The resend at once on a new connection, after a kept connection closed
  // without an answer byte: that connection was made, so a request that must
  // not run twice is not sent again there either. Every other bodyless read,
  // and an OPTIONS of a listed path, is sent again as before.
  add('a request that must not run twice is not sent again over a reused connection', async () => {
    const { FORWARDED_BACKEND } = dist('request-time/request-time.js');
    let requests = 0;
    // The first request of a connection is answered and the connection kept;
    // the next one on it finds it closed.
    const stale = rawBackend((c, index) => {
      requests += 1;
      if (index > 0) c.destroy();
      else c.write(KEPT_ANSWER);
    });
    await listen(stale, backendPort);
    // Leaves one kept connection behind.
    const keepOne = async (label) => {
      http.globalAgent.destroy();
      const first = await send(port, 'GET');
      if (first.status !== 200 || first.body !== '"ok"') fail(label + ': first answer ' + first.status);
      await takeRecord(label);
      clearErrors();
      attemptTimes.length = 0;
      requests = 0;
    };

    for (const [method, path] of [
      ['GET', '/v1/plp'],
      ['GET', '/V1/PLP/?x=1'],
      ['GET', '/v1/lnurlp/abc'],
    ]) {
      const label = 'listed over a reused connection: ' + method + ' ' + path;
      await keepOne(label);
      onRetryTimer = failOnRetry(label);
      const got = await send(port, method, {}, undefined, path);
      onRetryTimer = waitForReal;
      assertUnavailable(got, label);
      assertAttempts(attemptTimes, 1, label);
      if (requests !== 1) fail(label + ': the backend must get the request exactly once, got ' + requests);
      if (warnLines.length !== 0) fail(label + ': must not be sent again: ' + JSON.stringify(warnLines));
      assertOneErrorLine(label, /^proxy error GET \S+ reused=true retry=false after=0ms not-repeated (socket hang up|read ECONNRESET)$/);
      const record = await takeRecord(label);
      if (record.row !== '503 ' + FORWARDED_BACKEND) fail(label + ': it did not wait, its record names ' + record.row);
      assertNoneWaiting(label);
    }

    for (const [method, path] of [
      ['GET', '/v1/plpx'],
      ['GET', '/v1/lnurlpx'],
      ['GET', '/platform'],
      ['OPTIONS', '/v1/plp'],
    ]) {
      const label = 'sent again over a new connection: ' + method + ' ' + path;
      await keepOne(label);
      onRetryTimer = failOnRetry(label);
      const got = await send(port, method, {}, undefined, path);
      onRetryTimer = waitForReal;
      if (got.status !== 200 || got.body !== '"ok"') fail(label + ': status ' + got.status + ' ' + got.body);
      assertAttempts(attemptTimes, 2, label);
      if (requests !== 2) fail(label + ': the backend must get the request twice, got ' + requests);
      if (warnLines.length !== 1 || !warnLines[0].includes('reused connection closed, sent again ' + method + ' ')) {
        fail(label + ': the request sent again at once must warn once: ' + JSON.stringify(warnLines));
      }
      const record = await takeRecord(label);
      if (record.row !== '200 ' + FORWARDED_BACKEND) fail(label + ': it did not wait, its record names ' + record.row);
    }
    await closeRaw(stale);
  });

  // What a request really did decides the row its time is judged under
  // (docs/response-time-rule.md, item 3), not its path: a request that waited
  // for the backend, because a connection failed and it was asked again in the
  // window, has the row of the wait, whose maximum covers the window. Every
  // other forwarded request keeps the row of what is forwarded, with the
  // default maximum, also one that takes longer than the default.
  add('a request that waited for the backend has a row of its own', async () => {
    const { FORWARDED_BACKEND, WAITED_BACKEND } = dist('request-time/request-time.js');
    const { DEFAULT_MAX_RESPONSE_MS } = dist('config/response-time.js');
    if (FORWARDED_BACKEND !== 'ANY /*' || WAITED_BACKEND !== 'WAITED /*') {
      fail('the rows of a forward to the backend are ANY /* and WAITED /*: ' + FORWARDED_BACKEND + ', ' + WAITED_BACKEND);
    }

    // The backend is away for the whole window: the request waited, and its
    // wait is logged with the time it took.
    let label = 'waited for the whole window';
    onRetryTimer = retryAtOnce;
    let got = await send(port, 'GET');
    onRetryTimer = waitForReal;
    assertUnavailable(got, label);
    let record = await takeRecord(label);
    if (record.row !== '503 ' + WAITED_BACKEND) fail(label + ': its record names ' + record.row);
    if (JSON.stringify(waitedMs()) !== JSON.stringify([RETRY_WINDOW_MS])) fail(label + ': one line with the wait of the window: ' + JSON.stringify(warnLines));

    // One connection attempt fails, the next one reaches the backend.
    const back = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"back":true}');
    });
    await listen(back, backendPort);
    for (const method of ['GET', 'HEAD', 'OPTIONS']) {
      label = method + ' waited, then answered';
      clearErrors();
      failures.push({ code: 'ECONNREFUSED' });
      onRetryTimer = retryAtOnce;
      got = await send(port, method);
      onRetryTimer = waitForReal;
      if (got.status !== 200) fail(label + ': status ' + got.status);
      record = await takeRecord(label);
      if (record.row !== '200 ' + WAITED_BACKEND) fail(label + ': its record names ' + record.row);
      if (JSON.stringify(waitedMs()) !== JSON.stringify([retryDelayMs(0)])) fail(label + ': one line with its wait: ' + JSON.stringify(warnLines));
    }

    // A failed connection of a request that is not asked again is no wait.
    label = 'a request with a body, connection failed';
    clearErrors();
    failures.push({ code: 'ECONNREFUSED' });
    onRetryTimer = failOnRetry(label);
    got = await send(port, 'POST', { 'content-type': 'application/json' }, '{}');
    onRetryTimer = waitForReal;
    assertUnavailable(got, label);
    record = await takeRecord(label);
    if (record.row !== '503 ' + FORWARDED_BACKEND) fail(label + ': its record names ' + record.row);
    if (waitedMs().length !== 0) fail(label + ': no wait to log: ' + JSON.stringify(warnLines));
    await close(back);

    // The backend answers, but only after more than the default maximum: the
    // request did not wait for a connection, so its record keeps the row with
    // the default and the list names it as over its maximum. The pause is a
    // lower bound of the answer; nothing here fails for a slow run.
    label = 'a slow answer without a wait';
    clearErrors();
    const slow = http.createServer((req, res) => {
      setTimer(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"slow":true}');
      }, DEFAULT_MAX_RESPONSE_MS + 20);
    });
    await listen(slow, backendPort);
    onRetryTimer = failOnRetry(label);
    got = await send(port, 'GET');
    onRetryTimer = waitForReal;
    await close(slow);
    if (got.status !== 200 || got.body !== '{"slow":true}') fail(label + ': status ' + got.status);
    record = await takeRecord(label);
    if (record.row !== '200 ' + FORWARDED_BACKEND) fail(label + ': its record names ' + record.row);
    if (record.ms <= DEFAULT_MAX_RESPONSE_MS) fail(label + ': the answer came after the default maximum, recorded ' + record.ms);
    if (waitedMs().length !== 0) fail(label + ': no wait to log: ' + JSON.stringify(warnLines));

    // A reused connection the backend closed is sent again at once: a failed
    // connection, but no wait.
    label = 'sent again at once on a new connection';
    const stale = rawBackend((c, index) => {
      if (index > 0) c.destroy();
      else c.write(KEPT_ANSWER);
    });
    await listen(stale, backendPort);
    got = await send(port, 'GET');
    if (got.status !== 200) fail(label + ': first answer ' + got.status);
    await takeRecord(label);
    clearErrors();
    attemptTimes.length = 0;
    onRetryTimer = failOnRetry(label);
    got = await send(port, 'GET');
    onRetryTimer = waitForReal;
    await closeRaw(stale);
    if (got.status !== 200 || got.body !== '"ok"') fail(label + ': status ' + got.status);
    assertAttempts(attemptTimes, 2, label);
    record = await takeRecord(label);
    if (record.row !== '200 ' + FORWARDED_BACKEND) fail(label + ': its record names ' + record.row);
    if (waitedMs().length !== 0) fail(label + ': no wait to log: ' + JSON.stringify(warnLines));

    // A client that leaves while it waits: its record is one of the wait too.
    label = 'client left while it waited';
    clearErrors();
    await withHeldRetry(0, async (held) => {
      await sendAndLeave(port, waitFor(() => held.timer !== null));
      if (!(await waitFor(() => held.isCleared))) fail(label + ': the pending retry must be cleared');
    });
    record = await takeRecord(label);
    if (record.row !== '200 ' + WAITED_BACKEND + ' aborted') fail(label + ': its record names ' + record.row);
    if (waitedMs().length !== 1) fail(label + ': one line with its wait: ' + JSON.stringify(warnLines));
    assertNoneWaiting(label);
  });

  // The default of the window is one constant (src/config/config.ts). The
  // maximum of the row of the wait follows from it: the window and, for the
  // answer of the last attempt, the default maximum.
  add('default window', async () => {
    const { DEFAULT_BACKEND_RETRY_WINDOW_MS } = dist('config/config.js');
    const { DEFAULT_MAX_RESPONSE_MS } = dist('config/response-time.js');
    if (!Number.isInteger(DEFAULT_BACKEND_RETRY_WINDOW_MS) || DEFAULT_BACKEND_RETRY_WINDOW_MS <= 0) {
      fail('DEFAULT_BACKEND_RETRY_WINDOW_MS must be a positive whole number of milliseconds: ' + DEFAULT_BACKEND_RETRY_WINDOW_MS);
    }
    const defaults = child(
      `process.env.BACKEND_URL='http://127.0.0.1:9';
delete process.env.BACKEND_RETRY_WINDOW_MS;
support.loadFrontApi().then((s)=>process.exit(s.config.backendRetryWindowMs === ${DEFAULT_BACKEND_RETRY_WINDOW_MS} ? 0 : 2));`,
      30000,
    );
    if (defaults.status !== 0) {
      fail('BACKEND_RETRY_WINDOW_MS default must be DEFAULT_BACKEND_RETRY_WINDOW_MS: ' + (defaults.stderr || defaults.status));
    }
    const { FILE, readRows } = require('../scripts/response-times/update');
    const rows = readRows(FILE);
    const wait = DEFAULT_BACKEND_RETRY_WINDOW_MS + DEFAULT_MAX_RESPONSE_MS;
    if (rows.get('WAITED /*')?.max !== String(wait)) {
      fail(
        'the row WAITED /* of docs/response-times.csv must have the maximum of the default window and the default maximum, ' +
          wait + ' ms (node scripts/response-times/update.js --max): ' + rows.get('WAITED /*')?.max,
      );
    }
    if (rows.get('ANY /*')?.max !== String(DEFAULT_MAX_RESPONSE_MS)) {
      fail('the row ANY /* of docs/response-times.csv must keep the default maximum: ' + rows.get('ANY /*')?.max);
    }
  });

  // BACKEND_RETRY_WINDOW_MS=0 turns the retry off: one attempt, immediate
  // unchanged 503. The clock is frozen so the refusal arrives with no time
  // used of the window, as it can on a fast machine.
  add('zero window', async () => {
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
  });

  // A pending retry does not keep the process alive: with a long window and
  // nothing else running, the process ends on its own after it was retried. The
  // child holds itself open until the third attempt; a retry that kept it alive
  // would do so for the 60 s of the window, twice the watchdog.
  add('a pending retry does not keep the process alive', async () => {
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
  });

  if (process.argv[2] === '--cases') {
    process.stdout.write(cases.map(([name]) => name).join('\n') + '\n');
    process.exit(0);
  }
  const only = process.env.PROXY_RETRY_CASE;
  const chosen = cases.filter(([name]) => only === undefined || name === only);
  if (chosen.length === 0) fail('no case named ' + only);
  for (const [, run] of chosen) {
    // Every case starts without a connection kept from the one before it.
    http.globalAgent.destroy();
    clearErrors();
    attemptTimes.length = 0;
    failures.length = 0;
    onRetryTimer = waitForReal;
    await run();
  }

  await close(server);
  await app.close();

  process.stdout.write('ok proxy_cancel_retry\n');
  process.exit(0);
}

main().catch((err) => fail(err && err.stack ? err.stack : String(err)));
