'use strict';
// Behaviour of the release gate (.github/workflows/release-gate-main.yml,
// CONTRIBUTING.md, Test and review protocol): arm release_gate_main of
// test/test-a38-guard.sh. It runs the gate's step, as written in the workflow
// (the job release-gate for manual runs, the job
// release-verdict for the release pull request's own pull_request run),
// against a fake `gh` and checks the check runs it writes on the head: one per
// item ("release gate / Full-stack E2E", "release gate / release review",
// "release gate / Cloudflare security review") and the overall "release
// gate", posted last. Each item is success, failure or pending (a check run in
// progress); the overall check run is success only when every item is
// success, failure when any item fails (or the head is not this repository's
// staging), pending otherwise. Every text is printable ASCII of at most 140
// characters, and a check run is posted only when its state or text changed
// (each case runs a second time against its own posts). The verdict run ends
// green only on success, red on a failure, and cancels its own run while the
// gate is pending. The two reviews count only as the commit statuses that the
// App of agent.dfx.swiss wrote on the head. The gate reads no comment, no
// permission and no repository file and starts nothing: the fake gh records
// any call that is not one of the gate's API reads or writes. The job conditions, triggers and the groups are checked in test/ci-start-rule.test.js.
//
// Run directly, it also proves every condition with a mutation matrix: each
// mutation alone, applied to a copy of the workflow (to the script of both
// jobs, which write it out byte for byte), must make the case named
// for it in CATCH fail (`RELEASE_GATE_MATRIX=1 node
// test/release-gate-main.test.js` prints it). Cases and matrix run in one
// worker process per CPU, so both fit the light job `test` (3 minutes). With a
// workflow path as argument it runs the static checks and the cases only.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const YAML = require('yaml');

const repoRoot = path.resolve(__dirname, '..');
const WORKFLOW = path.join(repoRoot, '.github', 'workflows', 'release-gate-main.yml');
const REPO = 'DFXswiss/front-api';
const HEAD = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const APP_SHA = 'c'.repeat(40);
// the resolved commits of the API and wallet-api differ from app's, so a
// summary name with two commits swapped never matches
const API_SHA = 'd'.repeat(40);
const WALLET_SHA = 'e'.repeat(40);
// the account of the platform's App, as GitHub names the creator of a status
const APP = 'dfx-agent[bot]';
const RUN_ID = '777';
const RUN_URL = `https://github.com/${REPO}/actions/runs/${RUN_ID}`;
// the check runs of the gate, in the order the gate posts them, and their keys
// in the lines the cases match: "<key>: <state>: <text>"
const CHECKS = [
  ['release gate / Full-stack E2E', 'e2e'],
  ['release gate / release review', 'release'],
  ['release gate / Cloudflare security review', 'security'],
  ['release gate', 'gate'],
];
const KEY_OF = Object.fromEntries(CHECKS);
const NAME_OF = Object.fromEntries(CHECKS.map(([n, k]) => [k, n]));
// the input branch defaults to develop in DFXswiss/app's full-stack-e2e.yml:
// a run started without -f branch=staging resolves develop and never counts
const START_HINT = 'not started - start by hand: gh workflow run full-stack-e2e.yml --repo DFXswiss/app --ref staging -f branch=staging';

// A commit status on the head, as GitHub lists it; by default the record of a
// passed review that the platform's App wrote. creator null: GitHub names none.
let nextId = 100;
const status = (item, { state = 'success', login = APP, type = 'Bot', created = null, context = `release record / ${item}`, description = 'Passed, recorded by DFX Agent.', creator = { login, type } } = {}) => {
  nextId += 1;
  // strictly increasing with the id (one second per status from 10:00), so a
  // later status of a case is a newer one unless a case sets `created`
  const createdAt = created ?? new Date(Date.UTC(2026, 11, 12, 10, 0, 0) + nextId * 1000).toISOString().replace('.000Z', 'Z');
  return { id: nextId, context, state, description, creator, created_at: createdAt, updated_at: createdAt };
};
const releaseReview = (o) => status('release review', o);
const securityReview = (o) => status('Cloudflare security review', o);
const prJson = ({ state = 'open', base = 'main', ref = 'staging', repo = REPO, sha = HEAD } = {}) => ({
  number: 5,
  state,
  base: { ref: base },
  head: { sha, ref, repo: repo === null ? null : { full_name: repo } },
});
// A run of Full-stack E2E and the log of its job "Resolve heads".
// The log shows the step's env block as GitHub prints it (inputs: BRANCH and
// the overrides; envLines false leaves the empty overrides out, as GitHub may),
// then the resolved line. Defaults: the release stack (branch staging, no
// override, front-api resolved to the head).
// compare: the status of the compare of the run's commit with
// refs/heads/<branch> (identical or ahead: the commit is on that branch;
// null: the compare API fails); sha: the run's head_sha (default from the id)
// status: the run's status (a run not completed has conclusion null); attempt:
// its newest attempt; started: the minute of run_started_at (the start of the
// newest attempt; default: none, so created_at, which follows the id, orders);
// earlier: the Resolve heads jobs of earlier attempts, each { resolve, target,
// frontApi } (attempts 1, 2, ...; listed before the newest attempt's jobs);
// job: the conclusion of the summary job of the newest attempt once the run
// completed; summary: its name (default the real one of DFXswiss/app's
// full-stack-e2e.yml, job result: "Full-stack E2E (branch <branch>, app <sha>,
// api <sha>, wallet-api <sha>, front-api <sha>)" with the resolved commits;
// null: no summary job)
const summaryName = (target, frontApi) => `Full-stack E2E (branch ${target}, app ${APP_SHA}, api ${API_SHA}, wallet-api ${WALLET_SHA}, front-api ${frontApi})`;
const run = ({ id = 9001, conclusion = 'success', status = 'completed', attempt = 1, started = null, earlier = [], branch = 'develop', repo = 'DFXswiss/app', frontApi = HEAD, resolve = 'success', target = 'staging', inputs = {}, envLines = true, noBranchEnv = false, event = 'workflow_dispatch', compare = 'identical', sha = String(id).padStart(40, '0'), job = 'success', summary = summaryName(target, frontApi) } = {}) => ({
  compare,
  // created_at follows the id: a higher id is a newer run
  run: { id, event, status, conclusion, run_attempt: attempt, ...(started === null ? {} : { run_started_at: `2026-12-12T12:${String(started).padStart(2, '0')}:00Z` }), created_at: `2026-12-12T11:${String(id % 60).padStart(2, '0')}:00Z`, head_branch: branch, head_sha: sha, head_repository: { full_name: repo }, html_url: `https://github.com/DFXswiss/app/actions/runs/${id}` },
  jobs: [
    ...earlier.map((e, i) => ({ id: id * 10 + 2 + i, name: 'Resolve heads', conclusion: e.resolve ?? 'success', run_attempt: i + 1 })),
    { id: id * 10, name: 'Resolve heads', conclusion: resolve, run_attempt: attempt },
    ...(summary === null ? [] : [{ id: id * 10 + 1, name: summary, conclusion: status === 'completed' ? job : null, run_attempt: attempt }]),
  ],
  logs: Object.fromEntries(earlier.map((e, i) => [id * 10 + 2 + i, stackLog({ target: e.target ?? 'staging', frontApi: e.frontApi ?? HEAD })])),
  log: stackLog({ target, frontApi, inputs, envLines, noBranchEnv }),
});

function stackLog({ target, frontApi, inputs = {}, envLines = true, noBranchEnv = false }) {
  return [
    `2026-12-12T11:00:00.0000000Z ##[group]Run set -euo pipefail`,
    '2026-12-12T11:00:00.0000000Z \u001b[36;1m  app="$(resolve app https://github.com/DFXswiss/app.git "$APP" yes)"\u001b[0m',
    '2026-12-12T11:00:00.0000000Z echo "Branch ${BRANCH}: app ${app}, API ${api}, wallet-api ${wallet_api}, front-api ${front_api}"',
    '2026-12-12T11:00:00.0000000Z env:',
    ...(noBranchEnv ? [] : [`2026-12-12T11:00:00.0000000Z   BRANCH: ${inputs.BRANCH ?? target}`]),
    ...['APP', 'WALLET_API', 'FRONT_API', 'BACKEND']
      .filter((k) => envLines || inputs[k])
      .map((k) => `2026-12-12T11:00:00.0000000Z   ${k}: ${inputs[k] ?? ''}`),
    '2026-12-12T11:00:00.0000000Z   KEY: ***',
    '2026-12-12T11:00:00.0000000Z   GH_TOKEN: ***',
    '2026-12-12T11:00:00.0000000Z ##[endgroup]',
    `2026-12-12T11:00:05.0000000Z Branch ${target}: app ${APP_SHA}, API ${API_SHA}, wallet-api ${WALLET_SHA}, front-api ${frontApi}\r`,
  ].join('\n');
}

const ALL = () => [releaseReview(), securityReview()];
// the expected state of the overall check run "release gate"
const SUCCESS = 'success';
const FAILURE = 'failure';
const PENDING = 'pending';
// often matched lines
const RELEASE_NONE = /^release: failure: no record of agent\.dfx\.swiss for a{40}$/m;
const SECURITY_NONE = /^security: failure: no record of agent\.dfx\.swiss for a{40}$/m;
const RELEASE_FAIL = /^release: failure: fail recorded for a{40}$/m;
const SECURITY_FAIL = /^security: failure: fail recorded for a{40}$/m;
const RELEASE_OTHER = /^release: failure: the record for a{40} is neither pass nor fail$/m;
const RELEASE_OK = /^release: success: pass recorded for a{40}$/m;
const SECURITY_OK = /^security: success: pass recorded for a{40}$/m;
const E2E_NOT_STARTED = new RegExp(`^e2e: pending: ${START_HINT.replace(/[.()]/g, '\\$&')}$`, 'm');
const e2ePassed = (id) => new RegExp(`^e2e: success: run ${id} of DFXswiss/app passed with front-api at a{40}$`, 'm');
const e2eRunning = (id, attempt = 1) => new RegExp(`^e2e: pending: running \\(attempt ${attempt}\\); run ${id} of DFXswiss/app$`, 'm');
const e2eFailed = (id, what) => new RegExp(`^e2e: failure: failed: ${what}; start a new run by hand; run ${id} of DFXswiss/app$`, 'm');
const runUrl = (id) => new RegExp(`^https://github\\.com/DFXswiss/app/actions/runs/${id}$`);

