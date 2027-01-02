'use strict';

// forward_headers: a forwarded request carries only end-to-end headers, on the
// backend and the wallet path and through the upgrade tunnel (README,
// "Forwarding headers").
// forward_contained: an exception while one forwarded request is built, sent or
// answered ends that request only.
// Runs against the compiled application in dist/ (npm run build). Only local
// sockets are used.

const http = require('http');
const net = require('net');

const { loadFrontApi } = require('./support/front-api');

const PATHS = { backend: '/v1/other', wallet: '/v1/wallet/config' };
const PROBE_PATH = '/version';
const UNAVAILABLE = { backend: 'backend-api unavailable', wallet: 'wallet-api unavailable' };
const CONNECTION_HEADERS = [
  'Connection: X-Named, Content-Length, Transfer-Encoding, CF-Connecting-IP, Host',
  'X-Named: 1',
  'Proxy-Connection: keep-alive',
  'Keep-Alive: timeout=5',
  'TE: trailers',
  'Trailer: X-Checksum',
  'Upgrade: example/1',
];
const DROPPED = ['x-named', 'proxy-connection', 'keep-alive', 'te', 'trailer', 'upgrade'];

function fail(msg) {
  process.stderr.write('FAIL: ' + msg + '\n');
  process.exit(1);
}

process.on('uncaughtException', (err) => fail('forward_contained: an exception left its request: ' + err.stack));

// Every logged line but the record each request leaves (request_time).
const errorLines = [];
console.error = (...args) => {
  const line = args.join(' ');
  if (!line.startsWith('response-time ')) errorLines.push(line);
};

function listen(srv) {
  return new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => resolve(srv.address().port));
  });
}

// True once `text` holds a complete answer: its head, and its body by
// Content-Length, chunks or none.
function isComplete(text, method) {
  const headEnd = text.indexOf('\r\n\r\n');
  if (headEnd < 0) return false;
  const head = text.slice(0, headEnd).toLowerCase();
  if (method === 'HEAD' || / 304 /.test(head)) return true;
  if (/\r\ntransfer-encoding: chunked/.test(head)) return text.endsWith('\r\n0\r\n\r\n');
  const length = /\r\ncontent-length: (\d+)/.exec(head);
  return length !== null && text.length >= headEnd + 4 + Number(length[1]);
}

// Sends raw bytes, because an HTTP client refuses some of these headers itself,
// and resolves with the raw answer, also when it ends with its connection. A
// request with `Connection: close` waits for that end, which only the answer can
// bring: the idle close of the server (loadServer()) and of the upstream lies far
// beyond the test.
// The watchdog names an answer that never comes; it only replaces a hang.
function sendRaw(port, method, lines, body = '', version = '1.1') {
  const isClosing = lines.some((line) => line.startsWith('Connection: close'));
  return new Promise((resolve, reject) => {
    let text = '';
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write([`${method} ${lines[0]} HTTP/${version}`, 'Host: front', ...lines.slice(1), '', body].join('\r\n'));
    });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`no complete answer to ${method} ${lines[0]}: ${JSON.stringify(text)}`));
    }, 5000);
    const done = () => {
      socket.destroy();
      const got = { status: Number(text.split(' ')[1]), text };
      rawClosed.then(() => {
        clearTimeout(timer);
        resolve(got);
      });
    };
    socket.setEncoding('latin1');
    socket.on('error', reject);
    socket.on('end', done);
    socket.on('data', (chunk) => {
      text += chunk;
      if (!isClosing && isComplete(text, method)) done();
    });
  });
}

// One upstream for both paths. It records each request and answers with
// `answer` (raw bytes, connection closed) or 200.
const seen = [];
let answer = null;
// Answers with raw bytes as soon as the head of the request arrived.
let answerEarly = null;
// The end of the connection that got the last raw answer. Every check waits for
// it, so that no later request is sent on that connection.
let rawClosed = Promise.resolve();
function answerRaw(socket, write) {
  rawClosed = new Promise((resolve) => socket.once('close', resolve));
  write(socket);
}
const upstream = http.createServer((req, res) => {
  // The probe that follows a failed connection (README, Retry during an outage
  // of the backend) is answered as a backend that is there, and is no request
  // of a check.
  if (req.url === PROBE_PATH) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"startedAt":"2027-01-01T00:00:00.000Z"}');
    return;
  }
  if (answerEarly !== null) {
    answerRaw(res.socket, answerEarly);
    // A connection whose data nobody reads does not notice its end.
    req.resume();
    return;
  }
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    seen.push({ method: req.method, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
    if (answer !== null) {
      answerRaw(res.socket, (socket) => socket.end(answer));
      return;
    }
    const body = Buffer.from('{"ok":true}');
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': body.length });
    res.end(body);
  });
});

