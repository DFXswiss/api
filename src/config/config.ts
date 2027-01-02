import { URL } from 'url';
import { DEFAULT_MAX_RESPONSE_MS } from './response-time';

// Settings read once from the environment when the application is created.
// Connection settings and runtime settings are environment variables; feature
// switches are not read here (src/feature/).

export function orFallback<T, F>(value: T | null | undefined, fallback: F): T | F {
  if (value === undefined || value === null || value === '') return fallback;
  return value;
}

export function backendPortFor(target: URL): number {
  return +(orFallback(target.port, target.protocol === 'https:' ? '443' : '80'));
}

// The wait for an answer of an upstream in the background: at most the default
// maximum, which is what an endpoint of the upstream may take.
export function outboundTimeoutMs(raw: unknown): number {
  const n = +(raw as number);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_MAX_RESPONSE_MS;
  return Math.min(DEFAULT_MAX_RESPONSE_MS, n);
}

// The commit the image is built from: the image workflows pass github.sha as
// build argument GIT_COMMIT (Dockerfile). Anything but a full 40-hex commit is
// reported as null, never as a made-up value.
const COMMIT_PATTERN = /^[0-9a-f]{40}$/;

export function commitFrom(raw: unknown): string | null {
  if (typeof raw !== 'string' || !COMMIT_PATTERN.test(raw)) return null;
  return raw;
}

export interface FrontApiConfig {
  port: number;
  bind: string;
  backendUrl: string;
  cacheTtlMs: number;
  cacheMax: number;
  requestTimeoutMs: number;
  startedAt: string;
  commit: string | null;
  upstreamCheckIntervalMs: number;
  upstreamStaleMs: number;
  dbRoutes: string;
  dbRefreshMs: number;
  backendRetryWindowMs: number;
  shutdownGraceMs: number;
}

export function readConfig(): FrontApiConfig {
  return {
    port: +(orFallback(process.env.PORT, 3000)),
    bind: orFallback(process.env.BIND, '0.0.0.0'),
    backendUrl: process.env.BACKEND_URL as string,
    cacheTtlMs: +(orFallback(process.env.CACHE_TTL_MS, 300000)),
    cacheMax: +(orFallback(process.env.CACHE_MAX, 500)),
    requestTimeoutMs: outboundTimeoutMs(orFallback(process.env.REQUEST_TIMEOUT_MS, DEFAULT_MAX_RESPONSE_MS)),
    startedAt: new Date().toISOString(),
    commit: commitFrom(process.env.GIT_COMMIT),
    upstreamCheckIntervalMs: +(orFallback(process.env.UPSTREAM_CHECK_INTERVAL_MS, 10000)),
    upstreamStaleMs: +(orFallback(process.env.UPSTREAM_STALE_MS, 30000)),
    dbRoutes: orFallback(process.env.FRONT_API_DB_ROUTES, ''),
    dbRefreshMs: +(orFallback(process.env.FRONT_API_DB_REFRESH_MS, 30000)),
    backendRetryWindowMs: +(orFallback(process.env.BACKEND_RETRY_WINDOW_MS, 6000)),
    shutdownGraceMs: +(orFallback(process.env.SHUTDOWN_GRACE_MS, 5000)),
  };
}
