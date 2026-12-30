'use strict';
// Behaviour of the release gate (.github/workflows/release-gate-main.yml,
// CONTRIBUTING.md, Test and review protocol): arm release_gate_main of
// test/test-a38-guard.sh. It runs the gate's step, as written in the workflow
// (the job release-gate for manual runs, the job
// release-verdict for the release pull request's own pull_request run),
// against a fake `gh` and checks the check runs it writes on the head: one per
// item ("release gate / release review", "release gate / Cloudflare security
// review") and the overall "release gate", posted last. Each item is success,
// failure or pending (no record yet; a check run in progress); the overall
// check run is success only when every item is
// success, failure when any item fails (or the head is not this repository's
// staging), pending otherwise. Every text is printable ASCII of at most 140
// characters, and a check run is posted only when its state or text changed
// (each case runs a second time against its own posts). The verdict run ends
// red on a failure and green otherwise, also while the gate is pending: a green
// run is no verdict, the check run "release gate" is. The two reviews count only as the commit statuses that the
// App of agent.dfx.swiss wrote on the head. The gate reads no comment, no
// permission, no repository file and no workflow run, and starts nothing: the
// fake gh records any call that is not one of the gate's API reads or writes. The job conditions, triggers and the groups are checked in test/ci-start-rule.test.js.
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
// the account of the platform's App, as GitHub names the creator of a status
const APP = 'dfx-agent[bot]';
const RUN_URL = `https://github.com/${REPO}/actions/runs/777`;
// the check runs of the gate, in the order the gate posts them, and their keys
// in the lines the cases match: "<key>: <state>: <text>"
const CHECKS = [
  ['release gate / release review', 'release'],
  ['release gate / Cloudflare security review', 'security'],
  ['release gate', 'gate'],
];
const KEY_OF = Object.fromEntries(CHECKS);
const NAME_OF = Object.fromEntries(CHECKS.map(([n, k]) => [k, n]));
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
const ALL = () => [releaseReview(), securityReview()];
// the expected state of the overall check run "release gate"
const SUCCESS = 'success';
const FAILURE = 'failure';
const PENDING = 'pending';
// often matched lines
const RELEASE_NONE = /^release: pending: no record of agent\.dfx\.swiss for a{40}$/m;
const SECURITY_NONE = /^security: pending: no record of agent\.dfx\.swiss for a{40}$/m;
const RELEASE_FAIL = /^release: failure: fail recorded for a{40}$/m;
const SECURITY_FAIL = /^security: failure: fail recorded for a{40}$/m;
const RELEASE_OTHER = /^release: failure: the record for a{40} is neither pass nor fail$/m;
const RELEASE_OK = /^release: success: pass recorded for a{40}$/m;
const SECURITY_OK = /^security: success: pass recorded for a{40}$/m;

