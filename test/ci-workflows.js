'use strict';
// The CI workflow table (docs/ci-workflows.md) against the workflow files (.github/workflows/*.yml and *.yaml).
// Its test is test/ci-workflows.test.js (arm ci_workflow_table of test/test-a38-guard.sh).
//
// The file is one table and nothing else, of five columns: the workflow (its `name:` linked to its YAML), what starts
// it automatically for each of the branches main, staging and develop, and its mean active runtime. A branch cell
// names only automatic starts that do work, as labels joined by ` + `, or is `—`:
// - `push`: a push to that branch;
// - `PR`: a pull request into that branch (the target branch); `release PR`: only the release pull request into it
//   (develop → staging, staging → main), as its job conditions require;
// - `PR after Review 1`: a pull request into develop once the Review 1 record of its head exists (the Hub of
//   agent.dfx.swiss dispatches test.yml with the inputs pr and head by itself, so it counts as automatic);
// - `schedule`, `comment`, `CI run`: schedule, issue_comment and workflow_run, which GitHub takes from the default
//   branch's file only, so they belong to the develop cell.
// Every cell of a workflow that starts only by hand (workflow_dispatch), of a workflow disabled on GitHub (DISABLED)
// and of a canceller (every job skipped on every trigger) is `—`.
// WORKFLOWS holds the canonical cells of every file and the digest of its full triggers and job conditions; the
// samples are in MEASUREMENTS. checkTable() fails when
// - a workflow file is linked by no row or by two, a link names no workflow file, or a row without a link is no
//   GitHub-managed workflow of DYNAMIC (a one-to-one match); also a file without a WORKFLOWS entry and an entry
//   without a file;
// - a branch cell differs from the canonical cell of its file (a swapped or missing branch included);
// - the digest of a file's `on` and the `if` of each of its jobs (digestOf) differs from WORKFLOWS: any change of an
//   event, activity type, branch, path, cron, input or job condition, that is of the startup logic, fails until its
//   cells are reviewed and its digest updated;
// - the canonical cells contradict the YAML by the rules of the labels above (checkEntry): each job's condition is
//   read on its own, clause by clause of its top-level `||`, so one job without a condition beside a release-only job
//   makes the cell `PR`, and a condition that skips an event takes that event out of the cell;
// - a trigger or condition form the checker cannot read: an unknown event, a glob in a branch filter, a path or tag
//   filter, pull_request types without opened, synchronize or reopened, a condition with `${{`, or a clause that does
//   not name exactly one event with `github.event_name == '<event>'` (it fails closed and must be extended). A push
//   or pull_request clause is read only from an allowlist of operands joined by `&&`: the event, `github.ref ==
//   'refs/heads/<b>'` (push), the base, the head of a release pair and `head.repo.full_name == github.repository`
//   (pull_request), and a nested `||` of plain push refs or release pairs; every other operand (another spelling of
//   a ref, a negation, a literal, any other narrowing, more than one branch constraint, a branch other than exactly
//   main, staging or develop) is refused. Any other clause is `github.event_name ==
//   '<event>'` alone or an issue_comment or workflow_run clause listed in REVIEWED_CLAUSES; a job that needs a job
//   with a condition is refused too, unless the whole job is listed in REVIEWED_JOBS (its condition and needs by
//   hash, and the default-branch events it admits);
// - a row of one file is not exactly its `name:` linked to its YAML;
// - a file or GitHub-managed workflow has no MEASUREMENTS entry, an entry names no workflow, a canceller has a
//   sample, or a sample is malformed, repeats a run or names an event that is no trigger of its workflow;
// - the runtime cell is not mm:ss of the mean of the file's samples (rounded to the nearest second, half up), or not
//   `—` for a file without a sample;
// - anything but the table is in the file.
// Limit: the narrowing inside a reviewed issue_comment or workflow_run clause (who comments, which run) is not read;
// such a clause counts as a start of its kind, and changing it needs a new review (its hash leaves the list).
//
// Live settings, no part of the repository, read from the GitHub REST API at the cutoff below:
// GET /repos/DFXswiss/front-api (default_branch develop) and GET /repos/DFXswiss/front-api/actions/workflows (every
// registered workflow is `active`, so DISABLED is empty, and no GitHub-managed dynamic workflow is registered, so
// DYNAMIC is empty). The registration full-stack-e2e.yml has no file in this repository and no successful run in the
// window; it is not listed.
const crypto = require('crypto');

const DEFAULT_BRANCH = 'develop';
const BRANCHES = ['main', 'staging', 'develop'];
const DISABLED = new Set();
const DYNAMIC = {};
const MAX_SAMPLES = 20;

