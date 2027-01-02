'use strict';

/*
 * Renews the list of docs/response-times.csv: one row per endpoint with its last measured response time and its maximum
 * (docs/response-time-rule.md). A measured time is added as a new file beside it, so that two branches never conflict
 * there (scripts/heavy-runs/entries.js); the maximum and its reason stand in the CSV file alone.
 *
 *   node scripts/response-times/update.js [file ...]   renew the file from recorded requests ("-" reads stdin)
 *   node scripts/response-times/update.js --keep-production [file ...]   the same for records of a test VM (below)
 *   node scripts/response-times/update.js --check      fail when the list has not the rows this script writes
 *   node scripts/response-times/update.js --show       print the list with its entries
 *   node scripts/response-times/update.js --into-file ...   for the nightly measuring run alone (heavy-runs/fold.js):
 *                                                      enter the records into the CSV file
 *   node scripts/response-times/update.js --new        likewise: give it a row for each only an entry has
 *   node scripts/response-times/update.js --ignore '<endpoint>' <time>   ignores the row until then, at most 30 days ahead
 *   node scripts/response-times/update.js --unignore '<endpoint>'        ends that
 *   node scripts/response-times/update.js --max '<endpoint>' <ms> ['<reason>']   sets the maximum of the endpoint; one
 *                                                      above the default needs a reason, without comma and quote. One this
 *                                                      process answers itself has it in src/config/response-time.ts too
 *
 * A record starts a log line or stands directly behind what the server itself writes there (BEFORE); the line may be
 * plain text or one JSON object per line with the text in `line`, as a log store exports it:
 *
 *   response-time 2026-01-31T08:58:08.537Z 18.042ms 200 GET /v1/example/{id}
 *
 * The record of a page names no method (`200 /example/{id}`), but like that of an endpoint the pattern of the route,
 * never the path that was opened.
 *
 * A newer record replaces the row (of two of the same millisecond the slower one counts), a row without a newer one
 * stays, an endpoint the code adds gets a row with the default maximum, and a row whose endpoint left the code goes. An
 * endpoint without a record keeps `0,0`. Only endpoints the code registers (routes.js) reach the file, so no path a client sent can. Not
 * taken, but counted in the output: a refused or failed request (a status below 200 or from 400), which did not do the
 * work of its endpoint, one that ended `aborted` or was an open `stream`, a name without a row (a HEAD request,
 * `<method> unmatched`, a removed endpoint) and a time that does not exist or is still to come (the clock of the server
 * ahead of this one). How many of them took longer than the maximum of their endpoint (the default without a row) is a
 * line of its own, so the file never hides them silently; an open stream is not among those, its time is no answer time.
 *
 * With --keep-production, as the nightly measuring run enters its records (.agent/measuring.json), a value over the
 * maximum of its row that Production gave stays: a test VM answers from stand-ins, so a faster value there says nothing
 * against it. docs/production-values.csv holds these values in the form of the first three columns, entered by hand from
 * the log of Production. Such a row stays as it is, also its `ignored_until`, unless the record was slower than Production, and the
 * output names it with both values. A record entered without this option replaces it as before.
 */

const fs = require('node:fs');
const path = require('node:path');
const { TIMES, readList, write } = require('../heavy-runs/entries');
const { fold, giveLines, giveOwn } = require('../heavy-runs/fold');
const { ignoreOf, isHeader } = require('../heavy-runs/run');
const { defaultMaximum, maximumOf, problemOf } = require('./maximum');
const { listEndpoints } = require('./routes');

const ROOT = path.resolve(__dirname, '../..');
const FILE = path.join(ROOT, 'docs', 'response-times.csv');
const HEADER = TIMES.header;
// The columns without the maximum: the form of PRODUCTION, and of a list from before 2026-12-30.
const RUNS = 'endpoint,duration_ms,measured_at,ignored_until';
const PRODUCTION = 'production-values.csv'; // beside the file
const LOCK_WAIT_MS = 10_000;

