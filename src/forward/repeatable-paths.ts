// The forwarded reads that may be sent a second time after their connection to
// the upstream HTTP backend was made and closed without an answer byte
// (src/forward/backend-forward.service.ts). Such a request may have run, so it
// is sent again only when its path is on this list: the paths that were checked
// as reading only. Every other read gets the 503. A path that was forgotten, or
// that is new, is therefore never sent twice.
//
// This process names no route of the backend. The list is deployment
// configuration: the one environment value BACKEND_REPEATABLE_READS, read
// and checked at the start (src/main.ts). Its form, also in README.md:
//
// - entries separated by commas; white space and line breaks around an entry
//   are ignored;
// - an entry is a path that starts with `/`, written exactly as the clients
//   send it, of segments of `A-Z`, `a-z`, `0-9`, `.`, `_`, `~` and `-`; upper
//   and lower case are different, and two entries that differ only in case are
//   two entries;
// - a segment `*` stands for exactly one segment;
// - `/**` as the last segment stands for one or more segments below;
// - no exception: an entry that starts with `!` is malformed;
// - no query, no `?`, `#` or `%`, no empty segment (so no `//` and no slash at
//   the end), no `.` or `..` segment;
// - no empty entry (so no comma at the end) and no entry twice.
//
// A malformed entry ends the start. While the value is missing or empty the
// list is empty: no GET or HEAD is sent again once its connection was made. The list
// allows a GET and a HEAD (LISTABLE_METHODS). An OPTIONS without a body is not
// on it: it is sent again like a listed read on every path, whatever the list
// holds (SENT_LIKE_LISTED_METHODS); the backend's answer to a preflight is
// known to write nothing.
//
// A request is compared as it was sent, and only a path that is plainly the
// listed one is on the list: the list allows something, so a spelling that
// might reach another route must not match.

export const REPEATABLE_PATHS_ENV = 'BACKEND_REPEATABLE_READS';

export interface RepeatablePaths {
  entries: string[][];
}

// What a fixed segment of an entry may hold, and what a segment of a request
// may hold to be compared with one or to stand for `*` or below `/**`.
const SEGMENT = /^[A-Za-z0-9._~-]+$/;
// The methods whose path the list can allow. This is the one place that says
// so.
export const LISTABLE_METHODS = ['GET', 'HEAD'];
// The methods that are sent again like a listed read whatever the list holds,
// also while the value is missing. This is the one place that says so. It
// holds for a request without a body only: the forward never sends a request
// with a body again.
export const SENT_LIKE_LISTED_METHODS = ['OPTIONS'];

// What is wrong with one entry, or null.
function problemOf(entry: string): string | null {
  if (entry === '') return 'is empty';
  if (entry.startsWith('!')) return 'is an exception, which this list does not have';
  if (!entry.startsWith('/')) return 'does not start with /';
  if (/[?#%]/.test(entry)) return 'holds a query, ?, # or %';
  const segments = entry.slice(1).split('/');
  if (segments.includes('')) return 'has an empty segment';
  if (segments.some((segment) => segment === '.' || segment === '..')) return 'has a dot segment';
  if (segments.slice(0, -1).includes('**')) return 'has ** before its last segment';
  if (segments.some((segment) => segment !== '*' && segment !== '**' && !SEGMENT.test(segment))) {
    return 'has a segment that is not *, ** at the end, or of A-Z a-z 0-9 . _ ~ -';
  }
  return null;
}

// Reads the value of BACKEND_REPEATABLE_READS. Throws for a malformed
// entry, with its position and the reason, and with nothing of the value but
// that entry.
export function parseRepeatablePaths(raw: string | undefined): RepeatablePaths {
  const list: RepeatablePaths = { entries: [] };
  if (raw === undefined || raw.trim() === '') return list;
  const seen: string[] = [];
  raw.split(',').forEach((part, index) => {
    const entry = part.trim();
    const first = seen.indexOf(entry);
    const problem = problemOf(entry) ?? (first === -1 ? null : `is entry ${first + 1} once more`);
    if (problem !== null) throw new Error(`entry ${index + 1} ${JSON.stringify(entry)} ${problem}`);
    seen.push(entry);
    list.entries.push(entry.slice(1).split('/'));
  });
  return list;
}

// The one line the start logs about the list, in a fixed wording a deployment
// can check its rollout against: the name of the value and the number of the
// entries that were accepted, 0 while the value is missing or empty.
export function describeRepeatablePaths(list: RepeatablePaths): string {
  return `${REPEATABLE_PATHS_ENV}: entries accepted: ${list.entries.length}`;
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
  const isPlain = segments.every((segment) => SEGMENT.test(segment) && segment !== '.' && segment !== '..');
  return isPlain ? segments : null;
}

// A fixed segment of an entry must be the segment of the request, letter for
// letter: an entry is written as the clients send the path, with its
// upper-case letters, and a request in another spelling is not on the list.
// Nothing is folded. `*` and what is below `/**` stand for any plain segment,
// in upper or lower case.
function matchesEntry(entry: string[], segments: string[]): boolean {
  const isBelow = entry[entry.length - 1] === '**';
  const fixed = isBelow ? entry.slice(0, -1) : entry;
  const hasLength = isBelow ? segments.length > fixed.length : segments.length === fixed.length;
  return hasLength && fixed.every((part, index) => part === '*' || part === segments[index]);
}

// Whether a forwarded read may be sent again after its connection was made:
// a GET or HEAD whose path is on the list. A HEAD counts as the GET of its
// path. No other method is listed (LISTABLE_METHODS).
export function isRepeatableRead(list: RepeatablePaths, method: string | undefined, target: string): boolean {
  if (!LISTABLE_METHODS.includes(method as string)) return false;
  const segments = sentSegments(target);
  if (segments === null) return false;
  return list.entries.some((entry) => matchesEntry(entry, segments));
}

// Whether a forwarded request without a body is sent again like a listed read
// after its connection was made: a GET or HEAD whose path is on the list, and
// every OPTIONS.
export function isSentLikeListed(list: RepeatablePaths, method: string | undefined, target: string): boolean {
  return SENT_LIKE_LISTED_METHODS.includes(method as string) || isRepeatableRead(list, method, target);
}