// The application with a server that does not close an idle connection during the
// test, so a connection that ends was closed by its answer.
async function loadServer() {
  const { server } = await loadFrontApi();
  server.keepAliveTimeout = 600000;
  return server;
}

async function requestHeaderChecks(port, target) {
  const requests = [
    ['GET', [], '', ''],
    ['HEAD', [], '', ''],
    ['POST', ['Content-Length: 7'], '{"n":1}', '{"n":1}'],
    ['POST', ['Content-Length: 0'], '', ''],
    ['POST', ['Transfer-Encoding: chunked'], '7\r\n{"n":1}\r\n0\r\nX-Checksum: 1\r\n\r\n', '{"n":1}'],
    ['GET', ['Content-Length: 7'], '{"n":1}', '{"n":1}'],
    ['GET', ['Transfer-Encoding: chunked'], '7\r\n{"n":1}\r\n0\r\n\r\n', '{"n":1}'],
  ];
  for (const [method, framing, body, forwardedBody] of requests) {
    const label = `forward_headers: ${target} ${method} ${framing.join()}`;
    const before = seen.length;
    const lines = [PATHS[target], ...CONNECTION_HEADERS, 'CF-Connecting-IP: 203.0.113.7', 'Accept: text/plain', ...framing];
    const got = await sendRaw(port, method, lines, body);
    if (got.status !== 200) fail(`${label}: status ${got.status}`);
    if (seen.length !== before + 1) fail(`${label}: the upstream must get exactly one request`);
    const { headers, body: seenBody, method: seenMethod } = seen[before];
    if (seenMethod !== method || seenBody !== forwardedBody) fail(`${label}: method or body ${seenMethod} ${seenBody}`);
    for (const name of DROPPED) {
      if (headers[name] !== undefined) fail(`${label}: ${name} must not be forwarded`);
    }
    if (/x-named/i.test(headers.connection)) fail(`${label}: the client's Connection must not be forwarded`);
    if (headers['cf-connecting-ip'] !== '203.0.113.7') fail(`${label}: CF-Connecting-IP must pass unchanged`);
    if (headers['x-forwarded-for'] !== '127.0.0.1') fail(`${label}: X-Forwarded-For from the socket`);
    if (headers.host === 'front' || headers.host === undefined) fail(`${label}: Host must name the upstream`);
    if (headers.accept !== 'text/plain') fail(`${label}: end-to-end headers must pass`);
  }
}

// An answer reaches the client without the headers of the upstream's connection;
// the client's own request decides whether its connection stays open.
async function answerHeaderChecks(port, target) {
  const others = 'X-Named: 1\r\nProxy-Connection: keep-alive\r\nTrailer: X-Checksum\r\nUpgrade: example/1\r\nX-Kept: 1\r\n';
  const open = `Connection: keep-alive, X-Named, Content-Length\r\nKeep-Alive: timeout=77\r\n${others}`;
  const closing = `Connection: close, X-Named\r\n${others}`;
  const cases = [
    ['GET', '1.1', `HTTP/1.1 200 OK\r\n${open}Content-Length: 2\r\n\r\nok`, 200],
    ['GET', '1.1', `HTTP/1.1 200 OK\r\n${closing}Content-Length: 2\r\n\r\nok`, 200],
    ['HEAD', '1.1', `HTTP/1.1 200 OK\r\n${open}Content-Length: 2\r\n\r\n`, 200],
    ['GET', '1.1', `HTTP/1.1 304 Not Modified\r\n${open}\r\n`, 304],
    ['GET', '1.1', `HTTP/1.1 200 OK\r\n${open}Transfer-Encoding: chunked\r\n\r\n2\r\nok\r\n0\r\nX-Checksum: 1\r\n\r\n`, 200],
    ['GET', '1.0', `HTTP/1.1 200 OK\r\n${open}Transfer-Encoding: chunked\r\n\r\n2\r\nok\r\n0\r\n\r\n`, 200],
  ];
  if (target === 'wallet') {
    const stream = `HTTP/1.1 200 OK\r\n${open}Content-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nok\r\n0\r\n\r\n`;
    cases.push(['GET', '1.1', stream, 200], ['GET', '1.0', stream, 200]);
  }
  for (const [method, version, raw, status] of cases) {
    for (const own of [[], ['Connection: close']]) {
      const label = `forward_headers: ${target} answer to ${method} HTTP/${version} ${own.join()} ${JSON.stringify(raw)}`;
      answer = raw;
      const got = await sendRaw(port, method, [PATHS[target], ...own], '', version);
      answer = null;
      if (got.status !== status) fail(`${label}: status ${got.status}`);
      if (/\r\n(x-named|proxy-connection|trailer|upgrade):|timeout=77/i.test(got.text)) {
        fail(`${label}: headers of the upstream's connection must not reach the client: ${got.text}`);
      }
      if (!/\r\nx-kept: 1\r\n/i.test(got.text)) fail(`${label}: end-to-end headers must pass`);
      const connection = own.length > 0 || version === '1.0' ? 'close' : 'keep-alive';
      if (!got.text.toLowerCase().includes(`\r\nconnection: ${connection}\r\n`)) {
        fail(`${label}: Connection must be ${connection}: ${got.text}`);
      }
      if (method === 'GET' && status === 200 && !got.text.includes('ok')) fail(`${label}: body ${got.text}`);
    }
  }
}

