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

// How long a forwarded GET, HEAD or OPTIONS without a body is asked again while
// the connection to BACKEND_URL fails (src/forward/backend-forward.service.ts).
// It covers the gap a rollout of the upstream HTTP backend leaves, whose one
// container is stopped and then started: its listener closes at once, the
// process waits up to 10 s for running jobs, the container is recreated and the
// application boots before it listens again.
// The value is this one constant: the maximum of the row `WAITED /*` in
// docs/response-times.csv follows it (the window and the default maximum,
// set with scripts/response-times/update.js --max; test/proxy-retry.test.js,
// case "default window", is red while the two differ), and no test or pin
// names its number.
// Derivation, from a measurement on DEV: one GET per second on a forwarded
// public endpoint over three rollouts of the backend (2027-01-01 22:56 and
// 23:11 UTC, 2027-01-02 00:11 UTC). From the first 503 to the first good answer
// the gap was 19.5 s and 14.2 s; in the first rollout the measurement began
// inside the gap and saw 16.0 s of it. With one request per second the gap can
// have begun up to 1.3 s before its first 503, so the longest one was at most
// 20.8 s. Every 503 came within 1.8 s, and the first good answer 0.4 to 1.2 s
// after the start time the backend reports, so its boot needs no figure of its
// own. Five rollouts of the day before answered 503 for 7 to 15 s, inside the
// same range. Three gaps bound no worst case, so the longest gets a reserve of
// a fifth, 4.2 s: the window is 25 s. A longer gap ends in the 503 as before,
// and its request is recorded with its full time under `WAITED /*`.
export const DEFAULT_BACKEND_RETRY_WINDOW_MS = 25000;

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
    backendRetryWindowMs: +(orFallback(process.env.BACKEND_RETRY_WINDOW_MS, DEFAULT_BACKEND_RETRY_WINDOW_MS)),
    shutdownGraceMs: +(orFallback(process.env.SHUTDOWN_GRACE_MS, 5000)),
  };
}
