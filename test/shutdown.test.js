'use strict';

// graceful_shutdown: on SIGTERM/SIGINT the listener stays open and new
// requests are served with Connection: close, idle keep-alive connections are
// closed, wallet event streams end cleanly and the background timers stop; the
// process exits 0 after a quiet window of SHUTDOWN_QUIET_MS without a request
// in flight, or at SHUTDOWN_GRACE_MS (the rest is cut, exit 0); a second
// signal exits 1 at once.
// In-process runs use a fake signal source and a recorded exit; the process
// runs start `node dist/main.js` and send real signals. Only local sockets.

const http = require('http');
const net = require('net');
const { EventEmitter } = require('events');
const { spawn } = require('child_process');
const { loadFrontApi, dist, mainJs } = require('./support/front-api');

const { ShutdownService, SHUTDOWN_SIGNALS, SHUTDOWN_QUIET_MS } = dist('shutdown/shutdown.service.js');
const { CacheRefreshService } = dist('listed-route/cache-refresh.service.js');
const { UpstreamStatusService } = dist('version/upstream-status.service.js');
const { WalletForwardService } = dist('wallet/wallet-forward.service.js');

function fail(msg) {
  process.stderr.write('FAIL: graceful_shutdown: ' + msg + '\n');
  process.exit(1);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Waits for an event. The watchdog names an event that never comes; it only
// replaces a hang of the job, so a slow run never fails here.
const WATCHDOG_MS = 30000;
async function until(check, what) {
  const t0 = Date.now();
  while (!check()) {
    if (Date.now() - t0 > WATCHDOG_MS) fail('never happened: ' + what);
    await sleep(5);
  }
}

// The grace of every case that must end by the quiet window: far beyond the
// case, so a slow run never reaches it. The log line tells which one ended it.
const LONG_GRACE_MS = 60000;
// The cases with this grace turn the idle close of Node's server off
// (keepAliveTimeout 0), so only the shutdown can close an idle connection.

function listen(srv, port) {
  return new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(port ?? 0, '127.0.0.1', () => resolve(srv.address().port));
  });
}

async function freePort() {
  const srv = net.createServer();
  const port = await listen(srv, 0);
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

// Backend stub: /v1/slow answers when the test calls `srv.release()`, /v1/hang
// never, the rest at once. `srv.held` and `srv.hanging` count the requests that
// arrived there.
function backendStub() {
  const answers = [];
  const srv = http.createServer((req, res) => {
    const answer = () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"slow":true}');
    };
    if (req.url === '/v1/hang') {
      srv.hanging += 1;
    } else if (req.url === '/v1/slow') {
      answers.push(answer);
      srv.held += 1;
    } else {
      answer();
    }
  });
  srv.held = 0;
  srv.hanging = 0;
  srv.release = () => answers.splice(0).forEach((answer) => answer());
  srv.keepAliveTimeout = 60000;
  return srv;
}

// Wallet stub: an event stream that never ends by itself.
function walletStub(state) {
  return http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"n":0}\n\n');
    const t = setInterval(() => res.write('data: {"n":1}\n\n'), 50);
    res.on('close', () => {
      clearInterval(t);
      state.upstreamClosed = true;
    });
  });
}

function get(port, path, agent) {
  return new Promise((resolve) => {
    const req = http.get({ hostname: '127.0.0.1', port, path, agent: agent ?? false }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, body, complete: res.complete }));
      res.on('error', (err) => resolve({ error: err.code ?? err.message }));
    });
    req.on('error', (err) => resolve({ error: err.code ?? err.message }));
  });
}

// A wallet login record (feature walletLoginMetrics) or its preflight, with
// the status and Connection header of the answer.
function sendRecord(port, method) {
  return new Promise((resolve) => {
    const body = method === 'POST' ? Buffer.from(JSON.stringify(WALLET_LOGIN_RECORD)) : null;
    const headers = body ? { 'content-type': 'application/json', 'content-length': body.length } : {};
    const req = http.request({ hostname: '127.0.0.1', port, path: '/v1/telemetry/wallet-login', method, headers, agent: false }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode, connection: res.headers.connection, via: res.headers['x-front-api'] }));
    });
    req.on('error', (err) => resolve({ error: err.code ?? err.message }));
    req.end(body ?? undefined);
  });
}

