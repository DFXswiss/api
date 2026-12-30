'use strict';

/*
 * Judges the rows of the full-stack E2E of DFXswiss/app, as its own release does: every run `e2e/…` of its
 * scripts/test-runs/runs.json has a green row of at most 72 hours in its docs/test-results.csv with the entries beside
 * it, or one that is ignored for now. It reads these files of a checkout as data, runs no code of it and starts no test.
 *
 * A row left over from a run that is gone is only named, whatever its result, as the app's own check does
 * (scripts/test-runs/check.js there). A run without a row, and a line `e2e/…` that is no row or stands twice, is an error.
 *
 *   node scripts/heavy-runs/app-e2e.js --root <directory>     exit 0 passed, 1 red, 2 not judged
 *
 * The nightly measuring run of agent.dfx.swiss renews the rows on `develop` of DFXswiss/app with `develop` of the other
 * repositories. So a green row says that this stack passed within 72 hours, not that the head of a release was in it.
 */

const fs = require('node:fs');
const path = require('node:path');
const { judgeAge } = require('./check');
const { TESTS, readList } = require('./entries');
const { ignoreText, ignoresOf, partsOf, rowProblems } = require('./run');

const RUNS = 'scripts/test-runs/runs.json';
const FILE = 'docs/test-results.csv';
const OURS = /^e2e\//;
// The form of a row in the app's list. Of a row that is left over nothing else counts.
const ROW = /^[a-z][a-z0-9/ -]*,(0,0,0,|\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ,\d+(\.\d+)?,[1-9]\d*,(pass|fail)?)(,[^,]*)?$/;

const nameOf = (line) => partsOf(line).name;

function judge(root, now) {
  const { runs } = JSON.parse(fs.readFileSync(path.join(root, RUNS), 'utf8'));
  const names = runs.map(({ name }) => name).filter((name) => OURS.test(name));
  if (!names.length) throw new Error(`${RUNS} names no run e2e/…`);
  const [header, ...lines] = readList(TESTS, path.join(root, FILE)).split('\n');
  if (lines.pop() !== '') throw new Error(`the last line of ${FILE} is cut`);
  const ours = lines.filter((line) => OURS.test(line));
  const rows = ours.filter((line) => names.includes(nameOf(line)));
  const left = ours.filter((line) => !names.includes(nameOf(line)));
  const gone = left.map(nameOf);
  const text = [header, ...rows, ''].join('\n');
  const problems = [
    ...rowProblems(text, names),
    ...left.filter((line) => !ROW.test(line)).map((line) => `unreadable row: ${line}`),
    ...gone.filter((name, index) => gone.indexOf(name) !== index).map((name) => `two rows for ${name}`),
  ];
  if (problems.length) throw new Error(problems.join('\n'));
  const { ignored, wrong } = ignoresOf(rows.map(partsOf), now);
  const due = judgeAge(text, names, now).filter(({ name }) => !ignored.has(name));
  return { of: names.length, due, ignored, wrong, gone };
}

function main(args, { log = console.log, now = Date.now() } = {}) {
  try {
    const [option, root, ...more] = args;
    if (option !== '--root' || !root || more.length) throw new Error('usage: app-e2e.js --root <directory>');
    const { of, due, ignored, wrong, gone } = judge(root, now);
    log(`${due.length} of ${of} runs of the full-stack E2E of DFXswiss/app due; ${ignoreText({ ignored, wrong })}`);
    for (const { name, reason } of due) log(`- ${name}: ${reason}`);
    for (const [name, until] of ignored) log(`- ${name}: ignored until ${until}`);
    for (const { name, problem } of wrong) log(`- ${name}: ${problem}`);
    for (const name of gone) log(`- ${name}: a row without a run, not judged`);
    return due.length || wrong.length ? 1 : 0;
  } catch (error) {
    log(`not judged: the rows of DFXswiss/app cannot be read\n\n${error.message}`);
    return 2;
  }
}

module.exports = { main };

if (require.main === module) process.exitCode = main(process.argv.slice(2));
