// The forwarded reads that must not run twice: a GET of the upstream HTTP
// backend that changes state or uses up a one-time code when it is called.
// Such a request is never sent a second time once its connection to the backend
// was made (src/forward/backend-forward.service.ts): a connection that was made
// and closed without an answer byte may have carried a request that ran.
//
// The list is static and stands here alone. It was read from the controllers
// of the upstream HTTP backend at its commit 298a725; the place behind each
// entry is the file and line of the route there. A marker in the backend's
// OpenAPI document, from which this list could be read, is later work.
//
// How the backend builds its paths (its main.ts): no global prefix, the version
// in the URI, `/v1` for every controller without a version of its own, and no
// version segment for a route that is version-neutral.
//
// An entry is a lower-case path. `*` stands for exactly one segment (a route
// parameter), and `**` at the end for one or more segments below the entry.
export const NEVER_REPEATED_PATHS: readonly string[] = [
  // Signs in with the one-time code of a mail link.
  // subdomains/generic/user/models/auth/auth.controller.ts:152
  '/v1/auth/mail/redirect',
  // Creates a sign-in, and signs in by its key.
  // subdomains/generic/user/models/auth/auth-lnurl.controller.ts:24, :33
  '/v1/lnurla',
  '/v1/lnurla/**',
  // Starts, activates or settles a payment.
  // subdomains/generic/forwarding/controllers/lnurlp-forward.controller.ts:23, :49, :61, :68
  '/v1/lnurlp/**',
  // The same start of a payment, version-neutral.
  // subdomains/generic/forwarding/controllers/payment-forward.controller.ts:23
  '/pl',
  // Creates a payment of a payment link.
  // subdomains/core/payment-link/controllers/payment-link.controller.ts:242, :569
  '/v1/paymentlink/payment',
  '/v1/plp',
  // Hands out an export by its one-time key and deletes it.
  // subdomains/core/history/controllers/transaction.controller.ts:235
  '/v1/transaction/csv',
  // subdomains/core/history/controllers/history.controller.ts:131
  '/v1/history/csv',
  // Starts a search at an external provider.
  // integration/ikna/controllers/ikna.controller.ts:25
  '/v1/ikna/bfs/**',
  // Confirms a registration by the code of a mail link.
  // subdomains/supporting/realunit/controllers/realunit-buy.controller.ts:379
  '/v1/realunit/confirm-aktionariat',
  // Talks to a bank over its key exchange.
  // integration/bank/controllers/hbl.controller.ts:52, :84, :109
  '/v1/hbl/**',
  // Reads that create what they do not find.
  // subdomains/core/history/controllers/transaction.controller.ts:452, :379
  '/v1/transaction/*/refund',
  '/v1/transaction/uid/*/*/refund',
  // subdomains/core/sell-crypto/route/sell.controller.ts:95
  '/v1/sell/address-check',
  // app.controller.ts:142, :155
  '/v1/app',
  '/v1/app/*',
];

// Paths an entry above with `*` would take, which the backend routes to a
// handler of their own that only reads (app.controller.ts:103, :120, both
// registered before the route with the parameter).
export const REPEATED_PATHS: readonly string[] = ['/v1/app/announcements', '/v1/app/advertisements'];

const segmentsOf = (path: string): string[] => path.split('/').filter((segment) => segment !== '');
const NEVER_REPEATED = NEVER_REPEATED_PATHS.map(segmentsOf);
const REPEATED = REPEATED_PATHS.map(segmentsOf);

// The segments of a request target as the router of the backend compares them,
// or null when they cannot be read safely. That router (Express, not case
// sensitive, not strict) compares without case and takes a slash at the end;
// the query string is no part of the path. It splits the path at its slashes
// first and then decodes a parameter, so an escaped slash stays inside its
// segment here too. It compares a fixed segment as it was sent, so decoding
// every segment here lists more than the backend routes, never less. Repeated
// slashes are folded for the same reason. A path with an escape that cannot be
// decoded, or with a dot segment, counts as listed. This process refuses most
// of these spellings before it forwards anything (src/http/request-target.ts:
// `//`, a dot segment, an escaped slash, dot or backslash are a local 400, and
// an escaped letter is decoded before routing); the reading here does not
// depend on that.
function routedSegments(target: string): string[] | null {
  const sent = segmentsOf(target.split(/[?#]/)[0]);
  try {
    const segments = sent.map((segment) => decodeURIComponent(segment).toLowerCase());
    return segments.some((segment) => segment === '.' || segment === '..') ? null : segments;
  } catch {
    return null;
  }
}

function matchesEntry(entry: string[], segments: string[]): boolean {
  const isBelow = entry[entry.length - 1] === '**';
  const fixed = isBelow ? entry.slice(0, -1) : entry;
  const hasLength = isBelow ? segments.length > fixed.length : segments.length === fixed.length;
  return hasLength && fixed.every((part, index) => part === '*' || part === segments[index]);
}

// Whether a forwarded request must not run twice. An OPTIONS runs no handler
// of the backend, so it is never listed; a HEAD runs the handler of the GET and
// counts as one. Every other method is never sent again anyway
// (isRetryableForward).
export function isNeverRepeated(method: string | undefined, target: string): boolean {
  if (method !== 'GET' && method !== 'HEAD') return false;
  const segments = routedSegments(target);
  if (segments === null) return true;
  if (REPEATED.some((entry) => matchesEntry(entry, segments))) return false;
  return NEVER_REPEATED.some((entry) => matchesEntry(entry, segments));
}
