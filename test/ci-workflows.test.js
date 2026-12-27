'use strict';
// The CI workflow table docs/ci-workflows.md matches the workflow files one to one (test/ci-workflows.js names every
// rule, the live settings, the samples and the measurement method). Arm ci_workflow_table of test/test-a38-guard.sh.
// The first tests check the real repository; the others prove each rule with a table or a workflow that breaks it.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const YAML = require('yaml');
const {
  BRANCHES,
  DEFAULT_BRANCH,
  DISABLED,
  DYNAMIC,
  GATE_DISPATCHES,
  HEADER,
  MAX_SAMPLES,
  MEASUREMENTS,
  REVIEWED_CLAUSES,
  REVIEWED_JOBS,
  WORKFLOWS,
  analyse,
  checkEntry,
  clauseHash,
  checkSamples,
  checkTable,
  digestOf,
  expectedLabels,
  formatMean,
  isCanceller,
  isManualOnly,
  jobHash,
  meanOf,
  parseCell,
  parseTable,
} = require('./ci-workflows.js');
const { LIGHT_FILES } = require('./ci-start-rule.test.js');

const root = path.join(__dirname, '..');
const DIR = path.join(root, '.github', 'workflows');

function repoFiles() {
  const files = {};
  for (const name of fs.readdirSync(DIR).sort()) {
    if (/\.ya?ml$/.test(name)) files[name] = YAML.parse(fs.readFileSync(path.join(DIR, name), 'utf8'));
  }
  return files;
}

test('docs/ci-workflows.md matches every workflow file of the repository', () => {
  const md = fs.readFileSync(path.join(root, 'docs', 'ci-workflows.md'), 'utf8');
  const files = repoFiles();
  assert.ok(Object.keys(files).length > 0);
  assert.deepEqual(checkTable(md, files), []);
  for (const file of DISABLED) assert.ok(file in files, `${file} of DISABLED exists`);
  for (const file of Object.keys(DYNAMIC)) assert.ok(file in MEASUREMENTS, file);
  for (const [file, { digest }] of Object.entries(WORKFLOWS)) assert.match(digest, /^[0-9a-f]{16}$/, file);
  assert.deepEqual(BRANCHES, ['main', 'staging', 'develop']);
  assert.equal(DEFAULT_BRANCH, 'develop');
  // GATE_DISPATCHES is the list of light workflows the Hub dispatches after Review 1 (LIGHT of the CI start rule).
  assert.deepEqual([...GATE_DISPATCHES].sort(), [...LIGHT_FILES].sort());
});

test('only a workflow the gate dispatches counts its head input as PR after Review 1', () => {
  const build = FILES['build.yml'];
  assert.deepEqual([...expectedLabels('build.yml', build, 'develop', OPTS)], ['push', 'PR after Review 1']);
  assert.deepEqual([...expectedLabels('build.yml', build, 'develop', { ...OPTS, dispatched: new Set() })], ['push']);
});

test('the recorded sample counts and means are the measured ones', () => {
  const counts = Object.fromEntries(Object.entries(MEASUREMENTS).map(([f, s]) => [f, s.length]));
  assert.deepEqual(counts, {
    'auto-release-pr.yaml': 20,
    'cancel-light-test.yml': 0,
    'core-publish.yaml': 0,
    'db-routes-pg.yml': 0,
    'front-api-dev.yaml': 20,
    'front-api-prd.yaml': 3,
    'front-api-stg.yaml': 4,
    'release-gate-main.yml': 0,
    'release-source-branch.yml': 20,
    'test.yml': 20,
  });
  const files = repoFiles();
  for (const [file, samples] of Object.entries(MEASUREMENTS)) {
    assert.deepEqual(checkSamples(file, samples, files[file]), [], file);
    assert.ok(samples.length <= MAX_SAMPLES, file);
  }
  assert.equal(meanOf(MEASUREMENTS['test.yml']), 146.2);
  assert.equal(meanOf(MEASUREMENTS['cancel-light-test.yml']), null);
});

// The default CI budget (docs/ci-runner-budget.md): what one push to develop, staging or main starts, with the runs of
// the release pull request it opens or updates. A change of this set needs a new measurement in that document.
test('each push starts the workflows docs/ci-runner-budget.md measured, within 600 runner-seconds', () => {
  const starts = (branch, labels) =>
    Object.keys(WORKFLOWS).filter((f) => WORKFLOWS[f][branch].split(' + ').some((l) => labels.includes(l)));
  const push = (branch, target) =>
    [...new Set([...starts(branch, ['push', 'CI run']), ...(target ? starts(target, ['PR', 'release PR']) : [])])].sort();
  assert.deepEqual(push('develop', 'staging'), [
    'auto-release-pr.yaml',
    'front-api-dev.yaml',
    'release-source-branch.yml',
    'test.yml',
  ]);
  assert.deepEqual(push('staging', 'main'), [
    'auto-release-pr.yaml',
    'front-api-stg.yaml',
    // the verdict job of the release gate of main on the release pull request (no run yet; docs/ci-runner-budget.md)
    'release-gate-main.yml',
    'release-source-branch.yml',
    'test.yml',
  ]);
  assert.deepEqual(push('main'), ['core-publish.yaml', 'front-api-prd.yaml', 'test.yml']);
  // The sum of first-attempt job seconds; an unmeasured job (null) is never zero.
  const within = (jobs) => jobs.every((s) => Number.isSafeInteger(s) && s >= 0) && jobs.reduce((a, s) => a + s, 0) <= 600;
  assert.equal(within([84, 26, 6, 93, 6]), true); // develop 6160330 with release PR #92: 215 s
  assert.equal(within([500, 100]), true);
  assert.equal(within([500, 101]), false);
  assert.equal(within([95, 18, 7, null, null]), false); // staging 60bf5b4: release PR #99 runs held
});