const CASES = [
  { name: 'all three items on the head pass', statuses: ALL(), runs: [run()], expect: SUCCESS, summary: [e2ePassed(9001), RELEASE_OK, SECURITY_OK, /^gate: success: every item passes on a{40}$/m], urls: { e2e: runUrl(9001), release: /actions\/runs\/777$/, gate: /actions\/runs\/777$/ } },
  // the two reviews: per item the newest commit status of its exact name on the
  // head that the platform's App itself created decides; only success passes,
  // and no record is a failure, never pending
  { name: 'no record at all fails both reviews', statuses: [], runs: [run()], expect: FAILURE, summary: [RELEASE_NONE, SECURITY_NONE, /^gate: failure: failed: release review, Cloudflare security review$/m] },
  { name: 'no release review fails', statuses: [securityReview()], runs: [run()], expect: FAILURE, summary: [RELEASE_NONE, SECURITY_OK, /^gate: failure: failed: release review$/m] },
  { name: 'no Cloudflare security review fails', statuses: [releaseReview()], runs: [run()], expect: FAILURE, summary: [RELEASE_OK, SECURITY_NONE, /^gate: failure: failed: Cloudflare security review$/m] },
  { name: 'a failed release review fails', statuses: [releaseReview({ state: 'failure' }), securityReview()], runs: [run()], expect: FAILURE, summary: [RELEASE_FAIL, SECURITY_OK] },
  { name: 'a failed Cloudflare security review fails', statuses: [releaseReview(), securityReview({ state: 'failure' })], runs: [run()], expect: FAILURE, summary: [RELEASE_OK, SECURITY_FAIL] },
  { name: 'two release reviews do not stand for a security review', statuses: [releaseReview(), releaseReview()], runs: [run()], expect: FAILURE, summary: [RELEASE_OK, SECURITY_NONE] },
  ...['pending', 'error', 'x%0A::error::EVIL-STATE'].map((state) => ({ name: `a record with the state ${state} fails`, statuses: [releaseReview({ state }), securityReview()], runs: [run()], expect: FAILURE, summary: [RELEASE_OTHER, SECURITY_OK], printedNot: /EVIL-STATE/ })),
  // the newest record decides, by time and then by id, not by the list order
  { name: 'a later failed review withdraws a pass', statuses: [...ALL(), releaseReview({ state: 'failure' })], runs: [run()], expect: FAILURE, summary: [RELEASE_FAIL, SECURITY_OK] },
  { name: 'a later passed review replaces a failed one', statuses: [releaseReview({ state: 'failure' }), ...ALL()], runs: [run()], expect: SUCCESS },
  { name: "the newest record decides in GitHub's list order too (newest first)", statuses: [releaseReview({ state: 'failure' }), ...ALL()].reverse(), runs: [run()], expect: SUCCESS },
  { name: 'of two records of the same second the one with the higher id decides', statuses: [releaseReview({ created: '2026-12-12T12:00:00Z' }), releaseReview({ state: 'failure', created: '2026-12-12T12:00:00Z' }), securityReview()].reverse(), runs: [run()], expect: FAILURE, summary: RELEASE_FAIL },
  { name: 'a newer failed record with a lower id than an older pass decides', statuses: [releaseReview({ state: 'failure', created: '2026-12-12T12:00:00Z' }), releaseReview({ created: '2026-12-12T11:00:00Z' }), securityReview()], runs: [run()], expect: FAILURE, summary: [RELEASE_FAIL, SECURITY_OK] },
  // the runner sees one page per status: every page is read
  { name: 'a record on a later page counts', statuses: [...Array.from({ length: 3 }, (_, i) => status('x', { context: `other ${i}` })), ...ALL()], runs: [run()], expect: SUCCESS },
  // only the platform's App counts: a status of anyone else neither passes nor blocks
  { name: 'a pass of a workflow token does not count', statuses: [releaseReview({ login: 'github-actions[bot]' }), securityReview()], runs: [run()], expect: FAILURE, summary: [RELEASE_NONE, SECURITY_OK] },
  { name: 'a pass of a person does not count', statuses: [releaseReview({ login: 'alice', type: 'User' }), securityReview()], runs: [run()], expect: FAILURE, summary: RELEASE_NONE },
  { name: 'a pass of another App does not count', statuses: [releaseReview({ login: 'other-app[bot]' }), securityReview()], runs: [run()], expect: FAILURE, summary: RELEASE_NONE },
  { name: "a pass of an account that is no Bot does not count under the App's name", statuses: [releaseReview({ type: 'User' }), securityReview()], runs: [run()], expect: FAILURE, summary: RELEASE_NONE },
  { name: 'a pass without a creator does not count', statuses: [releaseReview({ creator: null }), securityReview()], runs: [run()], expect: FAILURE, summary: RELEASE_NONE },
  { name: "a stranger's later fail does not block", statuses: [...ALL(), releaseReview({ login: 'mallory', type: 'User', state: 'failure' })], runs: [run()], expect: SUCCESS },
  { name: "a stranger's later pass does not replace a fail", statuses: [releaseReview({ state: 'failure' }), securityReview(), releaseReview({ login: 'mallory', type: 'User' })], runs: [run()], expect: FAILURE, summary: RELEASE_FAIL },
  // exactly the two names
  { name: 'a status of the gate item name is no record', statuses: [releaseReview({ context: 'release gate / release review' }), securityReview()], runs: [run()], expect: FAILURE, summary: RELEASE_NONE },
  { name: 'a record name in another case is no record', statuses: [releaseReview({ context: 'Release record / release review' }), securityReview()], runs: [run()], expect: FAILURE, summary: RELEASE_NONE },
  { name: 'a longer record name is no record', statuses: [releaseReview({ context: 'release record / release review 2' }), securityReview()], runs: [run()], expect: FAILURE, summary: RELEASE_NONE },
  // no text of a status reaches the log or a check run
  { name: 'the text of a status is never printed', statuses: [releaseReview({ description: 'x%0A::error::EVIL-TEXT' }), securityReview({ state: 'failure', description: 'EVIL-TEXT' })], runs: [run()], expect: FAILURE, summary: SECURITY_FAIL, printedNot: /EVIL-TEXT/ },
  { name: 'a failed read of the statuses fails closed', statuses: ALL(), runs: [run()], fake: 'statuses-down', stopped: true, exit: 1 },
  // the verdict run (the release pull request's own pull_request run): green
  // only on success, red on a failure, and while pending it cancels its own
  // run and fails if the cancel does not land in time
  { name: 'a passing verdict run passes its job and cancels nothing', event: 'pull_request', statuses: ALL(), runs: [run()], expect: SUCCESS },
  { name: 'a failing verdict run fails its job', event: 'pull_request', statuses: [releaseReview({ state: 'failure' }), securityReview()], runs: [run()], expect: FAILURE, exit: 1, stdout: /The release gate fails on a{40}: failed: release review/ },
  { name: 'a verdict run without the records is red and cancels nothing', event: 'pull_request', statuses: [], runs: [run()], expect: FAILURE, exit: 1, stdout: /The release gate fails on a{40}: failed: release review, Cloudflare security review/ },
  { name: 'a pending verdict run cancels its own run and fails when the cancel does not land', event: 'pull_request', statuses: ALL(), runs: [run({ status: 'in_progress', conclusion: null })], expect: PENDING, exit: 1, cancel: true, stdout: /The run was not cancelled within 0 seconds; pending is no success/ },
  { name: 'a pending verdict run whose cancel is refused fails', event: 'pull_request', fake: 'cancel-down', statuses: ALL(), runs: [], expect: PENDING, exit: 1, stdout: /The run could not cancel itself; pending is no success/ },
  { name: 'a pending verdict run without E2E cancels itself', event: 'pull_request', statuses: ALL(), runs: [], expect: PENDING, exit: 1, cancel: true },
  { name: 'a pending manual run ends green and cancels nothing', event: 'workflow_dispatch', statuses: ALL(), runs: [], expect: PENDING, summary: [RELEASE_OK, SECURITY_OK, /^gate: pending: waiting for: Full-stack E2E$/m] },
  { name: 'a failing manual run ends green', event: 'workflow_dispatch', statuses: [releaseReview({ state: 'failure' }), securityReview()], runs: [run()], expect: FAILURE },
  { name: 'an E2E run from staging of the app on the release stack counts', statuses: ALL(), runs: [run({ branch: 'staging' })], expect: SUCCESS },
  // the accepted E2E run tested the release stack: input branch staging, no
  // override but front-api = this head, every repository resolved on staging
  { name: 'an E2E run with branch main is no evidence', statuses: ALL(), runs: [run({ target: 'main' })], expect: PENDING, summary: [E2E_NOT_STARTED, /^gate: pending: waiting for: Full-stack E2E$/m] },
  { name: 'an E2E run whose resolved line is not on staging is no evidence', statuses: ALL(), runs: [run({ target: 'main', inputs: { BRANCH: 'staging' } })], expect: PENDING },
  { name: 'an E2E run with branch develop is no evidence', statuses: ALL(), runs: [run({ target: 'develop' })], expect: PENDING },
  { name: 'an E2E run whose BRANCH input differs from its resolved line is no evidence', statuses: ALL(), runs: [run({ inputs: { BRANCH: 'develop' } })], expect: PENDING },
  { name: 'an E2E run without the BRANCH env line is no evidence (fail closed)', statuses: ALL(), runs: [run({ noBranchEnv: true })], expect: PENDING },
  { name: 'an E2E run with front_api overridden to this head counts', statuses: ALL(), runs: [run({ inputs: { FRONT_API: HEAD } })], expect: SUCCESS },
  { name: 'an E2E run with front_api overridden to the branch name is no evidence', statuses: ALL(), runs: [run({ inputs: { FRONT_API: 'staging' } })], expect: PENDING },
  { name: 'an E2E run with front_api overridden to a pull request is no evidence', statuses: ALL(), runs: [run({ inputs: { FRONT_API: '70' } })], expect: PENDING },
  { name: 'an E2E run with an app override is no evidence', statuses: ALL(), runs: [run({ inputs: { APP: 'feature-x' } })], expect: PENDING },
  { name: 'an E2E run with a wallet-api override is no evidence', statuses: ALL(), runs: [run({ inputs: { WALLET_API: '150' } })], expect: PENDING },
  { name: 'an E2E run with an API override is no evidence', statuses: ALL(), runs: [run({ inputs: { BACKEND: 'develop' } })], expect: PENDING },
  { name: 'an E2E run whose log omits the empty overrides counts', statuses: ALL(), runs: [run({ envLines: false })], expect: SUCCESS },
  { name: 'a newer E2E run on another stack does not withdraw a release-stack success', statuses: ALL(), runs: [run({ id: 10 }), run({ id: 20, conclusion: 'failure', target: 'develop' })], expect: SUCCESS, summary: e2ePassed(10) },
  { name: 'a newer release-stack run with an override found first is skipped for an older clean one', statuses: ALL(), runs: [run({ id: 10 }), run({ id: 20, inputs: { APP: 'feature-x' } })], expect: SUCCESS, summary: e2ePassed(10) },
  // GitHub's job condition compares without case; on pull_request the step
  // fails every pull request that is not exactly the release pull request
  { name: 'a pull_request run of a head Staging (case variant) fails without a check run', event: 'pull_request', pr: prJson({ ref: 'Staging' }), statuses: ALL(), runs: [run()], expect: null, exit: 1, stdout: /Only the release pull request DFXswiss\/front-api:staging -> main runs this gate on pull_request \(names are case-sensitive\)/ },
  { name: 'a pull_request run of a base Main (case variant) fails, never green', event: 'pull_request', pr: prJson({ base: 'Main' }), statuses: ALL(), runs: [run()], expect: null, exit: 1 },
  { name: 'a pull_request run of a head repository in another case fails without a check run', event: 'pull_request', pr: prJson({ repo: 'dfxswiss/front-api' }), statuses: ALL(), runs: [run()], expect: null, exit: 1 },
  { name: 'a manual run on a base Main writes nothing and ends green', event: 'workflow_dispatch', pr: prJson({ base: 'Main' }), statuses: ALL(), runs: [run()], expect: null, stdout: /does not target main/ },
  // a pull_request run judges exactly the head of its event
  { name: 'a pull_request run whose event head is older than the pull request head judges nothing and fails', event: 'pull_request', prHead: OTHER, statuses: ALL(), runs: [run()], expect: null, exit: 1 },
  { name: 'a pull_request run of the current head judges it', event: 'pull_request', prHead: HEAD, statuses: ALL(), runs: [run()], expect: SUCCESS },
  { name: 'a manual run judges the current head whatever an event head would be', event: 'workflow_dispatch', prHead: OTHER, statuses: ALL(), runs: [run()], expect: SUCCESS },
  { name: 'the matching run is found among others', statuses: ALL(), runs: [run({ id: 1, frontApi: OTHER }), run({ id: 2 })], expect: SUCCESS, summary: e2ePassed(2) },
  // a failure wins over pending in the overall check run
  { name: 'a failed item and a pending item fail the gate', statuses: [releaseReview({ state: 'failure' }), securityReview()], runs: [], expect: FAILURE, summary: [E2E_NOT_STARTED, SECURITY_OK, /^gate: failure: failed: release review$/m] },
  // branch names and run conclusions are never printed as they are
  { name: 'a head branch name is never printed', pr: prJson({ ref: 'x%0A::error::EVIL-REF' }), statuses: ALL(), runs: [run()], expect: FAILURE, notRelease: true, printedNot: /EVIL-REF/ },
  { name: 'a run conclusion outside GitHub words is named unknown', statuses: ALL(), runs: [run({ conclusion: 'x%0A::error::EVIL-RUN' })], expect: FAILURE, summary: e2eFailed(9001, 'unknown'), printedNot: /EVIL-RUN/ },
  { name: 'a job conclusion outside GitHub words is named unknown', statuses: ALL(), runs: [run({ job: 'x%0A::error::EVIL-JOB' })], expect: FAILURE, summary: e2eFailed(9001, 'job unknown'), printedNot: /EVIL-JOB/ },
  // the heavy suite: none -> pending with the manual command (printed, never
  // run), queued or running -> pending, success with every job success ->
  // success, anything else -> failure
  { name: 'no E2E run is pending and names the manual start', statuses: ALL(), runs: [], expect: PENDING, summary: [E2E_NOT_STARTED, /^gate: pending: waiting for: Full-stack E2E$/m], urls: { e2e: /actions\/runs\/777$/ } },
  { name: 'an E2E run of another front-api commit is no evidence', statuses: ALL(), runs: [run({ frontApi: OTHER })], expect: PENDING },
  { name: 'a failed E2E run fails and links the run', statuses: ALL(), runs: [run({ conclusion: 'failure' })], expect: FAILURE, summary: [e2eFailed(9001, 'failure'), /^gate: failure: failed: Full-stack E2E$/m], urls: { e2e: runUrl(9001) } },
  { name: 'a successful E2E run with a skipped job fails', statuses: ALL(), runs: [run({ job: 'skipped' })], expect: FAILURE, summary: e2eFailed(9001, 'job skipped') },
  // the summary job of the deciding attempt must name exactly the release
  // stack: branch staging, the resolved commits and this head
  { name: 'a summary job that names another front-api commit is no evidence', statuses: ALL(), runs: [run({ summary: summaryName('staging', OTHER) })], expect: FAILURE, summary: e2eFailed(9001, 'no summary job of the release stack') },
  { name: 'a summary job that names another branch is no evidence', statuses: ALL(), runs: [run({ summary: summaryName('develop', HEAD) })], expect: FAILURE, summary: e2eFailed(9001, 'no summary job of the release stack') },
  { name: 'a summary job that names another app commit is no evidence', statuses: ALL(), runs: [run({ summary: summaryName('staging', HEAD).replace(`app ${APP_SHA}`, `app ${OTHER}`) })], expect: FAILURE, summary: e2eFailed(9001, 'no summary job of the release stack') },
  { name: 'a successful run without its summary job fails', statuses: ALL(), runs: [run({ summary: null })], expect: FAILURE, summary: e2eFailed(9001, 'no summary job of the release stack') },
  { name: 'a summary job with the API and wallet-api commits swapped is no evidence', statuses: ALL(), runs: [run({ summary: summaryName('staging', HEAD).replace(`api ${API_SHA}, wallet-api ${WALLET_SHA}`, `api ${WALLET_SHA}, wallet-api ${API_SHA}`) })], expect: FAILURE, summary: e2eFailed(9001, 'no summary job of the release stack') },
  { name: 'the bare name Full-stack E2E is no summary job', statuses: ALL(), runs: [run({ summary: 'Full-stack E2E' })], expect: FAILURE, summary: e2eFailed(9001, 'no summary job of the release stack') },
  { name: 'a successful E2E re-run counts though an earlier attempt failed', statuses: ALL(), runs: [run({ attempt: 2, earlier: [{ resolve: 'failure' }] })], expect: SUCCESS, summary: e2ePassed(9001) },
  // the newest run for the head decides (listed oldest first here;
  // the gate sorts by time): a later failure withdraws a success
  { name: 'a newer failed E2E run withdraws an older success', statuses: ALL(), runs: [run({ id: 10 }), run({ id: 20, conclusion: 'failure' })], expect: FAILURE, summary: e2eFailed(20, 'failure') },
  { name: 'a newer successful E2E run replaces an older failure', statuses: ALL(), runs: [run({ id: 10, conclusion: 'failure' }), run({ id: 20 })], expect: SUCCESS, summary: e2ePassed(20) },
  { name: 'a newer cancelled E2E run withdraws an older success', statuses: ALL(), runs: [run({ id: 10 }), run({ id: 20, conclusion: 'cancelled' })], expect: FAILURE, summary: e2eFailed(20, 'cancelled') },
  // runs of every status count: a newer run of the release stack that is not
  // completed makes the item pending until it ends
  { name: 'a newer release-stack run in progress makes the item pending', statuses: ALL(), runs: [run({ id: 10 }), run({ id: 20, status: 'in_progress', conclusion: null })], expect: PENDING, summary: e2eRunning(20), urls: { e2e: runUrl(20) } },
  { name: 'a newer queued run that resolved no heads yet makes the item pending', statuses: ALL(), runs: [run({ id: 10 }), run({ id: 20, status: 'queued', conclusion: null, resolve: null })], expect: PENDING, summary: e2eRunning(20) },
  { name: 'a newer run in progress on another stack does not withdraw a success', statuses: ALL(), runs: [run({ id: 10 }), run({ id: 20, status: 'in_progress', conclusion: null, target: 'develop' })], expect: SUCCESS, summary: e2ePassed(10) },
  { name: 'a re-run in progress of the newest success makes the item pending', statuses: ALL(), runs: [run({ id: 5 }), run({ id: 10, status: 'in_progress', conclusion: null, attempt: 2, resolve: null, earlier: [{}] })], expect: PENDING, summary: e2eRunning(10, 2) },
  { name: 'a re-run of an older run that starts later is the newest run', statuses: ALL(), runs: [run({ id: 10, conclusion: 'failure', attempt: 2, started: 1, earlier: [{}] }), run({ id: 20 })], expect: FAILURE, summary: e2eFailed(10, 'failure') },
  { name: 'a re-run cancelled before Resolve heads still withdraws an older success', statuses: ALL(), runs: [run({ id: 10 }), run({ id: 20, conclusion: 'cancelled', attempt: 3, resolve: 'cancelled', earlier: [{ resolve: 'failure' }, {}] })], expect: FAILURE, summary: e2eFailed(20, 'cancelled') },
  { name: "a run's newest attempt decides its stack, not an earlier one", statuses: ALL(), runs: [run({ id: 10 }), run({ id: 20, conclusion: 'failure', attempt: 2, target: 'develop', earlier: [{}] })], expect: SUCCESS, summary: e2ePassed(10) },
  { name: 'a newer completed run that never resolved its heads tested nothing', statuses: ALL(), runs: [run({ id: 10 }), run({ id: 20, conclusion: 'failure', resolve: 'failure' })], expect: SUCCESS, summary: e2ePassed(10) },
  { name: 'a newer completed run with an unresolved re-run and no earlier release stack is no evidence', statuses: ALL(), runs: [run({ id: 10 }), run({ id: 20, conclusion: 'cancelled', attempt: 2, resolve: 'cancelled', earlier: [{ target: 'develop' }] })], expect: SUCCESS, summary: e2ePassed(10) },
  { name: 'a run in progress alone is pending, never a pass', statuses: ALL(), runs: [run({ status: 'in_progress', conclusion: null })], expect: PENDING, summary: e2eRunning(9001) },
  { name: 'a newer failed E2E run of another front-api commit does not matter', statuses: ALL(), runs: [run({ id: 10 }), run({ id: 20, conclusion: 'failure', frontApi: OTHER })], expect: SUCCESS },
  { name: 'an E2E run from a feature branch of the app is no evidence', statuses: ALL(), runs: [run({ branch: 'feature-x' })], expect: PENDING },
  { name: 'an E2E run of a fork is no evidence', statuses: ALL(), runs: [run({ repo: 'someone/app' })], expect: PENDING },
  // only a run started by hand (workflow_dispatch) counts, never a pull_request
  // run, whatever the list query asked for
  { name: 'an E2E run of a pull_request event is no evidence', statuses: ALL(), runs: [run({ event: 'pull_request' })], expect: PENDING },
  { name: 'an E2E run of a push event is no evidence', statuses: ALL(), runs: [run({ event: 'push' })], expect: PENDING },
  { name: 'a newer pull_request run does not stand for or withdraw a dispatched one', statuses: ALL(), runs: [run({ id: 10 }), run({ id: 20, event: 'pull_request', conclusion: 'failure' })], expect: SUCCESS, summary: e2ePassed(10) },
  // the run's commit must be on the branch its head_branch names: a run
  // started with --ref refs/tags/staging reports "staging" there too
  { name: 'a run of a tag named staging (its commit not on the branch staging) is no evidence', statuses: ALL(), runs: [run({ branch: 'staging', sha: 'f'.repeat(40), compare: 'diverged' })], expect: PENDING, summary: E2E_NOT_STARTED },
  { name: 'a run whose commit is not on the branch (behind) is no evidence', statuses: ALL(), runs: [run({ compare: 'behind' })], expect: PENDING },
  { name: 'a run whose branch compare fails is no evidence (not an error)', statuses: ALL(), runs: [run({ compare: null })], expect: PENDING, summary: E2E_NOT_STARTED },
  { name: 'a run whose commit is older on its branch (ahead) counts', statuses: ALL(), runs: [run({ compare: 'ahead' })], expect: SUCCESS },
  { name: 'a run without a commit SHA is no evidence', statuses: ALL(), runs: [run({ sha: 'not-a-sha' })], expect: PENDING },
  { name: 'a newer forged tag run neither stands for nor withdraws a branch run', statuses: ALL(), runs: [run({ id: 10 }), run({ id: 20, branch: 'staging', compare: 'diverged', conclusion: 'failure' })], expect: SUCCESS, summary: e2ePassed(10) },
  { name: 'a completed E2E run whose Resolve heads did not succeed is no evidence', statuses: ALL(), runs: [run({ resolve: 'failure' })], expect: PENDING },
  // an evaluation that stops posts the overall check run as failure
  { name: 'a failed read of the E2E runs fails closed', statuses: ALL(), runs: [run()], fake: 'runs-down', stopped: true, exit: 1 },
  { name: 'a failed read of the E2E log fails closed', statuses: ALL(), runs: [run()], fake: 'log-down', stopped: true, exit: 1 },
  // the pull request
  { name: 'a head other than staging fails the gate', pr: prJson({ ref: 'feature-x' }), statuses: ALL(), runs: [run()], expect: FAILURE, notRelease: true, summary: /^gate: failure: the head is not DFXswiss\/front-api:staging; only the release pull request staging -> main can pass$/m, printedNot: /feature-x/ },
  { name: 'a head Staging (case variant) fails the gate', pr: prJson({ ref: 'Staging' }), statuses: ALL(), runs: [run()], expect: FAILURE, notRelease: true },
  { name: 'a fork head staging fails the gate', pr: prJson({ repo: 'someone/front-api' }), statuses: ALL(), runs: [run()], expect: FAILURE, notRelease: true },
  { name: 'a pull request into develop gets no check run', pr: prJson({ base: 'develop', ref: 'feature-x' }), statuses: ALL(), runs: [run()], expect: null, stdout: /does not target main/ },
  { name: 'a release pull request into staging gets no check run', pr: prJson({ base: 'staging', ref: 'develop' }), statuses: ALL(), runs: [run()], expect: null },
  { name: 'a closed pull request gets no check run', pr: prJson({ state: 'closed' }), statuses: ALL(), runs: [run()], expect: null },
  // a pull_request run never ends green without judging
  { name: 'a pull_request run of a closed pull request fails without a check run', event: 'pull_request', pr: prJson({ state: 'closed' }), statuses: ALL(), runs: [run()], expect: null, exit: 1, stdout: /is not open; this pull_request run judges nothing and fails/ },
  // a check run is posted only when its state or text differs from the newest
  // check run of that name (every case also runs a second time against its own
  // posts and must post nothing then); a check run in progress is pending
  { name: 'a changed overall text is posted again alone', statuses: [releaseReview({ state: 'failure' }), securityReview()], runs: [run()], expect: FAILURE, alter: (l) => { l.gate.summary = 'failed: Cloudflare security review'; }, reposted: ['gate'] },
  { name: 'a changed overall conclusion is posted again alone', statuses: ALL(), runs: [run()], expect: SUCCESS, alter: (l) => { l.gate.conclusion = 'failure'; }, reposted: ['gate'] },
  { name: 'an overall check run in progress is followed by the verdict', statuses: ALL(), runs: [run()], expect: SUCCESS, alter: (l) => { l.gate = { status: 'in_progress', conclusion: null, summary: l.gate.summary }; }, reposted: ['gate'] },
  { name: 'a completed check run with the pending text is followed by the pending one', statuses: ALL(), runs: [], expect: PENDING, alter: (l) => { l.e2e = { status: 'completed', conclusion: 'neutral', summary: l.e2e.summary, details_url: l.e2e.details_url }; }, reposted: ['e2e'] },
  // an item that links a run of its own compares the link too: it never keeps
  // the link of a run that no longer decides; the gate's own run is not compared
  { name: 'a running item that links another run is posted again with the deciding run', statuses: ALL(), runs: [run({ status: 'in_progress', conclusion: null })], expect: PENDING, alter: (l) => { l.e2e.details_url = 'https://github.com/DFXswiss/app/actions/runs/1234'; }, reposted: ['e2e'] },
  { name: 'a failed item that links another run is posted again with the deciding run', statuses: ALL(), runs: [run({ conclusion: 'failure' })], expect: FAILURE, alter: (l) => { l.e2e.details_url = 'https://github.com/DFXswiss/app/actions/runs/1234'; }, reposted: ['e2e'] },
  { name: "check runs that link the gate's own run do not compare the link", statuses: ALL(), runs: [], expect: PENDING, alter: (l) => { for (const k of ['e2e', 'release', 'security', 'gate']) l[k].details_url = 'https://github.com/DFXswiss/front-api/actions/runs/1'; }, reposted: [] },
  { name: 'an item check run that was never posted is posted alone', statuses: ALL(), runs: [run()], expect: SUCCESS, alter: (l) => { delete l.security; }, reposted: ['security'] },
  { name: 'an unchanged pending verdict run still cancels itself', event: 'pull_request', statuses: ALL(), runs: [], expect: PENDING, exit: 1, cancel: true },
  { name: 'a failed read of the newest check run posts the verdict', statuses: ALL(), fake: 'latest-down', runs: [run()], expect: SUCCESS, reposted: ['e2e', 'release', 'security', 'gate'] },
  { name: 'a pull request number that is no number fails without a check run', prNumber: '5;x', statuses: ALL(), runs: [run()], expect: null, exit: 1 },
  // one canonical form: "070" would build another queue name than "70"
  { name: 'a pull request number with a leading zero (070) fails without a check run', prNumber: '070', statuses: ALL(), runs: [run()], expect: null, exit: 1, stdout: /The input is not a pull request number/ },
  { name: 'the pull request number 0 fails without a check run', prNumber: '0', statuses: ALL(), runs: [run()], expect: null, exit: 1 },
  { name: 'a head that is no SHA fails without a check run', pr: prJson({ sha: 'nope' }), statuses: ALL(), runs: [run()], expect: null, exit: 1 },
];

