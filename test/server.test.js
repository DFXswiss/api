'use strict';

const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');
const { Readable } = require('stream');
const { EventEmitter } = require('events');
const { spawn, spawnSync } = require('child_process');

const { loadFrontApi, withEnv, mainJs, dist } = require('./support/front-api');

const repoRoot = path.join(__dirname, '..');
const supportJs = path.join(__dirname, 'support', 'front-api.js');
const TEST_COMMIT = '0123456789abcdef0123456789abcdef01234567';

// Not console.error: some checks replace it to read the log, and the reason of
// a failure must reach the output there as well. Written before the exit, also
// to a pipe.
function fail(msg) {
  fs.writeSync(2, 'FAIL: ' + msg + '\n');
  process.exit(1);
}

function childEnv(extra) {
  return Object.assign({}, process.env, extra || {});
}

function listen(srv, host) {
  return new Promise((resolve, reject) => {
    srv.listen(0, host || '127.0.0.1', () => resolve(srv.address().port));
    srv.on('error', reject);
  });
}

function close(srv) {
  return new Promise((resolve, reject) => {
    if (!srv.listening) {
      resolve();
      return;
    }
    srv.close((err) => (err ? reject(err) : resolve()));
  });
}

// A software test never fails for the time a request took: the maximum response
// time is judged only by the measurement of the response times (scripts/response-times/).
function request(port, method, urlPath, body, headers) {
  return new Promise((resolve, reject) => {
    const payload =
      body === undefined ? null : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        method,
        headers: Object.assign(
          payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {},
          headers || {},
        ),
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            body: Buffer.concat(chunks).toString('utf8'),
            headers: res.headers,
          });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function mockReqRes() {
  const req = new EventEmitter();
  req.method = 'GET';
  req.url = '/x';
  req.destroy = () => {
    req.destroyed = true;
  };
  const res = new EventEmitter();
  res.headersSent = false;
  res.writeHead = function writeHead(status, headers) {
    this.status = status;
    this.headers = headers;
    this.headersSent = true;
  };
  res.end = function end(body) {
    this.body = body;
    this.emit('finish');
  };
  return { req, res };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Waits for an event and gives up only after WATCHDOG_MS: a watchdog that names
// an event that never arrives replaces a hang of the job, never a time bound.
const WATCHDOG_MS = 5000;

// A limit no run reaches, for the checks that are not about the limit.
const FAR_MS = 600000;

// Ends a child process that hangs; it is no bound on how long its start takes.
const CHILD_WATCHDOG_MS = 30000;

// Waits for the end of `promise`; the watchdog names what never came.
async function settles(what, promise) {
  const watchdog = setTimeout(() => fail('never happened: ' + what), WATCHDOG_MS);
  try {
    return await promise;
  } finally {
    clearTimeout(watchdog);
  }
}

// Records the delays of the timers started while `run` runs, so a deadline is
// pinned by the time the software asks for, not by the time that passed.
async function recordedDelays(run) {
  const setTimer = global.setTimeout;
  const delays = [];
  global.setTimeout = (fn, ms, ...args) => {
    delays.push(ms);
    return setTimer(fn, ms, ...args);
  };
  try {
    await run();
  } finally {
    global.setTimeout = setTimer;
  }
  return delays;
}

async function waitFor(check) {
  const until = Date.now() + WATCHDOG_MS;
  while (!check() && Date.now() < until) await sleep(5);
  return check();
}

// Records what is written to stderr (console.error included) and still passes it on.
function captureStderr() {
  const lines = [];
  const write = process.stderr.write;
  process.stderr.write = function captured(chunk, ...rest) {
    lines.push(String(chunk));
    return write.call(process.stderr, chunk, ...rest);
  };
  return {
    lines,
    restore() {
      process.stderr.write = write;
    },
  };
}

function fakeRes() {
  return {
    headersSent: false,
    status: 0,
    headers: null,
    body: null,
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers;
      this.headersSent = true;
    },
    end(body) {
      this.body = body;
    },
    on() {},
    prependListener() {},
    emit() {},
  };
}

// wallet_stream: a text/event-stream answer of wallet-api reaches the client
// event by event, not after the end of the stream; a client that leaves stops
// the upstream request; an upstream that breaks off closes the client.
// The upstream sends its next event only once the client has the one before, so
// a forward that waits for a later event or the end never passes. How long head
// and first event take is judged only by the measurement of the response times,
// never by this test (docs/response-time-rule.md).

async function walletStreamChecks(frontPort) {
  const { isEventStream } = dist('wallet/wallet-forward.service.js');
  if (!isEventStream({ 'content-type': 'text/event-stream' })) fail('wallet_stream: plain type');
  if (!isEventStream({ 'content-type': ' Text/Event-Stream; charset=utf-8' })) fail('wallet_stream: type params');
  if (isEventStream({ 'content-type': 'application/json' })) fail('wallet_stream: json is no stream');
  if (isEventStream({})) fail('wallet_stream: missing type is no stream');

  const state = { closedByClient: false, hits: 0 };
  const sse = http.createServer((req, res) => {
    state.hits += 1;
    state.headers = req.headers;
    const mode = new URL(req.url, 'http://x').searchParams.get('mode');
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      'x-accel-buffering': 'no',
    });
    res.write(': heartbeat\n\n');
    if (mode === 'ok') {
      state.upstream = res;
      return;
    }
    if (mode === 'break') {
      setTimeout(() => res.socket.destroy(), 100);
      return;
    }
    // mode hang: never ends by itself
    res.on('close', () => {
      if (!res.writableEnded) state.closedByClient = true;
    });
  });
  const ssePort = await listen(sse);
  const saved = process.env.WALLET_API_URL;
  process.env.WALLET_API_URL = 'http://127.0.0.1:' + ssePort;
  const out = [];
  const logError = console.error;
  console.error = (...args) => {
    out.push(args.join(' '));
  };
  let t0;
  const elapsed = () => (performance.now() - t0).toFixed(1) + 'ms';
  const open = (mode, headers) =>
    new Promise((resolve, reject) => {
      t0 = performance.now();
      const r = http.get({ hostname: '127.0.0.1', port: frontPort, path: '/v1/wallet/events?mode=' + mode, headers }, (res) => {
        resolve({ req: r, res });
      });
      r.on('error', reject);
    });
  // Ends a wait that would last forever and names what was missing and since when.
  const arrives = async (what, promise) => {
    const watchdog = setTimeout(
      () => fail('wallet_stream: ' + what + ' did not arrive, ' + elapsed() + ' after the request started'),
      WATCHDOG_MS,
    );
    try {
      return await promise;
    } finally {
      clearTimeout(watchdog);
    }
  };
  try {
    // ok: event by event; the streamed forward also gets its headers from
    // forwardHeaders (forwarded_for).
    let got = await arrives(
      'the head',
      open('ok', {
        'x-forwarded-for': '198.51.100.1',
        'x-real-ip': '198.51.100.2',
        forwarded: 'for=198.51.100.3',
        'cf-connecting-ip': '203.0.113.7',
      }),
    );
    if (got.res.statusCode !== 200) fail('wallet_stream: status');
    if (state.headers['x-forwarded-for'] !== '127.0.0.1') fail('forwarded_for: wallet stream X-Forwarded-For from socket');
    if (state.headers['x-real-ip'] !== undefined || state.headers.forwarded !== undefined) {
      fail('forwarded_for: wallet stream X-Real-IP / Forwarded removed');
    }
    if (state.headers['cf-connecting-ip'] !== '203.0.113.7') fail('forwarded_for: wallet stream CF-Connecting-IP unchanged');
    if (got.res.headers['content-type'] !== 'text/event-stream') fail('wallet_stream: content-type');
    if (got.res.headers['x-accel-buffering'] !== 'no') fail('wallet_stream: x-accel-buffering');
    if (got.res.headers['cache-control'] !== 'no-cache') fail('wallet_stream: cache-control');
    if (got.res.headers['content-length'] !== undefined) fail('wallet_stream: content-length');
    const events = got.res[Symbol.asyncIterator]();
    // An event may arrive in several reads; an empty line ends it.
    const readEvent = async () => {
      let event = '';
      while (!event.endsWith('\n\n')) {
        const { value, done } = await events.next();
        if (done) break;
        event += value;
      }
      return event;
    };
    const expectEvent = async (what, text) => {
      const event = await arrives(what, readEvent());
      if (event !== text) fail('wallet_stream: ' + what + ' is ' + JSON.stringify(event));
    };
    await expectEvent('the first event', ': heartbeat\n\n');
    state.upstream.write('data: {"n":1}\n\n');
    await expectEvent('the second event', 'data: {"n":1}\n\n');
    state.upstream.end('data: {"n":2}\n\n');
    await expectEvent('the last event', 'data: {"n":2}\n\n');
    if (!(await arrives('the end', events.next())).done) fail('wallet_stream: nothing may follow the last event');
    if (!(await waitFor(() => out.some((l) => l.startsWith('wallet stream GET /v1/wallet/events '))))) {
      fail('wallet_stream: stream duration log');
    }
    if (out.some((l) => l.includes('mode='))) fail('wallet_stream: the duration log must leave out the query');

    // hang: the client leaves, the upstream request is destroyed
    got = await open('hang');
    await new Promise((resolve) => got.res.once('data', resolve));
    got.req.destroy();
    if (!(await waitFor(() => state.closedByClient))) fail('wallet_stream: client abort must destroy upstream');

    // break: the upstream breaks off, the client is closed without an end
    got = await open('break');
    const broken = await new Promise((resolve) => {
      let ended = false;
      got.res.on('end', () => {
        ended = true;
      });
      got.res.on('error', () => {});
      got.res.on('close', () => resolve(!ended && !got.res.complete));
      got.res.resume();
    });
    if (!broken) fail('wallet_stream: upstream break must close the client without an end');
    if (state.hits !== 3) fail('wallet_stream: upstream hits ' + state.hits);
  } finally {
    console.error = logError;
    process.env.WALLET_API_URL = saved;
    await close(sse);
  }
}

// Route handler that never answers: it keeps the upstream request open and
// records the server side of its socket.
function holdOpen(held) {
  return (req) => {
    held.push(req.socket);
  };
}

// A forwarded request reaches an upstream that never answers; then the client
// goes away (`trigger` emits finish or close on the response, or aborted on the
// request). The upstream socket must close: the forward has to destroy its
// upstream request instead of leaving the connection open.
async function expectUpstreamDestroyed(label, forward, urlPath, held, trigger) {
  const res = new EventEmitter();
  res.headersSent = false;
  res.writableEnded = false;
  res.destroyed = false;
  res.writeHead = function writeHead() {
    this.headersSent = true;
  };
  res.end = function end() {
    this.writableEnded = true;
  };
  const req = new Readable({
    read() {
      this.push(null);
    },
  });
  req.method = 'GET';
  req.url = urlPath;
  req.headers = { host: '127.0.0.1' };
  req.complete = true;
  const before = held.length;
  forward(req, res);
  const t0 = Date.now();
  while (held.length === before) {
    if (Date.now() - t0 > WATCHDOG_MS) fail(label + ': forwarded request never reached the upstream');
    await sleep(5);
  }
  const sock = held[held.length - 1];
  if (sock.destroyed) fail(label + ': upstream socket closed before the client went away');
  const closed = new Promise((resolve) => sock.once('close', () => resolve(true)));
  trigger(req, res);
  await settles(label + ': upstream request must be destroyed when the client goes away', closed);
}

// upstream_break: a buffered upstream answer whose connection closes in the
// middle of the body emits no 'end' and no request error. Both buffered paths
// (BACKEND_URL and the wallet upstream) must answer 503 at once instead of
// leaving the client to its own timeout; a client response that was already
// written to is cut instead.
async function upstreamBreakChecks(frontPort, frontApi) {
  const { onUpstreamBreak } = frontApi;

  // The three outcomes of the handler, on fakes: an answer that ended is left
  // alone, nothing written yet gets the 503, a response already written to is cut.
  const fakeUp = (complete) => {
    const up = new EventEmitter();
    up.complete = complete;
    return up;
  };
  const cutRes = () => ({
    ...fakeRes(),
    destroyed: false,
    destroy() {
      this.destroyed = true;
    },
  });
  let answered = 0;
  const ended = fakeUp(true);
  const endedRes = cutRes();
  onUpstreamBreak(ended, endedRes, () => answered++);
  ended.emit('close');
  if (answered !== 0 || endedRes.destroyed) fail('upstream_break: a complete answer must be left alone');
  const broken = fakeUp(false);
  const freshRes = cutRes();
  onUpstreamBreak(broken, freshRes, () => answered++);
  broken.emit('close');
  if (answered !== 1 || freshRes.destroyed) fail('upstream_break: nothing written yet must get the 503');
  const brokenLate = fakeUp(false);
  const writtenRes = cutRes();
  writtenRes.headersSent = true;
  onUpstreamBreak(brokenLate, writtenRes, () => answered++);
  brokenLate.emit('close');
  if (answered !== 1 || !writtenRes.destroyed) fail('upstream_break: a response already written to must be cut');

  // End to end: the upstream sends its head and part of the body, then closes.
  const wallet = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': 64 });
      res.write('{"partial":');
      setTimeout(() => res.socket.destroy(), 20);
    });
  });
  const walletPort = await listen(wallet);
  const saved = process.env.WALLET_API_URL;
  const err = captureStderr();
  try {
    process.env.WALLET_API_URL = 'http://127.0.0.1:' + walletPort;
    let got = await request(frontPort, 'POST', '/v1/wallet/break', { a: 1 });
    if (got.status !== 503) fail('upstream_break: wallet status ' + got.status);
    if (got.body.indexOf('wallet-api unavailable') < 0) fail('upstream_break: wallet body');
    if (got.headers['x-front-api'] !== 'wallet') fail('upstream_break: wallet via');
    if (!err.lines.some((l) => l.includes('wallet error POST /v1/wallet/break upstream closed before the end of its answer'))) {
      fail('upstream_break: wallet log line');
    }

    got = await request(frontPort, 'POST', '/v1/other/break', { a: 1 });
    if (got.status !== 503) fail('upstream_break: backend status ' + got.status);
    if (got.body.indexOf('backend-api unavailable') < 0) fail('upstream_break: backend body');
    if (got.headers['retry-after'] !== '30') fail('upstream_break: backend Retry-After');
    if (!err.lines.some((l) => l.includes('proxy error POST /v1/other upstream closed before the end of its answer'))) {
      fail('upstream_break: backend log line');
    }
  } finally {
    err.restore();
    if (saved === undefined) delete process.env.WALLET_API_URL;
    else process.env.WALLET_API_URL = saved;
    await close(wallet);
  }
}

