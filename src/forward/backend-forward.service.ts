import { Inject, Injectable } from '@nestjs/common';
import * as http from 'http';
import * as net from 'net';
import { Duplex } from 'stream';
import { URL } from 'url';
import { FRONT_API_CONFIG } from '../config/boot.module';
import { backendPortFor, FrontApiConfig } from '../config/config';
import { connectionOptions } from '../http/connection-headers';
import { containSend, discardRestAfterAnswer } from '../http/forward-send';
import { forwardHeaders } from '../http/request-target';
import { answerHeaders, canWrite, endFailedForward, onUpstreamBreak } from '../http/response';
import { BackendOutageService } from './backend-outage.service';
import { isSentLikeListed } from './repeatable-paths';

const BACKEND_RETRY_FIRST_DELAY_MS = 100;
const BACKEND_RETRY_MAX_DELAY_MS = 1000;
const RETRYABLE_METHODS = ['GET', 'HEAD', 'OPTIONS'];
// How many forwarded requests may wait for the backend at the same time. A
// waiting request holds its client connection and one timer and makes at most
// one attempt per second, so 100 of them are at most 100 connection attempts
// per second against a backend that is down, and at most 100 bodyless reads
// within one second for the backend that is back. A request beyond the bound
// gets the 503 at once.
export const BACKEND_RETRY_MAX_WAITING = 100;
// How long an attempt of a GET, HEAD or OPTIONS without a body may take to make
// its connection to the backend (the name lookup and the connect; rule of
// 2027-01-02). When the first packet of a new connection is lost, the operating
// system sends it again only 1 s later, and then 3, 7 and 15 s after the first
// one, so an attempt whose connect stalls would hold a read for seconds
// although the backend is up. Such an attempt is given up after this bound and sent at once on another
// new connection.
// The bound is one constant, with no environment value and no switch. Its
// derivation, measured on 2027-01-02 in a test VM with one core, on Node
// 24.24.0, against a local listener:
// - 5000 connects one after the other: median 0.02 ms, 99th percentile 0.2 ms,
//   the slowest 4.2 ms;
// - 300 connects while the process itself was busy for 20 of every 25 ms: the
//   slowest 23 ms;
// - a connect whose first packet the listener dropped (its backlog was full):
//   1027 to 1039 ms in three rounds, and 1063 ms for those of 100 connects at
//   the same time that met a full backlog (the others: median 1.4 ms).
// So a connect that is made takes milliseconds, and one that lost its first
// packet takes a second or more; nothing was measured in between. 200 ms is
// about 50 times the slowest connect that was made, 9 times the slowest one of
// a busy process, and a fifth of the second the operating system waits. It also
// leaves room under the default maximum of a forwarded request: the
// BACKEND_CONNECT_ATTEMPTS bounds of a request that does not wait are 400 ms of
// the 500 ms of the row `ANY /*` (docs/response-time-rule.md, item 3). Over a
// network a connect takes one round trip more than here, which is not measured
// here; a connect slower than the bound costs one more connect, never a request
// that ran twice.
// It holds for the connect only. A connection that was made is never cut by
// it, however long the answer takes: the forward path has no deadline.
export const BACKEND_CONNECT_BOUND_MS = 200;
// A name with several addresses: Node tries them one after the other and
// waits 250 ms for each by default, which is more than the bound. An attempt
// with a bound waits half the bound for an address instead, so a second
// address is still tried before the attempt is given up. A name with one
// address, or an address itself, is not concerned.
export const BACKEND_CONNECT_ADDRESS_MS = BACKEND_CONNECT_BOUND_MS / 2;
// How many attempts in a row may be given up at their connect before the
// request waits for the backend like after every other failed connection: the
// first one and one more, sent at once. One lost first packet is chance. Two in
// a row on two connections are a backend that cannot be reached, which is what
// the wait during an outage is for. A third attempt at once would also take
// the request past the default maximum before it is answered.
export const BACKEND_CONNECT_ATTEMPTS = 2;
// The code of the error that gives up an attempt at its connect. It counts as
// a failure of the connection (isConnectionFailure).
export const CONNECT_BOUND_CODE = 'ECONNECTBOUND';
// Node's own connect timeout over several addresses; every other `ERR_` code
// is an error of this process.
const CONNECT_TIMEOUT_CODE = 'ERR_SOCKET_CONNECTION_TIMEOUT';