test('the real manual-only, disabled and skip-only workflows start nowhere automatically', () => {
  const files = repoFiles();
  assert.equal(isCanceller(files['cancel-light-test.yml']), true);
  for (const [file, doc] of Object.entries(files)) {
    if (!isManualOnly(doc) && !DISABLED.has(file) && !isCanceller(doc)) continue;
    for (const branch of BRANCHES) assert.equal(WORKFLOWS[file][branch], '—', `${file} ${branch}`);
  }
});

// A small repository: a push and release workflow with a dispatched gate input, a comment gate, a manual one, two
// cancellers, a disabled deploy, a workflow without a sample, and a GitHub-managed workflow.
const CANCELLER = {
  on: { push: { 'branches-ignore': ['develop'] }, pull_request: { types: ['closed'] } },
  jobs: { cancel: { if: false } },
};
const RELEASE_INTO_MAIN =
  "github.event_name == 'pull_request' && github.event.pull_request.base.ref == 'main' && " +
  "github.event.pull_request.head.ref == 'staging'";
const GATE_CLAUSE = "github.event_name == 'issue_comment' && contains(github.event.comment.body, 'First review with ')";
const FILES = {
  'build.yml': {
    name: 'Build',
    on: {
      push: { branches: ['develop', 'main'] },
      pull_request: { branches: ['main'] },
      workflow_dispatch: { inputs: { head: { type: 'string' } } },
    },
    jobs: {
      a: { if: RELEASE_INTO_MAIN },
      b: { if: "github.event_name == 'push' || github.event_name == 'workflow_dispatch'" },
    },
  },
  'gate.yml': {
    name: 'Gate',
    on: { issue_comment: { types: ['created'] }, schedule: [{ cron: '1 * * * *' }], workflow_dispatch: null },
    jobs: {
      a: {
        if: `github.event_name == 'schedule' || (${GATE_CLAUSE})`,
      },
    },
  },
  'hand.yaml': { name: 'Hand', on: { workflow_dispatch: { inputs: { x: { type: 'string' } } } }, jobs: { a: {} } },
  'cancel-a.yml': CANCELLER,
  'cancel-b.yml': CANCELLER,
  'off.yml': { name: 'Off', on: { push: { branches: ['main'] } }, jobs: { d: {} } },
  'rare.yml': { name: 'Rare', on: { pull_request: { branches: ['staging'] } }, jobs: { r: {} } },
};
const NO = { main: '—', staging: '—', develop: '—' };
const CELLS = {
  'build.yml': { main: 'push + release PR', staging: '—', develop: 'push + PR after Review 1' },
  'gate.yml': { main: '—', staging: '—', develop: 'PR after Review 1 + schedule' },
  'hand.yaml': NO,
  'cancel-a.yml': NO,
  'cancel-b.yml': NO,
  'off.yml': NO,
  'rare.yml': { main: '—', staging: 'PR', develop: '—' },
};
const OPTS = {
  disabled: new Set(['off.yml']),
  dispatched: new Set(['build.yml']),
  reviewed: { [clauseHash(GATE_CLAUSE)]: { event: 'issue_comment', kind: 'gate' } },
  measurements: {
    'build.yml': [
      [1, 'push', 59],
      [2, 'workflow_dispatch', 60],
    ],
    'gate.yml': [
      [3, 'issue_comment', 2],
      [4, 'schedule', 2],
    ],
    'hand.yaml': [[5, 'workflow_dispatch', 1]],
    'cancel-a.yml': [],
    'cancel-b.yml': [],
    'off.yml': [[6, 'push', 3600]],
    'rare.yml': [],
    'dynamic/q': [[7, 'pull_request', 1]],
  },
  dynamic: { 'dynamic/q': { name: 'Q (GitHub-managed)', main: '—', staging: '—', develop: 'PR' } },
  workflows: Object.fromEntries(Object.entries(CELLS).map(([f, c]) => [f, { ...c, digest: digestOf(FILES[f]) }])),
};
const ROW = {
  build: '| [Build](../.github/workflows/build.yml) | push + release PR | — | push + PR after Review 1 | 01:00 |',
  gate: '| [Gate](../.github/workflows/gate.yml) | — | — | PR after Review 1 + schedule | 00:02 |',
  hand: '| [Hand](../.github/workflows/hand.yaml) | — | — | — | 00:01 |',
  cancel: '| Cancel: [a](../.github/workflows/cancel-a.yml), [b](../.github/workflows/cancel-b.yml) | — | — | — | — |',
  off: '| [Off](../.github/workflows/off.yml) | — | — | — | 60:00 |',
  rare: '| [Rare](../.github/workflows/rare.yml) | — | PR | — | — |',
  dyn: '| Q (GitHub-managed) | — | — | PR | 00:01 |',
};
const md = (rows = Object.values(ROW)) =>
  [`| ${HEADER.join(' | ')} |`, '| --- | --- | --- | --- | --- |', ...rows, ''].join('\n');