const WALLET_LOGIN_RECORD = {
  v: 1,
  attemptId: '0123456789abcdef',
  outcome: 'success',
  phase: 'session',
  timings: { discovery: 400, session: 30 },
  walletFamily: 'rabby',
  walletSource: 'eip6963',
  walletCount: 1,
  browserFamily: 'chrome',
  browserVersion: 131,
  mobile: false,
  flow: 'login',
  retry: 0,
};

// A request with its status, Connection header and completeness.
function getHead(port, path) {
  return new Promise((resolve) => {
    const req = http.get({ hostname: '127.0.0.1', port, path, agent: false }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode, connection: res.headers.connection, complete: res.complete }));
    });
    req.on('error', (err) => resolve({ error: err.code ?? err.message }));
  });
}

async function inProcess() {
  const slow = backendStub();
  const backendPort = await listen(slow);
  const walletState = { upstreamClosed: false };
  const wallet = walletStub(walletState);
  const walletPort = await listen(wallet);
  process.env.BACKEND_URL = 'http://127.0.0.1:' + backendPort;
  process.env.WALLET_API_URL = 'http://127.0.0.1:' + walletPort;
  process.env.SHUTDOWN_GRACE_MS = String(LONG_GRACE_MS);
  delete process.env.SQL_HOST;
  const lines = [];
  console.error = (...args) => lines.push(args.join(' '));

  // 1. Graceful: an in-flight slow forward completes, the event stream ends
  //    cleanly, an idle keep-alive connection is closed, timers stop, exit 0.
  //    The wallet login records are on, so their local answers are drained too.
  let s = await loadFrontApi({ featureSelection: { env: 'fixture', config: { walletLoginMetrics: true } } });
  if (s.config.shutdownGraceMs !== LONG_GRACE_MS) fail('SHUTDOWN_GRACE_MS env');
  let shutdown = s.app.get(ShutdownService);
  const refresh = s.app.get(CacheRefreshService);
  const probes = s.app.get(UpstreamStatusService);
  refresh.startBackgroundRefresh();
  probes.startBackgroundChecks();
  if (refresh.timers.length !== 2 || probes.timers.length !== 1) fail('background timers must be recorded');
  const exits = [];
  shutdown.exit = (code) => exits.push({ code, at: Date.now() });
  const proc = new EventEmitter();
  shutdown.install(proc);
  if (JSON.stringify(SHUTDOWN_SIGNALS) !== '["SIGTERM","SIGINT"]') fail('signals');
  s.server.keepAliveTimeout = 0;
  const port = await listen(s.server);
  const keepAlive = new http.Agent({ keepAlive: true });
  await get(port, '/version', keepAlive);
  const idleSocket = Object.values(keepAlive.freeSockets)[0][0];
  let idleClosed = false;
  idleSocket.on('close', () => (idleClosed = true));
  const inFlight = get(port, '/v1/slow');
  let isStreaming = false;
  const stream = new Promise((resolve) => {
    http.get({ hostname: '127.0.0.1', port, path: '/v1/wallet/events', agent: false }, (res) => {
      let body = '';
      res.on('data', (c) => {
        body += c;
        isStreaming = true;
      });
      res.on('end', () => resolve({ complete: res.complete, body }));
      res.on('error', () => resolve({ complete: false, body }));
    });
  });
  await until(() => slow.held === 1 && isStreaming, 'the slow request and the first event before the signal');
  proc.emit('SIGTERM');
  // The listener stays open: new requests during the drain are served, with Connection: close.
  const local = await getHead(port, '/version');
  if (local.status !== 200 || local.connection !== 'close') fail('a listed request during the drain must be served with Connection: close: ' + JSON.stringify(local));
  const forwarded = await getHead(port, '/v1/fast');
  if (forwarded.status !== 200 || forwarded.connection !== 'close') fail('a forwarded request during the drain must be served with Connection: close: ' + JSON.stringify(forwarded));
  for (const method of ['POST', 'OPTIONS']) {
    const record = await sendRecord(port, method);
    if (record.status !== 204 || record.via !== 'local' || record.connection !== 'close') {
      fail('a wallet login ' + method + ' during the drain must be answered locally with Connection: close: ' + JSON.stringify(record));
    }
  }
  const streamEnd = await stream;
  if (!streamEnd.complete || !streamEnd.body.startsWith('data: {"n":0}')) fail('event stream must end cleanly: ' + JSON.stringify(streamEnd));
  // An event stream that starts during the drain is ended as well.
  const lateStream = await getHead(port, '/v1/wallet/events');
  if (!lateStream.complete) fail('an event stream started during the drain must end at once: ' + JSON.stringify(lateStream));
  // Longer than the quiet window: only the request in flight holds the exit.
  await sleep(3 * SHUTDOWN_QUIET_MS);
  if (exits.length !== 0) fail('no exit while a request is in flight');
  // The last request ends after its release, so the quiet window starts after it.
  const releasedAt = Date.now();
  slow.release();
  const done = await inFlight;
  if (done.status !== 200 || done.body !== '{"slow":true}' || !done.complete) fail('in-flight request must complete: ' + JSON.stringify(done));
  // Lower bounds only: a test never fails because the run was slow. The log line
  // below tells the quiet window from the grace.
  await until(() => exits.length > 0, 'the exit after the last request');
  if (exits.length !== 1 || exits[0].at - releasedAt < SHUTDOWN_QUIET_MS) {
    fail('exit must follow the quiet window after the last request: ' + JSON.stringify(exits) + ' released ' + releasedAt);
  }
  await until(() => idleClosed, 'an idle keep-alive connection must be closed');
  await until(() => walletState.upstreamClosed, 'the wallet upstream request must be closed');
  if (refresh.timers.length !== 0 || probes.timers.length !== 0) fail('background timers must stop');
  if (exits.length !== 1 || exits[0].code !== 0) fail('one exit 0 expected, got ' + JSON.stringify(exits));
  if (!lines.some((l) => l.startsWith('shutdown: SIGTERM received, draining, grace ' + LONG_GRACE_MS + 'ms'))) fail('signal log line');
  if (!lines.some((l) => l.includes('quiet, all requests finished') && l.includes('2 event stream(s) ended'))) fail('finish log line: ' + lines.join(' | '));
  if (SHUTDOWN_QUIET_MS !== 100) fail('quiet window must be 100 ms');
  // A second signal exits at once with 1.
  proc.emit('SIGINT');
  if (exits.length !== 2 || exits[1].code !== 1) fail('a second signal must exit 1: ' + JSON.stringify(exits));
  if (!lines.some((l) => l === 'shutdown: second SIGINT received, exit now')) fail('second signal log line');
  keepAlive.destroy();
  await s.app.close();

  // 2. Grace expired: a request the backend never answers is cut, exit 0.
  process.env.SHUTDOWN_GRACE_MS = '300';
  s = await loadFrontApi();
  shutdown = s.app.get(ShutdownService);
  exits.length = 0;
  shutdown.exit = (code) => exits.push({ code, at: Date.now() });
  const port2 = await listen(s.server);
  const hanging = get(port2, '/v1/hang');
  await until(() => slow.hanging === 1, 'the request the backend never answers');
  const t0 = Date.now();
  shutdown.onSignal('SIGTERM');
  const cut = await hanging;
  if (!cut.error) fail('a request still open after the grace must be cut: ' + JSON.stringify(cut));
  await until(() => exits.length > 0, 'the exit');
  if (exits.length !== 1 || exits[0].code !== 0) fail('grace expiry must exit 0 once: ' + JSON.stringify(exits));
  if (exits[0].at - t0 < 280) fail('grace expiry must exit after the grace: ' + (exits[0].at - t0) + 'ms');
  if (!lines.some((l) => l.includes('grace expired, open connections cut') && l.includes('0 event stream(s) ended'))) fail('grace log line');
  await s.app.close();

  // 3. Race at the quiet moment: a client connected just before the quiet
  //    window closes the listener and sends its request only afterwards (as a
  //    proxy does on its keep-alive pool). It gets a full response with
  //    Connection: close, and the process exits only after that connection ended.
  process.env.SHUTDOWN_GRACE_MS = String(LONG_GRACE_MS);
  s = await loadFrontApi();
  shutdown = s.app.get(ShutdownService);
  exits.length = 0;
  shutdown.exit = (code) => exits.push({ code, at: Date.now() });
  s.server.keepAliveTimeout = 0;
  const port3 = await listen(s.server);
  const accepted3 = new Promise((resolve) => s.server.once('connection', resolve));
  const raw = net.connect(port3, '127.0.0.1');
  await accepted3;
  shutdown.onSignal('SIGTERM');
  await until(() => !s.server.listening, 'the listener must close after the quiet window');
  const lateNew = await get(port3, '/version');
  if (lateNew.error !== 'ECONNREFUSED') fail('a new connection after the quiet window must be refused: ' + JSON.stringify(lateNew));
  await sleep(150);
  if (exits.length !== 0) fail('no exit while a just-accepted connection is still open: ' + JSON.stringify(exits));
  let rawData = '';
  raw.on('data', (c) => (rawData += c));
  const rawEnded = new Promise((resolve) => raw.on('end', () => resolve(Date.now())));
  const writeAt = Date.now();
  raw.write('GET /version HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n');
  await rawEnded;
  if (!rawData.startsWith('HTTP/1.1 200') || !/\r\nconnection: close\r\n/i.test(rawData) || !rawData.includes('"startedAt": ')) {
    fail('the late request must get a full response with Connection: close: ' + JSON.stringify(rawData.slice(0, 200)));
  }
  await until(() => exits.length > 0, 'the exit');
  if (exits.length !== 1 || exits[0].code !== 0 || exits[0].at < writeAt) fail('exit 0 only after the last connection was answered: ' + JSON.stringify(exits));
  await s.app.close();

  // 4. An event stream whose client does not read: its response cannot finish,
  //    so it stays open until the grace cuts it. It is ended and counted once,
  //    not again on every tick.
  const bigEvent = 'data: ' + 'x'.repeat(64 * 1024) + '\n\n';
  const flood = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const t = setInterval(() => res.write(bigEvent), 3);
    res.on('close', () => clearInterval(t));
  });
  process.env.WALLET_API_URL = 'http://127.0.0.1:' + (await listen(flood));
  process.env.SHUTDOWN_GRACE_MS = '300';
  s = await loadFrontApi();
  shutdown = s.app.get(ShutdownService);
  exits.length = 0;
  lines.length = 0;
  shutdown.exit = (code) => exits.push({ code, at: Date.now() });
  const port4 = await listen(s.server);
  const reader = net.connect(port4, '127.0.0.1');
  await new Promise((resolve) => reader.once('connect', resolve));
  reader.on('error', () => {});
  reader.write('GET /v1/wallet/events HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n');
  reader.pause();
  const walletForward = s.app.get(WalletForwardService);
  // The waits have no bound of their own: a test never fails because the run
  // was slow, and a stream that never opens leaves the job to its time limit.
  while (walletForward.streams.size === 0) await sleep(5);
  if (walletForward.streams.size !== 1) fail('the paused event stream must be open before the signal');
  // Wait until the socket buffers are full and the response holds back data.
  const [pausedRes] = walletForward.streams.keys();
  while (!pausedRes.writableNeedDrain) await sleep(10);
  shutdown.onSignal('SIGTERM');
  // The grace (300 ms) ends the drain; the pause after the exit lets a wrong
  // second count show in the log.
  await until(() => exits.length > 0, 'the exit');
  await sleep(100);
  if (exits.length !== 1 || exits[0].code !== 0) fail('a paused event stream must end in one exit 0: ' + JSON.stringify(exits));
  if (!lines.some((l) => l.includes('grace expired, open connections cut') && l.includes(', 1 event stream(s) ended'))) fail('a paused event stream must be counted once: ' + lines.join(' | '));
  if (walletForward.streams.size !== 0) fail('endStreams must remove the streams it ended');
  reader.destroy();
  await s.app.close();
  flood.closeAllConnections();
  await new Promise((resolve) => flood.close(resolve));

  // 5. A connection whose request body ended only after its answer is idle: it
  //    is closed at once and does not hold the exit until the grace.
  process.env.SHUTDOWN_GRACE_MS = String(LONG_GRACE_MS);
  s = await loadFrontApi();
  shutdown = s.app.get(ShutdownService);
  exits.length = 0;
  shutdown.exit = (code) => exits.push({ code, at: Date.now() });
  s.server.keepAliveTimeout = 0;
  const port5 = await listen(s.server);
  const uploader = net.connect(port5, '127.0.0.1');
  uploader.on('error', () => {});
  let early = '';
  uploader.on('data', (c) => (early += c));
  uploader.write('POST /v1/early HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 300000\r\n\r\n' + 'x'.repeat(1000));
  while (!early.includes('{"slow":true}')) await sleep(5);
  if (!early.startsWith('HTTP/1.1 200')) fail('the early answer must arrive: ' + JSON.stringify(early));
  await sleep(50);
  uploader.write('x'.repeat(299000));
  await sleep(100);
  if (uploader.destroyed) fail('the connection must stay open after the rest of the body');
  lines.length = 0;
  shutdown.onSignal('SIGTERM');
  await until(() => exits.length > 0, 'the exit');
  // The quiet window, not the grace, must end it: told by the log line, not by a time.
  if (exits.length !== 1 || exits[0].code !== 0 || !lines.some((l) => l.includes('quiet, all requests finished'))) {
    fail('a body that ended after its answer must not hold the exit: ' + JSON.stringify(exits) + ' ' + lines.join(' | '));
  }
  uploader.destroy();
  await s.app.close();

  // 6. An early answer during the shutdown closes its connection: the client
  //    gets it completely and can still send the rest of its body, also after a
  //    pause of several ticks; the connection closes when the rest arrived,
  //    although the client keeps its own side open, and the exit follows.
  s = await loadFrontApi();
  shutdown = s.app.get(ShutdownService);
  exits.length = 0;
  shutdown.exit = (code) => exits.push({ code, at: Date.now() });
  s.server.keepAliveTimeout = 0;
  const port6 = await listen(s.server);
  const accepted6 = new Promise((resolve) => s.server.once('connection', resolve));
  const sender = net.connect({ port: port6, host: '127.0.0.1', allowHalfOpen: true });
  await new Promise((resolve) => sender.once('connect', resolve));
  const receiver = await accepted6;
  const receiverClosed = new Promise((resolve) => receiver.once('close', resolve));
  await sleep(20);
  let answered = '';
  let senderError = null;
  sender.on('data', (c) => (answered += c));
  sender.on('error', (err) => (senderError = err));
  const senderEnded = new Promise((resolve) => sender.on('end', resolve));
  const senderClosed = new Promise((resolve) => sender.on('close', resolve));
  lines.length = 0;
  // The rest limit (REST_LIMIT_MS, 2000 ms, src/http/forward-send.ts) is held far
  // beyond the case, so only the rest of the body can close the connection, and
  // the log line below tells that close from the grace.
  const setTimer = global.setTimeout;
  let restLimitFired = false;
  global.setTimeout = (run, ms, ...args) => {
    if (ms !== 2000) return setTimer(run, ms, ...args);
    const held = setTimer((...runArgs) => ((restLimitFired = true), run(...runArgs)), 600000, ...args);
    held.unref();
    return held;
  };
  try {
    shutdown.onSignal('SIGTERM');
    sender.write('POST /v1/early HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 300000\r\n\r\n' + 'x'.repeat(1000));
    await Promise.race([senderEnded, senderClosed]);
    await sleep(100);
    sender.write('x'.repeat(1000));
    await sleep(50);
    if (receiver.destroyed) fail('the rest of the body must be read during the shutdown: ' + JSON.stringify(answered));
    sender.write('x'.repeat(298000));
    await receiverClosed;
  } finally {
    global.setTimeout = setTimer;
  }
  if (restLimitFired) fail('the connection must close after the rest of the body, not by the rest limit');
  if (senderError !== null) fail('the rest of the body must be read during the shutdown: ' + senderError.message);
  if (!answered.startsWith('HTTP/1.1 200') || !/\r\nconnection: close\r\n/i.test(answered) || !answered.includes('{"slow":true}')) {
    fail('an early answer during the shutdown must arrive: ' + JSON.stringify(answered));
  }
  await until(() => exits.length > 0, 'the exit');
  // The close after the rest of the body, not the grace, must end it: told by the log line.
  if (exits.length !== 1 || exits[0].code !== 0 || !lines.some((l) => l.includes('quiet, all requests finished'))) {
    fail('the exit must follow the last connection: ' + JSON.stringify(exits) + ' ' + lines.join(' | '));
  }
  sender.destroy();
  await s.app.close();

  await new Promise((resolve) => slow.close(resolve));
  slow.closeAllConnections();
  await new Promise((resolve) => wallet.close(resolve));
  delete process.env.SHUTDOWN_GRACE_MS;
}

