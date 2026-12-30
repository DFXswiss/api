// The intake of the privacy-safe wallet login metrics (feature walletLoginMetrics).
// The app sends one record per browser wallet login attempt. This process checks
// it against a closed allowlist, writes one log line for the aggregate
// monitoring and answers 204. It stores nothing, forwards nothing and calls no
// other service. A record with any field outside the allowlist is refused whole,
// so an address, a signature, a wallet name, a user agent or a raw error text
// can never reach the log through this route.

export const WALLET_LOGIN_METRICS_PATH = '/v1/telemetry/wallet-login';

// The largest record the app sends is well below 1 KiB.
export const MAX_BODY_BYTES = 2048;
// A client that does not finish sending its record in this time is answered
// 408 (counted from arrival). A limit of its own on a slow client, below the
// maximum response time of the endpoint.
export const BODY_TIMEOUT_MS = 80;

export const PHASES = [
  'discovery',
  'permission',
  'chainRead',
  'chainSwitch',
  'chainAdd',
  'logout',
  'challenge',
  'signing',
  'auth',
  'session',
];
export const OUTCOMES = [
  'success',
  'rejected',
  'pending',
  'timeout',
  'offline',
  'expired',
  'cancelled',
  'identityChanged',
  'networkChanged',
  'noAccount',
  'noWallet',
  'api',
  'unknown',
];
const WALLET_FAMILIES = ['metamask', 'rabby', 'coinbase', 'trust', 'brave', 'okx', 'phantom', 'other'];
const WALLET_SOURCES = ['eip6963', 'legacy'];
const BROWSER_FAMILIES = ['chrome', 'edge', 'firefox', 'safari', 'opera', 'brave', 'samsung', 'other'];
const FLOWS = ['login', 'connect'];
const MAX_TIMING_MS = 600000;

const REQUIRED = [
  'v',
  'attemptId',
  'outcome',
  'phase',
  'timings',
  'walletFamily',
  'walletSource',
  'walletCount',
  'browserFamily',
  'browserVersion',
  'mobile',
  'flow',
  'retry',
];
const OPTIONAL = ['apiCode'];

export interface WalletLoginMetric {
  v: 1;
  attemptId: string;
  outcome: string;
  phase: string;
  timings: Record<string, number>;
  walletFamily: string;
  walletSource: string;
  walletCount: number;
  browserFamily: string;
  browserVersion: number;
  mobile: boolean;
  flow: string;
  retry: number;
  apiCode?: string;
}

function isInt(value: unknown, min: number, max: number): boolean {
  return Number.isInteger(value) && (value as number) >= min && (value as number) <= max;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validTimings(timings: unknown): boolean {
  if (!isPlainObject(timings)) return false;
  return Object.entries(timings).every(([phase, ms]) => PHASES.includes(phase) && isInt(ms, 0, MAX_TIMING_MS));
}

/**
 * The record to log, rebuilt from the allowlisted fields only, or null when the
 * input is not exactly such a record.
 */
export function checkedWalletLoginMetric(input: unknown): WalletLoginMetric | null {
  if (!isPlainObject(input)) return null;
  const keys = Object.keys(input);
  if (keys.some((key) => !REQUIRED.includes(key) && !OPTIONAL.includes(key))) return null;
  if (REQUIRED.some((key) => !Object.prototype.hasOwnProperty.call(input, key))) return null;

  const valid =
    input.v === 1 &&
    typeof input.attemptId === 'string' &&
    /^[0-9a-f]{16}$/.test(input.attemptId) &&
    OUTCOMES.includes(input.outcome as string) &&
    PHASES.includes(input.phase as string) &&
    validTimings(input.timings) &&
    WALLET_FAMILIES.includes(input.walletFamily as string) &&
    WALLET_SOURCES.includes(input.walletSource as string) &&
    isInt(input.walletCount, 0, 5) &&
    BROWSER_FAMILIES.includes(input.browserFamily as string) &&
    isInt(input.browserVersion, 0, 999) &&
    typeof input.mobile === 'boolean' &&
    FLOWS.includes(input.flow as string) &&
    isInt(input.retry, 0, 5) &&
    (input.apiCode === undefined || (typeof input.apiCode === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(input.apiCode)));
  if (!valid) return null;

  const given = input.timings as Record<string, number>;
  const timings: Record<string, number> = {};
  for (const phase of PHASES) {
    if (given[phase] !== undefined) timings[phase] = given[phase];
  }
  const record: WalletLoginMetric = {
    v: 1,
    attemptId: input.attemptId as string,
    outcome: input.outcome as string,
    phase: input.phase as string,
    timings,
    walletFamily: input.walletFamily as string,
    walletSource: input.walletSource as string,
    walletCount: input.walletCount as number,
    browserFamily: input.browserFamily as string,
    browserVersion: input.browserVersion as number,
    mobile: input.mobile as boolean,
    flow: input.flow as string,
    retry: input.retry as number,
  };
  if (input.apiCode !== undefined) record.apiCode = input.apiCode as string;
  return record;
}

/**
 * A token bucket per process: `burst` records at once, refilled with `perSecond`.
 * Records beyond it are answered 429 and not logged, so a client that floods the
 * route cannot flood the log.
 */
export function createRateLimiter(perSecond: number, burst: number, now?: () => number): () => boolean {
  const clock = now ?? Date.now;
  let tokens = burst;
  let last = clock();
  return function take(): boolean {
    const at = clock();
    tokens = Math.min(burst, tokens + ((at - last) / 1000) * perSecond);
    last = at;
    if (tokens < 1) return false;
    tokens -= 1;
    return true;
  };
}

// The answer to a CORS preflight of the app's POST: the app sends JSON with an
// (empty) Authorization header, which needs the preflight.
export const PREFLIGHT_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'POST, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type',
  'access-control-max-age': '600',
};