// Sends the parts one after the other on one connection, each after the complete
// answer to the part before it, and resolves with the raw answers.
function sendParts(port, parts) {
  return new Promise((resolve, reject) => {
    const answers = [];
    let text = '';
    const socket = net.connect(port, '127.0.0.1', () => socket.write(parts[0]));
    const end = (settle) => {
      clearTimeout(timer);
      socket.destroy();
      settle();
    };
    const lost = (why) => end(() => reject(new Error(`${why} after ${JSON.stringify(answers)} ${JSON.stringify(text)}`)));
    const timer = setTimeout(() => lost('no complete answer'), 5000);
    socket.setEncoding('latin1');
    socket.on('error', (err) => lost(err.message));
    socket.on('end', () => lost('the connection ended'));
    socket.on('data', (chunk) => {
      text += chunk;
      if (!isComplete(text, 'POST')) return;
      answers.push(text);
      text = '';
      if (answers.length === parts.length) {
        end(() => resolve(answers));
        return;
      }
      rawClosed.then(() => {
        answerEarly = null;
        socket.write(parts[answers.length]);
      });
    });
  });
}

// An upstream may answer before the request body arrived completely. The client
// gets that answer, can send the rest of its body and gets the answer to its
// next request on the same connection, whether or not the upstream closes its own.
async function unreadBodyChecks(port, target) {
  const refusal = 'HTTP/1.1 413 Payload Too Large\r\nContent-Length: 2\r\n\r\nno';
  const cases = [
    ['closing upstream', (socket) => socket.end(refusal), 413],
    ['open upstream', (socket) => socket.write(refusal), 413],
  ];
  if (target === 'backend') {
    // The 503 of the wallet path always closes its connection.
    cases.push(['broken answer', (socket) => socket.end('HTTP/1.1 200 OK\r\nContent-Length: 9\r\n\r\nno'), 503]);
  } else {
    const stream = 'HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nok\r\n0\r\n\r\n';
    cases.push(['event stream', (socket) => socket.write(stream), 200]);
  }
  const body = Buffer.alloc(300000, 'x').toString('latin1');
  const next = `GET ${PATHS[target]} HTTP/1.1\r\nHost: front\r\n\r\n`;
  for (const [name, early, status] of cases) {
    // The rest is larger than the buffers of a request once and small once.
    for (const sent of [150000, 299000]) {
      const label = `forward_headers: ${target} ${name} after ${sent} bytes of the request body`;
      const head = `POST ${PATHS[target]} HTTP/1.1\r\nHost: front\r\nContent-Length: ${body.length}\r\n\r\n`;
      const before = seen.length;
      answerEarly = early;
      const [first, second] = await sendParts(port, [head + body.slice(0, sent), body.slice(sent) + next]).catch((err) =>
        fail(`${label}: ${err.message}`),
      );
      if (!first.startsWith(`HTTP/1.1 ${status} `)) fail(`${label}: ${first}`);
      if (!second.startsWith('HTTP/1.1 200 ')) fail(`${label}: the next request got ${second}`);
      if (seen.length !== before + 1) fail(`${label}: the upstream must get the next request once`);
    }
  }
}

