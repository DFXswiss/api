import { IncomingMessage, ServerResponse } from 'http';
import { CACHE_PREFIXES, DERIVED_GET_PATHS, EXACT_GET_PATHS, requestPath } from '../listed-route/allowlist';
import { WALLET_LOGIN_METRICS_PATH } from '../wallet-login-metrics/wallet-login-metrics';

// What this process forwards has one name per upstream: a forwarded route is
// never named here.
export const FORWARDED_WALLET = 'ANY /v1/wallet/*';
export const FORWARDED_BACKEND = 'ANY /*';
// A request forwarded to BACKEND_URL that waited for the backend: a connection
// failed before a first answer byte and the request was asked again inside the
// retry window (src/forward/backend-forward.service.ts). What the request did
// gives it this name, never its path. Its row has a maximum of its own that
// covers the window; every other forwarded request keeps FORWARDED_BACKEND
// (docs/response-time-rule.md, item 3).
export const WAITED_BACKEND = 'WAITED /*';
// The same for a request forwarded to WALLET_API_URL that waited for that
// upstream: its connection was never made and it was asked again inside the
// retry window (src/wallet/wallet-forward.service.ts). Every other request
// forwarded there keeps FORWARDED_WALLET.
export const WAITED_WALLET = 'WAITED /v1/wallet/*';

const NAMED_PATHS = [...EXACT_GET_PATHS, ...CACHE_PREFIXES, ...DERIVED_GET_PATHS, WALLET_LOGIN_METRICS_PATH];

// The name of a listed request: its path, or `<prefix>/*` for a nested path
// that only the swagger snapshot lists. `url` is the target checked by
// applyCanonicalTarget.
export function listedEndpoint(req: IncomingMessage): string {
  const path = requestPath(req.url as string);
  if (NAMED_PATHS.includes(path)) return `${req.method} ${path}`;
  return `${req.method} ${CACHE_PREFIXES.find((prefix) => path.startsWith(prefix + '/'))}/*`;
}

export interface RequestTime {
  endpoint: string;
}

const eventStreams = new WeakSet<ServerResponse>();

// The headers given to writeHead cannot be read back, so whoever answers with
// an event stream says so.
export function markEventStream(res: ServerResponse): void {
  eventStreams.add(res);
}

// Logs one line per request when its response closes: the time from the request
// line and headers received to the last byte of the answer handed to the
// transport (docs/response-time-rule.md, item 1), with the endpoint the caller names
// and nothing the client sent but the method. `aborted`: the connection closed
// before the last byte. `stream`: the time an event stream stayed open, whoever
// closed it, which is no answer time.
export function recordRequestTime(req: IncomingMessage, res: ServerResponse): RequestTime {
  const startedAt = process.hrtime.bigint();
  const requestTime = { endpoint: `${req.method} unmatched` };
  let endedAt: bigint | undefined;
  res.on('finish', () => {
    endedAt = process.hrtime.bigint();
  });
  res.on('close', () => {
    const duration = Number((endedAt ?? process.hrtime.bigint()) - startedAt) / 1e6;
    const closedEnd = endedAt === undefined ? ' aborted' : '';
    const end = eventStreams.has(res) ? ' stream' : closedEnd;
    console.error(
      `response-time ${new Date().toISOString()} ${duration.toFixed(3)}ms ${res.statusCode} ${requestTime.endpoint}${end}`,
    );
  });
  return requestTime;
}