const others = (name) =>
  Object.entries(ROW)
    .filter(([k]) => k !== name)
    .map(([, r]) => r);
const replaced = (name, from, to) => md([ROW[name].replace(from, to), ...others(name)]);
const check = (text, files = FILES, opts = OPTS) => checkTable(text, files, opts);
const has = (errors, part) =>
  assert.ok(
    errors.some((e) => e.includes(part)),
    `${part} in ${JSON.stringify(errors)}`,
  );
const entry = (file, cells, doc = FILES[file]) =>
  checkEntry(file, doc, { ...cells, digest: digestOf(doc) }, OPTS);
const withMeasurements = (measurements) => ({ ...OPTS, measurements: { ...OPTS.measurements, ...measurements } });

test('a correct table passes, also without the closing pipe', () => {
  assert.deepEqual(check(md()), []);
  assert.deepEqual(check(replaced('dyn', '00:01 |', '00:01')), []);
});

test('a workflow file in no row fails, also one of a combined row', () => {
  has(check(md(others('build'))), 'missing row for build.yml');
  has(check(replaced('cancel', ', [b](../.github/workflows/cancel-b.yml)', '')), 'missing row for cancel-b.yml');
  has(check(md(others('rare'))), 'missing row for rare.yml');
});

test('a link to no workflow file, or a row that links nothing and is no GitHub-managed workflow, fails', () => {
  has(check(md([...Object.values(ROW), ROW.build.replaceAll('build.yml', 'gone.yml')])), 'gone.yml is no file');
  has(check(replaced('build', '../.github/workflows/build.yml', 'build.yml')), 'link build.yml is not');
  has(check(replaced('build', '.github/workflows/build.yml', '.github/workflows/build.json')), 'is not');
  has(check(replaced('dyn', 'Q (GitHub-managed)', 'Old')), '"Old" links no workflow file');
  has(check(md(others('dyn'))), 'missing row for dynamic/q');
});

test('a file in two rows fails', () => {
  has(check(md([...Object.values(ROW), ROW.build])), 'build.yml is in two rows');
  has(check(md([...Object.values(ROW), ROW.dyn])), 'dynamic/q is in two rows');
  has(check(replaced('cancel', 'cancel-b.yml', 'cancel-a.yml')), 'cancel-a.yml is in two rows');
});

test('a swapped, missing or changed branch cell fails', () => {
  const swapped =
    '| [Build](../.github/workflows/build.yml) | push + PR after Review 1 | — | push + release PR | 01:00 |';
  const errors = check(md([swapped, ...others('build')]));
  has(errors, 'main of build.yml must be: push + release PR');
  has(errors, 'develop of build.yml must be: push + PR after Review 1');
  has(check(replaced('build', '| push + release PR | — |', '| push + release PR | push |')), 'staging of build.yml');
  has(check(replaced('build', '| push + PR after Review 1 |', '| — |')), 'develop of build.yml must be');
  has(check(replaced('rare', '| — | PR | — |', '| PR | — | — |')), 'staging of rare.yml must be: PR');
  has(check(replaced('dyn', '| PR |', '| — |')), 'develop of dynamic/q must be: PR');
  const workflows = { ...OPTS.workflows, 'cancel-b.yml': { ...OPTS.workflows['cancel-b.yml'], main: 'push' } };
  has(check(md(), FILES, { ...OPTS, workflows }), 'main of cancel-b.yml must be: push');
});

test('a workflow file without a WORKFLOWS entry, or an entry without a file, fails', () => {
  const { 'hand.yaml': _, ...rest } = OPTS.workflows;
  has(check(md(), FILES, { ...OPTS, workflows: rest }), 'WORKFLOWS has no entry for hand.yaml');
  const extra = { ...OPTS.workflows, 'gone.yml': { ...NO, digest: '' } };
  has(check(md(), FILES, { ...OPTS, workflows: extra }), 'WORKFLOWS entry gone.yml has no file');
});

test('changed startup logic (trigger, branch, path, cron, input or job condition) fails', () => {
  const drift = (doc) => check(md(), { ...FILES, 'build.yml': doc });
  const build = FILES['build.yml'];
  has(drift({ ...build, on: { ...build.on, push: { branches: ['develop'] } } }), 'build.yml: triggers or job');
  has(drift({ ...build, on: { ...build.on, push: { branches: ['develop', 'main'], paths: ['a'] } } }), 'digest');
  has(drift({ ...build, on: { ...build.on, pull_request: { branches: ['main'], types: ['opened'] } } }), 'digest');
  has(drift({ ...build, on: { ...build.on, schedule: [{ cron: '1 * * * *' }] } }), 'digest');
  has(drift({ ...build, on: { ...build.on, workflow_dispatch: null } }), 'digest');
  has(drift({ ...build, jobs: { ...build.jobs, b: { if: "github.ref == 'refs/heads/main'" } } }), 'digest');
  has(drift({ ...build, jobs: { a: build.jobs.a } }), 'digest');
  const gate = FILES['gate.yml'];
  const cron = { ...gate, on: { ...gate.on, schedule: [{ cron: '2 * * * *' }] } };
  has(check(md(), { ...FILES, 'gate.yml': cron }), 'gate.yml: triggers or job conditions changed');
  has(check(md(), { ...FILES, 'cancel-b.yml': { ...CANCELLER, jobs: { cancel: { if: true } } } }), 'cancel-b.yml');
});

