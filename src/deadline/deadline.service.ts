import { Injectable } from '@nestjs/common';
import { IncomingMessage, ServerResponse } from 'http';
import { sendJson } from '../http/response';

// The time budget of a known (listed) request: the maximum response time of its
// endpoint (src/config/response-time.ts). It is attached only to requests this
// process answers itself, never to forwarded ones.
@Injectable()
export class DeadlineService {
  logDeadlineError(req: IncomingMessage, limit: number): void {
    console.error('ERROR response exceeded ' + limit + 'ms', req.method, req.url);
  }

  attachResponseBudget(req: IncomingMessage, res: ServerResponse, limit: number): boolean {
    const fireAt = Math.max(1, limit - 10);
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
    };
    const timer = setTimeout(() => {
      if (settled) return;
      this.logDeadlineError(req, limit);
      if (!res.headersSent) {
        sendJson(res, 503, { statusCode: 503, message: 'response deadline exceeded', retryAfter: 1 }, 'local', {
          connection: 'close',
          'retry-after': '1',
        });
        return;
      }
      if (!res.destroyed) req.destroy();
    }, fireAt);
    const hard = setTimeout(() => {
      if (settled) return;
      this.logDeadlineError(req, limit);
      if (!res.destroyed) req.destroy();
      finish();
    }, limit);
    timer.unref();
    hard.unref();
    res.on('finish', finish);
    res.on('close', finish);
    return true;
  }
}
