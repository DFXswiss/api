'use strict';

/*
 * Judges docs/response-times.csv, with the entries beside it (scripts/heavy-runs/entries.js), against the routes of the
 * code. It reads files only and measures nothing.
 *
 *   node scripts/response-times/check.js [--root <directory>]         the report; exit 0 passed, 1 red, 2 not judged
 *   node scripts/response-times/check.js --base <commit>              the endpoints the change since <commit> touches
 *   ... --due                                                         only the due endpoints, one per line
 *
 * The rule it checks: https://github.com/DFXswiss/agent/blob/develop/images/harness/RULES.md#what-a-pull-request-tests-and-measures
 * Any endpoint that is due makes the check red. So does a wrong maximum of any row, also of one the change does not touch
 * or the code does not have: none, one above the default without a reason, one no timer can keep, or one that is not what
 * the process keeps to (maximum.js). An endpoint of the code without a row has none. A value over
 * the maximum of its row and a changed shared file do not make it red; the report always names both. A row that is ignored
 * (`ignored_until`, scripts/heavy-runs/run.js) is never due, but the report always names it; a wrong time there is red.
 *
 * The first line of the report is a message of at most 140 characters that holds only fixed words, counts and a time; the rest
 * is Markdown. The job `Release source branch` runs this check for the release pull request into main, on its head;
 * the light check `test` runs it on develop and for the release pull request into staging, and with --base for a pull
 * request into develop.
 */

const path = require('node:path');
const { TIMES, readList } = require('../heavy-runs/entries');
const { ignoreText, ignoresOf } = require('../heavy-runs/run');
const { SOURCE, maximumOf, problemOf, readMaxima } = require('./maximum');
const { listEndpoints } = require('./routes');
const { HEADER, ROOT, byPath } = require('./update');

const MAX_AGE_HOURS = 72;
const MESSAGE = 140;

const REASONS = {
  row: 'without a row',
  value: 'not measured',
  unreadable: 'unreadable',
  future: 'in the future',
  old: `older than ${MAX_AGE_HOURS} h`,
  same: 'not renewed',
};

const DURATION = /^\d+\.\d$/;
// The numbers of columns of a row: all of them, or those of a list from before the maximum, as an earlier commit has it.
const COLUMNS = [3, 4, 6];
// The rows of what this process forwards (routes.js): it answers none of them itself, so none has a deadline in the code.
const isForwarded = (endpoint) => /^(?:ANY|WAITED) /.test(endpoint);

// The time in milliseconds, or NaN also for a day that does not exist (30 February), which Date would move.
function timeOf(text) {
  const date = new Date(text);
  return !Number.isNaN(date.getTime()) && date.toISOString() === text ? date.getTime() : NaN;
}

// `before`: the time the base has for the endpoint, only where a change is judged.
function reasonOf(lines, now, before) {
  if (!lines) return 'row';
  if (lines.length > 1 || !COLUMNS.includes(lines[0].length)) return 'unreadable';
  const [, duration, measuredAt] = lines[0];
  if (duration === '0' && measuredAt === '0') return 'value';
  const time = timeOf(measuredAt);
  if (!DURATION.test(duration) || Number.isNaN(time)) return 'unreadable';
  if (time > now) return 'future';
  if (before !== undefined) return time > before ? undefined : 'same';
  return now - time > MAX_AGE_HOURS * 3_600_000 ? 'old' : undefined;
}

// Whether the line is a row with a value, whatever its age.
const isMeasured = (line) => !reasonOf([line.split(',')], Infinity, -Infinity);

// What is wrong with the maximum of every row of the list, also one of an endpoint the code (`all`) does not have, and of
// the table the process reads (`endpoints` of readMaxima). Only a route this process answers itself has a deadline there;
// what it forwards (`ANY`, and `WAITED` for a request that waited for its upstream) has none.
function wrongMaxima(rows, all, { defaultMs, endpoints }) {
  const isKnown = (endpoint) => all.includes(endpoint) && !isForwarded(endpoint);
  const problemIn = (endpoint, cells) => {
    if (!COLUMNS.includes(cells.length)) return `not the columns ${HEADER} (a reason holds no comma)`;
    const [max, reason] = cells.slice(4);
    const problem = problemOf(max, reason, defaultMs);
    const kept = endpoints.get(endpoint) ?? defaultMs;
    if (problem || !isKnown(endpoint) || Number(max) === kept) return problem;
    return `a maximum of ${max} ms, but the process keeps to ${kept} ms (${SOURCE})`;
  };
  return [
    ...[...rows.keys()].sort(byPath).flatMap((endpoint) =>
      rows
        .get(endpoint)
        .map((cells) => ({ name: endpoint || 'an empty line', problem: problemIn(endpoint, cells) }))
        .filter(({ problem }) => problem),
    ),
    ...[...endpoints.keys()]
      .filter((endpoint) => !isKnown(endpoint))
      .map((name) => ({ name, problem: `${SOURCE} names it, but this process answers no such endpoint itself` })),
  ];
}

