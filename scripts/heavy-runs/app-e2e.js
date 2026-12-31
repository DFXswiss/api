'use strict';

/*
 * Judges the rows of the full-stack E2E of DFXswiss/app, as its own release does: every run `e2e/…` of its
 * scripts/test-runs/runs.json has a green row of at most 72 hours in its docs/test-results.csv with the entries beside
 * it, or one that is ignored for now. It reads these files of a checkout as data, runs no code of it and starts no test.
 *
 * A row left over from a run that is gone is only named, whatever its result, as the app's own check does
 * (scripts/test-runs/check.js there). A run without a row, and a line `e2e/…` that is no row or stands twice, is an error,
 * also when an entry names it. So is any run of runs.json without a name, because its row would look left over.
 *
 *   node scripts/heavy-runs/app-e2e.js --root <directory>     exit 0 passed, 1 red, 2 not judged
 *
 * The nightly measuring run of agent.dfx.swiss renews the rows on `develop` of DFXswiss/app with `develop` of the other
 * repositories. So a green row says that this stack passed within 72 hours, not that the head of a release was in it.
 *
 * Only `Release source branch` calls this file, and only for a release into main. So the command also judges there what
 * that release needs from the live tests of DFXswiss/app: 24 green hours on PRD (scripts/live-tests/check.js --release).
 */

const fs = require('node:fs');
const path = require('node:path');
const { main: judgeLiveTests } = require('../live-tests/check');
const { judgeAge } = require('./check');
const { TESTS, brokenIn, readList } = require('./entries');
const { ignoreText, ignoresOf, partsOf, rowProblems } = require('./run');

const RUNS = 'scripts/test-runs/runs.json';
const FILE = 'docs/test-results.csv';
const OURS = /^e2e\//;
// The form of a row in the app's list. Of a row that is left over nothing else counts.
const ROW = /^[a-z][a-z0-9/ -]*,(0,0,0,|\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ,\d+(\.\d+)?,[1-9]\d*,(pass|fail)?)(,[^,]*)?$/;

const nameOf = (line) => partsOf(line).name;

// The names of all runs of the app.
function namesIn(text) {
  const runs = JSON.parse(text)?.runs;
  if (!Array.isArray(runs)) throw new Error(`${RUNS} has no list of runs`);
  const nameless = runs.findIndex((run) => typeof run?.name !== 'string' || !run.name.trim());
  if (nameless >= 0) throw new Error(`${RUNS}: run ${nameless + 1} of ${runs.length} has no name`);
  return runs.map(({ name }) => name);
}

function judge(root, now) {
  const names = namesIn(fs.readFileSync(path.join(root, RUNS), 'utf8')).filter((name) => OURS.test(name));
  if (!names.length) throw new Error(`${RUNS} names no run e2e/…`);
  const file = path.join(root, FILE);
  const [header, ...lines] = readList(TESTS, file).split('\n');
  if (lines.pop() !== '') throw new Error(`the last line of ${FILE} is cut`);
  const ours = lines.filter((line) => OURS.test(line));
  const rows = ours.filter((line) => names.includes(nameOf(line)));
  const left = ours.filter((line) => !names.includes(nameOf(line)));
  const gone = left.map(nameOf);
  const text = [header, ...rows, ''].join('\n');
  const broken = brokenIn(TESTS, file).filter((name) => OURS.test(name));
  const problems = [
    ...broken.map((name) => `not one readable row in ${FILE}: ${name}`),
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

// Both judgements of a release into main. Each reports, and the worse exit code counts.
function release(args, options) {
  return Math.max(main(args, options), judgeLiveTests(['--release'], options));
}

module.exports = { main, release };

if (require.main === module) process.exitCode = release(process.argv.slice(2));
