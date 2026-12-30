import { Controller, Options, Post, Req, Res } from '@nestjs/common';
import { IncomingMessage, ServerResponse } from 'http';
import { WalletLoginMetricsService } from './wallet-login-metrics.service';

// POST and OPTIONS /v1/telemetry/wallet-login (feature walletLoginMetrics).
// Reached only for a known request, so only while the feature is on and only
// for the exact path without a query (src/front-server); the response budget
// is already attached. Nest parses no body: the record is read from the raw
// request stream.
@Controller('v1/telemetry/wallet-login')
export class WalletLoginMetricsController {
  constructor(private readonly metrics: WalletLoginMetricsService) {}

  @Post()
  answerRecord(@Req() req: IncomingMessage, @Res() res: ServerResponse): void {
    this.metrics.answerWalletLoginMetric(req, res);
  }

  @Options()
  answerPreflight(@Req() req: IncomingMessage, @Res() res: ServerResponse): void {
    this.metrics.answerWalletLoginMetric(req, res);
  }
}
