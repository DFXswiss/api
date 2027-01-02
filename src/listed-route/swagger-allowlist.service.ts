import { Injectable } from '@nestjs/common';
import { UpstreamClient } from '../upstream/upstream-client';
import { WalletLoginMetricsService } from '../wallet-login-metrics/wallet-login-metrics.service';
import { CACHE_PREFIXES, DERIVED_GET_PATHS, EXACT_GET_PATHS, isQueryGetTarget, isServedPath, RequestLine, requestPath } from './allowlist';
import { isGetPreflight, isPreflightPath } from './preflight';

export interface SwaggerSpec {
  paths?: Record<string, Record<string, unknown>>;
  [key: string]: unknown;
}

// The swagger snapshot is an allowlist of nested paths this process fills
// itself. It is read in the background only; this process does not serve it.
@Injectable()
export class SwaggerAllowlistService {
  swaggerSpec: SwaggerSpec | null = null;

  constructor(
    private readonly upstream: UpstreamClient,
    private readonly walletLoginMetrics: WalletLoginMetricsService,
  ) {}

  swaggerListsGet(path: string): boolean {
    const paths = this.swaggerSpec?.paths;
    if (!paths) return false;
    const ops = paths[path];
    if (!ops) return false;
    return ops.get !== undefined;
  }

  // A path is answered here only if this process can actually fill it: an exact
  // path, a listed prefix itself, a derived path, or a nested path with a GET in
  // the loaded swagger snapshot. Every other path is forwarded to BACKEND_URL.
  isLocallyFilledPath(path: string): boolean {
    const p = requestPath(path);
    if (EXACT_GET_PATHS.includes(p)) return true;
    if (CACHE_PREFIXES.includes(p)) return true;
    if (DERIVED_GET_PATHS.includes(p)) return true;
    if (!isServedPath(p)) return false;
    if (p.includes('{')) return false;
    return this.swaggerListsGet(p);
  }

  // The preflight of a GET this process fills: the same path rule as the GET
  // that follows it, on and below the prefixes of PREFLIGHT_PREFIXES alone
  // (isPreflightPath). A browser sends no Authorization
  // with a preflight, so the header is not read: the answer is the same for a
  // visitor and for a session.
  isLocalPreflight(req: RequestLine): boolean {
    if (!isGetPreflight(req)) return false;
    // The target checked by applyCanonicalTarget.
    const url = req.url as string;
    // The preflight of a listed target with a query goes to the same address.
    if (isQueryGetTarget(url)) return true;
    if (url.includes('?')) return false;
    return isPreflightPath(url) && this.isLocallyFilledPath(url);
  }

  // The one predicate that decides local versus forwarded: the wallet login
  // records (feature walletLoginMetrics), the GET/HEAD paths this process fills,
  // the listed targets with a query and the preflight of such a GET.
  isKnownLocalRequest(req: RequestLine): boolean {
    if (this.walletLoginMetrics.isWalletLoginMetricsRequest(req)) return true;
    if (this.isLocalPreflight(req)) return true;
    if (req.method !== 'GET' && req.method !== 'HEAD') return false;
    // An empty or whitespace-only Authorization counts as absent (owner
    // decision: the app's SDK sends an empty header for visitors without a
    // session); a request with a real token is still forwarded.
    if ((req.headers.authorization ?? '').trim() !== '') return false;
    // The target checked by applyCanonicalTarget.
    const url = req.url as string;
    // A listed target with a query (QUERY_GET_TARGETS), byte for byte; every
    // other query string is forwarded.
    if (isQueryGetTarget(url)) return true;
    if (url.includes('?')) return false;
    return this.isLocallyFilledPath(url);
  }

  async refreshSwagger(): Promise<void> {
    try {
      const got = await this.upstream.getBackendJson('/swagger-json');
      if (got.empty || !got.json || !got.json.paths) return;
      const paths: Record<string, Record<string, unknown>> = {};
      for (const [p, ops] of Object.entries<Record<string, unknown>>(got.json.paths)) {
        if (!isServedPath(p)) continue;
        paths[p] = ops;
      }
      this.swaggerSpec = { ...got.json, paths, info: { ...(got.json.info ?? {}), title: 'DFX API' } };
    } catch (err) {
      console.error('swagger refresh', (err as Error).message);
    }
  }
}