const CASES = [
  { name: 'both items on the head pass', statuses: ALL(), expect: SUCCESS, summary: [RELEASE_OK, SECURITY_OK, /^gate: success: every item passes on a{40}$/m], urls: { release: /actions\/runs\/777$/, gate: /actions\/runs\/777$/ } },
  // the two reviews: per item the newest commit status of its exact name on the
  // head that the platform's App itself created decides; only success passes,
  // and no record yet is pending, never a pass
  { name: 'no record at all keeps both reviews pending', statuses: [], expect: PENDING, summary: [RELEASE_NONE, SECURITY_NONE, /^gate: pending: waiting for: release review, Cloudflare security review$/m] },
  { name: 'no release review is pending', statuses: [securityReview()], expect: PENDING, summary: [RELEASE_NONE, SECURITY_OK, /^gate: pending: waiting for: release review$/m] },
  { name: 'no Cloudflare security review is pending', statuses: [releaseReview()], expect: PENDING, summary: [RELEASE_OK, SECURITY_NONE, /^gate: pending: waiting for: Cloudflare security review$/m] },
  { name: 'a failed release review fails', statuses: [releaseReview({ state: 'failure' }), securityReview()], expect: FAILURE, summary: [RELEASE_FAIL, SECURITY_OK, /^gate: failure: failed: release review$/m] },
  { name: 'a failed Cloudflare security review fails', statuses: [releaseReview(), securityReview({ state: 'failure' })], expect: FAILURE, summary: [RELEASE_OK, SECURITY_FAIL] },
  { name: 'two release reviews do not stand for a security review', statuses: [releaseReview(), releaseReview()], expect: PENDING, summary: [RELEASE_OK, SECURITY_NONE] },
  ...['pending', 'error', 'x%0A::error::EVIL-STATE'].map((state) => ({ name: `a record with the state ${state} fails`, statuses: [releaseReview({ state }), securityReview()], expect: FAILURE, summary: [RELEASE_OTHER, SECURITY_OK], printedNot: /EVIL-STATE/ })),
  // the newest record decides, by time and then by id, not by the list order
  { name: 'a later failed review withdraws a pass', statuses: [...ALL(), releaseReview({ state: 'failure' })], expect: FAILURE, summary: [RELEASE_FAIL, SECURITY_OK] },
  { name: 'a later passed review replaces a failed one', statuses: [releaseReview({ state: 'failure' }), ...ALL()], expect: SUCCESS },
  { name: "the newest record decides in GitHub's list order too (newest first)", statuses: [releaseReview({ state: 'failure' }), ...ALL()].reverse(), expect: SUCCESS },
  { name: 'of two records of the same second the one with the higher id decides', statuses: [releaseReview({ created: '2026-12-12T12:00:00Z' }), releaseReview({ state: 'failure', created: '2026-12-12T12:00:00Z' }), securityReview()].reverse(), expect: FAILURE, summary: RELEASE_FAIL },
  { name: 'a newer failed record with a lower id than an older pass decides', statuses: [releaseReview({ state: 'failure', created: '2026-12-12T12:00:00Z' }), releaseReview({ created: '2026-12-12T11:00:00Z' }), securityReview()], expect: FAILURE, summary: [RELEASE_FAIL, SECURITY_OK] },
  // the runner sees one page per status: every page is read
  { name: 'a record on a later page counts', statuses: [...Array.from({ length: 3 }, (_, i) => status('x', { context: `other ${i}` })), ...ALL()], expect: SUCCESS },
  // only the platform's App counts: a status of anyone else neither passes nor blocks
  { name: 'a pass of a workflow token does not count', statuses: [releaseReview({ login: 'github-actions[bot]' }), securityReview()], expect: PENDING, summary: [RELEASE_NONE, SECURITY_OK] },
  { name: 'a pass of a person does not count', statuses: [releaseReview({ login: 'alice', type: 'User' }), securityReview()], expect: PENDING, summary: RELEASE_NONE },
  { name: 'a pass of another App does not count', statuses: [releaseReview({ login: 'other-app[bot]' }), securityReview()], expect: PENDING, summary: RELEASE_NONE },
  { name: "a pass of an account that is no Bot does not count under the App's name", statuses: [releaseReview({ type: 'User' }), securityReview()], expect: PENDING, summary: RELEASE_NONE },
  { name: 'a pass without a creator does not count', statuses: [releaseReview({ creator: null }), securityReview()], expect: PENDING, summary: RELEASE_NONE },
  { name: "a stranger's later fail does not block", statuses: [...ALL(), releaseReview({ login: 'mallory', type: 'User', state: 'failure' })], expect: SUCCESS },
  { name: "a stranger's later pass does not replace a fail", statuses: [releaseReview({ state: 'failure' }), securityReview(), releaseReview({ login: 'mallory', type: 'User' })], expect: FAILURE, summary: RELEASE_FAIL },
  // exactly the two names
  { name: 'a status of the gate item name is no record', statuses: [releaseReview({ context: 'release gate / release review' }), securityReview()], expect: PENDING, summary: RELEASE_NONE },
  { name: 'a record name in another case is no record', statuses: [releaseReview({ context: 'Release record / release review' }), securityReview()], expect: PENDING, summary: RELEASE_NONE },
  { name: 'a longer record name is no record', statuses: [releaseReview({ context: 'release record / release review 2' }), securityReview()], expect: PENDING, summary: RELEASE_NONE },
  // no text of a status reaches the log or a check run
  { name: 'the text of a status is never printed', statuses: [releaseReview({ description: 'x%0A::error::EVIL-TEXT' }), securityReview({ state: 'failure', description: 'EVIL-TEXT' })], expect: FAILURE, summary: SECURITY_FAIL, printedNot: /EVIL-TEXT/ },
  { name: 'a failed read of the statuses fails closed', statuses: ALL(), fake: 'statuses-down', stopped: true, exit: 1 },
  // the verdict run (the release pull request's own pull_request run): red on
  // a failure, green on success and while pending, when its log names the open
  // items and the check run "release gate" stays pending
  { name: 'a passing verdict run passes its job', event: 'pull_request', statuses: ALL(), expect: SUCCESS },
  { name: 'a failing verdict run fails its job', event: 'pull_request', statuses: [releaseReview({ state: 'failure' }), securityReview()], expect: FAILURE, exit: 1, stdout: /The release gate fails on a{40}: failed: release review/ },
  { name: 'a verdict run without the records is pending and ends green', event: 'pull_request', statuses: [], expect: PENDING, stdout: /The release gate is pending on a{40}: waiting for: release review, Cloudflare security review\. This green job is no verdict/ },
  { name: 'a verdict run with one passed and one missing record is pending and ends green', event: 'pull_request', statuses: [releaseReview()], expect: PENDING, stdout: /The release gate is pending on a{40}: waiting for: Cloudflare security review\. / },
  { name: 'a verdict run with a failed and a missing record is red', event: 'pull_request', statuses: [releaseReview({ state: 'failure' })], expect: FAILURE, exit: 1, summary: [RELEASE_FAIL, SECURITY_NONE], stdout: /The release gate fails on a{40}: failed: release review$/m },
  { name: 'a pending manual run ends green', event: 'workflow_dispatch', statuses: [releaseReview()], expect: PENDING, summary: [RELEASE_OK, SECURITY_NONE, /^gate: pending: waiting for: Cloudflare security review$/m] },
  { name: 'a failing manual run ends green', event: 'workflow_dispatch', statuses: [releaseReview({ state: 'failure' }), securityReview()], expect: FAILURE },
  // GitHub's job condition compares without case; on pull_request the step
  // fails every pull request that is not exactly the release pull request
  { name: 'a pull_request run of a head Staging (case variant) fails without a check run', event: 'pull_request', pr: prJson({ ref: 'Staging' }), statuses: ALL(), expect: null, exit: 1, stdout: /Only the release pull request DFXswiss\/front-api:staging -> main runs this gate on pull_request \(names are case-sensitive\)/ },
  { name: 'a pull_request run of a base Main (case variant) fails, never green', event: 'pull_request', pr: prJson({ base: 'Main' }), statuses: ALL(), expect: null, exit: 1 },
  { name: 'a pull_request run of a head repository in another case fails without a check run', event: 'pull_request', pr: prJson({ repo: 'dfxswiss/front-api' }), statuses: ALL(), expect: null, exit: 1 },
  { name: 'a manual run on a base Main writes nothing and ends green', event: 'workflow_dispatch', pr: prJson({ base: 'Main' }), statuses: ALL(), expect: null, stdout: /does not target main/ },
  // a pull_request run judges exactly the head of its event
  { name: 'a pull_request run whose event head is older than the pull request head judges nothing and fails', event: 'pull_request', prHead: OTHER, statuses: ALL(), expect: null, exit: 1 },
  { name: 'a pull_request run of the current head judges it', event: 'pull_request', prHead: HEAD, statuses: ALL(), expect: SUCCESS },
  { name: 'a manual run judges the current head whatever an event head would be', event: 'workflow_dispatch', prHead: OTHER, statuses: ALL(), expect: SUCCESS },
  // a branch name is never printed
  { name: 'a head branch name is never printed', pr: prJson({ ref: 'x%0A::error::EVIL-REF' }), statuses: ALL(), expect: FAILURE, notRelease: true, printedNot: /EVIL-REF/ },
  // the pull request
  { name: 'a head other than staging fails the gate', pr: prJson({ ref: 'feature-x' }), statuses: ALL(), expect: FAILURE, notRelease: true, summary: /^gate: failure: the head is not DFXswiss\/front-api:staging; only the release pull request staging -> main can pass$/m, printedNot: /feature-x/ },
  { name: 'a head Staging (case variant) fails the gate', pr: prJson({ ref: 'Staging' }), statuses: ALL(), expect: FAILURE, notRelease: true },
  { name: 'a fork head staging fails the gate', pr: prJson({ repo: 'someone/front-api' }), statuses: ALL(), expect: FAILURE, notRelease: true },
  { name: 'a pull request into develop gets no check run', pr: prJson({ base: 'develop', ref: 'feature-x' }), statuses: ALL(), expect: null, stdout: /does not target main/ },
  { name: 'a release pull request into staging gets no check run', pr: prJson({ base: 'staging', ref: 'develop' }), statuses: ALL(), expect: null },
  { name: 'a closed pull request gets no check run', pr: prJson({ state: 'closed' }), statuses: ALL(), expect: null },
  // a pull_request run never ends green without judging
  { name: 'a pull_request run of a closed pull request fails without a check run', event: 'pull_request', pr: prJson({ state: 'closed' }), statuses: ALL(), expect: null, exit: 1, stdout: /is not open; this pull_request run judges nothing and fails/ },
  // a check run is posted only when its state or text differs from the newest
  // check run of that name (every case also runs a second time against its own
  // posts and must post nothing then); a check run in progress is pending
  { name: 'a changed overall text is posted again alone', statuses: [releaseReview({ state: 'failure' }), securityReview()], expect: FAILURE, alter: (l) => { l.gate.summary = 'failed: Cloudflare security review'; }, reposted: ['gate'] },
  { name: 'a changed overall conclusion is posted again alone', statuses: ALL(), expect: SUCCESS, alter: (l) => { l.gate.conclusion = 'failure'; }, reposted: ['gate'] },
  { name: 'an overall check run in progress is followed by the verdict', statuses: ALL(), expect: SUCCESS, alter: (l) => { l.gate = { status: 'in_progress', conclusion: 'success', summary: l.gate.summary }; }, reposted: ['gate'] },
  { name: 'a completed check run with the pending text is followed by the pending one', statuses: [securityReview()], expect: PENDING, alter: (l) => { l.release = { status: 'completed', conclusion: 'neutral', summary: l.release.summary }; }, reposted: ['release'] },
  // every run of the gate has another URL, so a link is never compared
  { name: 'check runs with the link of an earlier run are not posted again', statuses: ALL(), expect: SUCCESS, alter: (l) => { for (const k of ['release', 'security', 'gate']) l[k].details_url = 'https://github.com/DFXswiss/front-api/actions/runs/1'; }, reposted: [] },
  { name: 'an item check run that was never posted is posted alone', statuses: ALL(), expect: SUCCESS, alter: (l) => { delete l.security; }, reposted: ['security'] },
  { name: 'a failed read of the newest check run posts the verdict', statuses: ALL(), fake: 'latest-down', expect: SUCCESS, reposted: ['release', 'security', 'gate'] },
  { name: 'a pull request number that is no number fails without a check run', prNumber: '5;x', statuses: ALL(), expect: null, exit: 1 },
  // one canonical form: "070" would build another queue name than "70"
  { name: 'a pull request number with a leading zero (070) fails without a check run', prNumber: '070', statuses: ALL(), expect: null, exit: 1, stdout: /The input is not a pull request number/ },
  { name: 'the pull request number 0 fails without a check run', prNumber: '0', statuses: ALL(), expect: null, exit: 1 },
  { name: 'a head that is no SHA fails without a check run', pr: prJson({ sha: 'nope' }), statuses: ALL(), expect: null, exit: 1 },
];

