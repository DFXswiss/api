// The maximum response time of an endpoint (docs/response-time-rule.md). This is
// the one place that defines the default: the code imports it, and the scripts
// read it from the text of this file (scripts/response-times/maximum.js), so
// both definitions keep their form.
export const DEFAULT_MAX_RESPONSE_MS = 500;

// The listed endpoints with another maximum than the default, by the name of
// their row, for example `'GET /version': 800,`. The row in
// docs/response-times.csv has the same maximum and its reason;
// scripts/response-times/check.js is red when the two differ.
export const ENDPOINT_MAX_RESPONSE_MS: Record<string, number> = {};

// The longest delay of a timer of Node.js, which runs a longer one after 1 ms.
export const LONGEST_TIMER_MS = 2 ** 31 - 1;

// A HEAD request has no row of its own: it has the maximum of the GET. The
// result is the delay of a timer, so an entry no timer can keep, which check.js
// refuses, gives the default instead of a deadline after 1 ms.
export function maxResponseMs(endpoint: string): number {
  const own = ENDPOINT_MAX_RESPONSE_MS[endpoint.replace(/^HEAD /, 'GET ')] ?? DEFAULT_MAX_RESPONSE_MS;
  return Number.isInteger(own) && own > 0 && own <= LONGEST_TIMER_MS ? own : DEFAULT_MAX_RESPONSE_MS;
}
