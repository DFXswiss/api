import { Controller, Get, Options, Req, Res } from '@nestjs/common';
import { IncomingMessage, ServerResponse } from 'http';
import { DbReadService } from '../db-read/db-read.service';
import { canWrite, rejectUnserved, sendJson } from '../http/response';
import { requestPath } from './allowlist';
import { ListedRouteCacheService } from './listed-route-cache.service';
import { preflightHeaders } from './preflight';

// The listed GET/HEAD routes other than /version, and the preflight of a
// listed GET. Reached only for a known
// request (src/front-server); a listed route never waits on BACKEND_URL or the
// database: the last database read of a switched-on database route, a fresh
// cache hit, or 503 `not served`.
@Controller()
export class ListedRouteController {
  constructor(
    private readonly listedCache: ListedRouteCacheService,
    private readonly dbRead: DbReadService,
  ) {}

  @Get()
  redirectToSwagger(@Res() res: ServerResponse): void {
    if (!canWrite(res)) return;
    res.writeHead(302, {
      location: 'swagger',
      'x-front-api': 'local',
      'access-control-allow-origin': '*',
    });
    res.end();
  }

  @Get('*')
  answerListed(@Req() req: IncomingMessage, @Res() res: ServerResponse): void {
    const path = requestPath(req.url as string);
    // A switched-on database route answers only from its last database read
    // (src/db-read/), never from the upstream cache.
    if (this.dbRead.servesPath(path)) {
      const body = this.dbRead.freshBody(path);
      if (!body) {
        rejectUnserved(res);
        return;
      }
      sendJson(res, 200, body, 'db');
      return;
    }

    const key = this.listedCache.cacheKey(req);
    const hit = this.listedCache.getCached(key);
    if (hit && Date.now() <= hit.exp) {
      if (!canWrite(res)) return;
      const headers = { ...hit.headers, 'content-length': hit.body.length, 'x-front-api': 'hit' };
      res.writeHead(hit.status, headers);
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      res.end(hit.body);
      return;
    }

    rejectUnserved(res);
  }

  // The preflight of a listed GET (SwaggerAllowlistService.isLocalPreflight).
  // It reads no state: the GET that follows is the one that may be `not served`.
  @Options('*')
  answerPreflight(@Req() req: IncomingMessage, @Res() res: ServerResponse): void {
    if (!canWrite(res)) return;
    res.writeHead(204, preflightHeaders(req));
    res.end();
  }
}