test('manual-only, disabled and skip-only workflows marked as automatic fail', () => {
  has(entry('hand.yaml', { ...NO, develop: 'push' }), 'hand.yaml develop: the YAML gives "—"');
  has(entry('off.yml', { ...NO, main: 'push' }), 'off.yml main: the YAML gives "—"');
  has(entry('cancel-a.yml', { ...NO, staging: 'push + PR' }), 'cancel-a.yml staging: the YAML gives "—"');
  has(entry('hand.yaml', { ...NO, main: 'manual' }), 'unknown label "manual"');
  has(entry('off.yml', { ...NO, main: 'disabled' }), 'unknown label "disabled"');
  assert.deepEqual(checkEntry('off.yml', FILES['off.yml'], { ...NO, digest: digestOf(FILES['off.yml']) }), [
    'off.yml main: the YAML gives "push", the cell "—"',
  ]);
});

test('branch cells that contradict the YAML fail', () => {
  assert.deepEqual(entry('build.yml', CELLS['build.yml']), []);
  assert.deepEqual(entry('gate.yml', CELLS['gate.yml']), []);
  has(entry('build.yml', { ...CELLS['build.yml'], main: 'push + PR' }), 'build.yml main: the YAML gives');
  has(entry('build.yml', { ...CELLS['build.yml'], develop: 'push' }), 'build.yml develop');
  has(entry('build.yml', { ...CELLS['build.yml'], staging: 'push' }), 'build.yml staging: the YAML gives "—"');
  has(entry('gate.yml', { ...CELLS['gate.yml'], develop: 'comment + schedule' }), 'gate.yml develop');
  has(entry('gate.yml', { ...CELLS['gate.yml'], main: 'schedule' }), 'gate.yml main');
  has(entry('rare.yml', { ...CELLS['rare.yml'], staging: 'release PR' }), 'rare.yml staging: the YAML gives "PR"');
  has(entry('build.yml', { ...CELLS['build.yml'], main: 'push + push' }), 'a label repeats');
  has(checkEntry('build.yml', FILES['build.yml'], { ...CELLS['build.yml'], digest: 'stale' }), 'digest');
});

test('expectedLabels reads pushes, pull requests by target, release conditions and default-branch events', () => {
  const doc = {
    on: {
      push: { 'branches-ignore': ['main'] },
      pull_request: null,
      issue_comment: null,
      workflow_run: { workflows: ['test'] },
    },
    jobs: { a: {} },
  };
  assert.deepEqual([...expectedLabels('x.yml', doc, 'main')], ['PR']);
  assert.deepEqual([...expectedLabels('x.yml', doc, 'staging')], ['push', 'PR']);
  assert.deepEqual([...expectedLabels('x.yml', doc, 'develop')], ['push', 'PR', 'comment', 'CI run']);
  assert.deepEqual([...expectedLabels('x.yml', { on: 'push', jobs: { a: {} } }, 'main')], ['push']);
  // No job, no work.
  assert.deepEqual([...expectedLabels('x.yml', { on: 'push' }, 'main')], []);
  assert.deepEqual([...expectedLabels('x.yml', { on: ['workflow_dispatch'] }, 'develop')], []);
  assert.deepEqual([...expectedLabels('off.yml', FILES['off.yml'], 'main', OPTS)], []);
  assert.deepEqual([...expectedLabels('c.yml', CANCELLER, 'develop')], []);
  assert.deepEqual([...expectedLabels('x.yml', {}, 'develop')], []);
  // Both spellings of the release condition; the wrong head or a pull request into develop is no release PR.
  const pr = (cond) => ({ on: { pull_request: null }, jobs: { a: { if: cond } } });
  const short = pr("github.event_name == 'pull_request' && github.base_ref == 'staging' && github.head_ref == 'develop'");
  assert.deepEqual([...expectedLabels('x.yml', short, 'staging')], ['release PR']);
  // The clause compares the base with staging only: no run into main or develop.
  assert.deepEqual([...expectedLabels('x.yml', short, 'main')], []);
  assert.deepEqual([...expectedLabels('x.yml', short, 'develop')], []);
  const anyBase = pr(
    "github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository",
  );
  assert.deepEqual([...expectedLabels('x.yml', anyBase, 'develop')], ['PR']);
  // Both release pairs in one nested ||, as in test.yml.
  const pairs = pr(
    "github.event_name == 'pull_request' && ((github.event.pull_request.base.ref == 'staging' && " +
      "github.event.pull_request.head.ref == 'develop') || (github.event.pull_request.base.ref == 'main' && " +
      "github.event.pull_request.head.ref == 'staging'))",
  );
  for (const branch of ['main', 'staging']) assert.deepEqual([...expectedLabels('x.yml', pairs, branch)], ['release PR']);
  assert.deepEqual([...expectedLabels('x.yml', pairs, 'develop')], []);
});