// The fake gh: answers the API reads from files, records the check-run writes
// and the cancel of the run; anything else (gh workflow run, gh run rerun, an
// unknown path or method) is recorded as unexpected and fails the call.
const FAKE_GH = `#!/usr/bin/env bash
set -euo pipefail
[ "$1" = api ] || { echo "gh $*" >>"$FAKE_DIR/unexpected.log"; echo "unexpected gh $*" >&2; exit 2; }
shift
method=GET jq_expr="" paginate="" path="" fields=()
while [ $# -gt 0 ]; do
  case "$1" in
    -X | --method) method=$2; shift 2 ;;
    --jq | -q) jq_expr=$2; shift 2 ;;
    --paginate) paginate=1; shift ;;
    -f | -F) fields+=("$2"); shift 2 ;;
    -*) echo "flag $1" >>"$FAKE_DIR/unexpected.log"; echo "unexpected flag $1" >&2; exit 2 ;;
    *) path=$1; shift ;;
  esac
done
out() { if [ -n "$jq_expr" ]; then jq -r "$jq_expr" "$1"; else cat "$1"; fi; }
case "$method:$path" in
  # every posted check run, one JSON object of its fields per line
  POST:repos/DFXswiss/front-api/check-runs)
    for f in "\${fields[@]}"; do printf '%s\\n' "$f"; done | jq -R 'capture("^(?<k>[^=]+)=(?<v>.*)$")' | jq -sc 'map({(.k): .v}) | add' >>"$FAKE_DIR/posts.log"
    echo '{"id":4242}' ;;
  # the cancel of the verdict run itself
  POST:repos/DFXswiss/front-api/actions/runs/*/cancel)
    [ "\${FAKE_MODE:-}" != cancel-down ] || { echo 'gh: Forbidden (HTTP 403)' >&2; exit 1; }
    printf '%s %s\\n' "$method" "$path" >>"$FAKE_DIR/cancel.log"
    echo '{}' ;;
  # the newest check run of a name on the head (latest-<encoded name>.json)
  GET:"repos/DFXswiss/front-api/commits/$FAKE_HEAD/check-runs?check_name="*"&filter=latest")
    [ "\${FAKE_MODE:-}" != latest-down ] || { echo 'gh: Server Error (HTTP 500)' >&2; exit 1; }
    q=\${path#*check_name=}
    q=\${q%&filter=latest}
    if [ -f "$FAKE_DIR/latest-$q.json" ]; then out "$FAKE_DIR/latest-$q.json"; else echo '{"check_runs":[]}' >"$FAKE_DIR/latest-none.json"; out "$FAKE_DIR/latest-none.json"; fi ;;
  GET:repos/DFXswiss/front-api/pulls/5) out "$FAKE_DIR/pr.json" ;;
  # the commit statuses of exactly the head
  GET:"repos/DFXswiss/front-api/commits/$FAKE_HEAD/statuses?per_page=100")
    [ "\${FAKE_MODE:-}" != statuses-down ] || { echo 'gh: Server Error (HTTP 500)' >&2; exit 1; }
    [ -n "$paginate" ] || exit 3
    cat "$FAKE_DIR/statuses.json" ;;
  GET:repos/DFXswiss/front-api/commits/$FAKE_HEAD) echo '{"commit":{"committer":{"date":"2026-12-12T09:00:00Z"}}}' >"$FAKE_DIR/commit.json"; out "$FAKE_DIR/commit.json" ;;
  GET:"repos/DFXswiss/app/actions/workflows/full-stack-e2e.yml/runs?event=workflow_dispatch&created=%3E%3D2026-12-12T09:00:00Z&per_page=100")
    [ "\${FAKE_MODE:-}" != runs-down ] || { echo 'gh: Server Error (HTTP 500)' >&2; exit 1; }
    out "$FAKE_DIR/runs.json" ;;
  GET:repos/DFXswiss/app/actions/runs/*"/jobs?filter=all&per_page=100")
    id=\${path#repos/DFXswiss/app/actions/runs/}
    id=\${id%%/jobs*}
    out "$FAKE_DIR/jobs-$id.json" ;;
  # the compare of a run's commit with refs/heads/<branch>: compare-<sha>-<branch>.json, else HTTP 404
  GET:repos/DFXswiss/app/compare/*...refs/heads/*)
    spec=\${path#repos/DFXswiss/app/compare/}
    sha=\${spec%%...*}
    branch=\${spec#*...refs/heads/}
    [ -f "$FAKE_DIR/compare-$sha-$branch.json" ] || { echo 'gh: Not Found (HTTP 404)' >&2; exit 1; }
    out "$FAKE_DIR/compare-$sha-$branch.json" ;;
  GET:repos/DFXswiss/app/actions/jobs/*/logs)
    [ "\${FAKE_MODE:-}" != log-down ] || { echo 'gh: Server Error (HTTP 500)' >&2; exit 1; }
    id=\${path#repos/DFXswiss/app/actions/jobs/}
    id=\${id%/logs}
    cat "$FAKE_DIR/log-$id.txt" ;;
  *) echo "$method $path" >>"$FAKE_DIR/unexpected.log"; echo "unexpected gh api $method $path" >&2; exit 2 ;;
esac
`;