// wallet_regtest_forward: the regtest routes of the wallet upstream go through
// the existing /v1/wallet forwarding (WalletForwardService) with no change of
// it: method, exact
// path, body bytes (also a large one and one that is no valid JSON, which this
// process never parses), Content-Type and Authorization reach the wallet upstream
// unchanged, never BACKEND_URL; its status, headers (Retry-After included) and
// body come back unchanged, also its own 503; nothing is cached; they are no
// listed routes; without WALLET_API_URL they get the wallet 503.
function walletAnswer(status, code, extraHeaders) {
  return {
    status,
    headers: { 'content-type': 'application/json', ...(extraHeaders ?? {}) },
    body: JSON.stringify({ statusCode: status, code, message: code }),
  };
}

const WALLET_COMMON_ANSWERS = [
  walletAnswer(403, 'WalletFeatureDisabled'),
  walletAnswer(401, 'Unauthorized'),
  walletAnswer(429, 'TooManyRequests', { 'retry-after': '7' }),
];
const WALLET_LIVE_ANSWERS = [...WALLET_COMMON_ANSWERS, walletAnswer(503, 'WaystoneNodeUnavailable', { 'retry-after': '5' })];
const WALLET_TX_ANSWERS = [
  ...WALLET_LIVE_ANSWERS,
  walletAnswer(409, 'Conflict'),
  walletAnswer(410, 'Gone'),
  walletAnswer(422, 'UnprocessableEntity'),
];
const WALLET_MALFORMED_BODY = '{"signedTx":"00ff", "inputIndex": ,]';
// 100000 bytes of hex inside a JSON body.
const WALLET_LARGE_BODY = '{"signedTx":"' + 'ab'.repeat(50000) + '"}';

const WALLET_REGTEST_ROUTES = [
  {
    method: 'POST',
    path: '/v1/wallet/waystone/regtest/prepare',
    bodies: ['{"publicKey":"02f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9"}'],
    answers: WALLET_COMMON_ANSWERS,
  },
  {
    method: 'POST',
    path: '/v1/wallet/waystone/regtest/verify',
    bodies: [
      '{"unsignedTx":"0200000001aa","prevouts":[{"value":10000,"scriptPubKey":"5220aa"}],' +
        '"inputIndex":0,"witness":["30440220aa","21bb"]}',
    ],
    answers: WALLET_COMMON_ANSWERS,
  },
  {
    method: 'POST',
    path: '/v1/wallet/waystone/regtest/live/address',
    bodies: ['{"publicKey":"02f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9"}'],
    answers: WALLET_LIVE_ANSWERS,
  },
  {
    method: 'POST',
    path: '/v1/wallet/waystone/regtest/live/faucet',
    bodies: ['{"amount":100000}'],
    answers: [...WALLET_LIVE_ANSWERS, walletAnswer(429, 'WaystoneFaucetLimited', { 'retry-after': '3600' })],
  },
  {
    method: 'GET',
    path: '/v1/wallet/waystone/regtest/live/account',
    bodies: [null],
    answers: WALLET_LIVE_ANSWERS,
  },
  {
    method: 'POST',
    path: '/v1/wallet/waystone/regtest/live/prepare',
    bodies: ['{"to":"bcrt1pexample","amount":5000}', WALLET_MALFORMED_BODY],
    answers: WALLET_TX_ANSWERS,
  },
  {
    method: 'POST',
    path: '/v1/wallet/waystone/regtest/live/submit',
    bodies: ['{"signedTx":"0200000001aa"}', WALLET_LARGE_BODY, WALLET_MALFORMED_BODY],
    answers: WALLET_TX_ANSWERS,
  },
];

async function walletRegtestChecks(frontPort, backendSeen, frontApi) {
  const { isWalletPath, isKnownLocalRequest, isServedPath } = frontApi;
  const catalog = JSON.parse(fs.readFileSync(path.join(repoRoot, 'offered-routes.json'), 'utf8'));
  const hits = [];
  let reply = null;
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      hits.push({
        method: req.method,
        url: req.url,
        body: Buffer.concat(chunks),
        contentType: req.headers['content-type'],
        authorization: req.headers.authorization,
      });
      res.writeHead(reply.status, reply.headers);
      res.end(reply.body);
    });
  });
  const upstreamPort = await listen(upstream);
  const saved = process.env.WALLET_API_URL;
  const session = 'Bearer regtest-session-token';
  const contentType = 'application/json; charset=utf-8';
  // A null body is a request without a body and without Content-Type (GET).
  const send = (route, body) => {
    if (body === null) return request(frontPort, route.method, route.path, undefined, { authorization: session });
    return request(frontPort, route.method, route.path, Buffer.from(body), { 'content-type': contentType, authorization: session });
  };
  const noBackend = (label) => {
    if (backendSeen.some((row) => String(row.path).startsWith('/v1/wallet'))) {
      fail('wallet_regtest_forward: ' + label + ' must never reach BACKEND_URL');
    }
  };
  // One request: forwarded once with method, path, body bytes, Content-Type and
  // Authorization unchanged; the upstream answer comes back unchanged.
  const forwardOnce = async (route, body, answer, step) => {
    reply = answer;
    const before = hits.length;
    const got = await send(route, body);
    if (hits.length !== before + 1) fail('wallet_regtest_forward: ' + step + ' must reach the wallet upstream once');
    const hit = hits[hits.length - 1];
    if (hit.method !== route.method) fail('wallet_regtest_forward: ' + step + ' method ' + hit.method);
    if (hit.url !== route.path) fail('wallet_regtest_forward: ' + step + ' forwarded as ' + hit.url);
    if (!hit.body.equals(Buffer.from(body ?? ''))) fail('wallet_regtest_forward: ' + step + ' body bytes changed');
    const sentType = body === null ? undefined : contentType;
    if (hit.contentType !== sentType) fail('wallet_regtest_forward: ' + step + ' Content-Type changed');
    if (hit.authorization !== session) fail('wallet_regtest_forward: ' + step + ' Authorization changed');
    if (got.status !== answer.status) fail('wallet_regtest_forward: ' + step + ' status ' + got.status);
    if (got.body !== answer.body) fail('wallet_regtest_forward: ' + step + ' body changed');
    if (got.headers['content-type'] !== answer.headers['content-type']) fail('wallet_regtest_forward: ' + step + ' answer Content-Type');
    if (got.headers['retry-after'] !== answer.headers['retry-after']) fail('wallet_regtest_forward: ' + step + ' Retry-After');
    if (got.headers['x-front-api'] !== undefined) fail('wallet_regtest_forward: ' + step + ' must carry no x-front-api');
    noBackend(step);
    return got;
  };
  try {
    process.env.WALLET_API_URL = 'http://127.0.0.1:' + upstreamPort;
    for (const route of WALLET_REGTEST_ROUTES) {
      const label = route.method + ' ' + route.path;
      if (!isWalletPath(route.path)) fail('wallet_regtest_forward: ' + label + ' must be a wallet path');

      // (5) no listed route: not local with or without Authorization, not
      // served here, no row of offered-routes.json covers it.
      for (const method of ['GET', 'HEAD', 'POST', 'OPTIONS']) {
        for (const headers of [{}, { authorization: session }]) {
          if (isKnownLocalRequest({ method, url: route.path, headers })) {
            fail('wallet_regtest_forward: ' + method + ' ' + label + ' must not be a listed route');
          }
        }
      }
      if (isServedPath(route.path)) fail('wallet_regtest_forward: ' + label + ' must not be served here');
      const covered = catalog.routes.filter(
        (row) => row.path === route.path || (row.match === 'prefix' && route.path.startsWith(row.path + '/')),
      );
      if (covered.length !== 0) fail('wallet_regtest_forward: ' + label + ' must not be in offered-routes.json');

      // (1) to (3): every body of the route passes unchanged with a 200 (the
      // large and the malformed one included), then every error answer of the
      // route comes back unchanged.
      const ok = { status: 200, headers: { 'content-type': 'application/json' }, body: '{"ok":true,"route":"' + route.path + '"}' };
      for (const [i, body] of route.bodies.entries()) {
        await forwardOnce(route, body, ok, label + ' body ' + i + ' 200');
      }
      for (const answer of route.answers) {
        await forwardOnce(route, route.bodies[0], answer, label + ' ' + answer.status + ' ' + JSON.parse(answer.body).code);
      }

      // (4) nothing is cached: two identical requests reach the upstream twice
      // and each gets the answer of its own upstream call.
      const bodies = [];
      for (const n of [1, 2]) {
        const answer = { status: 200, headers: { 'content-type': 'application/json' }, body: '{"call":' + n + '}' };
        bodies.push((await forwardOnce(route, route.bodies[0], answer, label + ' repeated ' + n)).body);
      }
      if (bodies[0] !== '{"call":1}' || bodies[1] !== '{"call":2}') fail('wallet_regtest_forward: ' + label + ' answer must not be cached');
    }

    // (6) without WALLET_API_URL: the wallet 503, nothing reaches either upstream.
    delete process.env.WALLET_API_URL;
    const before = hits.length;
    for (const route of WALLET_REGTEST_ROUTES) {
      const label = route.method + ' ' + route.path + ' without WALLET_API_URL';
      const got = await send(route, route.bodies[0]);
      if (got.status !== 503) fail('wallet_regtest_forward: ' + label + ' status ' + got.status);
      if (got.body.indexOf('wallet-api unavailable') < 0) fail('wallet_regtest_forward: ' + label + ' body');
      if (got.headers['x-front-api'] !== 'wallet') fail('wallet_regtest_forward: ' + label + ' via');
      if (got.headers['retry-after'] !== '30') fail('wallet_regtest_forward: ' + label + ' Retry-After');
      noBackend(label);
    }
    if (hits.length !== before) fail('wallet_regtest_forward: without WALLET_API_URL nothing may reach the wallet upstream');
  } finally {
    if (saved === undefined) delete process.env.WALLET_API_URL;
    else process.env.WALLET_API_URL = saved;
    await close(upstream);
  }
}

function jsonHandler(routes, seen) {
  return (req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const p = (req.url || '/').split('?')[0];
      if (seen) {
        seen.push({
          method: req.method,
          url: req.url,
          path: p,
          body: Buffer.concat(chunks).toString('utf8'),
          contentType: req.headers['content-type'] ?? '',
          authorization: req.headers.authorization ?? '',
          headers: req.headers,
        });
      }
      const hit = routes[p];
      if (typeof hit === 'function') {
        hit(req, res);
        return;
      }
      if (hit === undefined) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end('{}');
        return;
      }
      const body = Buffer.from(typeof hit === 'string' ? hit : JSON.stringify(hit));
      res.writeHead(200, { 'content-type': 'application/json', 'transfer-encoding': 'chunked' });
      res.end(body);
    });
  };
}