// How long a kept connection to the backend may stay idle before this process
// drops it. A Node.js HTTP server keeps an idle connection for 5 s by default
// (`server.keepAliveTimeout`, Node.js documentation), and the default pool of
// Node.js drops an idle connection after the same 5 s. Without a hint in the
// answer both sides would close at the same moment, and a request could be
// written on a connection the other side is just closing: it fails before any
// answer although nothing is wrong. Half of that default leaves 2.5 s between
// the last moment this process writes on a kept connection and the moment such
// a server closes it. Where an answer names a time (`Keep-Alive: timeout=N`),
// Node.js drops the connection one second before it when that is earlier.
// No environment value and no switch.
export const BACKEND_KEPT_IDLE_MS = 2500;
// The pool of the kept connections to the backend, of this forward alone.
// `timeout` is the idle time of a socket. Node.js destroys only a socket that
// is free in the pool when it runs out; on a connection in use it ends
// nothing, so an answer takes as long as it takes.
export const backendAgent = new http.Agent({ keepAlive: true, scheduling: 'lifo', timeout: BACKEND_KEPT_IDLE_MS });

function connectBoundError(): NodeJS.ErrnoException {
  return Object.assign(new Error(`connect not made within ${BACKEND_CONNECT_BOUND_MS}ms`), { code: CONNECT_BOUND_CODE });
}

// Whether the connection to the backend itself failed: it was refused, reset,
// timed out, its host or network cannot be reached, or its name does not
// resolve. No connection failure: a request Node could not build or send
// (`ERR_`, or no code at all) and bytes of the backend that are no answer
// (`HPE_`).
export function isConnectionFailure(err: NodeJS.ErrnoException): boolean {
  const code = err.code ?? '';
  if (code === CONNECT_TIMEOUT_CODE) return true;
  return code !== '' && !code.startsWith('ERR_') && !code.startsWith('HPE_');
}

export function hasRequestBody(req: http.IncomingMessage): boolean {
  if (req.headers['transfer-encoding'] !== undefined) return true;
  const length = req.headers['content-length'];
  return length !== undefined && length !== '0';
}

export function isRetryableForward(req: http.IncomingMessage): boolean {
  return RETRYABLE_METHODS.includes(req.method as string) && !hasRequestBody(req);
}

// What the forward knows about an attempt that failed.
export interface FailedAttempt {
  // A GET, HEAD or OPTIONS without a body (isRetryableForward).
  isBodylessRead: boolean;
  // The connection of the attempt was made: its socket connected, or it was a
  // kept connection that is used again.
  isConnectionMade: boolean;
  // The request is sent again like a listed read: a GET or HEAD whose path is
  // on the list of the reads that may be repeated, or an OPTIONS
  // (isSentLikeListed).
  isRepeatable: boolean;
  // A byte of an answer came back on the attempt.
  hasAnswerByte: boolean;
  // The client is still there and nothing was written to it.
  isClientWaiting: boolean;
}

// The one rule for sending a request a second time: every place of the forward
// that sends an attempt again asks it, and nothing else decides.
// Never: a request with a body, a request that has an answer byte, a request
// whose client went away or was answered.
// A connection that was never made gave the backend nothing: the request may
// be sent again, whatever its path.
// A connection that was made may have carried the request to the backend: it
// is sent again only when it is sent like a listed read (a GET or HEAD whose
// path is on the list, or an OPTIONS), also when the connection was a kept one
// that is used again.
export function maySendAgain(attempt: FailedAttempt): boolean {
  if (!attempt.isBodylessRead || attempt.hasAnswerByte || !attempt.isClientWaiting) return false;
  return !attempt.isConnectionMade || attempt.isRepeatable;
}

// The first two path segments of a forwarded request, for its log line: they
// tell the upstream area apart and carry no id or secret of the path.
export function logRoute(path: string): string {
  return path.split('?')[0].split('/').slice(0, 3).join('/');
}

// Wait before retry number `attempt` + 1: 100, 200, 400, 800 ms, then 1000 ms.
export function retryDelayMs(attempt: number): number {
  return Math.min(BACKEND_RETRY_MAX_DELAY_MS, BACKEND_RETRY_FIRST_DELAY_MS * 2 ** attempt);
}

export function answerBackendUnavailable(res: http.ServerResponse): void {
  res.writeHead(503, {
    'content-type': 'application/json',
    'retry-after': '30',
    'access-control-allow-origin': '*',
  });
  res.end(JSON.stringify({ statusCode: 503, message: 'backend-api unavailable', retryAfter: 30 }));
}

