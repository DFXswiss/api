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

const BACKEND_RETRY_FIRST_DELAY_MS = 100;
const BACKEND_RETRY_MAX_DELAY_MS = 1000;
const RETRYABLE_METHODS = ['GET', 'HEAD', 'OPTIONS'];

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
@Injectable()
export class BackendForwardService {
  constructor(@Inject(FRONT_API_CONFIG) private readonly config: FrontApiConfig) {}

  proxy(req: http.IncomingMessage, res: http.ServerResponse): void {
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
    const route = logRoute(opts.path);
    const startedAt = Date.now();
    let attempt = 0;
    let isRetry = false;
    let isLastAttempt = false;
    let retryTimer: NodeJS.Timeout | undefined;
    // Set before p.destroy() cuts the upstream request for a client that went
    // away, so the "socket hang up" it then reports is not logged as an error.
    let isClientGone = false;
    let p: http.ClientRequest;
    const failed = (err: unknown): void => {
      console.error('proxy error', req.method, route, (err as Error).message);
      endFailedForward(res, () => answerBackendUnavailable(res));
    };
    // isNewSocket: the stale-socket retry takes a new connection (agent: false),
    // never another idle one of the pool.
    const forward = (isNewSocket = false): http.ClientRequest => {
      p = http.request(isNewSocket ? { ...opts, agent: false } : opts, (up) => {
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
      p.on('error', (err: NodeJS.ErrnoException) => {
        // A keep-alive connection the upstream side closed while it was idle
        // fails the next request on it before any answer ("socket hang up",
        // ECONNRESET): a request without a body is sent once more, at once,
        // on a new connection.
        if (sent.reusedSocket && !isRetry && isRetryable && !isClientGone && canWrite(res)) {
          console.warn('proxy warn: reused connection closed, sent again', req.method, route, err.message);
          isRetry = true;
          sendAgain(true);
          return;
        }
        // ECONNREFUSED means no byte reached the backend, so a bodyless
        // GET/HEAD/OPTIONS is sent again while the backend restarts.
        // The attempt at the end of the window is the last one, also when its
        // timer fires a moment early.
        const remainingMs = this.config.backendRetryWindowMs - (Date.now() - startedAt);
        if (isRetryable && err.code === 'ECONNREFUSED' && canWrite(res) && remainingMs > 0 && !isLastAttempt) {
          const waitMs = Math.min(retryDelayMs(attempt), remainingMs);
          isLastAttempt = waitMs === remainingMs;
          retryTimer = setTimeout(() => sendAgain(false), waitMs);
          retryTimer.unref();
          attempt += 1;
          isRetry = true;
          return;
        }
        const detail = `reused=${sent.reusedSocket} retry=${isRetry} after=${Date.now() - startedAt}ms`;
        if (!isClientGone) console.error('proxy error', req.method, route, detail, err.message);
        if (!canWrite(res)) return;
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
      first = forward();
    } catch (err) {
      failed(err);
      return;
    }
    res.on('finish', () => p.destroy());
    res.on('close', () => {
      // A response closed before it ended: the client went away.
      if (!res.writableEnded) isClientGone = true;
      clearTimeout(retryTimer);
      p.destroy();
    });
    // An aborted request also closes its response; the flag is set here too so
    // the result does not depend on the order of the two events.
    req.on('aborted', () => {
      isClientGone = true;
      clearTimeout(retryTimer);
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
