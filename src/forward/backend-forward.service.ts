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
import { isConnectionFailure, isRetryableForward, logRoute, RETRY_MAX_WAITING, retryDelayMs, UpstreamWait } from './upstream-wait';

// The wait itself is shared with the forward to WALLET_API_URL and stands in
// src/forward/upstream-wait.ts; what this file still offers of it keeps its
// name here.
export { isConnectionFailure, retryDelayMs };
// How many forwarded requests may wait for the backend at the same time: the
// bound of every upstream (RETRY_MAX_WAITING).
export const BACKEND_RETRY_MAX_WAITING = RETRY_MAX_WAITING;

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
// The window, the backoff, the bound on the waiting requests, the start of an
// outage and whether a connection was made are the wait every upstream has
// (src/forward/upstream-wait.ts); this file decides which request is sent
// again and how it is answered.
@Injectable()
export class BackendForwardService {
  private readonly wait: UpstreamWait;

  constructor(
    @Inject(FRONT_API_CONFIG) private readonly config: FrontApiConfig,
    outage: BackendOutageService,
  ) {
    this.wait = new UpstreamWait(outage, 'proxy', 'the backend');
  }

  // The requests that wait for the backend now (BACKEND_RETRY_MAX_WAITING).
  get waiting(): number {
    return this.wait.waiting;
  }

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
    // The wait of this request: it waits from its first pending retry until it
    // is answered, fails for good or its client goes away.
    const wait = this.wait.request(req.method, route, onWait);
    let isRetry = false;
    let retryTimer: NodeJS.Timeout | undefined;
    // Set before p.destroy() cuts the upstream request for a client that went
    // away, so the "socket hang up" it then reports is not logged as an error.
    let isClientGone = false;
    let p: http.ClientRequest;
    // Every wait is logged once, when it ends, with the time it took.
    const endWait = (): void => wait.end();
    const failed = (err: unknown): void => {
      endWait();
      console.error('proxy error', req.method, route, (err as Error).message);
      endFailedForward(res, () => answerBackendUnavailable(res));
    };
    // isNewSocket: the attempt takes a new connection (agent: false), never an
    // idle one of the pool: the stale-socket retry, and every attempt of a read
    // that must not run twice.
    const forward = (isNewSocket: boolean): http.ClientRequest => {
      p = http.request(isNewSocket ? { ...opts, agent: false } : opts, (up) => {
        // Any answer of the backend ends an outage, and the wait.
        wait.answered();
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
      // Whether the connection of this attempt was made, and what it read.
      const attempt = wait.follow(sent);
      p.on('error', (err: NodeJS.ErrnoException) => {
        // A failed connection of the backend may be the start of an outage.
        attempt.failed(err, isClientGone);
        // A request that must not run twice may have run once its connection
        // was made, so it is never sent again then.
        const isHeldBack = isRunOnce && attempt.isConnected();
        // Only a bodyless GET/HEAD/OPTIONS is ever sent a second time, and only
        // while no byte of an answer came back, the client is still there and
        // nothing was written to it.
        const isAskedAgain = isRetryable && !isHeldBack && attempt.answerBytes() === 0 && !isClientGone && canWrite(res);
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
        // whatever the failure of the connection is, for what is left of the
        // window and only while a place to wait is free.
        const waitMs = isAskedAgain && isConnectionFailure(err) ? wait.nextDelayMs(this.config.backendRetryWindowMs) : null;
        if (waitMs !== null) {
          retryTimer = setTimeout(() => sendAgain(isOwnConnection), waitMs);
          retryTimer.unref();
          isRetry = true;
          return;
        }
        endWait();
        const held = isHeldBack ? ' not-repeated' : '';
        const detail = `reused=${sent.reusedSocket} retry=${isRetry} after=${wait.ageMs()}ms${held}`;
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