// `maxima` are those of the code, `all` its endpoints, of which a change touches only the ones in `endpoints`.
function judge(text, endpoints, now, before, { maxima = readMaxima(ROOT), all = endpoints } = {}) {
  const [header, ...lines] = text.split('\n');
  const isWhole = header === HEADER && lines.pop() === '';
  const rows = new Map();
  for (const line of isWhole ? lines : []) {
    const cells = line.split(',');
    rows.set(cells[0], [...(rows.get(cells[0]) ?? []), cells]);
  }

  const untils = [...rows.values()].flat().map(([name, , , until]) => ({ name, until }));
  const { ignored, wrong } = ignoresOf(untils, now);
  // To ignore a row takes a row that can be read.
  for (const name of [...ignored.keys()]) if (reasonOf(rows.get(name), now) === 'unreadable') ignored.delete(name);

  const due = [];
  const over = [];
  for (const endpoint of [...endpoints].sort(byPath)) {
    const found = rows.get(endpoint);
    const reason = isWhole ? reasonOf(found, now, before?.(endpoint)) : 'unreadable';
    if (reason && !ignored.has(endpoint)) due.push({ endpoint, reason });
    for (const [, duration, measuredAt, , cell] of found ?? []) {
      const max = maximumOf(cell, maxima.defaultMs);
      if (DURATION.test(duration) && Number(duration) > max) over.push({ endpoint, duration, measuredAt, max });
    }
  }
  const unread = isWhole ? [] : [{ name: 'the file', problem: `its first line is not ${HEADER}, or its last line is cut` }];
  // An endpoint without a row has no maximum either. One of `endpoints` is due for it already.
  const missing = (isWhole ? [...all] : [])
    .filter((endpoint) => !rows.has(endpoint) && !endpoints.includes(endpoint))
    .sort(byPath)
    .map((name) => ({ name, problem: 'no row, so no maximum response time (max_ms)' }));
  const maximum = [...unread, ...missing, ...wrongMaxima(rows, all, maxima)];
  return { endpoints, due, over, ignored, wrong, maximum, rows };
}

// The last value of an endpoint in words.
function valueOf([, duration, measuredAt]) {
  return measuredAt === '0' ? REASONS.value : `${duration} ms, measured at ${measuredAt}`;
}

function report({ endpoints, due, over, ignored, wrong, maximum, rows, central }) {
  const counts = Object.entries(REASONS)
    .map(([reason, words]) => [due.filter((entry) => entry.reason === reason).length, words])
    .filter(([count]) => count)
    .map(([count, words]) => `${count} ${words}`);
  const found = counts.length ? ` (${counts.join(', ')})` : '';
  const what = central ? 'touched endpoints' : 'endpoints';
  const start = `${due.length} of ${endpoints.length} ${what} due`;
  const rest = [
    `${over.length} over maximum`,
    ...(maximum.length ? [`${maximum.length} with a wrong maximum`] : []),
  ].join('; ');
  const ignoring = ignoreText({ ignored, wrong });
  // The reasons and what is ignored are also in the lists below, so they are what a long message leaves out.
  const messages = [`${start}${found}; ${rest}; ${ignoring}`, `${start}; ${rest}; ${ignoring}`, `${start}; ${rest}`];
  const lines = [messages.find((message) => message.length <= MESSAGE), ''];

  const list = (title, entries) => lines.push(`## ${title}`, '', ...(entries.length ? entries : ['- none']), '');
  list(
    'Over the maximum of their endpoint (does not make the check red)',
    over.map(
      ({ endpoint, duration, max, measuredAt }) =>
        `- ${endpoint}: ${duration} ms (maximum ${max} ms), measured at ${measuredAt}`,
    ),
  );
  if (maximum.length) {
    list(
      'Wrong maximum (scripts/response-times/update.js --max)',
      maximum.map(({ name, problem }) => `- ${name}: ${problem}`),
    );
  }
  list(
    'Due',
    due.map((entry) => `- ${entry.endpoint}: ${REASONS[entry.reason]}`),
  );
  list(
    'Ignored',
    [...ignored].map(([name, until]) => `- ${name}: ${valueOf(rows.get(name)[0])}, ignored until ${until}`),
  );
  if (wrong.length) {
    list(
      'Wrong (scripts/response-times/update.js --ignore or --unignore)',
      wrong.map(({ name, problem }) => `- ${name}: ${problem}`),
    );
  }
  if (central) {
    list(
      'Changed shared files (a note, they touch no endpoint by themselves)',
      central.map((file) => `- ${file}`),
    );
  }
  return lines.join('\n');
}

