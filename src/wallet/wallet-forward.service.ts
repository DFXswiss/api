import { Injectable } from '@nestjs/common';
import * as http from 'http';
import { URL } from 'url';
import { backendPortFor } from '../config/config';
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
@Injectable()
export class WalletForwardService {
  // Open event streams (client response -> upstream answer), ended cleanly on
  // a graceful shutdown.
  readonly streams = new Map<http.ServerResponse, http.IncomingMessage>();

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

  proxyWallet(req: http.IncomingMessage, res: http.ServerResponse): void {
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
      // The target checked by applyCanonicalTarget.
      path: req.url,
      method: req.method,
      headers: forwardHeaders(req, target.host),
    };
    // An exception while one request is built, sent or answered ends that
    // request only.
    const failed = (err: unknown): void => {
      console.error('wallet error', req.method, requestPath(req.url as string), (err as Error).message);
      endFailedForward(res, () => answerWalletUnavailable(res));
    };
    const onAnswer = (up: http.IncomingMessage): void => {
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
    let p: http.ClientRequest;
    try {
      p = http.request(opts, onAnswer);
    } catch (err) {
      failed(err);
      return;
    }
    containSend(p);
    p.on('error', () => {
      answerWalletUnavailable(res);
    });
    res.on('finish', () => p.destroy());
    res.on('close', () => p.destroy());
    req.on('aborted', () => p.destroy());
    req.pipe(p);
  }
}
