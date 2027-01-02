import { URL } from 'url';
import { parseRepeatablePaths, RepeatablePaths } from '../forward/repeatable-paths';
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
// It covers the gap a rollout of the upstream HTTP backend leaves, which is
// stopped and then started, so that nothing answers in between.
// The window is counted from the start of the outage, the first failed
// connection since the backend last answered anything, and not from the
// arrival of each request (src/forward/backend-outage.service.ts): a request
// that arrives 20 s into an outage waits for the 10 s that are left, and one
// that arrives after the window gets the 503 after its one attempt. Any answer
// of the backend ends the outage, and the next one has the whole window. A
// restart is covered as before, because its gap is shorter than the window;
// what no longer happens is that every request of a longer outage waits for a
// window of its own.
// The value is this one constant: the maximum of the row `WAITED /*` in
// docs/response-times.csv follows it (the window and the default maximum,
// set with scripts/response-times/update.js --max; test/proxy-retry.test.js,
// case "default window", is red while the two differ), and no test or pin
// names its number.
// Derivation: the window is sized for a restart of the backend that leaves a
// gap of at most 25 s, and 5 s are reserve, so the default is 30 s. A gap is
// the time from the last good answer before a restart to the first good answer
// after it. A deployment whose restarts take longer sets
// BACKEND_RETRY_WINDOW_MS. A longer gap ends in the 503 as before, and its
// request is recorded with its full time under `WAITED /*`.
export const DEFAULT_BACKEND_RETRY_WINDOW_MS = 30000;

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
  repeatablePaths: RepeatablePaths;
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
    // Checked at the start (src/main.ts), which ends on a malformed entry.
    repeatablePaths: parseRepeatablePaths(process.env.BACKEND_REPEATABLE_READS),
    shutdownGraceMs: +(orFallback(process.env.SHUTDOWN_GRACE_MS, 5000)),
  };
}
