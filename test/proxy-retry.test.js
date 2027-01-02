'use strict';

// proxy_cancel_retry: a forwarded request whose client goes away is not logged
// as a proxy error, and a GET/HEAD/OPTIONS without a body that gets no first
// answer byte because the connection to the upstream HTTP backend fails is
// asked again, whatever the connection failure is, up to
// BACKEND_RETRY_WINDOW_MS. An answer of the backend, a request with a body and
// an answer that began are never asked again; a client that goes away ends the
// wait, and at most BACKEND_RETRY_MAX_WAITING requests wait at the same time.
// The window is counted from the start of the outage, the first failed
// connection since the backend last answered anything, not from the arrival of
// each request. Once its connection was made, a read is sent a second time
// only when its path is on the list BACKEND_REPEATABLE_READS, and without
// the list none is. Every read takes a kept connection when there is one; one
// that the backend closed while it was idle is answered by one resend on a new
// connection, listed or not. An
// attempt of a bodyless read whose connection is not made within
// BACKEND_CONNECT_BOUND_MS is given up and sent at once on another new
// connection; a connection that was made is never cut by that bound. While
// the backend is known to be away, because the probe that follows the start
// of an outage failed, a bodyless read is held instead of sent and is sent
// once, in the order of arrival, when the backend answers again (the cases
// "hold: "). Every path a case asks for is made up.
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
const dns = require('dns');
const { spawn, spawnSync } = require('child_process');

const { loadFrontApi, dist, mainJs } = require('./support/front-api');
const forwardJs = dist('forward/backend-forward.service.js');
const { retryDelayMs, backendAgent } = forwardJs;
const { BackendOutageService } = dist('forward/backend-outage.service.js');
const repeatable = dist('forward/repeatable-paths.js');

const supportJs = require.resolve('./support/front-api');
const RETRY_WINDOW_MS = 1200;
// The list of the reads that may be sent again, as a deployment writes it:
// commas, white space and line breaks, `*` for one segment and `/**` for what
// is below. Every path is made up. LISTED is the path most cases ask for;
// UNLISTED is on no entry.
const LISTED = '/v1/other';
const UNLISTED = '/v9/made-up/unlisted';
const REPEATABLE_PATHS = ` ${LISTED} ,\n  /x/one/*/two,\r\n/v9/made-up/below/**\n`;
const UNAVAILABLE_BODY = JSON.stringify({ statusCode: 503, message: 'backend-api unavailable', retryAfter: 30 });

// The child processes of the cases (stalledListener): none outlives the test.
const children = new Set();