// The step of the job that runs for the event: the verdict job on
// pull_request, the gate job otherwise.
function gateStep(workflowText, event) {
  const workflow = YAML.parse(workflowText);
  const job = workflow.jobs[event === 'pull_request' ? 'release-verdict' : 'release-gate'];
  const step = job.steps[0];
  return { script: String(step.run), env: step.env };
}

// One run of a case's step in a fresh fake; latest: the newest check run per
// key, as the second run of a case sees them.
function runOnce(workflowText, c, latest) {
  const event = c.event ?? 'workflow_dispatch';
  const { script, env } = gateStep(workflowText, event);
  const fake = fs.mkdtempSync(path.join(os.tmpdir(), 'release-gate-'));
  fs.mkdirSync(path.join(fake, 'bin'));
  fs.writeFileSync(path.join(fake, 'bin', 'gh'), FAKE_GH, { mode: 0o755 });
  fs.writeFileSync(path.join(fake, 'pr.json'), JSON.stringify(c.pr ?? prJson()));
  // the paginated answer comes as one array per page
  fs.writeFileSync(path.join(fake, 'statuses.json'), c.statuses.map((x) => JSON.stringify([x])).join('\n'));
  for (const [key, l] of Object.entries(latest ?? {})) {
    const file = path.join(fake, `latest-${encodeURIComponent(NAME_OF[key])}.json`);
    fs.writeFileSync(file, JSON.stringify({ check_runs: [{ id: 1, status: l.status, conclusion: l.conclusion ?? null, details_url: l.details_url, output: { summary: l.summary } }] }));
  }
  // the list holds runs of every status and conclusion, in the order a case
  // gives
  fs.writeFileSync(path.join(fake, 'runs.json'), JSON.stringify({ workflow_runs: c.runs.map((r) => r.run) }));
  for (const r of c.runs) {
    fs.writeFileSync(path.join(fake, `jobs-${r.run.id}.json`), JSON.stringify({ jobs: r.jobs }));
    fs.writeFileSync(path.join(fake, `log-${r.run.id * 10}.txt`), r.log);
    for (const [jobId, text] of Object.entries(r.logs)) fs.writeFileSync(path.join(fake, `log-${jobId}.txt`), text);
    if (r.compare !== null) fs.writeFileSync(path.join(fake, `compare-${r.run.head_sha}-${r.run.head_branch}.json`), JSON.stringify({ status: r.compare }));
  }
  const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], {
    encoding: 'utf8',
    env: {
      PATH: `${path.join(fake, 'bin')}:${process.env.PATH}`,
      FAKE_DIR: fake,
      FAKE_HEAD: HEAD,
      FAKE_MODE: c.fake ?? '',
      GH_TOKEN: 'x',
      REPO,
      PR: c.prNumber ?? '5',
      EVENT_NAME: event,
      // the head of a pull_request event (empty for other events, as on GitHub)
      PR_HEAD: c.prHead ?? (event === 'pull_request' ? HEAD : ''),
      RUN_ID,
      RUN_URL,
      E2E_REPO: env.E2E_REPO,
      E2E_WORKFLOW: env.E2E_WORKFLOW,
      // the verdict run waits 300 seconds for its cancel on GitHub; here none
      CANCEL_WAIT: '0',
    },
  });
  const read = (f) => (fs.existsSync(path.join(fake, f)) ? fs.readFileSync(path.join(fake, f), 'utf8').trim() : '');
  const out = {
    result,
    posts: read('posts.log').split('\n').filter(Boolean).map((l) => JSON.parse(l)),
    postsText: read('posts.log'),
    cancel: read('cancel.log'),
    unexpected: read('unexpected.log'),
  };
  fs.rmSync(fake, { recursive: true, force: true });
  return out;
}