// Measurements: per workflow file the samples [run ID, event, active seconds], newest first.
// Method: GitHub Actions REST API, cutoff 2026-12-17T22:14:17Z. Per workflow
// GET /repos/DFXswiss/front-api/actions/workflows/<file>/runs?status=success&per_page=100&created=2026-11-18..<cutoff>;
// of these only first attempts (run_attempt 1, re-runs excluded), the latest up to 20 whose active time is positive.
// Per run GET /actions/runs/<id>/jobs?per_page=100; the active time of a run is the length of the union of the
// start-to-end intervals of its successful jobs, so queue time and gaps between jobs are not counted and parallel
// jobs are not counted twice. Cancelled, failed and skip-only runs (no runner time) do not count. The mean is the
// arithmetic mean of the samples; a file without a sample shows `—`.
// Counts at the cutoff: 20 samples each for auto-release-pr.yaml, front-api-dev.yaml,
// release-source-branch.yml and test.yml; front-api-stg.yaml 4,
// front-api-prd.yaml 3, cancel-light-test.yml 0 (its only job is always skipped). core-publish.yaml and
// db-routes-pg.yml are new with this branch and have no run yet (0). release-gate-main.yml (the release gate of main)
// is not on the default branch at the cutoff and is not measured (0).
// Reproduce: repeat the queries with the same filters and cutoff; later runs change the sample, so a new measurement
// replaces a whole entry here and its table cell together. Limits: the samples are small for workflows that run
// rarely, runner speed varies, and a run's work depends on its event, so the mean is no limit and no estimate of one
// run.
const MEASUREMENTS = {
  'auto-release-pr.yaml': [
    [49456000812, 'push', 10], [49453636879, 'push', 7], [49436467283, 'push', 6], [49344874977, 'push', 11],
    [49341772738, 'push', 8], [49322128698, 'push', 6], [49240107292, 'push', 4], [49011380008, 'push', 5],
    [49011289875, 'push', 6], [48553113812, 'push', 4], [48549787846, 'push', 5], [48548623790, 'push', 6],
    [48528078216, 'push', 17], [48522399390, 'push', 5], [48501989732, 'push', 5], [48410481363, 'push', 5],
    [48396981193, 'push', 5], [48376260991, 'push', 6], [48362081102, 'push', 6], [48361972038, 'push', 12],
  ],
  'cancel-light-test.yml': [],
  'core-publish.yaml': [],
  'db-routes-pg.yml': [],
  'front-api-dev.yaml': [
    [50169306974, 'push', 26], [49453636854, 'push', 21], [49436467263, 'push', 20], [49341772798, 'push', 26],
    [49322128641, 'push', 21], [49240107236, 'push', 26], [49011379899, 'push', 22], [49011289865, 'push', 18],
    [48553113960, 'push', 20], [48549787980, 'push', 32], [48548623902, 'push', 31], [48528078057, 'push', 25],
    [48501989733, 'push', 23], [48410481278, 'push', 23], [48396981150, 'push', 38], [48376261092, 'push', 20],
    [48362081152, 'push', 30], [48359348578, 'push', 28], [48344591490, 'push', 27], [48340889265, 'push', 30],
  ],
  'front-api-prd.yaml': [
    [49456488734, 'push', 21], [49400579244, 'push', 21], [48746868836, 'workflow_dispatch', 21],
  ],
  'front-api-stg.yaml': [
    [49456000888, 'push', 22], [49344874631, 'push', 19], [48522399333, 'push', 21], [48361972344, 'push', 58],
  ],
  'release-gate-main.yml': [],
  'release-source-branch.yml': [
    [49456462691, 'pull_request', 5], [49454847401, 'pull_request', 6], [49453645014, 'pull_request', 7],
    [49400414467, 'pull_request', 8], [49342715783, 'pull_request', 6], [49341784999, 'pull_request', 5],
    [49322147436, 'pull_request', 5], [49240116454, 'pull_request', 6], [49011386035, 'pull_request', 12],
    [49011295053, 'pull_request', 4], [48553123574, 'pull_request', 6], [48549801696, 'pull_request', 7],
    [48548636362, 'pull_request', 6], [48527910425, 'pull_request', 5], [48522413347, 'pull_request', 8],
    [48522339908, 'pull_request', 4], [48501998947, 'pull_request', 5], [48410493477, 'pull_request', 11],
    [48396997666, 'pull_request', 6], [48376284968, 'pull_request', 4],
  ],
  'test.yml': [
    [50169306918, 'push', 157], [50164858144, 'workflow_dispatch', 142], [50162694654, 'workflow_dispatch', 136],
    [50162484715, 'workflow_dispatch', 163], [49557718727, 'workflow_dispatch', 156],
    [49556991418, 'workflow_dispatch', 131], [49456488566, 'push', 159], [49456000922, 'push', 131],
    [49453645037, 'pull_request', 140], [49436467239, 'push', 167], [49400579246, 'push', 125],
    [49369073022, 'workflow_dispatch', 133], [49344874701, 'push', 139], [49341785008, 'pull_request', 163],
    [49341772935, 'push', 137], [49336263567, 'workflow_dispatch', 150], [49334168237, 'workflow_dispatch', 130],
    [49322147396, 'pull_request', 179], [49322128637, 'push', 144], [49261370855, 'workflow_dispatch', 142],
  ],
};

const NONE = '—';
const cells = (main, staging, develop) => ({ main, staging, develop });
const OFF = cells(NONE, NONE, NONE);

