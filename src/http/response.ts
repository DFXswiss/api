import { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'http';
import { dropConnectionHeaders } from './connection-headers';

// Writers of the answers this process gives itself. Every writer refuses once
// the response has started, ended or been destroyed (for example after the
// response deadline answered first).

export function canWrite(res: ServerResponse): boolean {
  return !res.headersSent && !res.writableEnded && !res.destroyed;
}

// Ends a forwarded request that failed: with the given 503 while nothing was
// written to the client, else its connection is cut.
export function endFailedForward(res: ServerResponse, answerUnavailable: () => void): void {
  if (canWrite(res)) {
    answerUnavailable();
    return;
  }
  res.destroy();
}

// An upstream answer that breaks off before its end (its connection closed in
// the middle of the body) emits neither 'end' nor a request error. The client is
// answered at once instead of waiting for its own timeout.
export function onUpstreamBreak(up: IncomingMessage, res: ServerResponse, answerUnavailable: () => void): void {
  up.on('close', () => {
    if (up.complete) return;
    endFailedForward(res, answerUnavailable);
  });
}

// An answer given before the request arrived completely closes its connection:
// the rest of the body is not read, so no further request could follow on it.
export function closeIfUnread(req: IncomingMessage): OutgoingHttpHeaders {
  return req.complete ? {} : { connection: 'close' };
}

// The headers of an upstream answer for the client. Node frames the answer to
// the client itself, and the client's own request decides whether its
// connection stays open.
export function answerHeaders(req: IncomingMessage, up: IncomingMessage): OutgoingHttpHeaders {
  const headers: OutgoingHttpHeaders = { ...up.headers };
  delete headers['transfer-encoding'];
  dropConnectionHeaders(headers, up.headers.connection);
  return { ...headers, ...closeIfUnread(req) };
}

// A Buffer body is JSON this process serialized already and is sent byte for
// byte (the database routes send the compact JSON the upstream sends); any
// other body is the process's own answer and is pretty-printed.
export function sendJson(res: ServerResponse, status: number, body: unknown, via: string, extraHeaders?: OutgoingHttpHeaders): void {
  if (!canWrite(res)) return;
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body, null, 2) + '\n');
  res.writeHead(status, Object.assign({
    'content-type': 'application/json; charset=utf-8',
    'content-length': buf.length,
    'x-content-type-options': 'nosniff',
    'x-front-api': via,
    'access-control-allow-origin': '*',
  }, extraHeaders ?? {}));
  if (res.req && res.req.method === 'HEAD') {
    res.end();
    return;
  }
  res.end(buf);
}

export function rejectUnserved(res: ServerResponse): void {
  sendJson(res, 503, { statusCode: 503, message: 'not served', retryAfter: 1 }, 'local', {
    connection: 'close',
    'retry-after': '1',
  });
}