// Forwarding of every unlisted request to BACKEND_URL. The raw request is
// piped unchanged (no body parsing; headers from forwardHeaders), the upstream
// answer is passed back with the headers of answerHeaders. An exception while
// one request is built, sent or answered ends that request only. No response
// budget applies here.
// A GET, HEAD or OPTIONS without a body that gets no first answer byte because
// the connection to the backend fails is asked again, with a growing pause,
// until the backend answers or the window of backendRetryWindowMs ends. The
// window is counted from the start of the outage, not from the arrival of the
// request (src/forward/backend-outage.service.ts). An answer of the backend,
// also a 5xx, a request with a body and an answer that began are never asked
// again, and a client that goes away ends the wait.
// Two failures are told apart by whether the socket of the attempt ever
// connected (its `connect` event, or a kept connection that is used again),
// not by the error code:
// - The connect failed, so no connection was made and the backend got nothing:
//   every bodyless GET, HEAD and OPTIONS is asked again.
// - The connection was made and closed without an answer byte: the request may
//   have run. A GET or HEAD is asked again only when its path is on the list of
//   the reads that may be repeated (src/forward/repeatable-paths.ts, the list
//   of the deployment configuration). Every other GET or HEAD gets the 503 at
//   once and is not sent again; without the list none is sent again. An
//   OPTIONS without a body is sent again like a listed read, whatever the list
//   holds; an OPTIONS with a body is a request with a body.
// One function decides every resend, maySendAgain.
// Every read takes a kept connection when there is one, listed or not. A kept
// connection the backend closed while it was idle fails the next request on it
// before any answer. That connection was made, and this process cannot tell
// whether it closed before or after it took the request: a read of the list
// and an OPTIONS are sent once more, at once, on a new connection, and every
// other read gets the 503. So that no client meets that case while the backend is up, this process
// drops an idle kept connection itself after BACKEND_KEPT_IDLE_MS, before a
// server closes it. What is left is a request on its way at the moment the
// backend stops.
// An attempt of a bodyless GET, HEAD or OPTIONS whose connection is not made
// within BACKEND_CONNECT_BOUND_MS is given up: its socket is destroyed, so a
// connect that comes late is never used, and the request is sent at once on
// another new connection. No connection was made and Node writes a request only
// once its socket is connected, so the backend got nothing: this is safe for
// every such request, also for one that is not on the list. After
// BACKEND_CONNECT_ATTEMPTS attempts given up in a row the request waits like
// after every other failed connect, and a request that waits already follows
// the backoff alone. The bound holds while the socket connects and for nothing
// else: its timer is cleared when the connection is made, when the attempt ends
// and when the client goes away.
// A request with a body keeps the connect of the operating system. Its body is
// piped into the first attempt as it arrives, so after a given-up connect a
// second attempt could be sent only if no byte of the body had been taken from
// the client yet, which the pipe does not show. It is never sent a second time,
// as before.
// A request waits once it has a retry pending or is held. Only such a request
// is judged under the row of the wait (WAITED_BACKEND of
// src/request-time/request-time.ts); the resend at once on a new connection,
// after a kept connection that closed or a connect that was given up, is no
// wait.
// While the backend is known to be away (src/forward/backend-outage.service.ts)
// a GET, HEAD or OPTIONS without a body is held before its first attempt,
// listed or not, instead of asking the backend again by itself: it takes a
// place among the waiting requests (BACKEND_RETRY_MAX_WAITING; without a free
// place it gets the 503 at once and is not sent) and is sent once, in the order
// of arrival, when the backend answers again. What happens to it then is
// decided as for every other attempt, by maySendAgain; it is never held a
// second time. It is held for what is left of the window at most: when the
// window ends first it gets the 503 and was never sent (`not-sent` in its
// line), and a client that leaves gives its place back and leaves no timer.
// A read that arrives after the window is not held and makes its one attempt,
// as before. A request with a body is never held; whether a request has one is
// read from its headers.
@Injectable()
export class BackendForwardService {
  // The requests that wait for the backend now (BACKEND_RETRY_MAX_WAITING).
  waiting = 0;

  constructor(
    @Inject(FRONT_API_CONFIG) private readonly config: FrontApiConfig,
    private readonly outage: BackendOutageService,
  ) {}

