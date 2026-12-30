'use strict';

/*
 * The maximum response time of an endpoint: the last two columns of its row in docs/response-times.csv (`max_ms` and
 * `max_reason`). The default stands only in src/config/response-time.ts and is read from the text of that file, because
 * the scripts run also without an install and without a build.
 */

const fs = require('node:fs');
const path = require('node:path');

const SOURCE = 'src/config/response-time.ts';
const ROOT = path.resolve(__dirname, '../..');
const WHOLE = /^[1-9]\d*$/;
// The longest delay of a timer of Node.js, which runs a longer one after 1 ms: the deadline of a route is such a timer
// (LONGEST_TIMER_MS of SOURCE). No lower limit: how long an endpoint may take is what its reason has to justify.
const LONGEST_MS = 2 ** 31 - 1;
const isMaximum = (max) => WHOLE.test(max) && Number(max) <= LONGEST_MS;

// The default and the endpoints with another maximum at run time.
function readMaxima(root) {
  const text = fs.readFileSync(path.join(root, SOURCE), 'utf8');
  const found = /^export const DEFAULT_MAX_RESPONSE_MS = ([1-9]\d*);$/m.exec(text);
  if (!found) throw new Error(`${SOURCE} has no DEFAULT_MAX_RESPONSE_MS`);
  const table = /^export const ENDPOINT_MAX_RESPONSE_MS: Record<string, number> = \{([^}]*)\};$/m.exec(text);
  if (!table) throw new Error(`${SOURCE} has no ENDPOINT_MAX_RESPONSE_MS`);

  const endpoints = new Map();
  for (const line of table[1].split('\n').map((it) => it.replace(/(?:^|\s)\/\/.*/, '').trim())) {
    if (!line) continue;
    const entry = /^'([^']+)': ([1-9]\d*),$/.exec(line);
    if (!entry) throw new Error(`cannot read an entry of ENDPOINT_MAX_RESPONSE_MS in ${SOURCE}: ${line}`);
    endpoints.set(entry[1], Number(entry[2]));
  }
  return { defaultMs: Number(found[1]), endpoints };
}

let own;
// The default of this repository, read once.
const defaultMaximum = () => (own ??= readMaxima(ROOT).defaultMs);

// The maximum a row names, or the default while it names none that is valid.
const maximumOf = (max, defaultMs = defaultMaximum()) => (isMaximum(max ?? '') ? Number(max) : defaultMs);

// What is wrong with the maximum of a row, or undefined.
function problemOf(max, reason, defaultMs = defaultMaximum()) {
  if (!max) return 'no maximum response time (max_ms)';
  if (!WHOLE.test(max)) return `the maximum ${max} is not a positive whole number of milliseconds`;
  if (!isMaximum(max)) return `the maximum ${max} is above ${LONGEST_MS} ms, the longest delay of a Node.js timer`;
  if (Number(max) > defaultMs && !reason?.trim()) {
    return `a maximum of ${max} ms, above the default of ${defaultMs} ms, without a reason (max_reason)`;
  }
  // The file is split at commas and knows no quotes.
  if (/[",\r\n]/.test(reason ?? '')) return 'a reason with a comma, a quote or a line break';
  return undefined;
}

module.exports = { SOURCE, defaultMaximum, maximumOf, problemOf, readMaxima };