function fail(msg) {
  process.stderr.write('FAIL: proxy_cancel_retry: ' + msg + '\n');
  for (const child of children) child.kill('SIGKILL');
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

// Ends the outage the requests before left behind, as an answer of the backend
// does; main() sets it once the application is loaded.
let endOutage = () => {};

// A part of a case starts without lines and without an outage.
function clearErrors() {
  clearLines();
  endOutage();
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
// It reads the real clock; main() takes over only the clock of the forward.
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

function send(port, method, headers, body) {
  return sendTo(port, '/v1/other', method, headers, body);
}

function sendTo(port, path, method, headers, body) {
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

// A listener whose connect stalls, without any right of an administrator: a
// child process listens with a backlog of one connection and never accepts.
// Once its backlog is full, the operating system drops the first packet of
// every further connection, as a network that loses it does, and the client
// sends it again only after a second. The child ends by itself after
// STALLED_LIFE_MS, also when this process is gone.
const STALLED_LIFE_MS = 60000;

async function stalledListener(host, wantedPort) {
  const script =
    `const net=require('net');const s=net.createServer();` +
    `s.listen({port:${wantedPort},host:'${host}',backlog:1},()=>{process.stdout.write(s.address().port+'\\n');` +
    `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,${STALLED_LIFE_MS});process.exit(0);});`;
  const env = { ...process.env };
  delete env.NODE_V8_COVERAGE;
  const child = spawn(process.execPath, ['-e', script], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  children.add(child);
  const port = await new Promise((resolve) => {
    child.stdout.once('data', (chunk) => resolve(Number(String(chunk).trim())));
    child.once('exit', () => resolve(null));
  });
  if (port === null) fail('the listener whose connect stalls did not start on ' + host + ':' + wantedPort);
  // Connections fill the backlog until one of them is not made.
  const fillers = [];
  for (;;) {
    if (fillers.length > 16) fail('no connect to a listener with a full backlog stalls on this system');
    const filler = net.connect(port, host);
    filler.on('error', () => {});
    fillers.push(filler);
    const isMade = await new Promise((resolve) => {
      filler.once('connect', () => resolve(true));
      setTimeout(() => resolve(false), 300);
    });
    if (!isMade) break;
  }
  return {
    port,
    close() {
      for (const filler of fillers) filler.destroy();
      children.delete(child);
      child.kill('SIGKILL');
    },
  };
}

// The listener of the forward for the connect of a socket is the one that sets
// isConnected.
function hasForwardListener(socket) {
  return socket.listeners('connect').some((listener) => String(listener).includes('isConnected'));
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
  process.env.BACKEND_REPEATABLE_READS = REPEATABLE_PATHS;
  delete process.env.SQL_HOST;
  delete process.env.WALLET_API_URL;
  const attemptTimes = [];
  // The options of every attempt, in their order.
  const attemptOptions = [];
  // The failures of the next attempts, in their order: an attempt that finds an
  // entry here fails with it before it reached the backend.
  const failures = [];
  // The options of every probe a case lets through to the backend. A probe is
  // no attempt of the forward and takes no entry of `failures`.
  const probeOptions = [];
  let isProbeOnItsWay = false;
  const httpRequest = http.request;
  http.request = function request(opts, ...rest) {
    if (opts.port !== backendPort) return httpRequest.call(this, opts, ...rest);
    if (isProbeOnItsWay) {
      probeOptions.push(opts);
      return httpRequest.call(this, opts, ...rest);
    }
    attemptTimes.push(performance.now());
    attemptOptions.push(opts);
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

  // The forward reads its retry window from the clock of the outage, a
  // monotonic one, and waits for a retry in setTimeout. The test owns both: the
  // clock stands still unless a case moves it, so no case misses the window
  // because the run is slow, and a case decides what happens to a retry timer.
  // Every other timer is the real one.
  const outage = app.get(BackendOutageService);
  if (Math.abs(outage.now() - performance.now()) > 1000) fail('the clock of the outage must be the monotonic one of the process');
  let now = 1000;
  outage.now = () => now;
  endOutage = () => outage.answered(200);
  // The probe that follows the start of an outage and is repeated while reads
  // are held goes through the client of the background requests. A case
  // decides what it answers; unless it does, the probe is good, so the backend
  // is never known to be away and no read is held: the cases before "hold: "
  // pin what the forward does then. `probes` are the probes since the last
  // case began.
  const upstream = app.get(dist('upstream/upstream-client.js').UpstreamClient);
  const getUpstreamJson = upstream.getUpstreamJson.bind(upstream);
  const probes = [];
  const probeGood = () => Promise.resolve({ status: 200, json: { startedAt: 'made-up' }, empty: false });
  const probeFailed = () => Promise.reject(new Error('the probe failed'));
  // The probe as it is: a request of the client to the backend of the case.
  const probeForReal = (...args) => {
    isProbeOnItsWay = true;
    try {
      return getUpstreamJson(...args);
    } finally {
      isProbeOnItsWay = false;
    }
  };
  let onProbe = probeGood;
  upstream.getUpstreamJson = (baseUrl, path, isNewConnection) => {
    probes.push({ baseUrl, path, isNewConnection });
    return onProbe(baseUrl, path, isNewConnection);
  };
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
  // The forward has a second timer, the bound on the connect of an attempt
  // (its callback is giveUpConnect). A case decides what happens to it as well;
  // unless it does, the bound is the real one.
  let onConnectTimer = waitForReal;
  // The timers of a read that is held: the end of its window (endHold), the
  // next probe (probeAgain) and the next reads to send (releaseNext). A case
  // decides what happens to them; they are set only while the backend is known
  // to be away, which no case before "hold: " lets happen.
  let onHoldTimer = waitForReal;
  const heldTimerNames = ['endHold', 'probeAgain', 'releaseNext'];
  global.setTimeout = (run, ms, ...args) => {
    const { stack } = new Error();
    if (!stack.includes('backend-forward') && !stack.includes('backend-outage')) return setTimer(run, ms, ...args);
    if (heldTimerNames.includes(run.name)) return onHoldTimer(run, ms);
    return run.name === 'giveUpConnect' ? onConnectTimer(run, ms) : onRetryTimer(run, ms);
  };
  const { BACKEND_CONNECT_BOUND_MS, BACKEND_CONNECT_ATTEMPTS, BACKEND_CONNECT_ADDRESS_MS } = forwardJs;
  const GIVEN_UP_LINE = new RegExp(
    `^proxy warn: connect not made in time, sent again on a new connection (GET|HEAD|OPTIONS) /v[0-9]/[a-z-]+ ${BACKEND_CONNECT_BOUND_MS}ms$`,
  );

  // The answer of a request, or the end of the case by name when none comes:
  // a watchdog for an answer that never arrives, never a bound on its time.
  async function answered(pending, label) {
    const got = await Promise.race([pending, new Promise((resolve) => setTimer(() => resolve(null), WATCHDOG_MS))]);
    if (got === null) fail(label + ': no answer came');
    return got;
  }

  // Keeps the bounds the forward sets on a connect, with the real time, and
  // which of them it cleared.
  function watchBounds() {
    const bounds = { armed: [], cleared: new Set() };
    onConnectTimer = (run, ms) => {
      const timer = setTimer(run, ms);
      bounds.armed.push(timer);
      return timer;
    };
    global.clearTimeout = (timer) => {
      if (bounds.armed.includes(timer)) bounds.cleared.add(timer);
      return clearTimer(timer);
    };
    return bounds;
  }

  // Runs a case beside a listener whose connect stalls (stalledListener), on
  // `host` and `stalledPort`. The next `stall.next` connections of the forward
  // to the backend go to that listener instead, so a case decides which attempt
  // loses its first packet; `stall.sockets` are the sockets of all of them.
  async function withStall(run, host = '127.0.0.1', stalledPort = 0) {
    const listener = await stalledListener(host, stalledPort);
    const stall = { next: 0, sockets: [] };
    const createConnection = http.Agent.prototype.createConnection;
    http.Agent.prototype.createConnection = function create(options, ...rest) {
      if (Number(options.port) !== backendPort) return createConnection.call(this, options, ...rest);
      const isStalled = stall.next > 0;
      if (isStalled) stall.next -= 1;
      const socket = createConnection.call(this, isStalled ? { ...options, port: listener.port } : options, ...rest);
      stall.sockets.push(socket);
      return socket;
    };
    try {
      await run(stall);
    } finally {
      http.Agent.prototype.createConnection = createConnection;
      onConnectTimer = waitForReal;
      onRetryTimer = waitForReal;
      global.clearTimeout = clearTimer;
      listener.close();
      backendAgent.destroy();
      endOutage();
    }
  }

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

  // Sends a request while the backend is away. Every retry comes at once and
  // moves the clock by the delay it asked for, so `waitedFor` is how long the
  // request waited on the clock of the forward.
  async function sendThroughOutage(label, method = 'GET', path = '/v1/other') {
    const requested = [];
    onRetryTimer = (retry, ms) => {
      requested.push(ms);
      // Far more retries than any window of these cases holds would go on
      // forever on this clock, so they end the case by name.
      if (requested.length > 100) fail(label + ': the retries must end with the window, requested ' + requested.length);
      return retryAtOnce(retry, ms);
    };
    const got = await sendTo(port, path, method);
    onRetryTimer = waitForReal;
    return { got, requested, waitedFor: requested.reduce((sum, ms) => sum + ms, 0) };
  }

  // Starts an outage now: a request with a body finds the backend away and is
  // not asked again.
  async function startOutage(label) {
    onRetryTimer = failOnRetry(label);
    const got = await send(port, 'POST', { 'content-type': 'application/json' }, '{}');
    onRetryTimer = waitForReal;
    assertUnavailable(got, label + ', the request that starts the outage');
    // Its record follows at once; the pause lets it show before the lines go.
    await sleep(20);
    clearLines();
    attemptTimes.length = 0;
  }

  // The backend is there for one request and answers it with `status`.
  async function answerOne(label, status) {
    const back = http.createServer((req, res) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end('{}');
    });
    await listen(back, backendPort);
    onRetryTimer = failOnRetry(label);
    const got = await send(port, 'GET');
    onRetryTimer = waitForReal;
    await close(back);
    backendAgent.destroy();
    if (got.status !== status) fail(label + ': the backend answers with ' + status + ', got ' + got.status);
  }

  // A backend whose kept connection is closed: it answers the first request of
  // a connection and keeps it, and closes the connection at the next request on
  // it, before any answer byte. `seen.leaveKept` leaves one such kept connection
  // in the pool of the forward, with a first request that is answered.
  async function withClosedKeptConnection(label, run) {
    const idle = () => Object.values(backendAgent.freeSockets).flat();
    const seen = {
      requests: 0,
      connections: () => stale.sockets.length,
      leaveKept: async (why) => {
        backendAgent.destroy();
        const first = await send(port, 'OPTIONS');
        if (first.status !== 200) fail(why + ': the request that leaves a kept connection, status ' + first.status);
        if (!(await waitFor(() => idle().length === 1))) fail(why + ': one connection must be kept in the pool, kept ' + idle().length);
        // Its record follows its answer at once.
        await sleep(20);
      },
    };
    const stale = rawBackend((c, index) => {
      seen.requests += 1;
      if (index > 0) c.destroy();
      else c.write(KEPT_ANSWER);
    });
    await listen(stale, backendPort);
    try {
      await run(seen);
    } finally {
      await closeRaw(stale);
      backendAgent.destroy();
    }
  }

  // A read that finds the kept connection closed: it goes out on the kept
  // connection, which is closed before an answer byte, and is sent once more,
  // at once, on a new connection, which answers it. The new connection is the
  // read's own and is not kept.
  async function assertSentOnceMore(label, seen, method, path) {
    await seen.leaveKept(label);
    clearErrors();
    attemptTimes.length = 0;
    attemptOptions.length = 0;
    const before = { requests: seen.requests, connections: seen.connections() };
    onRetryTimer = failOnRetry(label);
    const got = await sendTo(port, path, method);
    onRetryTimer = waitForReal;
    if (got.status !== 200) fail(label + ': must be answered, status ' + got.status + ' ' + got.body);
    if (method !== 'HEAD' && got.body !== '"ok"') fail(label + ': body ' + got.body);
    // The kept connection, which is closed, and the new one sent at once.
    assertAttempts(attemptTimes, 2, label);
    if (attemptOptions[0].agent !== backendAgent) fail(label + ': the first attempt must take the kept connection of the pool');
    if (attemptOptions[1].agent !== false) fail(label + ': the resend must take a new connection');
    if (seen.requests !== before.requests + 2) fail(label + ': it must go out on the kept connection first, the backend got ' + (seen.requests - before.requests));
    if (seen.connections() !== before.connections + 1) fail(label + ': one new connection for the resend, the backend saw ' + (seen.connections() - before.connections));
    if (warnLines.length !== 1 || !warnLines[0].includes('reused connection closed, sent again ' + method + ' ')) {
      fail(label + ': one line for the resend: ' + JSON.stringify(warnLines));
    }
    if (errorLines.length !== 0) fail(label + ': must not log an error: ' + JSON.stringify(errorLines));
    const record = await takeRecord(label);
    if (record.row !== '200 ANY /*') fail(label + ': it did not wait, its record names ' + record.row);
    assertNoneWaiting(label);
  }

  // A read that finds the kept connection closed and is not on the list: it
  // goes out on the kept connection, which was made, so it is not sent a
  // second time: one attempt, one request at the backend, no new connection,
  // and the 503 at once.
  async function assertNotSentAgain(label, seen, method, path) {
    await seen.leaveKept(label);
    clearErrors();
    attemptTimes.length = 0;
    attemptOptions.length = 0;
    const before = { requests: seen.requests, connections: seen.connections() };
    onRetryTimer = failOnRetry(label);
    const got = await sendTo(port, path, method);
    onRetryTimer = waitForReal;
    // A HEAD has no body to compare.
    if (method === 'HEAD' && got.status !== 503) fail(label + ': status ' + got.status);
    if (method !== 'HEAD') assertUnavailable(got, label);
    assertAttempts(attemptTimes, 1, label);
    if (attemptOptions[0].agent !== backendAgent) fail(label + ': the attempt must take the kept connection of the pool');
    if (seen.requests !== before.requests + 1) fail(label + ': the backend must get it at most once, got ' + (seen.requests - before.requests));
    if (seen.connections() !== before.connections) fail(label + ': no new connection, the backend saw ' + (seen.connections() - before.connections));
    if (warnLines.length !== 0) fail(label + ': nothing is sent again, so no such line: ' + JSON.stringify(warnLines));
    assertOneErrorLine(label, new RegExp('^proxy error ' + method + ' \\S+ reused=true retry=false after=0ms not-repeated (socket hang up|read ECONNRESET)$'));
    const record = await takeRecord(label);
    if (record.row !== '503 ANY /*') fail(label + ': it did not wait, its record names ' + record.row);
    assertNoneWaiting(label);
  }

  // Runs a case with the default window of the deployment.
  async function withDefaultWindow(run) {
    const { DEFAULT_BACKEND_RETRY_WINDOW_MS } = dist('config/config.js');
    config.backendRetryWindowMs = DEFAULT_BACKEND_RETRY_WINDOW_MS;
    try {
      await run(DEFAULT_BACKEND_RETRY_WINDOW_MS);
    } finally {
      config.backendRetryWindowMs = RETRY_WINDOW_MS;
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

  // A kept connection that is used again sends a part of an answer and closes:
  // a part of the head, or the whole head and a part of the body. The client
  // gets the 503 and nothing of the broken answer, and the backend is reached
  // exactly once, for an unlisted read and for a listed one alike: after an
  // answer byte nothing is sent again.
  add('a kept connection that sent part of an answer: the read reaches the backend exactly once', async () => {
    const BEGUN_BODY = 'HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 64\r\n\r\n{"partial":';
    let requests = 0;
    let part = BEGUN_ANSWER;
    const broken = rawBackend((c, index) => {
      requests += 1;
      if (index === 0) c.write(KEPT_ANSWER);
      else c.write(part, () => setTimeout(() => c.destroy(), 20));
    });
    await listen(broken, backendPort);
    try {
      for (const [what, bytes, line] of [
        ['a part of the head', BEGUN_ANSWER, 'reused=true retry=false after=\\d+ms (not-repeated )?\\S'],
        ['the head and a part of the body', BEGUN_BODY, 'upstream closed before the end of its answer$'],
      ]) {
        for (const [kind, path] of [
          ['an unlisted GET', UNLISTED],
          ['a listed GET', LISTED],
        ]) {
          const label = kind + ' on a kept connection that sent ' + what;
          part = bytes;
          backendAgent.destroy();
          const first = await send(port, 'OPTIONS');
          if (first.status !== 200) fail(label + ': the request that leaves a kept connection, status ' + first.status);
          if (!(await waitFor(() => Object.values(backendAgent.freeSockets).flat().length === 1))) fail(label + ': one connection must be kept in the pool');
          await sleep(20);
          clearErrors();
          attemptTimes.length = 0;
          attemptOptions.length = 0;
          requests = 0;
          const connections = broken.sockets.length;
          onRetryTimer = failOnRetry(label);
          const got = await sendTo(port, path, 'GET');
          onRetryTimer = waitForReal;
          // The 503 of this process, whole, and no byte of the broken answer.
          assertUnavailable(got, label);
          if (got.body.includes('partial')) fail(label + ': the client must get nothing of the broken answer: ' + got.body);
          assertAttempts(attemptTimes, 1, label);
          if (attemptOptions[0].agent !== backendAgent) fail(label + ': the attempt must take the kept connection of the pool');
          if (requests !== 1) fail(label + ': the backend must be reached exactly once, got ' + requests);
          if (broken.sockets.length !== connections) fail(label + ': no new connection, the backend saw ' + (broken.sockets.length - connections));
          if (warnLines.length !== 0) fail(label + ': must not be sent again: ' + JSON.stringify(warnLines));
          assertOneErrorLine(label, new RegExp('^proxy error GET \\S+ ' + line));
          const record = await takeRecord(label);
          if (record.row !== '503 ANY /*') fail(label + ': it did not wait, its record names ' + record.row);
          assertNoneWaiting(label);
        }
      }
    } finally {
      onRetryTimer = waitForReal;
      await closeRaw(broken);
      backendAgent.destroy();
    }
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
  if(opts.port===${zeroBackendPort} && opts.path!=='/version') attempts+=1;
  return httpRequest.call(this,opts,...rest);
};
const lines=[];
console.error=(...args)=>{ const line=args.join(' '); if (!line.startsWith('response-time ')) lines.push(line); };
support.loadFrontApi().then((s)=>s.server.listen(0,'127.0.0.1',()=>{
  s.app.get(support.dist('forward/backend-outage.service.js').BackendOutageService).now=()=>0;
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
  if(opts.port===${unrefBackendPort} && opts.path!=='/version') attempts+=1;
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

  // The value of BACKEND_REPEATABLE_READS: its form, what a malformed
  // entry says, and how a path is compared. The list allows something, so only
  // a path that is plainly the listed one is on it.
  // The one rule every resend asks, for every combination of what it is told:
  // only a bodyless read without an answer byte whose client still waits, and
  // of these only one whose connection was never made or which is on the list.
  add('one rule decides whether a request is sent again', async () => {
    const { maySendAgain } = forwardJs;
    const flags = ['isBodylessRead', 'isConnectionMade', 'isRepeatable', 'hasAnswerByte', 'isClientWaiting'];
    for (let bits = 0; bits < 1 << flags.length; bits += 1) {
      const attempt = Object.fromEntries(flags.map((flag, index) => [flag, (bits & (1 << index)) !== 0]));
      const expected = attempt.isBodylessRead && !attempt.hasAnswerByte && attempt.isClientWaiting && (!attempt.isConnectionMade || attempt.isRepeatable);
      if (maySendAgain(attempt) !== expected) fail('maySendAgain(' + JSON.stringify(attempt) + ') must be ' + expected);
    }
    // The cases by name.
    const read = { isBodylessRead: true, isConnectionMade: true, isRepeatable: false, hasAnswerByte: false, isClientWaiting: true };
    if (maySendAgain(read)) fail('an unlisted read whose connection was made must not be sent again');
    if (!maySendAgain({ ...read, isRepeatable: true })) fail('a listed read whose connection was made may be sent again');
    if (!maySendAgain({ ...read, isConnectionMade: false })) fail('a read whose connection was never made may be sent again');
    if (maySendAgain({ ...read, isConnectionMade: false, isBodylessRead: false })) fail('a request with a body is never sent again');
    if (maySendAgain({ ...read, isRepeatable: true, hasAnswerByte: true })) fail('nothing is sent again after an answer byte');
    if (maySendAgain({ ...read, isRepeatable: true, isClientWaiting: false })) fail('nothing is sent again for a client that left');
  });

  add('the list of the reads that may be sent again', async () => {
    const label = 'the list';
    const { parseRepeatablePaths, isRepeatableRead, describeRepeatablePaths, REPEATABLE_PATHS_ENV } = repeatable;
    if (REPEATABLE_PATHS_ENV !== 'BACKEND_REPEATABLE_READS') fail(label + ': the value is BACKEND_REPEATABLE_READS, not ' + REPEATABLE_PATHS_ENV);
    const list = parseRepeatablePaths(REPEATABLE_PATHS);
    if (JSON.stringify(Object.keys(list)) !== '["entries"]' || list.entries.length !== 3) fail(label + ': three entries and nothing else: ' + JSON.stringify(list));
    const expect = (of, method, target, isListed, why) => {
      if (isRepeatableRead(of, method, target) !== isListed) fail(`${label}: ${method} ${target} must ${isListed ? '' : 'not '}be listed (${why})`);
    };

    expect(list, 'GET', LISTED, true, 'the entry itself');
    expect(list, 'HEAD', LISTED, true, 'a HEAD counts as the GET of its path');
    // The one place that names the methods the list can allow.
    if (JSON.stringify(repeatable.LISTABLE_METHODS) !== '["GET","HEAD"]') fail(label + ': the list allows a GET and a HEAD: ' + JSON.stringify(repeatable.LISTABLE_METHODS));
    for (const method of ['OPTIONS', 'POST', 'PUT', 'PATCH', 'DELETE', 'get', undefined]) {
      expect(list, method, LISTED, false, 'only a GET or HEAD is ever on the list');
    }
    // An OPTIONS is not on the list and is sent again like a listed read,
    // whatever its path and whatever the list holds. The one place that names
    // such a method.
    const { isSentLikeListed, SENT_LIKE_LISTED_METHODS } = repeatable;
    if (JSON.stringify(SENT_LIKE_LISTED_METHODS) !== '["OPTIONS"]') fail(label + ': an OPTIONS is sent again like a listed read: ' + JSON.stringify(SENT_LIKE_LISTED_METHODS));
    const nothing = parseRepeatablePaths(undefined);
    for (const of of [list, nothing]) {
      for (const target of [LISTED, UNLISTED, UNLISTED + '?x=1', '/V9/Made-Up', '*', '/']) {
        if (!isSentLikeListed(of, 'OPTIONS', target)) fail(label + ': OPTIONS ' + target + ' must be sent again like a listed read');
      }
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'options', undefined]) {
        if (isSentLikeListed(of, method, LISTED)) fail(label + ': ' + method + ' must not be sent again like a listed read');
      }
      if (isSentLikeListed(of, 'GET', UNLISTED) || isSentLikeListed(of, 'HEAD', UNLISTED)) fail(label + ': an unlisted GET or HEAD is not sent again like a listed read');
    }
    if (!isSentLikeListed(list, 'GET', LISTED) || !isSentLikeListed(list, 'HEAD', LISTED + '?x=1')) fail(label + ': a listed GET or HEAD is sent again');
    if (isSentLikeListed(nothing, 'GET', LISTED)) fail(label + ': without the list no GET is sent again like a listed read');
    // The query string is no part of the path.
    for (const [target, why] of [
      [LISTED + '?x=1', 'a query string'],
      [LISTED + '?next=/v9/made-up/unlisted&a=%2F', 'a query string that holds a path'],
      [LISTED + '?', 'an empty query string'],
      [LISTED + '#part', 'a fragment'],
    ]) {
      expect(list, 'GET', target, true, why);
      expect(list, 'HEAD', target, true, why);
      expect(list, 'OPTIONS', target, false, 'an OPTIONS, ' + why);
    }
    // No other spelling of a listed path is on the list: the comparison is
    // exact, also in upper and lower case, and nothing is decoded or folded.
    for (const [target, why] of [
      ['/V1/Other', 'upper case'],
      ['/v1/OTHER', 'upper case in one segment'],
      ['/v1/Other?x=1', 'upper case before a query string'],
      [LISTED + '/', 'a slash at the end'],
      ['//v1/other', 'a repeated slash at the start'],
      ['/v1//other', 'a repeated slash'],
      ['/v1/%6fther', 'percent-encoding'],
      ['/v1/%4Fther', 'percent-encoding of an upper-case letter'],
      ['/%76%31/other', 'percent-encoding of a whole segment'],
      ['/v1/other%2F', 'an escaped slash'],
      ['/v1/%zz', 'an escape that cannot be decoded'],
      ['/v1/./other', 'a dot segment'],
      ['/v1/x/../other', 'a dot segment'],
      ['/v1/other/..', 'a dot segment at the end'],
      ['/v1/other;x=1', 'a path parameter'],
      ['/v1/other x', 'a space'],
      ['/v1/other\\', 'a backslash'],
      ['v1/other', 'no slash at the start'],
      ['http://elsewhere.test/v1/other', 'an absolute target'],
      ['*', 'the target of an OPTIONS for the whole server'],
      ['', 'an empty target'],
      ['/', 'the root'],
      ['/v1', 'the path above'],
      [LISTED + '/more', 'a path below'],
      ['/v1/othe', 'a shorter segment'],
      ['/v1/other2', 'a longer segment'],
      ['/other', 'the last segment alone'],
      [UNLISTED, 'another path'],
      [UNLISTED + '?next=' + LISTED, 'another path whose query holds a listed one'],
    ]) {
      expect(list, 'GET', target, false, why);
      expect(list, 'HEAD', target, false, why);
      expect(list, 'OPTIONS', target, false, why);
    }

    // `*` is exactly one plain segment, in upper or lower case.
    expect(list, 'GET', '/x/one/a/two', true, '* is one segment');
    expect(list, 'GET', '/x/one/A-b_c.9~/two?q=1', true, '* is one segment of letters, digits, . _ ~ -');
    expect(list, 'GET', '/x/one/two', false, '* is not no segment');
    expect(list, 'GET', '/x/one//two', false, '* is not an empty segment');
    expect(list, 'GET', '/x/one/a/b/two', false, '* is not two segments');
    expect(list, 'GET', '/x/one/a%2Fb/two', false, '* is no segment with an escape');
    expect(list, 'GET', '/x/one/../two', false, '* is no dot segment');
    expect(list, 'GET', '/x/one/a/two/more', false, 'nothing below the entry');
    expect(list, 'GET', '/X/one/a/two', false, 'the fixed segments of an entry with * are compared exactly');
    expect(list, 'GET', '/x/one/a/Two', false, 'the fixed segments of an entry with * are compared exactly');

    // `/**` at the end is one or more plain segments below.
    expect(list, 'GET', '/v9/made-up/below/a', true, '/** is one segment below');
    expect(list, 'GET', '/v9/made-up/below/a/B/c', true, '/** is several segments below');
    expect(list, 'GET', '/v9/made-up/below', false, '/** is not the path itself');
    expect(list, 'GET', '/v9/made-up/below/', false, '/** is not an empty segment below');
    expect(list, 'GET', '/v9/made-up/below/a/', false, '/** is no path with a slash at the end');
    expect(list, 'GET', '/v9/made-up/below/a/../b', false, '/** is no path with a dot segment');
    expect(list, 'GET', '/v9/made-up/below/a%2e', false, '/** is no path with an escape');
    expect(list, 'GET', '/v9/Made-Up/below/a', false, 'the fixed segments of an entry with /** are compared exactly');
    const everything = parseRepeatablePaths('/**');
    expect(everything, 'GET', '/a', true, '/** alone is every plain path with a segment');
    expect(everything, 'HEAD', '/a/B/c', true, '/** alone is every plain path with a segment');
    expect(everything, 'OPTIONS', '/a', false, '/** alone is no OPTIONS');
    expect(everything, 'GET', '/', false, '/** alone is not the root');
    expect(everything, 'GET', '/a//b', false, '/** alone is no path with an empty segment');
    expect(everything, 'POST', '/a', false, '/** alone is no request with another method');
    const mixed = parseRepeatablePaths('/a/*/c/**,/*');
    expect(mixed, 'GET', '/a/b/c/d', true, '* and /** in one entry');
    expect(mixed, 'GET', '/a/b/c', false, '* and /** in one entry, nothing below');
    expect(mixed, 'GET', '/anything', true, '/* is every path of one segment');
    expect(mixed, 'GET', '/a/b', false, '/* is not two segments');

    // Without a value nothing is on the list.
    for (const missing of [undefined, '', '  \n\t ']) {
      const none = parseRepeatablePaths(missing);
      if (none.entries.length !== 0) fail(label + ': a missing value lists nothing: ' + JSON.stringify(missing));
      for (const method of ['GET', 'HEAD', 'OPTIONS', 'POST']) {
        expect(none, method, LISTED, false, 'no value');
        expect(none, method, '/', false, 'no value');
      }
    }
    // The line of the start: the name and the number of the accepted entries,
    // in one fixed wording a deployment checks its rollout against.
    const unset = describeRepeatablePaths(parseRepeatablePaths(undefined));
    if (unset !== 'BACKEND_REPEATABLE_READS: entries accepted: 0') fail(label + ': the line without a value: ' + unset);
    if (describeRepeatablePaths(list) !== 'BACKEND_REPEATABLE_READS: entries accepted: 3') {
      fail(label + ': the line with a value: ' + describeRepeatablePaths(list));
    }
    if (describeRepeatablePaths(parseRepeatablePaths('/a')) !== 'BACKEND_REPEATABLE_READS: entries accepted: 1') fail(label + ': the line with one entry');

    // What the value may look like beside its entries: white space and line
    // breaks around an entry are ignored, and entries that overlap are each
    // accepted.
    const spaced = parseRepeatablePaths('\n  /a/b ,\t/a/* ,\r\n /a/** \n');
    if (spaced.entries.length !== 3) fail(label + ': white space around an entry is ignored and overlapping entries are each accepted: ' + JSON.stringify(spaced));
    expect(spaced, 'GET', '/a/b', true, 'white space around an entry');

    // A malformed entry is named by its position and its reason. The list has
    // no exception: an entry with `!` is malformed.
    for (const [value, position, entry, reason] of [
      ['/a,,/b', 2, '', 'is empty'],
      ['/a,', 2, '', 'is empty'],
      [',', 1, '', 'is empty'],
      ['/a, ,/b', 2, '', 'is empty'],
      ['/a, /b, /a', 3, '/a', 'is entry 1 once more'],
      ['/a/*,/b,\n/a/*', 3, '/a/*', 'is entry 1 once more'],
      ['/a,/a', 2, '/a', 'is entry 1 once more'],
      ['/A, /a, /A', 3, '/A', 'is entry 1 once more'],
      ['/a/ b', 1, '/a/ b', 'has a segment that is not *, ** at the end, or of A-Z a-z 0-9 . _ ~ -'],
      ['/a, !/a/b', 2, '!/a/b', 'is an exception, which this list does not have'],
      ['!/a', 1, '!/a', 'is an exception, which this list does not have'],
      ['/a/**, !', 2, '!', 'is an exception, which this list does not have'],
      ['!!/a', 1, '!!/a', 'is an exception, which this list does not have'],
      ['a/b', 1, 'a/b', 'does not start with /'],
      ['*', 1, '*', 'does not start with /'],
      ['/a?x=1', 1, '/a?x=1', 'holds a query, ?, # or %'],
      ['/a#b', 1, '/a#b', 'holds a query, ?, # or %'],
      ['/a/%62', 1, '/a/%62', 'holds a query, ?, # or %'],
      ['/a//b', 1, '/a//b', 'has an empty segment'],
      ['/a/', 1, '/a/', 'has an empty segment'],
      ['/', 1, '/', 'has an empty segment'],
      ['/a/../b', 1, '/a/../b', 'has a dot segment'],
      ['/a/.', 1, '/a/.', 'has a dot segment'],
      ['/a/**/b', 1, '/a/**/b', 'has ** before its last segment'],
      ['/a/b*', 1, '/a/b*', 'has a segment that is not *, ** at the end, or of A-Z a-z 0-9 . _ ~ -'],
      ['/a/***', 1, '/a/***', 'has a segment that is not *, ** at the end, or of A-Z a-z 0-9 . _ ~ -'],
      ['/a b', 1, '/a b', 'has a segment that is not *, ** at the end, or of A-Z a-z 0-9 . _ ~ -'],
      ['/a/b!', 1, '/a/b!', 'has a segment that is not *, ** at the end, or of A-Z a-z 0-9 . _ ~ -'],
      ['/a/b, /c/d;e', 2, '/c/d;e', 'has a segment that is not *, ** at the end, or of A-Z a-z 0-9 . _ ~ -'],
      ['/ok,\n /Upper/Cäse', 2, '/Upper/Cäse', 'has a segment that is not *, ** at the end, or of A-Z a-z 0-9 . _ ~ -'],
    ]) {
      let message = null;
      try {
        parseRepeatablePaths(value);
      } catch (err) {
        message = err.message;
      }
      const expected = `entry ${position} ${JSON.stringify(entry)} ${reason}`;
      if (message !== expected) fail(`${label}: ${JSON.stringify(value)} must be refused with "${expected}", got ${JSON.stringify(message)}`);
    }
    // An entry is written exactly as the clients send the path: upper-case
    // letters are allowed, the comparison is letter for letter, nothing is
    // folded, and two entries that differ only in case are two entries.
    const CASED = '/v9/Made-Up/camelCase';
    const cased = parseRepeatablePaths(CASED + ', /v9/made-up/camelcase, /v9/Cased/*/fixedPart, /V9/Below/**');
    if (cased.entries.length !== 4) fail(label + ': entries with upper-case letters are accepted, also two that differ only in case: ' + JSON.stringify(cased));
    if (describeRepeatablePaths(cased) !== 'BACKEND_REPEATABLE_READS: entries accepted: 4') fail(label + ': the line counts every entry: ' + describeRepeatablePaths(cased));
    expect(cased, 'GET', CASED, true, 'an entry with upper-case letters, as it is written');
    expect(cased, 'HEAD', CASED + '?x=1', true, 'an entry with upper-case letters, as it is written');
    expect(cased, 'GET', '/v9/made-up/camelcase', true, 'the entry in lower case is an entry of its own');
    expect(cased, 'GET', '/v9/Made-Up/camelcase', false, 'another spelling of the last segment');
    expect(cased, 'GET', '/v9/made-up/camelCase', false, 'another spelling of a middle segment');
    expect(cased, 'GET', '/V9/MADE-UP/CAMELCASE', false, 'all in upper case');
    expect(cased, 'GET', '/V9/Made-Up/camelCase', false, 'another spelling of the first segment');
    expect(cased, 'GET', '/v9/Cased/anyThing/fixedPart', true, '* between fixed segments with upper-case letters');
    expect(cased, 'GET', '/v9/Cased/anyThing/fixedpart', false, 'a fixed segment after * in another spelling');
    expect(cased, 'GET', '/V9/Below/a/B', true, '/** below fixed segments with upper-case letters');
    expect(cased, 'GET', '/v9/below/a/B', false, '/** below fixed segments in another spelling');
    const onlyCased = parseRepeatablePaths(CASED);
    expect(onlyCased, 'GET', CASED, true, 'the one entry');
    expect(onlyCased, 'GET', CASED.toLowerCase(), false, 'lower case of an entry with upper-case letters');
    expect(onlyCased, 'GET', CASED.toUpperCase(), false, 'upper case of an entry with upper-case letters');

    // Nothing of the value but the entry itself.
    try {
      parseRepeatablePaths('/first/kept, /Second?, /third/kept');
      fail(label + ': a malformed entry must be refused');
    } catch (err) {
      if (/first|third|kept/.test(err.message)) fail(label + ': the message must name the malformed entry only: ' + err.message);
    }
  });

  // The start reads the list once: one line says how many entries it has, or
  // that no read is sent again without it, and a malformed entry ends the start.
  add('the start reads and checks the list', async () => {
    const label = 'the start';
    const boot = (value) => {
      const env = { ...process.env, BACKEND_URL: 'http://127.0.0.1:9', SQL_HOST: '', PORT: '0', BIND: '127.0.0.1' };
      delete env.BACKEND_REPEATABLE_READS;
      delete env.FRONT_API_EXIT_AFTER_BOOT;
      if (value !== undefined) env.BACKEND_REPEATABLE_READS = value;
      const script = `require(${JSON.stringify(mainJs)}).bootstrap().then((app) => {
  const { FRONT_API_CONFIG } = require(${JSON.stringify(require.resolve(mainJs.replace(/main\.js$/, 'config/boot.module.js')))});
  process.stdout.write('\\nENTRIES=' + app.get(FRONT_API_CONFIG).repeatablePaths.entries.length + '\\n');
  process.exit(0);
});`;
      return spawnSync(process.execPath, ['-e', script], { env, encoding: 'utf8', timeout: 30000 });
    };
    const lineOf = (run) => run.stdout.split('\n').filter((line) => line.startsWith('BACKEND_REPEATABLE_READS'));

    for (const missing of [undefined, '', ' \n ']) {
      const run = boot(missing);
      if (run.status !== 0) fail(label + ': must start without the value: ' + (run.stderr || run.status));
      const lines = lineOf(run);
      if (lines.length !== 1 || lines[0] !== 'BACKEND_REPEATABLE_READS: entries accepted: 0') {
        fail(label + ': one line must name the value and 0 accepted entries: ' + JSON.stringify(lines));
      }
      if (!run.stdout.includes('ENTRIES=0\n')) fail(label + ': without the value nothing is listed');
    }

    const set = boot(REPEATABLE_PATHS);
    if (set.status !== 0) fail(label + ': must start with the value: ' + (set.stderr || set.status));
    if (JSON.stringify(lineOf(set)) !== JSON.stringify(['BACKEND_REPEATABLE_READS: entries accepted: 3'])) {
      fail(label + ': one line must name the number of entries: ' + JSON.stringify(lineOf(set)));
    }
    if (!set.stdout.includes('ENTRIES=3\n')) fail(label + ': with the value its entries are listed');

    // Upper-case letters in an entry, and two entries that differ only in
    // case: accepted and counted.
    const mixed = boot('/first/kept, /First/Kept, /v9/Made-Up/camelCase');
    if (mixed.status !== 0) fail(label + ': must start with upper-case letters in an entry: ' + (mixed.stderr || mixed.status));
    if (JSON.stringify(lineOf(mixed)) !== JSON.stringify(['BACKEND_REPEATABLE_READS: entries accepted: 3'])) {
      fail(label + ': entries with upper-case letters are counted: ' + JSON.stringify(lineOf(mixed)));
    }
    // Ten entries, as a deployment checks them.
    const ten = boot(Array.from({ length: 10 }, (unused, index) => '/v9/made-up/entry' + index).join(','));
    if (JSON.stringify(lineOf(ten)) !== JSON.stringify(['BACKEND_REPEATABLE_READS: entries accepted: 10'])) {
      fail(label + ': the line for ten entries: ' + JSON.stringify(lineOf(ten)));
    }

    for (const [value, message] of [
      ['/first/kept, /Second;, /third/kept', 'BACKEND_REPEATABLE_READS: entry 2 "/Second;" has a segment that is not *, ** at the end, or of A-Z a-z 0-9 . _ ~ -\n'],
      ['/first/kept, !/first/kept/not, /third/kept', 'BACKEND_REPEATABLE_READS: entry 2 "!/first/kept/not" is an exception, which this list does not have\n'],
      ['/first/kept,,/third/kept', 'BACKEND_REPEATABLE_READS: entry 2 "" is empty\n'],
      ['/first/kept,', 'BACKEND_REPEATABLE_READS: entry 2 "" is empty\n'],
      ['/first/kept, /third/kept, /first/kept', 'BACKEND_REPEATABLE_READS: entry 3 "/first/kept" is entry 1 once more\n'],
    ]) {
      const bad = boot(value);
      if (bad.status !== 1) fail(label + ': a malformed entry must end the start, ended with ' + bad.status + ': ' + JSON.stringify(value));
      if (!bad.stderr.includes(message)) fail(label + ': the start must say which entry is malformed and why: ' + bad.stderr);
      if (/first|third/.test((bad.stderr + bad.stdout).replace(message, ''))) fail(label + ': the message must name the malformed entry only: ' + bad.stderr);
      if (lineOf(bad).length !== 0) fail(label + ': no line of accepted entries after a malformed entry: ' + JSON.stringify(lineOf(bad)));
      if (bad.stdout.includes('listening')) fail(label + ': nothing may listen after a malformed entry');
    }
  });

  // A listed read whose connection was made and closed without an answer byte
  // is sent again: it is answered as soon as the backend answers, and asked
  // again to the end of the window while it does not.
  add('a listed read is sent again after its connection was made and closed', async () => {
    let requests = 0;
    let closed = 0;
    const back = http.createServer((req, res) => {
      requests += 1;
      if (requests <= closed) {
        req.socket.destroy();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', 'x-backend': 'again' });
      res.end(req.method === 'HEAD' ? undefined : '{"again":true}');
    });
    await listen(back, backendPort);
    for (const [method, path] of [
      ['GET', LISTED],
      ['HEAD', LISTED],
      ['GET', LISTED + '?x=1'],
      ['GET', '/x/one/Any/two'],
      ['GET', '/v9/made-up/below/a/b'],
      // An OPTIONS without a body is sent again like a listed read, whatever
      // its path.
      ['OPTIONS', UNLISTED],
      ['OPTIONS', LISTED],
      ['OPTIONS', '/V9/Made-Up/other?x=1'],
    ]) {
      const label = method + ' ' + path + ' closed once before an answer byte';
      clearErrors();
      attemptTimes.length = 0;
      attemptOptions.length = 0;
      requests = 0;
      closed = 1;
      onRetryTimer = retryAtOnce;
      const got = await sendTo(port, path, method);
      onRetryTimer = waitForReal;
      if (got.status !== 200 || got.headers['x-backend'] !== 'again') fail(label + ': must be answered by the second attempt, status ' + got.status);
      if (method !== 'HEAD' && got.body !== '{"again":true}') fail(label + ': body ' + got.body);
      assertAttempts(attemptTimes, 2, label);
      if (requests !== 2) fail(label + ': the backend must get it twice, got ' + requests);
      // No read takes a connection of its own: both attempts go to the pool.
      if (attemptOptions.some((options) => options.agent !== backendAgent)) fail(label + ': no attempt may leave the pool of the kept connections');
      if (errorLines.length !== 0) fail(label + ': must not log an error: ' + JSON.stringify(errorLines));
      const record = await takeRecord(label);
      if (record.row !== '200 WAITED /*') fail(label + ': it waited, its record names ' + record.row);
      assertNoneWaiting(label);
      backendAgent.destroy();
    }

    const label = 'a listed GET whose every connection is closed before an answer byte';
    clearErrors();
    attemptTimes.length = 0;
    requests = 0;
    closed = Infinity;
    const { got, waitedFor, requested } = await sendThroughOutage(label, 'GET', LISTED);
    assertUnavailable(got, label);
    if (waitedFor !== RETRY_WINDOW_MS) fail(label + ': must be asked again to the end of the window, waited ' + waitedFor);
    if (requests !== requested.length + 1) fail(label + ': every attempt reaches the backend, got ' + requests + ' of ' + (requested.length + 1));
    assertOneErrorLine(label, /^proxy error GET \/v1\/other reused=false retry=true after=1200ms (socket hang up|read ECONNRESET)$/);
    assertNoneWaiting(label);
    await close(back);
  });

  // A read that is not on the list and whose connection was made and closed
  // without an answer byte may have run: it gets the 503 at once and reaches
  // the backend exactly once. So does every other spelling of a listed path,
  // and so does an OPTIONS with a body, which is a request with a body.
  add('an unlisted read is not sent again once its connection was made', async () => {
    let requests = 0;
    const breaking = http.createServer((req) => {
      requests += 1;
      req.socket.destroy();
    });
    await listen(breaking, backendPort);
    for (const [method, path] of [
      ['GET', UNLISTED],
      ['HEAD', UNLISTED],
      ['GET', UNLISTED + '?next=' + LISTED],
      ['GET', '/V1/Other'],
      ['GET', LISTED + '/'],
      ['GET', LISTED + '/more'],
      ['GET', '/x/one/two'],
      ['GET', '/v9/made-up/below'],
    ]) {
      const label = method + ' ' + path + ' closed before an answer byte';
      clearErrors();
      attemptTimes.length = 0;
      requests = 0;
      onRetryTimer = failOnRetry(label);
      const got = await sendTo(port, path, method);
      onRetryTimer = waitForReal;
      // The answer to a HEAD has no body.
      if (method !== 'HEAD') assertUnavailable(got, label);
      else if (got.status !== 503 || got.headers['retry-after'] !== '30') fail(label + ': status ' + got.status);
      assertAttempts(attemptTimes, 1, label);
      if (requests !== 1) fail(label + ': the backend must get it exactly once, got ' + requests);
      assertOneErrorLine(label, /^proxy error (GET|HEAD|OPTIONS) \/[a-zA-Z0-9]+\/[a-zA-Z-]+ reused=false retry=false after=0ms not-repeated (socket hang up|read ECONNRESET)$/);
      if (warnLines.length !== 0) fail(label + ': must not warn: ' + JSON.stringify(warnLines));
      // It did not wait, so it is judged like every other forwarded request.
      const record = await takeRecord(label);
      if (record.row !== '503 ANY /*') fail(label + ': its record names ' + record.row);
      assertNoneWaiting(label);
    }
    // An OPTIONS with a body is a request with a body: never sent again, on a
    // listed path or another one.
    for (const path of [UNLISTED, LISTED]) {
      const label = 'OPTIONS with a body ' + path + ' closed before an answer byte';
      clearErrors();
      attemptTimes.length = 0;
      requests = 0;
      onRetryTimer = failOnRetry(label);
      const got = await sendTo(port, path, 'OPTIONS', { 'content-type': 'application/json', 'content-length': '7' }, '{"a":1}');
      onRetryTimer = waitForReal;
      assertUnavailable(got, label);
      assertAttempts(attemptTimes, 1, label);
      if (requests !== 1) fail(label + ': the backend must get it exactly once, got ' + requests);
      assertOneErrorLine(label, /^proxy error OPTIONS \/v[0-9]\/[a-z-]+ reused=false retry=false after=\d+ms (?!not-repeated)\S/);
      if (warnLines.length !== 0) fail(label + ': must not warn: ' + JSON.stringify(warnLines));
      const record = await takeRecord(label);
      if (record.row !== '503 ANY /*') fail(label + ': its record names ' + record.row);
      assertNoneWaiting(label);
    }
    await close(breaking);
  });

  // An entry with an upper-case letter, written as the clients send the path:
  // that path is on the list and is sent again after its connection was made
  // and closed. The same path in another spelling is not on the list and
  // reaches the backend exactly once.
  add('an entry with an upper-case letter: the path as written is sent again, another spelling is not', async () => {
    const CASED = '/v9/Made-Up/camelCase';
    const listed = config.repeatablePaths;
    config.repeatablePaths = repeatable.parseRepeatablePaths(CASED);
    let requests = 0;
    let closed = 0;
    const back = http.createServer((req, res) => {
      requests += 1;
      if (requests <= closed) {
        req.socket.destroy();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', 'x-backend': 'again' });
      res.end(req.method === 'HEAD' ? undefined : '{"again":true}');
    });
    await listen(back, backendPort);
    try {
      for (const [method, path] of [
        ['GET', CASED],
        ['HEAD', CASED],
        ['GET', CASED + '?x=1'],
      ]) {
        const label = method + ' ' + path + ', listed with its upper-case letters, closed once before an answer byte';
        clearErrors();
        attemptTimes.length = 0;
        requests = 0;
        closed = 1;
        onRetryTimer = retryAtOnce;
        const got = await sendTo(port, path, method);
        onRetryTimer = waitForReal;
        if (got.status !== 200 || got.headers['x-backend'] !== 'again') fail(label + ': must be answered by the second attempt, status ' + got.status);
        assertAttempts(attemptTimes, 2, label);
        if (requests !== 2) fail(label + ': the backend must get it twice, got ' + requests);
        if (errorLines.length !== 0) fail(label + ': must not log an error: ' + JSON.stringify(errorLines));
        const record = await takeRecord(label);
        if (record.row !== '200 WAITED /*') fail(label + ': it waited, its record names ' + record.row);
        assertNoneWaiting(label);
        backendAgent.destroy();
      }
      for (const path of ['/v9/made-up/camelcase', '/v9/Made-Up/camelcase', '/v9/made-up/camelCase', '/V9/MADE-UP/CAMELCASE']) {
        const label = 'GET ' + path + ', another spelling of the entry, closed before an answer byte';
        clearErrors();
        attemptTimes.length = 0;
        requests = 0;
        closed = 1;
        onRetryTimer = failOnRetry(label);
        const got = await sendTo(port, path, 'GET');
        onRetryTimer = waitForReal;
        assertUnavailable(got, label);
        assertAttempts(attemptTimes, 1, label);
        if (requests !== 1) fail(label + ': the backend must get it exactly once, got ' + requests);
        assertOneErrorLine(label, /^proxy error GET \/[vV]9\/[A-Za-z-]+ reused=false retry=false after=0ms not-repeated (socket hang up|read ECONNRESET)$/);
        const record = await takeRecord(label);
        if (record.row !== '503 ANY /*') fail(label + ': its record names ' + record.row);
        assertNoneWaiting(label);
        backendAgent.destroy();
      }
    } finally {
      onRetryTimer = waitForReal;
      config.repeatablePaths = listed;
      await close(back);
      backendAgent.destroy();
    }
  });

  // While the connect itself fails no connection was made and the backend got
  // nothing: also an unlisted read is asked again, to the end of the window or
  // until the backend answers.
  add('an unlisted read is asked again while its connect fails', async () => {
    for (const method of ['GET', 'HEAD', 'OPTIONS']) {
      const label = method + ' of an unlisted path, connection refused';
      clearErrors();
      attemptTimes.length = 0;
      const { got, waitedFor, requested } = await sendThroughOutage(label, method, UNLISTED);
      if (got.status !== 503) fail(label + ': status ' + got.status);
      if (waitedFor !== RETRY_WINDOW_MS) fail(label + ': must be asked again to the end of the window, waited ' + waitedFor);
      assertAttempts(attemptTimes, requested.length + 1, label);
      assertOneErrorLine(label, /^proxy error (GET|HEAD|OPTIONS) \/v9\/made-up reused=false retry=true after=1200ms connect ECONNREFUSED /);
    }
    let requests = 0;
    const back = http.createServer((req, res) => {
      requests += 1;
      res.writeHead(200, { 'content-type': 'application/json', 'x-backend': 'back' });
      res.end('{"back":true}');
    });
    await listen(back, backendPort);
    const label = 'GET of an unlisted path, two failed connects, then answered';
    clearErrors();
    attemptTimes.length = 0;
    failures.push({ code: 'ECONNREFUSED' }, { code: 'ETIMEDOUT' });
    onRetryTimer = retryAtOnce;
    const got = await sendTo(port, UNLISTED, 'GET');
    onRetryTimer = waitForReal;
    await close(back);
    if (got.status !== 200 || got.body !== '{"back":true}') fail(label + ': status ' + got.status + ' ' + got.body);
    assertAttempts(attemptTimes, 3, label);
    if (requests !== 1) fail(label + ': the backend must get it exactly once, got ' + requests);
    if (errorLines.length !== 0) fail(label + ': must not log: ' + JSON.stringify(errorLines));
    assertNoneWaiting(label);
  });

  // A kept connection the backend closed while it was idle fails the next
  // request on it, without any outage. Every bodyless read takes the kept
  // connection, listed or not. A kept connection was made, so the list decides
  // here too: a listed GET or HEAD and an OPTIONS without a body are sent once
  // more, at once, on a new connection; an unlisted GET or HEAD reaches the
  // backend at most once and gets the 503.
  add('a kept connection closed while idle: only a listed read is sent once more', async () => {
    await withClosedKeptConnection('with the list', async (seen) => {
      await assertSentOnceMore('a listed GET after the kept connection closed', seen, 'GET', LISTED);
      await assertNotSentAgain('an unlisted HEAD after the kept connection closed', seen, 'HEAD', UNLISTED);
      await assertNotSentAgain('an unlisted GET after the kept connection closed', seen, 'GET', UNLISTED);
      await assertSentOnceMore('an OPTIONS of an unlisted path after the kept connection closed', seen, 'OPTIONS', UNLISTED);
      await assertSentOnceMore('an OPTIONS of a listed path after the kept connection closed', seen, 'OPTIONS', LISTED);
      await assertNotSentAgain('a GET of another spelling of a listed path', seen, 'GET', LISTED.toUpperCase());
      await assertSentOnceMore('a second listed GET', seen, 'GET', '/x/one/any/two');
    });

    // The backend answers one request and closes every connection after it
    // before an answer byte, the kept one and each new one.
    let requests = 0;
    const closing = rawBackend((c) => {
      requests += 1;
      if (requests === 1) c.write(KEPT_ANSWER);
      else c.destroy();
    });
    const leaveKeptConnection = async (label) => {
      backendAgent.destroy();
      requests = 0;
      const first = await send(port, 'OPTIONS');
      if (first.status !== 200) fail(label + ': the request that leaves a kept connection, status ' + first.status);
      if (!(await waitFor(() => Object.values(backendAgent.freeSockets).flat().length === 1))) fail(label + ': one connection must be kept in the pool');
      // Its record follows its answer at once.
      await sleep(20);
      clearErrors();
      attemptTimes.length = 0;
      attemptOptions.length = 0;
    };
    await listen(closing, backendPort);
    try {
      let label = 'an unlisted GET, kept connection closed, the backend closes every connection';
      await leaveKeptConnection(label);
      onRetryTimer = failOnRetry(label);
      const got = await sendTo(port, UNLISTED, 'GET');
      onRetryTimer = waitForReal;
      assertUnavailable(got, label);
      // The kept connection only: it was made, so nothing is sent after it.
      assertAttempts(attemptTimes, 1, label);
      if (attemptOptions[0].agent !== backendAgent) fail(label + ': the kept connection of the pool');
      if (requests !== 2) fail(label + ': the backend must get it on the kept connection and no more, got ' + (requests - 1));
      if (warnLines.length !== 0) fail(label + ': nothing is sent again, so no such line: ' + JSON.stringify(warnLines));
      assertOneErrorLine(label, /^proxy error GET \/v9\/made-up reused=true retry=false after=0ms not-repeated (socket hang up|read ECONNRESET)$/);
      const record = await takeRecord(label);
      if (record.row !== '503 ANY /*') fail(label + ': it did not wait, its record names ' + record.row);
      assertNoneWaiting(label);

      label = 'a listed GET, kept connection closed, every new connection made and closed';
      await leaveKeptConnection(label);
      const through = await sendThroughOutage(label, 'GET', LISTED);
      assertUnavailable(through.got, label);
      if (through.waitedFor !== RETRY_WINDOW_MS) fail(label + ': must be asked again to the end of the window, waited ' + through.waitedFor);
      // The kept connection, the resend at once, and the attempts of the wait.
      assertAttempts(attemptTimes, through.requested.length + 2, label);
      if (attemptOptions[0].agent !== backendAgent || attemptOptions[1].agent !== false) fail(label + ': the kept connection first, then a new one');
      if (!warnLines.some((line) => line.includes('reused connection closed, sent again GET /v1/other'))) fail(label + ': one line for the resend: ' + JSON.stringify(warnLines));
      assertOneErrorLine(label, /^proxy error GET \/v1\/other reused=false retry=true after=1200ms (socket hang up|read ECONNRESET)$/);
      assertNoneWaiting(label);
    } finally {
      onRetryTimer = waitForReal;
      await closeRaw(closing);
      backendAgent.destroy();
      endOutage();
    }
  });

  // Without the list no GET and no HEAD is sent again once its connection was
  // made, and none after a kept connection that closed while idle. A failed
  // connect is still asked again, and an OPTIONS without a body is sent again
  // like a listed read, with the list or without it.
  add('without the list no read is sent again once its connection was made', async () => {
    const listed = config.repeatablePaths;
    config.repeatablePaths = repeatable.parseRepeatablePaths(undefined);
    try {
      let requests = 0;
      const breaking = http.createServer((req) => {
        requests += 1;
        req.socket.destroy();
      });
      await listen(breaking, backendPort);
      for (const method of ['GET', 'HEAD']) {
        const label = method + ' without the list, closed before an answer byte';
        clearErrors();
        attemptTimes.length = 0;
        requests = 0;
        onRetryTimer = failOnRetry(label);
        const got = await send(port, method);
        onRetryTimer = waitForReal;
        if (got.status !== 503) fail(label + ': status ' + got.status);
        assertAttempts(attemptTimes, 1, label);
        if (requests !== 1) fail(label + ': the backend must get it exactly once, got ' + requests);
        assertOneErrorLine(label, /^proxy error (GET|HEAD|OPTIONS) \/v1\/other reused=false retry=false after=0ms not-repeated /);
        if (warnLines.length !== 0) fail(label + ': must not warn: ' + JSON.stringify(warnLines));
        assertNoneWaiting(label);
      }
      await close(breaking);

      const label = 'GET without the list, connection refused';
      clearErrors();
      const through = await sendThroughOutage(label, 'GET');
      assertUnavailable(through.got, label);
      if (through.waitedFor !== RETRY_WINDOW_MS) fail(label + ': a failed connect must be asked again to the end of the window, waited ' + through.waitedFor);
      assertOneRefusedLine(label);
      endOutage();

      await withClosedKeptConnection('without the list', async (seen) => {
        await assertNotSentAgain('a GET without the list after the kept connection closed', seen, 'GET', LISTED);
        await assertNotSentAgain('a HEAD without the list after the kept connection closed', seen, 'HEAD', LISTED);
        await assertSentOnceMore('an OPTIONS without the list after the kept connection closed', seen, 'OPTIONS', UNLISTED);
      });
    } finally {
      config.repeatablePaths = listed;
    }
  });

  // The forward keeps its connections to the backend in a pool of its own and
  // drops an idle one itself, clearly before a Node.js server closes it by
  // default (5 s, server.keepAliveTimeout): a request is then not written on a
  // connection the other side is just closing. The idle time is the `timeout`
  // of the pool; on a connection in use it ends nothing. The case runs with a
  // short idle time and a backend that never closes a connection itself.
  add('kept connections: an idle one is dropped before a server closes it', async () => {
    const { BACKEND_KEPT_IDLE_MS } = forwardJs;
    const NODE_SERVER_IDLE_MS = 5000;
    if (BACKEND_KEPT_IDLE_MS !== 2500 || BACKEND_KEPT_IDLE_MS > NODE_SERVER_IDLE_MS / 2) {
      fail('the idle time of a kept connection must be 2500 ms, half of what a Node.js server keeps one by default: ' + BACKEND_KEPT_IDLE_MS);
    }
    if (backendAgent === http.globalAgent) fail('the forward must have a pool of its own');
    const { keepAlive, timeout, scheduling } = backendAgent.options;
    if (keepAlive !== true || timeout !== BACKEND_KEPT_IDLE_MS || scheduling !== 'lifo') {
      fail('the pool keeps connections and drops an idle one after BACKEND_KEPT_IDLE_MS: ' + JSON.stringify(backendAgent.options));
    }
    const IDLE = 100;
    const idle = () => Object.values(backendAgent.freeSockets).flat();
    let answerAfterMs = 0;
    const kept = rawBackend((c) => {
      setTimer(() => c.write(KEPT_ANSWER), answerAfterMs);
    });
    backendAgent.options.timeout = IDLE;
    try {
      backendAgent.destroy();
      await listen(kept, backendPort);
      let label = 'GETs spaced by twice the idle time';
      for (let sent = 0; sent < 6; sent += 1) {
        clearErrors();
        attemptTimes.length = 0;
        attemptOptions.length = 0;
        onRetryTimer = failOnRetry(label);
        const got = await sendTo(port, sent % 2 === 0 ? UNLISTED : LISTED, 'GET');
        if (got.status !== 200 || got.body !== '"ok"') fail(`${label}: request ${sent}, status ${got.status} ${got.body}`);
        assertAttempts(attemptTimes, 1, label);
        if (attemptOptions[0].agent !== backendAgent) fail(label + ': the attempt must take the pool of the forward');
        // No request met a kept connection: each found the pool empty.
        if (kept.sockets.length !== sent + 1) fail(`${label}: request ${sent} must take a new connection, the backend saw ${kept.sockets.length}`);
        if (warnLines.length !== 0 || errorLines.length !== 0) fail(label + ': must not log: ' + JSON.stringify([...warnLines, ...errorLines]));
        if (!(await waitFor(() => idle().length === 1))) fail(`${label}: request ${sent} must leave its connection in the pool`);
        const socket = idle()[0];
        if (socket.timeout !== IDLE) fail(`${label}: the kept connection must have the idle time of the pool, has ${socket.timeout}`);
        await sleep(2 * IDLE);
        if (idle().length !== 0 || !socket.destroyed) fail(`${label}: this process must drop the connection after its idle time`);
        // The backend did not close it: it sees this process close it.
        if (!(await waitFor(() => kept.sockets[sent].destroyed))) fail(`${label}: the backend must see connection ${sent} closed by this process`);
      }

      // The idle time is no deadline: an answer that takes three idle times is
      // passed on, from the one attempt.
      label = 'an answer that takes three idle times';
      answerAfterMs = 3 * IDLE;
      for (const path of [UNLISTED, LISTED]) {
        clearErrors();
        attemptTimes.length = 0;
        onRetryTimer = failOnRetry(label);
        const got = await sendTo(port, path, 'GET');
        if (got.status !== 200 || got.body !== '"ok"') fail(`${label}: GET ${path}, status ${got.status} ${got.body}`);
        assertAttempts(attemptTimes, 1, label);
        if (got.ms < 3 * IDLE - 10) fail(`${label}: answered before the backend answered, after ${got.ms}ms`);
        if (warnLines.length !== 0 || errorLines.length !== 0) fail(label + ': must not log: ' + JSON.stringify([...warnLines, ...errorLines]));
      }
    } finally {
      onRetryTimer = waitForReal;
      backendAgent.options.timeout = BACKEND_KEPT_IDLE_MS;
      await closeRaw(kept);
      backendAgent.destroy();
    }
  });

  // One kept connection serves one request after the other. Nothing a request
  // sets on its socket may stay there: after every request the socket has the
  // same number of listeners for every event. A socket that never connected
  // keeps none of the forward either, and a new connection still counts as made
  // once it connects.
  add('a kept connection of the backend keeps no listener of a request', async () => {
    const REQUESTS = 40;
    const warnings = [];
    const onWarning = (warning) => {
      if (warning.name === 'MaxListenersExceededWarning') warnings.push(warning.message);
    };
    process.on('warning', onWarning);
    // Every socket this process opens to the backend.
    const made = [];
    const createConnection = http.Agent.prototype.createConnection;
    http.Agent.prototype.createConnection = function create(options, ...rest) {
      const socket = createConnection.call(this, options, ...rest);
      if (Number(options.port) === backendPort) made.push(socket);
      return socket;
    };
    const listenersOf = (socket) =>
      JSON.stringify(
        socket
          .eventNames()
          .map((name) => [String(name), socket.listenerCount(name)])
          .sort(),
      );
    const idle = () => Object.values(backendAgent.freeSockets).flat();
    // The listener of the forward is the one that sets isConnected.
    const hasListener = (socket) => socket.listeners('connect').some((listener) => String(listener).includes('isConnected'));
    // A request on the kept connection, which is connected already, sets none
    // for the time it runs either.
    let listenedWhileSent = 0;
    const kept = rawBackend((c, index) => {
      if (index > 0 && hasListener(made[0])) listenedWhileSent += 1;
      c.write(KEPT_ANSWER);
    });
    const breaking = http.createServer((req) => req.socket.destroy());
    try {
      let label = 'unlisted GETs in a row over one kept connection';
      backendAgent.destroy();
      await listen(kept, backendPort);
      clearErrors();
      onRetryTimer = failOnRetry(label);
      let first = '';
      for (let sent = 0; sent <= REQUESTS; sent += 1) {
        const got = await send(port, 'GET');
        if (got.status !== 200 || got.body !== '"ok"') fail(`${label}: request ${sent}, status ${got.status} ${got.body}`);
        if (!(await waitFor(() => made.length === 1 && idle().includes(made[0])))) {
          fail(`${label}: request ${sent} must leave the one connection idle in the pool, connections opened ${made.length}`);
        }
        const counted = listenersOf(made[0]);
        if (sent === 0) first = counted;
        else if (counted !== first) fail(`${label}: after request ${sent} the socket has other listeners than after the first: ${counted}, first ${first}`);
      }
      if (kept.sockets.length !== 1) fail(label + ': the backend must see one connection, saw ' + kept.sockets.length);
      if (listenedWhileSent !== 0) fail(`${label}: a connection that is connected already gets no listener for its connect, ${listenedWhileSent} requests set one`);
      // A warning of the process follows in a later turn of the loop.
      await sleep(20);
      if (warnings.length !== 0) fail(label + ': no warning about too many listeners: ' + JSON.stringify(warnings));
      if (warnLines.length !== 0 || errorLines.length !== 0) fail(label + ': must not log: ' + JSON.stringify([...warnLines, ...errorLines]));
      await closeRaw(kept);
      backendAgent.destroy();

      label = 'an attempt that fails before its connect';
      made.length = 0;
      onRetryTimer = failOnRetry(label);
      const got = await send(port, 'POST', { 'content-type': 'application/json' }, '{}');
      assertUnavailable(got, label);
      if (made.length !== 1) fail(label + ': one socket, opened ' + made.length);
      if (!(await waitFor(() => !hasListener(made[0])))) fail(label + ': its socket must keep no listener of the forward for the connect');
      await sleep(20);

      label = 'an unlisted GET on a new connection that is made and closed';
      clearErrors();
      attemptTimes.length = 0;
      await listen(breaking, backendPort);
      onRetryTimer = failOnRetry(label);
      const held = await sendTo(port, UNLISTED, 'GET');
      assertUnavailable(held, label);
      assertAttempts(attemptTimes, 1, label);
      assertOneErrorLine(label, /^proxy error GET \/v9\/made-up reused=false retry=false after=0ms not-repeated /);
      if (warnings.length !== 0) fail(label + ': no warning about too many listeners: ' + JSON.stringify(warnings));
      assertNoneWaiting(label);
    } finally {
      onRetryTimer = waitForReal;
      http.Agent.prototype.createConnection = createConnection;
      process.removeListener('warning', onWarning);
      await closeRaw(kept);
      await close(breaking);
      backendAgent.destroy();
      endOutage();
    }
  });

  // The window is counted from the start of the outage. These cases run with
  // the default window and name its parts, never its number: a request that
  // arrives when two thirds of the window are over waits for the last third.
  add('outage window: a request that arrives during an outage waits only for what is left', () =>
    withDefaultWindow(async (windowMs) => {
      const label = 'arrived at two thirds of the window';
      const arrivedAfter = Math.floor((windowMs * 2) / 3);
      await startOutage(label);
      now += arrivedAfter;
      const { got, waitedFor, requested } = await sendThroughOutage(label);
      assertUnavailable(got, label);
      if (waitedFor !== windowMs - arrivedAfter) {
        fail(`${label}: must wait for the ${windowMs - arrivedAfter} ms that are left of the window, waited ${waitedFor}`);
      }
      assertAttempts(attemptTimes, requested.length + 1, label);
      assertOneErrorLine(label, new RegExp(`^proxy error GET /v1/other reused=false retry=true after=${windowMs - arrivedAfter}ms connect ECONNREFUSED `));
      const record = await takeRecord(label);
      if (record.row !== '503 WAITED /*') fail(label + ': its record names ' + record.row);
      if (JSON.stringify(waitedMs()) !== JSON.stringify([windowMs - arrivedAfter])) fail(label + ': one line with its wait: ' + JSON.stringify(warnLines));
      assertNoneWaiting(label);
    }),
  );

  // After the window a request makes its one attempt and gets the 503 at once.
  add('outage window: a request that arrives after the window gets the 503 after one attempt', () =>
    withDefaultWindow(async (windowMs) => {
      for (const arrivedAfter of [windowMs, Math.floor((windowMs * 4) / 3)]) {
        const label = 'arrived ' + arrivedAfter + ' ms into the outage';
        clearErrors();
        await startOutage(label);
        now += arrivedAfter;
        onRetryTimer = failOnRetry(label);
        const got = await send(port, 'GET');
        onRetryTimer = waitForReal;
        assertUnavailable(got, label);
        assertAttempts(attemptTimes, 1, label);
        assertOneErrorLine(label, /^proxy error GET \/v1\/other reused=false retry=false after=0ms connect ECONNREFUSED /);
        // It did not wait, so it is judged like every other forwarded request.
        const record = await takeRecord(label);
        if (record.row !== '503 ANY /*') fail(label + ': its record names ' + record.row);
        if (waitedMs().length !== 0) fail(label + ': no wait to log: ' + JSON.stringify(warnLines));
      }
    }),
  );

  // Any answer of the backend ends the outage, also a 5xx: the next outage has
  // the whole window.
  add('outage window: after an answer the whole window is back', () =>
    withDefaultWindow(async (windowMs) => {
      for (const status of [200, 503]) {
        const label = 'after an answer ' + status;
        clearErrors();
        await startOutage(label);
        now += Math.floor((windowMs * 4) / 3);
        await answerOne(label, status);
        const { got, waitedFor } = await sendThroughOutage(label);
        assertUnavailable(got, label);
        if (waitedFor !== windowMs) fail(`${label}: the whole window of ${windowMs} ms must be back, waited ${waitedFor}`);
      }
    }),
  );

  // Two outages one after the other: each is counted from its own start.
  add('outage window: two outages one after the other', () =>
    withDefaultWindow(async (windowMs) => {
      const label = 'two outages';
      const third = Math.floor(windowMs / 3);
      await startOutage(label + ', the first');
      now += 2 * third;
      let through = await sendThroughOutage(label + ', the first');
      assertUnavailable(through.got, label);
      if (through.waitedFor !== windowMs - 2 * third) fail(`${label}: the first outage leaves ${windowMs - 2 * third} ms, waited ${through.waitedFor}`);

      await answerOne(label, 200);
      // Long after the first outage: its start counts for nothing any more.
      now += 10 * windowMs;
      await startOutage(label + ', the second');
      now += third;
      through = await sendThroughOutage(label + ', the second');
      assertUnavailable(through.got, label);
      if (through.waitedFor !== windowMs - third) fail(`${label}: the second outage leaves ${windowMs - third} ms, waited ${through.waitedFor}`);

      // The second outage goes on: what comes now is after its window.
      now += third;
      attemptTimes.length = 0;
      onRetryTimer = failOnRetry(label + ', after the second window');
      const got = await send(port, 'GET');
      onRetryTimer = waitForReal;
      assertUnavailable(got, label);
      assertAttempts(attemptTimes, 1, label);
    }),
  );

  // A connection that hangs up on one request while the backend answers others
  // starts no outage that outlives them, whichever is recorded first. Later,
  // when the backend is really away, a request has the whole window.
  add('outage window: a hang up while other requests are answered starts no lasting outage', () =>
    withDefaultWindow(async (windowMs) => {
      const wholeWindowIsLeft = async (label) => {
        backendAgent.destroy();
        now += Math.floor((windowMs * 4) / 3);
        clearLines();
        const { got, waitedFor } = await sendThroughOutage(label);
        assertUnavailable(got, label);
        if (waitedFor !== windowMs) fail(`${label}: no outage may be left behind, the request waited ${waitedFor} of ${windowMs} ms`);
      };
      // A backend that holds a POST until the case cuts it and answers
      // everything else.
      const held = [];
      const sockets = [];
      const partly = net.createServer((c) => {
        sockets.push(c);
        c.on('error', () => {});
        c.once('data', (chunk) => {
          if (String(chunk).startsWith('POST ')) held.push(c);
          else c.end('HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}');
        });
      });
      const post = () => send(port, 'POST', { 'content-type': 'application/json' }, '{}');
      const hangUp = async (label, pending) => {
        for (const c of held.splice(0)) c.destroy();
        assertUnavailable(await pending, label);
      };

      // The hang up is recorded first, the answer after it.
      let label = 'a hang up, then an answer';
      await listen(partly, backendPort);
      let pending = post();
      if (!(await waitFor(() => held.length === 1))) fail(label + ': the request must reach the backend');
      await hangUp(label, pending);
      let got = await send(port, 'GET');
      if (got.status !== 200) fail(label + ': the backend answers the other request, status ' + got.status);
      for (const c of sockets.splice(0)) c.destroy();
      await close(partly);
      await wholeWindowIsLeft(label);

      // The answer comes first, the hang up of the older request after it: the
      // failure of an attempt that was sent before the last answer starts nothing.
      label = 'an answer, then the hang up of an older request';
      clearErrors();
      await listen(partly, backendPort);
      pending = post();
      if (!(await waitFor(() => held.length === 1))) fail(label + ': the request must reach the backend');
      got = await send(port, 'GET');
      if (got.status !== 200) fail(label + ': the backend answers the other request, status ' + got.status);
      await hangUp(label, pending);
      for (const c of sockets.splice(0)) c.destroy();
      await close(partly);
      await wholeWindowIsLeft(label);

      // A kept connection the backend closed while it was idle is no outage: a
      // backend that is up does that too.
      label = 'a kept connection that closed';
      clearErrors();
      const stale = rawBackend((c, index) => {
        if (index > 0) c.destroy();
        else c.write(KEPT_ANSWER);
      });
      await listen(stale, backendPort);
      got = await send(port, 'GET');
      if (got.status !== 200) fail(label + ': first answer ' + got.status);
      got = await send(port, 'PUT', { 'content-type': 'application/json' }, '{}');
      assertUnavailable(got, label);
      if (!errorLines.some((line) => line.startsWith('proxy error PUT /v1/other reused=true '))) {
        fail(label + ': the PUT must have failed on the kept connection: ' + JSON.stringify(errorLines));
      }
      await closeRaw(stale);
      await wholeWindowIsLeft(label);

      // An answer that began and broke off came from a backend that is there.
      label = 'an answer that began';
      clearErrors();
      const begun = rawBackend((c) => c.write(BEGUN_ANSWER, () => c.destroy()));
      await listen(begun, backendPort);
      onRetryTimer = failOnRetry(label);
      got = await send(port, 'GET');
      onRetryTimer = waitForReal;
      assertUnavailable(got, label);
      await closeRaw(begun);
      await wholeWindowIsLeft(label);

      // A client that leaves cuts its own attempt: that is no failure of the backend.
      label = 'a client that left';
      clearErrors();
      let isReached = false;
      const hanging = http.createServer(() => {
        isReached = true;
      });
      await listen(hanging, backendPort);
      await sendAndLeave(port, waitFor(() => isReached));
      await sleep(50);
      await close(hanging);
      await wholeWindowIsLeft(label);
    }),
  );

  // An outage that ends and begins again while a request waits gives that
  // request no new window: it waits at most the window from its own arrival.
  add('outage window: a request waits no longer than the window from its arrival', async () => {
    const label = 'an outage that ends and begins again';
    const requested = [];
    onRetryTimer = (retry, ms) => {
      requested.push(ms);
      if (requested.length > 4) fail(label + ': the retries must end with the window of the request, requested ' + JSON.stringify(requested));
      // Another request is answered, and the backend is away again.
      outage.answered(200);
      return retryAtOnce(retry, ms);
    };
    const got = await send(port, 'GET');
    onRetryTimer = waitForReal;
    assertUnavailable(got, label);
    const expected = [100, 200, 400, RETRY_WINDOW_MS - 700];
    if (JSON.stringify(requested) !== JSON.stringify(expected)) {
      fail(label + ': requested delays must be ' + JSON.stringify(expected) + ', got ' + JSON.stringify(requested));
    }
    assertNoneWaiting(label);
  });

  // The first packet of a new connection is lost: the attempt is given up
  // after the bound and the read is sent at once on a second new connection,
  // which answers it. The backend gets the read exactly once, also one that
  // is not on the list, and nothing waits: the record keeps the row ANY /*.
  add('connect bound: a connect that is not made is given up and the read sent again at once', () =>
    withStall(async (stall) => {
      let requests = 0;
      const back = http.createServer((req, res) => {
        requests += 1;
        res.writeHead(200, { 'content-type': 'application/json', 'x-backend': 'second' });
        res.end(req.method === 'HEAD' ? undefined : '{"second":true}');
      });
      await listen(back, backendPort);
      for (const [method, path] of [
        ['GET', '/v1/other'],
        ['HEAD', '/v1/other'],
        ['OPTIONS', '/v1/other'],
        ['GET', UNLISTED],
        ['HEAD', UNLISTED],
        ['OPTIONS', UNLISTED],
      ]) {
        const label = method + ' ' + path + ', first connect not made';
        clearErrors();
        attemptTimes.length = 0;
        stall.sockets.length = 0;
        requests = 0;
        const bounds = [];
        onConnectTimer = (run, ms) => {
          bounds.push(ms);
          return setTimer(run, ms);
        };
        onRetryTimer = failOnRetry(label);
        stall.next = 1;
        const got = await answered(sendTo(port, path, method), label);
        onRetryTimer = waitForReal;
        if (got.status !== 200 || got.headers['x-backend'] !== 'second') fail(label + ': must be answered on the second connection, status ' + got.status);
        if (method !== 'HEAD' && got.body !== '{"second":true}') fail(label + ': body ' + got.body);
        assertAttempts(attemptTimes, 2, label);
        if (requests !== 1) fail(label + ': the backend must get it exactly once, got ' + requests);
        if (JSON.stringify(bounds) !== JSON.stringify([BACKEND_CONNECT_BOUND_MS, BACKEND_CONNECT_BOUND_MS])) {
          fail(label + ': each of the two attempts gets the bound on its connect: ' + JSON.stringify(bounds));
        }
        // The attempt that was given up: its socket is destroyed, so a connect
        // that comes late is never used, and it keeps nothing of the forward.
        if (stall.sockets.length !== 2) fail(label + ': two connections, opened ' + stall.sockets.length);
        if (!stall.sockets[0].destroyed) fail(label + ': the socket of the attempt that was given up must be destroyed');
        if (hasForwardListener(stall.sockets[0])) fail(label + ': the socket of the attempt that was given up keeps a listener of the forward');
        if (warnLines.length !== 1 || !GIVEN_UP_LINE.test(warnLines[0])) fail(label + ': one line for the attempt that was given up: ' + JSON.stringify(warnLines));
        if (errorLines.length !== 0) fail(label + ': must not log an error: ' + JSON.stringify(errorLines));
        // A lower bound only: the second attempt does not start before the bound.
        if (got.ms < BACKEND_CONNECT_BOUND_MS - 10) fail(label + ': answered before the bound was over, after ' + got.ms + 'ms');
        const record = await takeRecord(label);
        if (record.row !== '200 ANY /*') fail(label + ': it did not wait, its record names ' + record.row);
        assertNoneWaiting(label);
      }
      await close(back);
      if (BACKEND_CONNECT_ATTEMPTS !== 2) fail('BACKEND_CONNECT_ATTEMPTS must be 2, is ' + BACKEND_CONNECT_ATTEMPTS);
    }),
  );

  // No connect is ever made, as with an address that cannot be reached: after
  // BACKEND_CONNECT_ATTEMPTS attempts at once the request waits like after
  // every other failed connect, with the backoff, and gets the 503. Every
  // bound moves the clock of the forward as every retry does, so the case shows
  // that the last attempt starts at the end of the window and the 503 comes one
  // bound after it.
  add('connect bound: a connect that is never made ends in the wait and the 503 of the window', () =>
    withStall(async (stall) => {
      const { DEFAULT_MAX_RESPONSE_MS } = dist('config/response-time.js');
      let label = 'no connect is ever made';
      stall.next = Infinity;
      const bounds = [];
      const requested = [];
      onConnectTimer = (giveUp, ms) => {
        bounds.push(ms);
        return retryAtOnce(giveUp, ms);
      };
      onRetryTimer = (retry, ms) => {
        requested.push(ms);
        if (requested.length > 100) fail(label + ': the retries must end with the window, requested ' + requested.length);
        return retryAtOnce(retry, ms);
      };
      let arrivedAt = now;
      let got = await answered(send(port, 'GET'), label);
      assertUnavailable(got, label);
      assertAttempts(attemptTimes, bounds.length, label);
      if (bounds.some((ms) => ms !== BACKEND_CONNECT_BOUND_MS)) fail(label + ': every attempt gets the bound: ' + JSON.stringify(bounds));
      const waited = requested.reduce((sum, ms) => sum + ms, 0);
      const lastStartedAfter = waited + (bounds.length - 1) * BACKEND_CONNECT_BOUND_MS;
      if (lastStartedAfter !== RETRY_WINDOW_MS) {
        fail(`${label}: the last attempt must start at the end of the window of ${RETRY_WINDOW_MS} ms, started after ${lastStartedAfter} (retries ${JSON.stringify(requested)}, ${bounds.length} attempts)`);
      }
      if (now - arrivedAt !== RETRY_WINDOW_MS + BACKEND_CONNECT_BOUND_MS) fail(`${label}: the 503 must come one bound after the window, came after ${now - arrivedAt} ms`);
      // The two attempts at once, then the backoff from its first step.
      if (requested[0] !== retryDelayMs(0)) fail(label + ': the wait begins with the first step of the backoff: ' + JSON.stringify(requested));
      const givenUp = warnLines.filter((line) => GIVEN_UP_LINE.test(line));
      if (givenUp.length !== BACKEND_CONNECT_ATTEMPTS - 1) fail(label + ': only the attempts before the wait are sent again at once: ' + JSON.stringify(warnLines));
      const waitedFor = RETRY_WINDOW_MS + BACKEND_CONNECT_BOUND_MS - BACKEND_CONNECT_ATTEMPTS * BACKEND_CONNECT_BOUND_MS;
      if (JSON.stringify(waitedMs()) !== JSON.stringify([waitedFor])) fail(label + ': one line with its wait of ' + waitedFor + ' ms: ' + JSON.stringify(warnLines));
      assertOneErrorLine(
        label,
        new RegExp(`^proxy error GET /v1/other reused=false retry=true after=${RETRY_WINDOW_MS + BACKEND_CONNECT_BOUND_MS}ms connect not made within ${BACKEND_CONNECT_BOUND_MS}ms$`),
      );
      let record = await takeRecord(label);
      if (record.row !== '503 WAITED /*') fail(label + ': its record names ' + record.row);
      if (stall.sockets.some((socket) => !socket.destroyed)) fail(label + ': every socket that was given up must be destroyed');
      assertNoneWaiting(label);

      // A request that cannot wait, here because the window is 0: its attempts
      // at once are all it gets, and their bounds stay below the default
      // maximum of the row ANY /* it is judged under.
      label = 'no connect is ever made and the request cannot wait';
      if (BACKEND_CONNECT_ATTEMPTS * BACKEND_CONNECT_BOUND_MS >= DEFAULT_MAX_RESPONSE_MS) {
        fail(`${label}: ${BACKEND_CONNECT_ATTEMPTS} bounds of ${BACKEND_CONNECT_BOUND_MS} ms must stay below the default maximum of ${DEFAULT_MAX_RESPONSE_MS} ms`);
      }
      clearErrors();
      attemptTimes.length = 0;
      bounds.length = 0;
      config.backendRetryWindowMs = 0;
      onRetryTimer = failOnRetry(label);
      arrivedAt = now;
      try {
        got = await answered(send(port, 'GET'), label);
      } finally {
        config.backendRetryWindowMs = RETRY_WINDOW_MS;
      }
      assertUnavailable(got, label);
      assertAttempts(attemptTimes, BACKEND_CONNECT_ATTEMPTS, label);
      if (now - arrivedAt !== BACKEND_CONNECT_ATTEMPTS * BACKEND_CONNECT_BOUND_MS) fail(`${label}: the 503 must come after ${BACKEND_CONNECT_ATTEMPTS} bounds, came after ${now - arrivedAt} ms`);
      record = await takeRecord(label);
      if (record.row !== '503 ANY /*') fail(label + ': it did not wait, its record names ' + record.row);
      if (waitedMs().length !== 0) fail(label + ': no wait to log: ' + JSON.stringify(warnLines));
      assertNoneWaiting(label);
    }),
  );

  // The bound holds for the connect only: it is cleared when the connection is
  // made, and an answer that takes three bounds is passed on, from one attempt.
  add('connect bound: a connection that was made is not cut, however long the answer takes', () =>
    withStall(async () => {
      const bounds = watchBounds();
      let requests = 0;
      let wasClearedWhenReached = false;
      const slow = http.createServer((req, res) => {
        requests += 1;
        // The request is here, so its connection was made.
        wasClearedWhenReached = bounds.armed.length === 1 && bounds.cleared.has(bounds.armed[0]);
        setTimer(() => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{"slow":true}');
        }, 3 * BACKEND_CONNECT_BOUND_MS);
      });
      await listen(slow, backendPort);
      for (const path of ['/v1/other', UNLISTED]) {
        const label = 'GET ' + path + ', an answer after three bounds';
        clearErrors();
        attemptTimes.length = 0;
        bounds.armed.length = 0;
        bounds.cleared.clear();
        requests = 0;
        onRetryTimer = failOnRetry(label);
        const got = await answered(sendTo(port, path, 'GET'), label);
        onRetryTimer = waitForReal;
        if (got.status !== 200 || got.body !== '{"slow":true}') fail(label + ': the slow answer must be passed on, status ' + got.status + ' ' + got.body);
        assertAttempts(attemptTimes, 1, label);
        if (requests !== 1) fail(label + ': the backend must get it exactly once, got ' + requests);
        if (bounds.armed.length !== 1) fail(label + ': one bound on the one connect, set ' + bounds.armed.length);
        if (!wasClearedWhenReached) fail(label + ': the bound must be cleared when the connection is made');
        if (got.ms < 3 * BACKEND_CONNECT_BOUND_MS - 10) fail(label + ': answered before the backend answered, after ' + got.ms + 'ms');
        if (warnLines.length !== 0 || errorLines.length !== 0) fail(label + ': must not log: ' + JSON.stringify([...warnLines, ...errorLines]));
        backendAgent.destroy();
      }
      await close(slow);
    }),
  );

  // A read that is not on the list reaches the backend exactly once: when its
  // first connect is given up (nothing was sent), when its connection is made
  // and closed long after the bound, and when both happen one after the other.
  add('connect bound: an unlisted read reaches the backend exactly once', () =>
    withStall(async (stall) => {
      const listed = config.repeatablePaths;
      let requests = 0;

      // Without the list no GET is listed.
      let label = 'GET without the list, first connect not made';
      config.repeatablePaths = repeatable.parseRepeatablePaths(undefined);
      const back = http.createServer((req, res) => {
        requests += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"once":true}');
      });
      await listen(back, backendPort);
      try {
        onRetryTimer = failOnRetry(label);
        stall.next = 1;
        const got = await answered(send(port, 'GET'), label);
        if (got.status !== 200 || got.body !== '{"once":true}') fail(label + ': status ' + got.status + ' ' + got.body);
        assertAttempts(attemptTimes, 2, label);
        if (requests !== 1) fail(label + ': the backend must get it exactly once, got ' + requests);
      } finally {
        config.repeatablePaths = listed;
      }
      await close(back);

      // The connection is made and the backend closes it without an answer,
      // after more than the bound: the bound cuts nothing, and the read may have
      // run, so it is not sent again.
      const closing = rawBackend((c) => {
        requests += 1;
        setTimer(() => c.destroy(), closeAfterMs);
      });
      let closeAfterMs = BACKEND_CONNECT_BOUND_MS + 100;
      await listen(closing, backendPort);
      label = 'an unlisted GET, connection made and closed after the bound';
      // No kept connection: the attempt makes its own connect.
      backendAgent.destroy();
      clearErrors();
      attemptTimes.length = 0;
      requests = 0;
      onRetryTimer = failOnRetry(label);
      let got = await answered(sendTo(port, UNLISTED, 'GET'), label);
      assertUnavailable(got, label);
      assertAttempts(attemptTimes, 1, label);
      if (requests !== 1) fail(label + ': the backend must get it exactly once, got ' + requests);
      if (got.ms < closeAfterMs - 10) fail(label + ': the bound must not cut a connection that was made, answered after ' + got.ms + 'ms');
      if (warnLines.length !== 0) fail(label + ': must not be sent again: ' + JSON.stringify(warnLines));
      assertOneErrorLine(label, /^proxy error GET \/v9\/made-up reused=false retry=false after=0ms not-repeated (socket hang up|read ECONNRESET)$/);

      // The first connect is given up, the second connection is made and
      // closed: sent again once after the connect that was not made, never
      // after the connection that was.
      label = 'an unlisted GET, first connect not made, second connection made and closed';
      backendAgent.destroy();
      clearErrors();
      attemptTimes.length = 0;
      requests = 0;
      closeAfterMs = 0;
      stall.next = 1;
      got = await answered(sendTo(port, UNLISTED, 'GET'), label);
      onRetryTimer = waitForReal;
      assertUnavailable(got, label);
      assertAttempts(attemptTimes, 2, label);
      if (requests !== 1) fail(label + ': the backend must get it exactly once, got ' + requests);
      if (warnLines.length !== 1 || !GIVEN_UP_LINE.test(warnLines[0])) fail(label + ': one line for the attempt that was given up: ' + JSON.stringify(warnLines));
      assertOneErrorLine(label, /^proxy error GET \/v9\/made-up reused=false retry=true after=0ms not-repeated (socket hang up|read ECONNRESET)$/);
      assertNoneWaiting(label);
      await closeRaw(closing);
    }),
  );

  // A client that leaves ends the attempts: the bound of the attempt on its
  // way is cleared at once, its socket is destroyed, no further attempt is
  // made, also when a bound fires late, and nothing is logged.
  add('connect bound: a client that leaves ends the attempts and their bound', () =>
    withStall(async (stall) => {
      // Holds the bound of an attempt instead of letting it run; the first
      // `free` bounds fire at once.
      const holdBounds = (free) => {
        const held = { giveUp: null, timer: null, isCleared: false, set: 0 };
        onConnectTimer = (giveUp, ms) => {
          held.set += 1;
          if (held.set <= free) return setTimer(giveUp, 1);
          held.giveUp = giveUp;
          held.timer = setTimer(() => {}, 600000);
          return held.timer;
        };
        global.clearTimeout = (timer) => {
          if (timer !== undefined && timer === held.timer) held.isCleared = true;
          return clearTimer(timer);
        };
        return held;
      };
      stall.next = Infinity;
      for (const [event, emit] of [
        ['close', (q, r) => r.emit('close')],
        ['aborted', (q) => q.emit('aborted')],
      ]) {
        const label = 'client gone (' + event + ') while the first connect is on its way';
        clearErrors();
        attemptTimes.length = 0;
        stall.sockets.length = 0;
        onRetryTimer = failOnRetry(label);
        const held = holdBounds(0);
        const { req, res } = fakeExchange();
        proxy(req, res);
        if (!(await waitFor(() => held.timer !== null))) fail(label + ': the connect of the attempt must have a bound');
        emit(req, res);
        if (!held.isCleared) fail(label + ': a client that left must clear the bound at once');
        if (!(await waitFor(() => stall.sockets.length === 1 && stall.sockets[0].destroyed))) fail(label + ': the socket of the attempt must be destroyed');
        // A bound that fires all the same finds its attempt ended.
        held.giveUp();
        await sleep(50);
        assertAttempts(attemptTimes, 1, label);
        if (hasForwardListener(stall.sockets[0])) fail(label + ': the socket keeps a listener of the forward');
        if (warnLines.length !== 0 || errorLines.length !== 0) fail(label + ': must not log: ' + JSON.stringify([...warnLines, ...errorLines]));
        assertNoneWaiting(label);
        clearTimer(held.timer);
      }

      // The first attempt was given up, the second one is on its way.
      const label = 'client leaves while the second connect is on its way';
      clearErrors();
      attemptTimes.length = 0;
      stall.sockets.length = 0;
      onRetryTimer = failOnRetry(label);
      const held = holdBounds(1);
      await sendAndLeave(port, waitFor(() => held.timer !== null));
      if (held.timer === null) fail(label + ': the second attempt must have a bound');
      if (!(await waitFor(() => held.isCleared))) fail(label + ': a client that left must clear the bound');
      if (!(await waitFor(() => stall.sockets.length === 2 && stall.sockets.every((socket) => socket.destroyed)))) fail(label + ': both sockets must be destroyed');
      await sleep(100);
      assertAttempts(attemptTimes, 2, label);
      if (errorLines.length !== 0) fail(label + ': must not log an error: ' + JSON.stringify(errorLines));
      if (warnLines.length !== 1 || !GIVEN_UP_LINE.test(warnLines[0])) fail(label + ': one line for the attempt that was given up: ' + JSON.stringify(warnLines));
      const record = await takeRecord(label);
      if (record.row !== '200 ANY /* aborted') fail(label + ': it did not wait, its record names ' + record.row);
      assertNoneWaiting(label);
      clearTimer(held.timer);
    }),
  );

  // The bound is set only on a socket that still connects, for a read without
  // a body: a kept connection gets none, and a request with a body keeps the
  // connect of the operating system and is never sent a second time.
  add('connect bound: none on a kept connection and none for a request with a body', () =>
    withStall(async (stall) => {
      const bounds = watchBounds();
      const idle = () => Object.values(backendAgent.freeSockets).flat();
      const kept = rawBackend((c) => c.write(KEPT_ANSWER));
      await listen(kept, backendPort);
      let label = 'a GET on a new connection, then one on the kept connection';
      onRetryTimer = failOnRetry(label);
      let got = await send(port, 'GET');
      if (got.status !== 200) fail(label + ': first answer ' + got.status);
      if (bounds.armed.length !== 1 || !bounds.cleared.has(bounds.armed[0])) fail(label + ': the new connection gets one bound, cleared: set ' + bounds.armed.length);
      if (attemptOptions[0].autoSelectFamilyAttemptTimeout !== BACKEND_CONNECT_ADDRESS_MS) {
        fail(label + ': an attempt with a bound waits ' + BACKEND_CONNECT_ADDRESS_MS + ' ms for one address of a name, got ' + attemptOptions[0].autoSelectFamilyAttemptTimeout);
      }
      if (!(await waitFor(() => idle().length === 1))) fail(label + ': the connection must be kept');
      got = await send(port, 'GET');
      if (got.status !== 200 || kept.sockets.length !== 1) fail(label + ': the second GET must use the kept connection, status ' + got.status + ', connections ' + kept.sockets.length);
      if (bounds.armed.length !== 1) fail(label + ': a kept connection gets no bound, set ' + (bounds.armed.length - 1));
      await closeRaw(kept);
      backendAgent.destroy();

      label = 'a POST with a body whose connect stalls';
      clearErrors();
      attemptTimes.length = 0;
      attemptOptions.length = 0;
      stall.sockets.length = 0;
      stall.next = 1;
      const client = http.request({ hostname: '127.0.0.1', port, path: '/v1/other', method: 'POST', headers: { 'content-type': 'application/json' }, agent: false });
      client.on('error', () => {});
      client.on('response', () => fail(label + ': must not be answered while its connect stalls'));
      client.end('{}');
      if (!(await waitFor(() => stall.sockets.length === 1))) fail(label + ': the attempt must open its connection');
      await sleep(BACKEND_CONNECT_BOUND_MS + 100);
      if (bounds.armed.length !== 1) fail(label + ': a request with a body gets no bound on its connect');
      if (!stall.sockets[0].connecting || stall.sockets[0].destroyed) fail(label + ': its connect must go on after the bound');
      assertAttempts(attemptTimes, 1, label);
      if (attemptOptions[0].autoSelectFamilyAttemptTimeout !== undefined) fail(label + ': its attempt keeps the wait of Node for an address');
      client.destroy();
      if (!(await waitFor(() => stall.sockets[0].destroyed))) fail(label + ': a client that left must end the attempt');
      await sleep(50);
      assertAttempts(attemptTimes, 1, label);
      if (warnLines.length !== 0 || errorLines.length !== 0) fail(label + ': must not log: ' + JSON.stringify([...warnLines, ...errorLines]));
    }),
  );

  // A name with two addresses, the first of which does not answer: Node moves
  // on to the second one after BACKEND_CONNECT_ADDRESS_MS, inside the bound, so
  // the one attempt is answered and not given up. The name is made up; its two
  // addresses are local ones, a listener whose connect stalls and the backend
  // on the same port.
  add('connect bound: the second address of a name is tried within the bound', () =>
    withStall(
      async (stall) => {
        const label = 'a name with two addresses, the first one silent';
        const name = 'two-addresses.test';
        const found = [
          { address: '127.0.0.2', family: 4 },
          { address: '127.0.0.1', family: 4 },
        ];
        const lookup = dns.lookup;
        dns.lookup = (host, options, done) => {
          if (host !== name) return lookup(host, options, done);
          return process.nextTick(() => (options.all ? done(null, found) : done(null, found[0].address, found[0].family)));
        };
        const backendUrl = config.backendUrl;
        config.backendUrl = 'http://' + name + ':' + backendPort;
        let requests = 0;
        const back = http.createServer((req, res) => {
          requests += 1;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{"second":true}');
        });
        await listen(back, backendPort);
        const bounds = watchBounds();
        try {
          onRetryTimer = failOnRetry(label);
          const got = await answered(sendTo(port, UNLISTED, 'GET'), label);
          if (got.status !== 200 || got.body !== '{"second":true}') fail(label + ': must be answered by the second address, status ' + got.status + ' ' + got.body);
          assertAttempts(attemptTimes, 1, label);
          if (requests !== 1) fail(label + ': the backend must get it exactly once, got ' + requests);
          if (bounds.armed.length !== 1 || !bounds.cleared.has(bounds.armed[0])) fail(label + ': one bound, cleared when the connection is made: set ' + bounds.armed.length);
          if (got.ms < BACKEND_CONNECT_ADDRESS_MS - 10) fail(label + ': answered before the first address was given up, after ' + got.ms + 'ms');
          if (warnLines.length !== 0 || errorLines.length !== 0) fail(label + ': must not log: ' + JSON.stringify([...warnLines, ...errorLines]));
          if (stall.sockets.length !== 1) fail(label + ': one socket for both addresses, opened ' + stall.sockets.length);
        } finally {
          dns.lookup = lookup;
          config.backendUrl = backendUrl;
          await close(back);
        }
      },
      '127.0.0.2',
      backendPort,
    ),
  );

  // ---- hold: bodyless reads are held while the backend is known to be away ----
  //
  // The backend is known to be away once the probe that follows the start of
  // an outage failed. The cases own every timer of the hold: none fires by
  // itself, a case fires it, and the clock of the outage moves only when a case
  // moves it. Every path is made up.
  const HOLD = dist('forward/backend-outage.service.js');
  const AWAY_LINE = 'proxy warn: the backend is away, bodyless reads are held';
  const BACK_LINE = /^proxy warn: the backend answers again, held reads are sent (\d+)$/;
  const HELD_WAITED_LINE = /^proxy warn: waited for the backend (GET|HEAD|OPTIONS) \/\S+ (\d+)ms$/;
  const NOT_SENT_LINE = (method, route, afterMs) => new RegExp(`^proxy error ${method} ${route} reused=false retry=false after=${afterMs}ms not-sent backend away$`);

  // Keeps every timer of the hold, and every retry a case hands to `arm`,
  // instead of letting it run: `pending(name)` are those of one callback that
  // were neither cleared nor fired, `fire` runs one of them.
  function manualTimers() {
    const all = [];
    const arm = (run, ms) => {
      const timer = { run, ms, name: run.name, isCleared: false, isFired: false, unref() {} };
      all.push(timer);
      return timer;
    };
    onHoldTimer = arm;
    global.clearTimeout = (timer) => {
      if (!all.includes(timer)) return clearTimer(timer);
      timer.isCleared = true;
      return undefined;
    };
    return {
      all,
      arm,
      pending: (name) => all.filter((timer) => timer.name === name && !timer.isCleared && !timer.isFired),
      fire(timer, label) {
        if (timer === undefined || timer.isCleared || timer.isFired) fail(label + ': no such timer is pending');
        timer.isFired = true;
        timer.run();
      },
    };
  }

  // The one pending timer of a callback, or the end of the case by name.
  function theOne(timers, name, label) {
    const pending = timers.pending(name);
    if (pending.length !== 1) fail(`${label}: exactly one timer ${name} must be pending, found ${pending.length}`);
    return pending[0];
  }

  // Makes the backend known to be away: a request with a body finds it away,
  // which starts the outage, and the probe that follows fails.
  async function goAway(label) {
    onProbe = probeFailed;
    probes.length = 0;
    onRetryTimer = failOnRetry(label);
    const got = await send(port, 'POST', { 'content-type': 'application/json' }, '{}');
    onRetryTimer = waitForReal;
    assertUnavailable(got, label + ', the request that starts the outage');
    attemptTimes.length = 0;
    attemptOptions.length = 0;
    if (!(await waitFor(() => outage.isAway))) fail(label + ': after the failed probe that follows the start of an outage the backend must be known to be away');
    if (probes.length !== 1) fail(label + ': the start of an outage is followed by one probe, made ' + probes.length);
    if (warnLines.length !== 0) fail(label + ': a backend that is away leaves no line while nobody is held: ' + JSON.stringify(warnLines));
    // The record of that request follows at once; the pause lets it show before the lines go.
    await sleep(20);
    clearLines();
    probes.length = 0;
  }

  // Runs a case while the backend is known to be away, with the timers of the
  // hold in the hand of the case. Nothing is held or waiting when it ends.
  async function whileAway(label, run) {
    const timers = manualTimers();
    try {
      await goAway(label);
      await run(timers);
      // What follows an answer or a client that left shows in a later turn.
      await sleep(20);
      if (outage.holding !== 0) fail(label + ': no read may be left held, held ' + outage.holding);
      assertNoneWaiting(label);
    } finally {
      onProbe = probeGood;
      onHoldTimer = waitForReal;
      onRetryTimer = waitForReal;
      global.clearTimeout = clearTimer;
      endOutage();
      backendAgent.destroy();
    }
  }

  // A read that is held: sent by a real client, and held once the count of the
  // held reads says so. Returns the answer that is still to come.
  async function holdOne(label, path, method = 'GET', headers) {
    const before = outage.holding;
    const answer = sendTo(port, path, method, headers);
    if (!(await waitFor(() => outage.holding === before + 1))) fail(`${label}: ${method} ${path} must be held, held ${outage.holding - before}`);
    return { answer };
  }

  // A backend that answers every request and keeps their order.
  function answeringBackend() {
    const seen = [];
    const srv = http.createServer((req, res) => {
      seen.push(req.method + ' ' + req.url);
      res.writeHead(200, { 'content-type': 'application/json', 'x-backend': 'back' });
      res.end(req.method === 'HEAD' ? undefined : '{"back":true}');
    });
    srv.seen = seen;
    return srv;
  }

  // A read that arrives while the backend is away is not sent. After a good
  // probe the backend gets it exactly once, and its time is judged under the
  // row of the wait.
  add('hold: a read that arrives while the backend is away is sent once after a good probe', () =>
    whileAway('held, then sent', async (timers) => {
      const label = 'held, then sent';
      if (HOLD.BACKEND_PROBE_PATH !== '/version' || HOLD.BACKEND_PROBE_INTERVAL_MS !== 1000) {
        fail(label + ': the probe asks /version once a second: ' + HOLD.BACKEND_PROBE_PATH + ', ' + HOLD.BACKEND_PROBE_INTERVAL_MS);
      }
      const held = (await holdOne(label, UNLISTED + '?a=1')).answer;
      // A request or a line would follow the arrival at once.
      await sleep(50);
      assertAttempts(attemptTimes, 0, label);
      if (forward.waiting !== 1) fail(label + ': a held read takes one place among the waiting requests, counted ' + forward.waiting);
      if (probes.length !== 0) fail(label + ': the read arrives less than a second after the last probe, so none is made yet: ' + probes.length);
      const probe = theOne(timers, 'probeAgain', label);
      if (probe.ms !== HOLD.BACKEND_PROBE_INTERVAL_MS) fail(label + ': the next probe comes a second after the last one, asked for ' + probe.ms);
      const windowEnd = theOne(timers, 'endHold', label);
      if (windowEnd.ms !== RETRY_WINDOW_MS) fail(label + ': the read is held for what is left of the window, asked for ' + windowEnd.ms);

      const back = answeringBackend();
      await listen(back, backendPort);
      onProbe = probeGood;
      now += 300;
      timers.fire(probe, label);
      const got = await answered(held, label);
      await close(back);
      if (got.status !== 200 || got.headers['x-backend'] !== 'back' || got.body !== '{"back":true}') fail(label + ': must be answered by the backend, status ' + got.status + ' ' + got.body);
      if (JSON.stringify(back.seen) !== JSON.stringify(['GET ' + UNLISTED + '?a=1'])) fail(label + ': the backend must get the read exactly once: ' + JSON.stringify(back.seen));
      assertAttempts(attemptTimes, 1, label);
      if (probes.length !== 1 || probes[0].path !== '/version' || probes[0].isNewConnection !== true || probes[0].baseUrl !== config.backendUrl) {
        fail(label + ': one probe of /version of the backend on a new connection: ' + JSON.stringify(probes));
      }
      if (!windowEnd.isCleared) fail(label + ': a read that is sent leaves no timer of its hold');
      if (timers.pending('probeAgain').length !== 0) fail(label + ': no probe is pending once the backend answers again');
      if (errorLines.length !== 0) fail(label + ': must not log an error: ' + JSON.stringify(errorLines));
      const lines = warnLines.slice(1).map((line) => BACK_LINE.exec(line) ?? HELD_WAITED_LINE.exec(line));
      if (warnLines[0] !== AWAY_LINE || lines.length !== 2 || lines[0]?.[1] !== '1' || lines[1]?.[2] !== '300') {
        fail(label + ': one line for the backend that is away, one for the backend that answers again and one for the wait of 300 ms: ' + JSON.stringify(warnLines));
      }
      const record = await takeRecord(label);
      if (record.row !== '200 WAITED /*') fail(label + ': a held read waited, its record names ' + record.row);
    }),
  );

  // However many reads are held, the backend is asked once a second: each
  // probe starts the next one, and a read that arrives while a probe is on its
  // way starts none.
  add('hold: twenty held reads cause one probe a second, not twenty', () =>
    whileAway('twenty held reads', async (timers) => {
      const label = 'twenty held reads';
      const reads = [];
      const holdFake = () => {
        const exchange = fakeExchange();
        exchange.req.url = UNLISTED;
        reads.push(exchange);
        proxy(exchange.req, exchange.res);
      };
      for (let i = 0; i < 20; i += 1) holdFake();
      if (outage.holding !== 20 || forward.waiting !== 20) fail(`${label}: twenty reads must be held, held ${outage.holding}, waiting ${forward.waiting}`);
      if (probes.length !== 0) fail(label + ': holding a read makes no probe of its own: ' + probes.length);
      for (let second = 1; second <= 3; second += 1) {
        const probe = theOne(timers, 'probeAgain', `${label}, second ${second}`);
        if (probe.ms !== HOLD.BACKEND_PROBE_INTERVAL_MS) fail(`${label}: second ${second}, the probe must wait a second, asked for ${probe.ms}`);
        timers.fire(probe, label);
        if (probes.length !== second) fail(`${label}: second ${second}, one probe a second, made ${probes.length}`);
        // The failed probe starts the next one.
        if (!(await waitFor(() => timers.pending('probeAgain').length === 1))) fail(`${label}: second ${second}, the failed probe must be followed by the next one`);
      }
      // A probe is on its way and does not answer yet: a read that arrives now
      // starts no second one, and no timer either.
      let failProbe = () => {};
      onProbe = () =>
        new Promise((resolve, reject) => {
          failProbe = () => reject(new Error('the probe failed late'));
        });
      timers.fire(theOne(timers, 'probeAgain', label), label);
      holdFake();
      await sleep(20);
      if (probes.length !== 4 || timers.pending('probeAgain').length !== 0) fail(`${label}: one probe at a time, made ${probes.length}, pending ${timers.pending('probeAgain').length}`);
      failProbe();
      if (!(await waitFor(() => timers.pending('probeAgain').length === 1))) fail(label + ': the late probe must be followed by the next one');
      assertAttempts(attemptTimes, 0, label);
      if (errorLines.length !== 0 || JSON.stringify(warnLines) !== JSON.stringify([AWAY_LINE])) {
        fail(label + ': one line for the backend that is away, whatever the number of held reads and failed probes: ' + JSON.stringify([...warnLines, ...errorLines]));
      }
      for (const { res } of reads) res.emit('close');
    }),
  );

  // A failed connection followed by a good probe: the outage has started, the
  // backend is not known to be away, and nobody is held. A read that arrives
  // is asked again by itself, as before.
  add('hold: a hang up followed by a good probe holds nobody', async () => {
    let label = 'a failed connection, then a good probe';
    const timers = manualTimers();
    try {
      await startOutage(label);
      if (probes.length !== 1 || probes[0].path !== '/version' || probes[0].isNewConnection !== true) fail(label + ': the start of an outage is followed by one probe on a new connection: ' + JSON.stringify(probes));
      await sleep(20);
      if (outage.isAway) fail(label + ': a good probe must not make the backend known to be away');
      const { got, waitedFor, requested } = await sendThroughOutage(label, 'GET', UNLISTED);
      assertUnavailable(got, label);
      if (waitedFor !== RETRY_WINDOW_MS) fail(label + ': the read is asked again to the end of the window, waited ' + waitedFor);
      assertAttempts(attemptTimes, requested.length + 1, label);
      if (timers.all.length !== 0) fail(label + ': nobody is held, so no timer of a hold: ' + timers.all.length);
      if (probes.length !== 1) fail(label + ': no further probe while nobody is held: ' + probes.length);
      if (warnLines.some((line) => line === AWAY_LINE || BACK_LINE.test(line))) fail(label + ': no line about a backend that is away: ' + JSON.stringify(warnLines));

      // The probe is still on its way when a forwarded request is answered,
      // which ends the outage: its failure then says nothing.
      label = 'a probe that fails after the outage ended';
      clearErrors();
      probes.length = 0;
      let failProbe = () => {};
      onProbe = () =>
        new Promise((resolve, reject) => {
          failProbe = () => reject(new Error('the probe failed late'));
        });
      await startOutage(label);
      await answerOne(label, 200);
      // The next outage starts while that probe is on its way: one probe at a
      // time, so none is added, and its failure now speaks for this outage.
      await startOutage(label);
      if (probes.length !== 1) fail(label + ': one probe at a time: ' + probes.length);
      await answerOne(label, 200);
      failProbe();
      await sleep(20);
      if (outage.isAway) fail(label + ': a probe that fails after a forwarded answer must not make the backend known to be away');
      clearLines();
      await startOutage(label);
      if (probes.length !== 2) fail(label + ': the next outage has a probe of its own: ' + probes.length);
      failProbe();
      if (!(await waitFor(() => outage.isAway))) fail(label + ': a probe that fails during an outage makes the backend known to be away');
    } finally {
      onProbe = probeGood;
      onHoldTimer = waitForReal;
      onRetryTimer = waitForReal;
      global.clearTimeout = clearTimer;
      endOutage();
    }
    if (outage.isAway) fail(label + ': an answer below 500 ends the state');
  });

  // The read whose failed connection starts the outage is not held: it gets
  // what the one rule gives it, also when the probe that follows fails.
  add('hold: the read that started the outage is not held and is sent again only by the one rule', async () => {
    const timers = manualTimers();
    const closing = rawBackend((c) => {
      closing.requests += 1;
      c.destroy();
    });
    closing.requests = 0;
    try {
      // Its connection was made and closed, and it is not on the list: the 503
      // at once, and the backend got it exactly once.
      let label = 'an unlisted GET whose connection was made and closed starts the outage';
      onProbe = probeFailed;
      await listen(closing, backendPort);
      onRetryTimer = failOnRetry(label);
      const got = await sendTo(port, UNLISTED, 'GET');
      onRetryTimer = waitForReal;
      await closeRaw(closing);
      assertUnavailable(got, label);
      assertAttempts(attemptTimes, 1, label);
      if (closing.requests !== 1) fail(label + ': the backend must get it exactly once, got ' + closing.requests);
      if (!(await waitFor(() => outage.isAway))) fail(label + ': the failed probe must make the backend known to be away');
      if (probes.length !== 1) fail(label + ': one probe: ' + probes.length);
      assertOneErrorLine(label, /^proxy error GET \/v9\/made-up reused=false retry=false after=0ms not-repeated (socket hang up|read ECONNRESET)$/);
      let record = await takeRecord(label);
      if (record.row !== '503 ANY /*') fail(label + ': it did not wait, its record names ' + record.row);
      if (timers.all.length !== 0) fail(label + ': the read that starts the outage is not held: ' + timers.all.length);

      // Its connect failed, so nothing reached the backend: it is asked again
      // by itself to the end of the window, although the backend is known to
      // be away from its first failure on.
      label = 'a GET whose connect fails starts the outage';
      clearErrors();
      attemptTimes.length = 0;
      probes.length = 0;
      const through = await sendThroughOutage(label, 'GET', UNLISTED);
      assertUnavailable(through.got, label);
      if (!outage.isAway) fail(label + ': the failed probe must make the backend known to be away');
      if (through.waitedFor !== RETRY_WINDOW_MS) fail(label + ': it is asked again to the end of the window, waited ' + through.waitedFor);
      assertAttempts(attemptTimes, through.requested.length + 1, label);
      if (probes.length !== 1) fail(label + ': one probe, and none for the attempts that follow: ' + probes.length);
      if (timers.all.length !== 0) fail(label + ': the read that starts the outage is not held: ' + timers.all.length);
      record = await takeRecord(label);
      if (record.row !== '503 WAITED /*') fail(label + ': it waited, its record names ' + record.row);
    } finally {
      onProbe = probeGood;
      onHoldTimer = waitForReal;
      onRetryTimer = waitForReal;
      global.clearTimeout = clearTimer;
      await closeRaw(closing);
      endOutage();
    }
  });

  // Only a 200 with a JSON body that holds a string startedAt says that the
  // backend answers again. The probe is the real one here: a GET of /version
  // on a new connection, ended by the deadline of the background requests.
  add('hold: a probe answered with 502, 503, no JSON or a 200 without startedAt releases nothing', () =>
    whileAway('the answers of the probe', async (timers) => {
      const label = 'the answers of the probe';
      const forwarded = [];
      let probed = 0;
      // What the backend answers to the probe; null: nothing.
      let answer = null;
      const back = http.createServer((req, res) => {
        if (req.url !== '/version') {
          forwarded.push(req.method + ' ' + req.url);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{"back":true}');
          return;
        }
        probed += 1;
        if (answer === null) return;
        res.writeHead(answer[0], { 'content-type': 'application/json' });
        res.end(answer[1]);
      });
      await listen(back, backendPort);
      const held = (await holdOne(label, UNLISTED)).answer;
      onProbe = probeForReal;
      for (const [what, status, body] of [
        ['a 502', 502, '{"startedAt":"2027-01-01T00:00:00.000Z"}'],
        ['a 503', 503, '{"startedAt":"2027-01-01T00:00:00.000Z"}'],
        ['a 504', 504, '{"startedAt":"2027-01-01T00:00:00.000Z"}'],
        ['a 404', 404, '{"startedAt":"2027-01-01T00:00:00.000Z"}'],
        ['a 200 that is no JSON', 200, '<html>'],
        ['a 200 without a body', 200, ''],
        ['a 200 without startedAt', 200, '{"commit":"made-up"}'],
        ['a 200 whose startedAt is no string', 200, '{"startedAt":5}'],
        ['a 200 whose body is null', 200, 'null'],
        ['a 200 whose body is a string', 200, '"startedAt"'],
      ]) {
        answer = [status, body];
        const before = probed;
        timers.fire(theOne(timers, 'probeAgain', `${label}, ${what}`), label);
        if (!(await waitFor(() => timers.pending('probeAgain').length === 1))) fail(`${label}: ${what} is a failed probe, which the next one follows`);
        if (probed !== before + 1) fail(`${label}: ${what}, the backend must get one probe, got ${probed - before}`);
        if (!outage.isAway || outage.holding !== 1) fail(`${label}: ${what} must release nothing, away ${outage.isAway}, held ${outage.holding}`);
      }
      // No answer at all: the probe ends with the deadline of the background
      // requests. A lower bound, never a bound on how long the run takes.
      answer = null;
      const t0 = performance.now();
      timers.fire(theOne(timers, 'probeAgain', label + ', no answer'), label);
      if (!(await waitFor(() => timers.pending('probeAgain').length === 1))) fail(label + ': a probe without an answer must end with the deadline and be followed by the next one');
      if (performance.now() - t0 < config.requestTimeoutMs - 20) fail(`${label}: the probe must not end before its deadline of ${config.requestTimeoutMs} ms`);
      if (!outage.isAway || outage.holding !== 1) fail(label + ': a probe without an answer must release nothing');
      if (forwarded.length !== 0) fail(label + ': nothing may be sent while every probe fails: ' + JSON.stringify(forwarded));
      assertAttempts(attemptTimes, 0, label);
      if (probeOptions.length === 0 || probeOptions.some((options) => options.agent !== false || options.path !== '/version' || options.method !== 'GET')) {
        fail(label + ': every probe is a GET of /version on a connection of its own: ' + JSON.stringify(probeOptions.map((options) => [options.method, options.path, options.agent])));
      }

      answer = [200, '{"commit":"made-up","startedAt":"2027-01-01T00:00:00.000Z"}'];
      timers.fire(theOne(timers, 'probeAgain', label + ', a good answer'), label);
      const got = await answered(held, label);
      await close(back);
      if (got.status !== 200 || got.body !== '{"back":true}') fail(label + ': after a good probe the read is answered, status ' + got.status);
      if (JSON.stringify(forwarded) !== JSON.stringify(['GET ' + UNLISTED])) fail(label + ': the backend must get the read exactly once: ' + JSON.stringify(forwarded));
    }),
  );

  // An answer of the backend to a forwarded request says nothing about a
  // backend that is away when it is a 502, 503 or 504: it starts no hold, and
  // it ends none. An answer below 500 ends it.
  add('hold: a forwarded 502, 503 or 504 neither starts nor ends the away state', async () => {
    let status = 502;
    const back = http.createServer((req, res) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end('{}');
    });
    await listen(back, backendPort);
    for (status of [502, 503, 504]) {
      const label = 'a forwarded ' + status + ' while the backend is not away';
      onRetryTimer = failOnRetry(label);
      const got = await send(port, 'GET');
      onRetryTimer = waitForReal;
      if (got.status !== status) fail(label + ': the answer is passed on, got ' + got.status);
      if (outage.isAway || probes.length !== 0) fail(`${label}: it starts nothing, away ${outage.isAway}, probes ${probes.length}`);
    }
    await close(back);
    backendAgent.destroy();
    clearErrors();
    attemptTimes.length = 0;

    await whileAway('a forwarded 5xx while the backend is away', async (timers) => {
      let label = 'a forwarded 5xx while the backend is away';
      const held = (await holdOne(label, UNLISTED)).answer;
      await listen(back, backendPort);
      // 300 ms of the window are over.
      now += 300;
      for (status of [500, 502, 503, 504]) {
        // A request with a body is sent while the backend is away.
        const got = await send(port, 'POST', { 'content-type': 'application/json' }, '{}');
        if (got.status !== status) fail(`${label}: the ${status} is passed on, got ${got.status}`);
        if (!outage.isAway || outage.holding !== 1) fail(`${label}: a forwarded ${status} must not end the state, away ${outage.isAway}, held ${outage.holding}`);
      }
      if (timers.pending('probeAgain').length !== 1 || timers.pending('endHold').length !== 1) fail(label + ': the probe and the window of the held read go on');
      // The window of the outage goes on as well: it was not started again.
      if (outage.remainingMs(now, RETRY_WINDOW_MS) !== RETRY_WINDOW_MS - 300) fail(label + ': a forwarded 5xx leaves the start of the outage where it is');

      label = 'a forwarded answer below 500 while the backend is away';
      status = 404;
      const got = await send(port, 'POST', { 'content-type': 'application/json' }, '{}');
      if (got.status !== 404) fail(label + ': the 404 is passed on, got ' + got.status);
      if (outage.isAway) fail(label + ': it ends the state');
      const sent = await answered(held, label);
      if (sent.status !== 404) fail(label + ': the held read is sent and answered, got ' + sent.status);
      if (timers.pending('probeAgain').length !== 0) fail(label + ': no probe is pending once the state ended');
      if (probes.length !== 0) fail(label + ': no probe was needed: ' + probes.length);
      await close(back);
    });
  });

  // A read that was held and sent is decided like every other attempt, by the
  // one rule, and is never held a second time: made and closed, an unlisted
  // one gets the 503 at once, and a listed one is asked again by itself.
  add('hold: a released read that is made and closed gets the 503 and is not held again', async () => {
    const closing = rawBackend((c) => {
      closing.requests += 1;
      c.destroy();
    });
    closing.requests = 0;
    await whileAway('an unlisted read, held and sent', async (timers) => {
      const label = 'an unlisted read, held and sent';
      const held = (await holdOne(label, UNLISTED)).answer;
      await listen(closing, backendPort);
      onProbe = probeGood;
      onRetryTimer = failOnRetry(label);
      now += 300;
      timers.fire(theOne(timers, 'probeAgain', label), label);
      const got = await answered(held, label);
      await closeRaw(closing);
      assertUnavailable(got, label);
      assertAttempts(attemptTimes, 1, label);
      if (closing.requests !== 1) fail(label + ': the backend must get it exactly once, got ' + closing.requests);
      assertOneErrorLine(label, /^proxy error GET \/v9\/made-up reused=false retry=false after=300ms not-repeated (socket hang up|read ECONNRESET)$/);
      if (outage.holding !== 0) fail(label + ': it is not held again');
      // One of the first reads sent failed at its connection: away again.
      if (!outage.isAway) fail(label + ': a first read whose connection fails makes the backend known to be away again');
      const record = await takeRecord(label);
      if (record.row !== '503 WAITED /*') fail(label + ': it waited, its record names ' + record.row);
    });

    closing.requests = 0;
    clearErrors();
    attemptTimes.length = 0;
    await whileAway('a listed read, held and sent', async (timers) => {
      const label = 'a listed read, held and sent';
      const held = (await holdOne(label, LISTED)).answer;
      await listen(closing, backendPort);
      onProbe = probeGood;
      const requested = [];
      onRetryTimer = (retry, ms) => {
        requested.push(ms);
        if (requested.length > 100) fail(label + ': the retries must end with the window, requested ' + requested.length);
        if (outage.holding !== 0) fail(label + ': a read that was sent is not held again');
        return retryAtOnce(retry, ms);
      };
      now += 300;
      timers.fire(theOne(timers, 'probeAgain', label), label);
      const got = await answered(held, label);
      onRetryTimer = waitForReal;
      await closeRaw(closing);
      assertUnavailable(got, label);
      // The window runs from the start of the outage: 300 ms of it were over
      // when the read was sent.
      const waitedFor = requested.reduce((sum, ms) => sum + ms, 0);
      if (waitedFor !== RETRY_WINDOW_MS - 300) fail(`${label}: it is asked again for the ${RETRY_WINDOW_MS - 300} ms that are left of the window, waited ${waitedFor}`);
      assertAttempts(attemptTimes, requested.length + 1, label);
      if (closing.requests !== requested.length + 1) fail(label + ': every attempt reaches the backend, got ' + closing.requests);
      assertOneErrorLine(label, new RegExp(`^proxy error GET /v1/other reused=false retry=true after=${RETRY_WINDOW_MS}ms (socket hang up|read ECONNRESET)$`));
    });
  });

  // The window ends while a read is held: the unchanged 503, the read was
  // never sent, and its line says so.
  add('hold: the window ends while a read is held: the 503, and the read was never sent', () =>
    whileAway('the window ends', async (timers) => {
      const label = 'the window ends';
      // 300 ms of the window are over when the read arrives.
      now += 300;
      const held = (await holdOne(label, LISTED)).answer;
      const windowEnd = theOne(timers, 'endHold', label);
      if (windowEnd.ms !== RETRY_WINDOW_MS - 300) fail(`${label}: it is held for the ${RETRY_WINDOW_MS - 300} ms that are left of the window, asked for ${windowEnd.ms}`);
      const probe = theOne(timers, 'probeAgain', label);
      now += windowEnd.ms;
      timers.fire(windowEnd, label);
      const got = await answered(held, label);
      assertUnavailable(got, label);
      assertAttempts(attemptTimes, 0, label);
      assertOneErrorLine(label, NOT_SENT_LINE('GET', '/v1/other', RETRY_WINDOW_MS - 300));
      if (JSON.stringify(waitedMs()) !== JSON.stringify([RETRY_WINDOW_MS - 300])) fail(label + ': one line with its wait: ' + JSON.stringify(warnLines));
      const record = await takeRecord(label);
      if (record.row !== '503 WAITED /*') fail(label + ': it waited, its record names ' + record.row);
      if (outage.holding !== 0 || forward.waiting !== 0) fail(`${label}: its place is free, held ${outage.holding}, waiting ${forward.waiting}`);
      if (!probe.isCleared) fail(label + ': nobody is held any more, so no probe stays pending');

      // A read that arrives after the window is not held: it makes its one
      // attempt, as before.
      const after = 'a read that arrives after the window';
      clearLines();
      onRetryTimer = failOnRetry(after);
      const late = await send(port, 'GET');
      onRetryTimer = waitForReal;
      assertUnavailable(late, after);
      assertAttempts(attemptTimes, 1, after);
      assertOneErrorLine(after, /^proxy error GET \/v1\/other reused=false retry=false after=0ms connect ECONNREFUSED /);
      if (timers.pending('endHold').length !== 0) fail(after + ': it is not held');
    }),
  );

  // A held read waits for what is left of the window at most, with the window
  // of a deployment as with any other: the maximum of the row of the wait, the
  // window and the default maximum, covers it.
  add('hold: a held read waits no longer than the window the row of the wait covers', () =>
    withDefaultWindow((windowMs) =>
      whileAway('the default window', async (timers) => {
        const label = 'the default window';
        const { DEFAULT_MAX_RESPONSE_MS } = dist('config/response-time.js');
        const { FILE, readRows } = require('../scripts/response-times/update');
        const third = Math.floor(windowMs / 3);
        now += third;
        const { req, res } = fakeExchange();
        let isCalled = 0;
        proxy(req, res, () => {
          isCalled += 1;
        });
        if (outage.holding !== 1) fail(label + ': the read must be held');
        if (isCalled !== 1) fail(label + ': a held read is one that waited, told ' + isCalled + ' times');
        const windowEnd = theOne(timers, 'endHold', label);
        if (windowEnd.ms !== windowMs - third) fail(`${label}: it is held for the ${windowMs - third} ms that are left, asked for ${windowEnd.ms}`);
        if (String(windowMs + DEFAULT_MAX_RESPONSE_MS) !== readRows(FILE).get('WAITED /*')?.max) {
          fail(label + ': the row WAITED /* must have the maximum of the window and the default maximum: ' + readRows(FILE).get('WAITED /*')?.max);
        }
        res.emit('close');
      }),
    ),
  );

  // A client that leaves while its read is held: the read is taken out,
  // nothing is sent, no timer is left and nothing is logged.
  add('hold: a client that leaves while it is held is taken out, and no timer is left', () =>
    whileAway('a client that leaves', async (timers) => {
      for (const [event, emit] of [
        ['close', (q, r) => r.emit('close')],
        ['aborted', (q) => q.emit('aborted')],
      ]) {
        const label = 'client gone (' + event + ') while its read is held';
        const { req, res } = fakeExchange();
        proxy(req, res);
        if (outage.holding !== 1 || forward.waiting !== 1) fail(`${label}: the read must be held, held ${outage.holding}, waiting ${forward.waiting}`);
        const windowEnd = theOne(timers, 'endHold', label);
        const probe = theOne(timers, 'probeAgain', label);
        emit(req, res);
        if (outage.holding !== 0 || forward.waiting !== 0) fail(`${label}: its place is free at once, held ${outage.holding}, waiting ${forward.waiting}`);
        if (!windowEnd.isCleared || !probe.isCleared) fail(label + ': no timer may be left');
        if (timers.pending('endHold').length + timers.pending('probeAgain').length + timers.pending('releaseNext').length !== 0) fail(label + ': no timer may be pending');
      }
      // A real client that closes its connection.
      const label = 'a client that closes its connection while its read is held';
      await sendAndLeave(port, waitFor(() => outage.holding === 1));
      if (!(await waitFor(() => outage.holding === 0))) fail(label + ': the read must be taken out');
      const record = await takeRecord(label);
      if (record.row !== '200 WAITED /* aborted') fail(label + ': it waited, its record names ' + record.row);
      // The backend is there again: nothing is sent for a client that left.
      const back = answeringBackend();
      await listen(back, backendPort);
      await sleep(50);
      await close(back);
      if (back.seen.length !== 0) fail(label + ': nothing may be sent for a client that left: ' + JSON.stringify(back.seen));
      assertAttempts(attemptTimes, 0, label);
      if (errorLines.length !== 0) fail(label + ': must not log an error: ' + JSON.stringify(errorLines));
    }),
  );

  // The held reads take the places of the waiting requests: the read beyond
  // the bound gets the 503 at once and is not sent.
  add('hold: the read beyond the bound of the waiting requests gets the 503 at once and is not sent', () =>
    whileAway('beyond the bound', async () => {
      const label = 'beyond the bound';
      const max = forwardJs.BACKEND_RETRY_MAX_WAITING;
      const reads = [];
      for (let i = 0; i < max; i += 1) {
        const exchange = fakeExchange();
        reads.push(exchange);
        proxy(exchange.req, exchange.res);
      }
      if (outage.holding !== max || forward.waiting !== max) fail(`${label}: ${max} reads must be held, held ${outage.holding}, waiting ${forward.waiting}`);
      const got = await send(port, 'GET');
      assertUnavailable(got, label);
      assertAttempts(attemptTimes, 0, label);
      if (outage.holding !== max || forward.waiting !== max) fail(`${label}: the read beyond the bound is not held, held ${outage.holding}`);
      if (warnLines.length !== 2 || warnLines[0] !== AWAY_LINE || !warnLines[1].includes('too many requests wait for the backend, not sent again GET /v1/other')) fail(label + ': one line for the read beyond the bound: ' + JSON.stringify(warnLines));
      assertOneErrorLine(label, NOT_SENT_LINE('GET', '/v1/other', 0));
      const record = await takeRecord(label);
      if (record.row !== '503 ANY /*') fail(label + ': it did not wait, its record names ' + record.row);
      // A place that becomes free is taken again.
      reads[0].res.emit('close');
      const next = fakeExchange();
      reads.push(next);
      proxy(next.req, next.res);
      if (outage.holding !== max) fail(label + ': a free place must be taken again, held ' + outage.holding);
      for (const { res } of reads) res.emit('close');
    }),
  );

  // The held reads are sent in the order they arrived, ten at once and the
  // next ten after 100 ms.
  add('hold: the held reads are sent in the order of arrival, ten every 100 ms', () =>
    whileAway('the order of the held reads', async (timers) => {
      const label = 'the order of the held reads';
      if (HOLD.BACKEND_RELEASE_BATCH !== 10 || HOLD.BACKEND_RELEASE_INTERVAL_MS !== 100) {
        fail(`${label}: ten reads every 100 ms: ${HOLD.BACKEND_RELEASE_BATCH}, ${HOLD.BACKEND_RELEASE_INTERVAL_MS}`);
      }
      const COUNT = 25;
      const pathOf = (i) => UNLISTED + '?n=' + i;
      const held = [];
      for (let i = 0; i < COUNT; i += 1) held.push((await holdOne(label, pathOf(i), i % 3 === 0 ? 'HEAD' : 'GET')).answer);
      const back = answeringBackend();
      await listen(back, backendPort);
      onProbe = probeGood;
      timers.fire(theOne(timers, 'probeAgain', label), label);
      for (const sent of [10, 20, COUNT]) {
        if (!(await waitFor(() => back.seen.length === sent))) fail(`${label}: ${sent} reads must have reached the backend, got ${back.seen.length}`);
        // A further read would follow at once; the pause lets it show.
        await sleep(30);
        if (attemptOptions.length !== sent || back.seen.length !== sent) fail(`${label}: at most ten reads at once, sent ${attemptOptions.length} where ${sent} are due`);
        if (outage.holding !== COUNT - sent) fail(`${label}: ${COUNT - sent} reads must still be held, held ${outage.holding}`);
        if (sent === COUNT) break;
        const next = theOne(timers, 'releaseNext', label);
        if (next.ms !== HOLD.BACKEND_RELEASE_INTERVAL_MS) fail(`${label}: the next reads follow after ${HOLD.BACKEND_RELEASE_INTERVAL_MS} ms, asked for ${next.ms}`);
        timers.fire(next, label);
      }
      if (timers.pending('releaseNext').length !== 0) fail(label + ': nothing is left to send');
      const order = attemptOptions.map((options) => options.path);
      if (JSON.stringify(order) !== JSON.stringify(Array.from({ length: COUNT }, (unused, i) => pathOf(i)))) fail(label + ': the reads must be sent in the order they arrived: ' + JSON.stringify(order));
      for (const pending of held) {
        const got = await answered(pending, label);
        if (got.status !== 200) fail(label + ': every read is answered, got ' + got.status);
      }
      await close(back);
      if ([...back.seen].sort().join() !== Array.from({ length: COUNT }, (unused, i) => (i % 3 === 0 ? 'HEAD ' : 'GET ') + pathOf(i)).sort().join()) {
        fail(label + ': the backend must get every read exactly once: ' + JSON.stringify(back.seen));
      }
      if (errorLines.length !== 0) fail(label + ': must not log an error: ' + JSON.stringify(errorLines));
    }),
  );

  // The first reads sent are the canary. When the connection of one of them
  // fails, the backend is away again and what is still held was never sent.
  add('hold: the first reads sent are the canary: when one fails the rest stays held', () =>
    whileAway('the canary', async (timers) => {
      const label = 'the canary';
      const COUNT = 15;
      const pathOf = (i) => UNLISTED + '?n=' + i;
      const held = [];
      for (let i = 0; i < COUNT; i += 1) held.push((await holdOne(label, pathOf(i))).answer);
      // The probe is good, but no connection to the backend is made: the first
      // ten find it refused. Their retries are kept, not run.
      onProbe = probeGood;
      onRetryTimer = timers.arm;
      timers.fire(theOne(timers, 'probeAgain', label), label);
      if (!(await waitFor(() => outage.isAway))) fail(label + ': a first read whose connection fails makes the backend known to be away again');
      if (!(await waitFor(() => timers.pending('').length === 10))) fail(label + ': each of the first ten is asked again by itself, pending ' + timers.pending('').length);
      assertAttempts(attemptTimes, 10, label);
      if (outage.holding !== COUNT - 10) fail(`${label}: the other ${COUNT - 10} stay held, held ${outage.holding}`);
      if (timers.pending('releaseNext').length !== 0) fail(label + ': nothing more is sent while the backend is away again');
      if (JSON.stringify(attemptOptions.map((options) => options.path)) !== JSON.stringify(Array.from({ length: 10 }, (unused, i) => pathOf(i)))) fail(label + ': the first ten in their order');
      const lines = warnLines.filter((line) => line === AWAY_LINE || BACK_LINE.test(line));
      if (lines.length !== 3 || lines[0] !== AWAY_LINE || BACK_LINE.exec(lines[1])?.[1] !== String(COUNT) || lines[2] !== AWAY_LINE) {
        fail(label + ': one line for the backend that is away, one for the backend that answers again, one for the backend that is away again: ' + JSON.stringify(warnLines));
      }

      // The backend is there: the next probe sends the five that were held,
      // and the ten that were sent before are answered by their own retries.
      const back = answeringBackend();
      await listen(back, backendPort);
      timers.fire(theOne(timers, 'probeAgain', label), label);
      if (!(await waitFor(() => back.seen.length === COUNT - 10))) fail(label + ': the held reads are sent after the next good probe, got ' + back.seen.length);
      for (const retry of timers.pending('')) timers.fire(retry, label);
      for (const pending of held) {
        const got = await answered(pending, label);
        if (got.status !== 200) fail(label + ': every read is answered, got ' + got.status);
      }
      await close(back);
      if ([...back.seen].sort().join() !== Array.from({ length: COUNT }, (unused, i) => 'GET ' + pathOf(i)).sort().join()) {
        fail(label + ': the backend must get every read exactly once: ' + JSON.stringify(back.seen));
      }
      if (errorLines.length !== 0) fail(label + ': must not log an error: ' + JSON.stringify(errorLines));
    }),
  );

  // A request with a body is never held, also one whose body has not arrived:
  // its headers decide. A HEAD, an OPTIONS and a GET without a body are held.
  add('hold: a request with a body is never held, a HEAD and an OPTIONS are', () =>
    whileAway('what is held', async (timers) => {
      let label = 'a request with a body while the backend is away';
      for (const [method, headers, body] of [
        ['POST', { 'content-type': 'application/json' }, '{}'],
        ['PUT', { 'content-length': '0' }, undefined],
        ['DELETE', {}, undefined],
        ['GET', { 'content-length': '3' }, 'abc'],
        ['OPTIONS', { 'transfer-encoding': 'chunked' }, 'abc'],
      ]) {
        attemptTimes.length = 0;
        onRetryTimer = failOnRetry(label);
        const got = await sendTo(port, UNLISTED, method, headers, body);
        onRetryTimer = waitForReal;
        assertUnavailable(got, `${label}, ${method} ${JSON.stringify(headers)}`);
        assertAttempts(attemptTimes, 1, `${label}, ${method} ${JSON.stringify(headers)}`);
        if (outage.holding !== 0) fail(`${label}: ${method} ${JSON.stringify(headers)} must not be held`);
      }
      // The head of a POST says that a body follows; the body never arrives.
      label = 'a POST whose body has not arrived';
      attemptTimes.length = 0;
      const client = net.connect(port, '127.0.0.1');
      client.on('error', () => {});
      let answer = '';
      client.on('data', (chunk) => {
        answer += chunk;
      });
      client.write(`POST ${UNLISTED} HTTP/1.1\r\nhost: made-up.test\r\ncontent-type: application/json\r\ncontent-length: 5\r\n\r\n`);
      if (!(await waitFor(() => answer.includes('\r\n\r\n')))) fail(label + ': it must be sent at once and answered');
      client.destroy();
      if (!answer.startsWith('HTTP/1.1 503 ')) fail(label + ': the backend is away, so the 503: ' + answer.split('\r\n')[0]);
      assertAttempts(attemptTimes, 1, label);
      if (outage.holding !== 0 || timers.pending('endHold').length !== 0) fail(label + ': it must not be held');

      label = 'a bodyless read while the backend is away';
      attemptTimes.length = 0;
      const held = [];
      for (const [method, headers] of [
        ['HEAD', {}],
        ['OPTIONS', {}],
        ['GET', { 'content-length': '0' }],
        ['HEAD', { 'content-length': '0' }],
      ]) {
        held.push([method, (await holdOne(`${label}, ${method} ${JSON.stringify(headers)}`, UNLISTED, method, headers)).answer]);
      }
      assertAttempts(attemptTimes, 0, label);
      attemptOptions.length = 0;
      const back = answeringBackend();
      await listen(back, backendPort);
      onProbe = probeGood;
      timers.fire(theOne(timers, 'probeAgain', label), label);
      for (const [method, pending] of held) {
        const got = await answered(pending, label);
        if (got.status !== 200) fail(`${label}: the ${method} is sent and answered, got ${got.status}`);
      }
      await close(back);
      if (JSON.stringify(attemptOptions.map((options) => options.method)) !== JSON.stringify(held.map(([method]) => method))) fail(label + ': each is sent in its order: ' + JSON.stringify(attemptOptions.map((options) => options.method)));
      if ([...back.seen].sort().join() !== held.map(([method]) => method + ' ' + UNLISTED).sort().join()) fail(label + ': the backend must get each exactly once: ' + JSON.stringify(back.seen));
    }),
  );

  // The probe is made only while a read is held, and never after the shutdown
  // began.
  add('hold: the probe stops when nobody waits and at the shutdown', () =>
    whileAway('the end of the probe', async (timers) => {
      let label = 'nobody waits';
      const holdFake = () => {
        const exchange = fakeExchange();
        proxy(exchange.req, exchange.res);
        return exchange;
      };
      let read = holdFake();
      const probe = theOne(timers, 'probeAgain', label);
      read.res.emit('close');
      if (!probe.isCleared) fail(label + ': the pending probe must be cleared when the last read leaves');
      if (probes.length !== 0) fail(label + ': no probe without a read: ' + probes.length);

      // More than a second after the last probe: the read that arrives is
      // followed by a probe at once, and that one by the next.
      label = 'a read that arrives more than a second after the last probe';
      now += HOLD.BACKEND_PROBE_INTERVAL_MS + 100;
      read = holdFake();
      if (probes.length !== 1) fail(label + ': one probe at once: ' + probes.length);
      if (!(await waitFor(() => timers.pending('probeAgain').length === 1))) fail(label + ': the failed probe must be followed by the next one');

      // The shutdown: the pending probe is cleared, and no further one starts,
      // not for the read that is held, not for one that arrives, and not for
      // the start of an outage.
      label = 'the shutdown';
      const pending = theOne(timers, 'probeAgain', label);
      outage.stop();
      try {
        if (!pending.isCleared) fail(label + ': the pending probe must be cleared');
        const second = holdFake();
        await sleep(20);
        if (probes.length !== 1 || timers.pending('probeAgain').length !== 0) fail(`${label}: no probe after the shutdown began, made ${probes.length - 1}, pending ${timers.pending('probeAgain').length}`);
        read.res.emit('close');
        second.res.emit('close');
        endOutage();
        await startOutage(label);
        if (probes.length !== 1) fail(label + ': the start of an outage makes no probe after the shutdown began: ' + (probes.length - 1));
      } finally {
        // The application of this test goes on after the case.
        outage.isStopped = false;
      }
    }),
  );

  if (process.argv[2] === '--cases') {
    process.stdout.write(cases.map(([name]) => name).join('\n') + '\n');
    process.exit(0);
  }
  const only = process.env.PROXY_RETRY_CASE;
  const chosen = cases.filter(([name]) => only === undefined || name === only);
  if (chosen.length === 0) fail('no case named ' + only);
  for (const [, run] of chosen) {
    // Every case starts without a connection kept from the one before it.
    backendAgent.destroy();
    clearErrors();
    attemptTimes.length = 0;
    attemptOptions.length = 0;
    failures.length = 0;
    probes.length = 0;
    probeOptions.length = 0;
    onProbe = probeGood;
    onRetryTimer = waitForReal;
    onConnectTimer = waitForReal;
    onHoldTimer = waitForReal;
    await run();
  }

  await close(server);
  await app.close();

  process.stdout.write('ok proxy_cancel_retry\n');
  process.exit(0);
}

main().catch((err) => fail(err && err.stack ? err.stack : String(err)));