// Starts node dist/main.js, resolves once it listens.
function startMain(env) {
  const child = spawn(process.execPath, [mainJs], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.out = '';
  child.stdout.on('data', (c) => (child.out += c));
  child.stderr.on('data', (c) => (child.out += c));
  child.exited = new Promise((resolve) => child.on('close', (code) => resolve({ code })));
  return new Promise((resolve, reject) => {
    const t = setInterval(() => {
      if (child.out.includes('front-api listening on')) {
        clearInterval(t);
        resolve(child);
      }
    }, 10);
    setTimeout(() => reject(new Error('main did not listen: ' + child.out)), WATCHDOG_MS);
  });
}

async function processLevel() {
  const slow = backendStub();
  const backendPort = await listen(slow);
  const base = { BACKEND_URL: 'http://127.0.0.1:' + backendPort, BIND: '127.0.0.1', SQL_HOST: '', WALLET_API_URL: '', FRONT_API_EXIT_AFTER_BOOT: '' };

  // SIGTERM during an in-flight request: it completes, exit 0 by the quiet window.
  let port = await freePort();
  let child = await startMain({ ...base, PORT: String(port), SHUTDOWN_GRACE_MS: String(LONG_GRACE_MS) });
  const inFlight = get(port, '/v1/slow');
  await until(() => slow.held === 1, 'process: the request in flight');
  child.kill('SIGTERM');
  await until(() => child.out.includes('shutdown: SIGTERM received'), 'process: the drain after SIGTERM');
  const during = await getHead(port, '/v1/fast');
  if (during.status !== 200 || during.connection !== 'close') fail('process: a request during the drain must be served: ' + JSON.stringify(during));
  slow.release();
  const got = await inFlight;
  const exited = await child.exited;
  if (got.status !== 200 || got.body !== '{"slow":true}') fail('process: in-flight request must complete: ' + JSON.stringify(got) + ' ' + child.out);
  if (exited.code !== 0) fail('process: exit code ' + exited.code + ' ' + child.out);
  if (!child.out.includes('quiet, all requests finished')) fail('process: the exit must follow the last request, not the grace: ' + child.out);
  if (!child.out.includes('shutdown: SIGTERM received, draining, grace ' + LONG_GRACE_MS + 'ms')) fail('process: log ' + child.out);

  // A second signal exits at once with 1, while a request still hangs.
  port = await freePort();
  child = await startMain({ ...base, PORT: String(port), SHUTDOWN_GRACE_MS: String(LONG_GRACE_MS) });
  const hang = get(port, '/v1/hang');
  await until(() => slow.hanging === 1, 'process: the hanging request');
  child.kill('SIGTERM');
  await until(() => child.out.includes('shutdown: SIGTERM received'), 'process: the drain before the second signal');
  child.kill('SIGINT');
  const second = await child.exited;
  await hang;
  if (second.code !== 1) fail('process: second signal must exit 1, got ' + second.code);

  await new Promise((resolve) => slow.close(resolve));
  slow.closeAllConnections();
}

(async () => {
  await inProcess();
  await processLevel();
  process.stdout.write('ok graceful_shutdown\n');
  process.exit(0);
})().catch((err) => fail(err && err.stack ? err.stack : String(err)));