// Sends a part of a request body, waits for the end of the answer, sends the
// rest and resolves with the answer once the server closed the connection. The
// client never ends its own side, which would close the connection as well.
function sendAfterEnd(server, port, head, part, rest) {
  return new Promise((resolve, reject) => {
    let text = '';
    let isRestSent = false;
    const settle = (why) => {
      clearTimeout(timer);
      socket.destroy();
      if (why === null) resolve({ text });
      else reject(new Error(`${why} after ${JSON.stringify(text)}`));
    };
    server.once('connection', (accepted) => {
      accepted.once('close', () => settle(isRestSent ? null : 'closed before the rest was sent'));
    });
    const socket = net.connect({ port, host: '127.0.0.1', allowHalfOpen: true }, () => socket.write(head + part));
    const timer = setTimeout(() => settle('the connection stays open'), 5000);
    socket.setEncoding('latin1');
    socket.on('data', (chunk) => (text += chunk));
    socket.on('error', (err) => settle(err.message));
    socket.on('end', () => {
      setTimeout(() => socket.write(rest.slice(0, 1000)), 50);
      setTimeout(() => {
        isRestSent = true;
        socket.write(rest.slice(1000));
      }, 100);
    });
  });
}

async function unreadClosingCheck(server, port, target, version, own, status, body) {
  const label = `forward_headers: ${target} HTTP/${version} ${own.trim()} closing answer ${status}`;
  const head = `POST ${PATHS[target]} HTTP/${version}\r\nHost: front\r\n${own}Content-Length: 300000\r\n\r\n`;
  // The close must come from the rest of the body, not from the rest limit
  // (REST_LIMIT_MS, 2000 ms, src/http/forward-send.ts): the timer of that limit
  // is held far beyond the case, so only the rest can close the connection, and
  // a connection the rest does not close meets the watchdog of sendAfterEnd.
  const setTimer = global.setTimeout;
  let restLimitFired = false;
  global.setTimeout = (run, ms, ...args) => {
    if (ms !== 2000) return setTimer(run, ms, ...args);
    const held = setTimer((...runArgs) => ((restLimitFired = true), run(...runArgs)), 600000, ...args);
    held.unref();
    return held;
  };
  let got;
  try {
    got = await sendAfterEnd(server, port, head, 'x'.repeat(1000), 'x'.repeat(299000)).catch((err) =>
      fail(`${label}: ${err.message}`),
    );
  } finally {
    global.setTimeout = setTimer;
  }
  if (!got.text.startsWith(`HTTP/1.1 ${status} `) || !got.text.includes(body)) fail(`${label}: ${got.text}`);
  if (restLimitFired) fail(`${label}: closed by the rest limit, not after the rest`);
}

// An early answer that closes the connection reaches the client with its end at
// once, whoever asked for the close, and the client can still send the rest of
// its body; the connection closes when the rest arrived.
async function unreadClosingChecks(server, port, target) {
  const refusal = 'HTTP/1.1 413 Payload Too Large\r\nContent-Length: 2\r\n\r\nno';
  const cases = [
    ['1.0', '', (socket) => socket.write(refusal), 413, '\r\n\r\nno'],
    ['1.1', 'Connection: close\r\n', (socket) => socket.write(refusal), 413, '\r\n\r\nno'],
    // Without a length the end of the connection ends the answer.
    ['1.0', 'Connection: keep-alive\r\n', (socket) => socket.end('HTTP/1.1 200 OK\r\n\r\nno'), 200, 'no'],
  ];
  if (target === 'wallet') {
    const broken = 'HTTP/1.1 200 OK\r\nContent-Length: 9\r\n\r\nno';
    cases.push(['1.1', '', (socket) => socket.end(broken), 503, UNAVAILABLE.wallet]);
  }
  for (const [version, own, early, status, body] of cases) {
    answerEarly = early;
    await unreadClosingCheck(server, port, target, version, own, status, body);
    answerEarly = null;
    await rawClosed;
  }
}

