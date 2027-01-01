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
// Preliminary derivation, until a measurement over further rollouts gives the
// first failed and the first good answer of each gap: the window then becomes
// as short as those figures allow.
// Measured on DEV on 2027-01-01 in five rollouts: the answers were 503 for 10,
// 12, 15, 11 and 7 s. Such a phase ends with its last 503, while the first good
// answer is known only to some seconds later. In the phase of 7 s the start
// time the backend reports lay 14 s after the phase began, 7 s after its end,
// so a phase is shorter than its gap. On the safe side the longest phase (15 s)
// gets the largest known lag to the start time (7 s): 22 s. No figure bounds
// the boot from that start time to the listener, so it is taken as 5 s: 27 s.
// With a reserve of 3 s the window is 30 s. The stop path gives the same size:
// 10 s for running jobs, the 14 s measured from the closed listener to the
// start time taken as recreation alone, and 5 s of boot are 29 s.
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