test('in a push or pull_request clause only plain == comparisons are read; every other form fails closed', () => {
  const run = (cond, on = { push: { branches: ['main', 'develop'] }, pull_request: null }) => {
    const doc = { on, jobs: { a: { if: cond } } };
    return checkEntry('x.yml', doc, { ...NO, digest: digestOf(doc) });
  };
  const pr0 = (cond) => ({ on: { pull_request: null }, jobs: { a: { if: cond } } });
  const pairMain =
    "github.event.pull_request.base.ref == 'main' && github.event.pull_request.head.ref == 'staging'";
  has(run(`github.event_name == 'pull_request' && ((${pairMain}) || github.actor == 'someone')`), 'a nested ||');
  has(run(`github.event_name == 'pull_request' && ((${pairMain}) || true)`), 'a literal true or false');
  has(run("github.event_name == 'push' && github.ref != 'refs/heads/main'"), 'a negation is not read');
  has(run("github.event_name == 'push' && !(github.ref == 'refs/heads/main')"), 'a negation is not read');
  has(run(`github.event_name == 'pull_request' && !(${pairMain})`), 'a negation is not read');
  has(run("github.event_name == 'pull_request' && github.base_ref != 'main'"), 'a negation is not read');
  has(run("github.event_name == 'push' && false"), 'a literal true or false is not read');
  has(
    run("github.event_name == 'pull_request' && github.base_ref == 'main' && github.head_ref == 'develop'"),
    'a pair that is no release pair',
  );
  has(run("github.event_name == 'pull_request' && github.head_ref == 'staging'"), 'a head compared outside');
  has(
    run("github.event_name == 'push' && (github.ref == 'refs/heads/main' || github.actor == 'x')"),
    'a nested ||',
  );
  // A release pair with mixed spellings is still the release pair.
  const mixed = pr0("github.event_name == 'pull_request' && github.base_ref == 'staging' && github.event.pull_request.head.ref == 'develop'");
  assert.deepEqual([...expectedLabels('x.yml', mixed, 'staging')], ['release PR']);
  // Two branches joined by && can never both hold: not read.
  has(run("github.event_name == 'pull_request' && github.base_ref == 'staging' && github.base_ref == 'main'"), 'more than one branch');
  has(run("github.event_name == 'push' && github.ref == 'refs/heads/main' && github.ref == 'refs/heads/develop'"), 'more than one branch');
  const mainOrDevelop = "(github.ref == 'refs/heads/main' || github.ref == 'refs/heads/develop')";
  has(run(`github.event_name == 'push' && github.ref == 'refs/heads/main' && ${mainOrDevelop}`), 'more than one branch');
  has(run(`github.event_name == 'pull_request' && github.base_ref == 'main' && ${pairMain}`), 'more than one branch');
  has(run(`github.event_name == 'pull_request' && github.base_ref == 'main' && ((${pairMain}) || (${pairMain}))`), 'more than one branch');
  // Branch names exactly: GitHub compares without case, and other branches are not read.
  has(run("github.event_name == 'push' && github.ref == 'refs/heads/Main'"), 'the branch "Main" is not one of');
  has(run("github.event_name == 'push' && github.ref == 'refs/heads/feature'"), 'the branch "feature"');
  has(run("github.event_name == 'pull_request' && github.base_ref == 'Staging'"), 'the branch "Staging"');
  // Other spellings of a ref and any other narrowing are no known operand.
  for (const operand of [
    "github.ref_name == 'main'",
    "github.event.ref == 'refs/heads/main'",
    "startsWith(github.ref, 'refs/heads/main')",
    'contains(fromJSON(\'["develop"]\'), github.ref)',
    "github.actor == 'nobody'",
    "(github.actor == 'nobody' && github.ref == 'refs/heads/main')",
  ]) {
    has(run(`github.event_name == 'push' && ${operand}`), 'is not read');
  }
  for (const operand of [
    'contains(fromJSON(\'["main"]\'), github.base_ref)',
    "startsWith(github.base_ref, 'stag')",
    "contains(github.event.pull_request.labels.*.name, 'ci')",
  ]) {
    has(run(`github.event_name == 'pull_request' && ${operand}`), 'is not read');
  }
});

test('issue_comment and workflow_run clauses are read only when reviewed and listed', () => {
  const comment = "github.event_name == 'issue_comment' && github.event.comment.user.type != 'Bot'";
  const doc = { on: { issue_comment: null }, jobs: { a: { if: comment } } };
  const cells = { ...NO, develop: 'comment', digest: digestOf(doc) };
  // Unlisted: fails closed, naming the hash to list after review.
  has(checkEntry('x.yml', doc, cells), `the issue_comment clause ${clauseHash(comment)} is no reviewed form`);
  // Listed as a comment it counts as a comment; listed as the gate as PR after Review 1.
  const asComment = { [clauseHash(comment)]: { event: 'issue_comment', kind: 'comment' } };
  assert.deepEqual(checkEntry('x.yml', doc, cells, { reviewed: asComment }), []);
  const asGate = { [clauseHash(comment)]: { event: 'issue_comment', kind: 'gate' } };
  assert.deepEqual([...expectedLabels('x.yml', doc, 'develop', { reviewed: asGate })], ['PR after Review 1']);
  // Listed for another event: fails closed.
  const otherEvent = { [clauseHash(comment)]: { event: 'workflow_run', kind: 'run' } };
  has(checkEntry('x.yml', doc, cells, { reviewed: otherEvent }), 'is no reviewed form');
  // A changed clause (a negated gate text) has another hash and fails closed.
  const gate = "github.event_name == 'issue_comment' && contains(github.event.comment.body, 'First review with ')";
  const negated = gate.replace('contains(', '!contains(');
  const reviewed = { [clauseHash(gate)]: { event: 'issue_comment', kind: 'gate' } };
  const negatedDoc = { on: { issue_comment: null }, jobs: { a: { if: negated } } };
  has(checkEntry('x.yml', negatedDoc, { ...NO, digest: digestOf(negatedDoc) }, { reviewed }), 'is no reviewed form');
  // A clause of another event than push and pull_request is read only as the bare event.
  const narrowed = { on: { schedule: [{ cron: '1 * * * *' }] }, jobs: { a: { if: "github.event_name == 'schedule' && github.repository == 'o/r'" } } };
  has(checkEntry('x.yml', narrowed, { ...NO, digest: digestOf(narrowed) }), 'the schedule clause');
  // No real clause is reviewed: the in-repository gate and guard are retired.
  assert.deepEqual(REVIEWED_CLAUSES, {});
});