// The canonical branch cells and the digest (digestOf) of every workflow file.
const WORKFLOWS = {
  'auto-release-pr.yaml': { ...cells(NONE, 'push', 'push'), digest: '1752b9f8c6e0f52b' },
  'cancel-light-test.yml': { ...OFF, digest: '752eae41d2d750b1' },
  // A push to main publishes the core package; otherwise only by hand.
  'core-publish.yaml': { ...cells('push', NONE, NONE), digest: 'c6e759732234280d' },
  // The Postgres integration suite starts only by hand.
  'db-routes-pg.yml': { ...OFF, digest: '097e053c98d748ba' },
  'front-api-dev.yaml': { ...cells(NONE, NONE, 'push'), digest: 'aba857a275ec6ea6' },
  'front-api-prd.yaml': { ...cells('push', NONE, NONE), digest: '987ee577799b4daf' },
  'front-api-stg.yaml': { ...cells(NONE, 'push', NONE), digest: '3f0d30757a60e44d' },
  // The release gate of main: its verdict job on the release pull request staging -> main; its gate job (a reviewed
  // whole job) only by hand from the default branch, which is no label.
  'release-gate-main.yml': { ...cells('release PR', NONE, NONE), digest: '909bc4cb27fcbbd2' },
  // No job condition: every pull request into staging or main starts it (the fail-closed source check).
  'release-source-branch.yml': { ...cells('PR', 'PR', NONE), digest: '7faec80eaa52e92e' },
  'test.yml': {
    ...cells('push + release PR', 'push + release PR', 'push + PR after Review 1'),
    digest: '3941cb33aafcecbe',
  },
};

const HEADER = ['Workflow', ...BRANCHES, 'Ø mm:ss'];
const LABELS = ['push', 'PR', 'release PR', 'PR after Review 1', 'schedule', 'comment', 'CI run'];
// The head that makes a pull request into a branch its release pull request.
const RELEASE_HEAD = { main: 'staging', staging: 'develop' };
// The light workflows the Hub of agent.dfx.swiss dispatches after Review 1 (LIGHT of test/ci-start-rule.test.js; the
// test compares them).
const GATE_DISPATCHES = new Set(['test.yml']);

function formatMean(seconds) {
  const s = Math.round(seconds);
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

// The arithmetic mean of the active seconds of samples, or null without a sample.
function meanOf(samples) {
  if (samples.length === 0) return null;
  return samples.reduce((sum, [, , seconds]) => sum + seconds, 0) / samples.length;
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, canonical(value[k])]),
    );
  }
  return value ?? null;
}

// SHA-256 (first 16 hex digits) of the canonical JSON of `on`, the `if` of every job (null without one) and, when a
// job has one, the `needs` of every job (a job is skipped when a job it needs is skipped).
function digestOf(doc) {
  const jobs = Object.entries(doc.jobs ?? {});
  const ifs = Object.fromEntries(jobs.map(([id, j]) => [id, j?.if ?? null]));
  const startup = { on: doc.on, ifs };
  if (jobs.some(([, j]) => j?.needs !== undefined)) {
    startup.needs = Object.fromEntries(jobs.map(([id, j]) => [id, j?.needs ?? null]));
  }
  const text = JSON.stringify(canonical(startup));
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
}

function eventsOf(on) {
  if (typeof on === 'string') return { [on]: null };
  if (Array.isArray(on)) return Object.fromEntries(on.map((e) => [e, null]));
  return on ?? {};
}

const isFalse = (cond) => cond === false || cond === 'false';

// Every job skipped on every trigger (`if: false`): no runner time.
function isCanceller(doc) {
  const conds = Object.values(doc.jobs ?? {}).map((j) => j?.if);
  return conds.length > 0 && conds.every(isFalse);
}

function isManualOnly(doc) {
  const events = Object.keys(eventsOf(doc.on));
  return events.length > 0 && events.every((e) => e === 'workflow_dispatch');
}

// The events this checker reads. workflow_call starts nothing by itself.
const KNOWN_EVENTS = [
  'push',
  'pull_request',
  'workflow_dispatch',
  'workflow_call',
  'schedule',
  'issue_comment',
  'workflow_run',
];
// The pull request activity types that start a run for new work on the pull request.
const WORK_TYPES = ['opened', 'synchronize', 'reopened'];

// Whether a push or pull_request filter of a trigger matches a branch (exact names; globs are refused).
function matches(cfg, branch) {
  if (cfg?.branches) return cfg.branches.includes(branch);
  return !(cfg?.['branches-ignore'] ?? []).includes(branch);
}

// The parts of an expression split at a top-level operator (outside parentheses and quoted strings).
function splitTop(text, op) {
  const parts = [];
  let depth = 0;
  let quoted = false;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (c === "'") quoted = !quoted;
    else if (!quoted && c === '(') depth += 1;
    else if (!quoted && c === ')') depth -= 1;
    else if (!quoted && depth === 0 && text.startsWith(op, i)) {
      parts.push(text.slice(start, i).trim());
      start = i + op.length;
      i += op.length - 1;
    }
  }
  parts.push(text.slice(start).trim());
  return parts;
}

// The expression without parentheses that enclose all of it.
function unwrap(text) {
  let t = text.trim();
  while (t.startsWith('(') && closingOf(t) === t.length - 1) t = t.slice(1, -1).trim();
  return t;
}

