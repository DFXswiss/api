'use strict';
// Enforcement of the CI start rule of the A38 method with the local facts of
// this repository (CONTRIBUTING.md, CI start rule). Arm ci_start_rule of
// test/test-a38-guard.sh. The Hub of
// agent.dfx.swiss dispatches the light workflows after Review 1 and judges A38
// with its check run agent/approval; no workflow of this repository does
// either. It parses every workflow with a YAML parser and fails when:
//   a) a job outside the LIGHT, CANCELLER, CONTROL and DEPLOY lists below
//      can start on an automatic trigger (anything but workflow_dispatch and
//      workflow_call), or a light workflow starts on anything but push to
//      exactly develop, staging and main, the release pull requests,
//      workflow_dispatch (with the inputs pr and head) and workflow_call;
//   b) a light, canceller, control or deploy job has services or a
//      container, Docker outside the image build of a deploy job, a light job
//      drives a browser or starts a service, a job starts another workflow
//      run or sends a dispatch (except the image-published notice of a deploy
//      job), or a control job has other steps than its listed ones, a
//      build/test command or an unlisted action;
//   c) a job can take a runner on a pull-request-related event (pull_request*,
//      issue_comment, workflow_run, check_run, check_suite, status,
//      merge_group) of an ordinary pull request: every such job is
//      release-pull-request-only (pull_request into staging/main only, with
//      the exact release gate; Release source branch is the listed fail-closed
//      exception) or skipped (`if: false`); the light workflow has the exact
//      job condition, including the dispatch head check;
//   d) concurrency: a light workflow and its canceller have exactly the light
//      group with cancel-in-progress true; the control checks keep one group
//      per pull request or ref with cancel-in-progress true; deploy and the
//      serialized control workflows cancel no run in progress
//      (cancel-in-progress: false; a newer run replaces a waiting one) and
//      keep their groups;
//   e) a workflow outside CONTROL has schedule or workflow_run, an if: names a
//      label other than `ci`, or a workflow names ci:full;
//   f) a job other than the owner of a required check carries a required check
//      name, or any job carries a check name of the release gate (a skipped
//      job of that name counts as passed); a name of the release gate (its
//      workflow or a job) carries "A38";
//   g) a light workflow has not exactly one canceller: on push with
//      branches-ignore exactly develop, staging, main, and only skipped jobs;
//   h) a workflow's complete trigger set (with push branches, pull request
//      bases and types, crons, workflow_run sources, manual input names)
//      differs from TRIGGER_ALLOWLIST, a workflow is not listed there, or any workflow uses status, check_suite, check_run,
//      merge_group, pull_request_target or pull_request_review(_comment);
//   i) a whole-file-pinned control workflow (canceller, release source
//      branch, release gate) differs from its pinned content hash;
//   j) a retired workflow of the old in-repository gate and guard
//      (ci-after-review-1.yml, a38-guard.yml, a38-pr-event.yml) is back, or a
//      workflow_run names `dfx pr guard`, `a38 pr event` or `ci after review 1`;
//   k) a heavy check is in the CI. It runs only outside it, in the nightly
//      measuring run and with scripts/heavy-runs/run.js (CONTRIBUTING.md, Heavy
//      suites), so no job is in none of the lists above, also not one that
//      starts only by hand (workflow_dispatch) or from another workflow
//      (workflow_call), and no listed job, no script of test/ and no npm
//      script of any package.json starts a run of test/heavy-runs.json, also
//      not through a shell file anywhere in the repository;
//   l) a workflow sets no workflow-level permissions, or any workflow or job
//      other than the release gate's gate and verdict jobs may write check
//      runs (checks: write or write-all): the check runs "release gate" and
//      "release gate / <item>" are written only by them; no job of the release
//      gate may write Actions (it starts and cancels no run); commit
//      statuses are written only by the two report jobs of the light workflow
//      (REPORT_JOBS), which rule b pins as whole jobs.
// A new heavy suite is a run of test/heavy-runs.json, never a workflow
// (CONTRIBUTING.md, Heavy suites).
//
// Run directly, it checks .github/workflows, then proves every rule: each
// mutation of MUTATIONS alone (on a copy) must make the check or the
// condition scenarios fail. The mutation cases run in worker processes of this file, one
// per CPU (CI_START_RULE_JOBS overrides the number; 1 runs them in this
// process), and are judged in the order of MUTATIONS with the same messages.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { isDeepStrictEqual } = require('util');
const YAML = require('yaml');
const { heavyFiles: heavyTestsOf, readDefinition } = require('../scripts/heavy-runs/run');

const repoRoot = path.resolve(__dirname, '..');
const workflowDir = path.join(repoRoot, '.github', 'workflows');