const stateOf = (p) => (p.status === 'completed' ? p.conclusion : p.status === 'in_progress' ? 'pending' : `?${p.status}`);

function checkRun(c, r, failures, label) {
  const name = `${c.name}${label}`;
  const { result } = r;
  const exit = c.exit ?? 0;
  const why = `(exit ${result.status}; ${result.stderr.trim().split('\n').slice(-2).join(' | ')})`;
  if (result.status !== exit) failures.push(`${name}: exit ${result.status}, expected ${exit} ${why}`);
  if (c.stdout && !c.stdout.test(result.stdout)) failures.push(`${name}: output lacks ${c.stdout}`);
  // untrusted text must never reach the log or a check run
  if (c.printedNot && c.printedNot.test(`${result.stdout}\n${result.stderr}\n${r.postsText}`)) failures.push(`${name}: printed untrusted text matching ${c.printedNot}`);
  // the gate starts nothing and calls nothing but its reads and writes
  if (r.unexpected) failures.push(`${name}: unexpected gh call (${r.unexpected})`);
  // only a pending verdict run cancels, and only its own run
  const wantCancel = c.cancel ? `POST repos/${REPO}/actions/runs/${RUN_ID}/cancel` : '';
  if (r.cancel !== wantCancel) failures.push(`${name}: cancel '${r.cancel}', expected '${wantCancel}'`);
}