  // onWait: called once, when the request begins to wait for the backend, so
  // the caller can judge its time under the row of the wait.
  proxy(req: http.IncomingMessage, res: http.ServerResponse, onWait?: () => void): void {
    if (!canWrite(res)) return;
    discardRestAfterAnswer(req, res);
    let target: URL;
    try {
      target = new URL(this.config.backendUrl);
    } catch {
      answerBackendUnavailable(res);
      return;
    }
    const isRetryable = isRetryableForward(req);
    const opts = {
      hostname: target.hostname,
      port: backendPortFor(target),
      // The target checked by applyCanonicalTarget; the retry resends the same
      // path and headers.
      path: req.url as string,
      method: req.method,
      headers: forwardHeaders(req, target.host),
      // The pool whose idle connections are dropped before a server closes them.
      agent: backendAgent,
      // An attempt with a bound on its connect tries a second address of the
      // backend's name within that bound (BACKEND_CONNECT_ADDRESS_MS).
      ...(isRetryable ? { autoSelectFamilyAttemptTimeout: BACKEND_CONNECT_ADDRESS_MS } : {}),
    };
    // Whether the read may be sent again after its connection was made.
    const isRepeatable = isSentLikeListed(this.config.repeatablePaths, req.method, opts.path);
    const route = logRoute(opts.path);
    const now = (): number => this.outage.now();
    const startedAt = now();
    let attempt = 0;
    let isRetry = false;
    let isLastAttempt = false;
    let retryTimer: NodeJS.Timeout | undefined;
    // The bound on the connect of the attempt on its way, and how many attempts
    // in a row were given up at it.
    let connectTimer: NodeJS.Timeout | undefined;
    let connectsGivenUp = 0;
    // Set before p.destroy() cuts the upstream request for a client that went
    // away, so the "socket hang up" it then reports is not logged as an error.
    let isClientGone = false;
    // The attempt on its way or, for a read that is held, its place among the
    // held ones: destroying it ends the one or the other.
    let p: http.ClientRequest | { isHeld: true; destroy(): void };
    // The next attempt is the first one of a read that was held and sent among
    // the first ones after the backend answered again.
    let isCanary = false;
    // A request waits from its first pending retry until it is answered, fails
    // for good or its client goes away.
    let isWaiting = false;
    let waitStartedAt = 0;
    const canWait = (): boolean => {
      if (isWaiting) return true;
      if (this.waiting >= BACKEND_RETRY_MAX_WAITING) {
        console.warn('proxy warn: too many requests wait for the backend, not sent again', req.method, route);
        return false;
      }
      isWaiting = true;
      waitStartedAt = now();
      this.waiting += 1;
      onWait?.();
      return true;
    };
    // Every wait is logged once, when it ends, with the time it took.
    const endWait = (): void => {
      if (!isWaiting) return;
      isWaiting = false;
      this.waiting -= 1;
      console.warn('proxy warn: waited for the backend', req.method, route, `${Math.round(now() - waitStartedAt)}ms`);
    };
    const failed = (err: unknown): void => {
      endWait();
      console.error('proxy error', req.method, route, (err as Error).message);
      endFailedForward(res, () => answerBackendUnavailable(res));
    };
    // isNewSocket: the attempt takes a new connection (agent: false), never an
    // idle one of the pool: the resend after a kept connection that closed and
    // the resend after a connect that was given up.
    const forward = (isNewSocket: boolean): http.ClientRequest => {
      // The bytes the backend sent on this attempt's connection since the
      // attempt got it: a reused connection has read those of earlier answers.
      let answerBytes = (): number => 0;
      // Whether this attempt's connection was ever made: a kept connection that
      // is used again was, a new one is once its socket connects. An attempt
      // that fails before it has a socket made none.
      let isConnected = false;
      // The answers the backend had given when this attempt was sent: its
      // failure starts an outage only if none came since.
      const answersWhenSent = this.outage.answers;
      const isCanaryAttempt = isCanary;
      isCanary = false;
      p = http.request(isNewSocket ? { ...opts, agent: false } : opts, (up) => {
        // Any answer of the backend ends an outage; while the backend is known
        // to be away, only an answer below 500 does.
        this.outage.answered(up.statusCode as number);
        endWait();
        const chunks: Buffer[] = [];
        up.on('data', (c: Buffer) => chunks.push(c));
        up.on('end', () => {
          if (!canWrite(res)) return;
          const body = Buffer.concat(chunks);
          try {
            res.writeHead(up.statusCode as number, answerHeaders(up));
            res.end(body);
          } catch (err) {
            failed(err);
          }
        });
        onUpstreamBreak(up, res, () => {
          console.error('proxy error', req.method, route, 'upstream closed before the end of its answer');
          answerBackendUnavailable(res);
        });
      });
      containSend(p);
      const sent = p;
      p.on('socket', (socket) => {
        const readBefore = socket.bytesRead;
        answerBytes = () => socket.bytesRead - readBefore;
        isConnected = !socket.connecting;
        // A kept connection is connected already: a listener for its connect
        // would never run and would stay on it, one more with every request.
        if (isConnected) return;
        // A bodyless read whose connection is not made within the bound is
        // given up: the destroyed socket never connects, and nothing was
        // written on it. A request with a body gets no bound.
        const giveUpConnect = (): void => {
          sent.destroy(connectBoundError());
        };
        const boundTimer = isRetryable ? setTimeout(giveUpConnect, BACKEND_CONNECT_BOUND_MS) : undefined;
        boundTimer?.unref();
        connectTimer = boundTimer;
        const onConnect = (): void => {
          isConnected = true;
          // A connection that was made is never cut by the bound.
          clearTimeout(boundTimer);
        };
        socket.once('connect', onConnect);
        // An attempt that ends before its connect leaves no listener and no
        // timer behind.
        sent.once('close', () => socket.removeListener('connect', onConnect));
        sent.once('close', () => clearTimeout(boundTimer));
      });
      p.on('error', (err: NodeJS.ErrnoException) => {
        // A failed connection of the backend may be the start of an outage. Not
        // one the client cut by leaving, not one that had an answer byte, and
        // not a kept connection that closed while it was idle, which a backend
        // that is up does too.
        const isBackendAway = !isClientGone && !sent.reusedSocket && answerBytes() === 0 && isConnectionFailure(err);
        if (isBackendAway) this.outage.failed(answersWhenSent, isCanaryAttempt);
        // Whether the request may be sent a second time at all: the one rule
        // every resend below asks (maySendAgain).
        const isAskedAgain = maySendAgain({
          isBodylessRead: isRetryable,
          isConnectionMade: isConnected,
          isRepeatable,
          hasAnswerByte: answerBytes() !== 0,
          isClientWaiting: !isClientGone && canWrite(res),
        });
        // For the log: a bodyless read that stays unsent because its connection
        // was made and its path is not on the list.
        const isHeldBack = isRetryable && isConnected && !isRepeatable;
        // A keep-alive connection the upstream side closed while it was idle
        // fails the next request on it before any answer ("socket hang up",
        // ECONNRESET). A read of the list is sent once more, at once, on a new
        // connection. Every other request gets the 503: a kept connection was
        // made, so the request may have reached the backend.
        if (sent.reusedSocket && !isRetry && isAskedAgain) {
          console.warn('proxy warn: reused connection closed, sent again', req.method, route, err.message);
          isRetry = true;
          sendAgain(true);
          return;
        }
        // An attempt that was given up at its connect made no connection, so
        // the backend got nothing: the request is sent again at once on another
        // new connection, also one that is not on the list. Not a request that
        // waits already, and not after BACKEND_CONNECT_ATTEMPTS such attempts
        // in a row: then it waits like after every other failed connect.
        if (err.code === CONNECT_BOUND_CODE) connectsGivenUp += 1;
        if (err.code === CONNECT_BOUND_CODE && isAskedAgain && !isWaiting && connectsGivenUp < BACKEND_CONNECT_ATTEMPTS) {
          console.warn('proxy warn: connect not made in time, sent again on a new connection', req.method, route, `${BACKEND_CONNECT_BOUND_MS}ms`);
          isRetry = true;
          sendAgain(true);
          return;
        }
        // A connection that failed before a first answer byte gave the client
        // nothing, so the request is sent again while the backend restarts,
        // whatever the failure of the connection is.
        // The window is counted from the start of the outage: a request that
        // arrives later waits only for what is left of it, and after it the
        // request gets the 503 after this one attempt.
        // The attempt at the end of the window is the last one, also when its
        // timer fires a moment early.
        const remainingMs = this.outage.remainingMs(startedAt, this.config.backendRetryWindowMs);
        if (isAskedAgain && isConnectionFailure(err) && remainingMs > 0 && !isLastAttempt && canWait()) {
          const waitMs = Math.min(retryDelayMs(attempt), remainingMs);
          isLastAttempt = waitMs === remainingMs;
          retryTimer = setTimeout(() => sendAgain(false), waitMs);
          retryTimer.unref();
          attempt += 1;
          isRetry = true;
          return;
        }
        endWait();
        const held = isHeldBack ? ' not-repeated' : '';
        const detail = `reused=${sent.reusedSocket} retry=${isRetry} after=${Math.round(now() - startedAt)}ms${held}`;
        if (!isClientGone) console.error('proxy error', req.method, route, detail, err.message);
        // Nothing is written to a client that went away.
        if (isClientGone || !canWrite(res)) return;
        answerBackendUnavailable(res);
      });
      return p;
    };
    const sendAgain = (isNewSocket: boolean): void => {
      try {
        forward(isNewSocket).end();
      } catch (err) {
        failed(err);
      }
    };
    // The first attempt: at once, or for a read that was held when its turn
    // comes. False when it could not be sent; the request is answered then.
    const sendFirst = (): boolean => {
      let first: http.ClientRequest;
      try {
        first = forward(false);
      } catch (err) {
        failed(err);
        return false;
      }
      req.pipe(first);
      return true;
    };
    // A read that is not sent: the 503 of a backend that is away, and a line
    // that says so.
    const notSent = (): void => {
      endWait();
      console.error('proxy error', req.method, route, `reused=false retry=false after=${Math.round(now() - startedAt)}ms not-sent`, 'backend away');
      answerBackendUnavailable(res);
    };
    // While the backend is known to be away, a bodyless read is held instead
    // of sent, for what is left of the window; every other request is sent at
    // once. False when the request was answered and nothing is on its way.
    const start = (): boolean => {
      const remainingMs = this.outage.remainingMs(startedAt, this.config.backendRetryWindowMs);
      // A request with a body is never held, and after the window a read makes
      // its one attempt, as before.
      if (!isRetryable || !this.outage.isAway || remainingMs <= 0) return sendFirst();
      // No place to wait: the 503 at once, and the read is not sent.
      if (!canWait()) {
        notSent();
        return false;
      }
      let holdTimer: NodeJS.Timeout | undefined = undefined;
      const place = this.outage.hold((isFirstSent) => {
        clearTimeout(holdTimer);
        isCanary = isFirstSent;
        sendFirst();
      });
      // The window ends while the read is held: it is never sent.
      const endHold = (): void => {
        this.outage.leave(place);
        notSent();
      };
      holdTimer = setTimeout(endHold, remainingMs);
      holdTimer.unref();
      p = {
        isHeld: true,
        destroy: () => {
          clearTimeout(holdTimer);
          this.outage.leave(place);
        },
      };
      return true;
    };
    if (!start()) return;
    res.on('finish', () => p.destroy());
    res.on('close', () => {
      // A response closed before it ended: the client went away.
      if (!res.writableEnded) isClientGone = true;
      clearTimeout(retryTimer);
      clearTimeout(connectTimer);
      endWait();
      p.destroy();
    });
    // An aborted request also closes its response; the flag is set here too so
    // the result does not depend on the order of the two events.
    req.on('aborted', () => {
      isClientGone = true;
      clearTimeout(retryTimer);
      clearTimeout(connectTimer);
      endWait();
      p.destroy();
    });
  }

  // WebSocket and other upgrades of unlisted paths are tunnelled to
  // BACKEND_URL as raw TCP.
  tunnel(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    let target: URL;
    try {
      target = new URL(this.config.backendUrl);
    } catch {
      socket.destroy();
      return;
    }
    const port = backendPortFor(target);
    const up = net.connect(port, target.hostname, () => {
      if (socket.destroyed) {
        up.destroy();
        return;
      }
      const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
      const headers = forwardHeaders(req, target.host);
      // The tunnel is one connection end to end, so the upgrade itself passes,
      // and so does the client's wish to close it after an answer.
      const isClosing = connectionOptions(req.headers.connection).includes('close');
      headers.connection = isClosing ? 'close, Upgrade' : 'Upgrade';
      headers.upgrade = req.headers.upgrade;
      for (const [k, v] of Object.entries(headers)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) {
          for (const item of v) lines.push(`${k}: ${item}`);
        } else {
          lines.push(`${k}: ${v}`);
        }
      }
      up.write(lines.join('\r\n') + '\r\n\r\n');
      if (head && head.length) up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    up.on('error', () => socket.destroy());
    socket.on('error', () => up.destroy());
    socket.once('close', () => up.destroy());
    up.once('close', () => socket.destroy());
  }
}
