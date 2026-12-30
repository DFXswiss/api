'use strict';

/*
 * Judges the rows of the full-stack E2E of DFXswiss/app, as its own release does: every run `e2e/…` of its
 * scripts/test-runs/runs.json has a green row of at most 72 hours in its docs/test-results.csv with the entries beside
 * it, or one that is ignored for now. It reads these files of a checkout as data, runs no code of it and starts no test.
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

function judge(root, now) {
  const { runs } = JSON.parse(fs.readFileSync(path.join(root, RUNS), 'utf8'));
  const names = runs.map(({ name }) => name).filter((name) => OURS.test(name));
  if (!names.length) throw new Error(`${RUNS} names no run e2e/…`);
  const [header, ...lines] = readList(TESTS, path.join(root, FILE)).split('\n');
  const text = [header, ...lines.filter((line) => OURS.test(line)), ''].join('\n');
  const problems = rowProblems(text, names);
  if (problems.length) throw new Error(problems.join('\n'));
  const { ignored, wrong } = ignoresOf(text.split('\n').slice(1, -1).map(partsOf), now);
  return { of: names.length, due: judgeAge(text, names, now).filter(({ name }) => !ignored.has(name)), ignored, wrong };
}

function main(args, { log = console.log, now = Date.now() } = {}) {
  try {
    const [option, root, ...more] = args;
    if (option !== '--root' || !root || more.length) throw new Error('usage: app-e2e.js --root <directory>');
    const { of, due, ignored, wrong } = judge(root, now);
    log(`${due.length} of ${of} runs of the full-stack E2E of DFXswiss/app due; ${ignoreText({ ignored, wrong })}`);
    for (const { name, reason } of due) log(`- ${name}: ${reason}`);
    for (const [name, until] of ignored) log(`- ${name}: ignored until ${until}`);
    for (const { name, problem } of wrong) log(`- ${name}: ${problem}`);
    return due.length || wrong.length ? 1 : 0;
  } catch (error) {
    log(`not judged: the rows of DFXswiss/app cannot be read\n\n${error.message}`);
    return 2;
  }
}

module.exports = { main };

if (require.main === module) process.exitCode = main(process.argv.slice(2));