// The fake gh: answers the API reads from files and records the check-run
// writes; anything else (gh workflow run, gh run rerun, the cancel of a run, an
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
  *) echo "$method $path" >>"$FAKE_DIR/unexpected.log"; echo "unexpected gh api $method $path" >&2; exit 2 ;;
esac
`;

// The step of the job that runs for the event: the verdict job on
// pull_request, the gate job otherwise.
function gateScript(workflowText, event) {
  const workflow = YAML.parse(workflowText);
  const job = workflow.jobs[event === 'pull_request' ? 'release-verdict' : 'release-gate'];
  return String(job.steps[0].run);
}

// One run of a case's step in a fresh fake; latest: the newest check run per
// key, as the second run of a case sees them.
function runOnce(workflowText, c, latest) {
  const event = c.event ?? 'workflow_dispatch';
  const script = gateScript(workflowText, event);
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
      RUN_URL,
    },
  });
  const read = (f) => (fs.existsSync(path.join(fake, f)) ? fs.readFileSync(path.join(fake, f), 'utf8').trim() : '');
  const out = {
    result,
    posts: read('posts.log').split('\n').filter(Boolean).map((l) => JSON.parse(l)),
    postsText: read('posts.log'),
    unexpected: read('unexpected.log'),
  };
  fs.rmSync(fake, { recursive: true, force: true });
  return out;
}

// a check run in progress without a conclusion is pending
const isPending = (p) => p.status === 'in_progress' && p.conclusion === undefined;
const stateOf = (p) => (p.status === 'completed' ? p.conclusion : isPending(p) ? PENDING : `?${p.status}`);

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
}

function checkPosts(c, posts, failures) {
  // every check run: the gate's names, exactly the head, a fixed text of at
  // most 140 printable ASCII characters, a link, completed with success or
  // failure, or in progress without a conclusion
  for (const p of posts) {
    if (!(p.name in KEY_OF) || p.head_sha !== HEAD) failures.push(`${c.name}: posted ${p.name} on ${p.head_sha}`);
    if (!/^[ -~]{0,140}$/.test(p['output[summary]'] ?? '')) failures.push(`${c.name}: ${p.name}: text not printable ASCII of at most 140 characters (${p['output[summary]']})`);
    if (!/^https:\/\/github\.com\//.test(p.details_url ?? '')) failures.push(`${c.name}: ${p.name}: no link (${p.details_url})`);
    if (!p['output[title]']) failures.push(`${c.name}: ${p.name}: no title`);
    const okShape = isPending(p) || (p.status === 'completed' && (p.conclusion === 'success' || p.conclusion === 'failure'));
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
    // the three check runs, the items first and the overall check run last
    const order = posts.map((p) => KEY_OF[p.name] ?? p.name).join(',');
    if (order !== 'release,security,gate') {
      failures.push(`${c.name}: posted ${order || 'nothing'}, expected release,security,gate (${first.result.stderr.trim().split('\n').slice(-1)})`);
      continue;
    }
    const state = Object.fromEntries(posts.map((p) => [KEY_OF[p.name], stateOf(p)]));
    if (state.gate !== c.expect) failures.push(`${c.name}: release gate ${state.gate}, expected ${c.expect} (${posts.map((p) => `${KEY_OF[p.name]}=${stateOf(p)} ${p['output[summary]']}`).join(' | ')})`);
    // the overall state follows from the items: success only when every item
    // is success, failure when any fails (or the head is not the release
    // head), pending otherwise
    const items = [state.release, state.security];
    const derived = c.notRelease || items.includes('failure') ? 'failure' : items.includes(PENDING) ? PENDING : 'success';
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

// Static: what no case shows.
function staticProblems(workflowText) {
  const problems = [];
  const workflow = YAML.parse(workflowText);
  const script = String(workflow.jobs['release-verdict']?.steps?.[0]?.run ?? '');
  // a pending gate ends its run at once
  if (/\bsleep\b/.test(script)) problems.push('the gate must not wait');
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
  { id: 'overall-without-release-review', from: 'for name in "$RELEASE_ITEM" "$SECURITY_ITEM"; do\n            case', to: 'for name in "$SECURITY_ITEM"; do\n            case' },
  { id: 'overall-without-security-review', from: 'for name in "$RELEASE_ITEM" "$SECURITY_ITEM"; do\n            case', to: 'for name in "$RELEASE_ITEM"; do\n            case' },
  { id: 'items-not-posted', from: 'post "${GATE} / ${name}"', to: 'true "${GATE} / ${name}"' },
  { id: 'record-none-as-success', from: 'none) item "$name" pending', to: 'none) item "$name" success' },
  { id: 'record-none-as-failure', from: 'none) item "$name" pending', to: 'none) item "$name" failure' },
  { id: 'record-fail-as-success', from: 'failure) item "$name" failure', to: 'failure) item "$name" success' },
  { id: 'record-fail-as-pending', from: 'failure) item "$name" failure', to: 'failure) item "$name" pending' },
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
  // on pull_request only the exact release pull request, case-sensitively
  { id: 'pr-release-check-removed', from: 'if [ "$base_ref" != "main" ] || [ "$head_ref" != "staging" ] || [ "$head_repo" != "$REPO" ]; then', to: 'if false; then' },
  { id: 'pr-release-check-case-insensitive', from: 'if [ "$base_ref" != "main" ] || [ "$head_ref" != "staging" ] || [ "$head_repo" != "$REPO" ]; then', to: 'if [ "${base_ref,,}" != "main" ] || [ "${head_ref,,}" != "staging" ] || [ "${head_repo,,}" != "${REPO,,}" ]; then' },
  { id: 'pr-release-check-any-head', from: 'if [ "$base_ref" != "main" ] || [ "$head_ref" != "staging" ] || [ "$head_repo" != "$REPO" ]; then', to: 'if [ "$base_ref" != "main" ] || [ "$head_repo" != "$REPO" ]; then' },
  { id: 'pr-release-check-any-repo', from: 'if [ "$base_ref" != "main" ] || [ "$head_ref" != "staging" ] || [ "$head_repo" != "$REPO" ]; then', to: 'if [ "$base_ref" != "main" ] || [ "$head_ref" != "staging" ]; then' },
  // a pull_request run judges exactly the head of its event
  { id: 'pr-head-unchecked', from: 'if [ "$EVENT_NAME" = "pull_request" ] && [ "$head_sha" != "$PR_HEAD" ]; then', to: 'if false; then' },
  { id: 'pr-head-checked-on-every-event', from: 'if [ "$EVENT_NAME" = "pull_request" ] && [ "$head_sha" != "$PR_HEAD" ]; then', to: 'if [ "$head_sha" != "$PR_HEAD" ]; then' },
  // a check run is posted only when its state or text changed
  { id: 'repost-unchanged', from: 'if [ -n "$latest" ] && [ "$latest" = "$want" ]; then', to: 'if false; then' },
  { id: 'dedupe-ignores-text', pairs: [['"pending" end), (.output.summary // "")] | @json', '"pending" end), ""] | @json'], ["'[$c, $s]'", "'[$c, \"\"]'"]] },
  { id: 'dedupe-ignores-state', pairs: [['[(if .status == "completed" then (.conclusion // "") elif .status == null then "" else "pending" end), ', '["", '], ["'[$c, $s]'", "'[\"\", $s]'"]] },
  { id: 'dedupe-compares-link', pairs: [['(.output.summary // "")] | @json', '(.output.summary // ""), .details_url] | @json'], ["--arg s \"$text\" '[$c, $s]'", "--arg s \"$text\" --arg u \"$RUN_URL\" '[$c, $s, $u]'"]] },
  { id: 'dedupe-in-progress-as-conclusion', from: '(if .status == "completed" then (.conclusion // "") elif .status == null then "" else "pending" end)', to: '(.conclusion // "")' },
  { id: 'posted-in-progress', from: '-f status=completed -f conclusion="$verdict"', to: '-f status=in_progress' },
  { id: 'pending-posted-completed', from: '-f status=in_progress', to: '-f status=completed -f conclusion=neutral' },
  { id: 'text-not-cut', from: 'text=${text:0:140}', to: 'true' },
  // the verdict run: red on a failure, green on success and while pending,
  // without a cancel of its own run and without waiting
  { id: 'verdict-pending-red', from: 'the check run ${GATE} stays pending."\n              exit 0\n', to: 'the check run ${GATE} stays pending."\n              exit 1\n' },
  { id: 'verdict-pending-unnamed', from: 'is pending on ${head_sha}: ${overall_text}.', to: 'is pending on ${head_sha}.' },
  { id: 'verdict-pending-cancels', from: '            pending)\n', to: '            pending)\n              gh api -X POST "repos/${REPO}/actions/runs/777/cancel" || true\n' },
  { id: 'verdict-pending-waits', from: '            pending)\n', to: '            pending)\n              sleep 1\n' },
  { id: 'verdict-failure-green', from: '              echo "::error::The release gate fails on ${head_sha}: ${overall_text}"\n              exit 1\n', to: '              exit 0\n' },
  { id: 'verdict-success-red', from: '            success)\n              exit 0\n', to: '            success)\n              exit 1\n' },
  { id: 'every-run-verdict', from: '          if [ "$EVENT_NAME" != "pull_request" ]; then\n            exit 0\n          fi\n', to: '' },
  // a pull_request run never ends green without judging
  { id: 'closed-pr-green', from: '              echo "::error::Pull request #${PR} is not open; this pull_request run judges nothing and fails."\n              exit 1\n', to: '              exit 0\n' },
  { id: 'error-leaves-pass', from: 'post "$GATE" failure "the evaluation stopped', to: 'post "$GATE" success "the evaluation stopped' },
  { id: 'no-exit-trap', from: 'trap on_exit EXIT', to: 'true' },
  { id: 'base-any', from: 'if [ "$base_ref" != "main" ]; then', to: 'if false; then' },
  { id: 'pr-number-leading-zero', from: "            '' | 0* | *[!0-9]*)", to: "            '' | *[!0-9]*)" },
  { id: 'closed-judged', from: 'if [ "$state" != "open" ]; then', to: 'if false; then' },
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
  'overall-failures-ignored': 'a failed release review fails',
  'overall-pending-ignored': 'a pending manual run ends green',
  'overall-without-release-review': 'no release review is pending',
  'overall-without-security-review': 'no Cloudflare security review is pending',
  'items-not-posted': 'both items on the head pass',
  'record-none-as-success': 'no release review is pending',
  'record-none-as-failure': 'a verdict run without the records is pending and ends green',
  'record-fail-as-success': 'a failed release review fails',
  'record-fail-as-pending': 'a verdict run with a failed and a missing record is red',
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
  'record-first-page-only': 'both items on the head pass',
  'record-read-failure-ignored': 'a failed read of the statuses fails closed',
  'pr-release-check-removed': 'a pull_request run of a head Staging (case variant) fails without a check run',
  'pr-release-check-case-insensitive': 'a pull_request run of a head Staging (case variant) fails without a check run',
  'pr-release-check-any-head': 'a pull_request run of a head Staging (case variant) fails without a check run',
  'pr-release-check-any-repo': 'a pull_request run of a head repository in another case fails without a check run',
  'pr-head-unchecked': 'a pull_request run whose event head is older than the pull request head judges nothing and fails',
  'pr-head-checked-on-every-event': 'both items on the head pass',
  'repost-unchanged': 'both items on the head pass',
  'dedupe-ignores-text': 'a changed overall text is posted again alone',
  'dedupe-ignores-state': 'a changed overall conclusion is posted again alone',
  'dedupe-compares-link': 'check runs with the link of an earlier run are not posted again',
  'dedupe-in-progress-as-conclusion': 'an overall check run in progress is followed by the verdict',
  'posted-in-progress': 'both items on the head pass',
  'pending-posted-completed': 'a pending manual run ends green',
  'text-not-cut': 'static',
  'verdict-pending-red': 'a verdict run without the records is pending and ends green',
  'verdict-pending-unnamed': 'a verdict run without the records is pending and ends green',
  'verdict-pending-cancels': 'a verdict run without the records is pending and ends green',
  'verdict-pending-waits': 'static',
  'verdict-failure-green': 'a failing verdict run fails its job',
  'verdict-success-red': 'a passing verdict run passes its job',
  'every-run-verdict': 'a failing manual run ends green',
  'closed-pr-green': 'a pull_request run of a closed pull request fails without a check run',
  'error-leaves-pass': 'a failed read of the statuses fails closed',
  'no-exit-trap': 'a failed read of the statuses fails closed',
  'base-any': 'a manual run on a base Main writes nothing and ends green',
  'pr-number-leading-zero': 'a pull request number with a leading zero (070) fails without a check run',
  'closed-judged': 'a closed pull request gets no check run',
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