// A closing client that never sends the rest holds its connection for a limited
// time only.
async function restLimitCheck(server, port) {
  const accepted = new Promise((resolve) => server.once('connection', resolve));
  const client = net.connect({ port, host: '127.0.0.1', allowHalfOpen: true });
  client.on('error', () => {});
  client.resume();
  client.write(`POST ${PATHS.backend} HTTP/1.0\r\nHost: front\r\nContent-Length: 300000\r\n\r\nx`);
  const ended = new Promise((resolve) => client.once('end', resolve));
  answerEarly = (socket) => socket.write('HTTP/1.1 413 Payload Too Large\r\nContent-Length: 2\r\n\r\nno');
  // The timer of the rest limit (REST_LIMIT_MS, 2000 ms, src/http/forward-send.ts)
  // runs as it is, and the test notes that it fired: a connection that closes
  // before was not held, however slow the run is.
  const setTimer = global.setTimeout;
  let restLimitFired = false;
  global.setTimeout = (run, ms, ...args) =>
    setTimer(ms === 2000 ? (...runArgs) => ((restLimitFired = true), run(...runArgs)) : run, ms, ...args);
  const watchdog = setTimer(() => fail('forward_headers: a closing client without the rest was never cut'), 30000);
  const socket = await accepted;
  const closed = new Promise((resolve) => socket.once('close', () => resolve(restLimitFired)));
  await ended;
  answerEarly = null;
  const isClosedByLimit = await closed;
  clearTimeout(watchdog);
  global.setTimeout = setTimer;
  client.destroy();
  if (!isClosedByLimit) fail('forward_headers: a closing client without the rest must be held for the rest limit of 2000 ms');
}

// Runs `run` while http.request is replaced for the forwarded requests to the
// upstream; the probe of this process is none of them.
async function withRequest(upstreamPort, replacement, run) {
  const original = http.request;
  http.request = function request(opts, ...rest) {
    if (opts.port !== upstreamPort || opts.path === PROBE_PATH) return original.call(this, opts, ...rest);
    return replacement(() => original.call(this, opts, ...rest));
  };
  try {
    return await run();
  } finally {
    http.request = original;
  }
}

function assertUnavailable(got, target, label) {
  if (got.status !== 503 || !got.text.includes(UNAVAILABLE[target])) fail(`forward_contained: ${target} ${label}: ${got.text}`);
}

async function assertServing(port, target, label) {
  const got = await sendRaw(port, 'GET', [PATHS[target]]);
  if (got.status !== 200) fail(`forward_contained: ${target} ${label}: the next request got ${got.status}`);
}

async function containedChecks(port, upstreamPort, target) {
  const unrenderable = (create) => {
    const p = create();
    // Node refuses this header for a request without chunks, when it renders
    // the head on the first write() or end().
    p.setHeader('trailer', 'X-Checksum');
    return p;
  };
  const uncreatable = () => {
    throw new Error('request refused');
  };
  const requests = [
    ['GET', [], ''],
    ['POST', ['Content-Length: 7'], '{"n":1}'],
  ];
  for (const [name, replacement] of [
    ['send', unrenderable],
    ['build', uncreatable],
  ]) {
    for (const [method, framing, body] of requests) {
      const label = `${name} ${method}`;
      const before = seen.length;
      const got = await withRequest(upstreamPort, replacement, () =>
        sendRaw(port, method, [PATHS[target], ...framing], body),
      );
      assertUnavailable(got, target, label);
      if (seen.length !== before) fail(`forward_contained: ${target} ${label}: nothing may reach the upstream`);
      await assertServing(port, target, label);
    }
  }

  // An answer whose status Node refuses to write.
  const types = target === 'wallet' ? ['application/json', 'text/event-stream'] : ['application/json'];
  for (const type of types) {
    errorLines.length = 0;
    answer = `HTTP/1.1 099 Example\r\nContent-Type: ${type}\r\nContent-Length: 2\r\n\r\nok`;
    const got = await sendRaw(port, 'GET', [PATHS[target]]);
    answer = null;
    assertUnavailable(got, target, `answer ${type}`);
    if (!errorLines.some((line) => /^(proxy|wallet) error GET \/v1\/\S+ /.test(line))) {
      fail(`forward_contained: ${target} answer ${type}: must be logged, got ${JSON.stringify(errorLines)}`);
    }
    await assertServing(port, target, `answer ${type}`);
  }
}