// The index of the parenthesis that closes the one at index 0, or -1.
function closingOf(text) {
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "'") quoted = !quoted;
    else if (!quoted && text[i] === '(') depth += 1;
    else if (!quoted && text[i] === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// The reviewed issue_comment and workflow_run clauses: the first 16 hex digits of the SHA-256 of the clause text
// (whitespace collapsed, outer parentheses removed) and what the clause starts. Their narrowing (marker texts,
// posters, the signalling run) is not read: each was reviewed as a whole, and any change of it fails until it is
// reviewed again and listed here. `gate`: a comment that a workflow turns into a dispatch of the light workflow
// (`PR after Review 1`), which no longer stands for Review 1, because Review 1 is a record of the Hub and no comment;
// `comment`: other comments; `run`: a finished run of another workflow (`CI run`).
// None today: the in-repository gate and guard are retired, and no workflow of this repository starts on a comment or
// on another workflow's run.
const REVIEWED_CLAUSES = {};

const clauseHash = (text) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);

// The reviewed whole jobs: a job whose condition no clause form above reads (it needs a job with a condition, joins
// `!cancelled()` and the result of that job with its clauses by `&&`, or narrows a dispatch to a ref), reviewed as a
// whole. Key `<file>:<job>`;
// `hash` is jobHash of its `if` and `needs`, `starts` the events it admits, each one of schedule, issue_comment and
// workflow_dispatch: GitHub takes them from the default branch's file, so they count for the develop cell only, a
// comment as `comment` (never as the gate) and a dispatch as no label. It admits no push and no pull request. Its
// narrowing (which comment, which needed job's result, which ref) is not read: any change of the condition or of `needs`
// changes the hash and fails until it is reviewed again and listed here.
// - release-gate-main.yml:release-gate, the gate job of the release gate of main (CONTRIBUTING.md, Test and review
//   protocol): only a manual run from the default branch; no comment, no schedule, never a pull request (that is the
//   verdict job's) and never a push. test/ci-start-rule.test.js pins its condition exactly.
// - test.yml:report-result, which posts the result of a dispatched `test` as a commit status: the condition of `test`
//   behind `always()`, so it also runs when `test` failed or was cancelled. Its push and release pull request runs are
//   those of `test`, whose own condition brings them into the cells. test/ci-start-rule.test.js pins the whole job.
const REVIEWED_JOBS = {
  'test.yml:report-result': {
    hash: 'fdd4f37a008e0eea',
    starts: ['workflow_dispatch'],
  },
  'release-gate-main.yml:release-gate': {
    hash: '9a090665f2e93b9f',
    starts: ['workflow_dispatch'],
  },
};
const REVIEWED_JOB_STARTS = ['schedule', 'issue_comment', 'workflow_dispatch'];

// The hash of a job's condition (whitespace collapsed) and its needs, for REVIEWED_JOBS.
const jobHash = (job) =>
  clauseHash(JSON.stringify({ if: String(job?.if ?? '').replace(/\s+/g, ' ').trim(), needs: job?.needs ?? null }));

// A job of REVIEWED_JOBS as the events it admits (the shape of jobOf), an error when its condition or needs changed
// or its entry names another event, or null for a job that is not listed.
function reviewedJobOf(file, id, job, reviewedJobs = REVIEWED_JOBS) {
  const entry = reviewedJobs[`${file}:${id}`];
  if (!entry) return null;
  const hash = jobHash(job);
  if (entry.hash !== hash) {
    return { error: `job ${id}: its reviewed condition or needs changed (hash ${hash}); review it again and list it` };
  }
  const other = entry.starts.find((event) => !REVIEWED_JOB_STARTS.includes(event));
  if (other !== undefined) return { error: `job ${id}: a reviewed job admits no ${other}; extend the checker` };
  return { clauses: entry.starts.map((event) => ({ event, text: '', kind: event === 'issue_comment' ? 'comment' : undefined })) };
}

// A job condition as the events it admits: { all } without a condition, { never } for `if: false`, else the clauses
// of its top-level `||`. Only these clause forms are read, everything else fails closed:
// - `github.event_name == '<event>'` alone, for any trigger the checker reads;
// - a push or pull_request clause of the operands that refFormError allows;
// - an issue_comment or workflow_run clause listed in REVIEWED_CLAUSES.
function jobOf(id, cond, reviewed = REVIEWED_CLAUSES) {
  if (cond === undefined || cond === null || cond === true || cond === 'true') return { all: true };
  if (isFalse(cond)) return { never: true };
  if (typeof cond !== 'string') return { error: `job ${id}: unsupported condition ${JSON.stringify(cond)}` };
  if (cond.includes('${{')) return { error: `job ${id}: a condition with \${{ is not read; write it bare` };
  const clauses = [];
  for (const part of splitTop(cond.replace(/\s+/g, ' '), '||')) {
    const text = unwrap(part);
    const events = [...text.matchAll(/github\.event_name == '([a-z_]+)'/g)].map((m) => m[1]);
    if (/github\.event_name\s*!=/.test(text) || new Set(events).size !== 1) {
      return { error: `job ${id}: unsupported condition clause "${text}"; extend the checker` };
    }
    const [event] = events;
    if (text === `github.event_name == '${event}'`) {
      clauses.push({ event, text });
      continue;
    }
    if (event === 'push' || event === 'pull_request') {
      const refError = refFormError(event, text);
      if (refError) return { error: `job ${id}: ${refError} in "${text}"; extend the checker` };
      clauses.push({ event, text });
      continue;
    }
    const known = reviewed[clauseHash(text)];
    if (!known || known.event !== event) {
      return { error: `job ${id}: the ${event} clause ${clauseHash(text)} is no reviewed form; review it and list it` };
    }
    clauses.push({ event, text, kind: known.kind });
  }
  return { clauses };
}