const TIME = String.raw`\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z`;
// `?` and `=` for a listed target with a query (QUERY_GET_TARGETS of src/listed-route/allowlist.ts): the code names it,
// and only a name the code registers reaches the file.
const ENDPOINT = String.raw`(?:[A-Z-]+ )?/[\w/{}.*?=-]*`;
// What the server writes in front of a record: nothing, the prefix of Nest's logger or morgan's access line. A record
// anywhere else in a line is text a client may have sent (a user agent, a body in a trace), so it does not count. What
// no reader can tell is a line break a client sent and a server wrote raw into a plain-text log; in a JSON line it can.
const BEFORE = String.raw`(?:\[Nest\] \d+\s+- [\d/.,:\s]+(?:[AP]M\s+)?LOG \[RequestTime\] |[A-Z-]+ \S+ (?:\d{3}|-) (?:[\d.]+|-) ms - (?:\d+|-) )?`;
// The name ends at a space or at the end of the line, so a path with another character is no record instead of a
// shorter path.
const RECORD = new RegExp(
  `^${BEFORE}response-time (${TIME}) (\\d{1,12}(?:\\.\\d+)?)ms ([1-9]\\d{2}) (${ENDPOINT}|[A-Z-]+ unmatched)(?: (aborted|stream))?(?=\\s|$)`,
);
// eslint-disable-next-line no-control-regex -- the colour codes of a terminal
const COLOUR = /\x1b\[[0-9;]*m/g;
const ROW = new RegExp(`^(${ENDPOINT}),(?:(\\d+\\.\\d),(${TIME})|0,0)(?:,([^,]*)(?:,([1-9]\\d*)?,([^,"]*))?)?$`);
const EMPTY = { duration: '', measuredAt: '', until: '', max: '', reason: '' };

const pathOf = (endpoint) => endpoint.slice(endpoint.indexOf('/'));
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const byPath = (a, b) => compare(pathOf(a), pathOf(b)) || compare(a, b);

// One decimal, and never a value over the maximum that reads as one within it.
function formatDuration(ms, max) {
  const rounded = ms.toFixed(1);
  return ms > max && Number(rounded) <= max ? (max + 0.1).toFixed(1) : rounded;
}

const isOver = (row) => Number(row.duration) > maximumOf(row.max);

function parseCsv(text) {
  const [header, ...lines] = text.split('\n');
  if (header !== HEADER && !isHeader(header, RUNS)) throw new Error(`the first line must be ${HEADER}`);
  if (lines.pop() !== '') throw new Error('the file must end with a line break');

  const rows = new Map();
  for (const line of lines) {
    const match = ROW.exec(line);
    if (!match || (match[3] && !isPastTime(match[3]))) throw new Error(`not a row: ${line}`);
    if (rows.has(match[1])) throw new Error(`two rows for ${match[1]}`);
    const [, endpoint, duration = '', measuredAt = '', until = '', max = '', reason = ''] = match;
    rows.set(endpoint, { duration, measuredAt, until, max, reason });
  }
  return rows;
}

function formatCsv(rows) {
  const lines = [...rows].map(
    ([endpoint, row]) =>
      `${endpoint},${row.duration || 0},${row.measuredAt || 0},${row.until},${row.max},${row.reason}`,
  );
  return `${[HEADER, ...lines].join('\n')}\n`;
}

// The text of a log line, also of one a log store wrapped into a JSON object.
function textOf(line) {
  if (!line.startsWith('{')) return line;
  try {
    return String(JSON.parse(line).line);
  } catch {
    return line;
  }
}

// A day that does not exist (30 February) is moved by Date instead of refused; a time in the future could never be
// replaced by a later record.
function isPastTime(time, now = Date.now()) {
  const date = new Date(time);
  return !Number.isNaN(date.getTime()) && date.toISOString() === time && date.getTime() <= now;
}

function parseRecords(text) {
  const records = [];
  for (const line of text.split('\n')) {
    const match = RECORD.exec(textOf(line).replace(COLOUR, ''));
    if (!match) continue;
    records.push({
      measuredAt: match[1],
      ms: Number(match[2]),
      status: Number(match[3]),
      endpoint: match[4],
      end: match[5] ?? '',
    });
  }
  return records;
}

// Whether the request did the work of its endpoint and ended.
const isCounted = (record) => record.status >= 200 && record.status < 400 && !record.end;

// The records without those that may not replace a value of Production over the maximum of its row: the row still holds
// that value, or a slower one entered since, and the record is no slower than Production was, both as the file writes
// them. A record that is not newer than its row, or whose time lies ahead of `now`, replaces nothing anyway, so it is not
// named either; `renew` gets the same `now`, or a record that is ahead here and past there would replace the value.
function withoutKept(records, rows, production, { now, log }) {
  return records.filter((record) => {
    const row = rows.get(record.endpoint);
    const real = production.get(record.endpoint);
    if (!row || !real || !isCounted(record) || !isPastTime(record.measuredAt, now)) return true;
    const max = maximumOf(row.max);
    if (Number(real.duration) <= max) return true;
    const isHeld = row.measuredAt === real.measuredAt || Number(row.duration) > Number(real.duration);
    const duration = formatDuration(record.ms, max);
    if (!isHeld || record.measuredAt <= row.measuredAt || Number(duration) > Number(real.duration)) return true;
    log(`production value kept: ${record.endpoint}: ${row.duration} ms, test VM ${duration} ms`);
    return false;
  });
}

function renew(rows, endpoints, records, now = Date.now()) {
  const rowOf = (endpoint) => {
    const row = rows.get(endpoint) ?? EMPTY;
    return { ...row, max: row.max || String(defaultMaximum()) };
  };
  const next = new Map([...endpoints].sort(byPath).map((endpoint) => [endpoint, rowOf(endpoint)]));
  // A HEAD request has no row, but the maximum of the GET.
  const maximumFor = (endpoint) => maximumOf(next.get(endpoint.replace(/^HEAD /, 'GET '))?.max);
  const renewed = new Set();
  const skipped = { incomplete: 0, slow: 0, time: 0, unknown: 0 };

  for (const record of records) {
    const row = next.get(record.endpoint);
    const isComplete = isCounted(record);
    const isPast = isPastTime(record.measuredAt, now);
    if (row && isComplete && isPast) {
      // Of two records of one millisecond the slower one counts, whatever the order of the lines.
      const isSameTime = record.measuredAt === row.measuredAt;
      if (record.measuredAt > row.measuredAt || (isSameTime && record.ms > Number(row.duration))) {
        const duration = formatDuration(record.ms, maximumOf(row.max));
        next.set(record.endpoint, { ...row, duration, measuredAt: record.measuredAt });
        renewed.add(record.endpoint);
      }
      continue;
    }
    skipped[!isPast ? 'time' : isComplete ? 'unknown' : 'incomplete'] += 1;
    if (record.end !== 'stream' && record.ms > maximumFor(record.endpoint)) skipped.slow += 1;
  }
  // A new value within the maximum ends the ignoring of its row: the last one, whatever the order of the lines.
  for (const endpoint of renewed) {
    const row = next.get(endpoint);
    if (!isOver(row)) next.set(endpoint, { ...row, until: '' });
  }
  return { rows: next, skipped };
}

function summarize(rows) {
  const measured = [...rows.values()].filter((row) => row.duration !== '');
  return `${rows.size} endpoints, ${measured.length} measured, ${measured.filter(isOver).length} over their maximum`;
}

// Runs that end at the same time enter their rows one after the other, so none loses the row of another.
function locked(file, work) {
  const lock = `${file}.lock`;
  const end = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      fs.closeSync(fs.openSync(lock, 'wx'));
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (Date.now() > end) throw new Error(`${lock} is held by another run; delete it when none is running`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  try {
    return work();
  } finally {
    fs.rmSync(lock);
  }
}

// The rows of the list `file` with its entries.
const readRows = (file) => new Map([...parseCsv(readList(TIMES, file))].sort(([a], [b]) => byPath(a, b)));

// Sets the maximum of one row and its reason and nothing else.
function setMaximum(file, [, name, max, reason = '', ...more], { log }) {
  if (!name || !max || more.length) throw new Error("usage: --max '<endpoint>' <ms> ['<reason>']");
  const problem = problemOf(max, reason);
  if (problem) throw new Error(`${name}: ${problem}`);
  const row = readRows(file).get(name);
  if (!row) throw new Error(`no row for ${name}`);
  giveOwn(TIMES, file, formatCsv(new Map([[name, { ...row, max, reason: reason.trim() }]])));
  log(`maximum of ${name}: ${max} ms${reason.trim() && ` (${reason.trim()})`}`);
  return 0;
}

// Sets or empties `ignored_until` of one row and nothing else.
function ignore(file, { name, until }, { log, now }) {
  const rows = readRows(file);
  if (!rows.has(name)) throw new Error(`no row for ${name}`);
  rows.set(name, { ...rows.get(name), until });
  write(TIMES, file, formatCsv(rows), now);
  log(until ? `ignored until ${until}: ${name}` : `no longer ignored: ${name}`);
  return 0;
}

function main(args, { file = FILE, endpoints = listEndpoints(ROOT), log = console.log, now = Date.now() } = {}) {
  const change = ignoreOf(args, now);
  if (change) return locked(file, () => ignore(file, change, { log, now }));
  if (args[0] === '--max') return locked(file, () => setMaximum(file, args, { log }));
  if (args.length === 1 && args[0] === '--show') {
    log(formatCsv(readRows(file)).trimEnd());
    return 0;
  }
  if (args.length === 1 && args[0] === '--new') {
    locked(file, () => giveLines(TIMES, file, [String(defaultMaximum()), '']));
    return 0;
  }
  const isCheck = args.includes('--check');
  const isKept = args.includes('--keep-production');
  const isIntoFile = args.includes('--into-file');
  const sources = args.filter((arg) => !['--check', '--keep-production', '--into-file'].includes(arg));
  const option = sources.find((source) => source.startsWith('-') && source !== '-');
  if (option)
    throw new Error(
      `unknown option ${option}: update.js [--keep-production] [--into-file] [file ...], update.js --check, --show, --new, --ignore, --unignore or --max`,
    );
  if (isCheck && (sources.length || isKept || isIntoFile)) throw new Error('--check takes no file and no other option');

  const records = sources.flatMap((source) => parseRecords(fs.readFileSync(source === '-' ? 0 : source, 'utf8')));
  const run = () => {
    const old = readRows(file);
    // A missing list is an error here, never no value.
    const list = path.join(path.dirname(file), PRODUCTION);
    const production = isKept ? parseCsv(fs.readFileSync(list, 'utf8')) : new Map();
    const read = Date.now();
    const taken = withoutKept(records, old, production, { now: read, log });
    const { rows, skipped } = renew(old, endpoints, taken, read);
    const after = formatCsv(rows);
    parseCsv(after); // an endpoint whose name the file cannot hold stops the run
    log(summarize(rows));

    if (isCheck) {
      // Compared by its rows, so that one without `ignored_until` passes; one without a maximum does not.
      if (after === formatCsv(old)) return 0;
      log('docs/response-times.csv is not current: run node scripts/response-times/update.js');
      return 1;
    }
    if (sources.length) {
      log(
        `${records.length} records read, not taken: ${skipped.incomplete} refused, failed, aborted or streamed, ` +
          `${skipped.unknown} without a row, ${skipped.time} with a time that does not exist or is to come`,
      );
      if (skipped.slow)
        log(`${skipped.slow} of those not taken took longer than the maximum of their endpoint, open streams not counted`);
    }
    if (isIntoFile) {
      fold(TIMES, file, after);
      return 0;
    }
    // The maximum of a new endpoint first, which no entry can hold.
    giveOwn(TIMES, file, after);
    // The time after the reading: a record more than five minutes ahead of its entry would count as none.
    write(TIMES, file, after, read);
    return 0;
  };
  return isCheck ? run() : locked(file, run);
}

module.exports = { FILE, HEADER, ROOT, byPath, formatCsv, formatDuration, main, parseCsv, parseRecords, readRows, renew, summarize };

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
