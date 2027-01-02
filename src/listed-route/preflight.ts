import { OutgoingHttpHeaders } from 'http';
import { EXACT_GET_PATHS, RequestLine } from './allowlist';

// The CORS preflight of a GET this process fills itself. The app sends
// `Authorization` (empty without a session) and `Content-Type` with every GET,
// so a browser asks with OPTIONS before each of them. Answered here, the
// preflight needs the upstream HTTP backend as little as the GET that follows.

// A preflight names the method of the request it asks for. Only the preflight
// of a GET is answered here; every other OPTIONS is forwarded.
export const PREFLIGHT_REQUEST_METHOD = 'GET';

// The exact paths are opened by a navigation, which sends no preflight: their
// OPTIONS stays forwarded.
export function isPreflightPath(path: string): boolean {
  return !EXACT_GET_PATHS.includes(path);
}

export function isGetPreflight(req: RequestLine): boolean {
  return req.method === 'OPTIONS' && req.headers['access-control-request-method'] === PREFLIGHT_REQUEST_METHOD;
}

// The headers the upstream HTTP backend gives the same preflight, so that a
// browser sees no difference: every origin, its fixed list of methods, the
// requested headers as they were sent (none when none was requested), no
// max-age, and an empty body with its length.
export function preflightHeaders(req: RequestLine): OutgoingHttpHeaders {
  const requested = req.headers['access-control-request-headers'] ?? '';
  const allowed = requested === '' ? {} : { 'access-control-allow-headers': requested };
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET,HEAD,PUT,PATCH,POST,DELETE',
    vary: 'Access-Control-Request-Headers',
    ...allowed,
    'access-control-expose-headers': 'content-disposition,age',
    'content-length': '0',
    'x-front-api': 'local',
  };
}