const REF = String.raw`(?:github\.ref|github\.base_ref|github\.head_ref|github\.event\.pull_request\.(?:base|head)\.ref)`;
const BASE = String.raw`(?:github\.event\.pull_request\.base\.ref|github\.base_ref)`;
const HEAD = String.raw`(?:github\.event\.pull_request\.head\.ref|github\.head_ref)`;
const PAIR = new RegExp(String.raw`${BASE} == '([^']+)' && ${HEAD} == '([^']+)'`, 'g');
const PUSH_REF = /^github\.ref == 'refs\/heads\/[^']+'$/;

// The operands of a conjunction, nested parenthesised conjunctions flattened.
function atomsOf(text) {
  return splitTop(text, '&&').flatMap((part) => {
    const inner = unwrap(part);
    return splitTop(inner, '&&').length > 1 ? atomsOf(inner) : [inner];
  });
}

// The parenthesised groups of an expression that hold an `||` of their own.
function orGroupsOf(text) {
  const groups = [];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== '(') continue;
    const end = closingOf(text.slice(i));
    if (end < 0) continue;
    const inner = text.slice(i + 1, i + end);
    if (splitTop(inner, '||').length > 1) groups.push(inner);
  }
  return groups;
}

// Why the ref comparisons of a push or pull_request clause cannot be read, or null. Only plain `==` comparisons
// count: a negated ref (`!=`, `!`), a head compared outside a release pair (base and head of develop -> staging or
// staging -> main), and a nested `||` other than one of plain push refs or of release pairs are refused.
function refFormError(event, text) {
  const bare = text.replace(/'[^']*'/g, "''");
  if (new RegExp(`${REF}\\s*!=`).test(text) || /!/.test(bare)) return 'a negation is not read';
  if (/\b(false|true)\b/.test(bare)) return 'a literal true or false is not read';
  // Only known operands, joined by a top-level &&: the event, a plain branch ref (push) or base, head and head
  // repository (pull_request), and a nested || of plain refs or release pairs (checked below). Anything else, also
  // another spelling of a ref (github.ref_name, github.event.ref, startsWith, contains), is not read.
  const known =
    event === 'push'
      ? [/^github\.event_name == '[a-z_]+'$/, PUSH_REF]
      : [
          /^github\.event_name == '[a-z_]+'$/,
          new RegExp(`^${BASE} == '[^']+'$`),
          new RegExp(`^${HEAD} == '[^']+'$`),
          /^github\.event\.pull_request\.head\.repo\.full_name == github\.repository$/,
        ];
  const atoms = atomsOf(text);
  for (const atom of atoms) {
    if (known.some((re) => re.test(atom))) continue;
    // A nested || is read only as a list of plain refs or release pairs (orGroupsOf, below).
    if (splitTop(atom, '||').length > 1) continue;
    return `the operand "${atom}" is not read`;
  }
  // One branch constraint per clause (one ref or base, one release pair or one || group): several joined by && are
  // not read.
  const branchAtom = event === 'push' ? PUSH_REF : new RegExp(`^${BASE} == '[^']+'$`);
  const constraints = atoms.filter((atom) => branchAtom.test(atom) || splitTop(atom, '||').length > 1);
  if (constraints.length > 1) return 'more than one branch constraint joined by && is not read';
  // Branch names exactly as GitHub has them: expressions compare strings without case, so `Main` would match main.
  const names = [
    ...[...text.matchAll(/github\.ref == 'refs\/heads\/([^']*)'/g)].map((m) => m[1]),
    ...[...text.matchAll(new RegExp(`(?:${BASE}|${HEAD}) == '([^']*)'`, 'g'))].map((m) => m[1]),
  ];
  const other = names.find((name) => !BRANCHES.includes(name));
  if (other !== undefined) return `the branch "${other}" is not one of ${BRANCHES.join(', ')}`;
  const pairs = [...text.matchAll(PAIR)];
  if (pairs.some(([, base, head]) => RELEASE_HEAD[base] !== head)) return 'a pair that is no release pair';
  const heads = [...text.matchAll(new RegExp(`${HEAD} ==`, 'g'))].length;
  if (heads !== pairs.length) return 'a head compared outside a release pair';
  for (const group of orGroupsOf(text)) {
    const parts = splitTop(group, '||').map(unwrap);
    const plain =
      event === 'push'
        ? parts.every((p) => PUSH_REF.test(p))
        : parts.every((p) => new RegExp(`^${PAIR.source}$`).test(p));
    if (!plain) return 'a nested || that is not a list of plain refs or release pairs';
  }
  return null;
}