// Every endpoint of the code below `root`, and what is due of them. A missing file is a file without a row.
function judgeRoot(root, now = Date.now()) {
  return judge(readCsv(root), listEndpoints(root), now, undefined, { maxima: readMaxima(root) });
}

const readCsv = (root) => readList(TIMES, path.join(root, 'docs', 'response-times.csv'));

// The endpoints the working tree of `root` touches since it left `base`, and what of them it has not renewed.
function judgeChange(root, base, now = Date.now()) {
  // Loaded only here: it needs the TypeScript package, and the release check runs without an install.
  const { changeSince } = require('./touched');
  const text = readCsv(root);
  const { touched, central, before, own, held } = changeSince(root, base, { text, isRow: isMeasured, now });
  const rowsOf = (list) => new Map(list.split('\n').map((line) => [line.split(',')[0], line]));
  const rowsBefore = rowsOf(before);
  const timeIn = (row = '') => timeOf(row.split(',')[2]);
  // A merge of the base keeps the newer row of the two. When that is the one of the base, the branch has renewed its row
  // all the same: with its own measurement, which is no newer and after which it changed the endpoint no more.
  const isKept = (endpoint) => held.has(endpoint) && timeIn(held.get(endpoint)) <= timeIn(rowsBefore.get(endpoint));
  // NaN: the base has no time.
  const timeBefore = (endpoint) => (timeIn(rowsBefore.get(endpoint)) || 0) - Number(isKept(endpoint));
  const maxima = readMaxima(root);
  const result = judge(text, touched, now, timeBefore, { maxima, all: listEndpoints(root) });
  // A slow measurement of the branch is named also when a row of the base replaced it.
  for (const endpoint of touched.filter((name) => own.has(name))) {
    const [, duration, measuredAt] = own.get(endpoint).split(',');
    const isNamed = result.over.some((it) => it.endpoint === endpoint && it.measuredAt === measuredAt && it.duration === duration);
    const max = maximumOf(result.rows.get(endpoint)?.[0][4], maxima.defaultMs);
    if (Number(duration) > max && !isNamed) result.over.push({ endpoint, duration, measuredAt, max });
  }
  return { ...result, central };
}

function main(args, { log = console.log, now } = {}) {
  try {
    const rest = [...args];
    const take = (option, otherwise) => {
      const at = rest.indexOf(option);
      return at < 0 ? otherwise : rest.splice(at, 2)[1];
    };
    const root = take('--root', ROOT);
    const base = take('--base', null);
    const isDue = rest[0] === '--due';
    if (!root || base === undefined || base === '' || rest.length > (isDue ? 1 : 0)) {
      throw new Error('usage: check.js [--root <directory>] [--base <commit>] [--due]');
    }

    const result = base ? judgeChange(root, base, now) : judgeRoot(root, now);
    if (isDue) {
      for (const { endpoint } of result.due) log(endpoint);
      return 0;
    }
    log(report(result));
    return result.due.length || result.wrong.length || result.maximum.length ? 1 : 0;
  } catch (error) {
    log(`not judged: the file, the routes or maxima of the code or the base cannot be read\n\n${error.message}`);
    return 2;
  }
}

module.exports = { MAX_AGE_HOURS, judge, judgeChange, judgeRoot, main, report };

if (require.main === module) process.exitCode = main(process.argv.slice(2));
