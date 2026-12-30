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

// A HEAD request has no row of its own: it has the maximum of the GET.
export function maxResponseMs(endpoint: string): number {
  return ENDPOINT_MAX_RESPONSE_MS[endpoint.replace(/^HEAD /, 'GET ')] ?? DEFAULT_MAX_RESPONSE_MS;
}
