// The forwarded reads that may be sent a second time after their connection to
// the upstream HTTP backend was made and closed without an answer byte
// (src/forward/backend-forward.service.ts). Such a request may have run, so it
// is sent again only when its path is on this list: the paths that were checked
// as reading only. Every other read gets the 503. A path that was forgotten, or
// that is new, is therefore never sent twice.
//
// This process names no route of the backend. The list is deployment
// configuration: the one environment value BACKEND_REPEATABLE_READ_PATHS, read
// and checked at the start (src/main.ts). Its form, also in README.md:
//
// - entries separated by commas; white space and line breaks around an entry
//   are ignored;
// - an entry is a path that starts with `/`, written in lower case, of the
//   segments `a-z`, `0-9`, `.`, `_`, `~` and `-`;
// - a segment `*` stands for exactly one segment;
// - `/**` as the last segment stands for one or more segments below;
// - no exception: an entry that starts with `!` is malformed;
// - no query, no `?`, `#` or `%`, no empty segment (so no `//` and no slash at
//   the end), no `.` or `..` segment.
//
// A malformed entry ends the start. While the value is missing or empty the
// list is empty: no read is sent again once its connection was made.
//
// A request is compared as it was sent, and only a path that is plainly the
// listed one is on the list: the list allows something, so a spelling that
// might reach another route must not match.

export const REPEATABLE_PATHS_ENV = 'BACKEND_REPEATABLE_READ_PATHS';

export interface RepeatablePaths {
  entries: string[][];
}

const SEGMENT = /^[a-z0-9._~-]+$/;
// What a segment of a request may hold to stand for `*` or below `/**`.
const SENT_SEGMENT = /^[A-Za-z0-9._~-]+$/;
const METHODS = ['GET', 'HEAD', 'OPTIONS'];

// What is wrong with one entry, or null.
function problemOf(entry: string): string | null {
  if (entry === '') return 'is empty';
  if (entry.startsWith('!')) return 'is an exception, which this list does not have';
  if (!entry.startsWith('/')) return 'does not start with /';
  if (/[?#%]/.test(entry)) return 'holds a query, ?, # or %';
  const segments = entry.slice(1).split('/');
  if (segments.includes('')) return 'has an empty segment';
  if (segments.some((segment) => segment === '.' || segment === '..')) return 'has a dot segment';
  if (/[A-Z]/.test(entry)) return 'is not written in lower case';
  if (segments.slice(0, -1).includes('**')) return 'has ** before its last segment';
  if (segments.some((segment) => segment !== '*' && segment !== '**' && !SEGMENT.test(segment))) {
    return 'has a segment that is not *, ** at the end, or of a-z 0-9 . _ ~ -';
  }
  return null;
}

// Reads the value of BACKEND_REPEATABLE_READ_PATHS. Throws for a malformed
// entry, with its position and the reason, and with nothing of the value but
// that entry.
export function parseRepeatablePaths(raw: string | undefined): RepeatablePaths {
  const list: RepeatablePaths = { entries: [] };
  if (raw === undefined || raw.trim() === '') return list;
  raw.split(',').forEach((part, index) => {
    const entry = part.trim();
    const problem = problemOf(entry);
    if (problem !== null) throw new Error(`entry ${index + 1} ${JSON.stringify(entry)} ${problem}`);
    list.entries.push(entry.slice(1).split('/'));
  });
  return list;
}

// The one line the start logs about the list.
export function describeRepeatablePaths(list: RepeatablePaths): string {
  if (list.entries.length === 0) {
    return `${REPEATABLE_PATHS_ENV}: not set, no read is sent again once its connection to the backend was made`;
  }
  return `${REPEATABLE_PATHS_ENV}: ${list.entries.length} entries`;
}

// The segments of a request target as it was sent, without its query string,
// or null when the path is not plainly one a list entry can name: it does not
// start with `/`, has an empty segment (`//`, a slash at the end, the root), a
// dot segment, a percent escape or any character outside letters, digits, `.`,
// `_`, `~` and `-`. Nothing is decoded, folded or changed in case.
function sentSegments(target: string): string[] | null {
  const path = target.split(/[?#]/)[0];
  if (!path.startsWith('/')) return null;
  const segments = path.slice(1).split('/');
  const isPlain = segments.every((segment) => SENT_SEGMENT.test(segment) && segment !== '.' && segment !== '..');
  return isPlain ? segments : null;
}

// A fixed segment of an entry must be the segment of the request, letter for
// letter. Entries are written in lower case, so a request with an upper-case
// letter in such a segment is not on the list. `*` and what is below `/**`
// stand for any plain segment, in upper or lower case.
function matchesEntry(entry: string[], segments: string[]): boolean {
  const isBelow = entry[entry.length - 1] === '**';
  const fixed = isBelow ? entry.slice(0, -1) : entry;
  const hasLength = isBelow ? segments.length > fixed.length : segments.length === fixed.length;
  return hasLength && fixed.every((part, index) => part === '*' || part === segments[index]);
}

// Whether a forwarded read may be sent again after its connection was made:
// a GET, HEAD or OPTIONS whose path is on the list. The list decides for an
// OPTIONS as for a GET, and a HEAD counts as the GET of its path. Every other
// method is never sent again anyway (isRetryableForward).
export function isRepeatableRead(list: RepeatablePaths, method: string | undefined, target: string): boolean {
  if (!METHODS.includes(method as string)) return false;
  const segments = sentSegments(target);
  if (segments === null) return false;
  return list.entries.some((entry) => matchesEntry(entry, segments));
}