test('a job that needs a job with a condition fails closed, and needs is part of the digest', () => {
  const on = { pull_request: { branches: ['main'] } };
  const doc = { on, jobs: { a: { if: RELEASE_INTO_MAIN }, b: { needs: 'a' } } };
  has(checkEntry('x.yml', doc, { ...NO, main: 'release PR', digest: digestOf(doc) }), 'job b needs job a');
  const list = { on, jobs: { a: {}, b: { needs: ['a', 'gone'] } } };
  has(checkEntry('x.yml', list, { ...NO, main: 'PR', digest: digestOf(list) }), 'job b needs job gone');
  const plain = { on, jobs: { a: {}, b: { needs: 'a' } } };
  assert.deepEqual(checkEntry('x.yml', plain, { ...NO, main: 'PR', digest: digestOf(plain) }), []);
  assert.notEqual(digestOf(plain), digestOf({ on, jobs: { a: {}, b: {} } }));
  assert.equal(digestOf({ on, jobs: { a: {}, b: {} } }), digestOf({ on, jobs: { a: { steps: [1] }, b: {} } }));
});

test('a reviewed whole job is read by its hash: it admits only its listed default-branch events', () => {
  const on = { schedule: [{ cron: '1 * * * *' }], issue_comment: null, pull_request: { branches: ['main'] }, workflow_dispatch: null };
  const gate = "!cancelled() && needs.a.result == 'success' && (github.event_name == 'schedule' || github.event_name == 'issue_comment')";
  const doc = { on, jobs: { a: { if: "github.event_name == 'schedule'" }, b: { needs: 'a', if: gate } } };
  const cells = { ...NO, develop: 'schedule + comment', digest: digestOf(doc) };
  // Unlisted: the condition with needs and !cancelled() fails closed.
  has(checkEntry('x.yml', doc, cells), 'job b');
  const listed = { 'x.yml:b': { hash: jobHash(doc.jobs.b), starts: ['schedule', 'issue_comment', 'workflow_dispatch'] } };
  assert.deepEqual(checkEntry('x.yml', doc, cells, { reviewedJobs: listed }), []);
  // A comment of a reviewed job is no gate, and it admits no pull request.
  assert.deepEqual([...expectedLabels('x.yml', doc, 'develop', { reviewedJobs: listed })].sort(), ['comment', 'schedule']);
  assert.deepEqual([...expectedLabels('x.yml', doc, 'main', { reviewedJobs: listed })], []);
  // A changed condition or needs fails until it is reviewed again.
  const changed = { on, jobs: { ...doc.jobs, b: { needs: 'a', if: gate.replace('!cancelled() && ', '') } } };
  has(checkEntry('x.yml', changed, { ...cells, digest: digestOf(changed) }, { reviewedJobs: listed }), 'its reviewed condition or needs changed');
  const otherNeeds = { on, jobs: { ...doc.jobs, b: { needs: ['a'], if: gate } } };
  has(checkEntry('x.yml', otherNeeds, { ...cells, digest: digestOf(otherNeeds) }, { reviewedJobs: listed }), 'its reviewed condition or needs changed');
  // A reviewed job admits no push or pull request.
  const push = { 'x.yml:b': { ...listed['x.yml:b'], starts: ['push'] } };
  has(checkEntry('x.yml', doc, cells, { reviewedJobs: push }), 'a reviewed job admits no push');
  // The real reviewed jobs: the status of a dispatched test and the gate job of the release gate of main.
  assert.deepEqual(Object.keys(REVIEWED_JOBS), ['test.yml:report-result', 'release-gate-main.yml:release-gate']);
  for (const { starts } of Object.values(REVIEWED_JOBS)) assert.deepEqual(starts, ['workflow_dispatch']);
});

test('each job is read on its own: an unconditioned job beside a release-only job makes the cell PR', () => {
  const both = { on: { pull_request: { branches: ['main'] } }, jobs: { a: { if: RELEASE_INTO_MAIN }, b: {} } };
  assert.deepEqual([...expectedLabels('x.yml', both, 'main')], ['PR']);
  has(checkEntry('x.yml', both, { ...NO, main: 'release PR', digest: digestOf(both) }), 'the YAML gives "PR"');
  assert.deepEqual(checkEntry('x.yml', both, { ...NO, main: 'PR', digest: digestOf(both) }), []);
  const onlyRelease = { ...both, jobs: { a: { if: RELEASE_INTO_MAIN } } };
  assert.deepEqual([...expectedLabels('x.yml', onlyRelease, 'main')], ['release PR']);
  // A job condition that admits no push takes push out of the cell.
  const noPush = {
    on: { push: { branches: ['main'] }, workflow_dispatch: null },
    jobs: { a: { if: "github.event_name == 'workflow_dispatch'" } },
  };
  assert.deepEqual([...expectedLabels('x.yml', noPush, 'main')], []);
  const pushToDevelop = {
    on: { push: { branches: ['main', 'develop'] } },
    jobs: { a: { if: "github.event_name == 'push' && github.ref == 'refs/heads/develop'" } },
  };
  assert.deepEqual([...expectedLabels('x.yml', pushToDevelop, 'main')], []);
  assert.deepEqual([...expectedLabels('x.yml', pushToDevelop, 'develop')], ['push']);
  // An unconditioned job beside the gate job runs on every comment.
  const gatePlus = { ...FILES['gate.yml'], jobs: { ...FILES['gate.yml'].jobs, b: {} } };
  assert.deepEqual([...expectedLabels('x.yml', gatePlus, 'develop', OPTS)].sort(), [
    'PR after Review 1',
    'comment',
    'schedule',
  ]);
});