function checkPosts(c, posts, failures) {
  // every check run: the gate's names, exactly the head, a fixed text of at
  // most 140 printable ASCII characters, a link, pending as a check run in
  // progress without conclusion, every other state completed
  for (const p of posts) {
    if (!(p.name in KEY_OF) || p.head_sha !== HEAD) failures.push(`${c.name}: posted ${p.name} on ${p.head_sha}`);
    if (!/^[ -~]{0,140}$/.test(p['output[summary]'] ?? '')) failures.push(`${c.name}: ${p.name}: text not printable ASCII of at most 140 characters (${p['output[summary]']})`);
    if (!/^https:\/\/github\.com\//.test(p.details_url ?? '')) failures.push(`${c.name}: ${p.name}: no link (${p.details_url})`);
    if (!p['output[title]']) failures.push(`${c.name}: ${p.name}: no title`);
    const okShape = (p.status === 'in_progress' && p.conclusion === undefined) || (p.status === 'completed' && (p.conclusion === 'success' || p.conclusion === 'failure'));
    if (!okShape) failures.push(`${c.name}: ${p.name}: status ${p.status} with conclusion ${p.conclusion}`);
  }
}

// cases: the cases to run (default all); stopAtFirst: return at the first
// failing case.
function runCases(workflowText, { cases = CASES, stopAtFirst = false } = {}) {
  const failures = [];
  for (const c of cases) {
    if (stopAtFirst && failures.length > 0) break;
    const first = runOnce(workflowText, c);
    checkRun(c, first, failures, '');
    const { posts } = first;
    checkPosts(c, posts, failures);
    if (c.expect === null) {
      if (posts.length > 0) failures.push(`${c.name}: posted ${posts.length} check run(s), expected none (${JSON.stringify(posts[0])})`);
      continue;
    }
    if (c.stopped) {
      // an evaluation that stopped: only the overall check run, as failure
      const [p] = posts;
      if (posts.length !== 1 || p.name !== 'release gate' || stateOf(p) !== 'failure' || !/^the evaluation stopped \(exit \d+\); run the workflow release gate by hand$/.test(p['output[summary]'])) {
        failures.push(`${c.name}: expected exactly the overall check run as failure "the evaluation stopped", got ${JSON.stringify(posts)}`);
      }
      continue;
    }
    // the four check runs, the items first and the overall check run last
    const order = posts.map((p) => KEY_OF[p.name] ?? p.name).join(',');
    if (order !== 'e2e,release,security,gate') {
      failures.push(`${c.name}: posted ${order || 'nothing'}, expected e2e,release,security,gate (${first.result.stderr.trim().split('\n').slice(-1)})`);
      continue;
    }
    const state = Object.fromEntries(posts.map((p) => [KEY_OF[p.name], stateOf(p)]));
    if (state.gate !== c.expect) failures.push(`${c.name}: release gate ${state.gate}, expected ${c.expect} (${posts.map((p) => `${KEY_OF[p.name]}=${stateOf(p)} ${p['output[summary]']}`).join(' | ')})`);
    // the overall state follows from the items: success only when every item
    // is success, failure when any fails (or the head is not the release head),
    // pending otherwise
    const items = [state.e2e, state.release, state.security];
    const derived = c.notRelease || items.includes('failure') ? 'failure' : items.includes('pending') ? 'pending' : 'success';
    if (state.gate !== derived) failures.push(`${c.name}: release gate ${state.gate}, but its items give ${derived}`);
    const lines = posts.map((p) => `${KEY_OF[p.name]}: ${stateOf(p)}: ${p['output[summary]']}`).join('\n');
    for (const re of [c.summary ?? []].flat()) {
      if (!re.test(lines)) failures.push(`${c.name}: check runs lack ${re}:\n${lines}`);
    }
    for (const [key, re] of Object.entries(c.urls ?? {})) {
      const p = posts.find((x) => KEY_OF[x.name] === key);
      if (!re.test(p?.details_url ?? '')) failures.push(`${c.name}: ${key} links ${p?.details_url}, expected ${re}`);
    }
    // the second run sees these check runs as the newest ones (changed by
    // alter where a case says) and posts only what differs
    const latest = Object.fromEntries(posts.map((p) => [KEY_OF[p.name], { status: p.status, conclusion: p.conclusion ?? null, summary: p['output[summary]'], details_url: p.details_url }]));
    if (c.alter) c.alter(latest);
    const second = runOnce(workflowText, c, latest);
    checkRun(c, second, failures, ' (second run)');
    checkPosts(c, second.posts, failures);
    const again = second.posts.map((p) => KEY_OF[p.name] ?? p.name).join(',');
    const wantAgain = (c.reposted ?? []).join(',');
    if (again !== wantAgain) failures.push(`${c.name}: the second run posted '${again}', expected '${wantAgain}'`);
  }
  return failures;
}

// Static: the verdict run waits 300 seconds for its cancel by default (the
// cases set CANCEL_WAIT 0), and its job may run that long.
function staticProblems(workflowText) {
  const problems = [];
  const workflow = YAML.parse(workflowText);
  const script = String(workflow.jobs['release-verdict']?.steps?.[0]?.run ?? '');
  if (!script.includes('cancel_wait="${CANCEL_WAIT:-300}"')) problems.push('the verdict run must wait 300 seconds for its cancel by default');
  if ('CANCEL_WAIT' in (workflow.jobs['release-verdict']?.steps?.[0]?.env ?? {})) problems.push('the verdict step must not set CANCEL_WAIT');
  if (!(Number(workflow.jobs['release-verdict']?.['timeout-minutes']) * 60 > 300)) problems.push('the verdict job must be allowed to run longer than 300 seconds');
  // the cut of a text: no text of the gate is that long today, so no case shows it
  if (!script.includes('text=${text:0:140}')) problems.push('a text must be cut to 140 characters');
  // both jobs run the same script
  if (script !== String(workflow.jobs['release-gate']?.steps?.[0]?.run ?? '')) problems.push('the gate job and the verdict job must run the same script');
  return problems;
}

// Each condition of the gate removed or weakened alone must make a case fail.
const MUTATIONS = [
  { id: 'no-head-ref-check', from: 'if [ "$head_ref" != "staging" ] || [ "$head_repo" != "$REPO" ]; then\n            release_pr=""', to: 'if [ "$head_repo" != "$REPO" ]; then\n            release_pr=""' },
  { id: 'no-head-repo-check', from: 'if [ "$head_ref" != "staging" ] || [ "$head_repo" != "$REPO" ]; then\n            release_pr=""', to: 'if [ "$head_ref" != "staging" ]; then\n            release_pr=""' },
  { id: 'overall-not-release-ignored', from: 'if [ -z "$release_pr" ]; then', to: 'if false; then' },
  // the items and the overall check run
  { id: 'overall-failures-ignored', from: 'elif [ "${#failed[@]}" -gt 0 ]; then', to: 'elif false; then' },
  { id: 'overall-pending-ignored', from: 'elif [ "${#waiting[@]}" -gt 0 ]; then', to: 'elif false; then' },
  { id: 'overall-without-e2e', from: 'for name in "$E2E_ITEM" "$RELEASE_ITEM" "$SECURITY_ITEM"; do\n            case', to: 'for name in "$RELEASE_ITEM" "$SECURITY_ITEM"; do\n            case' },
  { id: 'overall-without-release-review', from: 'for name in "$E2E_ITEM" "$RELEASE_ITEM" "$SECURITY_ITEM"; do\n            case', to: 'for name in "$E2E_ITEM" "$SECURITY_ITEM"; do\n            case' },
  { id: 'overall-without-security-review', from: 'for name in "$E2E_ITEM" "$RELEASE_ITEM" "$SECURITY_ITEM"; do\n            case', to: 'for name in "$E2E_ITEM" "$RELEASE_ITEM"; do\n            case' },
  { id: 'items-not-posted', from: 'post "${GATE} / ${name}"', to: 'true "${GATE} / ${name}"' },
  { id: 'item-link-ignored', from: 'item_url[$1]=${4:-$RUN_URL}', to: 'item_url[$1]=$RUN_URL' },
  { id: 'record-none-as-success', from: 'none) item "$name" failure', to: 'none) item "$name" success' },
  { id: 'record-none-as-pending', from: 'none) item "$name" failure', to: 'none) item "$name" pending' },
  { id: 'record-fail-as-success', from: 'failure) item "$name" failure', to: 'failure) item "$name" success' },
  { id: 'record-other-state-as-success', from: '*) item "$name" failure', to: '*) item "$name" success' },
  // which status is a record: exactly the name, exactly the platform's App
  { id: 'record-any-name', from: '.context == $c and ', to: '' },
  { id: 'record-name-prefix', from: '.context == $c and ', to: '(.context | startswith($c)) and ' },
  { id: 'record-name-case-insensitive', from: '.context == $c and ', to: '(.context | ascii_downcase) == ($c | ascii_downcase) and ' },
  { id: 'record-any-creator', from: ' and .creator.login == $l', to: '' },
  { id: 'record-any-account-type', from: ' and .creator.type == "Bot"', to: '' },
  // the newest record, of every page
  { id: 'record-first-decides', from: '| last | .state', to: '| first | .state' },
  { id: 'record-list-order', from: '| sort_by(.created_at, .id) | last', to: '| last' },
  { id: 'record-id-ignored', from: 'sort_by(.created_at, .id) | last', to: 'sort_by(.created_at) | last' },
  { id: 'record-id-decides', from: 'sort_by(.created_at, .id) | last', to: 'sort_by(.id) | last' },
  { id: 'record-first-page-only', from: "jq -s 'add // []' >\"$workdir/statuses.json\"", to: "jq -s '.[0] // []' >\"$workdir/statuses.json\"" },
  { id: 'record-read-failure-ignored', from: '>"$workdir/statuses.json"', to: '>"$workdir/statuses.json" || true' },
  { id: 'e2e-none-success', from: 'item "$E2E_ITEM" pending "$e2e_start_hint"', to: 'item "$E2E_ITEM" success "$e2e_start_hint"' },
  { id: 'e2e-running-success', from: 'item "$E2E_ITEM" pending "running', to: 'item "$E2E_ITEM" success "running' },
  { id: 'e2e-failure-pending', from: 'item "$E2E_ITEM" failure "failed: ${e2e_conclusion}', to: 'item "$E2E_ITEM" pending "failed: ${e2e_conclusion}' },
  { id: 'e2e-jobs-unchecked', from: 'if [ "$job_state" != "success" ]; then', to: 'if false; then' },
  { id: 'e2e-summary-unchecked', from: 'elif [ "$summary_ok" != "true" ]; then', to: 'elif false; then' },
  { id: 'e2e-summary-prefix-only', from: '.name == $n and', to: '(.name | startswith("Full-stack E2E (")) and' },
  { id: 'start-hint-default-branch', from: ' --ref staging -f branch=staging"', to: ' --ref staging"' },
  { id: 'e2e-summary-shas-swapped', from: 'app \\1, api \\2, wallet-api \\3/p', to: 'app \\1, api \\3, wallet-api \\2/p' },
  { id: 'e2e-summary-branch-unpinned', from:'summary_job="Full-stack E2E (branch staging, ', to: 'summary_job="Full-stack E2E (branch develop, ' },
  { id: 'e2e-jobs-of-every-attempt', from: "'[.jobs[] | select(.run_attempt == $a)] | if length == 0", to: "'[.jobs[]] | if length == 0" },
  { id: 'e2e-conclusion-unvalidated', from: '[[ "$e2e_conclusion" =~ ^[a-z_-]{1,20}$ ]] || e2e_conclusion=unknown', to: 'true' },
  { id: 'e2e-job-state-unvalidated', from: '[[ "$job_state" =~ ^[a-z_-]{1,20}$ ]] || job_state=unknown', to: 'true' },
  // the accepted E2E run tested the release stack
  { id: 'e2e-any-branch-line', from: 'grep -Eq "Branch staging: app', to: 'grep -Eq "Branch (develop|staging|main): app' },
  { id: 'e2e-branch-env-unchecked', from: "            grep -Eq '^[^ ]+ +BRANCH: staging$' \"$1\" || return 1\n", to: '' },
  { id: 'e2e-overrides-unchecked', from: "if grep -Eq '^[^ ]+ +(APP|WALLET_API|BACKEND):[ ]*[^ ]' \"$1\"; then", to: 'if false; then' },
  { id: 'e2e-api-override-unchecked', from: '(APP|WALLET_API|BACKEND)', to: '(APP|WALLET_API)' },
  { id: 'e2e-wallet-override-unchecked', from: '(APP|WALLET_API|BACKEND)', to: '(APP|BACKEND)' },
  { id: 'e2e-front-api-input-any', from: '[ -z "$front_api_input" ] || [ "$front_api_input" = "$head_sha" ] || return 1', to: 'true' },
  // on pull_request only the exact release pull request, case-sensitively
  { id: 'pr-release-check-removed', from: 'if [ "$base_ref" != "main" ] || [ "$head_ref" != "staging" ] || [ "$head_repo" != "$REPO" ]; then', to: 'if false; then' },
  { id: 'pr-release-check-case-insensitive', from: 'if [ "$base_ref" != "main" ] || [ "$head_ref" != "staging" ] || [ "$head_repo" != "$REPO" ]; then', to: 'if [ "${base_ref,,}" != "main" ] || [ "${head_ref,,}" != "staging" ] || [ "${head_repo,,}" != "${REPO,,}" ]; then' },
  { id: 'pr-release-check-any-head', from: 'if [ "$base_ref" != "main" ] || [ "$head_ref" != "staging" ] || [ "$head_repo" != "$REPO" ]; then', to: 'if [ "$base_ref" != "main" ] || [ "$head_repo" != "$REPO" ]; then' },
  { id: 'pr-release-check-any-repo', from: 'if [ "$base_ref" != "main" ] || [ "$head_ref" != "staging" ] || [ "$head_repo" != "$REPO" ]; then', to: 'if [ "$base_ref" != "main" ] || [ "$head_ref" != "staging" ]; then' },
  // a pull_request run judges exactly the head of its event
  { id: 'pr-head-unchecked', from: 'if [ "$EVENT_NAME" = "pull_request" ] && [ "$head_sha" != "$PR_HEAD" ]; then', to: 'if false; then' },
  { id: 'pr-head-checked-on-every-event', from: 'if [ "$EVENT_NAME" = "pull_request" ] && [ "$head_sha" != "$PR_HEAD" ]; then', to: 'if [ "$head_sha" != "$PR_HEAD" ]; then' },
  { id: 'e2e-any-front-api', from: 'front-api ${head_sha}\\$', to: 'front-api [0-9a-f]{40}\\$' },
  { id: 'e2e-any-conclusion', from: 'elif [ "$e2e_conclusion" != "success" ]; then', to: 'elif false; then' },
  { id: 'e2e-oldest-decides', from: '.workflow_runs | sort_by(.run_started_at // .created_at) | reverse | .[]', to: '.workflow_runs | .[]' },
  { id: 'e2e-any-success-counts', from: '.workflow_runs | sort_by(.run_started_at // .created_at) | reverse | .[]', to: '.workflow_runs | sort_by(.conclusion != "success") | .[]' },
  { id: 'e2e-rerun-start-ignored', from: 'sort_by(.run_started_at // .created_at)', to: 'sort_by(.created_at)' },
  // a run not completed keeps the item pending until it ends
  { id: 'e2e-completed-runs-only', from: 'select(.event == "workflow_dispatch" and ', to: 'select(.status == "completed" and .event == "workflow_dispatch" and ' },
  { id: 'e2e-pending-not-judged', from: 'elif [ "$e2e_status" != "completed" ]; then', to: 'elif false; then' },
  { id: 'e2e-unresolved-pending-skipped', from: 'unknown) if [ "$run_status" = "completed" ]; then continue; fi ;;', to: 'unknown) continue ;;' },
  { id: 'e2e-unresolved-completed-counts', from: 'unknown) if [ "$run_status" = "completed" ]; then continue; fi ;;', to: 'unknown) ;;' },
  { id: 'e2e-other-stack-counts', from: '              other) continue ;;\n', to: '' },
  { id: 'e2e-any-attempt-decides', from: ' and .run_attempt == $a)', to: ')' },
  { id: 'e2e-earlier-attempts-ignored', from: 'select(.name == "Resolve heads" and .conclusion == "success")] | .[].id', to: 'select(false)] | .[].id' },
  { id: 'e2e-earlier-resolve-any-conclusion', from: 'select(.name == "Resolve heads" and .conclusion == "success")] | .[].id', to: 'select(.name == "Resolve heads")] | .[].id' },
  { id: 'e2e-any-branch', from: ' and (.head_branch == "develop" or .head_branch == "staging" or .head_branch == "main")', to: '' },
  { id: 'e2e-any-repo', from: ' and .head_repository.full_name == $repo and ', to: ' and ' },
  { id: 'e2e-branch-unproven', from: '              identical | ahead) ;;\n              *) continue ;;\n', to: '              *) ;;\n' },
  { id: 'e2e-branch-behind-counts', from: '              identical | ahead) ;;', to: '              identical | ahead | behind) ;;' },
  { id: 'e2e-branch-compare-error-counts', from: '</dev/null 2>/dev/null) || on_branch=""', to: '</dev/null 2>/dev/null) || on_branch="identical"' },
  { id: 'e2e-branch-sha-unchecked', from: '            [[ "$run_sha" =~ ^[0-9a-f]{40}$ ]] || continue\n', to: '' },
  { id: 'e2e-any-event', from: 'select(.event == "workflow_dispatch" and ', to: 'select(' },
  { id: 'e2e-resolve-any-conclusion', from: 'select(.name == "Resolve heads" and .conclusion == "success" and .run_attempt == $a)', to: 'select(.name == "Resolve heads" and .run_attempt == $a)' },
  // a check run is posted only when its state or text changed
  { id: 'repost-unchanged', from: 'if [ -n "$latest" ] && [ "$latest" = "$want" ]; then', to: 'if false; then' },
  { id: 'dedupe-ignores-text', pairs: [['elif .status == null then "" else "pending" end), (.output.summary // ""), (.details_url // "")] | @json', 'elif .status == null then "" else "pending" end), "", (.details_url // "")] | @json'], ["'[$c, $s]'", "'[$c, \"\"]'"], ["'[$c, $s, $u]'", "'[$c, \"\", $u]'"]] },
  { id: 'dedupe-ignores-state', pairs: [['[(if .status == "completed" then (.conclusion // "") elif .status == null then "" else "pending" end), (.output.summary // ""), (.details_url // "")]', '["", (.output.summary // ""), (.details_url // "")]'], ["'[$c, $s]'", "'[\"\", $s]'"], ["'[$c, $s, $u]'", "'[\"\", $s, $u]'"]] },
  // the link of an item that links a run of its own is compared; the gate's own run is not
  { id: 'dedupe-ignores-item-link', from: "want=$(jq -cn --arg c \"$verdict\" --arg s \"$text\" --arg u \"$url\" '[$c, $s, $u]')", to: "want=$(jq -cn --arg c \"$verdict\" --arg s \"$text\" '[$c, $s]'); if [ -n \"$latest\" ]; then latest=$(jq -c '.[0:2]' <<<\"$latest\"); fi" },
  { id: 'dedupe-item-link-unread', from: ', (.output.summary // ""), (.details_url // "")] | @json', to: ', (.output.summary // ""), ""] | @json' },
  { id: 'dedupe-compares-own-link', pairs: [['            if [ "$url" = "$RUN_URL" ]; then\n              # the gate', '            if false; then\n              # the gate']] },
  { id: 'dedupe-in-progress-as-conclusion', from: '(if .status == "completed" then (.conclusion // "") elif .status == null then "" else "pending" end)', to: '(.conclusion // "")' },
  { id: 'posted-in-progress', from: '-f status=completed -f conclusion="$verdict"', to: '-f status=in_progress' },
  { id: 'pending-posted-completed', from: '-f status=in_progress -f details_url', to: '-f status=completed -f conclusion=neutral -f details_url' },
  { id: 'text-not-cut', from: 'text=${text:0:140}', to: 'true' },
  // the verdict run: green only on success, red on a failure, pending cancels
  // its own run and fails if the cancel does not land
  { id: 'verdict-pending-green', from: '            pending)\n              # Pending', to: '            pending)\n              exit 0\n              # Pending' },
  { id: 'verdict-no-cancel', from: 'if ! gh api -X POST "repos/${REPO}/actions/runs/${RUN_ID}/cancel" >/dev/null </dev/null; then', to: 'if false; then' },
  { id: 'verdict-cancel-failure-ignored', from: '                echo "::error::The run could not cancel itself; pending is no success."\n                exit 1\n', to: '' },
  { id: 'verdict-wait-ends-green', from: '              echo "::error::The run was not cancelled within ${cancel_wait} seconds; pending is no success."\n              exit 1\n', to: '              exit 0\n' },
  { id: 'verdict-failure-green', from: '              echo "::error::The release gate fails on ${head_sha}: ${overall_text}"\n              exit 1\n', to: '              exit 0\n' },
  { id: 'verdict-success-red', from: '            success)\n              exit 0\n', to: '            success)\n              exit 1\n' },
  { id: 'every-run-verdict', from: '          if [ "$EVENT_NAME" != "pull_request" ]; then\n            exit 0\n          fi\n', to: '' },
  { id: 'cancel-wait-short', from: 'cancel_wait="${CANCEL_WAIT:-300}"', to: 'cancel_wait="${CANCEL_WAIT:-30}"' },
  // a pull_request run never ends green without judging
  { id: 'closed-pr-green', from: '              echo "::error::Pull request #${PR} is not open; this pull_request run judges nothing and fails."\n              exit 1\n', to: '              exit 0\n' },
  { id: 'error-leaves-pass', from: 'post "$GATE" failure "the evaluation stopped', to: 'post "$GATE" success "the evaluation stopped' },
  { id: 'no-exit-trap', from: 'trap on_exit EXIT', to: 'true' },
  { id: 'base-any', from: 'if [ "$base_ref" != "main" ]; then', to: 'if false; then' },
  { id: 'pr-number-leading-zero', from: "            '' | 0* | *[!0-9]*)", to: "            '' | *[!0-9]*)" },
  { id: 'closed-judged', from: 'if [ "$state" != "open" ]; then', to: 'if false; then' },
  { id: 'starts-the-e2e', from: '          if [ -z "$e2e_run" ]; then\n            item "$E2E_ITEM" pending', to: '          if [ -z "$e2e_run" ]; then\n            gh workflow run "$E2E_WORKFLOW" --repo "$E2E_REPO" --ref staging || true\n            item "$E2E_ITEM" pending' },
];

// The case that catches each mutation ('static': the static checks). The
// matrix runs, per mutation, only the static checks and this one case, so it
// stays within the time limit of the light job (CONTRIBUTING.md, CI runs);
// every mutation needs an entry, and a mutation its case no longer catches
// fails the matrix. A new mutation names the case written for it.
const CATCH = {
  'no-head-ref-check': 'a head branch name is never printed',
  'no-head-repo-check': 'a fork head staging fails the gate',
  'overall-not-release-ignored': 'a head branch name is never printed',
  'overall-failures-ignored': 'no record at all fails both reviews',
  'overall-pending-ignored': 'a pending manual run ends green and cancels nothing',
  'overall-without-e2e': 'a pending verdict run without E2E cancels itself',
  'overall-without-release-review': 'no release review fails',
  'overall-without-security-review': 'no Cloudflare security review fails',
  'items-not-posted': 'all three items on the head pass',
  'item-link-ignored': 'all three items on the head pass',
  'record-none-as-success': 'no release review fails',
  'record-none-as-pending': 'no release review fails',
  'record-fail-as-success': 'a failed release review fails',
  'record-other-state-as-success': 'a record with the state pending fails',
  'record-any-name': 'two release reviews do not stand for a security review',
  'record-name-prefix': 'a longer record name is no record',
  'record-name-case-insensitive': 'a record name in another case is no record',
  'record-any-creator': 'a pass of a workflow token does not count',
  'record-any-account-type': "a pass of an account that is no Bot does not count under the App's name",
  'record-first-decides': 'a later failed review withdraws a pass',
  'record-list-order': "the newest record decides in GitHub's list order too (newest first)",
  'record-id-ignored': 'of two records of the same second the one with the higher id decides',
  'record-id-decides': 'a newer failed record with a lower id than an older pass decides',
  'record-first-page-only': 'all three items on the head pass',
  'record-read-failure-ignored': 'a failed read of the statuses fails closed',
  'e2e-none-success': 'a pending verdict run without E2E cancels itself',
  'e2e-running-success': 'a newer release-stack run in progress makes the item pending',
  'e2e-failure-pending': 'a run conclusion outside GitHub words is named unknown',
  'e2e-jobs-unchecked': 'a job conclusion outside GitHub words is named unknown',
  'e2e-summary-unchecked': 'a summary job that names another front-api commit is no evidence',
  'e2e-summary-prefix-only': 'a summary job that names another front-api commit is no evidence',
  'e2e-summary-branch-unpinned': 'all three items on the head pass',
  'start-hint-default-branch': 'an E2E run with branch main is no evidence',
  'e2e-summary-shas-swapped': 'all three items on the head pass',
  'e2e-jobs-of-every-attempt': 'a successful E2E re-run counts though an earlier attempt failed',
  'e2e-conclusion-unvalidated': 'a run conclusion outside GitHub words is named unknown',
  'e2e-job-state-unvalidated': 'a job conclusion outside GitHub words is named unknown',
  'e2e-any-branch-line': 'an E2E run whose resolved line is not on staging is no evidence',
  'e2e-branch-env-unchecked': 'an E2E run whose BRANCH input differs from its resolved line is no evidence',
  'e2e-overrides-unchecked': 'an E2E run with an app override is no evidence',
  'e2e-api-override-unchecked': 'an E2E run with an API override is no evidence',
  'e2e-wallet-override-unchecked': 'an E2E run with a wallet-api override is no evidence',
  'e2e-front-api-input-any': 'an E2E run with front_api overridden to the branch name is no evidence',
  'pr-release-check-removed': 'a pull_request run of a head Staging (case variant) fails without a check run',
  'pr-release-check-case-insensitive': 'a pull_request run of a head Staging (case variant) fails without a check run',
  'pr-release-check-any-head': 'a pull_request run of a head Staging (case variant) fails without a check run',
  'pr-release-check-any-repo': 'a pull_request run of a head repository in another case fails without a check run',
  'pr-head-unchecked': 'a pull_request run whose event head is older than the pull request head judges nothing and fails',
  'pr-head-checked-on-every-event': 'all three items on the head pass',
  'e2e-any-front-api': 'an E2E run of another front-api commit is no evidence',
  'e2e-any-conclusion': 'a run conclusion outside GitHub words is named unknown',
  'e2e-oldest-decides': 'a newer failed E2E run withdraws an older success',
  'e2e-any-success-counts': 'a newer failed E2E run withdraws an older success',
  'e2e-rerun-start-ignored': 'a re-run of an older run that starts later is the newest run',
  'e2e-completed-runs-only': 'a newer release-stack run in progress makes the item pending',
  'e2e-pending-not-judged': 'a newer release-stack run in progress makes the item pending',
  'e2e-unresolved-pending-skipped': 'a newer queued run that resolved no heads yet makes the item pending',
  'e2e-unresolved-completed-counts': 'a newer completed run that never resolved its heads tested nothing',
  'e2e-other-stack-counts': 'an E2E run with branch main is no evidence',
  'e2e-any-attempt-decides': "a run's newest attempt decides its stack, not an earlier one",
  'e2e-earlier-attempts-ignored': 'a re-run cancelled before Resolve heads still withdraws an older success',
  'e2e-earlier-resolve-any-conclusion': 'a newer completed run that never resolved its heads tested nothing',
  'e2e-any-branch': 'an E2E run from a feature branch of the app is no evidence',
  'e2e-any-repo': 'an E2E run of a fork is no evidence',
  'e2e-branch-unproven': 'a run of a tag named staging (its commit not on the branch staging) is no evidence',
  'e2e-branch-behind-counts': 'a run whose commit is not on the branch (behind) is no evidence',
  'e2e-branch-compare-error-counts': 'a run whose branch compare fails is no evidence (not an error)',
  'e2e-branch-sha-unchecked': 'a run without a commit SHA is no evidence',
  'e2e-any-event': 'an E2E run of a pull_request event is no evidence',
  'e2e-resolve-any-conclusion': 'a newer completed run that never resolved its heads tested nothing',
  'repost-unchanged': 'all three items on the head pass',
  'dedupe-ignores-text': 'a changed overall text is posted again alone',
  'dedupe-ignores-state': 'a changed overall conclusion is posted again alone',
  'dedupe-ignores-item-link': 'a running item that links another run is posted again with the deciding run',
  'dedupe-item-link-unread': 'all three items on the head pass',
  'dedupe-compares-own-link': "check runs that link the gate's own run do not compare the link",
  'dedupe-in-progress-as-conclusion': 'a pending manual run ends green and cancels nothing',
  'posted-in-progress': 'all three items on the head pass',
  'pending-posted-completed': 'a pending manual run ends green and cancels nothing',
  'text-not-cut': 'static',
  'verdict-pending-green': 'a pending verdict run cancels its own run and fails when the cancel does not land',
  'verdict-no-cancel': 'a pending verdict run cancels its own run and fails when the cancel does not land',
  'verdict-cancel-failure-ignored': 'a passing verdict run passes its job and cancels nothing',
  'verdict-wait-ends-green': 'a pending verdict run cancels its own run and fails when the cancel does not land',
  'verdict-failure-green': 'a failing verdict run fails its job',
  'verdict-success-red': 'a passing verdict run passes its job and cancels nothing',
  'every-run-verdict': 'a pending manual run ends green and cancels nothing',
  'cancel-wait-short': 'static',
  'closed-pr-green': 'a pull_request run of a closed pull request fails without a check run',
  'error-leaves-pass': 'a failed read of the E2E runs fails closed',
  'no-exit-trap': 'a failed read of the E2E runs fails closed',
  'base-any': 'a manual run on a base Main writes nothing and ends green',
  'pr-number-leading-zero': 'a pull request number with a leading zero (070) fails without a check run',
  'closed-judged': 'a closed pull request gets no check run',
  'starts-the-e2e': 'a pending verdict run without E2E cancels itself',
};

// The workflow writes the gate script out in both jobs (no YAML alias, so the
// line checks of test/test-release-environments.sh read it). A mutation
// changes the script, so it is applied to the copy of each job: the text up to
// the verdict job holds the gate job's copy, the rest the verdict job's.
const VERDICT_JOB_KEY = '\n  release-verdict:\n';
function jobParts(text) {
  const at = text.indexOf(VERDICT_JOB_KEY);
  return at < 0 || text.indexOf(VERDICT_JOB_KEY, at + 1) >= 0 ? null : [text.slice(0, at), text.slice(at)];
}

// One mutation: { row, failure } (failure null when its case catches it).
function runMutation(text, m) {
  // one replacement, or several (pairs) for a change in two places, in the
  // script of each job
  const pairs = m.pairs ?? [[m.from, m.to]];
  const parts = jobParts(text);
  if (!parts) return { failure: `mutation ${m.id} not applied: the workflow has not exactly one job key release-verdict` };
  for (const [i, part] of parts.entries()) {
    const missing = pairs.find(([from]) => !part.includes(from));
    if (missing) return { failure: `mutation ${m.id} not applied: '${missing[0]}' is not in the script of the ${i === 0 ? 'gate' : 'verdict'} job` };
  }
  const by = CATCH[m.id];
  const c = CASES.find((x) => x.name === by);
  if (by !== 'static' && !c) return { failure: `mutation ${m.id} names no case of CASES in CATCH (${by})` };
  const mutated = parts.map((part) => pairs.reduce((t, [from, to]) => t.replace(from, to), part)).join('');
  const fromStatic = staticProblems(mutated);
  const caught = fromStatic.length > 0 || !c ? fromStatic : runCases(mutated, { cases: [c] });
  return { row: `${m.id}: ${caught[0] ?? 'NOT CAUGHT'}`, failure: caught.length === 0 ? `mutation ${m.id} is not caught by its case in CATCH (${by})` : null };
}

// CATCH names exactly the mutations, each once.
function catchProblems() {
  const ids = new Set(MUTATIONS.map((m) => m.id));
  const problems = [];
  if (ids.size !== MUTATIONS.length) problems.push('two mutations share an id');
  if (new Set(CASES.map((c) => c.name)).size !== CASES.length) problems.push('two cases share a name');
  for (const id of ids) if (!(id in CATCH)) problems.push(`mutation ${id} has no entry in CATCH`);
  for (const id of Object.keys(CATCH)) if (!ids.has(id)) problems.push(`CATCH names ${id}, which is no mutation`);
  return problems;
}

const workerCount = () => Math.max(1, Math.min(os.availableParallelism?.() ?? os.cpus().length, 8));

// Runs work over the items in one worker process per CPU (each takes every
// n-th item); resolves to the results in the order of the items, or null for
// an item whose worker ended without a result.
function inWorkers(mode, text, count, workers = workerCount()) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'release-gate-workers-')), 'workflow.yml');
  fs.writeFileSync(file, text);
  const { spawn } = require('child_process');
  const results = new Array(count).fill(null);
  const runs = [];
  for (let k = 0; k < workers; k += 1) {
    runs.push(new Promise((resolve) => {
      const child = spawn(process.execPath, [__filename, file], { env: { ...process.env, RELEASE_GATE_WORKER: `${mode}:${k}/${workers}` }, stdio: ['ignore', 'pipe', 'inherit'] });
      let out = '';
      child.stdout.on('data', (d) => (out += d));
      child.on('close', () => {
        try {
          for (const [i, r] of JSON.parse(out)) results[i] = r;
        } catch {
          // its items stay null and fail below
        }
        resolve();
      });
    }));
  }
  return Promise.all(runs).then(() => {
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
    return results;
  });
}

