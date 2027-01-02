import { Inject, Injectable } from '@nestjs/common';
import { OutgoingHttpHeaders } from 'http';
import { FRONT_API_CONFIG } from '../config/boot.module';
import { FrontApiConfig } from '../config/config';
import { isQueryGetTarget, RequestLine, requestPath } from './allowlist';
import { SwaggerAllowlistService } from './swagger-allowlist.service';

export interface CacheEntry {
  status: number;
  headers: OutgoingHttpHeaders;
  body: Buffer | string;
  exp: number;
}

export function embeddedStatisticStatus(body: Buffer | string): Record<string, unknown> | null {
  try {
    const raw = Buffer.isBuffer(body) ? body.toString('utf8') : String(body);
    const json = JSON.parse(raw);
    if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
    const nested = json.status;
    if (!nested || typeof nested !== 'object' || Array.isArray(nested)) return null;
    return nested;
  } catch {
    return null;
  }
}

// The in-memory GET/HEAD cache of listed routes. It is filled in the
// background (CacheRefreshService), never during a client request.
@Injectable()
export class ListedRouteCacheService {
  readonly cache = new Map<string, CacheEntry>();

  constructor(
    @Inject(FRONT_API_CONFIG) private readonly config: FrontApiConfig,
    private readonly allowlist: SwaggerAllowlistService,
  ) {}

  // A listed target with a query has a copy of its own, under the whole
  // target: its answer is never the copy of its path, and the path never gets
  // this one. Every other key is the path without its query string.
  cacheKey(req: Omit<RequestLine, 'headers'>): string {
    const method = req.method === 'HEAD' ? 'GET' : req.method;
    const url = req.url as string;
    return method + ' ' + (isQueryGetTarget(url) ? url : requestPath(url));
  }

  isCacheable(req: RequestLine): boolean {
    if (req.method !== 'GET' && req.method !== 'HEAD') return false;
    if ((req.headers.authorization ?? '').trim() !== '') return false;
    const path = requestPath(req.url as string);
    if (path === '/') return false;
    return this.allowlist.isLocallyFilledPath(path);
  }

  getCached(key: string): CacheEntry | null {
    return this.cache.get(key) ?? null;
  }

  putCache(key: string, status: number, headers: OutgoingHttpHeaders, body: Buffer | string): void {
    if (this.cache.size >= this.config.cacheMax) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(key, { status, headers, body, exp: Date.now() + this.config.cacheTtlMs });
    if (key !== 'GET /v1/statistic' || status !== 200) return;
    const nested = embeddedStatisticStatus(body);
    if (!nested) {
      this.cache.delete('GET /v1/statistic/status');
      return;
    }
    this.putCache('GET /v1/statistic/status', 200, headers, Buffer.from(JSON.stringify(nested)));
  }
}