test('trigger and condition forms the checker cannot read fail closed', () => {
  const run = (doc) => checkEntry('x.yml', doc, { ...NO, digest: digestOf(doc) });
  const job = { a: {} };
  has(run({ on: { push: { branches: ['**'] } }, jobs: job }), 'push branches "**" is a pattern');
  has(run({ on: { push: { 'branches-ignore': ['feature/*'] } }, jobs: job }), 'branches-ignore "feature/*"');
  has(run({ on: { push: { branches: ['main'], paths: ['src/**'] } }, jobs: job }), 'push filter paths is not read');
  has(run({ on: { push: { tags: ['v*'] } }, jobs: job }), 'push filter tags is not read');
  has(run({ on: { pull_request: { types: ['closed'] } }, jobs: job }), 'pull_request types closed start no run');
  has(run({ on: { pull_request_target: null }, jobs: job }), 'unsupported trigger pull_request_target');
  has(run({ on: { repository_dispatch: null }, jobs: job }), 'unsupported trigger repository_dispatch');
  has(run({ on: { push: null }, jobs: { a: { if: '${{ false }}' } } }), 'job a: a condition with ${{ is not read');
  has(run({ on: { push: null }, jobs: { a: { if: "github.event_name != 'push'" } } }), 'unsupported condition clause');
  has(run({ on: { push: null }, jobs: { a: { if: "github.ref == 'refs/heads/main'" } } }), 'unsupported condition');
  const mixed = "github.event_name == 'push' && github.event_name == 'schedule'";
  has(run({ on: { push: null }, jobs: { a: { if: mixed } } }), 'unsupported condition clause');
  has(run({ on: { push: null }, jobs: { a: { if: 1 } } }), 'job a: unsupported condition 1');
  // In the table check too, and the cells are then not judged.
  const glob = { ...FILES['build.yml'], on: { ...FILES['build.yml'].on, push: { branches: ['**'] } } };
  has(check(md(), { ...FILES, 'build.yml': glob }), 'build.yml: push branches "**" is a pattern');
  // A canceller, a manual-only and a disabled workflow start nothing, whatever their forms.
  assert.deepEqual(run({ on: { pull_request: { types: ['closed'] } }, jobs: { c: { if: false } } }), []);
  assert.deepEqual(analyse('off.yml', { on: { push: { tags: ['v*'] } }, jobs: job }, { disabled: new Set(['off.yml']) }).errors, []);
});

test('a row of one file is exactly its name linked to its YAML', () => {
  has(check(replaced('build', '[Build]', '[Builder]')), 'the workflow cell must be [Build](../.github/workflows/build.yml)');
  has(check(replaced('build', '(../.github/workflows/build.yml)', '(../.github/workflows/build.yml) (light)')), 'must be');
  const unnamed = { ...FILES, 'rare.yml': { ...FILES['rare.yml'], name: undefined } };
  has(check(md(), unnamed), 'must be [rare.yml](../.github/workflows/rare.yml)');
});

test('parseCell reads labels or —', () => {
  assert.deepEqual([...parseCell('—').labels], []);
  assert.deepEqual([...parseCell('push + PR').labels], ['push', 'PR']);
  assert.match(parseCell('push, PR').error, /unknown label "push, PR"/);
  assert.match(parseCell('').error, /unknown label ""/);
});

test('every runtime cell is the measured mean, and — exactly without a sample', () => {
  has(check(replaced('cancel', '| — | — | — | — |', '| — | — | — | 00:01 |')), 'cancel-a.yml must show — without a sample');
  has(check(md([ROW.rare.replace(/— \|$/, '00:00 |'), ...others('rare')])), 'rare.yml must show — without a sample');
  has(check(replaced('build', '01:00', '—')), 'build.yml must show 01:00 as measured (n 2), not —');
  has(check(replaced('build', '01:00', '00:59')), 'must show 01:00 as measured');
  has(check(replaced('build', '01:00', '1:00')), 'must show 01:00 as measured');
  has(check(replaced('build', '01:00', '01:00 (2)')), 'must show 01:00 as measured');
  has(check(replaced('off', '60:00', '—')), 'off.yml must show 60:00');
  has(check(md(), FILES, withMeasurements({ 'build.yml': [[1, 'push', 70]] })), 'build.yml must show 01:10');
});