// The branches a clause compares a ref with, or null without such a comparison.
function refsOf(text, pattern) {
  const refs = [...text.matchAll(pattern)].map((m) => m[1]);
  return refs.length > 0 ? refs : null;
}

// Whether the clause limits a pull request into branch to its release pull request.
function isReleaseOnly(text, branch) {
  const head = RELEASE_HEAD[branch];
  if (!head) return false;
  // The same pair pattern the allow-list accepts (either spelling of base and head, also mixed).
  return [...text.matchAll(PAIR)].some(([, base, pairHead]) => base === branch && pairHead === head);
}

// What a clause admits for event on branch: null (nothing), true, or for pull_request 'PR' or 'release PR'.
function clauseAdmits(clause, event, branch) {
  if (clause.event !== event) return null;
  if (event === 'push') {
    const refs = refsOf(clause.text, /github\.ref == 'refs\/heads\/([^']+)'/g);
    return refs === null || refs.includes(branch) ? true : null;
  }
  if (event === 'pull_request') {
    const bases = refsOf(clause.text, /(?:github\.event\.pull_request\.base\.ref|github\.base_ref) == '([^']+)'/g);
    if (bases !== null && !bases.includes(branch)) return null;
    return isReleaseOnly(clause.text, branch) ? 'release PR' : 'PR';
  }
  return true;
}

// The errors of trigger and condition forms this checker cannot read (none for a manual-only, disabled or skip-only
// workflow, which starts nothing).
function unsupportedOf(doc, reviewed, file = '', reviewedJobs = REVIEWED_JOBS) {
  const errors = [];
  const on = eventsOf(doc.on);
  for (const event of Object.keys(on)) {
    if (!KNOWN_EVENTS.includes(event)) errors.push(`unsupported trigger ${event}; extend the checker`);
  }
  for (const event of ['push', 'pull_request']) {
    const cfg = on[event];
    if (!cfg || typeof cfg !== 'object') continue;
    for (const key of ['paths', 'paths-ignore', 'tags', 'tags-ignore']) {
      if (key in cfg) errors.push(`${event} filter ${key} is not read; extend the checker`);
    }
    for (const key of ['branches', 'branches-ignore']) {
      const glob = (cfg[key] ?? []).find((b) => /[*?[\]!+]/.test(String(b)));
      if (glob !== undefined) errors.push(`${event} ${key} "${glob}" is a pattern; extend the checker`);
    }
  }
  const types = on.pull_request?.types;
  if (types && !types.some((t) => WORK_TYPES.includes(t))) {
    errors.push(`pull_request types ${types.join(', ')} start no run for new work; extend the checker`);
  }
  const jobs = doc.jobs ?? {};
  for (const [id, job] of Object.entries(jobs)) {
    // A reviewed whole job: its condition and needs are read as listed.
    const whole = reviewedJobOf(file, id, job, reviewedJobs);
    if (whole) {
      if (whole.error) errors.push(whole.error);
      continue;
    }
    const parsed = jobOf(id, job?.if, reviewed);
    if (parsed.error) errors.push(parsed.error);
    // A job that needs a job with a condition inherits that condition; the checker does not combine them.
    const needs = [job?.needs ?? []].flat();
    const conditioned = needs.find((n) => !(n in jobs) || !jobOf(n, jobs[n]?.if, reviewed).all);
    if (conditioned !== undefined) errors.push(`job ${id} needs job ${conditioned}, which has a condition or no job`);
  }
  return errors;
}