// All cases, in workers; the failures in the order of CASES.
async function runCasesInWorkers(text) {
  const results = await inWorkers('cases', text, CASES.length);
  return results.flatMap((r, i) => r ?? [`${CASES[i].name}: its worker ended without a result`]);
}

// The matrix, in workers; rows and failures in the order of MUTATIONS.
async function runMutations(text) {
  const results = await inWorkers('matrix', text, MUTATIONS.length);
  const failures = catchProblems();
  const rows = [];
  MUTATIONS.forEach((m, i) => {
    const r = results[i];
    if (!r) return failures.push(`mutation ${m.id}: its worker ended without a result`);
    if (r.row) rows.push(r.row);
    if (r.failure) failures.push(r.failure);
  });
  return { failures, rows };
}

module.exports = { runCases, runMutations, staticProblems, CASES, MUTATIONS, CATCH };

if (require.main === module && process.env.RELEASE_GATE_WORKER) {
  // a worker: its share of the cases or of the mutations, as JSON on stdout
  const [, mode, k, n] = /^(cases|matrix):(\d+)\/(\d+)$/.exec(process.env.RELEASE_GATE_WORKER).map((x, i) => (i > 1 ? Number(x) : x));
  const text = fs.readFileSync(process.argv[2], 'utf8');
  const part = [];
  const items = mode === 'cases' ? CASES : MUTATIONS;
  items.forEach((item, i) => {
    if (i % n === k) part.push([i, mode === 'cases' ? runCases(text, { cases: [item] }) : runMutation(text, item)]);
  });
  process.stdout.write(JSON.stringify(part));
} else if (require.main === module) {
  // With a workflow path: its static checks and cases only. Without: the
  // repository's workflow, its cases and the mutation matrix.
  (async () => {
    const text = fs.readFileSync(process.argv[2] ?? WORKFLOW, 'utf8');
    const problems = [...staticProblems(text), ...(await runCasesInWorkers(text))].map((p) => `release_gate_main: ${p}`);
    if (problems.length === 0 && process.argv[2] === undefined) {
      const { failures, rows } = await runMutations(text);
      problems.push(...failures.map((p) => `release_gate_main: ${p}`));
      if (process.env.RELEASE_GATE_MATRIX) for (const row of rows) console.log(row);
    }
    if (problems.length > 0) {
      for (const p of problems) console.error(`FAIL: ${p}`);
      process.exit(1);
    }
    console.log('ok front-api release gate');
  })();
}