// The second attempt of a refused request runs in a timer.
async function retryContainedCheck(port, upstreamPort) {
  let attempts = 0;
  const got = await withRequest(
    upstreamPort,
    () => {
      attempts += 1;
      if (attempts > 1) throw new Error('request refused');
      const p = new http.ClientRequest({ hostname: '127.0.0.1', port: upstreamPort, agent: false });
      p.destroy(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }));
      return p;
    },
    () => sendRaw(port, 'GET', [PATHS.backend]),
  );
  if (attempts !== 2) fail('forward_contained: a refused GET must be sent again, attempts ' + attempts);
  assertUnavailable(got, 'backend', 'second attempt');
  await assertServing(port, 'backend', 'second attempt');
}

// The tunnel passes the upgrade itself and its bytes, and no other header of
// the client's connection.
async function tunnelCheck(port) {
  const connection = 'Connection: keep-alive, Upgrade, X-Named';
  const lines = ['/socket', ...CONNECTION_HEADERS.slice(1, 6), connection, 'Upgrade: websocket', 'Sec-WebSocket-Key: a2V5'];
  let head;
  upstream.once('upgrade', (req, socket, firstBytes) => {
    head = req.headers;
    socket.on('error', () => {});
    // The bytes may arrive together with the head or after it.
    socket.unshift(firstBytes);
    socket.once('data', (chunk) => socket.end(`HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\n${chunk}`));
  });
  const got = await sendRaw(port, 'GET', lines, 'ping');
  if (!got.text.endsWith('ping')) fail('forward_headers: tunnelled bytes ' + got.text);
  if (head.connection !== 'Upgrade' || head.upgrade !== 'websocket') {
    fail('forward_headers: the tunnel must pass the upgrade: ' + JSON.stringify(head));
  }
  if (head['sec-websocket-key'] !== 'a2V5') fail('forward_headers: the tunnel must pass end-to-end headers');
  for (const name of DROPPED.filter((dropped) => dropped !== 'upgrade')) {
    if (head[name] !== undefined) fail(`forward_headers: the tunnel must not pass ${name}`);
  }

  // Without an upgrade listener the upstream answers like any other request; the
  // connection of a client that asked for it closes right after that answer.
  const before = seen.length;
  const declined = await sendRaw(port, 'GET', ['/socket', 'Connection: close, Upgrade', 'Upgrade: websocket']);
  if (declined.status !== 200 || !declined.text.includes('{"ok":true}')) fail('forward_headers: declined upgrade ' + declined.text);
  if (seen[before].headers.connection !== 'close, Upgrade') {
    fail('forward_headers: the tunnel must pass close: ' + JSON.stringify(seen[before].headers));
  }
}

// A BACKEND_URL that is no URL: each request gets the 503, an upgrade is closed.
async function invalidUrlCheck() {
  process.env.BACKEND_URL = ':::';
  const server = await loadServer();
  const port = await listen(server);
  for (const [method, framing, body] of [
    ['GET', [], ''],
    ['POST', ['Content-Length: 7'], '{"n":1}'],
  ]) {
    const got = await sendRaw(port, method, [PATHS.backend, ...framing], body);
    assertUnavailable(got, 'backend', `${method} without a valid BACKEND_URL`);
  }
  const upgrade = await sendRaw(port, 'GET', ['/socket', 'Connection: Upgrade', 'Upgrade: websocket']);
  if (upgrade.text !== '') fail('forward_contained: an upgrade without a valid BACKEND_URL must be closed: ' + upgrade.text);
  await assertServing(port, 'wallet', 'without a valid BACKEND_URL');

  process.env.WALLET_API_URL = ':::';
  await unreadClosingCheck(server, port, 'wallet', '1.1', '', 503, UNAVAILABLE.wallet);
}

async function main() {
  upstream.keepAliveTimeout = 600000;
  const upstreamPort = await listen(upstream);
  process.env.BACKEND_URL = 'http://127.0.0.1:' + upstreamPort;
  process.env.WALLET_API_URL = process.env.BACKEND_URL;
  delete process.env.SQL_HOST;
  const server = await loadServer();
  const port = await listen(server);

  for (const target of Object.keys(PATHS)) {
    await requestHeaderChecks(port, target);
    await answerHeaderChecks(port, target);
    await unreadBodyChecks(port, target);
    await unreadClosingChecks(server, port, target);
    await containedChecks(port, upstreamPort, target);
  }
  await retryContainedCheck(port, upstreamPort);
  await restLimitCheck(server, port);
  await tunnelCheck(port);
  await invalidUrlCheck();

  process.stdout.write('ok forward_headers forward_contained\n');
  process.exit(0);
}

main().catch((err) => fail(err && err.stack ? err.stack : String(err)));