// The labels the YAML gives each branch cell, by the rules at the top of this file, and the forms it cannot read.
// ctx: { disabled, reviewed, reviewedJobs, dispatched }, by default DISABLED, REVIEWED_CLAUSES, REVIEWED_JOBS and
// GATE_DISPATCHES.
function analyse(file, doc, ctx = {}) {
  const disabled = ctx.disabled ?? DISABLED;
  const reviewed = ctx.reviewed ?? REVIEWED_CLAUSES;
  const reviewedJobs = ctx.reviewedJobs ?? REVIEWED_JOBS;
  const dispatched = ctx.dispatched ?? GATE_DISPATCHES;
  const labels = Object.fromEntries(BRANCHES.map((b) => [b, new Set()]));
  if (isManualOnly(doc) || disabled.has(file) || isCanceller(doc)) return { labels, errors: [] };
  const errors = unsupportedOf(doc, reviewed, file, reviewedJobs);
  const on = eventsOf(doc.on);
  const jobs = Object.entries(doc.jobs ?? {})
    .map(([id, job]) => reviewedJobOf(file, id, job, reviewedJobs) ?? jobOf(id, job?.if, reviewed))
    .filter((j) => !j.error && !j.never);
  // What the jobs admit together for an event on a branch: a job without a condition admits every run of it; a job
  // with a condition admits what its clauses (those that pass the filter) admit.
  const admitted = (event, branch, { filter = () => true, unconditioned = true } = {}) =>
    jobs
      .flatMap((j) => {
        if (j.all) return unconditioned ? [event === 'pull_request' ? 'PR' : true] : [];
        return j.clauses.filter(filter).map((c) => clauseAdmits(c, event, branch));
      })
      .filter((a) => a !== null);
  const gateComment = (c) => c.kind === 'gate';
  for (const branch of BRANCHES) {
    const cell = labels[branch];
    if ('push' in on && matches(on.push, branch) && admitted('push', branch).length > 0) cell.add('push');
    if ('pull_request' in on && matches(on.pull_request, branch)) {
      const kinds = admitted('pull_request', branch);
      if (kinds.includes('PR')) cell.add('PR');
      else if (kinds.includes('release PR')) cell.add('release PR');
    }
    if (branch !== DEFAULT_BRANCH) continue;
    // The gate: a job limited to a gate comment, or a dispatch with the head input that the Hub sends on the Review 1
    // record.
    const viaComment =
      'issue_comment' in on && admitted('issue_comment', branch, { filter: gateComment, unconditioned: false }).length;
    const viaDispatch = dispatched.has(file) && 'head' in (on.workflow_dispatch?.inputs ?? {}) && admitted('workflow_dispatch', branch).length;
    if (viaComment || viaDispatch) cell.add('PR after Review 1');
    if ('schedule' in on && admitted('schedule', branch).length > 0) cell.add('schedule');
    // Any other comment that starts a job.
    const otherComment = (c) => !gateComment(c);
    if ('issue_comment' in on && admitted('issue_comment', branch, { filter: otherComment }).length > 0) {
      cell.add('comment');
    }
    if ('workflow_run' in on && admitted('workflow_run', branch).length > 0) cell.add('CI run');
  }
  return { labels, errors };
}

// The labels the YAML gives a branch cell (forms the checker cannot read are reported by checkEntry).
function expectedLabels(file, doc, branch, ctx = {}) {
  return analyse(file, doc, ctx).labels[branch];
}

function parseCell(cell) {
  if (cell === NONE) return { labels: new Set() };
  const parts = cell.split(' + ');
  const bad = parts.find((p) => !LABELS.includes(p));
  if (bad !== undefined) return { error: `unknown label "${bad}" (allowed: ${LABELS.join(', ')}, ${NONE})` };
  if (new Set(parts).size !== parts.length) return { error: `a label repeats in "${cell}"` };
  return { labels: new Set(parts) };
}

// The errors of a WORKFLOWS entry against its YAML.
function checkEntry(file, doc, entry, ctx = {}) {
  const errors = [];
  const actual = digestOf(doc);
  if (entry.digest !== actual) {
    errors.push(`${file}: triggers or job conditions changed (digest ${actual}); review its cells and digest`);
  }
  const { labels, errors: unsupported } = analyse(file, doc, ctx);
  if (unsupported.length > 0) return [...errors, ...unsupported.map((e) => `${file}: ${e}`)];
  for (const branch of BRANCHES) {
    const cell = parseCell(entry[branch]);
    if (cell.error) {
      errors.push(`${file} ${branch}: ${cell.error}`);
      continue;
    }
    const want = [...labels[branch]].sort().join(' + ');
    const got = [...cell.labels].sort().join(' + ');
    const shown = want === '' ? NONE : want;
    if (want !== got) errors.push(`${file} ${branch}: the YAML gives "${shown}", the cell "${entry[branch]}"`);
  }
  return errors;
}

// The errors of the samples of one workflow; with its parsed YAML (doc), every sample's event must be one of its
// triggers (a GitHub-managed workflow has no YAML).
function checkSamples(file, samples, doc) {
  if (!Array.isArray(samples)) return [`invalid measurement for ${file}`];
  const errors = [];
  if (samples.length > MAX_SAMPLES) errors.push(`${file} has ${samples.length} samples, at most ${MAX_SAMPLES}`);
  const ids = new Set();
  for (const sample of samples) {
    const [id, event, seconds] = Array.isArray(sample) ? sample : [];
    const valid =
      Array.isArray(sample) &&
      sample.length === 3 &&
      Number.isSafeInteger(id) &&
      id > 0 &&
      typeof event === 'string' &&
      /^[a-z_]+$/.test(event) &&
      Number.isSafeInteger(seconds) &&
      seconds > 0;
    if (!valid) errors.push(`invalid sample of ${file}: ${JSON.stringify(sample)}`);
    else if (ids.has(id)) errors.push(`run ${id} of ${file} is sampled twice`);
    else if (doc && !(event in eventsOf(doc.on))) errors.push(`run ${id} of ${file}: ${event} is no trigger of it`);
    else ids.add(id);
  }
  return errors;
}

// The rows of the table; the file holds nothing else.
function parseTable(md) {
  const errors = [];
  const rows = [];
  let header = null;
  md.split('\n').forEach((line, i) => {
    if (line.trim() === '') return;
    if (!line.startsWith('|')) {
      errors.push(`line ${i + 1}: the file holds only the table: ${line}`);
      return;
    }
    const parts = line
      .slice(1, line.endsWith('|') ? -1 : undefined)
      .split('|')
      .map((c) => c.trim());
    if (!header) header = parts;
    else if (parts.every((c) => /^:?-+:?$/.test(c))) return;
    else rows.push({ line: i + 1, cells: parts });
  });
  if (!header || header.join('|') !== HEADER.join('|')) errors.push(`the table header must be: ${HEADER.join(' | ')}`);
  return { rows, errors };
}

