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
import { isNotRepeated } from './no-repeat-paths';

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
// Node's own connect timeout over several addresses; every other `ERR_` code
// is an error of this process.
const CONNECT_TIMEOUT_CODE = 'ERR_SOCKET_CONNECTION_TIMEOUT';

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
//   have run. It is asked again too, except a request that must not run twice
//   (src/forward/no-repeat-paths.ts, the list of the deployment configuration),
//   which gets the 503 at once and is never sent a second time.
// Such a request takes a new connection from its first attempt and never a
// kept one: a kept connection the backend closed while it was idle fails the
// next request on it without any outage, and that request could not be sent
// again. On a connection of its own it is answered like before, at the cost of
// one connect per request.
// A request waits once it has a retry pending. Only such a request is judged
// under the row of the wait (WAITED_BACKEND of src/request-time/request-time.ts);
// the resend at once on a new connection is no wait.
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
    const opts = {
      hostname: target.hostname,
      port: backendPortFor(target),
      // The target checked by applyCanonicalTarget; the retry resends the same
      // path and headers.
      path: req.url as string,
      method: req.method,
      headers: forwardHeaders(req, target.host),
    };
    const isRetryable = isRetryableForward(req);
    const isRunOnce = isNotRepeated(this.config.noRepeatPaths, req.method, opts.path);
    // A read that must not run twice never goes out on a kept connection, which
    // may be closed already: it could not be sent again after that.
    const isOwnConnection = isRunOnce && isRetryable;
    const route = logRoute(opts.path);
    const now = (): number => this.outage.now();
    const startedAt = now();
    let attempt = 0;
    let isRetry = false;
    let isLastAttempt = false;
    let retryTimer: NodeJS.Timeout | undefined;
    // Set before p.destroy() cuts the upstream request for a client that went
    // away, so the "socket hang up" it then reports is not logged as an error.
    let isClientGone = false;
    let p: http.ClientRequest;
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
    // idle one of the pool: the stale-socket retry, and every attempt of a read
    // that must not run twice.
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
      p = http.request(isNewSocket ? { ...opts, agent: false } : opts, (up) => {
        // Any answer of the backend ends an outage.
        this.outage.answered();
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
        const onConnect = (): void => {
          isConnected = true;
        };
        socket.once('connect', onConnect);
        // An attempt that ends before its connect leaves no listener behind.
        sent.once('close', () => socket.removeListener('connect', onConnect));
      });
      p.on('error', (err: NodeJS.ErrnoException) => {
        // A failed connection of the backend may be the start of an outage. Not
        // one the client cut by leaving, not one that had an answer byte, and
        // not a kept connection that closed while it was idle, which a backend
        // that is up does too.
        const isBackendAway = !isClientGone && !sent.reusedSocket && answerBytes() === 0 && isConnectionFailure(err);
        if (isBackendAway) this.outage.failed(answersWhenSent);
        // A request that must not run twice may have run once its connection
        // was made, so it is never sent again then.
        const isHeldBack = isRunOnce && isConnected;
        // Only a bodyless GET/HEAD/OPTIONS is ever sent a second time, and only
        // while no byte of an answer came back, the client is still there and
        // nothing was written to it.
        const isAskedAgain = isRetryable && !isHeldBack && answerBytes() === 0 && !isClientGone && canWrite(res);
        // A keep-alive connection the upstream side closed while it was idle
        // fails the next request on it before any answer ("socket hang up",
        // ECONNRESET): a request without a body is sent once more, at once,
        // on a new connection.
        if (sent.reusedSocket && !isRetry && isAskedAgain) {
          console.warn('proxy warn: reused connection closed, sent again', req.method, route, err.message);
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
          retryTimer = setTimeout(() => sendAgain(isOwnConnection), waitMs);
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
    let first: http.ClientRequest;
    try {
      first = forward(isOwnConnection);
    } catch (err) {
      failed(err);
      return;
    }
    res.on('finish', () => p.destroy());
    res.on('close', () => {
      // A response closed before it ended: the client went away.
      if (!res.writableEnded) isClientGone = true;
      clearTimeout(retryTimer);
      endWait();
      p.destroy();
    });
    // An aborted request also closes its response; the flag is set here too so
    // the result does not depend on the order of the two events.
    req.on('aborted', () => {
      isClientGone = true;
      clearTimeout(retryTimer);
      endWait();
      p.destroy();
    });
    req.pipe(first);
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
