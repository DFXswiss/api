import { IncomingHttpHeaders, OutgoingHttpHeaders, ServerResponse } from 'http';
import { dropConnectionHeaders } from './connection-headers';
import { sendJson } from './response';

// The check of every request target before routing (README, "Request paths")
// and the headers of every forwarded request (README, "Forwarding headers").

// Percent-encoded slash, dot or backslash in the path is never accepted.
const ENCODED_SEPARATOR = /%(2f|2e|5c)/i;
// A `%` that does not start a complete escape is never accepted. Without this,
// `%%377` decodes to `%77`, a new escape that another decoder reads as `w`.
const MALFORMED_ESCAPE = /%(?![0-9A-Fa-f]{2})/;
const PERCENT_ESCAPE = /%([0-9A-Fa-f]{2})/g;
const UNRESERVED_CHAR = /^[A-Za-z0-9\-._~]$/;
// RFC 3986 3.3 path characters: unreserved, sub-delims, `:`, `@`, `/` and `%`
// (escapes are checked by MALFORMED_ESCAPE), without `;`. Everything else, for
// example a space, `[`, `]`, `|`, a control character or a byte above 0x7e such
// as U+00A0 (trimmed by Node's legacy url.parse), is never accepted.
const PATH_CHARS = /^[A-Za-z0-9\-._~!$&'()*+,=:@%/]*$/;

// The request fields the target check reads and replaces.
export interface RequestTarget {
  url?: string;
}

function splitRequestTarget(url?: string): { path: string; query: string } {
  const raw = url ?? '/';
  const at = raw.indexOf('?');
  if (at < 0) return { path: raw, query: '' };
  return { path: raw.slice(0, at), query: raw.slice(at) };
}

// A path is safe when no upstream can resolve it to a different route than
// the prefix this process routes on.
export function isSafePath(path: string): boolean {
  if (!path.startsWith('/')) return false;
  if (path.includes('//')) return false;
  if (path.includes('\\')) return false;
  // `#` starts a fragment for parseurl/url.parse: `/v1/wallet#x` is
  // `/v1/wallet` there, but not here.
  if (path.includes('#')) return false;
  // `;` starts path parameters that Tomcat, Jetty or Spring strip:
  // `/v1/wallet;x` is `/v1/wallet` there, but not here.
  if (path.includes(';')) return false;
  if (!PATH_CHARS.test(path)) return false;
  if (ENCODED_SEPARATOR.test(path)) return false;
  if (MALFORMED_ESCAPE.test(path)) return false;
  return path.split('/').every((segment) => segment !== '.' && segment !== '..');
}

// RFC 3986 6.2.2.2: a percent-encoded unreserved character equals the
// character itself, so it is decoded before routing. Other escapes stay as is.
export function decodeUnreservedEscapes(path: string): string {
  return path.replace(PERCENT_ESCAPE, (escape: string, hex: string) => {
    const char = String.fromCharCode(parseInt(hex, 16));
    return UNRESERVED_CHAR.test(char) ? char : escape;
  });
}

// True when decoding once more would still change the path, i.e. an escape of
// an unreserved character is left after decoding.
export function hasUnreservedEscape(path: string): boolean {
  return decodeUnreservedEscapes(path) !== path;
}

// Returns the request target that routing and forwarding both use, or null
// when the path must be rejected. The query string is kept unchanged. The path
// is decoded exactly once: the raw path is checked, and the decoded path is
// checked again and must not hold an escape that a second decode would change.
// The rejection is one condition so that the decoded checks, which the
// malformed-escape rule already makes redundant, stay in place as a second
// line without an unreachable branch.
export function canonicalRequestTarget(url?: string): string | null {
  const { path, query } = splitRequestTarget(url);
  const decoded = decodeUnreservedEscapes(path);
  if (!isSafePath(path) || !isSafePath(decoded) || hasUnreservedEscape(decoded)) return null;
  return decoded + query;
}

// The single place where a request target is checked. On success req.url is
// replaced with the canonical target, so every later routing step and the
// forwarded request read the same, already checked string. Both the request
// and the upgrade handler (FrontServerService) call this before any routing
// decision; code after it reads req.url without a missing-URL fallback.
export function applyCanonicalTarget(req: RequestTarget): boolean {
  const canonicalTarget = canonicalRequestTarget(req.url);
  if (canonicalTarget === null) return false;
  req.url = canonicalTarget;
  return true;
}

export function rejectInvalidPath(res: ServerResponse): void {
  sendJson(res, 400, { statusCode: 400, message: 'invalid path' }, 'local');
}

// Client-supplied forwarding headers are dropped; X-Forwarded-For is set from
// the socket address. CF-Connecting-IP is passed through unchanged.
const CLIENT_FORWARDING_HEADERS = ['x-forwarded-for', 'x-real-ip', 'forwarded'];

export interface ForwardedRequest {
  headers: IncomingHttpHeaders;
  socket?: { remoteAddress?: string };
}

export function forwardHeaders(req: ForwardedRequest, host: string): OutgoingHttpHeaders {
  const headers: OutgoingHttpHeaders = { ...req.headers };
  for (const name of CLIENT_FORWARDING_HEADERS) delete headers[name];
  dropConnectionHeaders(headers, req.headers.connection);
  headers.host = host;
  const remoteAddress = req.socket?.remoteAddress;
  if (remoteAddress !== undefined) headers['x-forwarded-for'] = remoteAddress;
  return headers;
}
