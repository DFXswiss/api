import { Injectable } from '@nestjs/common';
import { IncomingMessage, ServerResponse } from 'http';
import { FeatureService } from '../feature/feature.service';
import { sendJson } from '../http/response';
import { RequestLine } from '../listed-route/allowlist';
import {
  BODY_TIMEOUT_MS,
  checkedWalletLoginMetric,
  createRateLimiter,
  MAX_BODY_BYTES,
  PREFLIGHT_HEADERS,
  WALLET_LOGIN_METRICS_PATH,
} from './wallet-login-metrics';

// Feature walletLoginMetrics: POST and OPTIONS of exactly this path, with or
// without Authorization, are answered here; part of isKnownLocalRequest
// (SwaggerAllowlistService), so the front server attaches the maximum of its
// endpoint as a deadline like for every other listed route. While the feature is off the path
// is not listed and goes to the upstream HTTP backend like any other.
@Injectable()
export class WalletLoginMetricsService {
  private readonly takeWalletLoginMetric = createRateLimiter(20, 100);

  constructor(private readonly features: FeatureService) {}

  isWalletLoginMetricsRequest(req: RequestLine): boolean {
    if (!this.features.isFeatureEnabled('walletLoginMetrics')) return false;
    if (req.url !== WALLET_LOGIN_METRICS_PATH) return false;
    return req.method === 'POST' || req.method === 'OPTIONS';
  }

  // Reads the record (at most MAX_BODY_BYTES, within BODY_TIMEOUT_MS), checks it,
  // logs one line and answers 204. The maximum of its endpoint counts from
  // the arrival of the request like for every other listed route: a record that
  // is not complete within BODY_TIMEOUT_MS (below that maximum) is answered 408.
  answerWalletLoginMetric(req: IncomingMessage, res: ServerResponse): void {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { ...PREFLIGHT_HEADERS, 'x-front-api': 'local' });
      res.end();
      return;
    }

    const chunks: Buffer[] = [];
    let size = 0;
    let isAnswered = false;
    // Each way here answers once: the timer is cleared by the answer, the data
    // listener is removed by the 413, and the end of the record checks isAnswered.
    const answer = (status: number, message?: string): void => {
      isAnswered = true;
      clearTimeout(timer);
      if (status === 204) {
        res.writeHead(204, { 'access-control-allow-origin': '*', 'x-front-api': 'local' });
        res.end();
        return;
      }
      sendJson(res, status, { statusCode: status, message }, 'local', { connection: 'close' });
    };
    const timer = setTimeout(() => answer(408, 'request timeout'), BODY_TIMEOUT_MS);
    timer.unref();

    const onData = (chunk: Buffer): void => {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES) {
        chunks.push(chunk);
        return;
      }
      req.off('data', onData);
      req.resume();
      answer(413, 'payload too large');
    };
    req.on('data', onData);
    req.on('end', () => {
      if (isAnswered) return;
      let record = null;
      try {
        record = checkedWalletLoginMetric(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        record = null;
      }
      if (!record) return answer(400, 'invalid record');
      if (!this.takeWalletLoginMetric()) return answer(429, 'too many records');
      console.error('wallet-login ' + JSON.stringify(record));
      answer(204);
    });
  }
}
