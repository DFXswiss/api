import { Injectable } from '@nestjs/common';
import { UpstreamClient } from '../upstream/upstream-client';
import { CACHE_PREFIXES, QUERY_GET_TARGETS } from './allowlist';
import { ListedRouteCacheService } from './listed-route-cache.service';
import { SwaggerAllowlistService } from './swagger-allowlist.service';

// Background refresh of the swagger snapshot and the listed-route cache. It
// may ping BACKEND_URL off the request path (outbound wait capped by
// REQUEST_TIMEOUT_MS, at most the default maximum response time) and never
// delays a client response.
@Injectable()
export class CacheRefreshService {
  constructor(
    private readonly upstream: UpstreamClient,
    private readonly allowlist: SwaggerAllowlistService,
    private readonly listedCache: ListedRouteCacheService,
  ) {}

  cacheRefreshPaths(): string[] {
    const roots = [...CACHE_PREFIXES];
    const paths = this.allowlist.swaggerSpec?.paths;
    // A listed target with a query is fetched as it is named, without a token,
    // into a copy of its own (ListedRouteCacheService.cacheKey).
    if (!paths) return [...roots, ...QUERY_GET_TARGETS];
    const listed = Object.keys(paths).filter((path) => this.allowlist.isLocallyFilledPath(path) && path !== '/');
    return [...new Set([...roots, ...listed]), ...QUERY_GET_TARGETS];
  }

  async refreshCache(): Promise<void> {
    for (const p of this.cacheRefreshPaths()) {
      try {
        const got = await this.upstream.getBackendJson(p);
        if (got.status !== 200) continue;
        if (got.empty) {
          this.listedCache.putCache('GET ' + p, 200, { 'access-control-allow-origin': '*' }, Buffer.alloc(0));
          continue;
        }
        this.listedCache.putCache('GET ' + p, 200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' }, Buffer.from(JSON.stringify(got.json)));
      } catch (err) {
        console.error('cache refresh', p, (err as Error).message);
      }
    }
  }

  readonly timers: NodeJS.Timeout[] = [];

  startBackgroundRefresh(): void {
    void this.allowlist.refreshSwagger().then(this.refreshCache.bind(this));
    this.timers.push(setInterval(this.allowlist.refreshSwagger.bind(this.allowlist), 10 * 60 * 1000).unref());
    this.timers.push(setInterval(this.refreshCache.bind(this), 60 * 1000).unref());
  }

  // Graceful shutdown: no further background refresh starts.
  stopBackgroundRefresh(): void {
    for (const timer of this.timers.splice(0)) clearInterval(timer);
  }
}
