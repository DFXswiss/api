import { Inject, Injectable } from '@nestjs/common';
import * as http from 'http';
import { URL } from 'url';
import { FRONT_API_CONFIG } from '../config/boot.module';
import { backendPortFor, FrontApiConfig } from '../config/config';
import { WalletOutageService } from '../forward/backend-outage.service';
import { isConnectionFailure, isRetryableForward, logRoute, UpstreamWait } from '../forward/upstream-wait';
import { containSend, discardRestAfterAnswer } from '../http/forward-send';
import { forwardHeaders } from '../http/request-target';
import { answerHeaders, canWrite, endFailedForward, onUpstreamBreak, sendJson } from '../http/response';
import { requestPath } from '../listed-route/allowlist';
import { markEventStream } from '../request-time/request-time';

// Case-insensitive because upstream route matching is case-insensitive; the
// forwarded path keeps its case. `url` is the target checked by
// applyCanonicalTarget.
export function isWalletPath(url: string): boolean {
  const path = requestPath(url).toLowerCase();
  return path === '/v1/wallet' || path.startsWith('/v1/wallet/');
}

export function isEventStream(headers: http.IncomingHttpHeaders): boolean {
  const type = String(headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  return type === 'text/event-stream';
}

// A text/event-stream answer waits for events by its nature: its head and every
// event go to the client at once instead of after the end of the stream. Each
// stream is logged with its duration when it closes; that duration is no answer
// time (docs/response-time-rule.md, item 4).
export function streamWallet(req: http.IncomingMessage, res: http.ServerResponse, up: http.IncomingMessage): void {
  const started = Date.now();
  const headers = answerHeaders(up);
  delete headers['content-length'];
  res.writeHead(up.statusCode as number, headers);
  markEventStream(res);
  res.flushHeaders();
  up.pipe(res);
  // An upstream that breaks off its stream must not leave the client waiting.
  up.on('close', () => {
    if (!up.complete) res.destroy();
  });
  res.on('close', () => {
    console.error('wallet stream', req.method, requestPath(req.url as string), Date.now() - started + 'ms');
  });
}

export function answerWalletUnavailable(res: http.ServerResponse): void {
  sendJson(res, 503, { statusCode: 503, message: 'wallet-api unavailable', retryAfter: 30 }, 'wallet', {
    connection: 'close',
    'retry-after': '30',
  });
}

// /v1/wallet and paths under it go to WALLET_API_URL, never to BACKEND_URL.
// Without a valid WALLET_API_URL they are answered 503 `wallet-api unavailable`.
// A GET, HEAD or OPTIONS without a body whose connection to the upstream was
// never made (it was refused, or its name does not resolve) waits for the
// upstream like a request forwarded to BACKEND_URL: the same wait
// (src/forward/upstream-wait.ts), the same window (backendRetryWindowMs)
// counted from the start of the outage, the same bound on the waiting requests,
// with the outage state of this upstream (WalletOutageService). Nothing else is
// sent a second time and gets the 503 at once: a request with a body, and a
// request whose connection was made and then closed, whatever its path is.
// An event stream that breaks still breaks for its client at once; only the
// request that opens it again waits, as a GET whose connection was never made.
// A request waits once it has a retry pending. Only such a request is judged
// under the row of the wait (WAITED_WALLET of src/request-time/request-time.ts).
@Injectable()
export class WalletForwardService {
  // Open event streams (client response -> upstream answer), ended cleanly on
  // a graceful shutdown.
  readonly streams = new Map<http.ServerResponse, http.IncomingMessage>();
  private readonly wait: UpstreamWait;

  constructor(
    @Inject(FRONT_API_CONFIG) private readonly config: FrontApiConfig,
    outage: WalletOutageService,
  ) {
    this.wait = new UpstreamWait(outage, 'wallet', 'the wallet upstream');
  }

  // The requests that wait for the wallet upstream now (RETRY_MAX_WAITING).
  get waiting(): number {
    return this.wait.waiting;
  }

  // Ends every open event stream: the client gets the end of the stream, the
  // upstream request is destroyed by the response's finish. Each stream is
  // removed at once, so a client that does not read is ended and counted only
  // once. Returns the count.
  endStreams(): number {
    const open = [...this.streams];
    for (const [res, up] of open) {
      this.streams.delete(res);
      up.unpipe(res);
      res.end();
    }
    return open.length;
  }

  // onWait: called once, when the request begins to wait for the upstream, so
  // the caller can judge its time under the row of the wait.
  proxyWallet(req: http.IncomingMessage, res: http.ServerResponse, onWait?: () => void): void {
    if (!canWrite(res)) return;
    discardRestAfterAnswer(req, res);
    let target: URL;
    try {
      target = new URL(process.env.WALLET_API_URL as string);
    } catch {
      answerWalletUnavailable(res);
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
    // The wait of this request: it waits from its first pending retry until it
    // is answered, fails for good or its client goes away.
    const wait = this.wait.request(req.method, logRoute(opts.path), onWait);
    let retryTimer: NodeJS.Timeout | undefined;
    // Set before p.destroy() cuts the upstream request for a client that went
    // away, so that cut neither starts an outage nor is sent again.
    let isClientGone = false;
    let p: http.ClientRequest;
    // An exception while one request is built, sent or answered ends that
    // request only.
    const failed = (err: unknown): void => {
      wait.end();
      console.error('wallet error', req.method, requestPath(req.url as string), (err as Error).message);
      endFailedForward(res, () => answerWalletUnavailable(res));
    };
    const onAnswer = (up: http.IncomingMessage): void => {
      // Any answer of the upstream ends an outage, and the wait.
      wait.answered();
      if (isEventStream(up.headers)) {
        this.streams.set(res, up);
        res.on('close', () => this.streams.delete(res));
        try {
          streamWallet(req, res, up);
        } catch (err) {
          failed(err);
        }
        return;
      }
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
        console.error('wallet error', req.method, requestPath(req.url as string), 'upstream closed before the end of its answer');
        answerWalletUnavailable(res);
      });
    };
    const forward = (): http.ClientRequest => {
      p = http.request(opts, onAnswer);
      containSend(p);
      // Whether the connection of this attempt was made.
      const attempt = wait.follow(p);
      p.on('error', (err: NodeJS.ErrnoException) => {
        // A failed connection of the upstream may be the start of an outage.
        attempt.failed(err, isClientGone);
        // Only a bodyless GET/HEAD/OPTIONS whose connection was never made is
        // sent a second time: the upstream got nothing of it. A connection that
        // was made and closed may have carried a request that ran, so that
        // request is never sent again, and neither is one whose client left or
        // that has an answer already.
        const isAskedAgain = isRetryable && !attempt.isConnected() && !isClientGone && canWrite(res);
        // It is sent again for what is left of the window, and only while a
        // place to wait is free.
        const waitMs = isAskedAgain && isConnectionFailure(err) ? wait.nextDelayMs(this.config.backendRetryWindowMs) : null;
        if (waitMs !== null) {
          retryTimer = setTimeout(sendAgain, waitMs);
          retryTimer.unref();
          return;
        }
        wait.end();
        // Nothing is written to a client that went away.
        if (isClientGone) return;
        answerWalletUnavailable(res);
      });
      return p;
    };
    const sendAgain = (): void => {
      try {
        forward().end();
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
      wait.end();
      p.destroy();
    });
    // An aborted request also closes its response; the flag is set here too so
    // the result does not depend on the order of the two events.
    req.on('aborted', () => {
      isClientGone = true;
      clearTimeout(retryTimer);
      wait.end();
      p.destroy();
    });
    req.pipe(first);
  }
}