// file:job. Light: format, lint, types, build, unit tests without any service,
// normally under five minutes on the runner.
const LIGHT = new Set(['test.yml:test']);
const LIGHT_FILES = [...new Set([...LIGHT].map((k) => k.split(':')[0]))].sort();
// The retired workflows of the in-repository gate and guard (ADR-871 of
// DFXswiss/agent, phase 3): the Hub of agent.dfx.swiss took over their work, so
// none of them may come back and no workflow_run may follow their names.
const RETIRED_FILES = ['ci-after-review-1.yml', 'a38-guard.yml', 'a38-pr-event.yml'];
const RETIRED_NAMES = ['ci after review 1', 'dfx pr guard', 'a38 pr event'];
// Canceller workflow of each light workflow.
const CANCELLERS = { 'cancel-light-test.yml': 'test.yml' };
const CANCELLER_KEYS = new Set(['cancel-light-test.yml:cancel']);
// Control workflows run no build and no test of the change.
const CONTROL = new Set([
  'release-source-branch.yml:release-source',
  'auto-release-pr.yaml:create-release-pr',
  'release-gate-main.yml:release-gate',
  'release-gate-main.yml:release-verdict',
]);
const CONTROL_STEPS = {
  // API reads and the check runs of the head only, no checkout, build or test
  'release-gate-main.yml:release-gate': ['Judge the items of the release gate on the head of the release pull request'],
  'release-gate-main.yml:release-verdict': ['Judge the release pull request and end its run by the release gate'],
  'release-source-branch.yml:release-source': [
    'Reject any head other than the previous branch of the release path',
    'Checkout',
    // git and scripts/release-ancestry.sh only (#58), no build or test
    'Require one merge base with the base branch',
    'Reject staging commits that are not on develop',
    // reads two kinds of files of the head and measures nothing
    'Require a current response time of every endpoint',
    // reads files of the head and starts no test
    'Require a current result of every heavy test run',
    // reads the rows of the public app as files and starts no test
    'Require a current result of every full-stack E2E run of DFXswiss/app',
  ],
  'auto-release-pr.yaml:create-release-pr': ['Checkout', 'Open the missing release pull requests'],
};
const CONTROL_ACTIONS = ['actions/checkout'];
// The node commands of a control job: scripts without a dependency that
// build and test nothing. Each counts only as the whole last line of its step.
const CONTROL_COMMANDS = {
  'release-source-branch.yml:release-source': /\nnode scripts\/((response-times|heavy-runs)\/check\.js|heavy-runs\/app-e2e\.js --root "\$app")\n?$/,
};
const BUILD_OR_TEST_COMMAND = /(^|[\s;&|(`$])(npm|npx|node|yarn|pnpm|make|docker|docker-compose)(\s|$)|bash\s+(\.\/)?test\//m;
const BROWSER_OR_SERVICE =
  /playwright\s+(install|test)|puppeteer|browser-actions\/|cypress|systemctl\s+start|\bservice\s+\S+\s+start\b|pg_ctl/i;
const START_WORKFLOW_COMMAND = /\bgh\s+(workflow\s+run|run\s+rerun)\b/;
// The commands that start a run of test/heavy-runs.json. The checks of the rows
// (check.js, app-e2e.js) and the tests beside the tool start none.
const HEAVY_COMMANDS = [
  // the tool by its path, also without its ending
  /\bheavy-runs\/run(\.js)?(?![\w.-])/,
  // the tool after a cd into its folder or through a variable that holds the folder
  /\bheavy-runs\/*(?![\w./*-])[\s\S]*?\bnode\b[^\n;&|]*?[\s/]run(\.js)?(?![\w.-])/,
  // a heavy test file as an argument of node or in a variable
  /(\bnode\b[^\n;&|]*|=\S*)\.pg\.test(\.js)?(?![\w.-])/,
];
// A variable a command sets, the one of a for loop, and the use of one.
const VARIABLE =
  /(?<![\w$.{-])([A-Za-z_]\w*)=((?:"[^"]*"|'[^']*'|[^\s;&|()<>`"'])*)|(?<![\w-])for\s+([A-Za-z_]\w*)\s+in\s+([^\n;]*)|\$\{\{\s*env\.\w+\s*\}\}|\$\{\w+\}|\$[A-Za-z_]\w*/g;
const USED = /\$\{\{\s*env\.(\w+)\s*\}\}|\$\{(\w+)\}|\$([A-Za-z_]\w*)/g;
// The command with the values of the variables it sets itself, each from its line
// on. One that takes its value from another command stays a name.
function withValues(command) {
  const values = new Map();
  const filled = (text) => text.replace(USED, (use, a, b, c) => values.get(a ?? b ?? c) ?? use);
  return command.replace(VARIABLE, (found, name, value, item, items) => {
    if (!name && !item) return filled(found);
    const given = filled(value ?? items);
    if (/\$\(|`|\$$/.test(given)) values.delete(name ?? item);
    else values.set(name ?? item, given.replace(/["']/g, ''));
    return name ? `${name}=${given}` : `for ${item} in ${given}`;
  });
}
// The conditions test, [ and [[, which start nothing. One with a command inside
// stays.
const CONDITION =
  /(^|[\n;&|(!{]|(?<![\w-])(?:if|elif|while|until|then|else|do)(?=\s))\s*(?:\[\[\s[^\n(`]*?\s\]\]|\[\s[^\n;&|(`]*?\s\]|test\s[^\n;&|()`]*)/g;
// The root of the repository as a GitHub expression, whose spaces would split a
// path into words, and as the variable of the runner at the end of a word.
const WORKSPACE_EXPRESSION = /\$\{\{\s*github\.workspace\s*\}\}/gi;
const WORKSPACE = /\$(?:GITHUB_WORKSPACE|\{GITHUB_WORKSPACE\})\/?$/;
// A command as the shell reads it: a backslash at the end of a line joins it with
// the next one, the workspace expression is the variable of the runner, quotes are
// no part of a word, and a/./b and a//b are a/b.
const asShellReads = (command) =>
  withValues(command.replace(/\\\r?\n/g, '').replace(WORKSPACE_EXPRESSION, () => '${GITHUB_WORKSPACE}'))
    .replace(/[\\'"]/g, '')
    .replace(/\/(?:\.?\/)*(?:\.(?=[\s;&|)]|$))?/g, '/')
    .replace(CONDITION, '$1 true');
// The heavy test files of this repository.
const HEAVY_TESTS = heavyTestsOf(readDefinition().heavy);
// Whether a folder, a file or a glob from the root holds a heavy test file.
const holdsHeavyTest = (place) =>
  HEAVY_TESTS.some((file) => place === '.' || [place, `${place}/**`].some((glob) => path.posix.matchesGlob(file, glob)));
// What stands before the last variable without a known value is taken for the
// root of the repository, as in "$repo_root"/test.
const UNKNOWN = /^.*\$(?:\{[^}]*\}|[@*]|\w*)\/?/;
const placeOf = (folder, word) => path.posix.join(UNKNOWN.test(word) ? '.' : folder, word.replace(UNKNOWN, '')).replace(/\/$/, '');
// The options of node --test whose value is a word of its own, and redirections.
const NO_TEST_FILE =
  /\s(?:-r|--require|--import|--test-(?:name-pattern|skip-pattern|concurrency|timeout|reporter|reporter-destination|shard|isolation))\s+\S+|\d*[<>]+\s*\S*/g;
// Whether node --test finds a heavy test file: by a folder, by a glob, or because
// it names none and takes the folder it runs in. `folder` is where the command starts.
function findsHeavyTest(text, folder) {
  const outer = [];
  let at = folder;
  for (const part of text.split(/([\n;&|()`])/)) {
    if (part === '(') outer.push(at);
    if (part === ')') at = outer.pop() ?? at;
    const words = part.replace(NO_TEST_FILE, ' ').trim().split(/\s+/);
    const cd = words.indexOf('cd');
    if (cd >= 0) at = placeOf(at, words.slice(cd + 1).find((word) => !word.startsWith('-')) ?? '$HOME');
    const node = words.findIndex((word) => /(^|\/)node$/.test(word));
    if (node < 0 || !words.includes('--test', node)) continue;
    const named = words.slice(node + 1).filter((word) => !word.startsWith('-'));
    // A variable alone can hold any file, but the workspace is the root itself.
    const places = named.filter((word) => word.replace(UNKNOWN, '') || WORKSPACE.test(word)).map((word) => placeOf(at, word));
    if (!named.some((word) => /[/.*$]/.test(word))) places.push(at);
    if (places.some(holdsHeavyTest)) return true;
  }
  return false;
}
// Whether a command starts a heavy run; `folder` is where it starts, from the root.
function startsHeavyRun(command, folder = '.') {
  const text = asShellReads(command);
  return HEAVY_COMMANDS.some((pattern) => pattern.test(text)) || findsHeavyTest(text, folder);
}
// All files below `root` but those of folders that hold no source.
const NO_SOURCES = new Set(['.git', 'node_modules', 'dist', 'build-test', 'coverage']);
function filesIn(root, folder = '') {
  return fs.readdirSync(path.join(root, folder), { withFileTypes: true }).flatMap((entry) => {
    const name = path.posix.join(folder, entry.name);
    if (entry.isDirectory()) return NO_SOURCES.has(entry.name) ? [] : filesIn(root, name);
    return entry.isFile() ? [name] : [];
  });
}
// The shell files a job can call, by their path below `root`, with their text.
function shellFilesIn(root) {
  const texts = filesIn(root).map((name) => [name, fs.readFileSync(path.join(root, name), 'utf8')]);
  return new Map(texts.filter(([name, text]) => /\.(ba)?sh$/.test(name) || /^#!.*\b(ba|da|k|z)?sh\b/.test(text)));
}
// Whether a command names a shell file, by its file name alone: the folder can
// come from a cd or a variable.
function callsFile(command, file) {
  const name = path.posix.basename(file).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^\\w.-])${name}(?![\\w.-])`).test(asShellReads(command));
}
// The shell files a command goes through to a heavy run, none for one that
// starts it itself, or undefined when it reaches none. `folder` is where the
// command starts; a shell file is read as if it started in the root. `seen` holds
// the files followed already, so files that call each other end.
function heavyChain(command, files, folder = '.', seen = new Set()) {
  if (startsHeavyRun(command, folder)) return [];
  for (const [file, text] of files) {
    if (seen.has(file) || !callsFile(command, file)) continue;
    seen.add(file);
    const rest = heavyChain(text, files, '.', seen);
    if (rest) return [file, ...rest];
  }
  return undefined;
}
// Only the shell files that reach a heavy run: a command that names none of
// them needs no second walk through the others.
const heavyFilesOf = (files) => new Map([...files].filter(([, text]) => heavyChain(text, files)));
const through = (chain) => (chain.length ? ` through ${chain.join(' -> ')}` : '');
const HEAVY_FILES = heavyFilesOf(shellFilesIn(repoRoot));
// The command of a step with its variables and the folder it runs in.
function commandOf(step, job, workflow) {
  const env = [workflow, job, step].flatMap((from) => Object.entries(from.env ?? {}));
  const given = env.map(([name, value]) => `${name}='${String(value).replaceAll("'", '')}'\n`).join('');
  const folder = [step, job.defaults?.run, workflow.defaults?.run].map((from) => from?.['working-directory']).find(Boolean);
  return `${given}${folder ? `cd ${folder}\n` : ''}${step.run ?? ''}`;
}
const DEPLOY_NOTIFY = /-f\s+event_type=image-published\b/;
const PR_GROUP = '${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}';
const PUSH_GROUP = '${{ github.workflow }}-${{ github.ref }}';
const DEPLOY = new Set([
  'front-api-dev.yaml:build-and-push',
  'front-api-stg.yaml:build-and-push',
  'front-api-prd.yaml:build-and-push',
  // The core package publish (#50): on a push to main, build then publish
  // a new version to npmjs; never cancelled.
  'core-publish.yaml:build',
  'core-publish.yaml:publish',
]);
const SERIALIZED_CONTROL = new Set(['auto-release-pr.yaml', 'release-gate-main.yml']);
const SERIALIZED_GROUPS = {
  'front-api-stg.yaml': 'front-api-stg',
  'auto-release-pr.yaml': 'auto-release-pr',
};
// Required checks (CONTRIBUTING.md, CI runs) and the one job that owns each name.
const REQUIRED_CHECK_OWNERS = {
  test: 'test.yml:test',
  'Release source branch': 'release-source-branch.yml:release-source',
};

const MANUAL_TRIGGERS = new Set(['workflow_dispatch', 'workflow_call']);
const LIGHT_TRIGGERS = new Set(['pull_request', 'push', 'workflow_dispatch', 'workflow_call']);
const LONG_LIVED_BRANCHES = ['develop', 'main', 'staging'];
const RELEASE_BASES = ['main', 'staging'];
const LIGHT_PR_TYPES = ['opened', 'reopened', 'synchronize'];
const PR_RELATED = /^(pull_request.*|issue_comment|workflow_run|check_run|check_suite|status|merge_group)$/;

// A release pull request: develop -> staging or staging -> main of this repository.
const RELEASE_PR =
  "github.event.pull_request.head.repo.full_name == github.repository && ((github.event.pull_request.base.ref == 'staging' && github.event.pull_request.head.ref == 'develop') || (github.event.pull_request.base.ref == 'main' && github.event.pull_request.head.ref == 'staging'))";
// The light job: push to a long-lived branch, a release pull request, or a
// dispatch whose head is still the branch head.
const LIGHT_IF = `(github.event_name == 'push' && (github.ref == 'refs/heads/develop' || github.ref == 'refs/heads/staging' || github.ref == 'refs/heads/main')) || (github.event_name == 'pull_request' && ${RELEASE_PR}) || github.event_name == 'workflow_dispatch'`;
// A dispatch whose head is no longer the branch head is never skipped (a
// skipped required check counts as passed): the first step of the light job,
// before any checkout, fails it.
const LIGHT_HEAD_STEP = 'Require the dispatched head to be the branch head';
const LIGHT_HEAD_STEP_ENV = {
  EVENT_NAME: '${{ github.event_name }}',
  INPUT_HEAD: '${{ inputs.head }}',
  EVENT_SHA: '${{ github.sha }}',
  BASE_REF: '${{ github.event.pull_request.base.ref }}',
  HEAD_REF: '${{ github.event.pull_request.head.ref }}',
  HEAD_REPO: '${{ github.event.pull_request.head.repo.full_name }}',
  THIS_REPO: '${{ github.repository }}',
};
// Status functions that let a step run after a failed step.
// GitHub expression semantics (docs: Expressions, operators): falsy are
// false, 0, -0, '', null and NaN; == compares strings without case, values of
// the same type directly, arrays and objects by identity, and otherwise
// coerces both sides to numbers (null 0, true 1, false 0, a string its number
// with '' as 0 and anything else NaN, an array or object NaN); NaN equals
// nothing. format() replaces {n} and reads {{ and }} as literal braces.
function ghTruthy(v) {
  return !(v === '' || v === 0 || v === null || v === undefined || v === false || (typeof v === 'number' && Number.isNaN(v)));
}
function ghToNumber(v) {
  if (v === null || v === undefined) return 0;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'number') return v;
  if (typeof v === 'string') {
    const t = v.trim();
    return t === '' ? 0 : Number(t);
  }
  return NaN;
}
function ghEqual(a, b) {
  const x = a === undefined ? null : a;
  const y = b === undefined ? null : b;
  if (typeof x === 'string' && typeof y === 'string') return x.toLowerCase() === y.toLowerCase();
  const kind = (v) => (v === null ? 'null' : Array.isArray(v) ? 'object' : typeof v);
  if (kind(x) === kind(y)) return kind(x) === 'number' ? !Number.isNaN(x) && x === y : x === y;
  const nx = ghToNumber(x);
  const ny = ghToNumber(y);
  return !Number.isNaN(nx) && !Number.isNaN(ny) && nx === ny;
}
function ghFormat(template, args) {
  const text = String(template);
  let out = '';
  for (let i = 0; i < text.length; ) {
    if (text.startsWith('{{', i)) {
      out += '{';
      i += 2;
    } else if (text.startsWith('}}', i)) {
      out += '}';
      i += 2;
    } else if (text[i] === '{') {
      const m = /^\{(\d+)\}/.exec(text.slice(i));
      if (!m) throw new Error(`format: bad placeholder in ${text}`);
      out += String(args[Number(m[1])] ?? '');
      i += m[0].length;
    } else if (text[i] === '}') {
      throw new Error(`format: lone } in ${text}`);
    } else {
      out += text[i];
      i += 1;
    }
  }
  return out;
}
// Expression semantics, checked on every run (and the seven conditions GitHub
// runs after a failed step).
const EXPRESSION_CASES = [
  ["1 == '1'", true],
  ['null == 0', true],
  ['false == 0', true],
  ["'' == 0", true],
  ["fromJSON('true') == 1", true],
  ["contains(fromJSON('[1]'), '1')", true],
  ["format('{{0}}', 'x')", '{0}'],
  ["format('{{0}}', 'x') == '{0}'", true],
  ["format('{0}-{{1}}', 'a')", 'a-{1}'],
  ["null == ''", true],
  ["'abc' == 'ABC'", true],
  ["'a' == 0", false],
  ["true == 'true'", false],
  ["fromJSON('[1]') == 1", false],
  ["!(fromJSON('[1]') == 1)", true],
];
function runExpressionCases() {
  const failures = [];
  for (const [text, expected] of EXPRESSION_CASES) {
    try {
      const value = evaluate(text, {});
      if (value !== expected) failures.push(`${text} is ${JSON.stringify(value)}, GitHub gives ${JSON.stringify(expected)}`);
    } catch (error) {
      failures.push(`${text}: ${error.message}`);
    }
  }
  for (const [condition, allowed] of STEP_CONDITION_CASES) {
    if (stepConditionAllowed(condition) !== allowed) failures.push(`a later step with if: ${condition} is ${allowed ? 'refused' : 'allowed'}, expected ${allowed ? 'allowed' : 'refused'}`);
  }
  return failures;
}

// A later step of a light job never runs after a failed step. The rule is
// structural and independent of any event: a condition without a status
// function is allowed (GitHub reads it as success() && (...)); one with a
// status function (any case, ${{ }} unwrapped) is allowed only as exactly
// success() or a top-level conjunction whose first
// operand is exactly success() (the whole may be in parentheses). Everything
// else, and anything that does not tokenize, is refused.
const STATUS_FUNCTION = /\b(success|failure|always|cancelled)\s*\(/i;
function stepConditionAllowed(condition) {
  if (condition === undefined || typeof condition === 'boolean' || typeof condition === 'number') return true;
  // No trim: GitHub keeps text outside a template. A value with ${{ is read as
  // an expression only when it is exactly ${{ ... }} with nothing before or
  // after (not even a space or the newline of a block scalar); otherwise the
  // template reader makes it format(...), which drops the implicit
  // success() && and runs the step: refused.
  const raw = String(condition);
  let text = raw;
  if (raw.includes('${{')) {
    const whole = /^\$\{\{([\s\S]*)\}\}$/.exec(raw);
    if (!whole) return false;
    text = whole[1];
  }
  // Any ${{ or }} left after that one outer template (also inside a string)
  // makes the template reader split the value the same way: refused.
  if (/\$\{\{|\}\}/.test(text)) return false;
  let tokens;
  try {
    tokens = tokenize(text);
  } catch {
    return false;
  }
  // Unbalanced parentheses are refused.
  let balance = 0;
  for (const t of tokens) {
    if (t.type === 'op' && t.value === '(') balance += 1;
    if (t.type === 'op' && t.value === ')') balance -= 1;
    if (balance < 0) return false;
  }
  if (balance !== 0) return false;
  if (!STATUS_FUNCTION.test(text)) return true;
  const isCall = (ts, name) => ts.length === 3 && ts[0].type === 'word' && ts[0].value.toLowerCase() === name && ts[1].value === '(' && ts[2].value === ')';
  // strip parentheses that enclose the whole expression
  const enclosed = (ts) => {
    if (ts.length < 2 || ts[0].value !== '(' || ts[ts.length - 1].value !== ')') return false;
    let depth = 0;
    for (let i = 0; i < ts.length; i += 1) {
      if (ts[i].type === 'op' && ts[i].value === '(') depth += 1;
      if (ts[i].type === 'op' && ts[i].value === ')') depth -= 1;
      if (depth === 0 && i < ts.length - 1) return false;
    }
    return true;
  };
  while (enclosed(tokens)) tokens = tokens.slice(1, -1);
  // cancelled() is no allowed form: it runs after a failed first step when
  // the run is then cancelled (only an exactly listed cleanup step may)
  if (isCall(tokens, 'success')) return true;
  // split at the top level: no || there, the first && operand exactly success()
  const operands = [[]];
  let depth = 0;
  for (const t of tokens) {
    if (t.type === 'op' && t.value === '(') depth += 1;
    if (t.type === 'op' && t.value === ')') depth -= 1;
    if (depth === 0 && t.type === 'op' && t.value === '||') return false;
    if (depth === 0 && t.type === 'op' && t.value === '&&') operands.push([]);
    else operands[operands.length - 1].push(t);
  }
  return operands.length >= 2 && isCall(operands[0], 'success') && operands.slice(1).every((o) => o.length > 0);
}
// [condition, allowed]
const STEP_CONDITION_CASES = [
  ['success()', true],
  ['Success()', true],
  ['${{ success() }}', true],
  ['cancelled()', false],
  ['Cancelled()', false],
  ["success() && github.event_name == 'push'", true],
  ["success() && (github.ref == 'refs/heads/main' || always())", true],
  ["(success() && github.actor == 'x')", true],
  ["github.event_name == 'push'", true],
  ['always()', false],
  ['Always()', false],
  ['FAILURE()', false],
  ['!cancelled()', false],
  ['!success()', false],
  ['success() || true', false],
  ['always() == 1', false],
  ["failure() == '1'", false],
  ['success() == 0', false],
  ["always() && github.ref == 'refs/heads/main'", false],
  ["failure() && github.actor == 'x'", false],
  ["success() && x || always()", false],
  ['(success()) || true', false],
  ['success() &&', false],
  ["always() && 1 == '1'", false],
  ["always() && format('{{0}}', 'x') == '{0}'", false],
  ['success() < 1', false],
  // a template inside the condition (GitHub's template reader drops success() &&)
  ["success() && '${{ always() }}'", false],
  ["success() && '${{ success() }}'", false],
  ["success() && github.ref != '${{ always() }}'", false],
  ["success() && 'x${{ failure() }}y'", false],
  ["'${{ github.ref }}' == 'refs/heads/main'", false],
  ["${{ success() && '${{ always() }}' }}", false],
  ["github.ref == 'a}}b'", false],
  ['${{ success() }} && ${{ always() }}', false],
  ["${{ success() && github.ref == 'refs/heads/main' }}", true],
  // text outside the one template (GitHub keeps it: format(...), no success() &&)
  ['${{ success() }} ', false],
  [' ${{ success() }}', false],
  ['${{ success() }}\n', false],
  ['\n${{ success() }}', false],
  ["x${{ success() }}", false],
  // unbalanced parentheses
  ["success() && (github.ref == 'x'", false],
  ["success() && github.ref == 'x')", false],
  ['((success())', false],
  ["github.ref == 'x')", false],
  // whitespace around a plain expression is no template text
  ['success()\n', true],
  [' success() ', true],
];
// Cleanup steps of a light job that may run after a failure, exactly
// ({ name, if }); the light job test has none.
const LIGHT_CLEANUP_STEPS = { 'test.yml:test': [] };
// The exact actions (name@ref) a light job may use. A remote action can run a
// pre: hook (JS runs.pre, container pre-entrypoint) before the fail-closed
// first step and write BASH_ENV or PATH through $GITHUB_ENV / $GITHUB_PATH,
// or start a container; every other uses:, local and docker:// ones included,
// and a job-level reusable workflow are refused.
const LIGHT_ACTIONS = {
  'test.yml:test': [
    'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1',
    'actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce',
  ],
};
// The exact workflow- and job-level env of each light job (none today).
const LIGHT_ENV = { 'test.yml:test': { workflow: {}, job: {} } };
const LIGHT_HEAD_CHECK = 'if [ "$EVENT_NAME" = "workflow_dispatch" ] && [ "$INPUT_HEAD" != "$EVENT_SHA" ]; then';
// The whole run text of the first step, exactly (whitespace normalised): no
// early exit 0, no guard around the exit 1, nothing else. On a pull_request
// event it repeats the release check of the job condition in bash, which
// compares case-sensitively (GitHub's expression == ignores case).
const LIGHT_HEAD_RUN = [
  LIGHT_HEAD_CHECK,
  `echo "::error::The branch moved after the gate's check (dispatched for '\${INPUT_HEAD}', branch head \${EVENT_SHA}); the new head needs its own dispatch."`,
  'exit 1',
  'fi',
  'if [ "$EVENT_NAME" = "pull_request" ]; then',
  'case "${BASE_REF}:${HEAD_REF}" in',
  'staging:develop | main:staging) ;;',
  '*)',
  `echo "::error::Only the release pull requests develop -> staging and staging -> main run test on pull_request (got '\${HEAD_REF}' -> '\${BASE_REF}'; branch names are case-sensitive)."`,
  'exit 1',
  ';;',
  'esac',
  'if [ "$HEAD_REPO" != "$THIS_REPO" ]; then',
  `echo "::error::A release pull request comes from \${THIS_REPO} itself (got '\${HEAD_REPO}'; names are case-sensitive)."`,
  'exit 1',
  'fi',
  'fi',
].join('\n');
// The jobs that report a dispatched light run as a commit status, because
// GitHub does not count the check runs of a workflow_dispatch run on a pull
// request. Jobs of their own, so the light job, which runs the code of the pull
// request, keeps its read-only token. Each is pinned as a whole: only
// statuses: write, only steps that post, no checkout. The result job needs the pending job,
// so the result is posted last, and it also runs when the light job failed or
// was cancelled. Both run whenever the light job does, and only their step is
// limited to a dispatch: a skipped job would leave a skipped check run on the
// head of a release, which the Hub then does not merge. The context is no
// required check name and does not start with one and ' / '.
const REPORT_CONTEXT = 'test (workflow_dispatch)';
const REPORT_RUN = [
  'case "$RESULT" in',
  'pending) state=pending text=running ;;',
  'success) state=success text=passed ;;',
  'failure) state=failure text=failed ;;',
  'cancelled) state=error text=cancelled ;;',
  '*) state=error text="no result" ;;',
  'esac',
  'for try in 1 2 3; do',
  `if gh api -X POST "repos/\${GITHUB_REPOSITORY}/statuses/\${GITHUB_SHA}" -f state="$state" -f context="${REPORT_CONTEXT}" -f description="$text" -f target_url="\${GITHUB_SERVER_URL}/\${GITHUB_REPOSITORY}/actions/runs/\${GITHUB_RUN_ID}" >/dev/null; then`,
  'exit 0',
  'fi',
  'if [ "$try" -lt 3 ]; then sleep 2; fi',
  'done',
  'if [ "$state" = "pending" ]; then',
  'echo "::warning::The pending commit status was not posted; the result follows."',
  'exit 0',
  'fi',
  'echo "::error::The commit status of the result (${state}) was not posted; re-run this job."',
  'exit 1',
].join(' ');
// The verdict of the light job on the rows of the touched heavy test runs, a
// status of its own: a heavy run, always outside the CI, comes after green light
// checks, so no light check asks for its row. The Hub knows the status by this name. It is
// posted before the result, and a failed post leaves the result pending.
const ROWS_CONTEXT = 'heavy test rows';
const ROWS_STEP_NAME = 'Post the commit status of the heavy test rows';
const ROWS_PASSED = 'every touched heavy run has a renewed row that passed or is ignored';
const ROWS_FAILED = 'a touched heavy run needs a renewed row that passed; see the job test';
const ROWS_STEP = {
  name: ROWS_STEP_NAME,
  if: "github.event_name == 'workflow_dispatch' && needs.test.outputs.heavy_rows != ''",
  env: { GH_TOKEN: '${{ github.token }}', ROWS: '${{ needs.test.outputs.heavy_rows }}' },
  run: [
    'case "$ROWS" in',
    `success) state=success text="${ROWS_PASSED}" ;;`,
    `*) state=failure text="${ROWS_FAILED}" ;;`,
    'esac',
    'for try in 1 2 3; do',
    `if gh api -X POST "repos/\${GITHUB_REPOSITORY}/statuses/\${GITHUB_SHA}" -f state="$state" -f context="${ROWS_CONTEXT}" -f description="$text" -f target_url="\${GITHUB_SERVER_URL}/\${GITHUB_REPOSITORY}/actions/runs/\${GITHUB_RUN_ID}" >/dev/null; then`,
    'exit 0',
    'fi',
    'if [ "$try" -lt 3 ]; then sleep 2; fi',
    'done',
    'echo "::error::The commit status heavy test rows (${state}) was not posted; re-run this job."',
    'exit 1',
  ].join(' '),
};
// The output of the light job that carries the verdict, and nothing else.
const LIGHT_OUTPUTS = { 'test.yml:test': { heavy_rows: '${{ steps.heavy.outputs.rows }}' } };
const reportJob = (head, result, before = []) => ({
  ...head,
  permissions: { statuses: 'write' },
  'runs-on': 'ubuntu-latest',
  'timeout-minutes': 1,
  steps: [...before, { name: 'Post the commit status', if: "github.event_name == 'workflow_dispatch'", env: { GH_TOKEN: '${{ github.token }}', RESULT: result }, run: REPORT_RUN }],
});
const REPORT_JOBS = {
  'test.yml:report-pending': reportJob(
    { name: 'report test as pending', if: LIGHT_IF },
    'pending',
  ),
  'test.yml:report-result': reportJob(
    {
      name: 'report the result of test',
      needs: ['report-pending', 'test'],
      if: `always() && (${LIGHT_IF})`,
    },
    '${{ needs.test.result }}',
    [ROWS_STEP],
  ),
};
// The two steps of the light job that judge a list, and their script.
const LIST_STEPS = {
  'Response times': 'scripts/response-times/check.js',
  'Results of the heavy test runs': 'scripts/heavy-runs/check.js',
};
// The runner of each light job, exactly.
const LIGHT_RUNS_ON = { 'test.yml:test': 'ubuntu-latest' };
// Release-pull-request-only jobs other than the light ones and their exact
// condition (none today).
const RELEASE_ONLY_IF = {};
// Release source branch runs on every pull request into staging or main: it is
// the check that rejects a non-release pull request there. No branch requires a
// status check today; once an admin applies README.md step 5 it is a required
// check, and skipped, it would then count as passed.
const RELEASE_FAIL_CLOSED = new Set(['release-source-branch.yml:release-source']);
// The release gate of main (CONTRIBUTING.md, Test and review protocol): the
// workflow "release gate" writes one check run per item ("release gate /
// release review", "release gate / Cloudflare security review") and the overall check run "release gate", the
// required check of main, on the head of the release pull request into main
// through the checks API. Its gate job runs only by hand, from the default
// branch (a dispatch from another branch runs that branch's copy of the file);
// no comment, schedule or finished run starts it (develop's rule,
// CONTRIBUTING.md). Its verdict job runs only on the release pull request's
// own pull_request events; it ends green while the gate is pending, which is
// no verdict. Neither job may write Actions. Every trigger judges one pull request in the
// group of its number. No job carries a check name of the gate (a skipped job
// of that name would count as passed), no other job may write check runs
// (rule l), and no workflow name, job name or check name carries "A38" (rule
// f).
const RELEASE_GATE_FILE = 'release-gate-main.yml';
const RELEASE_GATE = `${RELEASE_GATE_FILE}:release-gate`;
const RELEASE_VERDICT = `${RELEASE_GATE_FILE}:release-verdict`;
const RELEASE_GATE_JOBS = new Set([RELEASE_GATE, RELEASE_VERDICT]);
// The verdict job's key line: it splits the workflow into the copies of the
// gate script of the two jobs (mutations with script: true).
const RELEASE_VERDICT_JOB_KEY = '\n  release-verdict:\n';
const RELEASE_GATE_WORKFLOW_NAME = 'release gate';
const RELEASE_GATE_CHECK = 'release gate';
const RELEASE_GATE_CHECKS = [RELEASE_GATE_CHECK, 'release gate / release review', 'release gate / Cloudflare security review'];
const RELEASE_GATE_IF = "github.event_name == 'workflow_dispatch' && github.ref == format('refs/heads/{0}', github.event.repository.default_branch)";
const RELEASE_VERDICT_IF = "github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository && github.event.pull_request.base.ref == 'main' && github.event.pull_request.head.ref == 'staging'";
// One pull request per run, by its number; job level, one queue per pull
// request number, never cancelling a run in progress. The verdict job joins
// the same queue.
const RELEASE_GATE_GROUP = 'release-gate-main-pr-${{ inputs.pr }}';
const RELEASE_VERDICT_GROUP = 'release-gate-main-pr-${{ github.event.pull_request.number }}';
// both jobs: check runs only, no Actions (no run is started or cancelled)
const RELEASE_GATE_PERMISSIONS = { checks: 'write', contents: 'read', 'pull-requests': 'read', statuses: 'read' };
const RELEASE_GATE_STEP_ENV = {
  GH_TOKEN: '${{ secrets.GITHUB_TOKEN }}',
  REPO: '${{ github.repository }}',
  PR: '${{ inputs.pr }}',
  EVENT_NAME: '${{ github.event_name }}',
  // a pull_request run judges exactly the head of its event
  PR_HEAD: '${{ github.event.pull_request.head.sha }}',
  RUN_URL: '${{ github.server_url }}/${{ github.repository }}/actions/runs/${{ github.run_id }}',
};
const RELEASE_VERDICT_STEP_ENV = { ...RELEASE_GATE_STEP_ENV, PR: '${{ github.event.pull_request.number }}' };
// Exact workflow permissions: the light job reads only, the canceller has none.
const EXACT_PERMISSIONS = { 'test.yml': { contents: 'read' }, 'cancel-light-test.yml': {} };

// h) The complete trigger set of every workflow, with its filters (push
//    branches, pull request bases and types, crons, workflow_run sources) and
//    the input names of a manual trigger. A workflow not listed here is refused,
//    however it starts.
const TRIGGER_ALLOWLIST = {
  'test.yml': {
    push: { branches: ['develop', 'staging', 'main'] },
    pull_request: { branches: ['staging', 'main'], types: ['opened', 'synchronize', 'reopened'] },
    workflow_dispatch: { inputs: ['pr', 'head'] },
  },
  'cancel-light-test.yml': { push: { 'branches-ignore': ['develop', 'staging', 'main'] }, pull_request: { types: ['closed'] } },
  'release-source-branch.yml': {
    pull_request: {
      branches: ['staging', 'main'],
      types: ['opened', 'synchronize', 'reopened', 'ready_for_review', 'edited', 'labeled', 'unlabeled'],
    },
  },
  'auto-release-pr.yaml': { push: { branches: ['develop', 'staging'] }, workflow_dispatch: { inputs: [] } },
  'front-api-dev.yaml': { push: { branches: ['develop'] }, workflow_dispatch: { inputs: [] } },
  'front-api-stg.yaml': { push: { branches: ['staging'] }, workflow_dispatch: { inputs: [] } },
  'front-api-prd.yaml': { push: { branches: ['main'] }, workflow_dispatch: { inputs: [] } },
  'core-publish.yaml': { push: { branches: ['main'] }, workflow_dispatch: { inputs: [] } },
  'release-gate-main.yml': {
    pull_request: { branches: ['main'], types: ['opened', 'synchronize', 'reopened'] },
    workflow_dispatch: { inputs: ['pr'] },
  },
};
// Never a trigger of this repository: they start runs on events of other
// workflows or checks of a pull request.
const REFUSED_TRIGGERS = ['status', 'check_suite', 'check_run', 'merge_group', 'pull_request_target', 'pull_request_review', 'pull_request_review_comment'];

function canonicalTriggers(triggers) {
  const sortDeep = (value) => {
    if (Array.isArray(value)) {
      const items = value.map(sortDeep);
      return items.every((x) => typeof x === 'string') ? [...items].sort() : items;
    }
    if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((k) => [k, sortDeep(value[k])]));
    return value;
  };
  const shaped = {};
  for (const [name, body] of Object.entries(triggers)) {
    const inputs = Array.isArray(body?.inputs) ? body.inputs : Object.keys(body?.inputs ?? {});
    shaped[name] = MANUAL_TRIGGERS_FOR_SHAPE.has(name) ? { inputs } : body ?? null;
  }
  return JSON.stringify(sortDeep(shaped));
}
const MANUAL_TRIGGERS_FOR_SHAPE = new Set(['workflow_dispatch', 'workflow_call']);

const normalise = (text) => String(text).replace(/\s+/g, ' ').trim();
// i) The stable control workflow files, pinned as whole files: the SHA-256 of
//    their content with whitespace normalised. Any change, also of a comment,
//    needs a visible update of this table in the same pull request. test.yml
//    keeps its structural checks instead.
const FILE_PINS = {
  'release-gate-main.yml': '71dc891edbe35374556ac33be995248f5ecb267395c6ce1a21a0353f86095fc6',
  'cancel-light-test.yml': '76a267e55f8d764bfe918f542c7143f0b6d413030a43dc03845fc373610dcedf',
  'release-source-branch.yml': '866a714b49c74ac8ad945201d954e7a117b5ed0e59e9346d367e9a247229cf7c',
};
const contentHash = (text) => require('crypto').createHash('sha256').update(normalise(text)).digest('hex');
// A condition value as written: without ${{ it is an expression; with ${{ it
// must be exactly ${{ ... }}, nothing before or after (not even a space or the
// newline of a block scalar) and no further ${{ or }} inside.
function rawConditionOk(condition) {
  if (typeof condition !== 'string' || !condition.includes('${{')) return true;
  const whole = /^\$\{\{([\s\S]*)\}\}$/.exec(condition);
  return Boolean(whole) && !/\$\{\{|\}\}/.test(whole[1]);
}
const fileOf = (key) => key.split(':')[0];
const lightGroup = (file) =>
  `light-${file.replace(/\.ya?ml$/, '')}-\${{ github.event_name == 'pull_request' && (github.event.pull_request.head.repo.full_name != github.repository && format('fork-pr:{0}', github.event.pull_request.number) || github.base_ref != 'develop' && format('release-pr:{0}', github.event.pull_request.number) || contains(fromJSON('["develop","staging","main"]'), github.head_ref) && format('branch-pr:{0}', github.event.pull_request.number)) || github.head_ref || github.ref_name }}`;
const sameList = (a, b) => JSON.stringify([...(a ?? [])].map(String).sort()) === JSON.stringify([...b].sort());

function triggersOf(workflow) {
  // YAML 1.1 parsers read `on` as true; the yaml package reads 1.2, keep both.
  const on = workflow.on ?? workflow[true];
  if (typeof on === 'string') return { [on]: null };
  if (Array.isArray(on)) return Object.fromEntries(on.map((t) => [t, null]));
  return on ?? {};
}

function isDockerStep(step) {
  const uses = String(step.uses ?? '');
  const run = String(step.run ?? '');
  return /^docker(\/|:\/\/)/.test(uses) || /\bdocker(\s+(build|buildx|compose|run)|-compose)\b/.test(run);
}

function kindOf(key) {
  if (LIGHT.has(key)) return 'light';
  if (key in REPORT_JOBS) return 'report';
  if (CANCELLER_KEYS.has(key)) return 'canceller';
  if (CONTROL.has(key)) return 'control';
  if (DEPLOY.has(key)) return 'deploy';
  return null;
}

function labelNamesIn(expression) {
  const text = String(expression);
  const names = [];
  for (const m of text.matchAll(/label\.name\s*[!=]=\s*'([^']*)'/g)) names.push(m[1]);
  for (const m of text.matchAll(/labels\.\*\.name\s*,\s*'([^']*)'/g)) names.push(m[1]);
  for (const m of text.matchAll(/'([^']*)'\s*[!=]=\s*github\.event\.label\.name/g)) names.push(m[1]);
  return names;
}

function groupOf(concurrency) {
  return typeof concurrency === 'string' ? concurrency : concurrency?.group;
}

function check(dir, heavyFiles = HEAVY_FILES) {
  const problems = [];
  const fail = (rule, message) => problems.push(`${rule}) ${message}`);
  const files = fs
    .readdirSync(dir)
    .filter((f) => /\.ya?ml$/.test(f))
    .sort();
  if (files.length === 0) fail('a', 'no workflow found');
  const parsed = {};
  for (const file of files) {
    const text = fs.readFileSync(path.join(dir, file), 'utf8');
    parsed[file] = { text, workflow: YAML.parse(text) ?? {} };
  }

  for (const file of files) {
    const { text, workflow } = parsed[file];
    const triggers = triggersOf(workflow);
    const triggerNames = Object.keys(triggers);
    const automatic = triggerNames.filter((t) => !MANUAL_TRIGGERS.has(t));
    const prRelated = triggerNames.filter((t) => PR_RELATED.test(t));
    const jobs = workflow.jobs ?? {};
    const jobKeys = Object.keys(jobs).map((job) => `${file}:${job}`);
    const isControl = jobKeys.length > 0 && jobKeys.every((k) => CONTROL.has(k));
    const isDeploy = jobKeys.length > 0 && jobKeys.every((k) => DEPLOY.has(k));
    const isLight = jobKeys.some((k) => LIGHT.has(k));
    const isCanceller = file in CANCELLERS;

    // c) every job and step condition, as written (before any normalising): a
    //    value with ${{ counts only when it is exactly ${{ ... }} with nothing
    //    around it and no further template inside; otherwise GitHub makes it
    //    format(...), a non-empty string that is always true.
    for (const [job, body] of Object.entries(jobs)) {
      const conditions = [[`${file}:${job}`, body.if], ...(body.steps ?? []).map((s, i) => [`${file}:${job} step ${i + 1}`, s.if])];
      for (const [where, condition] of conditions) {
        if (!rawConditionOk(condition)) fail('c', `${where}: the condition ${JSON.stringify(condition)} has text around or inside its template; GitHub reads it as always true`);
      }
    }

    // h) the complete trigger set of every workflow
    for (const refused of REFUSED_TRIGGERS) {
      if (refused in triggers) fail('h', `${file} starts on ${refused}, which no workflow of this repository may use`);
    }
    // No path filter on any trigger: a newer commit of a (release) pull request
    // or branch that drops every matching change would start no newer run, and
    // the older run would not be cancelled ("a newer commit cancels everything
    // of the older one at once").
    for (const [name, body] of Object.entries(triggers)) {
      for (const filter of ['paths', 'paths-ignore']) {
        if (body && typeof body === 'object' && filter in body) {
          fail('h', `${file}: ${name} has a ${filter} filter; a newer commit without a matching change would start no run and leave the older run uncancelled`);
        }
      }
    }
    if (file in TRIGGER_ALLOWLIST) {
      const actual = canonicalTriggers(triggers);
      const expected = canonicalTriggers(TRIGGER_ALLOWLIST[file]);
      if (actual !== expected) fail('h', `${file} triggers ${actual} differ from the allowlist ${expected}`);
    } else {
      fail('h', `${file} is not in the trigger allowlist (it starts on ${triggerNames.join(', ')})`);
    }

    // a) only listed jobs may start by themselves
    if (automatic.length > 0) {
      for (const key of jobKeys) {
        if (kindOf(key) === null) {
          fail('a', `${key} is not light, canceller, control or deploy but starts on ${automatic.join(', ')}`);
        }
      }
    }

    // k) no heavy check in the CI, by itself or by hand
    for (const [job, body] of Object.entries(jobs)) {
      const key = `${file}:${job}`;
      if (kindOf(key) === null) fail('k', `${key} is not light, canceller, control or deploy; a heavy check runs only outside the CI, also not by hand (CONTRIBUTING.md, Heavy suites)`);
      for (const step of body.steps ?? []) {
        const chain = heavyChain(commandOf(step, body, workflow), heavyFiles);
        if (chain) fail('k', `${key} starts a heavy run${through(chain)} (${step.name ?? step.run}); a heavy check runs only outside the CI`);
      }
    }

    // b) services, containers, Docker, browsers, workflow starts
    for (const [job, body] of Object.entries(jobs)) {
      const key = `${file}:${job}`;
      const kind = kindOf(key);
      if (kind === null) continue;
      if (kind === 'light') {
        for (const step of body.steps ?? []) {
          const command = `${step.uses ?? ''}\n${step.run ?? ''}`;
          if (BROWSER_OR_SERVICE.test(command)) {
            fail('b', `${key} is light but uses a browser or starts a service (${step.name ?? step.uses ?? step.run})`);
          }
        }
        // the dispatched-head check is the first step, before any checkout
        const first = (body.steps ?? [])[0] ?? {};
        const lines = String(first.run ?? '').split('\n').map((l) => l.trim());
        if (
          first.name !== LIGHT_HEAD_STEP ||
          first.uses !== undefined ||
          first.if !== undefined ||
          JSON.stringify(first.env ?? {}) !== JSON.stringify(LIGHT_HEAD_STEP_ENV) ||
          !lines.includes(LIGHT_HEAD_CHECK) ||
          !lines.includes('exit 1')
        ) {
          fail('b', `${key}: the first step must be '${LIGHT_HEAD_STEP}' with ${LIGHT_HEAD_CHECK} and exit 1, before any checkout`);
        }
        if (normalise(first.run ?? '') !== normalise(LIGHT_HEAD_RUN)) {
          fail('b', `${key}: the run text of the first step must be exactly the pinned head check (no other line)`);
        }
        if (JSON.stringify(body['runs-on']) !== JSON.stringify(LIGHT_RUNS_ON[key])) {
          fail('b', `${key}: runs-on must be exactly ${JSON.stringify(LIGHT_RUNS_ON[key])}`);
        }
        // Exactly name, env and run: continue-on-error (also as an
        // expression), shell, timeout-minutes or working-directory could turn
        // its failure into a pass or keep it from running as written.
        const keys = Object.keys(first).sort();
        if (JSON.stringify(keys) !== JSON.stringify(['env', 'name', 'run'])) {
          fail('b', `${key}: the first step must have exactly the keys env, name and run (found ${keys.join(', ')})`);
        }
        for (const refused of ['continue-on-error', 'shell', 'timeout-minutes', 'working-directory']) {
          if (refused in first) fail('b', `${key}: the first step must not set ${refused}`);
        }
        // A job that continues on error would turn the failed first step into a pass.
        if ('continue-on-error' in body) fail('b', `${key} must not set continue-on-error`);
        // defaults.run.shell (job or workflow) would replace the shell of the first step.
        if ('defaults' in body) fail('b', `${key} must not set defaults`);
        if ('defaults' in workflow) fail('b', `${file} must not set defaults (they reach the first step of ${key})`);
        // Only the pinned actions; no reusable workflow at job level.
        if (body.uses !== undefined) fail('b', `${key} must not call a reusable workflow (${body.uses})`);
        // A dependency that fails or is skipped would turn this job skipped,
        // which a required check counts as passed.
        if (body.needs !== undefined) fail('b', `${key} must not set needs (a failed dependency skips it, and a skipped required check passes)`);
        const allowedActions = LIGHT_ACTIONS[key] ?? [];
        for (const step of body.steps ?? []) {
          if (step.uses !== undefined && !allowedActions.includes(String(step.uses))) {
            fail('b', `${key} uses ${step.uses}, which is not a pinned light action (${allowedActions.join(', ')})`);
          }
        }
        // Inherited env reaches the first step too (BASH_ENV, ENV, SHELLOPTS,
        // BASHOPTS, BASH_FUNC_*, PATH, ...): workflow and job env must be
        // exactly the pinned maps (names and values).
        const pinnedEnv = LIGHT_ENV[key] ?? { workflow: {}, job: {} };
        if (JSON.stringify(workflow.env ?? {}) !== JSON.stringify(pinnedEnv.workflow)) {
          fail('b', `${file}: workflow env ${JSON.stringify(workflow.env ?? {})} must be exactly ${JSON.stringify(pinnedEnv.workflow)} (it reaches the first step of ${key})`);
        }
        if (JSON.stringify(body.env ?? {}) !== JSON.stringify(pinnedEnv.job)) {
          fail('b', `${key}: job env ${JSON.stringify(body.env ?? {})} must be exactly ${JSON.stringify(pinnedEnv.job)} (it reaches the first step)`);
        }
        // No later step runs after the failed first step: always(), failure()
        // or (!)cancelled() in a step condition are refused, except a cleanup
        // step listed exactly in LIGHT_CLEANUP_STEPS (none today).
        for (const step of (body.steps ?? []).slice(1)) {
          if (stepConditionAllowed(step.if)) continue;
          const listed = (LIGHT_CLEANUP_STEPS[key] ?? []).some((c) => c.name === step.name && normalise(c.if) === normalise(step.if));
          if (!listed) fail('b', `${key}: step '${step.name ?? step.uses ?? step.run}' runs after a failed step (${step.if}); only a listed cleanup step may`);
        }
      }
      if (body.services) fail('b', `${key} is ${kind} but has services`);
      if (body.container) fail('b', `${key} is ${kind} but runs in a container`);
      const dockerAllowed = kind === 'deploy' && prRelated.length === 0;
      if (typeof body.uses === 'string' && body.uses.startsWith('./') && !LIGHT_FILES.includes(path.basename(body.uses))) {
        fail('b', `${key} is ${kind} but calls the local workflow ${body.uses}, which is not light`);
      }
      for (const step of body.steps ?? []) {
        const label = step.name ?? step.uses ?? step.run;
        if (isDockerStep(step) && !dockerAllowed) fail('b', `${key} is ${kind} but builds or runs Docker (${label})`);
        if (typeof step.uses === 'string' && step.uses.startsWith('./.github/workflows/')) {
          fail('b', `${key} is ${kind} but uses the local workflow ${step.uses}`);
        }
        const run = String(step.run ?? '');
        if (START_WORKFLOW_COMMAND.test(run)) fail('b', `${key} is ${kind} but starts a workflow run (${label})`);
        if (/\/dispatches\b/.test(run) && !(kind === 'deploy' && DEPLOY_NOTIFY.test(run))) {
          fail('b', `${key} is ${kind} but sends a dispatch event (${label})`);
        }
      }
    }

    // b) a control job builds and tests nothing
    for (const [job, body] of Object.entries(jobs)) {
      const key = `${file}:${job}`;
      if (!CONTROL.has(key)) continue;
      const steps = body.steps ?? [];
      const names = steps.map((s) => s.name ?? s.uses ?? s.run);
      if (JSON.stringify(names) !== JSON.stringify(CONTROL_STEPS[key])) {
        fail('b', `${key} steps ${JSON.stringify(names)} differ from the listed control steps ${JSON.stringify(CONTROL_STEPS[key])}`);
      }
      if (body.uses) fail('b', `${key} is control but calls the reusable workflow ${body.uses}`);
      for (const step of steps) {
        const run = String(step.run ?? '').replace(CONTROL_COMMANDS[key] ?? '', '');
        if (BUILD_OR_TEST_COMMAND.test(run)) {
          fail('b', `${key} is control but builds or tests (${step.name ?? step.run})`);
        }
        if (step.uses !== undefined && !CONTROL_ACTIONS.some((a) => String(step.uses).startsWith(`${a}@`))) {
          fail('b', `${key} is control but uses ${step.uses}`);
        }
      }
    }

    // a) a light workflow starts only on push to the long-lived branches, the
    //    release pull requests, workflow_dispatch (inputs pr and head) and
    //    workflow_call
    if (isLight) {
      for (const trigger of triggerNames) {
        if (!LIGHT_TRIGGERS.has(trigger)) fail('a', `${file} is light but starts on ${trigger}`);
      }
      const dispatch = triggers.workflow_dispatch;
      if (!('workflow_dispatch' in triggers)) fail('a', `${file} is light but has no workflow_dispatch`);
      else if (!dispatch?.inputs?.pr || !dispatch?.inputs?.head) fail('a', `${file}: workflow_dispatch must have the inputs pr and head`);
      if (!('push' in triggers)) fail('a', `${file} is light but has no push to the long-lived branches`);
      else if (!sameList(triggers.push?.branches, LONG_LIVED_BRANCHES) || triggers.push?.['branches-ignore'] || triggers.push?.tags) {
        fail('a', `${file}: push must list exactly the branches develop, staging and main`);
      }
    }

    // c) pull request related events: only release-pull-request-only jobs or
    //    skipped jobs
    if (prRelated.length > 0) {
      const releaseOnly =
        prRelated.length === 1 &&
        prRelated[0] === 'pull_request' &&
        sameList(triggers.pull_request?.branches, RELEASE_BASES) &&
        !triggers.pull_request?.['branches-ignore'];
      for (const [job, body] of Object.entries(jobs)) {
        const key = `${file}:${job}`;
        const condition = body.if;
        if (condition === false) continue;
        const cond = normalise(condition ?? '');
        if (key === RELEASE_GATE || key === RELEASE_VERDICT) {
          // the release pull request into main (the verdict job) or a manual
          // run from the default branch (the gate job); nothing else
          const exactTriggers =
            sameList(triggerNames, ['pull_request', 'workflow_dispatch']) &&
            sameList(triggers.pull_request?.branches, ['main']) &&
            !triggers.pull_request?.['branches-ignore'] &&
            sameList(triggers.pull_request?.types, LIGHT_PR_TYPES);
          const expected = { [RELEASE_GATE]: RELEASE_GATE_IF, [RELEASE_VERDICT]: RELEASE_VERDICT_IF }[key];
          if (cond !== normalise(expected) || !exactTriggers) {
            fail('c', `${key} must have exactly its release gate condition and the triggers pull_request into main [opened, synchronize, reopened] and workflow_dispatch`);
          }
          continue;
        }
        if (!releaseOnly) {
          fail('c', `${key} can take a runner on ${prRelated.join(', ')} of an ordinary pull request without the Review 1 gate`);
          continue;
        }
        // a report job runs only when the light job does
        const expected = LIGHT.has(key) ? LIGHT_IF : (REPORT_JOBS[key]?.if ?? RELEASE_ONLY_IF[key]);
        if (RELEASE_FAIL_CLOSED.has(key) && condition === undefined) continue;
        if (expected === undefined || cond !== normalise(expected)) {
          fail('c', `${key} runs on pull requests into staging or main without the exact release pull request gate`);
        }
      }
      if (isLight) {
        if (!sameList(triggers.pull_request?.types, LIGHT_PR_TYPES)) {
          fail('c', `${file}: pull_request types must be exactly ${LIGHT_PR_TYPES.join(', ')} (no labeled, no ready_for_review)`);
        }
      }
    }
    // c) the light job condition is exact also without a pull_request trigger
    for (const key of jobKeys) {
      if (LIGHT.has(key) && normalise(jobs[key.split(':')[1]].if ?? '') !== normalise(LIGHT_IF)) {
        fail('c', `${key} must have exactly the light job condition (push, release pull request, dispatch of the current head)`);
      }
    }

    // b), d) the release gate: no workflow permission, exactly its job
    //    permissions and step env, a job-level queue per pull request that
    //    never cancels a run in progress, and no workflow-level group
    if (file === RELEASE_GATE_FILE) {
      const body = jobs['release-gate'];
      const verdict = jobs['release-verdict'];
      if (!body || !verdict || jobKeys.length !== 2) {
        fail('b', `${file} must have exactly the jobs release-gate and release-verdict`);
      } else {
        if (workflow.name !== RELEASE_GATE_WORKFLOW_NAME) fail('b', `${file} must be named exactly '${RELEASE_GATE_WORKFLOW_NAME}'`);
        if (workflow.permissions === undefined || JSON.stringify(workflow.permissions) !== '{}') {
          fail('b', `${file} must set workflow permissions exactly {} (found ${JSON.stringify(workflow.permissions)})`);
        }
        if (JSON.stringify(body.permissions) !== JSON.stringify(RELEASE_GATE_PERMISSIONS)) {
          fail('b', `${RELEASE_GATE} job permissions must be exactly ${JSON.stringify(RELEASE_GATE_PERMISSIONS)} (found ${JSON.stringify(body.permissions)})`);
        }
        if (JSON.stringify(verdict.permissions) !== JSON.stringify(RELEASE_GATE_PERMISSIONS)) {
          fail('b', `${RELEASE_VERDICT} job permissions must be exactly ${JSON.stringify(RELEASE_GATE_PERMISSIONS)} (found ${JSON.stringify(verdict.permissions)})`);
        }
        if (workflow.env !== undefined || body.env !== undefined || verdict.env !== undefined) fail('b', `${file} must have no workflow or job env`);
        // both judging jobs run the one gate script (written out in each job,
        // no YAML alias: the line checks of test/test-release-environments.sh
        // read every line)
        if (String(body.steps?.[0]?.run ?? '') !== String(verdict.steps?.[0]?.run ?? '-')) fail('b', `${RELEASE_VERDICT} must run exactly the script of ${RELEASE_GATE}`);
        // the verdict job: only the pull_request run of the release pull
        // request, no needs, no matrix, the queue of its pull request number
        if (verdict.needs !== undefined || verdict.strategy !== undefined) fail('b', `${RELEASE_VERDICT} must have no needs and no matrix`);
        if (verdict.concurrency?.group !== RELEASE_VERDICT_GROUP || verdict.concurrency?.['cancel-in-progress'] !== false) {
          fail('d', `${RELEASE_VERDICT} must keep exactly the job-level group ${RELEASE_VERDICT_GROUP} with cancel-in-progress: false (the queue of the gate job for that pull request)`);
        }
        for (const [key, job, stepKeys, env] of [
          [RELEASE_GATE, body, ['env', 'name', 'run'], RELEASE_GATE_STEP_ENV],
          [RELEASE_VERDICT, verdict, ['env', 'name', 'run'], RELEASE_VERDICT_STEP_ENV],
        ]) {
          for (const step of job.steps ?? []) {
            const keys = Object.keys(step).sort();
            if (JSON.stringify(keys) !== JSON.stringify(stepKeys)) fail('b', `${key}: its step must have exactly the keys ${stepKeys.join(', ')} (found ${keys.join(', ')})`);
            if (JSON.stringify(step.env ?? {}) !== JSON.stringify(env)) fail('b', `${key}: its step env must be exactly ${JSON.stringify(env)}`);
            if (String(step.run ?? '').includes('${{')) fail('b', `${key}: its run text must contain no \${{ }} expression (values come through the step env)`);
          }
        }
        // the manual run judges the one pull request of its input: no needs,
        // no matrix
        if (body.needs !== undefined || body.strategy !== undefined) fail('b', `${RELEASE_GATE} must have no needs and no matrix`);
        if (workflow.concurrency !== undefined) fail('d', `${file} must have no workflow-level concurrency (a skipped run would replace a waiting gate run)`);
        if (body.concurrency?.group !== RELEASE_GATE_GROUP || body.concurrency?.['cancel-in-progress'] !== false) {
          fail('d', `${RELEASE_GATE} must keep exactly the job-level group ${RELEASE_GATE_GROUP} with cancel-in-progress: false (one group per pull request number for every trigger)`);
        }
      }
    }
    // l) workflow-level permissions everywhere; only the release gate job
    //    writes check runs
    if (workflow.permissions === undefined) fail('l', `${file} sets no workflow-level permissions (the repository default could grant checks: write)`);
    const grants = [[`${file} (workflow)`, workflow.permissions, false], ...Object.entries(jobs).map(([job, body]) => [`${file}:${job}`, body.permissions, RELEASE_GATE_JOBS.has(`${file}:${job}`)])];
    for (const [where, permissions, allowed] of grants) {
      if (permissions === undefined) continue;
      const writesChecks = typeof permissions === 'string' ? /write/i.test(permissions) : String(permissions?.checks ?? '').toLowerCase() === 'write';
      if (writesChecks && !allowed) fail('l',`${where} may write check runs; only ${RELEASE_GATE} and ${RELEASE_VERDICT} write the check runs of the release gate`);
      // no job of the release gate may write Actions
      const writesActions = typeof permissions === 'string' ? /write/i.test(permissions) : String(permissions?.actions ?? '').toLowerCase() === 'write';
      if (String(permissions?.statuses ?? '').toLowerCase() === 'write' && !(where in REPORT_JOBS)) {
        fail('l', `${where} may write commit statuses; only ${Object.keys(REPORT_JOBS).join(' and ')} may`);
      }
      if (file === RELEASE_GATE_FILE && writesActions) fail('l', `${where} may write Actions; the release gate starts and cancels no run`);
    }

    // b) exact permissions of the light workflow and its canceller
    if (file in EXACT_PERMISSIONS) {
      if (JSON.stringify(workflow.permissions) !== JSON.stringify(EXACT_PERMISSIONS[file])) {
        fail('b', `${file} permissions must be exactly ${JSON.stringify(EXACT_PERMISSIONS[file])}`);
      }
      for (const [job, body] of Object.entries(jobs)) {
        // the permissions of a report job are pinned with the whole job
        if (body.permissions !== undefined && !(`${file}:${job}` in REPORT_JOBS)) fail('b', `${file}:${job} must not set job permissions`);
      }
    }
    // d) deploy and serialized control workflows cancel no run in progress
    //    (a newer run still replaces a waiting one in their group)
    if (isDeploy || SERIALIZED_CONTROL.has(file)) {
      const concurrency = workflow.concurrency;
      if (typeof concurrency === 'object' && concurrency?.['cancel-in-progress'] !== undefined && concurrency['cancel-in-progress'] !== false) {
        fail('d', `${file} is serialized by design and must not cancel a run in progress (cancel-in-progress: false)`);
      }
      for (const [job, body] of Object.entries(jobs)) {
        if (body.concurrency?.['cancel-in-progress'] !== undefined && body.concurrency['cancel-in-progress'] !== false) {
          fail('d', `${file}:${job} is serialized by design and must not cancel a run in progress`);
        }
      }
    }
    if (file in SERIALIZED_GROUPS) {
      const concurrency = workflow.concurrency;
      if (concurrency?.group !== SERIALIZED_GROUPS[file] || concurrency?.['cancel-in-progress'] !== false) {
        fail('d', `${file} must keep the group ${SERIALIZED_GROUPS[file]} with cancel-in-progress: false`);
      }
    }
    // d) the light workflow and its canceller share the light group
    if (isLight || isCanceller) {
      const lightFile = isLight ? file : CANCELLERS[file];
      const concurrency = workflow.concurrency;
      if (groupOf(concurrency) !== lightGroup(lightFile) || concurrency?.['cancel-in-progress'] !== true) {
        fail('d', `${file}: concurrency must be exactly group ${lightGroup(lightFile)} with cancel-in-progress: true`);
      }
      if (isCanceller && parsed[lightFile] && groupOf(concurrency) !== groupOf(parsed[lightFile].workflow.concurrency)) {
        fail('d', `${file}: the canceller group differs from the group of ${lightFile}`);
      }
    } else {
      // d) other pull request or push workflows: one group per pull request
      //    or ref, a newer commit cancels the older run (not while a pull
      //    request has a merge conflict: GitHub then starts no pull_request
      //    run, so the older run of a conflicted release pull request ends on
      //    its own; CONTRIBUTING.md, the canceller limits)
      const prTriggers = triggerNames.filter((t) => t.startsWith('pull_request'));
      const needsGroup = (prTriggers.length > 0 || 'push' in triggers) && !isDeploy && !SERIALIZED_CONTROL.has(file);
      if (needsGroup) {
        const concurrency = workflow.concurrency;
        const group = groupOf(concurrency);
        const cancels = typeof concurrency === 'object' && concurrency?.['cancel-in-progress'] === true;
        const expected = prTriggers.length > 0 ? PR_GROUP : PUSH_GROUP;
        if (!group) fail('d', `${file} has no workflow concurrency group`);
        else if (normalise(group) !== expected) fail('d', `${file}: the concurrency group must be exactly ${expected}`);
        if (!cancels) fail('d', `${file}: concurrency must have cancel-in-progress: true`);
      }
    }

    // e) no schedule or workflow_run outside control, no label but `ci`
    for (const trigger of ['schedule', 'workflow_run']) {
      if (trigger in triggers && !isControl) fail('e', `${file} starts on ${trigger} but is no control workflow`);
    }
    if (/ci:full/i.test(text)) fail('e', `${file} names ci:full; nothing in the CI starts a heavy suite`);
    for (const [job, body] of Object.entries(jobs)) {
      const conditions = [body.if, ...(body.steps ?? []).map((s) => s.if)].filter((c) => c !== undefined);
      for (const condition of conditions) {
        for (const name of labelNamesIn(condition)) {
          if (name.toLowerCase() !== 'ci') fail('e', `${file}:${job} tests the label '${name}'; only the label ci is allowed`);
        }
      }
    }

    // f) a required check name belongs only to its owner job; a skipped job
    //    of that name would count as passed
    for (const [job, body] of Object.entries(jobs)) {
      const key = `${file}:${job}`;
      const checkName = String(body.name ?? job);
      for (const [required, owner] of Object.entries(REQUIRED_CHECK_OWNERS)) {
        if (checkName.toLowerCase() === required.toLowerCase() && key !== owner) {
          fail('f', `${key} carries the required check name '${required}' of ${owner}`);
        }
      }
      if (body.if === false && checkName.toLowerCase() in Object.fromEntries(Object.keys(REQUIRED_CHECK_OWNERS).map((r) => [r.toLowerCase(), 1]))) {
        fail('f', `${key} is skipped but carries a required check name`);
      }
      // the release gate's check runs are written through the API; a job of
      // one of those names (also the gate's own, when it is skipped) would
      // stand for it
      for (const gateCheck of RELEASE_GATE_CHECKS) {
        if ([checkName, job].some((n) => n.toLowerCase() === gateCheck.toLowerCase())) {
          fail('f', `${key} carries the check name '${gateCheck}', which only a check run of the release gate may have`);
        }
      }
      // no job or check name of the release gate carries the protocol's name
      if (file === RELEASE_GATE_FILE && /a38/i.test(checkName)) fail('f', `${key}: the job name '${checkName}' carries 'A38'`);
    }
    if (file === RELEASE_GATE_FILE && /a38/i.test(String(workflow.name ?? ''))) fail('f', `${file}: the workflow name carries 'A38'`);

    // g) a canceller runs on push to every other branch and only skips
    if (isCanceller) {
      const closeOnly =
        sameList(triggers.pull_request?.types, ['closed']) && !triggers.pull_request?.branches && !triggers.pull_request?.['branches-ignore'];
      if (
        !sameList(triggerNames, ['push', 'pull_request']) ||
        !sameList(triggers.push?.['branches-ignore'], LONG_LIVED_BRANCHES) ||
        triggers.push?.branches ||
        triggers.push?.tags ||
        !closeOnly
      ) {
        fail('g', `${file}: a canceller starts only on push with branches-ignore exactly develop, staging, main and on pull_request of type closed (every base)`);
      }
      if (jobKeys.length === 0) fail('g', `${file}: a canceller needs one skipped job`);
      for (const [job, body] of Object.entries(jobs)) {
        if (body.if !== false) fail('g', `${file}:${job} must be skipped (if: false) and take no runner`);
        if (!CANCELLER_KEYS.has(`${file}:${job}`)) fail('g', `${file}:${job} is not the listed canceller job`);
      }
    }
  }

  // g) every light workflow has exactly one canceller
  for (const lightFile of LIGHT_FILES) {
    const cancellers = Object.entries(CANCELLERS).filter(([, light]) => light === lightFile).map(([c]) => c);
    if (cancellers.length !== 1 || !files.includes(cancellers[0])) fail('g', `${lightFile} needs exactly one canceller workflow`);
  }
  // b) the report jobs, each as a whole (condition and run text with whitespace normalised)
  for (const [key, expected] of Object.entries(REPORT_JOBS)) {
    const [file, job] = key.split(':');
    const body = parsed[file]?.workflow.jobs?.[job];
    const actual = body && { ...body, if: normalise(body.if ?? ''), steps: (body.steps ?? []).map((s) => (s.run === undefined ? s : { ...s, run: normalise(s.run) })) };
    if (!isDeepStrictEqual(actual, expected)) fail('b', `${key} must be exactly the pinned report job (found ${JSON.stringify(actual)})`);
  }
  // b) the outputs of a light job: the verdict of the step that judges the rows, named by one step only
  for (const [key, expected] of Object.entries(LIGHT_OUTPUTS)) {
    const [file, job] = key.split(':');
    const body = parsed[file]?.workflow.jobs?.[job];
    if (!isDeepStrictEqual(body?.outputs, expected)) fail('b', `${key} must have exactly the outputs ${JSON.stringify(expected)}`);
    const named = (body?.steps ?? []).filter((s) => s.id !== undefined).map((s) => [s.id, s.name]);
    if (!isDeepStrictEqual(named, [['heavy', 'Results of the heavy test runs']])) fail('b', `${key}: only the step 'Results of the heavy test runs' has an id, heavy (found ${JSON.stringify(named)})`);
  }
  // i) the pinned control files, as whole files
  for (const [pinned, hash] of Object.entries(FILE_PINS)) {
    if (!files.includes(pinned)) {
      fail('i', `${pinned} is pinned as a whole file but does not exist`);
    } else if (contentHash(parsed[pinned].text) !== hash) {
      fail('i', `${pinned} differs from its pinned content (normalised SHA-256 ${contentHash(parsed[pinned].text)}, pinned ${hash}); a change needs a visible update of FILE_PINS`);
    }
  }
  // j) the retired gate and guard workflows stay gone, no workflow follows
  //    their runs, and every light workflow keeps the dispatch input head the
  //    Hub sends after Review 1
  for (const retired of RETIRED_FILES) {
    if (files.includes(retired)) fail('j', `${retired} is retired: the Hub of agent.dfx.swiss dispatches the light checks after Review 1 and judges A38 with agent/approval`);
  }
  for (const file of files) {
    const followed = triggersOf(parsed[file].workflow).workflow_run?.workflows ?? [];
    for (const name of [].concat(followed)) {
      if (RETIRED_NAMES.includes(String(name).trim().toLowerCase())) fail('j', `${file}: workflow_run names the retired workflow '${name}'`);
    }
  }
  for (const lightFile of LIGHT_FILES) {
    const dispatch = parsed[lightFile] ? triggersOf(parsed[lightFile].workflow).workflow_dispatch : undefined;
    if (!dispatch?.inputs?.head) fail('j', `${lightFile} must keep workflow_dispatch with the input head (the Hub dispatches it after Review 1)`);
  }
  // h) every allowlisted workflow exists
  for (const listed of Object.keys(TRIGGER_ALLOWLIST)) {
    if (!files.includes(listed)) fail('h', `${listed} is in the trigger allowlist but does not exist`);
  }
  // every listed workflow exists, so no list entry outlives its file
  for (const key of [...LIGHT, ...CANCELLER_KEYS, ...CONTROL, ...DEPLOY]) {
    if (!files.includes(fileOf(key))) fail('a', `${key} is listed but ${fileOf(key)} does not exist`);
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Sample heads of the condition and first-step cases.

const HEAD = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);

// ---------------------------------------------------------------------------
// Mutation matrix: each mutation alone, applied to a copy of the workflows,
// must make the check report its rule (`rule`) or a condition case fail (`cond`).

const MUTATIONS = [
  // light workflow test.yml
  { id: 'light-labeled', file: 'test.yml', from: 'types: [opened, synchronize, reopened]', to: 'types: [opened, synchronize, reopened, labeled]', rule: 'c' },
  { id: 'light-ready', file: 'test.yml', from: 'types: [opened, synchronize, reopened]', to: 'types: [opened, synchronize, reopened, ready_for_review]', rule: 'c' },
  { id: 'light-ordinary-pr', file: 'test.yml', from: '    branches: [staging, main]\n', to: '', rule: 'c' },
  { id: 'light-pr-develop', file: 'test.yml', from: '    branches: [staging, main]\n', to: '    branches: [staging, main, develop]\n', rule: 'c' },
  { id: 'light-pr-target', file: 'test.yml', from: 'on:\n', to: 'on:\n  pull_request_target:\n    branches: [staging, main]\n', rule: 'c' },
  { id: 'light-issue-comment', file: 'test.yml', from: 'on:\n', to: 'on:\n  issue_comment:\n    types: [created]\n', rule: 'c' },
  { id: 'light-dispatch-skips-older-head', file: 'test.yml', from: "      || github.event_name == 'workflow_dispatch'\n", to: "      || (github.event_name == 'workflow_dispatch' && inputs.head == github.sha)\n", rule: 'c' },
  { id: 'light-head-step-renamed', file: 'test.yml', from: '      - name: Require the dispatched head to be the branch head\n', to: '      - name: Check the head\n', rule: 'b' },
  { id: 'light-head-step-after-checkout', file: 'test.yml', from: '    steps:\n      - name: Require', to: '    steps:\n      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1\n      - name: Require', rule: 'b' },
  { id: 'light-head-step-continue-on-error', file: 'test.yml', from: '      - name: Require the dispatched head to be the branch head\n', to: '      - name: Require the dispatched head to be the branch head\n        continue-on-error: true\n', rule: 'b' },
  { id: 'light-head-step-continue-on-error-expr', file: 'test.yml', from: '      - name: Require the dispatched head to be the branch head\n', to: "      - name: Require the dispatched head to be the branch head\n        continue-on-error: ${{ github.event_name == 'workflow_dispatch' }}\n", rule: 'b' },
  { id: 'light-head-step-shell', file: 'test.yml', from: '      - name: Require the dispatched head to be the branch head\n', to: "      - name: Require the dispatched head to be the branch head\n        shell: 'true {0}'\n", rule: 'b' },
  { id: 'light-head-step-timeout', file: 'test.yml', from: '      - name: Require the dispatched head to be the branch head\n', to: '      - name: Require the dispatched head to be the branch head\n        timeout-minutes: 1\n', rule: 'b' },
  { id: 'light-head-step-working-directory', file: 'test.yml', from: '      - name: Require the dispatched head to be the branch head\n', to: '      - name: Require the dispatched head to be the branch head\n        working-directory: /tmp\n', rule: 'b' },
  { id: 'light-job-continue-on-error', file: 'test.yml', from: '    timeout-minutes: 3\n', to: '    timeout-minutes: 3\n    continue-on-error: true\n', rule: 'b' },
  { id: 'light-job-defaults-shell', file: 'test.yml', from: '    timeout-minutes: 3\n', to: "    timeout-minutes: 3\n    defaults:\n      run:\n        shell: 'true {0}'\n", rule: 'b' },
  { id: 'light-workflow-defaults-shell', file: 'test.yml', from: '\njobs:\n', to: "\ndefaults:\n  run:\n    shell: 'true {0}'\n\njobs:\n", rule: 'b' },
  { id: 'light-step-always', file: 'test.yml', from: '      - run: bash test/test-server.sh\n', to: '      - run: bash test/test-server.sh\n        if: always()\n', rule: 'b' },
  { id: 'light-step-failure', file: 'test.yml', from: '      - run: bash test/test-server.sh\n', to: "      - run: bash test/test-server.sh\n        if: ${{ failure() || success() }}\n", rule: 'b' },
  { id: 'light-step-not-cancelled', file: 'test.yml', from: '      - run: bash test/test-server.sh\n', to: '      - run: bash test/test-server.sh\n        if: "!cancelled()"\n', rule: 'b' },
  { id: 'light-step-not-success', file: 'test.yml', from: '      - run: bash test/test-server.sh\n', to: '      - run: bash test/test-server.sh\n        if: "!success()"\n', rule: 'b' },
  { id: 'light-step-success-or-true', file: 'test.yml', from: '      - run: bash test/test-server.sh\n', to: '      - run: bash test/test-server.sh\n        if: success() || true\n', rule: 'b' },
  { id: 'light-step-always-case', file: 'test.yml', from: '      - run: bash test/test-server.sh\n', to: '      - run: bash test/test-server.sh\n        if: Always()\n', rule: 'b' },
  { id: 'light-step-failure-upper', file: 'test.yml', from: '      - run: bash test/test-server.sh\n', to: '      - run: bash test/test-server.sh\n        if: FAILURE()\n', rule: 'b' },
  { id: 'light-step-wrapped-not-success', file: 'test.yml', from: '      - run: bash test/test-server.sh\n', to: "      - run: bash test/test-server.sh\n        if: ${{ !success() }}\n", rule: 'b' },
  { id: 'light-step-failure-on-push', file: 'test.yml', from: '      - run: bash test/test-server.sh\n', to: "      - run: bash test/test-server.sh\n        if: failure() && github.event_name == 'push'\n", rule: 'b' },
  { id: 'light-step-unreadable-status', file: 'test.yml', from: '      - run: bash test/test-server.sh\n', to: "      - run: bash test/test-server.sh\n        if: always() && hashFiles('x') != ''\n", rule: 'b' },
  // GitHub's type coercion: each of these runs after a failed step
  { id: 'light-step-coerce-number-string', file: 'test.yml', from: '      - run: bash test/test-server.sh\n', to: "      - run: bash test/test-server.sh\n        if: always() && 1 == '1'\n", rule: 'b' },
  { id: 'light-step-coerce-null-zero', file: 'test.yml', from: '      - run: bash test/test-server.sh\n', to: '      - run: bash test/test-server.sh\n        if: always() && null == 0\n', rule: 'b' },
  { id: 'light-step-coerce-false-zero', file: 'test.yml', from: '      - run: bash test/test-server.sh\n', to: '      - run: bash test/test-server.sh\n        if: always() && false == 0\n', rule: 'b' },
  { id: 'light-step-coerce-empty-zero', file: 'test.yml', from: '      - run: bash test/test-server.sh\n', to: "      - run: bash test/test-server.sh\n        if: always() && '' == 0\n", rule: 'b' },
  { id: 'light-step-coerce-json-true-one', file: 'test.yml', from: '      - run: bash test/test-server.sh\n', to: "      - run: bash test/test-server.sh\n        if: always() && fromJSON('true') == 1\n", rule: 'b' },
  { id: 'light-step-coerce-contains-array', file: 'test.yml', from: '      - run: bash test/test-server.sh\n', to: "      - run: bash test/test-server.sh\n        if: always() && contains(fromJSON('[1]'), '1')\n", rule: 'b' },
  { id: 'light-step-format-escape', file: 'test.yml', from: '      - run: bash test/test-server.sh\n', to: "      - run: bash test/test-server.sh\n        if: always() && format('{{0}}', 'x') == '{0}'\n", rule: 'b' },
  // mixed-type comparisons and context-dependent conditions with a status function
  { id: 'light-step-always-eq-one', file: 'test.yml', from: '      - run: bash test/test-server.sh\n', to: '      - run: bash test/test-server.sh\n        if: always() == 1\n', rule: 'b' },
  { id: 'light-step-failure-eq-string', file: 'test.yml', from: '      - run: bash test/test-server.sh\n', to: "      - run: bash test/test-server.sh\n        if: failure() == '1'\n", rule: 'b' },
  { id: 'light-step-success-eq-zero', file: 'test.yml', from: '      - run: bash test/test-server.sh\n', to: '      - run: bash test/test-server.sh\n        if: success() == 0\n', rule: 'b' },
  { id: 'light-step-always-and-main', file: 'test.yml', from: '      - run: bash test/test-server.sh\n', to: "      - run: bash test/test-server.sh\n        if: always() && github.ref == 'refs/heads/main'\n", rule: 'b' },
  { id: 'light-step-failure-and-actor', file: 'test.yml', from: '      - run: bash test/test-server.sh\n', to: "      - run: bash test/test-server.sh\n        if: failure() && github.actor == 'x'\n", rule: 'b' },
  { id: 'light-step-success-and-or-always', file: 'test.yml', from: '      - run: bash test/test-server.sh\n', to: "      - run: bash test/test-server.sh\n        if: success() && github.ref == 'x' || always()\n", rule: 'b' },
  // a template inside the condition: GitHub drops the implicit success() &&
  { id: 'light-step-template-always', file: 'test.yml', from: '      - run: bash test/test-server.sh\n', to: "      - run: bash test/test-server.sh\n        if: success() && '${{ always() }}'\n", rule: 'b' },
  { id: 'light-step-template-success', file: 'test.yml', from: '      - run: bash test/test-server.sh\n', to: "      - run: bash test/test-server.sh\n        if: success() && '${{ success() }}'\n", rule: 'b' },
  { id: 'light-step-template-compare', file: 'test.yml', from: '      - run: bash test/test-server.sh\n', to: "      - run: bash test/test-server.sh\n        if: success() && github.ref != '${{ always() }}'\n", rule: 'b' },
  { id: 'light-step-template-inner', file: 'test.yml', from: '      - run: bash test/test-server.sh\n', to: "      - run: bash test/test-server.sh\n        if: success() && 'x${{ failure() }}y'\n", rule: 'b' },
  { id: 'light-step-template-no-status', file: 'test.yml', from: '      - run: bash test/test-server.sh\n', to: "      - run: bash test/test-server.sh\n        if: \"'${{ github.ref }}' == 'refs/heads/main'\"\n", rule: 'b' },
  // text outside the one template, and unbalanced parentheses
  { id: 'light-step-template-trailing-space', file: 'test.yml', from: '      - run: bash test/test-server.sh\n', to: '      - run: bash test/test-server.sh\n        if: "${{ success() }} "\n', rule: 'b' },
  { id: 'light-step-template-leading-space', file: 'test.yml', from: '      - run: bash test/test-server.sh\n', to: '      - run: bash test/test-server.sh\n        if: " ${{ success() }}"\n', rule: 'b' },
  { id: 'light-step-template-block-scalar', file: 'test.yml', from: '      - run: bash test/test-server.sh\n', to: '      - run: bash test/test-server.sh\n        if: |\n          ${{ success() }}\n', rule: 'b' },
  { id: 'light-step-unbalanced-parens', file: 'test.yml', from: '      - run: bash test/test-server.sh\n', to: "      - run: bash test/test-server.sh\n        if: success() && (github.ref == 'x'\n", rule: 'b' },
  { id: 'light-step-template-exact-allowed', file: 'test.yml', from: '      - run: bash test/test-server.sh\n', to: '      - run: bash test/test-server.sh\n        if: ${{ success() }}\n', allowed: true },
  { id: 'light-step-success-and-group-allowed', file: 'test.yml', from: '      - run: bash test/test-server.sh\n', to: "      - run: bash test/test-server.sh\n        if: success() && (github.ref == 'refs/heads/main' || always())\n", allowed: true },
  // allowed: these conditions cannot be true after a failed step
  { id: 'light-step-success-allowed', file: 'test.yml', from: '      - run: bash test/test-server.sh\n', to: '      - run: bash test/test-server.sh\n        if: success()\n', allowed: true },
  { id: 'light-step-success-and-allowed', file: 'test.yml', from: '      - run: bash test/test-server.sh\n', to: "      - run: bash test/test-server.sh\n        if: ${{ success() && github.event_name == 'push' }}\n", allowed: true },
  { id: 'light-step-cancelled', file: 'test.yml', from: '      - run: bash test/test-server.sh\n', to: '      - run: bash test/test-server.sh\n        if: cancelled()\n', rule: 'b' },
  { id: 'light-step-plain-condition-allowed', file: 'test.yml', from: '      - run: bash test/test-server.sh\n', to: "      - run: bash test/test-server.sh\n        if: github.event_name == 'push'\n", allowed: true },
  { id: 'light-checkout-always', file: 'test.yml', from: '        with:\n          persist-credentials: false\n', to: "        if: always()\n        with:\n          persist-credentials: false\n", rule: 'b' },
  // the whole run text of the first step (m1, m2, m14 of Review 1 pass 10), and runs-on
  { id: 'light-head-run-exit-on-actions', file: 'test.yml', from: '        run: |\n          if [ "$EVENT_NAME"', to: '        run: |\n          [ -n "${GITHUB_ACTIONS:-}" ] && exit 0\n          if [ "$EVENT_NAME"', rule: 'b' },
  { id: 'light-head-run-exit-on-linux', file: 'test.yml', from: '        run: |\n          if [ "$EVENT_NAME"', to: '        run: |\n          test "${RUNNER_OS:-}" = Linux && exit 0\n          if [ "$EVENT_NAME"', rule: 'b' },
  { id: 'light-head-run-guarded-exit', file: 'test.yml', from: '            exit 1\n          fi\n', to: '            [ -n "${GITHUB_SHA:-}" ] || exit 1\n          fi\n          if false; then\n            exit 1\n          fi\n', rule: 'b' },
  { id: 'cond-light-head-run-exit-on-actions', file: 'test.yml', from: '        run: |\n          if [ "$EVENT_NAME"', to: '        run: |\n          [ -n "${GITHUB_ACTIONS:-}" ] && exit 0\n          if [ "$EVENT_NAME"', cond: true },
  { id: 'cond-light-head-run-exit-on-linux', file: 'test.yml', from: '        run: |\n          if [ "$EVENT_NAME"', to: '        run: |\n          test "${RUNNER_OS:-}" = Linux && exit 0\n          if [ "$EVENT_NAME"', cond: true },
  { id: 'cond-light-head-run-guarded-exit', file: 'test.yml', from: '            exit 1\n          fi\n', to: '            [ -n "${GITHUB_SHA:-}" ] || exit 1\n          fi\n          if false; then\n            exit 1\n          fi\n', cond: true },
  { id: 'light-runs-on', file: 'test.yml', from: '    runs-on: ubuntu-latest\n    # A lean check.', to: '    runs-on: [self-hosted, linux]\n    # A lean check.', rule: 'b' },
  // the case-sensitive release check of the first step on pull_request events
  { id: 'cond-light-pr-check-removed', file: 'test.yml', from: '          if [ "$EVENT_NAME" = "pull_request" ]; then\n', to: '          if false; then\n', cond: true },
  { id: 'light-pr-check-removed', file: 'test.yml', from: '          if [ "$EVENT_NAME" = "pull_request" ]; then\n', to: '          if false; then\n', rule: 'b' },
  { id: 'cond-light-pr-nocasematch', file: 'test.yml', from: '        run: |\n          if [ "$EVENT_NAME"', to: '        run: |\n          shopt -s nocasematch\n          if [ "$EVENT_NAME"', cond: true },
  { id: 'light-pr-nocasematch', file: 'test.yml', from: '        run: |\n          if [ "$EVENT_NAME"', to: '        run: |\n          shopt -s nocasematch\n          if [ "$EVENT_NAME"', rule: 'b' },
  { id: 'cond-light-pr-any-base', file: 'test.yml', from: 'staging:develop | main:staging) ;;', to: 'staging:develop | main:staging | main:develop) ;;', cond: true },
  { id: 'cond-light-pr-glob', file: 'test.yml', from: 'staging:develop | main:staging) ;;', to: '*:develop | *:staging) ;;', cond: true },
  { id: 'cond-light-pr-no-repo-check', file: 'test.yml', from: 'if [ "$HEAD_REPO" != "$THIS_REPO" ]; then', to: 'if false; then', cond: true },
  { id: 'cond-light-pr-this-repo-from-head', file: 'test.yml', from: 'THIS_REPO: ${{ github.repository }}', to: 'THIS_REPO: ${{ github.event.pull_request.head.repo.full_name }}', cond: true },
  { id: 'light-pr-this-repo-from-head', file: 'test.yml', from: 'THIS_REPO: ${{ github.repository }}', to: 'THIS_REPO: ${{ github.event.pull_request.head.repo.full_name }}', rule: 'b' },
  { id: 'cond-light-pr-no-exit', file: 'test.yml', from: "branch names are case-sensitive).\"\n                exit 1\n", to: "branch names are case-sensitive).\"\n", cond: true },
  // no path filter on a trigger (release pull requests and pushes): a newer commit must always start a run
  { id: 'paths-light-release-pr', file: 'test.yml', from: '    types: [opened, synchronize, reopened]\n', to: "    types: [opened, synchronize, reopened]\n    paths: ['server.js']\n", rule: 'h' },
  { id: 'paths-ignore-light-release-pr', file: 'test.yml', from: '    types: [opened, synchronize, reopened]\n', to: "    types: [opened, synchronize, reopened]\n    paths-ignore: ['**.md']\n", rule: 'h' },
  { id: 'paths-light-push', file: 'test.yml', from: '    branches: [develop, staging, main]\n', to: "    branches: [develop, staging, main]\n    paths-ignore: ['**.md']\n", rule: 'h' },
  { id: 'paths-release-source', file: 'release-source-branch.yml', from: '      - unlabeled\n', to: "      - unlabeled\n    paths-ignore:\n      - '**.md'\n", rule: 'h' },
  { id: 'paths-canceller-push', file: 'cancel-light-test.yml', from: 'branches-ignore: [develop, staging, main]\n', to: "branches-ignore: [develop, staging, main]\n    paths-ignore: ['**.md']\n", rule: 'h' },
  // padded or block-scalar templates in job conditions (always true on GitHub)
  { id: 'light-if-block-template', file: 'test.yml', pairs: [["    if: >-\n      (github.event_name == 'push'", "    if: |\n      ${{ (github.event_name == 'push'"], ['\n    runs-on: ubuntu-latest\n    # A lean check.', ' }}\n    runs-on: ubuntu-latest\n    # A lean check.']], rule: 'c' },
  { id: 'canceller-if-padded', file: 'cancel-light-test.yml', from: '    if: false\n', to: '    if: "${{ false }} "\n', rule: 'c' },
  { id: 'light-head-step-if-padded', file: 'test.yml', from: '      - name: Require the dispatched head to be the branch head\n', to: '      - name: Require the dispatched head to be the branch head\n        if: " ${{ true }}"\n', rule: 'c' },
  // the jobs that report a dispatched run as a commit status
  { id: 'report-result-missing', file: 'test.yml', from: '  report-result:\n', to: '  report-end:\n', rule: 'b' },
  { id: 'report-result-only-after-success', file: 'test.yml', from: '      always() && ((github.event_name', to: '      ((github.event_name', rule: 'b' },
  { id: 'report-result-not-last', file: 'test.yml', from: 'needs: [report-pending, test]', to: 'needs: [test]', rule: 'b' },
  { id: 'report-checkout', file: 'test.yml', from: '    steps:\n      - name: Post the commit status\n', to: '    steps:\n      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1\n      - name: Post the commit status\n', rule: 'b' },
  { id: 'report-permissions', file: 'test.yml', from: '      statuses: write\n', to: '      statuses: write\n      contents: write\n', rule: 'b' },
  { id: 'report-context', file: 'test.yml', from: `context="${REPORT_CONTEXT}"`, to: 'context="test"', rule: 'b' },
  { id: 'report-on-pull-request', file: 'test.yml', from: '    name: report test as pending\n    if: >-\n', to: '    name: report test as pending\n    xif: >-\n', rule: 'c' },
  { id: 'cond-report-any-pull-request', file: 'test.yml', from: '    needs: [report-pending, test]\n    if: >-\n', to: '    needs: [report-pending, test]\n    if: always()\n    xif: >-\n', cond: true },
  // a job skipped on a push leaves a skipped check run on the head of a release
  { id: 'cond-report-skipped-on-push', file: 'test.yml', from: '    name: report test as pending\n    if: >-\n', to: "    name: report test as pending\n    if: github.event_name == 'workflow_dispatch'\n    xif: >-\n", cond: true },
  { id: 'report-posts-on-push', file: 'test.yml', from: "      - name: Post the commit status\n        if: github.event_name == 'workflow_dispatch'\n", to: '      - name: Post the commit status\n', rule: 'b' },
  { id: 'cond-report-failure-green', file: 'test.yml', pairs: [['failure) state=failure', 'failure) state=success'], ['failure) state=failure', 'failure) state=success']], cond: true },
  { id: 'cond-report-lost-result-green', file: 'test.yml', pairs: [['re-run this job."\n          exit 1\n', 're-run this job."\n'], ['re-run this job."\n          exit 1\n', 're-run this job."\n']], cond: true },
  { id: 'statuses-write-elsewhere', file: 'auto-release-pr.yaml', from: 'permissions:\n', to: 'permissions:\n  statuses: write\n', rule: 'l' },
  { id: 'light-job-statuses-write', file: 'test.yml', from: '    timeout-minutes: 3\n', to: '    timeout-minutes: 3\n    permissions:\n      statuses: write\n', rule: 'l' },
  // the two lists: whole on develop and into staging, the touched rows on a dispatch elsewhere
  { id: 'cond-list-not-into-staging', file: 'test.yml', from: ' | pull_request:staging)', to: ')', cond: true },
  { id: 'cond-list-not-on-develop', file: 'test.yml', from: 'push:refs/heads/develop | ', to: '', cond: true },
  { id: 'cond-list-not-on-dispatch', file: 'test.yml', from: '            workflow_dispatch:*)\n', to: '            dispatch:*)\n', cond: true },
  { id: 'cond-list-red-ignored', file: 'test.yml', from: 'node scripts/heavy-runs/check.js\n', to: 'node scripts/heavy-runs/check.js || true\n', cond: true },
  // the verdict on the touched heavy rows: a status of its own, no red light check, never lost
  { id: 'cond-rows-red-light', file: 'test.yml', from: '                1) echo "rows=failure" >>"$GITHUB_OUTPUT" ;;\n', to: '', cond: true },
  { id: 'cond-rows-red-shown-green', file: 'test.yml', from: '1) echo "rows=failure"', to: '1) echo "rows=success"', cond: true },
  { id: 'cond-rows-not-judged-passes', file: 'test.yml', from: '                *) exit "$code" ;;\n', to: '                *) exit 0 ;;\n', cond: true },
  { id: 'cond-rows-failure-green', file: 'test.yml', from: '            *) state=failure text="a touched', to: '            *) state=success text="a touched', cond: true },
  { id: 'cond-rows-lost-green', file: 'test.yml', from: 'heavy test rows (${state}) was not posted; re-run this job."\n          exit 1\n', to: 'heavy test rows (${state}) was not posted; re-run this job."\n', cond: true },
  { id: 'rows-context', file: 'test.yml', from: `context="${ROWS_CONTEXT}"`, to: 'context="heavy rows"', rule: 'b' },
  { id: 'rows-output-missing', file: 'test.yml', from: '    outputs:\n      heavy_rows: ${{ steps.heavy.outputs.rows }}\n', to: '', rule: 'b' },
  { id: 'rows-output-of-another-step', file: 'test.yml', from: '      - run: bash test/test-server.sh\n', to: '      - run: bash test/test-server.sh\n        id: other\n', rule: 'b' },
  { id: 'rows-result-after-lost-rows', file: 'test.yml', from: "        if: github.event_name == 'workflow_dispatch'\n        env:\n          GH_TOKEN: ${{ github.token }}\n          RESULT: ${{ needs", to: "        if: always() && github.event_name == 'workflow_dispatch'\n        env:\n          GH_TOKEN: ${{ github.token }}\n          RESULT: ${{ needs", rule: 'b' },
  // the light job depends on nothing
  { id: 'light-job-needs', file: 'test.yml', from: '    timeout-minutes: 3\n', to: '    timeout-minutes: 3\n    needs: [lint]\n', rule: 'b' },
  // i) one change per whole-file-pinned control workflow (even a comment)
  { id: 'pin-canceller-file', file: 'cancel-light-test.yml', from: 'name: cancel older test run\n', to: 'name: cancel older test run\n# changed\n', rule: 'i' },
  { id: 'pin-release-source-file', file: 'release-source-branch.yml', from: 'name: Release source branch\n', to: 'name: Release source branch\n# changed\n', rule: 'i' },
  // actions of the light job: only the pinned ones
  { id: 'light-action-other', file: 'test.yml', from: '      - run: npm ci --no-audit --no-fund\n', to: '      - uses: actions/cache@0400d5f644dc74513175e3cd8d07132dd4860809\n      - run: npm ci --no-audit --no-fund\n', rule: 'b' },
  { id: 'light-action-ref-changed', file: 'test.yml', from: 'actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce', to: 'actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020', rule: 'b' },
  { id: 'light-action-tag', file: 'test.yml', from: 'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1', to: 'actions/checkout@v4', rule: 'b' },
  { id: 'light-action-local', file: 'test.yml', from: '      - run: npm ci --no-audit --no-fund\n', to: '      - uses: ./.github/actions/setup\n      - run: npm ci --no-audit --no-fund\n', rule: 'b' },
  { id: 'light-action-docker', file: 'test.yml', from: '      - run: npm ci --no-audit --no-fund\n', to: '      - uses: docker://alpine:3.20\n      - run: npm ci --no-audit --no-fund\n', rule: 'b' },
  { id: 'light-job-reusable', file: 'test.yml', from: '    timeout-minutes: 3\n', to: '    timeout-minutes: 3\n    uses: DFXswiss/front-api/.github/workflows/x.yml@3d3c42e5aac5ba805825da76410c181273ba90b1\n', rule: 'b' },
  // inherited env that reaches the first step
  { id: 'light-workflow-env-bash-env', file: 'test.yml', from: '\njobs:\n', to: "\nenv:\n  BASH_ENV: /tmp/x\n\njobs:\n", rule: 'b' },
  { id: 'light-job-env-bash-env', file: 'test.yml', from: '    timeout-minutes: 3\n', to: '    timeout-minutes: 3\n    env:\n      BASH_ENV: /tmp/x\n', rule: 'b' },
  { id: 'light-workflow-env-path', file: 'test.yml', from: '\njobs:\n', to: "\nenv:\n  PATH: /tmp/fake-bin\n\njobs:\n", rule: 'b' },
  { id: 'light-job-env-path', file: 'test.yml', from: '    timeout-minutes: 3\n', to: '    timeout-minutes: 3\n    env:\n      PATH: /tmp/fake-bin\n', rule: 'b' },
  { id: 'light-job-env-shellopts', file: 'test.yml', from: '    timeout-minutes: 3\n', to: '    timeout-minutes: 3\n    env:\n      SHELLOPTS: errexit\n', rule: 'b' },
  { id: 'light-job-env-bash-func', file: 'test.yml', from: '    timeout-minutes: 3\n', to: "    timeout-minutes: 3\n    env:\n      'BASH_FUNC_exit%%': '() { :; }'\n", rule: 'b' },
  { id: 'light-workflow-env-extra', file: 'test.yml', from: '\njobs:\n', to: "\nenv:\n  FOO: bar\n\njobs:\n", rule: 'b' },
  { id: 'light-job-env-extra', file: 'test.yml', from: '    timeout-minutes: 3\n', to: '    timeout-minutes: 3\n    env:\n      FOO: bar\n', rule: 'b' },
  { id: 'light-head-step-if', file: 'test.yml', from: '      - name: Require the dispatched head to be the branch head\n', to: "      - name: Require the dispatched head to be the branch head\n        if: inputs.head != ''\n", rule: 'b' },
  { id: 'light-no-fork-check', file: 'test.yml', from: "|| (github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository && ", to: "|| (github.event_name == 'pull_request' && ", rule: 'c' },
  { id: 'light-any-head', file: 'test.yml', from: "github.event.pull_request.head.ref == 'develop'", to: "github.event.pull_request.head.ref != ''", rule: 'c' },
  { id: 'light-no-head-input', file: 'test.yml', from: '      head:\n', to: '      sha:\n', rule: 'a' },
  { id: 'light-no-dispatch', file: 'test.yml', from: '  workflow_dispatch:\n', to: '  workflow_call:\n', rule: 'a' },
  { id: 'light-push-feature', file: 'test.yml', from: 'branches: [develop, staging, main]', to: 'branches: [develop, staging, main, feature]', rule: 'a' },
  { id: 'light-group-per-pr', file: 'test.yml', from: 'group: light-test-', to: 'group: light-x-', rule: 'd' },
  { id: 'light-no-cancel', file: 'test.yml', from: 'cancel-in-progress: true', to: 'cancel-in-progress: false', rule: 'd' },
  { id: 'light-browser', file: 'test.yml', from: '      - run: npm ci --no-audit --no-fund\n', to: '      - run: npm ci --no-audit --no-fund\n      - run: npx playwright install\n', rule: 'b' },
  { id: 'light-schedule', file: 'test.yml', from: 'on:\n', to: "on:\n  schedule:\n    - cron: '0 * * * *'\n", rule: 'e' },
  { id: 'light-ci-full', file: 'test.yml', from: '# Light CI', to: '# ci:full Light CI', rule: 'e' },
  { id: 'light-skipped-required', file: 'test.yml', from: '    if: >-\n', to: '    if: false\n    xif: >-\n', rule: 'f' },
  // canceller
  { id: 'canceller-group', file: 'cancel-light-test.yml', from: "|| github.ref_name }}", to: '|| github.ref }}', rule: 'd' },
  { id: 'canceller-no-cancel', file: 'cancel-light-test.yml', from: 'cancel-in-progress: true', to: 'cancel-in-progress: false', rule: 'd' },
  { id: 'canceller-runs', file: 'cancel-light-test.yml', from: '    if: false\n', to: '', rule: 'g' },
  { id: 'canceller-required-name', file: 'cancel-light-test.yml', from: 'name: cancel older test run\n    if', to: 'name: test\n    if', rule: 'f' },
  { id: 'canceller-branches', file: 'cancel-light-test.yml', from: 'branches-ignore: [develop, staging, main]', to: 'branches-ignore: [develop, main]', rule: 'g' },
  { id: 'canceller-missing', file: 'cancel-light-test.yml', remove: true, rule: 'g' },
  // release source branch and other workflows
  { id: 'release-source-ordinary-pr', file: 'release-source-branch.yml', from: '    branches:\n      - staging\n      - main\n', to: '', rule: 'c' },
  // it is the one required workflow under "Require workflows to pass" (the
  // release gate's file may never be one): no job-level condition
  { id: 'release-source-job-if', file: 'release-source-branch.yml', from: '    name: Release source branch\n', to: "    name: Release source branch\n    if: github.event.pull_request.head.ref == 'staging' || github.event.pull_request.head.ref == 'develop'\n", rule: 'c' },
  { id: 'release-source-into-develop', file: 'release-source-branch.yml', from: '      - main\n', to: '      - main\n      - develop\n', rule: 'c' },
  { id: 'new-pr-workflow', file: 'codeql.yml', add: 'name: codeql\non:\n  pull_request:\njobs:\n  analyze:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo\n', rule: 'a' },
  { id: 'new-pr-workflow-c', file: 'notice.yml', add: "name: notice\non:\n  pull_request:\njobs:\n  notice:\n    if: github.event.pull_request.draft\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo\n", rule: 'c' },
  { id: 'new-workflow-run', file: 'review-bot.yml', add: 'name: review bot\non:\n  workflow_run:\n    workflows: [test]\n    types: [completed]\njobs:\n  bot:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo\n', rule: 'e' },
  // the canceller covers the close of a pull request
  { id: 'canceller-no-close', file: 'cancel-light-test.yml', from: '  pull_request:\n    types: [closed]\n', to: '', rule: 'g' },
  { id: 'canceller-close-develop-only', file: 'cancel-light-test.yml', from: '    types: [closed]\n', to: '    branches: [develop]\n    types: [closed]\n', rule: 'g' },
  { id: 'canceller-more-types', file: 'cancel-light-test.yml', from: 'types: [closed]', to: 'types: [closed, opened]', rule: 'g' },
  // behaviour of the conditions and of the light group (evaluated)
  { id: 'cond-light-head-step-no-exit', file: 'test.yml', from: "the new head needs its own dispatch.\"\n            exit 1\n", to: "the new head needs its own dispatch.\"\n", cond: true },
  { id: 'cond-light-head-step-empty-only', file: 'test.yml', from: '[ "$INPUT_HEAD" != "$EVENT_SHA" ]', to: '[ -z "$INPUT_HEAD" ]', cond: true },
  { id: 'cond-light-head-step-skips-dispatch', file: 'test.yml', from: '[ "$EVENT_NAME" = "workflow_dispatch" ] &&', to: '[ "$EVENT_NAME" = "push" ] &&', cond: true },
  { id: 'cond-group-no-fork-key', both: true, from: "github.event.pull_request.head.repo.full_name != github.repository && format('fork-pr:{0}', github.event.pull_request.number) || ", to: '', cond: true },
  { id: 'cond-group-no-head-ref', both: true, from: ' || github.head_ref || github.ref_name }}', to: ' || github.ref_name }}', cond: true },
  // the exact permissions
  { id: 'light-permissions-write', file: 'test.yml', from: 'permissions:\n  contents: read\n', to: 'permissions:\n  contents: write\n', rule: 'b' },
  { id: 'light-permissions-extra', file: 'test.yml', from: 'permissions:\n  contents: read\n', to: 'permissions:\n  contents: read\n  actions: write\n', rule: 'b' },
  { id: 'light-job-permissions', file: 'test.yml', from: '    timeout-minutes: 3\n', to: '    timeout-minutes: 3\n    permissions: write-all\n', rule: 'b' },
  { id: 'canceller-permissions', file: 'cancel-light-test.yml', from: 'permissions: {}', to: 'permissions:\n  contents: read', rule: 'b' },
  { id: 'cond-group-long-lived-head-by-branch', both: true, from: ` || contains(fromJSON('["develop","staging","main"]'), github.head_ref) && format('branch-pr:{0}', github.event.pull_request.number)`, to: '', cond: true },
  { id: 'cond-group-long-lived-head-partial', both: true, from: `fromJSON('["develop","staging","main"]')`, to: `fromJSON('["develop"]')`, cond: true },
  // the pull request keys use ':', which Git forbids in branch names; a '-' would collide with a branch of that name
  { id: 'cond-group-release-key-dash', both: true, from: "format('release-pr:{0}'", to: "format('release-pr" + "-{0}'", cond: true },
  { id: 'cond-group-fork-key-dash', both: true, from: "format('fork-pr:{0}'", to: "format('fork-pr" + "-{0}'", cond: true },
  { id: 'cond-group-branch-key-dash', both: true, from: "format('branch-pr:{0}'", to: "format('branch-pr" + "-{0}'", cond: true },
  { id: 'cond-group-release-by-branch', both: true, from: "github.base_ref != 'develop' && format('release-pr:{0}', github.event.pull_request.number)", to: "github.base_ref == 'never'", cond: true },
  // h) complete trigger sets
  { id: 'trig-status', file: 'test.yml', from: 'on:\n', to: 'on:\n  status:\n', rule: 'h' },
  { id: 'trig-merge-group', file: 'test.yml', from: 'on:\n', to: 'on:\n  merge_group:\n', rule: 'h' },
  { id: 'trig-check-suite', file: 'auto-release-pr.yaml', from: 'on:\n', to: 'on:\n  check_suite:\n    types: [completed]\n', rule: 'h' },
  { id: 'trig-check-run', file: 'front-api-dev.yaml', from: 'on:\n', to: 'on:\n  check_run:\n    types: [completed]\n', rule: 'h' },
  { id: 'trig-deploy-branch', file: 'front-api-dev.yaml', from: 'branches: [develop]', to: 'branches: [develop, feature]', rule: 'h' },
  { id: 'trig-auto-release-main', file: 'auto-release-pr.yaml', from: 'branches: [develop, staging]', to: 'branches: [develop, staging, main]', rule: 'h' },
  { id: 'trig-release-source-types', file: 'release-source-branch.yml', from: '      - unlabeled\n', to: '', rule: 'h' },
  { id: 'trig-unlisted-push', file: 'notify.yml', add: 'name: notify\non:\n  push:\n    branches: [develop]\njobs: {}\n', rule: 'h' },
  { id: 'deploy-cancels', file: 'front-api-stg.yaml', from: 'cancel-in-progress: false', to: 'cancel-in-progress: true', rule: 'd' },
  // the release gate of main (its behaviour: test/release-gate-main.test.js)
  { id: 'rg-ordinary-pr', file: RELEASE_GATE_FILE, from: '    branches: [main]\n', to: '', rule: 'c' },
  { id: 'rg-into-develop', file: RELEASE_GATE_FILE, from: '    branches: [main]\n', to: '    branches: [main, develop]\n', rule: 'c' },
  { id: 'rg-labeled', file: RELEASE_GATE_FILE, from: 'types: [opened, synchronize, reopened]', to: 'types: [opened, synchronize, reopened, labeled]', rule: 'c' },
  { id: 'rg-any-head', file: RELEASE_GATE_FILE, from: " && github.event.pull_request.head.ref == 'staging'\n", to: '\n', rule: 'c' },
  { id: 'cond-rg-verdict-any-head', file: RELEASE_GATE_FILE, from: " && github.event.pull_request.head.ref == 'staging'\n", to: '\n', cond: true },
  { id: 'cond-rg-verdict-fork', file: RELEASE_GATE_FILE, from: "github.event.pull_request.head.repo.full_name == github.repository && github.event.pull_request.base.ref == 'main' && github.event.pull_request.head.ref == 'staging'\n", to: "github.event.pull_request.base.ref == 'main' && github.event.pull_request.head.ref == 'staging'\n", cond: true },
  { id: 'rg-gate-on-pull-request', file: RELEASE_GATE_FILE, from: "    if: github.event_name == 'workflow_dispatch' && ", to: "    if: github.event_name == 'pull_request' || github.event_name == 'workflow_dispatch' && ", rule: 'c' },
  { id: 'cond-rg-gate-on-pull-request', file: RELEASE_GATE_FILE, from: "    if: github.event_name == 'workflow_dispatch' && ", to: "    if: github.event_name == 'pull_request' || github.event_name == 'workflow_dispatch' && ", cond: true },
  { id: 'rg-verdict-on-comment', file: RELEASE_GATE_FILE, from: "    if: github.event_name == 'pull_request' && ", to: "    if: github.event_name == 'issue_comment' || github.event_name == 'pull_request' && ", rule: 'c' },
  { id: 'rg-verdict-own-script', file: RELEASE_GATE_FILE, from: '        # The script of the gate job, byte for byte (no alias; see there).\n        run: |\n', to: '        # The script of the gate job, byte for byte (no alias; see there).\n        run: |\n          exit 0\n', rule: 'b' },
  { id: 'rg-verdict-actions-write', file: RELEASE_GATE_FILE, from: '    name: release gate verdict\n    permissions:\n', to: '    name: release gate verdict\n    permissions:\n      actions: write\n', rule: 'l' },
  { id: 'rg-gate-actions-write', file: RELEASE_GATE_FILE, from: '    permissions:\n      checks: write\n      contents: read\n', to: '    permissions:\n      actions: write\n      checks: write\n      contents: read\n', rule: 'b' },
  { id: 'rg-verdict-cancels', file: RELEASE_GATE_FILE, from: 'group: release-gate-main-pr-${{ github.event.pull_request.number }}\n      cancel-in-progress: false', to: 'group: release-gate-main-pr-${{ github.event.pull_request.number }}\n      cancel-in-progress: true', rule: 'd' },
  { id: 'rg-verdict-own-group', file: RELEASE_GATE_FILE, from: 'group: release-gate-main-pr-${{ github.event.pull_request.number }}', to: 'group: release-gate-verdict-${{ github.event.pull_request.number }}', rule: 'd' },
  { id: 'rg-verdict-env-pr', file: RELEASE_GATE_FILE, from: '          PR: ${{ github.event.pull_request.number }}\n', to: '          PR: ${{ github.event.issue.number }}\n', rule: 'b' },
  { id: 'rg-verdict-item-name', file: RELEASE_GATE_FILE, from: '    name: release gate verdict\n', to: '    name: release gate / release review\n', rule: 'f' },
  { id: 'rg-workflow-name-a38', file: RELEASE_GATE_FILE, from: 'name: release gate\n', to: 'name: A38 release gate\n', rule: 'f' },
  { id: 'rg-job-name-a38', file: RELEASE_GATE_FILE, from: '    name: release gate evaluation\n', to: '    name: A38 release gate evaluation\n', rule: 'f' },
  // no comment, schedule or finished run starts the gate (develop's rule)
  { id: 'rg-issue-comment', file: RELEASE_GATE_FILE, from: 'on:\n', to: 'on:\n  issue_comment:\n    types: [created, edited, deleted]\n', rule: 'c' },
  { id: 'rg-schedule', file: RELEASE_GATE_FILE, from: 'on:\n', to: "on:\n  schedule:\n    - cron: '4,19,34,49 * * * *'\n", rule: 'c' },
  { id: 'rg-workflow-run', file: RELEASE_GATE_FILE, from: 'on:\n', to: 'on:\n  workflow_run:\n    workflows: [test]\n    types: [completed]\n', rule: 'c' },
  { id: 'rg-check-suite', file: RELEASE_GATE_FILE, from: 'on:\n', to: 'on:\n  check_suite:\n    types: [completed]\n', rule: 'h' },
  { id: 'rg-job-required-name', file: RELEASE_GATE_FILE, from: '    name: release gate evaluation\n', to: '    name: release gate\n', rule: 'f' },
  { id: 'rg-other-job-required-name', file: 'auto-release-pr.yaml', from: '    name: Create Release PR\n', to: '    name: Release GATE\n', rule: 'f' },
  { id: 'rg-other-job-item-name', file: 'auto-release-pr.yaml', from: '    name: Create Release PR\n', to: '    name: release gate / release review\n', rule: 'f' },
  { id: 'rg-workflow-concurrency', file: RELEASE_GATE_FILE, from: '\npermissions: {}\n', to: '\nconcurrency:\n  group: release-gate\n  cancel-in-progress: false\n\npermissions: {}\n', rule: 'd' },
  { id: 'rg-cancels', file: RELEASE_GATE_FILE, from: '      cancel-in-progress: false', to: '      cancel-in-progress: true', rule: 'd' },
  { id: 'rg-group-per-event', file: RELEASE_GATE_FILE, from: 'group: release-gate-main-pr-${{ inputs.pr }}', to: 'group: release-gate-main-pr-${{ github.event_name }}-${{ inputs.pr }}', rule: 'd' },
  { id: 'rg-gate-matrix', file: RELEASE_GATE_FILE, from: '    # One queue per pull request at job level, the same for the manual run and\n', to: '    strategy:\n      matrix:\n        pr: ${{ fromJSON(format(\'["{0}"]\', inputs.pr)) }}\n    # One queue per pull request at job level, the same for the manual run and\n', rule: 'b' },
  { id: 'rg-dispatch-any-ref', file: RELEASE_GATE_FILE, from: " && github.ref == format('refs/heads/{0}', github.event.repository.default_branch)\n", to: '\n', rule: 'c' },
  { id: 'cond-rg-dispatch-any-ref', file: RELEASE_GATE_FILE, from: " && github.ref == format('refs/heads/{0}', github.event.repository.default_branch)\n", to: '\n', cond: true },
  { id: 'cond-rg-dispatch-any-branch', file: RELEASE_GATE_FILE, from: "github.ref == format('refs/heads/{0}', github.event.repository.default_branch)", to: "contains(github.ref, github.event.repository.default_branch)", cond: true },
  // who may have a review recorded is kept on agent.dfx.swiss, never in a variable of this repository
  { id: 'rg-recorders-variable', file: RELEASE_GATE_FILE, from: '          EVENT_NAME: ${{ github.event_name }}\n', to: '          EVENT_NAME: ${{ github.event_name }}\n          RECORDERS: ${{ vars.A38_RELEASE_RECORDERS }}\n', rule: 'b' },
  { id: 'rg-statuses-write', file: RELEASE_GATE_FILE, from: '      statuses: read\n', to: '      statuses: write\n', rule: 'b' },
  { id: 'rg-no-queue', file: RELEASE_GATE_FILE, from: '    concurrency:\n      group:', to: '    xconcurrency:\n      group:', rule: 'd' },
  { id: 'rg-workflow-permissions', file: RELEASE_GATE_FILE, from: '\npermissions: {}\n', to: '\npermissions:\n  checks: write\n', rule: 'l' },
  { id: 'rg-job-write-all', file: RELEASE_GATE_FILE, from: '    permissions:\n      checks: write\n', to: '    permissions:\n      actions: write\n      checks: write\n', rule: 'b' },
  { id: 'rg-starts-workflow', file: RELEASE_GATE_FILE, script: true, from: '          case "$PR" in', to: '          gh workflow run full-stack-e2e.yml --repo DFXswiss/app\n          case "$PR" in', rule: 'b' },
  { id: 'rg-checkout', file: RELEASE_GATE_FILE, from: '    steps:\n', to: '    steps:\n      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1\n', rule: 'b' },
  { id: 'rg-env-repo', file: RELEASE_GATE_FILE, from: '          REPO: ${{ github.repository }}\n', to: '          REPO: someone/front-api\n', rule: 'b' },
  { id: 'rg-text-changed', file: RELEASE_GATE_FILE, script: true, from: ' and .creator.type == "Bot"', to: '', rule: 'i' },
  { id: 'checks-write-elsewhere', file: 'auto-release-pr.yaml', from: 'permissions:\n', to: 'permissions:\n  checks: write\n', rule: 'l' },
  { id: 'checks-write-all-elsewhere', file: 'front-api-dev.yaml', from: 'jobs:\n  build-and-push:\n', to: 'jobs:\n  build-and-push:\n    permissions: write-all\n', rule: 'l' },
  { id: 'no-workflow-permissions', file: 'auto-release-pr.yaml', from: 'permissions:\n', to: 'xpermissions:\n', rule: 'l' },
  { id: 'control-extra-step', file: 'auto-release-pr.yaml', from: '      - name: Open the missing release pull requests\n', to: '      - name: Extra\n        run: echo\n\n      - name: Open the missing release pull requests\n', rule: 'b' },
  // j) the retired gate and guard stay gone; nothing follows them; the light workflow keeps its input head
  { id: 'retired-gate-back', file: 'ci-after-review-1.yml', add: 'name: ci after review 1\non:\n  workflow_dispatch:\njobs: {}\n', rule: 'j' },
  { id: 'retired-guard-back', file: 'a38-guard.yml', add: 'name: dfx pr guard\non:\n  workflow_dispatch:\njobs: {}\n', rule: 'j' },
  { id: 'retired-event-back', file: 'a38-pr-event.yml', add: 'name: a38 pr event\non:\n  workflow_dispatch:\njobs: {}\n', rule: 'j' },
  { id: 'follows-guard', file: 'auto-release-pr.yaml', from: 'on:\n', to: "on:\n  workflow_run:\n    workflows: ['dfx pr guard']\n    types: [completed]\n", rule: 'j' },
  { id: 'follows-event', file: 'auto-release-pr.yaml', from: 'on:\n', to: "on:\n  workflow_run:\n    workflows: ['A38 PR Event']\n    types: [completed]\n", rule: 'j' },
  { id: 'follows-gate', file: 'auto-release-pr.yaml', from: 'on:\n', to: "on:\n  workflow_run:\n    workflows: ['ci after review 1']\n    types: [completed]\n", rule: 'j' },
  { id: 'light-head-input-renamed', file: 'test.yml', from: '      head:\n', to: '      sha:\n', rule: 'j' },
  // k) no heavy check in the CI: the old Postgres suite by hand, one for another workflow, one in a listed workflow, and a heavy run in a listed job
  { id: 'heavy-by-hand', file: 'db-routes-pg.yml', add: 'name: db routes pg\non:\n  workflow_dispatch:\npermissions:\n  contents: read\njobs:\n  db-routes-pg:\n    runs-on: ubuntu-latest\n    timeout-minutes: 5\n    services:\n      postgres:\n        image: postgres:17\n    steps:\n      - run: bash test/test-server.sh\n', rule: 'k' },
  { id: 'heavy-by-call', file: 'heavy-called.yml', add: 'name: heavy called\non:\n  workflow_call:\npermissions:\n  contents: read\njobs:\n  e2e:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo\n', rule: 'k' },
  { id: 'heavy-caller', file: 'heavy-caller.yml', add: 'name: heavy caller\non:\n  workflow_dispatch:\npermissions:\n  contents: read\njobs:\n  call:\n    uses: DFXswiss/app/.github/workflows/full-stack-e2e.yml@develop\n', rule: 'k' },
  { id: 'heavy-job-in-deploy-file', file: 'front-api-dev.yaml', from: '\njobs:\n', to: '\njobs:\n  heavy:\n    if: github.event_name == \'workflow_dispatch\'\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo\n', rule: 'k' },
  { id: 'heavy-run-in-light-job', file: 'test.yml', from: '      - run: bash test/test-server.sh\n', to: "      - run: bash test/test-server.sh\n      - run: node scripts/heavy-runs/run.js 'db routes pg'\n", rule: 'k' },
  { id: 'heavy-test-in-light-job', file: 'test.yml', from: '      - run: bash test/test-server.sh\n', to: '      - run: bash test/test-server.sh\n      - run: node --test test/db-routes.pg.test.js\n', rule: 'k' },
  { id: 'heavy-run-in-control-job', file: 'release-source-branch.yml', from: '          node scripts/heavy-runs/check.js\n', to: "          node scripts/heavy-runs/run.js 'db routes pg'\n", rule: 'k' },
  { id: 'heavy-run-from-its-folder', file: 'test.yml', from: '      - run: bash test/test-server.sh\n', to: "      - run: bash test/test-server.sh\n      - run: cd scripts/heavy-runs && node run.js 'db routes pg'\n", rule: 'k' },
  { id: 'heavy-run-in-working-directory', file: 'test.yml', from: '      - run: bash test/test-server.sh\n', to: "      - run: bash test/test-server.sh\n      - run: node run.js 'db routes pg'\n        working-directory: scripts/heavy-runs\n", rule: 'k' },
  { id: 'heavy-run-in-default-directory', file: 'front-api-dev.yaml', pairs: [['\njobs:\n', '\ndefaults:\n  run:\n    working-directory: scripts/heavy-runs\n\njobs:\n'], ['    steps:\n', "    steps:\n      - run: node run.js 'db routes pg'\n"]], rule: 'k' },
  { id: 'heavy-run-without-ending', file: 'test.yml', from: '      - run: bash test/test-server.sh\n', to: "      - run: bash test/test-server.sh\n      - run: node scripts/heavy-runs/run 'db routes pg'\n", rule: 'k' },
  { id: 'heavy-run-continued-line', file: 'test.yml', from: '      - run: bash test/test-server.sh\n', to: '      - run: bash test/test-server.sh\n      - run: |\n          node --test \\\n            test/db-routes.pg.test.js\n', rule: 'k' },
  { id: 'heavy-run-on-two-lines', file: 'test.yml', from: '      - run: bash test/test-server.sh\n', to: "      - run: bash test/test-server.sh\n      - run: |\n          cd scripts/heavy-runs\n          node run.js 'db routes pg'\n", rule: 'k' },
  { id: 'heavy-run-by-folder', file: 'test.yml', from: "      - run: bash test/test-server.sh\n", to: "      - run: bash test/test-server.sh\n      - run: node --test test/\n", rule: 'k' },
  { id: 'heavy-run-by-glob', file: 'test.yml', from: "      - run: bash test/test-server.sh\n", to: "      - run: bash test/test-server.sh\n      - run: node --test test/*.test.js\n", rule: 'k' },
  { id: 'heavy-run-by-workspace-glob', file: 'test.yml', from: "      - run: bash test/test-server.sh\n", to: "      - run: bash test/test-server.sh\n      - run: node --test \"${{ github.workspace }}/test/*.test.js\"\n", rule: 'k' },
  { id: 'heavy-run-from-workspace-env', file: 'test.yml', from: "      - run: bash test/test-server.sh\n", to: "      - run: bash test/test-server.sh\n      - run: node --test \"$ROOT/test/*.test.js\"\n        env:\n          ROOT: ${{ github.workspace }}\n", rule: 'k' },
  { id: 'heavy-run-in-workspace-directory', file: 'test.yml', from: "      - run: bash test/test-server.sh\n", to: "      - run: bash test/test-server.sh\n      - run: node --test\n        working-directory: ${{ github.workspace }}/test\n", rule: 'k' },
  { id: 'light-tests-by-workspace-glob-allowed', file: 'test.yml', from: "      - run: bash test/test-server.sh\n", to: "      - run: bash test/test-server.sh\n      - run: node --test \"${{ github.workspace }}/scripts/heavy-runs/*.test.js\"\n", allowed: true },
  { id: 'heavy-run-with-dot-folder', file: 'test.yml', from: "      - run: bash test/test-server.sh\n", to: "      - run: bash test/test-server.sh\n      - run: node scripts/heavy-runs/./run.js 'db routes pg'\n", rule: 'k' },
  { id: 'heavy-run-from-step-env', file: 'test.yml', from: "      - run: bash test/test-server.sh\n", to: "      - run: bash test/test-server.sh\n      - run: node \"$TOOL\" 'db routes pg'\n        env:\n          TOOL: scripts/heavy-runs/run.js\n", rule: 'k' },
  { id: 'heavy-run-name-from-step-env', file: 'test.yml', from: "      - run: bash test/test-server.sh\n", to: "      - run: bash test/test-server.sh\n      - run: node scripts/heavy-runs/${{ env.TOOL }} 'db routes pg'\n        env:\n          TOOL: run.js\n", rule: 'k' },
  { id: 'heavy-run-from-workflow-env', file: 'front-api-dev.yaml', pairs: [['\n  TAG: beta\n', '\n  TAG: beta\n  TOOLS: scripts/heavy-runs\n'], ['    steps:\n', "    steps:\n      - run: node \"$TOOLS/run.js\" 'db routes pg'\n"]], rule: 'k' },
  { id: 'heavy-run-looked-for-allowed', file: 'test.yml', from: "      - run: bash test/test-server.sh\n", to: "      - run: bash test/test-server.sh\n      - run: test -f scripts/heavy-runs/run.js\n", allowed: true },
  { id: 'light-tests-by-glob-allowed', file: 'test.yml', from: "      - run: bash test/test-server.sh\n", to: "      - run: bash test/test-server.sh\n      - run: node --test scripts/heavy-runs/*.test.js scripts/response-times/\n", allowed: true },
  { id: 'heavy-rows-from-step-env-allowed', file: 'test.yml', from: "      - run: bash test/test-server.sh\n", to: "      - run: bash test/test-server.sh\n      - run: node \"$TOOL\"\n        env:\n          TOOL: scripts/heavy-runs/check.js\n", allowed: true },
  { id: 'heavy-rows-from-their-folder-allowed', file: 'test.yml', from: '      - run: bash test/test-server.sh\n', to: '      - run: bash test/test-server.sh\n      - run: cd scripts/heavy-runs && node check.js && node --test run.test.js\n', allowed: true },
  { id: 'heavy-rows-in-working-directory-allowed', file: 'test.yml', from: '      - run: bash test/test-server.sh\n', to: '      - run: bash test/test-server.sh\n      - run: node check.js\n        working-directory: scripts/heavy-runs\n', allowed: true },
  { id: 'unlisted-by-hand', file: 'tool.yml', add: 'name: tool\non:\n  workflow_dispatch:\npermissions: {}\njobs: {}\n', rule: 'h' },
  // the rows of the app's full-stack E2E stay judged on the release into main
  { id: 'release-source-app-rows-gone', file: 'release-source-branch.yml', from: '      - name: Require a current result of every full-stack E2E run of DFXswiss/app\n', to: '      - name: Require nothing\n', rule: 'b' },
];

// ---------------------------------------------------------------------------
// A small evaluator of GitHub expressions (literals, property paths, ==, !=,
// !, &&, ||, parentheses, contains, format, fromJSON), to run the job
// conditions and the light group key of the workflow files against events.
// Like GitHub: string comparison and contains ignore case, && and || return
// an operand, '' / 0 / null / false are falsy.

function tokenize(text) {
  const tokens = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (/\s/.test(c)) {
      i += 1;
    } else if (c === "'") {
      let value = '';
      i += 1;
      for (;;) {
        if (i >= text.length) throw new Error('unterminated string');
        if (text[i] === "'" && text[i + 1] === "'") {
          value += "'";
          i += 2;
        } else if (text[i] === "'") {
          i += 1;
          break;
        } else {
          value += text[i];
          i += 1;
        }
      }
      tokens.push({ type: 'string', value });
    } else if (['==', '!=', '&&', '||'].includes(text.slice(i, i + 2))) {
      tokens.push({ type: 'op', value: text.slice(i, i + 2) });
      i += 2;
    } else if ('!(),'.includes(c)) {
      tokens.push({ type: 'op', value: c });
      i += 1;
    } else {
      const m = /^[A-Za-z_][A-Za-z0-9_.*-]*|^[0-9]+/.exec(text.slice(i));
      if (!m) throw new Error(`unexpected '${c}' in ${text}`);
      tokens.push({ type: 'word', value: m[0] });
      i += m[0].length;
    }
  }
  return tokens;
}

function evaluate(text, context) {
  const tokens = tokenize(text);
  let pos = 0;
  const peek = () => tokens[pos];
  const take = (value) => {
    const t = tokens[pos];
    if (value !== undefined && (!t || t.value !== value)) throw new Error(`expected ${value} in ${text}`);
    pos += 1;
    return t;
  };
  const truthy = ghTruthy;
  const equal = ghEqual;
  const resolve = (pathText) => {
    if (pathText === 'true') return true;
    if (pathText === 'false') return false;
    if (pathText === 'null') return null;
    if (/^[0-9]+$/.test(pathText)) return Number(pathText);
    let value = context;
    for (const part of pathText.split('.')) value = value === null || value === undefined ? undefined : value[part];
    return value === undefined ? null : value;
  };
  // Function names are case-insensitive in GitHub expressions.
  const call = (rawName, args) => {
    const name = rawName.toLowerCase();
    if (name === 'contains') {
      const [hay, needle] = args;
      if (Array.isArray(hay)) return hay.some((x) => equal(x, needle));
      return String(hay ?? '').toLowerCase().includes(String(needle ?? '').toLowerCase());
    }
    if (name === 'format') return ghFormat(args[0], args.slice(1));
    if (name === 'fromjson') return JSON.parse(args[0]);
    // job conditions with needs (the release gate): the run is not cancelled
    // (a context may set github.cancelled to evaluate a cancelled run)
    if (name === 'cancelled') return Boolean(context.github?.cancelled);
    if (name === 'always') return true;
    throw new Error(`unknown function ${rawName}`);
  };
  function primary() {
    const t = take();
    if (!t) throw new Error(`unexpected end of ${text}`);
    if (t.type === 'string') return t.value;
    if (t.value === '(') {
      const v = or();
      take(')');
      return v;
    }
    if (t.value === '!') return !truthy(primary());
    if (t.type === 'word' && peek()?.value === '(') {
      take('(');
      const args = [];
      if (peek()?.value !== ')') {
        args.push(or());
        while (peek()?.value === ',') {
          take(',');
          args.push(or());
        }
      }
      take(')');
      return call(t.value, args);
    }
    if (t.type === 'word') return resolve(t.value);
    throw new Error(`unexpected ${t.value} in ${text}`);
  }
  function comparison() {
    let v = primary();
    while (peek()?.value === '==' || peek()?.value === '!=') {
      const op = take().value;
      const r = primary();
      v = op === '==' ? equal(v, r) : !equal(v, r);
    }
    return v;
  }
  function and() {
    let v = comparison();
    while (peek()?.value === '&&') {
      take();
      const r = comparison();
      v = truthy(v) ? r : v;
    }
    return v;
  }
  function or() {
    let v = and();
    while (peek()?.value === '||') {
      take();
      const r = and();
      v = truthy(v) ? v : r;
    }
    return v;
  }
  const result = or();
  if (pos !== tokens.length) throw new Error(`trailing tokens in ${text}`);
  return result;
}

// Interpolate ${{ }} in a string such as a concurrency group.
const interpolate = (text, context) => String(text).replace(/\$\{\{([\s\S]*?)\}\}/g, (_, e) => String(evaluate(e, context) ?? ''));

const REPO = 'DFXswiss/front-api';
const prEvent =(action, { base = 'develop', head = 'feature-x', repo = REPO, number = 7 } = {}) => ({
  github: {
    event_name: 'pull_request',
    repository: REPO,
    base_ref: base,
    head_ref: head,
    ref_name: `${number}/merge`,
    sha: OTHER,
    event: { action, number, pull_request: { number, base: { ref: base }, head: { ref: head, repo: repo === null ? null : { full_name: repo } } } },
  },
});
const pushEvent = (branch) => ({ github: { event_name: 'push', repository: REPO, ref: `refs/heads/${branch}`, ref_name: branch, head_ref: '', sha: HEAD, event: {} } });
const dispatchEvent = (branch, head) => ({
  github: { event_name: 'workflow_dispatch', repository: REPO, ref: `refs/heads/${branch}`, ref_name: branch, head_ref: '', sha: HEAD, event: {} },
  inputs: { pr: '5', head },
});
// [workflow file, job, case name, context, expected truthiness of the job if:]
const CONDITION_CASES = [
  ['test.yml', 'test', 'push to develop runs', pushEvent('develop')],
  ['test.yml', 'test', 'push to a feature branch is skipped', pushEvent('feature-x'), false],
  ['test.yml', 'test', 'dispatch of the head runs', dispatchEvent('feature-x', HEAD)],
  ['test.yml', 'test', 'dispatch of an older head runs (and fails in its first step, never skipped)', dispatchEvent('feature-x', OTHER)],
  ['test.yml', 'test', 'dispatch without head runs (and fails in its first step)', dispatchEvent('feature-x', '')],
  ['test.yml', 'test', 'release pull request develop -> staging runs', prEvent('opened', { base: 'staging', head: 'develop' })],
  ['test.yml', 'test', 'release pull request staging -> main runs', prEvent('synchronize', { base: 'main', head: 'staging' })],
  ['test.yml', 'test', 'feature -> staging is skipped', prEvent('opened', { base: 'staging', head: 'feature-x' }), false],
  ['test.yml', 'test', 'a fork develop -> staging is skipped', prEvent('opened', { base: 'staging', head: 'develop', repo: 'someone/front-api' }), false],
  // GitHub's == ignores case: the job runs, and its first step fails it (case-sensitive bash)
  ['test.yml', 'test', 'head Develop -> staging runs (and fails in its first step)', prEvent('opened', { base: 'staging', head: 'Develop' })],
  // the report jobs run exactly when the light job does, so none is skipped beside it
  ...['report-pending', 'report-result'].flatMap((job) => [
    ['test.yml', job, 'a dispatch runs', dispatchEvent('feature-x', HEAD)],
    ['test.yml', job, 'a push to develop runs', pushEvent('develop')],
    ['test.yml', job, 'a push to staging runs', pushEvent('staging')],
    ['test.yml', job, 'the release pull request into staging runs', prEvent('opened', { base: 'staging', head: 'develop' })],
    ['test.yml', job, 'the release pull request into main runs', prEvent('opened', { base: 'main', head: 'staging' })],
    ['test.yml', job, 'feature -> staging is skipped', prEvent('opened', { base: 'staging', head: 'feature-x' }), false],
  ]),
  // the release gate of main: the release pull request into main (the verdict
  // job) and a manual run from the default branch (the gate job); nothing else
  ...(() => {
    const dispatch = (ref) => ({ github: { event_name: 'workflow_dispatch', ref, event: { repository: { default_branch: 'develop' } } }, inputs: { pr: '5' } });
    const gateCases = [
      ['a manual run from the default branch runs', dispatch('refs/heads/develop')],
      ['a manual run from a feature branch is skipped (it would run that branch copy of the gate)', dispatch('refs/heads/feature-x'), false],
      ['a manual run from staging is skipped', dispatch('refs/heads/staging'), false],
      ['a manual run from a tag named like the default branch is skipped', dispatch('refs/tags/develop'), false],
      // the release pull request's own run is the verdict job's, never the gate job's
      ['the gate job is skipped on the release pull request', prEvent('synchronize', { base: 'main', head: 'staging' }), false],
    ].map(([name, context, expected = true]) => [RELEASE_GATE_FILE, 'release-gate', name, context, expected]);
    const verdictCases = [
      ['release pull request staging -> main runs the verdict job', prEvent('synchronize', { base: 'main', head: 'staging' })],
      ['feature -> main skips the verdict job (no check run: the required check stays missing)', prEvent('opened', { base: 'main', head: 'feature-x' }), false],
      // GitHub's == ignores case: these run, and the gate step fails them
      // case-sensitively (test/release-gate-main.test.js), never green
      ['head Staging -> main runs the verdict job (and fails in its step)', prEvent('opened', { base: 'main', head: 'Staging' })],
      ['staging -> base Main runs the verdict job (and fails in its step)', prEvent('opened', { base: 'Main', head: 'staging' })],
      ['release pull request develop -> staging skips the verdict job', prEvent('opened', { base: 'staging', head: 'develop' }), false],
      ['a fork staging -> main skips the verdict job', prEvent('opened', { base: 'main', head: 'staging', repo: 'someone/front-api' }), false],
      ['an ordinary pull request into develop skips the verdict job', prEvent('opened'), false],
      ['a manual run skips the verdict job', dispatch('refs/heads/develop'), false],
    ].map(([name, context, expected = true]) => [RELEASE_GATE_FILE, 'release-verdict', name, context, expected]);
    return [...gateCases, ...verdictCases, ...[
      ['a pull request into main skips the gate job', prEvent('opened', { base: 'main', head: 'feature-x' }), false],
      ['an ordinary pull request into develop is skipped', prEvent('opened'), false],
      ['a push is skipped', pushEvent('main'), false],
    ].map(([name, context, expected = true]) => [RELEASE_GATE_FILE, 'release-gate', name, context, expected])];
  })(),
].map(([file, job, name, context, expected = true]) => ({ file, job, name, context, expected }));

// [case name, context, expected group of test.yml and cancel-light-test.yml]
const GROUP_CASES = [
  ['push to a feature branch', pushEvent('feature-x'), 'light-test-feature-x'],
  ['dispatch on that branch (same group: the push cancels it)', dispatchEvent('feature-x', HEAD), 'light-test-feature-x'],
  ['close of its pull request into develop (same group: the close cancels it)', prEvent('closed', { head: 'feature-x' }), 'light-test-feature-x'],
  ['push to develop', pushEvent('develop'), 'light-test-develop'],
  ['release pull request', prEvent('synchronize', { base: 'staging', head: 'develop', number: 9 }), 'light-test-release-pr:9'],
  ['close of the release pull request (not the develop push group)', prEvent('closed', { base: 'staging', head: 'develop', number: 9 }), 'light-test-release-pr:9'],
  ['close of a fork pull request whose branch is named develop', prEvent('closed', { head: 'develop', repo: 'someone/front-api', number: 11 }), 'light-test-fork-pr:11'],
  ['close of a pull request of a deleted fork', prEvent('closed', { head: 'feature-x', repo: null, number: 12 }), 'light-test-fork-pr:12'],
  ['close of a pull request main -> develop (not the main push group)', prEvent('closed', { base: 'develop', head: 'main', number: 13 }), 'light-test-branch-pr:13'],
  ['close of a pull request staging -> develop (not the staging push group)', prEvent('closed', { base: 'develop', head: 'staging', number: 14 }), 'light-test-branch-pr:14'],
  ['close of a pull request develop -> develop-based branch (not the develop push group)', prEvent('closed', { base: 'feature-base', head: 'develop', number: 15 }), 'light-test-release-pr:15'],
  ['push to main', pushEvent('main'), 'light-test-main'],
  // a branch named like a pull request key keeps its own group (Git forbids ':' in branch names)
  ['push to a branch named release-pr-42', pushEvent('release-pr-42'), ['light-test', 'release-pr-42'].join('-')],
  ['push to a branch named fork-pr-43', pushEvent('fork-pr-43'), ['light-test', 'fork-pr-43'].join('-')],
  ['push to a branch named branch-pr-44', pushEvent('branch-pr-44'), ['light-test', 'branch-pr-44'].join('-')],
  ['release pull request 42 keeps its own group', prEvent('opened', { base: 'staging', head: 'develop', number: 42 }), 'light-test-release-pr:42'],
].map(([name, context, expected]) => ({ name, context, expected }));

// Runs a step's shell as GitHub does, with stand-ins for gh, git, node and
// sleep that log their call; the command named in `failing` exits with `code`.
function runWithFakes(run, env, failing = '', code = 1) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fakes-'));
  try {
    const log = path.join(dir, 'log');
    const output = path.join(dir, 'output');
    fs.writeFileSync(log, '');
    fs.writeFileSync(output, '');
    for (const name of ['gh', 'git', 'node', 'sleep']) {
      fs.writeFileSync(path.join(dir, name), `#!/bin/sh\necho "${name} $*" >>"$FAKE_LOG"\n[ "$FAKE_FAILING" != "${name}" ] || exit ${code}\n`,{ mode: 0o755 });
    }
    const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', String(run ?? '')], {
      encoding: 'utf8',
      env: { ...env, PATH: `${dir}:${process.env.PATH}`, GITHUB_OUTPUT: output, FAKE_LOG: log, FAKE_FAILING: failing },
    });
    return { status: result.status, calls: fs.readFileSync(log, 'utf8').split('\n').filter(Boolean), output: fs.readFileSync(output, 'utf8') };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// The report jobs post what the light job gave on the commit of the run.
// [job, result of the light job, state, description, failing command, exit]
const REPORT_CASES = [
  ['report-pending', '', 'pending', 'running', '', 0],
  ['report-pending', '', 'pending', 'running', 'gh', 0],
  ['report-result', 'success', 'success', 'passed', '', 0],
  ['report-result', 'failure', 'failure', 'failed', '', 0],
  ['report-result', 'cancelled', 'error', 'cancelled', '', 0],
  ['report-result', 'skipped', 'error', 'no result', '', 0],
  // a result that was not posted must not look posted
  ['report-result', 'success', 'success', 'passed', 'gh', 1],
];
function runReportCases(workflow) {
  const failures = [];
  const runner = { GITHUB_REPOSITORY: REPO, GITHUB_SHA: HEAD, GITHUB_SERVER_URL: 'https://github.com', GITHUB_RUN_ID: '42' };
  for (const [job, result, state, text, failing, exit] of REPORT_CASES) {
    const name = `${job} after '${result}'${failing ? ` with a failing ${failing}` : ''}`;
    const step = workflow.jobs?.[job]?.steps?.find((s) => s.name === 'Post the commit status') ?? {};
    const context = { github: { token: 'token' }, needs: { test: { result } } };
    const env = Object.fromEntries(Object.entries(step.env ?? {}).map(([k, v]) => [k, interpolate(v, context)]));
    const { status, calls } = runWithFakes(step.run, { ...runner, ...env }, failing);
    const post = `gh api -X POST repos/${REPO}/statuses/${HEAD} -f state=${state} -f context=${REPORT_CONTEXT} -f description=${text} -f target_url=https://github.com/${REPO}/actions/runs/42`;
    const expected = failing ? [post, 'sleep 2', post, 'sleep 2', post] : [post];
    if (status !== exit) failures.push(`${name}: exit ${status}, expected ${exit}`);
    if (!isDeepStrictEqual(calls, expected)) failures.push(`${name}: called ${JSON.stringify(calls)}, expected ${JSON.stringify(expected)}`);
  }
  return failures;
}

// The status of the heavy test rows: [output of the light job, state,
// description, failing command, exit]. An unknown verdict is never green.
const ROWS_CASES = [
  ['success', 'success', ROWS_PASSED, '', 0],
  ['failure', 'failure', ROWS_FAILED, '', 0],
  ['other', 'failure', ROWS_FAILED, '', 0],
  ['success', 'success', ROWS_PASSED, 'gh', 1],
];
function runRowsCases(workflow) {
  const failures = [];
  const runner = { GITHUB_REPOSITORY: REPO, GITHUB_SHA: HEAD, GITHUB_SERVER_URL: 'https://github.com', GITHUB_RUN_ID: '42' };
  const steps = workflow.jobs?.['report-result']?.steps ?? [];
  const at = steps.findIndex((s) => s.name === ROWS_STEP_NAME);
  const step = steps[at] ?? {};
  for (const [rows, state, text, failing, exit] of ROWS_CASES) {
    const name = `the heavy test rows after '${rows}'${failing ? ` with a failing ${failing}` : ''}`;
    const context = { github: { token: 'token' }, needs: { test: { outputs: { heavy_rows: rows } } } };
    const env = Object.fromEntries(Object.entries(step.env ?? {}).map(([k, v]) => [k, interpolate(v, context)]));
    const { status, calls } = runWithFakes(step.run, { ...runner, ...env }, failing);
    const post = `gh api -X POST repos/${REPO}/statuses/${HEAD} -f state=${state} -f context=${ROWS_CONTEXT} -f description=${text} -f target_url=https://github.com/${REPO}/actions/runs/42`;
    const expected = failing ? [post, 'sleep 2', post, 'sleep 2', post] : [post];
    if (status !== exit) failures.push(`${name}: exit ${status}, expected ${exit}`);
    if (!isDeepStrictEqual(calls, expected)) failures.push(`${name}: called ${JSON.stringify(calls)}, expected ${JSON.stringify(expected)}`);
  }
  if (at < 0 || at > steps.findIndex((s) => s.name === 'Post the commit status')) failures.push('the heavy test rows must be posted before the result');
  return failures;
}

// What the light job does with the verdict on the touched rows: [exit code of
// the script, exit code of the step, its output].
const VERDICT_CASES = [
  [0, 0, 'rows=success\n'],
  // a missing or red row fails no light check
  [1, 0, 'rows=failure\n'],
  // not judged
  [2, 2, ''],
];
function runVerdictCases(workflow) {
  const step = workflow.jobs?.test?.steps?.find((s) => s.name === 'Results of the heavy test runs') ?? {};
  const env = { GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/feature-x', GITHUB_BASE_REF: '' };
  return VERDICT_CASES.flatMap(([code, exit, output]) => {
    const got = runWithFakes(step.run, env, 'node', code);
    return got.status === exit && got.output === output
      ? []
      : [`the touched heavy rows judged with exit ${code}: exit ${got.status} and output ${JSON.stringify(got.output)}, expected ${exit} and ${JSON.stringify(output)}`];
  });
}

// What the list steps of the light job judge: [event, GITHUB_REF,
// GITHUB_BASE_REF, 'whole', 'touched' or null].
const LIST_CASES = [
  ['push', 'refs/heads/develop', '', 'whole'],
  ['workflow_dispatch', 'refs/heads/develop', '', 'whole'],
  ['pull_request', 'refs/pull/9/merge', 'staging', 'whole'],
  ['workflow_dispatch', 'refs/heads/feature-x', '', 'touched'],
  // the release into main: Release source branch judges both lists
  ['push', 'refs/heads/staging', '', null],
  ['pull_request', 'refs/pull/10/merge', 'main', null],
  ['push', 'refs/heads/main', '', null],
];
function runListCases(workflow) {
  const failures = [];
  for (const [name, script] of Object.entries(LIST_STEPS)) {
    const step = workflow.jobs?.test?.steps?.find((s) => s.name === name);
    if (!step) {
      failures.push(`the step '${name}' is missing`);
      continue;
    }
    for (const [event, ref, base, scope] of LIST_CASES) {
      const env = { GITHUB_EVENT_NAME: event, GITHUB_REF: ref, GITHUB_BASE_REF: base };
      const expected = { whole: [`node ${script}`], touched: [`node ${script} --base origin/develop`] }[scope] ?? [];
      const where = `'${name}' on ${event} of ${base || ref}`;
      const passed = runWithFakes(step.run, env);
      const judged = passed.calls.filter((c) => c.startsWith('node '));
      if (passed.status !== 0 || !isDeepStrictEqual(judged, expected)) {
        failures.push(`${where}: exit ${passed.status}, called ${JSON.stringify(judged)}, expected ${JSON.stringify(expected)}`);
      }
      // the touched heavy rows are a status of their own (runVerdictCases)
      const isLight = scope === 'whole' || (scope && name === 'Response times');
      if (isLight && runWithFakes(step.run, env, 'node').status === 0) failures.push(`${where}: a red list passes`);
    }
  }
  return failures;
}

// Both groups of cases, once per text they judge: most mutations leave these
// steps as they are, and the light job has a limit of three minutes.
const judgedSteps = new Map();
function runStatusAndListCases(workflow) {
  const jobs = workflow.jobs ?? {};
  const lists = (jobs.test?.steps ?? []).filter((s) => s.name in LIST_STEPS);
  const key = JSON.stringify([jobs['report-pending'], jobs['report-result'], lists]);
  if (!judgedSteps.has(key)) {
    judgedSteps.set(key, [...runReportCases(workflow), ...runRowsCases(workflow), ...runVerdictCases(workflow), ...runListCases(workflow)].map((f) => `test.yml ${f}`));
  }
  return judgedSteps.get(key);
}

function runConditionCases(dir) {
  const failures = [];
  const read = (file) => YAML.parse(fs.readFileSync(path.join(dir, file), 'utf8')) ?? {};
  for (const c of CONDITION_CASES) {
    try {
      const condition = read(c.file).jobs?.[c.job]?.if;
      let runs = condition !== false;
      if (typeof condition === 'string') {
        const value = evaluate(condition, c.context);
        runs = ghTruthy(value);
      }
      if (runs !== c.expected) failures.push(`${c.file}:${c.job} ${c.name}: ${runs ? 'runs' : 'skipped'}, expected ${c.expected ? 'runs' : 'skipped'}`);
    } catch (error) {
      failures.push(`${c.file}:${c.job} ${c.name}: ${error.message}`);
    }
  }
  for (const file of [...LIGHT_FILES, ...Object.keys(CANCELLERS)]) {
    for (const c of GROUP_CASES) {
      try {
        const group = interpolate(groupOf(read(file).concurrency), c.context);
        if (group !== c.expected) failures.push(`${file} group for ${c.name}: ${group}, expected ${c.expected}`);
      } catch (error) {
        failures.push(`${file} group for ${c.name}: ${error.message}`);
      }
    }
  }
  failures.push(...runStatusAndListCases(read('test.yml')));
  // The first step of the light job, run with its env as GitHub sets it: a
  // dispatch of an older head fails (red, never skipped); the rest passes.
  // [name, context, exit, output of a failure]
  const RACE = /the new head needs its own dispatch/;
  const RELEASE_HEAD = /::error::Only the release pull requests develop -> staging and staging -> main run test on pull_request .*case-sensitive/;
  const RELEASE_REPO = /::error::A release pull request comes from DFXswiss\/front-api itself .*case-sensitive/;
  const HEAD_STEP_CASES = [
    ['dispatch of the branch head passes', dispatchEvent('feature-x', HEAD), 0],
    ['dispatch of an older head fails', dispatchEvent('feature-x', OTHER), 1, RACE],
    ['dispatch without head fails', dispatchEvent('feature-x', ''), 1, RACE],
    ['push to develop passes', pushEvent('develop'), 0],
    ['release pull request develop -> staging passes', prEvent('opened', { base: 'staging', head: 'develop' }), 0],
    ['release pull request staging -> main passes', prEvent('synchronize', { base: 'main', head: 'staging' }), 0],
    // the job condition lets these pass (expression == ignores case); bash does not
    ['head Develop -> staging fails', prEvent('opened', { base: 'staging', head: 'Develop' }), 1, RELEASE_HEAD],
    ['develop -> base Staging fails', prEvent('opened', { base: 'Staging', head: 'develop' }), 1, RELEASE_HEAD],
    ['head STAGING -> main fails', prEvent('opened', { base: 'main', head: 'STAGING' }), 1, RELEASE_HEAD],
    ['develop -> main fails', prEvent('opened', { base: 'main', head: 'develop' }), 1, RELEASE_HEAD],
    ['feature -> staging fails', prEvent('opened', { base: 'staging', head: 'feature-x' }), 1, RELEASE_HEAD],
    ['a head repository differing only in case fails', prEvent('opened', { base: 'staging', head: 'develop', repo: 'dfxswiss/front-api' }), 1, RELEASE_REPO],
    ['a fork develop -> staging fails', prEvent('opened', { base: 'staging', head: 'develop', repo: 'someone/front-api' }), 1, RELEASE_REPO],
  ];
  for (const file of LIGHT_FILES) {
    const job = Object.values(read(file).jobs ?? {})[0] ?? {};
    const step = (job.steps ?? [])[0] ?? {};
    for (const [name, context, expected, message] of HEAD_STEP_CASES) {
      try {
        const env = Object.fromEntries(Object.entries(step.env ?? {}).map(([k, v]) => [k, interpolate(v, context)]));
        // as on a runner: GitHub's bash flags, and the variables a runner sets
        const runner = { GITHUB_ACTIONS: 'true', CI: 'true', RUNNER_OS: 'Linux', GITHUB_SHA: String(context.github?.sha ?? ''), GITHUB_EVENT_NAME: String(context.github?.event_name ?? '') };
        const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', String(step.run ?? '')], {
          encoding: 'utf8',
          env: { PATH: process.env.PATH, ...runner, ...env },
        });
        if (result.status !== expected) failures.push(`${file} first step, ${name}: exit ${result.status}, expected ${expected}`);
        if (message && !message.test(result.stdout)) failures.push(`${file} first step, ${name}: output lacks ${message} (${result.stdout.trim()})`);
      } catch (error) {
        failures.push(`${file} first step, ${name}: ${error.message}`);
      }
    }
  }
  return failures;
}

function applyMutation(source, target, m) {
  fs.cpSync(source, target, { recursive: true });
  if (m.pairs) {
    // several replacements in one file (for example opening and closing a template)
    const p = path.join(target, m.file);
    let text = fs.readFileSync(p, 'utf8');
    for (const [from, to] of m.pairs) {
      if (!text.includes(from)) return `'${from}' is not in ${m.file}`;
      text = text.replace(from, to);
    }
    fs.writeFileSync(p, text);
    return null;
  }
  if (m.script) {
    // a change of the release gate's script: the workflow writes it out in
    // both judging jobs (no YAML alias), so the change goes into the copy of
    // each job, the text before the verdict job and the text from it on
    const p = path.join(target, m.file);
    const text = fs.readFileSync(p, 'utf8');
    const at = text.indexOf(RELEASE_VERDICT_JOB_KEY);
    if (at < 0 || text.indexOf(RELEASE_VERDICT_JOB_KEY, at + 1) >= 0) return `${m.file} has not exactly one job key release-verdict`;
    const parts = [text.slice(0, at), text.slice(at)];
    if (parts.some((part) => !part.includes(m.from))) return `'${m.from}' is not in the script of both jobs of ${m.file}`;
    fs.writeFileSync(p, parts.map((part) => part.replace(m.from, m.to)).join(''));
    return null;
  }
  if (m.both) {
    // the same change in the light workflow and its canceller (their groups stay equal)
    for (const name of [...LIGHT_FILES, ...Object.keys(CANCELLERS)]) {
      const p = path.join(target, name);
      const text = fs.readFileSync(p, 'utf8');
      if (!text.includes(m.from)) return `'${m.from}' is not in ${name}`;
      fs.writeFileSync(p, text.replace(m.from, m.to));
    }
    return null;
  }
  const file = path.join(target, m.file);
  if (m.remove) {
    if (!fs.existsSync(file)) return `${m.file} does not exist`;
    fs.rmSync(file);
    return null;
  }
  if (m.add !== undefined) {
    if (fs.existsSync(file)) return `${m.file} exists already`;
    fs.writeFileSync(file, m.add);
    return null;
  }
  const text = fs.readFileSync(file, 'utf8');
  if (!text.includes(m.from)) return `'${m.from}' is not in ${m.file}`;
  fs.writeFileSync(file, text.replace(m.from, m.to));
  return null;
}

// One mutation case: the problems it leaves (none when the rule catches it) and
// its matrix row (none when the mutation could not be applied).
function runMutationCase(source, m) {
  const failures = [];
  let row;
  const target = fs.mkdtempSync(path.join(os.tmpdir(), `mut-${m.id}-`));
  const error = applyMutation(source, target, m);
  if (error) {
    failures.push(`mutation ${m.id} not applied: ${error}`);
  } else if (m.allowed) {
    // a change the rule must accept: no problem at all
    const problems = check(target);
    row = `${m.id}: ${problems.length === 0 ? 'allowed' : `WRONGLY REFUSED (${problems[0]})`}`;
    if (problems.length > 0) failures.push(`allowed change ${m.id} is refused: ${problems.join('; ')}`);
  } else if (m.cond) {
    const caught = runConditionCases(target);
    row = `${m.id}: ${caught.length > 0 ? `condition case fails (${caught[0]})` : 'NOT CAUGHT'}`;
    if (caught.length === 0) failures.push(`mutation ${m.id} makes no condition or group case fail`);
  } else {
    const problems = check(target);
    const hit = problems.find((p) => p.startsWith(`${m.rule})`));
    row = `${m.id}: ${hit ?? `NOT CAUGHT by rule ${m.rule}`}`;
    if (!hit) failures.push(`mutation ${m.id} is not caught by rule ${m.rule} (${problems.join('; ') || 'no problem'})`);
  }
  fs.rmSync(target, { recursive: true, force: true });
  return { failures, row };
}

// The failures and rows of case results given in the order of MUTATIONS.
function collectMutationResults(results) {
  const failures = [];
  const rows = [];
  for (const r of results) {
    failures.push(...r.failures);
    if (r.row !== undefined) rows.push(r.row);
  }
  return { failures, rows };
}

// k) What a job of the CI reaches through a script of the repository: no script
// of test/ and no npm script starts a heavy run. An npm script counts whether a
// job calls it or not, so it does not matter how a call is written. First the
// commands themselves.
const HEAVY_COMMAND_CASES = [
  ["node scripts/heavy-runs/run.js 'db routes pg'", true],
  ["node scripts/heavy-runs/run 'db routes pg'", true],
  ["node './scripts/heavy-runs/run.js' 'db routes pg'", true],
  ['node "$repo_root"/scripts/heavy-runs/"run.js"', true],
  ["node -e 'require(\"./scripts/heavy-runs/run\").main([])'", true],
  ['cd scripts/heavy-runs && node run.js', true],
  ['cd scripts/heavy-runs/ && node ./run', true],
  ['(cd "$repo_root/scripts/heavy-runs"; node --no-warnings run.js)', true],
  ['cd scripts && node heavy-runs/run.js', true],
  ['cd scripts/heavy-runs\nnode run.js', true],
  ['dir=scripts/heavy-runs\nnode "$dir/run.js"', true],
  ['node \\\n  scripts/heavy-runs/run.js', true],
  ['node scripts/heavy-\\\nruns/run.js', true],
  ['cd scripts/heavy-runs && \\\n  node \\\n  run.js', true],
  ['node --test \\\r\n  test/db-routes.pg.test.js', true],
  ['node test/db-routes.pg.test', true],
  ['pg_test="$repo_root/test/db-routes.pg.test.js"\nnode --test "$pg_test"', true],
  ['npx c8 --clean=false --reporter=none node test/db-routes.pg.test.js || fail', true],
  ['node --test "$repo_root/test/db-routes.pg.test.js"', true],
  ['node scripts/heavy-runs/check.js --base origin/develop', false],
  ['node scripts/heavy-runs/app-e2e.js --root "$app"', false],
  ['node --test "$repo_root"/scripts/heavy-runs/*.test.js', false],
  ['node test/db-routes.test.js; test -f test/db-routes.pg.test.js', false],
  ['node test/db-routes.test.js\ntest -f test/db-routes.pg.test.js', false],
  ['node \\\n  scripts/heavy-runs/check.js', false],
  ['node scripts/heavy-runs/enter.js --show', false],
  ['node --test scripts/heavy-runs/run.test.js', false],
  ['cd scripts/heavy-runs && node check.js', false],
  ['cd scripts/heavy-runs && node --test run.test.js', false],
  ['(cd scripts/heavy-runs && node check.js) && npm run build', false],
  ['bash test/run-test.sh ok node test/features.test.js', false],
  ['npm run build && node dist/main.js', false],
  // node --test with a folder, a glob or no file at all
  ['node --test test/', true],
  ['node --test test', true],
  ['node --test .', true],
  ['node --test', true],
  ['node --test > "$log" 2>&1', true],
  ['node --test --test-name-pattern "db routes"', true],
  ['node --test test/*.test.js', true],
  ['node --test "test/**/*.test.js"', true],
  ['node --test "$repo_root"/test/*.test.js', true],
  ['npx c8 node --test --test-concurrency=1 ./test/db-*.js', true],
  ['cd test && node --test *.test.js', true],
  ['cd scripts && node --test ../test/', true],
  ['(cd packages/core && node --test) && node --test test/', true],
  ['for file in test/*.test.js; do node --test "$file"; done', true],
  ['node --test test/db-routes.test.js test/server.test.js', false],
  ['node --test scripts/', false],
  ['node --test --test-name-pattern "db routes" test/server.test.js', false],
  ['cd packages/core && node --test', false],
  ['cd packages/core && node --test "build-test/test/**/*.test.js"', false],
  ['cd scripts/heavy-runs && node --test *.test.js', false],
  ['for file in scripts/heavy-runs/*.test.js; do node --test "$file"; done', false],
  // the same from the workspace of GitHub, as an expression and as a variable
  ['node --test "${{ github.workspace }}/test/*.test.js"', true],
  ['node --test ${{github.workspace}}/test/', true],
  ['node --test "${{ github.workspace }}"', true],
  ['cd "${{ github.workspace }}" && node --test', true],
  ['cd packages/core && node --test "${{ github.workspace }}/test/"', true],
  ['root="${{ github.workspace }}"\nnode --test "$root/test/*.test.js"', true],
  ['node --test "$GITHUB_WORKSPACE/test/*.test.js"', true],
  ['node --test "${GITHUB_WORKSPACE}/test/*.test.js"', true],
  ['node --test "$GITHUB_WORKSPACE"', true],
  ['cd packages/core && node --test "${GITHUB_WORKSPACE}/"', true],
  ['node --test "${{ github.workspace }}/scripts/heavy-runs/*.test.js"', false],
  ['node --test "${{ github.workspace }}/test/server.test.js"', false],
  ['cd "${{ github.workspace }}/packages/core" && node --test', false],
  ['cd "$GITHUB_WORKSPACE/packages/core" && node --test', false],
  // a path written in another way, and a part of it in a variable
  ['node scripts/heavy-runs/./run.js', true],
  ['node scripts//heavy-runs/.//./run.js', true],
  ['cd scripts/heavy-runs/. && node run.js', true],
  ['tool=run.js\nnode "scripts/heavy-runs/$tool"', true],
  ['tools="$repo_root"/scripts\nnode "$tools/heavy-runs/run.js"', true],
  ['args="--test test/db-routes.pg.test.js"\nnode $args', true],
  ['node scripts/heavy-runs/./check.js', false],
  ['tool=check.js\nnode "scripts/heavy-runs/$tool"', false],
  // a condition starts nothing, but a command beside it or in it does
  ['test -f scripts/heavy-runs/run.js', false],
  ['! test -f "$repo_root/scripts/heavy-runs/run.js" || exit 1', false],
  ['[ -f scripts/heavy-runs/run.js ] || exit 1', false],
  ['if [[ -f scripts/heavy-runs/run.js && -x test/run-test.sh ]]; then echo ok; fi', false],
  ['test -f scripts/heavy-runs/run.js && node scripts/heavy-runs/run.js', true],
  ['if [ -f scripts/heavy-runs/run.js ]; then node scripts/heavy-runs/run.js; fi', true],
  ['test -n "$(node scripts/heavy-runs/run.js)"', true],
  ['[ "$(node scripts/heavy-runs/run.js)" = ok ]', true],
  ['npm run test scripts/heavy-runs/run.js', true],
];
// The shell files of test/, at any depth, and the npm scripts below `root` that
// start a heavy run, themselves or through the shell files they call.
function heavyScriptsIn(root) {
  const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
  const files = shellFilesIn(root);
  const shell = [...files].filter(([name]) => name.startsWith('test/')).sort();
  const manifests = filesIn(root).filter((file) => path.posix.basename(file) === 'package.json').sort();
  // npm runs a script in the folder of its package.json.
  const npm = manifests.flatMap((file) =>
    Object.entries(JSON.parse(read(file)).scripts ?? {}).map(([name, command]) => [`npm script ${name} of ${file}`, command, path.posix.dirname(file)]),
  );
  return [...shell, ...npm].flatMap(([name, text, folder]) => {
    const chain = heavyChain(text, files, folder);
    return chain ? [`${name} starts a heavy run${through(chain)}`] : [];
  });
}
// The same on a small repository with light and heavy scripts of each kind:
// nested helpers, helpers that call each other, and one without a file ending.
function runHeavyScriptCase() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'heavy-scripts-'));
  const put = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  put('test/light.sh', 'node scripts/heavy-runs/check.js\nbash test/support/ping.sh\n');
  put('test/support/ping.sh', '. "$dir/pong.sh"\n');
  put('test/support/pong.sh', '. "$dir/ping.sh"\n');
  put('test/heavy.sh', 'cd scripts/heavy-runs\nnode run.js\n');
  put('test/nested.sh', 'bash "$repo_root/test/support/loop-a.sh"\n');
  put('test/support/loop-a.sh', 'cd scripts && bash loop-b.sh\n');
  put('scripts/loop-b.sh', 'bash test/support/loop-a.sh\n"$root"/scripts/database\n');
  put('scripts/database', '#!/usr/bin/env bash\nnode --test test/db-routes.pg.test.js\n');
  put('scripts/heavy-docs.js', '// scripts/database, node scripts/heavy-runs/run.js\n');
  put('package.json', JSON.stringify({ scripts: { build: 'tsc', light: 'bash test/light.sh', nested: 'bash scripts/loop-b.sh', 'db:pg': "node scripts/heavy-runs/run.js 'db routes pg'" } }));
  put('packages/core/package.json', JSON.stringify({ scripts: { test: 'node --test', pg: 'cd ../../scripts/heavy-runs && node run' } }));
  put('packages/plain/package.json', '{}');
  // the same outside test, scripts, packages and .github
  put('tools/pg.sh', 'node "$repo_root/scripts/heavy-runs/./run.js"\n');
  put('tools/look.sh', 'test -f scripts/heavy-runs/run.js\n');
  put('tools/package.json', JSON.stringify({ scripts: { pg: 'cd .. && node --test test/', helper: 'bash pg.sh', look: 'bash look.sh', test: 'node --test' } }));
  put('tools/node_modules/other/package.json', JSON.stringify({ scripts: { pg: 'node scripts/heavy-runs/run.js' } }));
  // steps of a listed job: two reach the heavy run through helpers, the others only light ones
  const steps = ['bash test/nested.sh', 'bash test/light.sh', 'bash tools/pg.sh', 'bash tools/look.sh', 'test -f tools/pg.sh'].map((run) => ({ run }));
  put('workflows/test.yml', YAML.stringify({ on: 'push', jobs: { test: { steps } } }));
  const found = [
    ...heavyScriptsIn(root),
    ...check(path.join(root, 'workflows'), heavyFilesOf(shellFilesIn(root))).filter((p) => p.startsWith('k)')),
  ];
  fs.rmSync(root, { recursive: true, force: true });
  const nested = 'test/support/loop-a.sh -> scripts/loop-b.sh -> scripts/database';
  const expected = [
    'test/heavy.sh starts a heavy run',
    `test/nested.sh starts a heavy run through ${nested}`,
    'test/support/loop-a.sh starts a heavy run through scripts/loop-b.sh -> scripts/database',
    'npm script nested of package.json starts a heavy run through scripts/loop-b.sh -> scripts/database',
    'npm script db:pg of package.json starts a heavy run',
    'npm script pg of packages/core/package.json starts a heavy run',
    'npm script pg of tools/package.json starts a heavy run',
    'npm script helper of tools/package.json starts a heavy run through tools/pg.sh',
    `k) test.yml:test starts a heavy run through test/nested.sh -> ${nested} (bash test/nested.sh); a heavy check runs only outside the CI`,
    'k) test.yml:test starts a heavy run through tools/pg.sh (bash tools/pg.sh); a heavy check runs only outside the CI',
  ];
  return isDeepStrictEqual(found, expected) ? [] : [`the heavy scripts of the case are ${JSON.stringify(found)}, expected ${JSON.stringify(expected)}`];
}
function runHeavyCases() {
  return [
    ...HEAVY_COMMAND_CASES.filter(([command, heavy]) => startsHeavyRun(command) !== heavy).map(
      ([command, heavy]) => `'${command}' is ${heavy ? 'not taken' : 'taken'} for a heavy run`,
    ),
    ...runHeavyScriptCase(),
    ...heavyScriptsIn(repoRoot).map((problem) => `k) ${problem}; a heavy check runs only outside the CI, with node scripts/heavy-runs/run.js`),
  ];
}

// Every mutation case in this process, one after another.
function runMutations(source) {
  return collectMutationResults(MUTATIONS.map((m) => runMutationCase(source, m)));
}

// Every mutation case in `jobs` worker processes of this file (worker w takes
// the cases w, w + jobs, ...). The results are put back in the order of
// MUTATIONS, so failures and rows equal those of runMutations; a worker that
// fails or gives no result for a case fails that case.
function runMutationsParallel(source, jobs) {
  const count = Math.max(1, Math.min(jobs, MUTATIONS.length));
  const workers = [];
  for (let w = 0; w < count; w++) {
    const indexes = [];
    for (let i = w; i < MUTATIONS.length; i += count) indexes.push(i);
    workers.push(
      new Promise((resolve) => {
        const child = spawn(process.execPath, [__filename, '--mutation-worker', source, indexes.join(',')], {
          stdio: ['ignore', 'pipe', 'inherit'],
        });
        let out = '';
        child.stdout.on('data', (c) => (out += c));
        child.on('close', (code) => resolve({ code, indexes, out }));
      }),
    );
  }
  return Promise.all(workers).then((done) => {
    const results = new Array(MUTATIONS.length);
    const workerFailures = [];
    for (const { code, indexes, out } of done) {
      let parsed = null;
      try {
        parsed = JSON.parse(out);
      } catch {
        parsed = null;
      }
      if (code !== 0 || !Array.isArray(parsed) || parsed.length !== indexes.length) {
        workerFailures.push(`mutation worker of ${indexes.length} cases exited ${code} without its results`);
        continue;
      }
      indexes.forEach((i, k) => (results[i] = parsed[k]));
    }
    const merged = collectMutationResults(
      MUTATIONS.map((m, i) => results[i] ?? { failures: [`mutation ${m.id} has no result`] }),
    );
    return { failures: [...workerFailures, ...merged.failures], rows: merged.rows };
  });
}

function mutationJobs() {
  const set = Number(process.env.CI_START_RULE_JOBS);
  if (Number.isInteger(set) && set > 0) return set;
  return os.availableParallelism ? os.availableParallelism() : os.cpus().length;
}

module.exports = { check, runMutations, runMutationsParallel, MUTATIONS, LIGHT_IF, LIGHT, LIGHT_FILES, CONTROL, DEPLOY, SERIALIZED_CONTROL, RETIRED_FILES, RETIRED_NAMES };

if (require.main === module && process.argv[2] === '--mutation-worker') {
  // A worker of runMutationsParallel: the cases at the given indexes, as JSON.
  const [source, list] = process.argv.slice(3);
  const indexes = list.split(',').map(Number);
  process.stdout.write(JSON.stringify(indexes.map((i) => runMutationCase(source, MUTATIONS[i]))));
} else if (require.main === module) {
  (async () => {
    const dir = process.argv[2] ?? workflowDir;
    const problems = check(dir).map((p) => `ci_start_rule: ${p}`);
    problems.push(...runConditionCases(dir).map((p) => `ci_start_rule: condition case ${p}`));
    problems.push(...runExpressionCases().map((p) => `ci_start_rule: expression case ${p}`));
    problems.push(...runHeavyCases().map((p) => `ci_start_rule: ${p}`));
    if (problems.length === 0 && process.argv[2] === undefined) {
      const jobs = mutationJobs();
      const { failures, rows } = jobs === 1 ? runMutations(dir) : await runMutationsParallel(dir, jobs);
      problems.push(...failures.map((p) => `ci_start_rule: ${p}`));
      // one line per row: a row message can contain a newline (a block-scalar condition)
      if (process.env.CI_START_RULE_MATRIX) for (const row of rows) console.log(row.replace(/\n/g, '\\n'));
    }
    if (problems.length > 0) {
      for (const p of problems) console.error(`FAIL: ${p}`);
      process.exit(1);
    }
    console.log('ok front-api ci start rule');
  })().catch((err) => {
    console.error(`FAIL: ci_start_rule: ${err && err.stack ? err.stack : err}`);
    process.exit(1);
  });
}
