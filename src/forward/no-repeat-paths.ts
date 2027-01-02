// The forwarded reads that must not run twice: a GET of the upstream HTTP
// backend that changes state or uses something up when it is called. Such a
// request is never sent a second time once its connection to the backend was
// made (src/forward/backend-forward.service.ts): a connection that was made
// and closed without an answer byte may have carried a request that ran.
//
// This process names no route of the backend. The list is deployment
// configuration: the one environment value BACKEND_NO_REPEAT_PATHS, read and
// checked at the start (src/main.ts). Its form, also in README.md:
//
// - entries separated by commas; white space and line breaks around an entry
//   are ignored;
// - an entry is a path that starts with `/`, written in lower case, of the
//   segments `a-z`, `0-9`, `.`, `_`, `~` and `-`;
// - a segment `*` stands for exactly one segment;
// - `/**` as the last segment stands for one or more segments below;
// - an entry that starts with `!` is an exception: a path it matches is taken
//   off the list again, whatever else matches it;
// - no query, no `?`, `#` or `%`, no empty segment (so no `//` and no slash at
//   the end), no `.` or `..` segment.
//
// A malformed entry ends the start. While the value is missing or empty the
// safe side holds: every GET and HEAD counts as listed.

export const NO_REPEAT_PATHS_ENV = 'BACKEND_NO_REPEAT_PATHS';

export interface NoRepeatPaths {
  // No value was given: every GET and HEAD counts as listed.
  isEveryRead: boolean;
  listed: string[][];
  excepted: string[][];
}

const SEGMENT = /^[a-z0-9._~-]+$/;

// What is wrong with one entry, or null.
function problemOf(path: string): string | null {
  if (path === '') return 'is empty';
  if (!path.startsWith('/')) return 'does not start with /';
  if (/[?#%]/.test(path)) return 'holds a query, ?, # or %';
  const segments = path.slice(1).split('/');
  if (segments.includes('')) return 'has an empty segment';
  if (segments.some((segment) => segment === '.' || segment === '..')) return 'has a dot segment';
  if (/[A-Z]/.test(path)) return 'is not written in lower case';
  if (segments.slice(0, -1).includes('**')) return 'has ** before its last segment';
  if (segments.some((segment) => segment !== '*' && segment !== '**' && !SEGMENT.test(segment))) {
    return 'has a segment that is not *, ** at the end, or of a-z 0-9 . _ ~ -';
  }
  return null;
}

// Reads the value of BACKEND_NO_REPEAT_PATHS. Throws for a malformed entry,
// with its position and the reason, and with nothing of the value but that
// entry.
export function parseNoRepeatPaths(raw: string | undefined): NoRepeatPaths {
  const list: NoRepeatPaths = { isEveryRead: false, listed: [], excepted: [] };
  if (raw === undefined || raw.trim() === '') return { ...list, isEveryRead: true };
  raw.split(',').forEach((part, index) => {
    const entry = part.trim();
    const isException = entry.startsWith('!');
    const path = isException ? entry.slice(1) : entry;
    const problem = problemOf(path);
    if (problem !== null) throw new Error(`entry ${index + 1} ${JSON.stringify(entry)} ${problem}`);
    (isException ? list.excepted : list.listed).push(path.slice(1).split('/'));
  });
  return list;
}

// The one line the start logs about the list.
export function describeNoRepeatPaths(list: NoRepeatPaths): string {
  if (list.isEveryRead) {
    return `${NO_REPEAT_PATHS_ENV}: not set, no GET or HEAD is sent again once its connection to the backend was made`;
  }
  return `${NO_REPEAT_PATHS_ENV}: ${list.listed.length + list.excepted.length} entries, ${list.excepted.length} of them exceptions`;
}

// The segments of a request target as a backend routes them, or null when
// they cannot be read safely. A router compares without case, takes a slash at
// the end and never sees the query string. It splits the path at its slashes
// first and decodes afterwards, so an escaped slash stays inside its segment
// here too. Repeated slashes are folded and every segment is decoded, which
// lists more than a backend routes, never less. A path with an escape that
// cannot be decoded, or with a dot segment, counts as listed. This process
// refuses most of these spellings before it forwards anything
// (src/http/request-target.ts); the reading here does not depend on that.
function routedSegments(target: string): string[] | null {
  const sent = target.split(/[?#]/)[0].split('/').filter((segment) => segment !== '');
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
export function isNotRepeated(list: NoRepeatPaths, method: string | undefined, target: string): boolean {
  if (method !== 'GET' && method !== 'HEAD') return false;
  if (list.isEveryRead) return true;
  const segments = routedSegments(target);
  if (segments === null) return true;
  if (list.excepted.some((entry) => matchesEntry(entry, segments))) return false;
  return list.listed.some((entry) => matchesEntry(entry, segments));
}
