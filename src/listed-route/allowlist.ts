import { IncomingHttpHeaders } from 'http';

// The request line fields the routing predicates read. `url` is the target
// checked by applyCanonicalTarget (src/http/request-target.ts), which also
// holds the one missing-URL fallback.
export interface RequestLine {
  method?: string;
  url?: string;
  headers: IncomingHttpHeaders;
}

export function requestPath(url: string): string {
  return url.split('?')[0];
}

// Public GET list roots this layer may answer from cache. A request with a
// non-empty Authorization header or a query string is forwarded, not answered
// from this cache; an empty or whitespace-only Authorization counts as absent.
export const CACHE_PREFIXES = [
  '/v1/asset',
  '/v1/fiat',
  '/v1/country',
  '/v1/language',
  '/v1/statistic',
  '/v1/coin',
  '/v1/setting',
  '/v1/bank',
];

export const EXACT_GET_PATHS = [
  '/',
  '/version',
];

// Nested paths under CACHE_PREFIXES that this process fills itself without a
// swagger snapshot. /v1/statistic/status is derived from the cached list root.
export const DERIVED_GET_PATHS = [
  '/v1/statistic/status',
];

// The CACHE_PREFIXES whose CORS preflight this process answers itself
// (src/listed-route/preflight.ts): those the app asks for with a GET without a
// query, so that a live test of the app can cover the preflight. The app asks
// for /v1/asset with a query only, which is forwarded, and never for
// /v1/statistic, /v1/coin or /v1/bank: their OPTIONS stays forwarded.
export const PREFLIGHT_PREFIXES = [
  '/v1/fiat',
  '/v1/country',
  '/v1/language',
  '/v1/setting',
];

// Scope of the swagger allowlist: exact paths and everything under a listed
// prefix. Being in scope does not make a nested path answered here; see
// isLocallyFilledPath.
export function isServedPath(path: string): boolean {
  const p = requestPath(path);
  if (EXACT_GET_PATHS.includes(p)) return true;
  return CACHE_PREFIXES.some((prefix) => p === prefix || p.startsWith(prefix + '/'));
}