async function main() {
  const assets = [
    { id: 1, name: 'BTC', uniqueName: 'BTC', buyable: true, sellable: true },
    { id: 2, name: 'ETH', buyable: true, sellable: false },
  ];
  const fiats = [
    { id: 10, name: 'CHF' },
    { id: 11, name: 'EUR' },
    { id: 12, name: 'USD' },
  ];
  const swagger = {
    paths: {
      '/v1/asset': { get: {} },
      '/v1/asset/x': { get: {} },
      '/v1/asset/{id}': { get: {} },
      '/v1/setting/infoBanner': { get: {} },
      '/v1/setting/invalid': { get: {} },
      '/v1/other': { get: {} },
      '/version': { get: {} },
      '/v1/bank': { post: {} },
    },
  };

  const seen = [];
  const backendHeld = [];
  const backend = http.createServer(
    jsonHandler({
      '/v1/asset': assets,
      '/v1/fiat': fiats,
      '/': { root: 1 },
      '/swagger-json': swagger,
      '/v1/statistic': {
        totalVolume: { buy: 1, sell: 2 },
        totalRewards: { staking: 0, ref: 0 },
        status: { buy: 'ONLINE', sell: 'ONLINE' },
      },
      '/v1/setting': { ok: 1 },
      '/v1/setting/infoBanner': (req, res) => {
        res.writeHead(200, {});
        res.end();
      },
      '/v1/setting/invalid': (req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('not-json');
      },
      '/v1/bank': { ok: 1 },
      '/v1/app': (req, res) => {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end('{"ok":false}');
      },
      '/v1/coin': { ok: 1 },
      '/v1/other': { other: 1 },
      '/v1/hold-open': holdOpen(backendHeld),
      // upstream_break: the head and part of the body, then the connection closes.
      '/v1/other/break': (req, res) => {
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': 64 });
        res.write('{"partial":');
        setTimeout(() => res.socket.destroy(), 20);
      },
    }, seen),
  );
  const bPort = await listen(backend);
  process.env.BACKEND_URL = 'http://127.0.0.1:' + bPort;
  process.env.PORT = '0';
  process.env.REQUEST_TIMEOUT_MS = '50';
  process.env.CACHE_TTL_MS = '2000';
  // The window in which a bodyless read is asked again has its own test
  // (test/proxy-retry.test.js); here a failed forward is answered at once.
  process.env.BACKEND_RETRY_WINDOW_MS = '0';
  // With a list of the reads that must not run twice, every other read is sent
  // again at once after a kept connection closed (stale_socket_retry). The
  // path is made up and is asked for nowhere here.
  process.env.BACKEND_NO_REPEAT_PATHS = '/v9/made-up/once';
  delete process.env.BIND;
  delete process.env.CACHE_MAX;
  delete process.env.SQL_HOST;
  delete process.env.QUOTE_BOOK_REFRESH;
  process.env.GIT_COMMIT = TEST_COMMIT;

  const s = await loadFrontApi();
  const {
    commitFrom,
    COMMIT,
    openDataSource,
    logPoolError,
    CACHE_MAX,
    CACHE_PREFIXES,
    cache,
    DERIVED_GET_PATHS,
    isServedPath,
    isLocallyFilledPath,
    isKnownLocalRequest,
    isCacheable,
    cacheKey,
    refreshSwagger,
    dbRead,
    putCache,
    getCached,
    highlightJson,
    localVersion,
    sendJson,
    sendVersion,
    attachRequestTimeout,
    attachResponseBudget,
    refreshCache,
    cacheRefreshPaths,
    rejectUnserved,
    proxy,
    canWrite,
    DEFAULT_MAX_RESPONSE_MS,
    ENDPOINT_MAX_RESPONSE_MS,
    maxResponseMs,
    outboundTimeoutMs,
    setSwaggerSpec,
    getSwaggerSpec,
    getDataSource,
    boot,
    maybeExitAfterBoot,
    orFallback,
    backendPortFor,
    REQUEST_TIMEOUT_MS,
    server,
    isWalletPath,
    proxyWallet,
    upstreamStatus,
    upstreamSeen,
    UPSTREAM_CHECKS,
    UPSTREAM_STALE_MS,
    checkUpstream,
    checkUpstreams,
    isSafePath,
    applyCanonicalTarget,
    decodeUnreservedEscapes,
    hasUnreservedEscape,
    canonicalRequestTarget,
    rejectInvalidPath,
    forwardHeaders,
  } = s;

  if (maybeExitAfterBoot() !== false) fail('maybeExitAfterBoot off');
  // Repeats the number of the rule on purpose, so that nobody changes it by
  // accident. test/test-server.sh (max_response) and .agent/measuring.json
  // (over) repeat it too; every other check of this file reads it from the code.
  if (DEFAULT_MAX_RESPONSE_MS !== 500) fail('DEFAULT_MAX_RESPONSE_MS');
  const endedRes = fakeRes();
  endedRes.writableEnded = true;
  if (canWrite(endedRes)) fail('canWrite ended');
  const deadRes = fakeRes();
  deadRes.destroyed = true;
  if (canWrite(deadRes)) fail('canWrite destroyed');
  if (REQUEST_TIMEOUT_MS !== 50) fail('REQUEST_TIMEOUT_MS env');
  if (REQUEST_TIMEOUT_MS > DEFAULT_MAX_RESPONSE_MS) fail('REQUEST_TIMEOUT_MS cap');
  if (s.config.requestTimeoutMs !== 50 || s.config.cacheTtlMs !== 2000) fail('REQUEST_TIMEOUT_MS / CACHE_TTL_MS config');
  // Runs a read that only the configured deadline can end.
  const endedByDeadline = async (what, run) => {
    s.config.requestTimeoutMs = REQUEST_TIMEOUT_MS;
    const delays = await recordedDelays(() => settles(what + ' must end by its deadline', run()));
    s.config.requestTimeoutMs = FAR_MS;
    if (!delays.includes(REQUEST_TIMEOUT_MS)) fail(what + ': the deadline must be ' + REQUEST_TIMEOUT_MS + ' ms, got ' + delays);
  };
  // An answer that must arrive and a cache entry that must still be served do
  // not depend on the speed of the run: both limits are far beyond it, except
  // where a check is about the limit itself and sets the configured one.
  s.config.requestTimeoutMs = FAR_MS;
  s.config.cacheTtlMs = FAR_MS;
  if ([0, -1, 'nope'].some((raw) => outboundTimeoutMs(raw) !== DEFAULT_MAX_RESPONSE_MS)) fail('outboundTimeoutMs invalid');
  if (outboundTimeoutMs(50) !== 50 || outboundTimeoutMs(20000) !== DEFAULT_MAX_RESPONSE_MS) fail('outboundTimeoutMs cap');

  if (orFallback('', 'x') !== 'x' || orFallback('a', 'x') !== 'a') fail('orFallback');
  if (orFallback(undefined, 'x') !== 'x' || orFallback(null, 'x') !== 'x') fail('orFallback nullish');
  const { URL } = require('url');
  if (backendPortFor(new URL('http://127.0.0.1:9')) !== 9) fail('backendPort set');
  if (backendPortFor(new URL('http://127.0.0.1')) !== 80) fail('backendPort 80');
  if (backendPortFor(new URL('https://example.com')) !== 443) fail('backendPort 443');
  if (!(CACHE_MAX > 0)) fail('constants');
  if (!CACHE_PREFIXES.includes('/v1/asset')) fail('CACHE_PREFIXES');
  if (getDataSource() !== null) fail('database connection default');
  // Without SQL_HOST and with every feature off no path is a database route:
  // /v1/country and /v1/language keep the cache behaviour.
  if (dbRead.routes.length !== 0 || dbRead.servesPath('/v1/country')) fail('db routes default must be none');

  if (!isServedPath('/version')) fail('isServedPath version');
  if (isServedPath('/swagger')) fail('isServedPath swagger must be removed');
  if (isServedPath('/swagger-json')) fail('isServedPath swagger-json must be removed');
  if (isServedPath('/v1/app')) fail('isServedPath /v1/app must be removed');
  if (isServedPath('/v1/other')) fail('isServedPath outside allowlist');
  if (!isServedPath('/v1/asset') || !isServedPath('/')) fail('isServedPath');
  if (!isServedPath('/v1/asset/1')) fail('isServedPath nested asset');
  if (!isServedPath('/v1/setting/infoBanner')) fail('isServedPath nested setting');
  if (!isServedPath('/v1/statistic/status')) fail('isServedPath nested statistic status');
  if (!isServedPath('/v1/asset/{id}')) fail('isServedPath template');
  if (isServedPath('/v1/assetfoo')) fail('isServedPath prefix boundary');
  if (isServedPath('/v1/other')) fail('isServedPath outside listed prefixes');
  if (!isKnownLocalRequest({ method: 'GET', url: '/v1/asset', headers: {} })) fail('known GET asset');
  if (!isKnownLocalRequest({ method: 'GET', url: '/version', headers: {} })) fail('known version');
  if (isKnownLocalRequest({ method: 'POST', url: '/v1/asset', headers: {} })) fail('unknown method');
  if (isKnownLocalRequest({ method: 'GET', url: '/v1/other', headers: {} })) fail('unknown path');
  if (isKnownLocalRequest({ method: 'GET', url: '/v1/asset', headers: { authorization: 'x' } })) fail('auth GET must not be listed');
  if (!isKnownLocalRequest({ method: 'GET', url: '/v1/asset', headers: { authorization: '' } })) fail('empty auth GET counts as without Authorization and is listed');
  if (!isKnownLocalRequest({ method: 'GET', url: '/v1/asset', headers: { authorization: ' \t ' } })) fail('whitespace-only auth GET counts as without Authorization and is listed');
  if (!isKnownLocalRequest({ method: 'HEAD', url: '/v1/asset', headers: { authorization: '' } })) fail('empty auth HEAD is listed');
  if (isKnownLocalRequest({ method: 'GET', url: '/v1/asset', headers: { authorization: ' Bearer x ' } })) fail('auth GET with surrounding whitespace must not be listed');
  if (isKnownLocalRequest({ method: 'GET', url: '/v1/asset?x=1', headers: { authorization: '' } })) fail('empty auth query GET must not be listed');
  if (isKnownLocalRequest({ method: 'GET', url: '/v1/asset?x=1', headers: {} })) fail('query GET must not be listed');
  if (!isKnownLocalRequest({ method: 'HEAD', url: '/v1/asset', headers: {} })) fail('known HEAD');
  // local_preflight: only the preflight of a GET this process fills is known;
  // every other OPTIONS is forwarded (test/preflight.test.js has the cases).
  const getPreflight = { 'access-control-request-method': 'GET' };
  if (!isKnownLocalRequest({ method: 'OPTIONS', url: '/v1/fiat', headers: getPreflight })) fail('local_preflight: the preflight of a listed GET the app sends must be known');
  if (isKnownLocalRequest({ method: 'OPTIONS', url: '/v1/fiat', headers: {} })) fail('local_preflight: an OPTIONS that is no preflight must not be listed');
  if (isKnownLocalRequest({ method: 'OPTIONS', url: '/v1/fiat', headers: { 'access-control-request-method': 'POST' } })) fail('local_preflight: the preflight of another method must not be listed');
  if (isKnownLocalRequest({ method: 'OPTIONS', url: '/v1/fiat?x=1', headers: getPreflight })) fail('local_preflight: a preflight with a query must not be listed');
  for (const url of ['/v1/asset', '/v1/statistic', '/v1/statistic/status', '/v1/coin', '/v1/bank']) {
    if (isKnownLocalRequest({ method: 'OPTIONS', url, headers: getPreflight })) fail('local_preflight: the preflight of a prefix without a live test must not be listed: ' + url);
  }
  if (isKnownLocalRequest({ method: 'OPTIONS', url: '/version', headers: getPreflight }) || isKnownLocalRequest({ method: 'OPTIONS', url: '/', headers: getPreflight })) {
    fail('local_preflight: the preflight of an exact path must not be listed');
  }
  if (isKnownLocalRequest({ method: 'OPTIONS', url: '/v1/setting/infoBanner', headers: getPreflight })) fail('local_preflight: the preflight of a nested path without swagger snapshot must not be listed');
  if (getSwaggerSpec() !== null) fail('no swagger snapshot before the first refresh');
  if (isKnownLocalRequest({ method: 'GET', url: '/v1/asset/1', headers: {} })) {
    fail('nested_unfillable_forward: nested path without swagger snapshot must not be listed');
  }
  if (isKnownLocalRequest({ method: 'GET', url: '/v1/setting/infoBanner', headers: {} })) {
    fail('nested_unfillable_forward: infoBanner without swagger snapshot must not be listed');
  }
  if (!isKnownLocalRequest({ method: 'GET', url: '/v1/setting', headers: {} })) fail('listed prefix stays listed without swagger');
  if (!isKnownLocalRequest({ method: 'GET', url: '/v1/statistic/status', headers: {} })) fail('known statistic status');
  if (!isKnownLocalRequest({ method: 'HEAD', url: '/v1/statistic/status', headers: {} })) fail('known statistic status HEAD');
  if (!DERIVED_GET_PATHS.includes('/v1/statistic/status')) fail('statistic status is a derived listed path');
  if (!isLocallyFilledPath('/')) fail('isLocallyFilledPath GET /');
  if (isLocallyFilledPath('/v1/other')) fail('isLocallyFilledPath outside scope');

  if (!isCacheable({ method: 'GET', url: '/v1/asset', headers: {} })) fail('cache GET');
  if (isCacheable({ method: 'GET', url: '/v1/asset/1', headers: {} })) fail('nested path without swagger snapshot is not cacheable');
  if (isCacheable({ method: 'GET', url: '/', headers: {} })) fail('GET / is not JSON cache');
  if (isCacheable({ method: 'HEAD', url: '/', headers: {} })) fail('HEAD / is not JSON cache');
  if (!isCacheable({ method: 'HEAD', url: '/v1/asset', headers: {} })) fail('cache HEAD asset');
  if (!isCacheable({ method: 'GET', url: '/version', headers: {} })) fail('cache version');
  if (isCacheable({ method: 'PUT', url: '/v1/asset', headers: {} })) fail('cache PUT');
  if (isCacheable({ method: 'GET', url: '/v1/asset', headers: { authorization: 'x' } })) fail('cache auth');
  if (!isCacheable({ method: 'GET', url: '/v1/asset', headers: { authorization: '' } })) fail('cache empty auth counts as absent');
  if (!isCacheable({ method: 'GET', url: '/v1/asset', headers: { authorization: '  ' } })) fail('cache whitespace auth counts as absent');
  if (isCacheable({ method: 'GET', url: '/v1/other', headers: {} })) fail('cache outside allowlist');
  if (cacheKey({ method: 'GET', url: '/a' }) !== 'GET /a') fail('cacheKey');
  if (cacheKey({ method: 'HEAD', url: '/v1/asset' }) !== 'GET /v1/asset') fail('cacheKey HEAD shares GET');
  if (cacheKey({ method: 'GET', url: '/v1/asset?x=1' }) !== 'GET /v1/asset') fail('cacheKey query');
  // version_commit: /version reports the build commit from GIT_COMMIT, and
  // null for anything that is not a full 40-hex commit.
  if (COMMIT !== TEST_COMMIT) fail('version_commit: COMMIT must come from GIT_COMMIT');
  if (localVersion().commit !== TEST_COMMIT) fail('version_commit: localVersion must report the build commit');
  if (typeof localVersion().startedAt !== 'string' || Number.isNaN(Date.parse(localVersion().startedAt))) {
    fail('version_commit: startedAt must be the start time');
  }
  if (commitFrom(TEST_COMMIT) !== TEST_COMMIT) fail('version_commit: a 40-hex commit is kept');
  for (const bad of [undefined, null, '', 'front-api', TEST_COMMIT.slice(1), TEST_COMMIT + '0', TEST_COMMIT.toUpperCase(), 42]) {
    if (commitFrom(bad) !== null) fail('version_commit: ' + String(bad) + ' must give null');
  }

  // path_canonical: unsafe paths are rejected, the rest is routed on the
  // forwarded target (src/http/request-target.ts).
  for (const unsafe of [
    'http://evil/v1/wallet/config',
    '*',
    '',
    '//v1/wallet/config',
    '/v1//wallet/config',
    '/v1/wallet/../asset',
    '/v1/asset/../wallet/config',
    '/v1/./wallet/config',
    '/v1/asset/..',
    '/v1/asset/.',
    '/v1%2fwallet/config',
    '/v1%2Fwallet/config',
    '/v1/%2e%2e/wallet/config',
    '/v1/%2E./wallet/config',
    '/v1%5cwallet/config',
    '/v1%5Cwallet/config',
    '/v1\\wallet/config',
    '/v1/%%377allet/config',
    '/v1/%%361sset',
    '/v1/%%32fwallet/config',
    '/v1/%7%37allet/config',
    '/v1/%wallet/config',
    '/v1/wallet%',
    '/v1/wallet%4',
    '/v1/%zzwallet',
    '/v1/wallet#x',
    '/v1/wallet#',
    '/v1/%77allet#',
    '/v1/asset#',
    '/v1/wallet;x',
    '/v1/wallet;',
    '/v1/%77allet;x',
    '/v1/asset;',
    '/v1/wallet x',
    '/v1/wallet ',
    '/v1/wallet\t',
    '/v1/wallet ',
    '/v1/asset ',
    '/v1/wallet[x]',
    '/v1/wallet]',
    '/v1/wallet|x',
    '/v1/wallet"',
    '/v1/walletä',
  ]) {
    if (isSafePath(unsafe)) fail('path_canonical: unsafe path accepted: ' + unsafe);
    if (canonicalRequestTarget(unsafe) !== null) fail('path_canonical: unsafe target accepted: ' + unsafe);
  }
  for (const safe of [
    '/',
    '/v1/asset',
    '/v1/wallet',
    '/v1/wallet/',
    '/v1/asset/x.json',
    '/v1/asset/..x',
    '/v1/asset/.x',
    "/v1/a-b_c.d~e!f$g&h'i(j)k*l+m,n=o:p@q",
    '/v1/a%20b%23c%3Bd',
  ]) {
    if (!isSafePath(safe)) fail('path_canonical: safe path rejected: ' + safe);
    if (canonicalRequestTarget(safe) !== safe) fail('path_canonical: safe path changed: ' + safe);
  }
  if (canonicalRequestTarget('/v1/%%32fwallet/config') !== null) fail('path_canonical: decoding must not build %2f');
  if (canonicalRequestTarget('/v1/%%32e%%32e/wallet') !== null) fail('path_canonical: decoding must not build %2e');
  if (canonicalRequestTarget('/v1/%%377allet/config') !== null) fail('path_canonical: decoding must not build %77 (wallet)');
  if (canonicalRequestTarget('/v1/%%361sset') !== null) fail('path_canonical: decoding must not build %61 (listed asset)');
  if (canonicalRequestTarget('/v1/%2577allet/config') !== '/v1/%2577allet/config') {
    fail('path_canonical: an escaped % stays escaped and is not decoded a second time');
  }
  if (!hasUnreservedEscape('/v1/%77allet') || !hasUnreservedEscape('/v1/%7e')) fail('path_canonical: unreserved escape left is detected');
  if (hasUnreservedEscape('/v1/wallet') || hasUnreservedEscape('/v1/a%20b%25')) fail('path_canonical: reserved escapes are not unreserved');
  if (canonicalRequestTarget(undefined) !== '/') fail('path_canonical: missing url is /');
  if (canonicalRequestTarget('/v1/%77allet/config') !== '/v1/wallet/config') fail('path_canonical: unreserved escape decoded');
  if (canonicalRequestTarget('/v1/%61sset') !== '/v1/asset') fail('path_canonical: unreserved escape decoded to a listed path');
  if (canonicalRequestTarget('/V1/wallet/config') !== '/V1/wallet/config') fail('path_canonical: case kept');
  if (decodeUnreservedEscapes('/a%20b%7E%2x%41') !== '/a%20b~%2xA') fail('path_canonical: only unreserved escapes decoded');
  const keptQuery = '/v1/asset?next=%2Fa%2E%5C..//b&c=%77';
  if (canonicalRequestTarget(keptQuery) !== keptQuery) fail('path_canonical: query string must stay unchanged');
  if (canonicalRequestTarget('/v1/%77allet?x=%77') !== '/v1/wallet?x=%77') fail('path_canonical: query string not decoded');
  if (canonicalRequestTarget('/v1/../x?y=1') !== null) fail('path_canonical: path before query is checked');
  const noUrlTarget = { url: undefined };
  if (!applyCanonicalTarget(noUrlTarget) || noUrlTarget.url !== '/') fail('path_canonical: missing url becomes the checked target /');
  const encodedTarget = { url: '/v1/%77allet?x=%77' };
  if (!applyCanonicalTarget(encodedTarget) || encodedTarget.url !== '/v1/wallet?x=%77') {
    fail('path_canonical: req.url becomes the canonical target');
  }
  const unsafeTarget = { url: '/v1/../wallet' };
  if (applyCanonicalTarget(unsafeTarget) || unsafeTarget.url !== '/v1/../wallet') {
    fail('path_canonical: an unsafe target is rejected and left unchanged');
  }
  const badPathRes = fakeRes();
  rejectInvalidPath(badPathRes);
  if (badPathRes.status !== 400) fail('path_canonical: 400 status');
  if (badPathRes.headers['content-type'].indexOf('application/json') < 0) fail('path_canonical: 400 is JSON');
  if (badPathRes.headers['x-front-api'] !== 'local') fail('path_canonical: 400 is local');
  const badPathBody = JSON.parse(String(badPathRes.body));
  if (badPathBody.statusCode !== 400 || badPathBody.message !== 'invalid path') fail('path_canonical: 400 body');

  // forwarded_for: client forwarding headers are replaced by the socket address.
  const fwdIn = {
    'x-forwarded-for': '198.51.100.1',
    'x-real-ip': '198.51.100.2',
    forwarded: 'for=198.51.100.3',
    'cf-connecting-ip': '203.0.113.7',
    accept: 'application/json',
    host: 'client.example',
  };
  const fwd = forwardHeaders({ headers: fwdIn, socket: { remoteAddress: '192.0.2.9' } }, 'upstream:1');
  if (fwd['x-forwarded-for'] !== '192.0.2.9') fail('forwarded_for: X-Forwarded-For from socket');
  if (fwd['x-real-ip'] !== undefined || fwd.forwarded !== undefined) fail('forwarded_for: X-Real-IP / Forwarded removed');
  if (fwd['cf-connecting-ip'] !== '203.0.113.7') fail('forwarded_for: CF-Connecting-IP unchanged');
  if (fwd.host !== 'upstream:1' || fwd.accept !== 'application/json') fail('forwarded_for: other headers kept');
  if (fwdIn['x-forwarded-for'] !== '198.51.100.1') fail('forwarded_for: request headers must not be mutated');
  const fwdNoSocket = forwardHeaders({ headers: fwdIn }, 'upstream:1');
  if (fwdNoSocket['x-forwarded-for'] !== undefined) fail('forwarded_for: no socket means no client X-Forwarded-For');
  const fwdNoAddress = forwardHeaders({ headers: {}, socket: {} }, 'upstream:1');
  if ('x-forwarded-for' in fwdNoAddress) fail('forwarded_for: unknown socket address is not set');

  // upstream_status: /version reports each upstream from the last background
  // probe; the /version request itself never waits on an upstream.
  if (UPSTREAM_CHECKS.length !== 1 || UPSTREAM_CHECKS[0].name !== 'backend') fail('upstream_status checks');
  if (UPSTREAM_CHECKS[0].url !== process.env.BACKEND_URL) fail('upstream_status backend url');
  if (UPSTREAM_STALE_MS !== 30000) fail('upstream_status stale default');
  const unseen = localVersion().upstreams.backend;
  if (unseen.status !== 'down' || unseen.commit !== null || unseen.startedAt !== null || unseen.seenAt !== null) {
    fail('upstream_status before first probe must be down');
  }
  let versionReply = { commit: 'backend-sha', startedAt: '2026-01-01T00:00:00.000Z' };
  let answerLate;
  const versionStub = http.createServer(
    jsonHandler({
      '/version': (req, res) => {
        if (versionReply === 503) {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end('{}');
          return;
        }
        if (versionReply === 'slow') {
          // Answers only after the probe has given up (the check below sends it).
          answerLate = () => {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end('{"commit":"late","startedAt":"late"}');
          };
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(versionReply === '' ? '' : JSON.stringify(versionReply));
      },
    }),
  );
  const versionStubUrl = 'http://127.0.0.1:' + (await listen(versionStub));
  await checkUpstream({ name: 'backend', url: versionStubUrl });
  if (!upstreamSeen.has('backend')) fail('upstream_status: a 200 of the probe must count as seen');
  const upNow = localVersion().upstreams.backend;
  if (upNow.status !== 'up' || upNow.commit !== 'backend-sha' || upNow.startedAt !== '2026-01-01T00:00:00.000Z') {
    fail('upstream_status after a successful probe must be up');
  }
  if (typeof upNow.seenAt !== 'string') fail('upstream_status seenAt');
  const seenAtMs = upstreamSeen.get('backend').seenAt;
  if (upstreamStatus(seenAtMs + UPSTREAM_STALE_MS).backend.status !== 'up') fail('upstream_status at the stale bound');
  const stale = upstreamStatus(seenAtMs + UPSTREAM_STALE_MS + 1).backend;
  if (stale.status !== 'down' || stale.commit !== 'backend-sha') fail('upstream_status stale must be down');
  versionReply = 503;
  await checkUpstream({ name: 'non200', url: versionStubUrl });
  if (upstreamSeen.has('non200')) fail('upstream_status non-200 must not count as seen');
  await checkUpstream({ name: 'refused', url: 'http://127.0.0.1:9' });
  if (upstreamSeen.has('refused')) fail('upstream_status error must not count as seen');
  versionReply = 'slow';
  await endedByDeadline('upstream_status: a probe without an answer', () => checkUpstream({ name: 'slow', url: versionStubUrl }));
  // The deadline may end the probe before its request reached the stub.
  if (answerLate) answerLate();
  await sleep(50);
  if (upstreamSeen.has('slow')) fail('upstream_status: an answer after the deadline must not count as seen');
  versionReply = { commit: 1, startedAt: ['x'] };
  await checkUpstream({ name: 'typed', url: versionStubUrl });
  if (upstreamSeen.get('typed').commit !== null || upstreamSeen.get('typed').startedAt !== null) {
    fail('upstream_status non-string fields must be null');
  }
  versionReply = '';
  await checkUpstream({ name: 'empty', url: versionStubUrl });
  if (!upstreamSeen.has('empty') || upstreamSeen.get('empty').commit !== null) fail('upstream_status empty 200 is seen');
  await close(versionStub);
  const trickleSockets = [];
  const trickle = http.createServer((req, res) => {
    trickleSockets.push(req.socket);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{');
    const tick = setInterval(() => res.write(' '), 10);
    res.on('close', () => clearInterval(tick));
  });
  const trickleUrl = 'http://127.0.0.1:' + (await listen(trickle));
  // The body never ends and never idles, so that checkUpstream returns at all
  // proves the absolute deadline; how long it took is no part of the check.
  await endedByDeadline('upstream_status: a probe with a trickling body', () => checkUpstream({ name: 'trickle', url: trickleUrl }));
  if (upstreamSeen.has('trickle')) fail('upstream_status trickling body must not count as seen');
  for (const sock of trickleSockets) sock.destroy();
  await close(trickle);
  await checkUpstreams();
  for (const name of ['non200', 'refused', 'typed', 'empty', 'trickle']) upstreamSeen.delete(name);
  const hi = highlightJson({ a: 'b&<>', k: 'v' });
  if (hi.indexOf('&amp;') < 0 || hi.indexOf('&lt;') < 0 || hi.indexOf('class="k"') < 0) fail('highlightJson');

  cache.clear();
  putCache('a', 200, { h: '1' }, Buffer.from('one'));
  if (!getCached('a')) fail('getCached');
  for (let i = 0; i < CACHE_MAX + 2; i++) putCache('k' + i, 200, {}, Buffer.from(String(i)));
  if (cache.size > CACHE_MAX) fail('eviction');

  cache.clear();
  putCache('GET /v1/statistic', 200, { 'content-type': 'application/json' }, Buffer.from('{"ok":1}'));
  if (getCached('GET /v1/statistic/status')) fail('statistic without status must not fan-out');
  putCache('GET /v1/statistic', 200, { 'content-type': 'application/json' }, Buffer.from('not-json'));
  if (getCached('GET /v1/statistic/status')) fail('invalid statistic json must not fan-out');
  putCache('GET /v1/statistic', 200, { h: '1' }, Buffer.from('[]'));
  if (getCached('GET /v1/statistic/status')) fail('array statistic must not fan-out');
  putCache('GET /v1/statistic', 200, { h: '1' }, Buffer.from('null'));
  if (getCached('GET /v1/statistic/status')) fail('null statistic must not fan-out');
  putCache('GET /v1/statistic', 200, { h: '1' }, Buffer.from('{"status":null}'));
  if (getCached('GET /v1/statistic/status')) fail('null status must not fan-out');
  putCache('GET /v1/statistic', 200, { h: '1' }, Buffer.from('{"status":[]}'));
  if (getCached('GET /v1/statistic/status')) fail('array status must not fan-out');
  putCache('GET /v1/statistic', 200, { h: '1' }, Buffer.from('{"status":"ONLINE"}'));
  if (getCached('GET /v1/statistic/status')) fail('string status must not fan-out');
  putCache('GET /v1/statistic', 500, { h: '1' }, Buffer.from('{"status":{"buy":"ONLINE"}}'));
  if (getCached('GET /v1/statistic/status')) fail('non-200 statistic must not fan-out');
  putCache('GET /v1/asset', 200, { h: '1' }, Buffer.from('{"status":{"buy":"ONLINE"}}'));
  if (getCached('GET /v1/statistic/status')) fail('non-statistic must not fan-out');
  putCache('GET /v1/statistic', 200, { h: '1' }, '{"status":{"buy":"ONLINE","sell":"ONLINE"}}');
  const fromString = getCached('GET /v1/statistic/status');
  if (!fromString || fromString.status !== 200) fail('string statistic body must fan-out');
  cache.delete('GET /v1/statistic/status');
  const statusHeaders = { 'content-type': 'application/json', 'access-control-allow-origin': '*' };
  putCache(
    'GET /v1/statistic',
    200,
    statusHeaders,
    Buffer.from(
      JSON.stringify({
        totalVolume: { buy: 1, sell: 2 },
        totalRewards: { staking: 0, ref: 0 },
        status: { buy: 'ONLINE', sell: 'ONLINE' },
      }),
    ),
  );
  const nested = getCached('GET /v1/statistic/status');
  if (!nested || nested.status !== 200) fail('statistic status fan-out');
  const nestedBody = Buffer.isBuffer(nested.body) ? nested.body.toString('utf8') : String(nested.body);
  if (nestedBody.indexOf('buy":"ONLINE') < 0 || nestedBody.indexOf('sell":"ONLINE') < 0) {
    fail('statistic status body');
  }
  putCache('GET /v1/statistic', 200, { h: '1' }, Buffer.from('{"ok":1}'));
  if (getCached('GET /v1/statistic/status')) fail('replacing statistic without status must drop fan-out');

  const resJson = fakeRes();
  sendJson(resJson, 200, { ok: 1 }, 'local');
  if (resJson.status !== 200) fail('sendJson object');
  const resBuf = fakeRes();
  sendJson(resBuf, 200, Buffer.from('{"x":1}'), 'db');
  if (String(resBuf.body) !== '{"x":1}') fail('sendJson must send a Buffer byte for byte');
  if (resBuf.headers['content-type'] !== 'application/json; charset=utf-8' || resBuf.headers['content-length'] !== 7) fail('sendJson buffer headers');
  const resRaw = fakeRes();
  sendJson(resRaw, 200, Buffer.from('not-json'), 'db');
  if (String(resRaw.body) !== 'not-json') fail('sendJson raw');

  const resVer = fakeRes();
  sendVersion({ headers: {} }, resVer, { commit: 'x' }, 'local');
  if (resVer.status !== 200) fail('sendVersion json');
  const resHtml = fakeRes();
  sendVersion({ headers: { accept: 'text/html' } }, resHtml, { commit: 'x' }, 'local');
  if (String(resHtml.headers['content-type']).indexOf('text/html') < 0) fail('sendVersion html');

  setSwaggerSpec(null);
  const rootOnlyRefreshPaths = cacheRefreshPaths();
  if (rootOnlyRefreshPaths.includes('/v1/setting/infoBanner')) fail('cacheRefreshPaths null snapshot must use roots only');
  if (rootOnlyRefreshPaths.includes('/')) fail('cacheRefreshPaths null snapshot must not include GET /');
  await refreshSwagger();
  if (!isCacheable({ method: 'GET', url: '/v1/setting/infoBanner', headers: {} })) fail('nested swagger GET is cacheable');
  if (!isKnownLocalRequest({ method: 'GET', url: '/v1/setting/infoBanner', headers: {} })) fail('infoBanner is listed');
  if (!getSwaggerSpec() || !getSwaggerSpec().paths['/v1/asset'] || getSwaggerSpec().paths['/v1/other']) {
    fail('refreshSwagger allowlist');
  }
  if (!getSwaggerSpec().paths['/v1/setting/infoBanner'] || !getSwaggerSpec().paths['/v1/asset/{id}']) {
    fail('refreshSwagger must keep listed nested paths and templates');
  }
  if (isKnownLocalRequest({ method: 'GET', url: '/v1/asset/1', headers: {} })) {
    fail('nested_unfillable_forward: nested path absent from swagger snapshot must not be listed');
  }
  if (isKnownLocalRequest({ method: 'GET', url: '/v1/asset/{id}', headers: {} })) {
    fail('nested_unfillable_forward: swagger template must not be listed');
  }
  const loadedSwagger = getSwaggerSpec();
  setSwaggerSpec({ paths: { '/v1/coin/write-only': { post: {} } } });
  if (isKnownLocalRequest({ method: 'GET', url: '/v1/coin/write-only', headers: {} })) {
    fail('nested_unfillable_forward: swagger path without GET must not be listed');
  }
  setSwaggerSpec(loadedSwagger);
  const refreshPaths = cacheRefreshPaths();
  if (refreshPaths.includes('/v1/asset/{id}')) fail('cacheRefreshPaths must not fetch swagger templates');
  if (refreshPaths.includes('/')) fail('cacheRefreshPaths must not include GET /');
  if (!refreshPaths.includes('/v1/asset')) fail('cacheRefreshPaths roots');
  if (!refreshPaths.includes('/v1/setting/infoBanner')) fail('cacheRefreshPaths nested');
  if (!refreshPaths.includes('/version')) fail('cacheRefreshPaths listed swagger path');
  if (refreshPaths.includes('/swagger') || refreshPaths.includes('/swagger-json')) {
    fail('cacheRefreshPaths must not include swagger aliases');
  }

  const port = await listen(server);
  try {
    if (!isWalletPath('/v1/wallet')) fail('isWalletPath /v1/wallet');
    if (!isWalletPath('/v1/wallet/health?x=1')) fail('isWalletPath nested query');
    if (isWalletPath('/v1/walletfoo')) fail('isWalletPath prefix boundary');
    if (isWalletPath('/v1/asset')) fail('isWalletPath /v1/asset');
    if (isWalletPath('/v1/other')) fail('isWalletPath /v1/other');
    if (!isWalletPath('/V1/Wallet/config')) fail('isWalletPath must match case-insensitively');
    if (!isWalletPath('/V1/WALLET')) fail('isWalletPath root case-insensitive');

    let got;
    const walletHits = [];
    const walletHeld = [];
    const walletSrv = http.createServer((req, res) => {
      if (req.url === '/v1/wallet/hold-open') {
        holdOpen(walletHeld)(req);
        return;
      }
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        walletHits.push({
          method: req.method,
          url: req.url,
          body: Buffer.concat(chunks).toString('utf8'),
          headers: req.headers,
        });
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
      });
    });
    try {
      const walletPort = await listen(walletSrv);
      process.env.WALLET_API_URL = 'http://127.0.0.1:' + walletPort;
      got = await request(port, 'POST', '/v1/wallet/register/begin?x=1', { a: 1 });
      if (got.status !== 201) fail('wallet forward status');
      // A JSON answer of wallet-api stays buffered and unchanged.
      if (got.body !== '{"ok":true}') fail('wallet forward json body');
      if (got.headers['content-type'] !== 'application/json') fail('wallet forward json type');
      if (
        !walletHits.some(
          (row) =>
            row.method === 'POST' &&
            row.url === '/v1/wallet/register/begin?x=1' &&
            row.body === '{"a":1}',
        )
      ) {
        fail('wallet forward request');
      }
      if (seen.some((row) => String(row.path).startsWith('/v1/wallet'))) fail('wallet must not hit backend');

      // path_canonical: each measured bypass is a local 400 and reaches no upstream.
      for (const target of [
        '/v1/wallet/../asset',
        '/v1/asset/../wallet/config',
        '/v1/./wallet/config',
        '/v1%2fwallet/config',
        '/v1%2Fwallet/config',
        '/v1/%2e%2e/wallet/config',
        '/v1/%2E%2E/wallet/config',
        '/v1%5cwallet/config',
        '/v1%5Cwallet/config',
        '/v1\\wallet/config',
        '//v1/wallet/config',
        '/v1//wallet/config',
        'http://evil/v1/wallet/config',
        '/v1/%%32fwallet/config',
        '/v1/%%377allet/config',
        '/v1/%%361sset',
        '/v1/%wallet/config',
        '/v1/wallet#x',
        '/v1/%77allet#',
        '/v1/asset#',
        '/v1/wallet;x',
        '/v1/asset;',
      ]) {
        const walletBefore = walletHits.length;
        const backendBefore = seen.length;
        for (const method of ['GET', 'POST']) {
          const body = method === 'POST' ? { a: 1 } : undefined;
          got = await request(port, method, target, body);
          if (got.status !== 400) fail('path_canonical: ' + method + ' ' + target + ' must be 400, got ' + got.status);
          if (got.headers['x-front-api'] !== 'local') fail('path_canonical: 400 is local for ' + target);
          if (got.body.indexOf('invalid path') < 0) fail('path_canonical: 400 body for ' + target);
        }
        if (walletHits.length !== walletBefore) fail('path_canonical: ' + target + ' reached wallet-api');
        if (seen.length !== backendBefore) fail('path_canonical: ' + target + ' reached the backend');
      }
      got = await request(port, 'HEAD', '/v1/asset/../wallet/config');
      if (got.status !== 400 || got.body !== '') fail('path_canonical: HEAD 400 has an empty body');

      // path_canonical: routing decides on the forwarded path.
      const backendBeforeCanonical = seen.length;
      got = await request(port, 'GET', '/V1/wallet/config');
      if (got.status !== 201 || walletHits[walletHits.length - 1].url !== '/V1/wallet/config') {
        fail('path_canonical: /V1/wallet goes to wallet-api with its path unchanged');
      }
      got = await request(port, 'GET', '/v1/%77allet/config');
      if (got.status !== 201 || walletHits[walletHits.length - 1].url !== '/v1/wallet/config') {
        fail('path_canonical: /v1/%77allet goes to wallet-api as /v1/wallet');
      }
      const walletQuery = '/v1/wallet/config?next=%2Fa%2E%5C..//b&c=%77';
      got = await request(port, 'GET', walletQuery);
      if (got.status !== 201 || walletHits[walletHits.length - 1].url !== walletQuery) {
        fail('path_canonical: wallet query string must pass unchanged');
      }
      if (seen.length !== backendBeforeCanonical) fail('path_canonical: wallet paths must not reach the backend');

      // forwarded_for: wallet-api sees the socket address, not the client claim.
      got = await request(
        port,
        'POST',
        '/v1/wallet/register/begin',
        { a: 2 },
        {
          'x-forwarded-for': '198.51.100.1',
          'x-real-ip': '198.51.100.2',
          forwarded: 'for=198.51.100.3',
          'cf-connecting-ip': '203.0.113.7',
        },
        0,
      );
      const walletFwd = walletHits[walletHits.length - 1].headers;
      if (walletFwd['x-forwarded-for'] !== '127.0.0.1') fail('forwarded_for: wallet X-Forwarded-For from socket');
      if (walletFwd['x-real-ip'] !== undefined || walletFwd.forwarded !== undefined) {
        fail('forwarded_for: wallet X-Real-IP / Forwarded removed');
      }
      if (walletFwd['cf-connecting-ip'] !== '203.0.113.7') fail('forwarded_for: wallet CF-Connecting-IP unchanged');

      delete process.env.WALLET_API_URL;
      got = await request(port, 'GET', '/v1/wallet/health');
      if (got.status !== 503) fail('wallet missing url status');
      if (got.body.indexOf('wallet-api unavailable') < 0) fail('wallet missing url body');
      if (got.headers['x-front-api'] !== 'wallet') fail('wallet missing url via');
      if (seen.some((row) => String(row.path).startsWith('/v1/wallet'))) fail('wallet 503 must not hit backend');

      process.env.WALLET_API_URL = ':::';
      got = await request(port, 'GET', '/v1/wallet/health');
      if (got.status !== 503) fail('wallet bad url status');
      if (got.body.indexOf('wallet-api unavailable') < 0) fail('wallet bad url body');
      if (got.headers['x-front-api'] !== 'wallet') fail('wallet bad url via');
      if (seen.some((row) => String(row.path).startsWith('/v1/wallet'))) fail('wallet bad url must not hit backend');

      delete process.env.WALLET_API_URL;
      got = await request(port, 'POST', '/v1/other', { n: 1 });
      if (got.status === 503 && got.body.indexOf('wallet-api unavailable') >= 0) {
        fail('non-wallet must not be wallet 503');
      }
      if (!seen.some((row) => row.method === 'POST' && row.path === '/v1/other')) {
        fail('non-wallet still reaches backend');
      }

      process.env.WALLET_API_URL = 'http://127.0.0.1:' + walletPort;
      const blockedWallet = fakeRes();
      blockedWallet.headersSent = true;
      proxyWallet(
        {
          method: 'GET',
          url: '/v1/wallet/health',
          headers: {},
          pipe() {
            fail('blocked wallet must not pipe');
          },
        },
        blockedWallet,
      );

      const racedWallet = fakeRes();
      const racedWalletReq = new Readable({
        read() {
          this.push(null);
        },
      });
      racedWalletReq.method = 'GET';
      racedWalletReq.url = '/v1/wallet/health';
      racedWalletReq.headers = { host: '127.0.0.1' };
      proxyWallet(racedWalletReq, racedWallet);
      racedWallet.headersSent = true;
      racedWallet.writableEnded = true;
      await sleep(50);

      await walletStreamChecks(port);
      await upstreamBreakChecks(port, s);

      // wallet_forward: a client that goes away closes the upstream request.
      await expectUpstreamDestroyed('wallet_forward finish', proxyWallet, '/v1/wallet/hold-open', walletHeld, (q, r) =>
        r.emit('finish'),
      );
      await expectUpstreamDestroyed('wallet_forward close', proxyWallet, '/v1/wallet/hold-open', walletHeld, (q, r) =>
        r.emit('close'),
      );
      await expectUpstreamDestroyed('wallet_forward aborted', proxyWallet, '/v1/wallet/hold-open', walletHeld, (q) =>
        q.emit('aborted'),
      );
      await walletRegtestChecks(port, seen, s);

      process.env.WALLET_API_URL = 'http://127.0.0.1:1';
      got = await request(port, 'GET', '/v1/wallet/health');
      if (got.status !== 503 || got.body.indexOf('wallet-api unavailable') < 0) {
        fail('wallet socket error');
      }
      if (got.headers['x-front-api'] !== 'wallet') fail('wallet socket error via');

      const walletUp = {
        destroyed: false,
        destroy() {
          this.destroyed = true;
        },
      };
      server.emit(
        'upgrade',
        { method: 'GET', url: '/v1/wallet/health', httpVersion: '1.1', headers: {} },
        walletUp,
        Buffer.alloc(0),
      );
      if (!walletUp.destroyed) fail('wallet upgrade must destroy socket');
      const walletUpDead = {
        destroyed: true,
        destroy() {
          fail('already destroyed wallet upgrade must not destroy again');
        },
      };
      server.emit(
        'upgrade',
        { method: 'GET', url: '/v1/wallet/health', httpVersion: '1.1', headers: {} },
        walletUpDead,
        Buffer.alloc(0),
      );
    } finally {
      delete process.env.WALLET_API_URL;
      await close(walletSrv);
    }

    const blocked = fakeRes();
    blocked.headersSent = true;
    sendVersion({ headers: { accept: 'text/html' } }, blocked, localVersion(), 'local');
    const mkReq = (urlPath) => {
      const r = new http.IncomingMessage(new net.Socket());
      r.method = 'GET';
      r.url = urlPath;
      r.headers = {};
      return r;
    };
    // The listed-route writers refuse once the response has started (for
    // example after the deadline answered first). They are called directly:
    // a fake response cannot pass through the Express router.
    s.listedRouteController.redirectToSwagger(blocked);
    putCache('GET /v1/asset', 200, { 'content-type': 'application/json' }, Buffer.from('[]'));
    s.listedRouteController.answerListed(mkReq('/v1/asset'), blocked);
    s.listedRouteController.answerPreflight(mkReq('/v1/asset'), blocked);
    s.versionController.answerVersion(mkReq('/version'), blocked);
    if (blocked.status !== 0 || blocked.body !== null) fail('writers must refuse after headers were sent');
    rejectUnserved(blocked);
    const raceRes = fakeRes();
    rejectUnserved(raceRes);
    proxy(
      new Readable({
        read() {
          this.push(null);
        },
      }),
      raceRes,
    );
    const livePipe = new Readable({
      read() {
        this.push(null);
      },
    });
    livePipe.method = 'GET';
    livePipe.url = '/v1/other';
    livePipe.headers = { host: '127.0.0.1' };
    const liveRes = fakeRes();
    proxy(livePipe, liveRes);
    const raced = fakeRes();
    const racedReq = new Readable({
      read() {
        this.push(null);
      },
    });
    racedReq.method = 'GET';
    racedReq.url = '/v1/other';
    racedReq.headers = { host: '127.0.0.1' };
    proxy(racedReq, raced);
    raced.headersSent = true;
    raced.writableEnded = true;
    // unknown_forward: a client that goes away closes the upstream request.
    await expectUpstreamDestroyed('unknown_forward finish', proxy, '/v1/hold-open', backendHeld, (q, r) => r.emit('finish'));
    // client_gone_quiet: each client-gone event alone (a response closed before
    // it ended, or an aborted request) cuts the upstream without a proxy error.
    // The finish case above logs its cut; let that line pass before capturing.
    await sleep(50);
    const closeLog = captureStderr();
    await expectUpstreamDestroyed('unknown_forward close', proxy, '/v1/hold-open', backendHeld, (q, r) => r.emit('close'));
    await sleep(50);
    closeLog.restore();
    if (closeLog.lines.some((line) => line.includes('proxy error'))) {
      fail('client_gone_quiet: a response closed before it ended must not log a proxy error');
    }
    const abortedLog = captureStderr();
    await expectUpstreamDestroyed('unknown_forward aborted', proxy, '/v1/hold-open', backendHeld, (q) => q.emit('aborted'));
    await sleep(50);
    abortedLog.restore();
    if (abortedLog.lines.some((line) => line.includes('proxy error'))) {
      fail('client_gone_quiet: an aborted request must not log a proxy error');
    }

    got = await request(port, 'PUT', '/v1/other', { n: 1 });
    if (got.status !== 200 || got.body.indexOf('other') < 0) fail('unknown_forward put body');
    got = await request(port, 'GET', '/v1/other');
    if (got.status !== 200 || got.body.indexOf('other') < 0) fail('unknown_forward get body');
    const otherQuery = '/v1/other?next=%2Fa%2E%5C..//b&c=%77';
    got = await request(port, 'GET', otherQuery);
    if (got.status !== 200 || seen[seen.length - 1].url !== otherQuery) {
      fail('path_canonical: backend query string must pass unchanged');
    }
    got = await request(port, 'GET', '/v1/%6fther');
    if (got.status !== 200 || seen[seen.length - 1].url !== '/v1/other') {
      fail('path_canonical: backend receives the canonical path routing decided on');
    }
    got = await request(
      port,
      'PUT',
      '/v1/other',
      { n: 2 },
      {
        'x-forwarded-for': '198.51.100.1',
        'x-real-ip': '198.51.100.2',
        forwarded: 'for=198.51.100.3',
        'cf-connecting-ip': '203.0.113.7',
      },
      0,
    );
    const backendFwd = seen[seen.length - 1].headers;
    if (backendFwd['x-forwarded-for'] !== '127.0.0.1') fail('forwarded_for: backend X-Forwarded-For from socket');
    if (backendFwd['x-real-ip'] !== undefined || backendFwd.forwarded !== undefined) {
      fail('forwarded_for: backend X-Real-IP / Forwarded removed');
    }
    if (backendFwd['cf-connecting-ip'] !== '203.0.113.7') fail('forwarded_for: backend CF-Connecting-IP unchanged');
    const assetIdBackendRequests = seen.filter((row) => row.method === 'GET' && row.path === '/v1/asset/1').length;
    got = await request(port, 'GET', '/v1/asset/1');
    if (got.body.indexOf('not served') >= 0 || got.headers['x-front-api'] === 'local') {
      fail('nested_unfillable_forward: nested GET absent from swagger snapshot must not be a local miss');
    }
    if (got.status !== 404) fail('nested_unfillable_forward: nested GET must return the backend answer');
    if (seen.filter((row) => row.method === 'GET' && row.path === '/v1/asset/1').length !== assetIdBackendRequests + 1) {
      fail('nested_unfillable_forward: nested GET absent from swagger snapshot must be forwarded');
    }
    const snapshotBeforeNoSwagger = getSwaggerSpec();
    setSwaggerSpec(null);
    const bannerNoSwaggerSeen = seen.filter((row) => row.method === 'GET' && row.path === '/v1/setting/infoBanner').length;
    got = await request(port, 'GET', '/v1/setting/infoBanner');
    if (got.status !== 200 || got.body !== '') fail('nested_unfillable_forward: infoBanner without swagger must return the backend answer');
    if (got.headers['x-front-api'] !== undefined) fail('nested_unfillable_forward: infoBanner without swagger must not be answered locally');
    if (seen.filter((row) => row.method === 'GET' && row.path === '/v1/setting/infoBanner').length !== bannerNoSwaggerSeen + 1) {
      fail('nested_unfillable_forward: infoBanner without swagger must reach the backend');
    }
    cache.delete('GET /v1/setting');
    const settingRootSeen = seen.filter((row) => row.method === 'GET' && row.path === '/v1/setting').length;
    got = await request(port, 'GET', '/v1/setting');
    if (got.status !== 503 || got.body.indexOf('not served') < 0) fail('listed prefix miss without swagger must stay local 503');
    if (seen.filter((row) => row.method === 'GET' && row.path === '/v1/setting').length !== settingRootSeen) {
      fail('listed prefix miss without swagger must not be forwarded');
    }
    setSwaggerSpec(snapshotBeforeNoSwagger);
    const statusMissSeen = seen.filter((row) => row.method === 'GET' && row.path === '/v1/statistic/status').length;
    cache.delete('GET /v1/statistic/status');
    got = await request(port, 'GET', '/v1/statistic/status');
    if (got.status !== 503 || got.body.indexOf('not served') < 0) fail('statistic status miss must be local');
    if (seen.filter((row) => row.method === 'GET' && row.path === '/v1/statistic/status').length !== statusMissSeen) {
      fail('statistic status must not be forwarded');
    }
    cache.delete('GET /v1/setting/infoBanner');
    const bannerBackendRequests = seen.filter((row) => row.method === 'GET' && row.path === '/v1/setting/infoBanner').length;
    got = await request(port, 'GET', '/v1/setting/infoBanner');
    if (got.status !== 503 || got.body.indexOf('not served') < 0) fail('nested swagger GET before fill must be local miss');
    if (seen.filter((row) => row.method === 'GET' && row.path === '/v1/setting/infoBanner').length !== bannerBackendRequests) {
      fail('nested swagger GET before fill must not be forwarded');
    }

    if (!seen.some((row) => row.method === 'PUT' && row.path === '/v1/other')) fail('unknown_forward put');
    if (!seen.some((row) => row.method === 'GET' && row.path === '/v1/other')) fail('unknown_forward get');

    const swaggerJsonSeen = seen.filter((row) => row.method === 'GET' && row.path === '/swagger-json').length;
    got = await request(port, 'GET', '/swagger-json');
    if (got.status !== 200) fail('swagger-json must be forwarded');
    if (got.headers['x-front-api'] === 'local') fail('swagger-json must not be local');
    if (seen.filter((row) => row.method === 'GET' && row.path === '/swagger-json').length !== swaggerJsonSeen + 1) {
      fail('swagger-json must reach the stub backend');
    }
    const appQuerySeen = seen.filter((row) => row.method === 'GET' && row.path === '/v1/app').length;
    got = await request(port, 'GET', '/v1/app?code=x');
    if (got.status !== 500) fail('app query must be forwarded');
    if (got.headers['x-front-api'] === 'local') fail('app query must not be local');
    if (seen.filter((row) => row.method === 'GET' && row.path === '/v1/app').length !== appQuerySeen + 1) {
      fail('app query must reach the stub backend');
    }

    // max_response: the deadline of a listed route is the maximum of its own
    // endpoint, the default without one of its own; a HEAD has that of the GET.
    const deadlineOf = async (method, path, maxMs) => {
      const delays = await recordedDelays(() => request(port, method, path));
      if (!delays.includes(maxMs - 10) || !delays.includes(maxMs)) fail(method + ' ' + path + ': the deadline must be ' + maxMs + ' ms, got ' + delays);
      return delays;
    };
    // With a table of its own, whatever the one of the code holds.
    const ownMaxima = { ...ENDPOINT_MAX_RESPONSE_MS };
    const setMaxima = (maxima) => {
      for (const name of Object.keys(ENDPOINT_MAX_RESPONSE_MS)) delete ENDPOINT_MAX_RESPONSE_MS[name];
      Object.assign(ENDPOINT_MAX_RESPONSE_MS, maxima);
    };
    setMaxima({});
    try {
      await deadlineOf('GET', '/version', DEFAULT_MAX_RESPONSE_MS);
      // An entry no timer can keep must not become a deadline after 1 ms.
      for (const wrong of [2 ** 31, 0, -5, 1.5, NaN]) {
        setMaxima({ 'GET /version': wrong });
        if (maxResponseMs('GET /version') !== DEFAULT_MAX_RESPONSE_MS) fail('max_response: ' + wrong + ' must give the default');
      }
      setMaxima({ 'GET /version': 2 ** 31 - 1 });
      if (maxResponseMs('GET /version') !== 2 ** 31 - 1) fail('max_response: the longest delay of a timer is a maximum');
      setMaxima({ 'GET /version': 1700, 'GET /v1/asset/*': 300 });
      for (const method of ['GET', 'HEAD']) {
        const delays = await deadlineOf(method, '/version', 1700);
        if (delays.includes(DEFAULT_MAX_RESPONSE_MS)) fail(method + ' /version: the default must not cut a route with a higher maximum');
      }
      await deadlineOf('GET', '/', DEFAULT_MAX_RESPONSE_MS);
      if (maxResponseMs('GET /v1/asset/*') !== 300 || maxResponseMs('GET /v1/asset') !== DEFAULT_MAX_RESPONSE_MS) fail('max_response: a maximum belongs to one endpoint');
    } finally {
      setMaxima(ownMaxima);
    }

    got = await request(port, 'GET', '/version');
    if (got.status !== 200 || JSON.parse(got.body).commit !== TEST_COMMIT) fail('version json');
    if (JSON.parse(got.body).upstreams.backend.commit !== 'backend-sha') fail('upstream_status in version json');
    got = await request(port, 'GET', '/version', undefined, { accept: 'text/html' });
    if (String(got.headers['content-type']).indexOf('text/html') < 0) fail('version html');
    got = await request(port, 'HEAD', '/version', undefined, { accept: 'text/html' });
    if (got.status !== 200 || got.body !== '' || !(+got.headers['content-length'] > 0)) fail('version html HEAD');

    cache.clear();
    got = await request(port, 'HEAD', '/v1/asset');
    if (got.status !== 503 || got.body !== '' || got.headers['x-front-api'] !== 'local') fail('HEAD cache miss must be local');
    got = await request(port, 'GET', '/v1/statistic');
    if (got.status !== 503 || got.body.indexOf('not served') < 0) fail('cache miss must not proxy');
    putCache('GET /v1/statistic', 200, { 'content-type': 'application/json' }, Buffer.from('{"ok":1}'));
    got = await request(port, 'GET', '/v1/statistic');
    if (got.headers['x-front-api'] !== 'hit') fail('cache hit');
    got = await request(port, 'GET', '/v1/statistic/status');
    if (got.status !== 503 || got.body.indexOf('not served') < 0) fail('ok:1 statistic must not serve status');

    // Database routes off (the default): /v1/country and /v1/language keep the
    // cache behaviour - 503 on a miss, the cached upstream body on a hit, and
    // an expired entry is never served.
    cache.clear();
    for (const dbPath of ['/v1/country', '/v1/language']) {
      got = await request(port, 'GET', dbPath);
      if (got.status !== 503 || got.body.indexOf('not served') < 0 || got.headers['x-front-api'] !== 'local') fail('db routes off: miss on ' + dbPath + ' must be 503');
      putCache('GET ' + dbPath, 200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' }, Buffer.from('[{"id":1}]'));
      got = await request(port, 'GET', dbPath);
      if (got.status !== 200 || got.headers['x-front-api'] !== 'hit' || got.body !== '[{"id":1}]') fail('db routes off: hit on ' + dbPath + ' must serve the cache');
      cache.get('GET ' + dbPath).exp = Date.now() - 1;
      got = await request(port, 'GET', dbPath);
      if (got.status !== 503 || got.body.includes('"id":1')) fail('db routes off: expired ' + dbPath + ' must not be served');
    }
    cache.clear();
    putCache('GET /v1/asset', 200, { 'content-type': 'application/json' }, Buffer.from('{"public":true}'));
    const authAssetSeen = seen.filter((row) => row.method === 'GET' && row.path === '/v1/asset').length;
    got = await request(port, 'GET', '/v1/asset', undefined, { authorization: 'Bearer x' });
    if (got.status !== 200 || got.headers['x-front-api'] === 'hit' || got.body.includes('public')) {
      fail('auth GET must be forwarded, not read the public cache');
    }
    const authRows = seen.filter((row) => row.method === 'GET' && row.path === '/v1/asset');
    if (authRows.length !== authAssetSeen + 1) fail('auth GET must be forwarded');
    if (authRows[authRows.length - 1].authorization !== 'Bearer x') {
      fail('auth GET must forward the authorization header');
    }
    // An empty Authorization counts as absent: answered from the public cache,
    // never forwarded.
    for (const empty of ['', '   ']) {
      const emptySeen = seen.filter((row) => row.method === 'GET' && row.path === '/v1/asset').length;
      got = await request(port, 'GET', '/v1/asset', undefined, { authorization: empty });
      if (got.status !== 200 || got.headers['x-front-api'] !== 'hit' || got.body !== '{"public":true}') {
        fail('empty auth GET must be answered from the public cache');
      }
      if (seen.filter((row) => row.method === 'GET' && row.path === '/v1/asset').length !== emptySeen) {
        fail('empty auth GET must not be forwarded');
      }
    }

    await new Promise((resolve, reject) => {
      const held = [];
      const hanging = net.createServer((sock) => held.push(sock));
      hanging.listen(0, '127.0.0.1', () => {
        const hPort = hanging.address().port;
        const req = http.request({ hostname: '127.0.0.1', port: hPort, path: '/', method: 'GET' });
        let timedOut = false;
        attachRequestTimeout(req, 50, () => {
          timedOut = true;
          req.destroy();
        });
        req.on('error', () => {
          for (const sock of held) sock.destroy();
          hanging.close(() => (timedOut ? resolve() : reject(new Error('timeout'))));
        });
        req.end();
      });
      hanging.on('error', reject);
    });

    const listedUp = new net.Socket();
    const listedUpConnects = seen.length;
    server.emit(
      'upgrade',
      { method: 'GET', url: '/v1/asset', httpVersion: '1.1', headers: {} },
      listedUp,
      Buffer.alloc(0),
    );
    await sleep(40);
    if (!listedUp.destroyed) fail('listed upgrade must close locally');
    if (seen.length !== listedUpConnects) fail('listed upgrade must not reach the backend');

    // path_canonical: an upgrade routes on the same checked target as a request.
    for (const unsafeUpUrl of [
      '/v1/../socket',
      '/socket%2f..',
      '//socket',
      '/v1/%%377allet/config',
      '/v1/%%361sset',
      '/v1/%%32fwallet/config',
      '/v1/wallet#x',
      '/v1/%77allet#',
      '/v1/asset#',
      '/v1/wallet;x',
      '/v1/asset;',
      '/v1/wallet x',
      '/v1/wallet ',
      '/v1/wallet[x]',
    ]) {
      const unsafeUp = new net.Socket();
      const unsafeUpConnects = seen.length;
      server.emit('upgrade', { method: 'GET', url: unsafeUpUrl, httpVersion: '1.1', headers: {} }, unsafeUp, Buffer.alloc(0));
      await sleep(40);
      if (!unsafeUp.destroyed) fail('path_canonical: unsafe upgrade must close locally: ' + unsafeUpUrl);
      if (seen.length !== unsafeUpConnects) fail('path_canonical: unsafe upgrade must not reach the backend: ' + unsafeUpUrl);
    }
    const encodedListedUp = new net.Socket();
    const encodedListedUpConnects = seen.length;
    server.emit('upgrade', { method: 'GET', url: '/v1/%61sset', httpVersion: '1.1', headers: {} }, encodedListedUp, Buffer.alloc(0));
    await sleep(40);
    if (!encodedListedUp.destroyed) fail('path_canonical: encoded listed upgrade must close locally');
    if (seen.length !== encodedListedUpConnects) fail('path_canonical: encoded listed upgrade must not reach the backend');

    // forwarded_for: a tunnelled upgrade gets its headers from forwardHeaders,
    // so the backend sees the socket address and none of the client claims.
    const fwdUp = new net.Socket();
    server.emit(
      'upgrade',
      {
        method: 'GET',
        url: '/socket?forwarded_for=1',
        httpVersion: '1.1',
        headers: {
          'x-forwarded-for': '198.51.100.1',
          'x-real-ip': '198.51.100.2',
          forwarded: 'for=198.51.100.3',
          'cf-connecting-ip': '203.0.113.7',
        },
        socket: { remoteAddress: '192.0.2.44' },
      },
      fwdUp,
      Buffer.alloc(0),
    );
    await waitFor(() => seen.some((row) => row.url === '/socket?forwarded_for=1'));
    const fwdUpRow = seen.find((row) => row.url === '/socket?forwarded_for=1');
    if (!fwdUpRow) {
      fail('forwarded_for: upgrade must be tunnelled to the backend');
    } else {
      if (fwdUpRow.headers['x-forwarded-for'] !== '192.0.2.44') fail('forwarded_for: upgrade X-Forwarded-For from socket');
      if (fwdUpRow.headers['x-real-ip'] !== undefined || fwdUpRow.headers.forwarded !== undefined) {
        fail('forwarded_for: upgrade X-Real-IP / Forwarded removed');
      }
      if (fwdUpRow.headers['cf-connecting-ip'] !== '203.0.113.7') fail('forwarded_for: upgrade CF-Connecting-IP unchanged');
    }
    fwdUp.destroy();
    await sleep(20);

    const upClient = new net.Socket();
    server.emit(
      'upgrade',
      {
        method: 'GET',
        url: '/socket',
        httpVersion: '1.1',
        headers: { host: '127.0.0.1', 'x-empty': undefined, 'x-list': ['a', 'b'] },
      },
      upClient,
      Buffer.from('extra'),
    );
    await sleep(50);
    upClient.emit('error', new Error('upgrade client'));
    upClient.emit('close');
    upClient.destroy();
    const deadUp = new net.Socket();
    deadUp.destroy();
    server.emit('upgrade', { method: 'GET', url: '/socket', httpVersion: '1.1', headers: {} }, deadUp, Buffer.alloc(0));
    const alreadyDead = new net.Socket();
    alreadyDead.destroyed = true;
    server.emit('upgrade', { method: 'GET', url: '/socket', httpVersion: '1.1', headers: {} }, alreadyDead, Buffer.alloc(0));
    const upFirst = new net.Socket();
    server.emit('upgrade', { method: 'GET', url: '/socket', httpVersion: '1.1', headers: {} }, upFirst, Buffer.alloc(0));
    await sleep(40);
    const raceSock = new net.Socket();
    server.emit('upgrade', { method: 'GET', url: '/socket', httpVersion: '1.1', headers: {} }, raceSock, Buffer.alloc(0));
    raceSock.destroy();
    await sleep(80);

    const sent = fakeRes();
    sent.headersSent = true;
    rejectUnserved(sent);
    // A request line without a URL reads as `/` (applyCanonicalTarget, checked
    // above): known, and answered with the local 302. Node's HTTP parser always
    // sets a URL, so this is checked on the predicate and the writer, not
    // through the server.
    if (!isKnownLocalRequest({ method: 'GET', url: '/', headers: {} })) fail('request without url must read as GET /');
    const noUrl = fakeRes();
    s.listedRouteController.redirectToSwagger(noUrl);
    if (noUrl.status !== 302 || noUrl.headers.location !== 'swagger') fail('GET / writer must 302 to swagger');

    await refreshSwagger();
    await refreshCache();
    if (getCached('GET /v1/country')) fail('refreshCache must skip non-200');
    if (getCached('GET /')) fail('refreshCache must not fill GET /');
    if (!getCached('GET /v1/setting/infoBanner')) fail('refreshCache must fill listed nested swagger GET');
    if (getCached('GET /v1/setting/invalid')) fail('refreshCache must not fill a non-JSON 200');
    if (!getCached('GET /v1/statistic/status')) fail('refreshCache must fan-out statistic status');
    if (getCached('GET /v1/other')) fail('refreshCache must not fill a path outside the allowlist');
    got = await request(port, 'GET', '/');
    if (got.status !== 302) fail('GET / must 302');
    if (got.headers.location !== 'swagger') fail('GET / Location swagger');
    if (got.headers['x-front-api'] !== 'local') fail('GET / x-front-api local');
    if (got.body.indexOf('not served') >= 0) fail('GET / must not be not served');
    got = await request(port, 'HEAD', '/');
    if (got.status !== 302) fail('HEAD / must 302');
    if (got.headers.location !== 'swagger') fail('HEAD / Location swagger');
    if (got.body) fail('HEAD / must have empty body');
    got = await request(port, 'GET', '/v1/setting/infoBanner');
    if (got.status !== 200 || got.body !== '' || got.headers['x-front-api'] !== 'hit') {
      fail('empty_body_cache: GET must serve the cached empty body');
    }
    if (got.headers['content-length'] !== '0') fail('empty_body_cache: GET content-length 0');
    got = await request(port, 'HEAD', '/v1/setting/infoBanner');
    if (got.status !== 200 || got.body !== '' || got.headers['x-front-api'] !== 'hit') {
      fail('empty_body_cache: HEAD must serve the cached empty body');
    }
    if (got.headers['content-length'] !== '0') fail('empty_body_cache: HEAD content-length 0');
    got = await request(port, 'GET', '/v1/statistic/status');
    if (got.status !== 200 || got.body.indexOf('buy":"ONLINE') < 0 || got.body.indexOf('sell":"ONLINE') < 0) {
      fail('statistic status from list root');
    }
    if (got.headers['x-front-api'] !== 'hit') fail('statistic status cache hit');
    got = await request(port, 'HEAD', '/v1/statistic/status');
    if (got.status !== 200 || got.body !== '' || got.headers['x-front-api'] !== 'hit') {
      fail('HEAD statistic status must share GET cache');
    }
    got = await request(port, 'GET', '/v1/asset?x=1');
    if (got.status !== 200 || got.headers['x-front-api'] === 'hit') fail('query must be forwarded');
    if (!seen.some((row) => row.method === 'GET' && row.url === '/v1/asset?x=1')) {
      fail('query must reach the stub with the query string intact');
    }
    got = await request(port, 'HEAD', '/v1/asset');
    if (got.status !== 200 || got.headers['x-front-api'] !== 'hit') fail('HEAD must share GET cache');
    if (got.body !== '') fail('HEAD cache hit must have empty body');
    got = await request(port, 'GET', '/v1/%61sset');
    if (got.status !== 200 || got.headers['x-front-api'] !== 'hit') {
      fail('path_canonical: an escaped listed path is routed on its canonical form');
    }
    got = await request(port, 'GET', '/v1/asset');
    if (got.status !== 200 || got.body.indexOf('BTC') < 0) fail('ttl_expire: prime');
    got = await request(port, 'GET', '/v1/asset');
    if (got.headers['x-front-api'] !== 'hit') fail('ttl_expire: cache hit before expiry');
    // Filled again with the configured lifetime of 2000 ms on a clock the test
    // sets: the same entry is served until its end and never after it.
    const realNow = Date.now;
    const filledAt = realNow();
    try {
      s.config.cacheTtlMs = 2000;
      Date.now = () => filledAt;
      await refreshCache();
      Date.now = () => filledAt + 1999;
      got = await request(port, 'GET', '/v1/asset');
      if (got.status !== 200 || got.headers['x-front-api'] !== 'hit') fail('ttl_expire: cache hit until the end of the lifetime');
      Date.now = () => filledAt + 2001;
      await close(backend);
      await refreshCache();
      got = await request(port, 'GET', '/v1/asset');
      if (got.status !== 503) fail('ttl_expire: expected 503');
      if (got.body.indexOf('not served') < 0) fail('ttl_expire: expected not served');
      if (got.body.indexOf('BTC') >= 0) fail('ttl_expire: must not replay expired cache body');
    } finally {
      Date.now = realNow;
    }
    s.config.cacheTtlMs = FAR_MS;
    rejectUnserved(fakeRes());
    const blockedProxy = fakeRes();
    blockedProxy.headersSent = true;
    proxy({ method: 'GET', url: '/v1/other', headers: {}, pipe() {} }, blockedProxy);
    const deadLog = captureStderr();
    got = await request(port, 'PUT', '/v1/other', { n: 1 });
    deadLog.restore();
    if (!deadLog.lines.some((line) => line.includes('proxy error'))) {
      fail('client_gone_quiet: a refused backend connection while the client waits must still log a proxy error');
    }
    if (got.status !== 503) fail('unknown_forward dead backend');
    if (!got.body.includes('backend-api unavailable')) fail('unknown_forward dead body');
    if (got.body.includes('not served')) fail('unknown dead backend must still be forwarded');
    const late = fakeRes();
    const lateReq = new Readable({
      read() {
        this.push(null);
      },
    });
    lateReq.method = 'GET';
    lateReq.url = '/v1/other';
    lateReq.headers = {};
    proxy(lateReq, late);
    late.headersSent = true;
    late.writableEnded = true;
    await sleep(50);
    cache.clear();
    putCache('GET /v1/statistic', 200, { 'content-type': 'application/json' }, Buffer.from('{"stale":true}'));
    cache.get('GET /v1/statistic').exp = Date.now() - 1;
    got = await request(port, 'GET', '/v1/statistic');
    if (got.status !== 503 || got.body.indexOf('not served') < 0) fail('expired cache after backend down must be not served');
    if (got.body.includes('{"stale":true}')) fail('must not replay expired cache body');
    cache.clear();
    got = await request(port, 'GET', '/v1/statistic');
    if (got.status !== 503 || got.body.indexOf('not served') < 0) fail('miss after backend down must be not served');

    const heldHang = [];
    const hang = net.createServer((c) => heldHang.push(c));
    await new Promise((resolve, reject) => {
      hang.listen(bPort, '127.0.0.1', resolve);
      hang.on('error', reject);
    });
    got = await request(port, 'GET', '/v1/coin');
    if (got.status !== 503 || got.body.indexOf('not served') < 0) fail('hanging backend must not be contacted');
    if (heldHang.length !== 0) fail('hanging backend must receive no client request');

    // client_gone_quiet: clients that leave while the backend has not answered yet.
    const goneLog = captureStderr();
    const goneGet = http.request({ hostname: '127.0.0.1', port, path: '/v1/other', method: 'GET' });
    goneGet.on('error', () => {});
    goneGet.end();
    const goneGetForwarded = await waitFor(() => heldHang.length === 1);
    goneGet.destroy();
    const goneBody = http.request({
      hostname: '127.0.0.1',
      port,
      path: '/v1/other',
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'content-length': 10 },
    });
    goneBody.on('error', () => {});
    goneBody.write('{"n"');
    const goneBodyForwarded = await waitFor(() => heldHang.length === 2);
    goneBody.destroy();
    for (const c of heldHang) c.resume();
    const upstreamCut = await waitFor(() => heldHang.every((c) => c.destroyed));
    await sleep(20);
    goneLog.restore();
    if (!goneGetForwarded || !goneBodyForwarded) fail('client_gone_quiet: both requests must reach the hanging backend');
    if (!upstreamCut) fail('client_gone_quiet: a client that leaves must cut the upstream request');
    if (goneLog.lines.some((line) => line.includes('proxy error'))) {
      fail('client_gone_quiet: a client that left before the backend answered must not log a proxy error');
    }

    // Only the deadline ends a refresh against a backend that never answers.
    await endedByDeadline('refreshSwagger against a hanging backend', () => refreshSwagger());
    for (const c of heldHang) c.destroy();
    await close(hang);

    // stale_socket_retry: the upstream closes a reused keep-alive connection
    // without an answer. A GET is sent once more on a new connection (warn),
    // a PUT with a body is not (503, proxy error with its route), and a retry
    // that fails as well stays a proxy error.
    let dropEveryRequest = false;
    const staleSockets = [];
    const stale = net.createServer((c) => {
      staleSockets.push(c);
      let answered = false;
      let head = '';
      c.on('error', () => {});
      c.on('data', (chunk) => {
        if (answered || dropEveryRequest) {
          c.destroy();
          return;
        }
        head += chunk;
        if (!head.includes('\r\n\r\n')) return;
        answered = true;
        c.write(
          'HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 4\r\n' +
            'connection: keep-alive\r\nkeep-alive: timeout=60\r\n\r\n"ok"',
        );
      });
    });
    await new Promise((resolve, reject) => {
      stale.listen(bPort, '127.0.0.1', resolve);
      stale.on('error', reject);
    });
    const staleLog = captureStderr();
    const staleGot = [];
    try {
      staleGot.push(await request(port, 'GET', '/v1/other/1'));
      staleGot.push(await request(port, 'GET', '/v1/other/2?x=1'));
      staleGot.push(await request(port, 'GET', '/v1/other/3'));
      staleGot.push(await request(port, 'PUT', '/v1/other/4', { n: 1 }));
      staleGot.push(await request(port, 'GET', '/v1/other/5'));
      dropEveryRequest = true;
      staleGot.push(await request(port, 'GET', '/v1/other/6'));
    } finally {
      staleLog.restore();
      for (const c of staleSockets) c.destroy();
      await close(stale);
    }
    const staleStatus = staleGot.map((r) => r.status).join(',');
    if (staleStatus !== '200,200,200,503,200,503') fail('stale_socket_retry: statuses ' + staleStatus);
    if (staleGot[1].body !== '"ok"') fail('stale_socket_retry: the GET sent again must return the upstream answer');
    const staleWarns = staleLog.lines.filter((line) => line.includes('proxy warn'));
    const staleErrors = staleLog.lines.filter((line) => line.includes('proxy error'));
    if (staleWarns.length !== 2 || !staleWarns[0].includes('reused connection closed, sent again GET /v1/other')) {
      fail('stale_socket_retry: a GET on a closed reused connection must warn with its route: ' + staleWarns.join(''));
    }
    if (staleWarns.some((line) => line.includes('/2') || line.includes('x=1'))) {
      fail('stale_socket_retry: the log route must leave out the path after the area and the query');
    }
    if (
      staleErrors.length !== 2 ||
      !staleErrors[0].includes('proxy error PUT /v1/other reused=true retry=false') ||
      !staleErrors[1].includes('proxy error GET /v1/other reused=false retry=true')
    ) {
      fail('stale_socket_retry: a PUT and a failed retry must log a proxy error with route and state: ' + staleErrors.join(''));
    }

    await new Promise((resolve) => {
      const sock = net.connect(bPort, '127.0.0.1');
      sock.on('error', () => resolve());
      sock.on('connect', () => {
        sock.destroy();
        resolve();
      });
      setTimeout(resolve, 100);
    });
  } finally {
    await close(server);
  }

  // A swagger snapshot that is not JSON, empty, or without paths leaves no
  // snapshot behind; each runs against a fresh application.
  const badJson = http.createServer((req, res) => {
    res.end('not-json');
  });
  const emptySwagger = http.createServer((req, res) => {
    res.writeHead(200, {});
    res.end();
  });
  const noPaths = http.createServer(jsonHandler({ '/swagger-json': { info: {} } }));
  for (const [label, upstream] of [['bad json', badJson], ['empty', emptySwagger], ['no paths', noPaths]]) {
    const upstreamPort = await listen(upstream);
    const fresh = await withEnv({ BACKEND_URL: 'http://127.0.0.1:' + upstreamPort }, () => loadFrontApi());
    fresh.config.requestTimeoutMs = FAR_MS;
    await fresh.refreshSwagger();
    if (fresh.getSwaggerSpec() !== null) fail('refreshSwagger ' + label + ' must leave no snapshot');
    await fresh.app.close();
    await close(upstream);
  }

  await close(backend);

  const missing = spawnSync(process.execPath, [mainJs], {
    env: childEnv({ BACKEND_URL: '' }),
    encoding: 'utf8',
    timeout: CHILD_WATCHDOG_MS,
  });
  if (missing.status === 0) fail('BACKEND_URL required');
  if (!missing.stderr.includes('BACKEND_URL required')) fail('BACKEND_URL required message: ' + missing.stderr);
  const missing2Env = childEnv();
  delete missing2Env.BACKEND_URL;
  const missing2 = spawnSync(process.execPath, [mainJs], {
    env: missing2Env,
    encoding: 'utf8',
    timeout: CHILD_WATCHDOG_MS,
  });
  if (missing2.status === 0) fail('BACKEND_URL unset required');

  const sqlMiss = spawnSync(process.execPath, [mainJs], {
    env: childEnv({ BACKEND_URL: 'http://127.0.0.1:9', SQL_HOST: '127.0.0.1', SQL_PORT: '', SQL_DB: '', SQL_USERNAME: '' }),
    encoding: 'utf8',
    timeout: CHILD_WATCHDOG_MS,
  });
  if (sqlMiss.status === 0) fail('SQL incomplete');
  if (!sqlMiss.stderr.includes('SQL_HOST set but SQL_PORT/SQL_DB/SQL_USERNAME/SQL_PASSWORD missing')) {
    fail('SQL incomplete message: ' + sqlMiss.stderr);
  }

  await withEnv({ SQL_HOST: undefined }, () => {
    if (openDataSource() !== null) fail('no database connection without SQL_HOST');
  });
  const sqlEnv = { SQL_HOST: '127.0.0.1', SQL_PORT: '5432', SQL_DB: 'db', SQL_USERNAME: 'u' };
  await withEnv({ ...sqlEnv, SQL_PASSWORD: '', SQL_SSL: 'true' }, () => {
    const sslSource = openDataSource();
    if (!sslSource) fail('sql ssl data source');
    if (sslSource.isInitialized) fail('creating the data source must not connect');
    const o = sslSource.options;
    if (o.type !== 'postgres' || o.host !== '127.0.0.1' || o.port !== 5432 || o.database !== 'db' || o.username !== 'u' || o.password !== '') fail('sql connection options');
    if (!o.ssl || o.ssl.rejectUnauthorized !== false) fail('sql ssl option');
    if (o.synchronize !== false || o.migrationsRun !== false || o.migrations.length !== 0) fail('the database must never be synchronized or migrated');
    if (o.extra.max !== 4 || o.extra.connectionTimeoutMillis !== DEFAULT_MAX_RESPONSE_MS || o.extra.statement_timeout !== DEFAULT_MAX_RESPONSE_MS) fail('sql pool limits');
    if (o.entities.map((e) => e.name).join(',') !== 'CountryEntity,LanguageEntity') fail('sql entities');
  });
  await withEnv({ ...sqlEnv, SQL_PASSWORD: 'p', SQL_SSL: undefined }, () => {
    const plainSource = openDataSource();
    if (!plainSource) fail('sql plain data source');
    if (plainSource.options.ssl !== false) fail('sql plain ssl off');
  });
  const loggedPool = [];
  const origPoolErr = console.error;
  console.error = function error(...args) {
    loggedPool.push(args.join(' '));
  };
  logPoolError(new Error('boom'));
  console.error = origPoolErr;
  if (!loggedPool.some((line) => line === 'db pool boom')) fail('db pool error log');

  const { req: dReq, res: dRes } = mockReqRes();
  // 10 ms before the end of the budget the 503 is sent, at its end the
  // connection is cut.
  const budgetDelays = await recordedDelays(() => attachResponseBudget(dReq, dRes, 15));
  if (budgetDelays.join(',') !== '5,15') fail('deadline timers of a budget of 15 ms: ' + budgetDelays);
  await waitFor(() => dRes.status !== undefined);
  await sleep(40);
  if (dRes.status !== 503) fail('deadline 503');
  if (String(dRes.body).indexOf('response deadline exceeded') < 0) fail('deadline body');
  if (!dRes.headers || dRes.headers.connection !== 'close') fail('deadline 503 connection close');
  if (dReq.destroyed) fail('deadline 503 must not destroy before flush');

  const { req: kReq, res: kRes } = mockReqRes();
  kRes.end = function end(body) {
    this.body = body;
  };
  attachResponseBudget(kReq, kRes, 15);
  await waitFor(() => kReq.destroyed);
  if (kRes.status !== 503) fail('hard cut 503');
  if (!kReq.destroyed) fail('hard cut after 503 without finish');

  const { req: hReq, res: hRes } = mockReqRes();
  attachResponseBudget(hReq, hRes, 15);
  hRes.writeHead(200, {});
  await waitFor(() => hReq.destroyed);
  if (!hReq.destroyed) fail('deadline after headers');

  const { req: eReq, res: eRes } = mockReqRes();
  eRes.headersSent = true;
  eRes.writableEnded = true;
  attachResponseBudget(eReq, eRes, 15);
  await waitFor(() => eReq.destroyed);
  if (!eReq.destroyed) fail('deadline must cut ended-but-unfinished drain');

  const { req: zReq, res: zRes } = mockReqRes();
  zRes.headersSent = true;
  zRes.destroyed = true;
  attachResponseBudget(zReq, zRes, 15);
  await sleep(40);
  if (zReq.destroyed) fail('deadline must not destroy already-destroyed response');


  const { req: fReq, res: fRes } = mockReqRes();
  attachResponseBudget(fReq, fRes, 20);
  sendJson(fRes, 200, { ok: 1 }, 'local');
  if (fRes.status !== 200) fail('budget fast send');
  await sleep(40);
  sendJson(fRes, 500, { ok: 0 }, 'local');
  if (fRes.status !== 200) fail('sendJson after headers');
  if (canWrite(fRes)) fail('canWrite after send');

  const logged = [];
  const origErr = console.error;
  console.error = function error(...args) {
    logged.push(args.join(' '));
  };
  const { req: sReq, res: sRes } = mockReqRes();
  const defaultDelays = await recordedDelays(() => attachResponseBudget(sReq, sRes, DEFAULT_MAX_RESPONSE_MS));
  await waitFor(() => sRes.status !== undefined);
  console.error = origErr;
  if (defaultDelays.join(',') !== [DEFAULT_MAX_RESPONSE_MS - 10, DEFAULT_MAX_RESPONSE_MS].join(',')) fail('default deadline timers: ' + defaultDelays);
  if (sRes.status !== 503) fail('default deadline 503');
  if (!logged.includes('ERROR response exceeded ' + DEFAULT_MAX_RESPONSE_MS + 'ms GET /x')) fail('over budget ERROR log with its maximum: ' + logged);

  const { readConfig } = dist('config/config.js');
  await withEnv({ REQUEST_TIMEOUT_MS: undefined }, () => {
    if (readConfig().requestTimeoutMs !== DEFAULT_MAX_RESPONSE_MS) fail('REQUEST_TIMEOUT_MS unset');
  });
  await withEnv({ REQUEST_TIMEOUT_MS: '' }, () => {
    if (readConfig().requestTimeoutMs !== DEFAULT_MAX_RESPONSE_MS) fail('REQUEST_TIMEOUT_MS empty');
  });
  await withEnv({ REQUEST_TIMEOUT_MS: '20000' }, () => {
    if (readConfig().requestTimeoutMs !== DEFAULT_MAX_RESPONSE_MS) fail('REQUEST_TIMEOUT_MS must not exceed the default maximum');
  });
  await withEnv({ REQUEST_TIMEOUT_MS: '0' }, () => {
    if (readConfig().requestTimeoutMs !== DEFAULT_MAX_RESPONSE_MS) fail('REQUEST_TIMEOUT_MS=0 must not disable timeout');
  });
  await withEnv({ CACHE_TTL_MS: undefined, CACHE_MAX: undefined, UPSTREAM_STALE_MS: undefined, UPSTREAM_CHECK_INTERVAL_MS: undefined, PORT: undefined, BIND: undefined }, () => {
    const defaults = readConfig();
    if (defaults.cacheTtlMs !== 300000) fail('cache_ttl_default: 5 minutes');
    if (defaults.cacheMax !== 500) fail('CACHE_MAX default');
    if (defaults.upstreamStaleMs !== 30000 || defaults.upstreamCheckIntervalMs !== 10000) fail('upstream_status defaults');
    if (defaults.port !== 3000 || defaults.bind !== '0.0.0.0') fail('PORT/BIND defaults');
  });

  const pgThrow = spawnSync(
    process.execPath,
    ['-r', path.join(repoRoot, 'test', 'preload-pg-throw.js'), mainJs],
    {
      env: childEnv({
        BACKEND_URL: 'http://127.0.0.1:9',
        SQL_HOST: '127.0.0.1',
        SQL_PORT: '5432',
        SQL_DB: 'db',
        SQL_USERNAME: 'u',
        SQL_PASSWORD: 'p',
      }),
      encoding: 'utf8',
      timeout: CHILD_WATCHDOG_MS,
    },
  );
  if (pgThrow.status === 0) fail('pg throw');
  if (!pgThrow.stderr.includes('db init failed: Postgres package has not been found')) fail('pg throw message: ' + pgThrow.stderr);

  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
    boot();
  });
  await close(server);

  const listenOff = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [mainJs], {
      env: childEnv({ BACKEND_URL: 'http://127.0.0.1:9', PORT: '0', BIND: '127.0.0.1' }),
    });
    let out = '';
    const watchdog = setTimeout(() => {
      child.kill('SIGKILL');
      resolve(out);
    }, CHILD_WATCHDOG_MS);
    // A child that ends before it listens ends the wait with what it printed.
    child.on('close', () => {
      clearTimeout(watchdog);
      resolve(out);
    });
    const done = () => {
      child.kill('SIGTERM');
      resolve(out);
    };
    child.stdout.on('data', (d) => {
      out += d;
      if (out.indexOf('listening') >= 0) done();
    });
    child.stderr.on('data', (d) => {
      out += d;
    });
    child.on('error', reject);
  });
  if (listenOff.indexOf('listening') < 0) fail('listen off: ' + listenOff);

  const listenOn = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [mainJs], {
      env: childEnv({
        BACKEND_URL: 'http://127.0.0.1:9',
        PORT: '0',
        BIND: '127.0.0.1',
        SQL_HOST: '127.0.0.1',
        SQL_PORT: '5432',
        SQL_DB: 'db',
        SQL_USERNAME: 'u',
        SQL_PASSWORD: 'p',
      }),
    });
    let out = '';
    child.stdout.on('data', (d) => {
      out += d;
      // The boot prints `db routes: ...` and `listening` in either order; stop
      // the child only once both are out (the SIGKILL below bounds the wait).
      if (out.indexOf('listening') >= 0 && out.indexOf('db routes:') >= 0) child.kill('SIGTERM');
    });
    child.stderr.on('data', (d) => {
      out += d;
    });
    const watchdog = setTimeout(() => child.kill('SIGKILL'), CHILD_WATCHDOG_MS);
    child.on('exit', () => {
      clearTimeout(watchdog);
      resolve(out);
    });
    child.on('error', reject);
  });
  if (listenOn.indexOf('listening') < 0) fail('listen on: ' + listenOn);
  if (listenOn.indexOf('db routes: none (feature dbMasterData off)') < 0) fail('SQL_HOST without the feature must answer no route from the database: ' + listenOn);

  // A backend URL without a port: listed paths stay local (503 not served).
  for (const [backendUrl, listedPath] of [['https://127.0.0.1', '/v1/setting'], ['http://127.0.0.1', '/v1/bank']]) {
    const portless = await withEnv({ BACKEND_URL: backendUrl }, () => loadFrontApi());
    const portlessPort = await listen(portless.server);
    const answer = await request(portlessPort, 'GET', listedPath);
    if (answer.status !== 503 || answer.headers['x-front-api'] !== 'local') fail('portless backend ' + backendUrl + ': listed path must stay local');
    await close(portless.server);
    await portless.app.close();
  }

  const bootErr = spawnSync(
    process.execPath,
    [
      '-e',
      `process.env.BACKEND_URL='http://127.0.0.1:9';
process.env.FRONT_API_EXIT_AFTER_BOOT='1';
require(${JSON.stringify(supportJs)}).loadFrontApi().then((s)=>{
  if(!s.maybeExitAfterBoot()) process.exit(2);
  s.server.emit('error', new Error('boot fail'));
  setTimeout(()=>process.exit(3), 20000);
});`,
    ],
    { env: childEnv({ FRONT_API_EXIT_AFTER_BOOT: '1' }), encoding: 'utf8', timeout: CHILD_WATCHDOG_MS },
  );
  if (bootErr.status !== 1) fail('maybeExitAfterBoot error exit: ' + bootErr.status);

  console.log('ok front-api server');
}

main().catch((err) => {
  console.error('FAIL:', err && err.stack ? err.stack : err);
  process.exit(1);
});
