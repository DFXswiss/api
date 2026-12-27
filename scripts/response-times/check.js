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
 * Any endpoint that is due makes the check red. A value over the bound of 100 ms and a changed shared file do not; the
 * report always names both. A row that is ignored (`ignored_until`, scripts/heavy-runs/run.js) is never due, but the
 * report always names it; a wrong time there is red.
 *
 * The first line of the report is a message of at most 140 characters that holds only fixed words, counts and a time; the rest
 * is Markdown. The job `Release source branch` runs this check for the release pull request into main, on its head;
 * the light check `test` runs it on develop and for the release pull request into staging, and with --base for a pull
 * request into develop.
 */

const path = require('node:path');
const { TIMES, readList } = require('../heavy-runs/entries');
const { ignoreText, ignoresOf, isHeader } = require('../heavy-runs/run');
const { listEndpoints } = require('./routes');
const { BOUND_MS, HEADER, ROOT, byPath } = require('./update');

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

// The time in milliseconds, or NaN also for a day that does not exist (30 February), which Date would move.
function timeOf(text) {
  const date = new Date(text);
  return !Number.isNaN(date.getTime()) && date.toISOString() === text ? date.getTime() : NaN;
}

// `before`: the time the base has for the endpoint, only where a change is judged.
function reasonOf(lines, now, before) {
  if (!lines) return 'row';
  if (lines.length > 1 || ![3, 4].includes(lines[0].length)) return 'unreadable';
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

function judge(text, endpoints, now, before) {
  const [header, ...lines] = text.split('\n');
  const isWhole = isHeader(header, HEADER) && lines.pop() === '';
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
    for (const [, duration, measuredAt] of found ?? []) {
      if (DURATION.test(duration) && Number(duration) > BOUND_MS) over.push({ endpoint, duration, measuredAt });
    }
  }
  return { endpoints, due, over, ignored, wrong, rows };
}

// The last value of an endpoint in words.
function valueOf([, duration, measuredAt]) {
  return measuredAt === '0' ? REASONS.value : `${duration} ms, measured at ${measuredAt}`;
}

function report({ endpoints, due, over, ignored, wrong, rows, central }) {
  const counts = Object.entries(REASONS)
    .map(([reason, words]) => [due.filter((entry) => entry.reason === reason).length, words])
    .filter(([count]) => count)
    .map(([count, words]) => `${count} ${words}`);
  const found = counts.length ? ` (${counts.join(', ')})` : '';
  const what = central ? 'touched endpoints' : 'endpoints';
  const messageWith = (reasons) =>
    `${due.length} of ${endpoints.length} ${what} due${reasons}; ${over.length} over ${BOUND_MS} ms; ${ignoreText({ ignored, wrong })}`;
  // The reasons are also in the list below, so they are what a long message leaves out.
  const lines = [messageWith(messageWith(found).length > MESSAGE ? '' : found), ''];

  const list = (title, entries) => lines.push(`## ${title}`, '', ...(entries.length ? entries : ['- none']), '');
  list(
    `Over ${BOUND_MS} ms (does not make the check red)`,
    over.map((entry) => `- ${entry.endpoint}: ${entry.duration} ms, measured at ${entry.measuredAt}`),
  );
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
  return judge(readCsv(root), listEndpoints(root), now);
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
  const result = judge(text, touched, now, timeBefore);
  // A slow measurement of the branch is named also when a row of the base replaced it.
  for (const endpoint of touched.filter((name) => own.has(name))) {
    const [, duration, measuredAt] = own.get(endpoint).split(',');
    const isNamed = result.over.some((it) => it.endpoint === endpoint && it.measuredAt === measuredAt && it.duration === duration);
    if (Number(duration) > BOUND_MS && !isNamed) result.over.push({ endpoint, duration, measuredAt });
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
    return result.due.length || result.wrong.length ? 1 : 0;
  } catch (error) {
    log(`not judged: the file, the routes of the code or the base cannot be read\n\n${error.message}`);
    return 2;
  }
}

module.exports = { MAX_AGE_HOURS, judge, judgeChange, judgeRoot, main, report };

if (require.main === module) process.exitCode = main(process.argv.slice(2));
