import { Controller, Get, Req, Res } from '@nestjs/common';
import { IncomingMessage, ServerResponse } from 'http';
import { UpstreamStatusService } from './upstream-status.service';
import { sendVersion } from './version-page';

// GET/HEAD /version, answered locally. Reached only for a known request; the
// response budget is already attached (src/front-server).
@Controller()
export class VersionController {
  constructor(private readonly upstreamStatus: UpstreamStatusService) {}

  @Get('version')
  answerVersion(@Req() req: IncomingMessage, @Res() res: ServerResponse): void {
    sendVersion(req, res, this.upstreamStatus.localVersion(), 'local');
  }
}