test('a missing, unknown, stale or invalid measurement fails', () => {
  const { 'build.yml': _, ...rest } = OPTS.measurements;
  has(check(md(), FILES, { ...OPTS, measurements: rest }), 'no measurement for build.yml');
  const { 'rare.yml': __, ...noRare } = OPTS.measurements;
  has(check(md(), FILES, { ...OPTS, measurements: noRare }), 'no measurement for rare.yml');
  const { 'dynamic/q': ___, ...noDyn } = OPTS.measurements;
  has(check(md(), FILES, { ...OPTS, measurements: noDyn }), 'no measurement for dynamic/q');
  has(check(md(), FILES, withMeasurements({ 'gone.yml': [] })), 'measurement for gone.yml, which is no workflow');
  has(check(md(), FILES, withMeasurements({ 'cancel-a.yml': [[8, 'push', 1]] })), 'cancel-a.yml, whose jobs only skip');
  for (const bad of [
    [[1, 'push', 0]],
    [[1, 'push', -1]],
    [[1, 'push', 1.5]],
    [[0, 'push', 1]],
    [['1', 'push', 1]],
    [[1, '', 1]],
    [[1, 'Push', 1]],
    [[1, 'push']],
    [[1, 'push', 1, 2]],
    [{ id: 1 }],
  ]) {
    has(check(md(), FILES, withMeasurements({ 'hand.yaml': bad })), 'invalid sample of hand.yaml');
  }
  has(check(md(), FILES, withMeasurements({ 'hand.yaml': { mean: 1, n: 1 } })), 'invalid measurement for hand.yaml');
  const twice = [
    [9, 'workflow_dispatch', 1],
    [9, 'workflow_dispatch', 1],
  ];
  has(check(md(), FILES, withMeasurements({ 'hand.yaml': twice })), 'run 9 of hand.yaml is sampled twice');
  // A sample of an event the workflow has no trigger for is stale.
  has(check(md(), FILES, withMeasurements({ 'hand.yaml': [[10, 'push', 1]] })), 'push is no trigger of it');
  has(check(md(), FILES, withMeasurements({ 'rare.yml': [[11, 'schedule', 1]] })), 'run 11 of rare.yml: schedule');
  const prd = withMeasurements({ 'build.yml': [[12, 'pull_request_target', 60]] });
  has(check(md(), FILES, prd), 'pull_request_target is no trigger of it');
  const many = Array.from({ length: MAX_SAMPLES + 1 }, (_, i) => [100 + i, 'workflow_dispatch', 1]);
  has(check(md(), FILES, withMeasurements({ 'hand.yaml': many })), 'hand.yaml has 21 samples, at most 20');
});

test('a heading, prose, a wrong header or a row with another number of cells fails', () => {
  has(check(`# CI workflows\n\n${md()}`), 'the file holds only the table');
  has(check(`${md()}\nSome prose.\n`), 'the file holds only the table');
  has(check(`${md()}\n> Measured on 2026-12-17.\n`), 'the file holds only the table');
  has(check(md().replace('| main | staging |', '| staging | main |')), 'table header');
  has(check(md().replace('| Ø mm:ss |', '| Ø mm:ss | n |')), 'table header');
  has(check(''), 'table header');
  has(check(replaced('build', '01:00 |', '01:00 | 2 |')), '6 cells, expected 5');
});

test('formatMean rounds to the nearest second, half up, as mm:ss', () => {
  assert.equal(formatMean(3.7), '00:04');
  assert.equal(formatMean(6.95), '00:07');
  assert.equal(formatMean(45.5), '00:46');
  assert.equal(formatMean(59.5), '01:00');
  assert.equal(formatMean(146.2), '02:26');
  assert.equal(formatMean(6000), '100:00');
});

test('digestOf covers on and every job condition, and nothing else', () => {
  const doc = { name: 'x', on: { push: { branches: ['a'] } }, jobs: { j: { if: 'x', steps: [1] } } };
  assert.match(digestOf(doc), /^[0-9a-f]{16}$/);
  assert.equal(digestOf(doc), digestOf({ ...doc, name: 'y', jobs: { j: { if: 'x', steps: [2] } } }));
  assert.equal(digestOf({ on: { b: 1, a: 2 } }), digestOf({ on: { a: 2, b: 1 } }));
  assert.notEqual(digestOf(doc), digestOf({ ...doc, jobs: { j: {} } }));
  assert.notEqual(digestOf({ on: 'push' }), digestOf({ on: ['push'] }));
  assert.equal(digestOf({}), digestOf({ on: null, jobs: {} }));
});

test('isManualOnly and isCanceller read the YAML', () => {
  assert.equal(isManualOnly(FILES['hand.yaml']), true);
  assert.equal(isManualOnly({ on: 'workflow_dispatch' }), true);
  assert.equal(isManualOnly({ on: ['workflow_dispatch', 'push'] }), false);
  assert.equal(isManualOnly({}), false);
  assert.equal(isCanceller(CANCELLER), true);
  assert.equal(isCanceller({ jobs: { a: { if: false }, b: { if: 'false' } } }), true);
  assert.equal(isCanceller({ jobs: { a: { if: false }, b: {} } }), false);
  assert.equal(isCanceller({ jobs: {} }), false);
  assert.equal(isCanceller({}), false);
  assert.equal(isCanceller(FILES['build.yml']), false);
});

test('meanOf and parseTable', () => {
  assert.equal(meanOf([]), null);
  assert.equal(meanOf(OPTS.measurements['build.yml']), 59.5);
  const { rows, errors } = parseTable(md());
  assert.deepEqual(errors, []);
  assert.equal(rows.length, 7);
  assert.equal(rows[0].cells[4], '01:00');
});