// The files a workflow cell links, or the GitHub-managed workflow it names.
function filesOf(cell, dynamic) {
  const links = [...cell.matchAll(/\[[^\]]+\]\(([^)]*)\)/g)].map((m) => m[1]);
  if (links.length === 0) {
    const file = Object.keys(dynamic).find((f) => dynamic[f].name === cell);
    return file ? { files: [file] } : { error: `"${cell}" links no workflow file and is no GitHub-managed workflow` };
  }
  const bad = links.find((l) => !/^\.\.\/\.github\/workflows\/[^/]+\.ya?ml$/.test(l));
  if (bad) return { error: `link ${bad} is not ../.github/workflows/<file>.yml or .yaml` };
  return { files: links.map((l) => l.slice('../.github/workflows/'.length)) };
}

// files: { '<file name>': <parsed YAML> } of every *.yml and *.yaml under .github/workflows.
function checkTable(md, files, opts = {}) {
  const measurements = opts.measurements ?? MEASUREMENTS;
  const dynamic = opts.dynamic ?? DYNAMIC;
  const workflows = opts.workflows ?? WORKFLOWS;
  const disabled = opts.disabled ?? DISABLED;
  const reviewed = opts.reviewed ?? REVIEWED_CLAUSES;
  const { rows, errors } = parseTable(md);
  const seen = new Set();
  for (const { line, cells: row } of rows) {
    const at = `line ${line}`;
    if (row.length !== HEADER.length) {
      errors.push(`${at}: ${row.length} cells, expected ${HEADER.length}`);
      continue;
    }
    const [wfCell, ...rest] = row;
    const meanCell = rest[BRANCHES.length];
    const linked = filesOf(wfCell, dynamic);
    if (linked.error) {
      errors.push(`${at}: ${linked.error}`);
      continue;
    }
    // A row of one file is exactly its `name:` linked to its YAML (rows that share their cells may name a group).
    const [only] = linked.files;
    if (linked.files.length === 1 && files[only]) {
      const want = `[${files[only].name ?? only}](../.github/workflows/${only})`;
      if (wfCell !== want) errors.push(`${at}: the workflow cell must be ${want}`);
    }
    for (const file of linked.files) {
      if (seen.has(file)) {
        errors.push(`${at}: ${file} is in two rows`);
        continue;
      }
      seen.add(file);
      const isDynamic = file in dynamic;
      if (!isDynamic && !files[file]) {
        errors.push(`${at}: ${file} is no file under .github/workflows`);
        continue;
      }
      const entry = isDynamic ? dynamic[file] : workflows[file];
      if (!entry) errors.push(`${at}: WORKFLOWS has no entry for ${file}`);
      else {
        BRANCHES.forEach((branch, i) => {
          if (rest[i] !== entry[branch]) errors.push(`${at}: ${branch} of ${file} must be: ${entry[branch]}`);
        });
      }
      const samples = measurements[file];
      if (!samples) {
        errors.push(`${at}: no measurement for ${file}`);
        continue;
      }
      // Malformed samples give no mean; checkSamples reports them below.
      if (checkSamples(file, samples, files[file]).length > 0) continue;
      const mean = meanOf(samples);
      const want = mean === null ? NONE : formatMean(mean);
      if (meanCell !== want) {
        const why = mean === null ? 'without a sample' : `as measured (n ${samples.length})`;
        errors.push(`${at}: ${file} must show ${want} ${why}, not ${meanCell}`);
      }
    }
  }
  for (const file of Object.keys(files)) {
    if (!seen.has(file)) errors.push(`missing row for ${file}`);
    if (workflows[file]) errors.push(...checkEntry(file, files[file], workflows[file], { ...opts, disabled, reviewed }));
  }
  for (const file of Object.keys(dynamic)) if (!seen.has(file)) errors.push(`missing row for ${file}`);
  for (const file of Object.keys(workflows)) if (!(file in files)) errors.push(`WORKFLOWS entry ${file} has no file`);
  for (const file of [...Object.keys(files), ...Object.keys(dynamic)]) {
    if (!(file in measurements)) errors.push(`no measurement for ${file}`);
  }
  for (const [file, samples] of Object.entries(measurements)) {
    if (!(file in files) && !(file in dynamic)) errors.push(`measurement for ${file}, which is no workflow`);
    errors.push(...checkSamples(file, samples, files[file]));
    if (file in files && isCanceller(files[file]) && Array.isArray(samples) && samples.length > 0) {
      errors.push(`measurement for ${file}, whose jobs only skip`);
    }
  }
  return [...new Set(errors)];
}

module.exports = {
  BRANCHES,
  DEFAULT_BRANCH,
  DISABLED,
  GATE_DISPATCHES,
  DYNAMIC,
  HEADER,
  MAX_SAMPLES,
  MEASUREMENTS,
  WORKFLOWS,
  REVIEWED_CLAUSES,
  REVIEWED_JOBS,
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
};
