# Contributing

**Wait-endpoint exception:** API endpoints whose purpose is to wait for an event or status change (including long polling) are exempt from the 100ms response deadline. Their HTTP request may remain open for that wait; it must not be cut off at 100ms or fail review or CI solely because of that duration. This exception applies to the response-deadline rules throughout this document. Every individual wait request must be logged with its actual waiting duration; the response-deadline exception does not remove this documentation duty. All other quality requirements remain applicable. It does not permit forwarding a known endpoint. This is a rule clarification; implementing wait endpoints is separate work.

## Affected tests and response times

The rule is defined once, in DFXswiss/agent:
[What a pull request tests and measures](https://github.com/DFXswiss/agent/blob/develop/images/harness/RULES.md#what-a-pull-request-tests-and-measures).
Here it means:

- The list of the endpoints is `docs/response-times.csv`.
  `node scripts/response-times/check.js` names the rows that are due for a
  release, with `--base origin/develop` those of a change; the light check
  `test` runs the latter and `Release source branch` the former.
- `node scripts/response-times/measure.js ['<endpoint>' ... | --base <commit>]`
  measures them after `npm run build`. The rows `ANY ...` go to a local
  upstream that answers at once, so their time holds only the route and the
  forwarding.
- For a release a value may also come from the log of staging or Production:
  `node scripts/response-times/update.js <log>`.
- The rule also says when a row may be ignored until a time (its last column
  `ignored_until`). Set and end it with
  `node scripts/response-times/update.js --ignore '<endpoint>' 2027-01-10T00:00:00Z`
  and `--unignore '<endpoint>'`.

## Deviating From These Rules

These guidelines are binding. A pull request that knowingly does not meet one of
them must say so **explicitly in its description**, naming the rule it departs
from and the reason. An undeclared deviation is not a discussion point — the
pull request is rejected.

A declared deviation is the reviewer's call: they may accept it or refuse it at
their own discretion. Declaring one is not the same as being granted one.

## Review

Reviewers follow [REVIEW.md](REVIEW.md). A standard review starts with whether
this file was applied fully and correctly.

## Build & Test

Use `npm start` for a one-command local start. It starts a loopback HTTP stub and then this process; setting `BACKEND_URL` uses that upstream HTTP backend without starting the stub. This convenience command does not replace the test suite, which remains the seven bash commands documented below.

This process is a NestJS application in TypeScript. Production code lives in
`src/` (one Nest module per concern) and is compiled to `dist/` with
`npm run build`; `src/main.ts` is the process entry. The test suite runs
against the compiled `dist/`. `npm start` and the test suite need `npm ci`
first (it installs `c8` and `typescript`); `npm start` and the scripts that
need `dist/` build it. Where this file says `server.js` behaviour, it means the
behaviour of the process in `src/`.

The 100% coverage gate applies to all production TypeScript in `src/`. c8 measures the compiled `dist/**/*.js` and reports it against `src/` through the source maps. The `scripts/` directory contains local start helpers, the script that renews `docs/response-times.csv` (its tests run in `bash test/test-offered-routes.sh`) and the scripts that start one heavy test run and enter its result (their tests run in `bash test/test-a38-guard.sh`) and is not copied into the Docker image, so c8 excludes `scripts/**`. The root gate also excludes `packages/**`: packages/core has its own 100% gate on its TypeScript sources (`packages/core/.c8rc.json`, run by `test/core-suite.sh` inside `bash test/test-server.sh`), and it is not copied into the Docker image either. Production code in `src/` must not be excluded, and production code must not be listed in `--exclude`.

The complete c8 exclude list is:

```text
--exclude='test/**' --exclude='coverage/**' --exclude='node_modules/**' --exclude='scripts/**' --exclude='packages/**'
```

`test/**` also covers the tooling under `test/shadow/` (the shadow comparison
of the database routes, `test/shadow/compare-master-data.js`): like
`scripts/`, it is not copied into the Docker image and is not production code.

The required suite is the GitHub Actions job `test`. It runs `npm ci`, then
`bash test/test-server.sh` (behaviour pins **and** the 100% coverage gate),
`bash test/test-offered-routes.sh` (usage catalog vs the served-path
allowlist, and the tests of `scripts/response-times/`, which also fail when
`docs/response-times.csv` lacks an endpoint of the code), the checks of the
response times and the heavy test runs a pull request touches ("Affected tests
and response times"), `bash test/test-release-source-branch.sh`,
`bash test/test-release-ancestry.sh` (the cases of
`scripts/release-ancestry.sh` on synthetic histories),
`bash test/test-auto-release-pr.sh`, `bash test/test-a38-guard.sh`, and
`bash test/test-release-environments.sh`.
The job has `timeout-minutes: 3` (see "CI runs" for the chain limits), and
every other job that starts by itself has a limit under 10 minutes. This repository's only heavy suite is `db routes pg` (by hand, see "CI start rule"); the full-stack E2E of
the product runs on demand in the public app repository (its CONTRIBUTING.md,
"Tests on demand"), with this repository's head of a branch or a pull request
as override.
Employees are not required to run it locally; those seven commands and those two checks are the
local equivalent (`npm ci` first if `c8` or `yaml` is missing; `jq` is needed
by the CI start rule test). A pull request runs `test` only after the Review 1
record of its head; see "CI start rule" below. No label starts a heavy suite; there is no
`ci:full` label.

```bash
bash test/test-server.sh
bash test/test-offered-routes.sh
bash test/test-release-source-branch.sh
bash test/test-release-ancestry.sh
bash test/test-auto-release-pr.sh
bash test/test-a38-guard.sh
bash test/test-release-environments.sh
```

The suite of the shared core package `packages/core` is `test/core-suite.sh`
(build, unit tests with its own 100% coverage gate, architecture check and the
pins of its publish workflow). It runs inside `bash test/test-server.sh` as
that script's last arm `core_package`, so the `test` job and `npm test` run it
with the seven commands above. It is named `core-suite.sh`, not `test-*.sh`,
because it is no command of its own in that list; run it alone with
`bash test/core-suite.sh`.

The light job `test` starts no service (CI start rule), so its
`bash test/test-server.sh` skips `test/db-routes.pg.test.js` (arm
`db_routes_pg`) with a notice, as does every run without `TEST_SQL_HOST`. The
heavy suite `db routes pg` (`.github/workflows/db-routes-pg.yml`, only
`workflow_dispatch`) starts a `postgres:17` service, sets `TEST_SQL_HOST` and
the other `TEST_SQL_*` variables and runs `bash test/test-server.sh`, which
then also runs that test against a real Postgres.

For the heavy test runs the rule stands in
[DFXswiss/agent](https://github.com/DFXswiss/agent/blob/develop/images/harness/RULES.md#what-a-pull-request-tests-and-measures).
Only here:

- List: `docs/test-results.csv`. Definition of the runs: `test/heavy-runs.json`;
  the arm `heavy_runs` of `test/test-a38-guard.sh` fails when a heavy test
  belongs to no run or a file of `src/` to no topic and is not `central`.
- Start: `node scripts/heavy-runs/run.js 'db routes pg'`. It needs
  `npm ci` and Docker. Enter the result:
  `node scripts/heavy-runs/enter.js <log>`.
- Check: `node scripts/heavy-runs/check.js` names the runs that are due for a
  release, with `--base origin/develop` those of a change; the light check
  `test` runs the latter and `Release source branch` the former.
- Ignore a row until a time:
  `node scripts/heavy-runs/enter.js --ignore '<name>' 2027-01-10T00:00:00Z`,
  and end it with `--unignore '<name>'`.

Every production TypeScript file must stay at **100% statement, branch,
function and line coverage**. CI enforces this with `c8 --check-coverage`
(see `.c8rc.json`: `--all --include='dist/**/*.js' --exclude='test/**' --exclude='coverage/**' --exclude='node_modules/**' --exclude='scripts/**' --exclude='packages/**'`,
and 100 on all four metrics). A result below 100% on any metric turns the
`test` job red. `dist/` is the build output of `src/` (`tsconfig.json`:
`rootDir` `src`, `outDir` `dist`, source maps on), so `--all` plus that
include/exclude pulls every new `*.ts` file in `src/` into the report at 0%
until tests exist. Production code must not be listed in `--exclude`;
`scripts/` remains the documented exception exclude, and `packages/**` is
excluded only because packages/core has its own 100% gate
(`packages/core/.c8rc.json`, all four metrics, enforced by
`test/core-suite.sh`, arm `core_package` of `bash test/test-server.sh`).

### CI start rule

No CI before Review 1. The CI start rule applies to every
workflow of this repository:

1. On a pull request no run that takes a runner starts before a Review 1
   record for its **current head** exists for that pull request: no light
   check, no control workflow (`Release source branch`, analysis, review
   bots, notices), nothing started by a controller of the platform. This
   holds for drafts and for pull requests that are not drafts. The label `ci`
   does not lift this gate.
   A new commit voids it until a Review 1 record names the new head.
   The two exceptions are in item 5.
   The review process itself takes no runner of this repository: the Hub of agent.dfx.swiss reads the review records and the `local_ci` record of the head from the Agent database and reports its decision as the check run `agent/approval` (see "What still runs before Review 1").
   No comment starts a run, also not a release record comment of stage 3 of the release (Test and review protocol, below): `release gate` reads the records when it runs, on the release pull request's own events or by hand.
2. After that record only the light checks start by themselves, draft or
   not; the label `ci` is no condition.
3. A heavy suite starts only by hand (`workflow_dispatch` by a person or on a
   person's explicit order). No suite is deleted; each stays runnable by hand.
4. A newer commit cancels everything of the older one at once (the light
   group below). No deploy run in progress is cancelled: `front-api DEV`, `front-api PRD` and `core publish` have no group, so every run goes to its end; `front-api STG` queues in its group `front-api-stg`, where GitHub keeps one waiting run and a newer run (push or dispatch) replaces a still waiting one, and the last run of the group publishes its commit; a dispatch from a ref other than `staging` can replace the waiting push run and then fails its branch check, so the workflow is then run again on `staging`.
   No workflow trigger has a `paths` or `paths-ignore` filter: on a release pull request or a pushed branch, a newer commit that drops every matching change would start no newer run, and the run of the older commit would not be cancelled.
   The cancellers have four limits, each described with the canceller below: (1) a pull request with a merge conflict starts no `pull_request` run, so closing it fires no canceller; (2) a newer commit on `develop` or `staging` that leaves a release pull request conflicted starts no newer run there, so its older runs go on to their end; (3) a skip instruction in a commit message (`[skip ci]`, `[ci skip]`, `[no ci]`, `[skip actions]`, `[actions skip]`, or the trailer `skip-checks: true`/`skip-checks:true`) skips the cancellers of that commit, in the head commit of a pull request the close canceller too; (4) a branch created before this rule has no canceller and the old group until `develop` is merged into it once.
5. Two exceptions, and no other:
   - The release pull requests `develop` → `staging` and `staging` → `main`,
     opened by the release automation from this repository's own branches.
     By the rules of this repository they get no review records, so they
     keep their light checks automatically, with no Review 1 record and no
     label.
   - Second, narrow exception, a fail-closed exception submitted to the owner for confirmation: a non-release pull request into `staging` or `main` runs `Release source branch`, which fails in its first step without checkout (about 10 seconds).
     Such a pull request is not allowed. No branch of this repository
     requires a status check today; once an admin applies README.md step 5,
     `Release source branch` is a required check of `staging` and `main`,
     and a skipped job would then count as passed and let it through. No
     runner-free way keeps it blocked, so the check runs there fail closed. Nothing else runs on it, with one bounded case:
     a head that is a case variant of `develop` or `staging` (for example `Develop` into `staging`) passes the job condition of `test`, because GitHub compares strings in expressions without case, and its first step, a case-sensitive bash check, fails it before any checkout. Such a pull request costs only the seconds of the failing first steps of `test` and `Release source branch`, and into `main` (a head `Staging`, or a base `Main`) also the seconds of `release gate`, whose verdict step fails it case-sensitively before it writes a check run, nothing else: no other run follows.

A Review 1 record for the head is the record of the first review run that a
session of agent.dfx.swiss gives with the operation `review.verdict` and its
clear half, naming this repository, the pull request's number and its current
head SHA, and that the Hub stores in the Agent database. It counts for the CI
start rule only without a merge blocker. Only a review record counts, never a
comment: a comment counts for nothing, also one that holds the review marker
`<!-- A38-REVIEW:v1 -->`. A head has at most one record per review run.
A head that only takes `develop` in and leaves the pull request's own change as it was reviewed keeps both reviews: the
Hub proves that and carries the records over to it ([the rule](https://github.com/DFXswiss/agent/blob/develop/docs/platform/adr/2930-a-review-stays-valid-when-the-head-only-takes-develop-in.md)).
No new review is needed there; the light checks must run and be green, and what this file asks for beside the reviews
stays. A conflict resolved in a code file needs new reviews.
A row of `docs/test-results.csv` or `docs/response-times.csv` the branch renewed before it took `develop` in stays
renewed when the newer row of `develop` replaced it, until the branch touches the run or the endpoint again; its own red
test result stays red.

**The Hub** of agent.dfx.swiss starts the light checks after Review 1; no
workflow of this repository does (ADR-871 of DFXswiss/agent, phase 3). After
the Hub stored the Review 1 record of the current head of an open pull
request into `develop` whose head is a branch of this repository, without a
merge blocker, draft or not, its flow dispatches
every light workflow on the head branch with the inputs `pr` and `head`, as
`gh workflow run <file> --ref <head branch> -f pr=<number> -f head=<head sha>`
does.
The Hub dispatches exactly the workflows that `lifecycle.light_workflows` of `.github/pr-guard.json` lists, `.github/workflows/test.yml` and no other, and passes exactly the inputs each declares among `pr`, `head` and `base`.
A person with write access may still start them by hand with `gh workflow run` (below).
The Hub dispatches nothing for a fork, for a pull request into another base
than `develop` (the dispatched run's group is its head branch, and only the
close of a pull request into `develop` uses that group) and for a back-merge
whose head is `develop`, `staging` or `main` in any case (the run would join
the push group of that branch). A dispatch is never skipped, because a skipped required check counts as passed.
When the branch moved between the Hub's check and the dispatch (`inputs.head` is not `github.sha`), the first step of `test`, before any checkout, fails the run: "the branch moved after the gate's check; post Review 1 for the new head".
This costs seconds of a runner only in that race; the newer commit needs its own Review 1 record.
The failed run starts no further run: no workflow of this repository has a `workflow_run` trigger, so nothing listens to a light run. The accepted cost of the race is exactly one `test` job that takes a runner for a few seconds (its first step fails before any checkout) and a red `test` check on the newer commit until its own Review 1 record gives the real run.

Where each run takes its workflow file from: a dispatch runs the file of the ref it names, so the Hub's dispatch of `test` runs the `test.yml` of the head branch. The canceller runs the file of the event's commit: on `push` the pushed commit, on `pull_request` closed the pull request's commit as for every `pull_request` event. A branch whose files lack the canceller therefore cancels nothing.
A pull request's own changes to workflow files take effect before Review 1: the `push` and `pull_request` runs of a commit use the workflow files of that commit, so a commit that adds or changes a workflow with `push` or `pull_request` triggers can start a run that takes a runner before any Review 1 record exists.
The claim that a dispatch reaching a moved head fails in its first step holds only while the new tip keeps that first step of `test`: a dispatch runs the workflow file of the branch's new tip, not the one the Hub checked.
Changes to workflow files (`.github/workflows/`) therefore need the review of a person before they are merged, also when no CI ran on them.
Skip instructions in commit messages (`[skip ci]` and the others listed in the canceller limits below) stop the cancellers; such markers must not be used in this repository.

Old branches and required checks: a branch created from `develop` before the light workflow had the inputs `pr` and `head` cannot take a dispatch with them, so the intended required check `test` does not run on that branch. Its pull request events use the workflows of the merge with `develop` (no run before Review 1).
For such a branch the owner's order is to take `develop` into it once (a merge of `develop`), then post Review 1 for the new head.

**How to start CI on a pull request:**

- Give the Review 1 record for the head. A pull request that is not a draft
  then gets its light checks from the Hub.
- On a draft the Review 1 record starts the light checks as on any other pull
  request; the label `ci` is no condition and starts nothing. No workflow
  triggers on `labeled` (it would take a runner when the label comes before
  Review 1).
- A person can start a light workflow directly at any time:
  `gh workflow run test.yml --ref <head branch> -f pr=<number> -f head=<head sha>`
  (or Actions → `test` → Run workflow with those inputs). Without the
  current head SHA as `head` the job fails in its first step (never skipped).
- A pull request from a fork gets no dispatch (its head branch is not in
  this repository). Its head is never pushed to a branch of this repository
  and never dispatched as it is: that would run the fork's workflows and
  scripts with this repository's rights and secrets. A person with write access takes the change into a branch of this repository by a new commit, only after a review confirms that no `.github/` change and no workflow or script change of the fork is taken over unreviewed.
  That branch gets its own pull request, and its CI follows the Hub.

**What still runs before Review 1:** no CI on a pull request into
`develop`. The one CI run is the second, narrow exception of
item 5, a fail-closed exception submitted to the owner for confirmation: a non-release pull request into `staging` or `main` runs `Release source branch`, which fails in its first step without checkout (about 10 seconds; limit 5).
A push to a
feature branch and the close of a pull request start `cancel older test run`, whose only job is skipped
(`if: false`, no runner). Not pull request runs: the push runs on
`develop`, `staging` and `main` (`test` about 1 to 1.5 minutes, limit 3;
`front-api DEV` and `front-api PRD` limit 4, `front-api STG` limit 2;
`Auto Release PR` on `develop` and `staging`, limit 4).

No comment and no finished run starts a workflow of this repository: no
workflow has an `issue_comment`, `schedule` or `workflow_run` trigger. The Hub
of agent.dfx.swiss reads the review records and the `local_ci` record itself,
judges A38 with its gate's check run `agent/approval` (it replaces
`A38 / report`). Draft and Ready are the author's: the Hub moves no pull
request between them, and nothing returns a pull request to draft by itself;
a Review 2 record with a merge blocker blocks the merge instead.

This rule holds for `release gate` (stage 3 of the release, below) as well; it is no exception.
A release record comment and a finished run of the heavy suite in DFXswiss/app therefore start nothing here: after the records are posted or the E2E run finished, a person runs the release gate again by hand (`gh workflow run release-gate-main.yml -f pr=<number>` from the default branch) or closes and reopens the release pull request.

Held runs: GitHub holds the `pull_request` runs of a pull request from a fork
for approval (the release pull requests, opened with `GITHUB_TOKEN`, start no
run at all; see the release pull requests below).
Until the Hub releases held runs itself (`release_held_runs`, ADR-871 of
DFXswiss/agent, phase 2), a maintainer with write access approves them
("Approve workflows to run"), for a fork's pull request only after its review
records exist.

Each workflow and its decision:

| Workflow | Starts on a pull request | Decision |
|---|---|---|
| `test` (`test.yml`), light | only by the Hub of agent.dfx.swiss (`workflow_dispatch` of the head) or a person, and on the release pull requests | no `pull_request` trigger for ordinary pull requests; `pull_request` only into `staging` and `main`, and its job checks the release head; push to `develop`, `staging`, `main`; no `labeled` trigger |
| `cancel older test run` (`cancel-light-test.yml`), canceller | on the close of a pull request, and on a push to other branches; its job is always skipped (no runner) | enters the light group so a newer commit or the close cancels the light run (not while a pull request has a merge conflict: GitHub then starts no `pull_request` run; skip instructions and branches created before this rule are further limits, see the canceller) |
| `Release source branch` (`release-source-branch.yml`), control | pull requests into `staging` and `main` only | it is the check that rejects (a required check once an admin applies README.md step 5; no branch requires a status check today) a non-release pull request into `staging` or `main`; skipped, it would count as passed, so it runs (fail closed) on every pull request there, the second, narrow exception of item 5 (a fail-closed exception submitted to the owner for confirmation); an ordinary pull request into `develop` never starts it |
| `Auto Release PR` (`auto-release-pr.yaml`), control | never (push to `develop`/`staging`, dispatch) | runs on a push to `develop` or `staging` and by hand; no pull request event |
| `front-api DEV` / `STG` / `PRD`, deploy | never (push, dispatch) | runs on a push to its branch and by hand; `DEV` and `PRD` have no group, so every run goes to its end; `STG` queues in its group `front-api-stg`: no run in progress is cancelled, a newer run (push or dispatch) replaces a still waiting run, and the last run of the group publishes its commit; a dispatch from a ref other than `staging` fails its branch check, so the workflow is then run again on `staging` |
| `core publish` (`core-publish.yaml`), deploy | never (push, dispatch) | runs on every push to `main` (no paths filter) and by hand; `build` then `publish`, which publishes the shared core package only when its version is new and refuses every branch except `main`; no group, so every run goes to its end |
| `release gate` (`release-gate-main.yml`), control | the release pull request `staging` → `main` (opened, synchronize, reopened; its verdict job); by hand from the default branch (its gate job); no comment and no schedule | job `if:` skips every other pull request and branch of a dispatch, except a case variant (GitHub compares the condition without case: a branch `Staging` into `main`, or `staging` into `Main`), whose `pull_request` run fails in the verdict step's case-sensitive release check and never ends green; it writes the check runs `release gate / <item>` and `release gate` on the head of a pull request into `main` only (Test and review protocol); it starts no run (its only Actions write, in the verdict job, is the cancel of its own run while the gate is pending), and its job-level queue per pull request number never cancels a run in progress |

Light checks of this repository:

- `test` (`.github/workflows/test.yml`): `npm ci`, the seven bash commands
  and the checks of the touched response times and heavy test runs above, the unit and pin tests of `server.js` with its c8 coverage gate, no
  service container, database, browser or Docker build. It has a limit of 3
  minutes and takes about 1 to 1.5 minutes.

Heavy suites of this repository: `db routes pg`
(`.github/workflows/db-routes-pg.yml`), the Postgres integration test of the
database routes (`test/db-routes.pg.test.js`), only by hand. The full-stack E2E of the product runs
by hand in the public app repository (its CONTRIBUTING.md, "Tests on
demand"). A new heavy suite is a workflow with `on: workflow_dispatch` (and
`workflow_call` if another manual workflow reuses it) only. A suite without a
canceller, like `db routes pg`, may keep its own workflow group
`${{ github.workflow }}-${{ github.ref }}`, so only a newer manual run on the
same ref cancels it. A suite that a push or the close of a pull request should
cancel gets a runner-free canceller like `cancel-light-test.yml` (push with
`branches-ignore: [develop, staging, main]` and `pull_request` closed,
`permissions: {}`, one job skipped by `if: false`, never a required check
name). Suite and canceller then carry the same literal group with
`cancel-in-progress: true`:

```yaml
concurrency:
  group: heavy-<suite>-${{ github.event_name == 'pull_request' && (github.event.pull_request.head.repo.full_name != github.repository || contains(fromJSON('["develop","staging","main"]'), github.head_ref)) && format('pr:{0}', github.event.pull_request.number) || github.head_ref || github.ref_name }}
  cancel-in-progress: true
```

`<suite>` is the suite's own fixed name. The key is the branch: a push to it
and the close of its pull request cancel a manual run on it. The close of a
pull request from a fork, or with head `develop`, `staging` or `main` (a
release pull request), gets the key `pr:<number>` instead, so it never
cancels a manual run on a branch of the same name. `github.workflow` differs
between the two workflows, and on a closed pull request `github.ref` is the
merge ref or, after a merge, the base branch, so neither may be part of the
key; the branch-only key `${{ github.head_ref || github.ref_name }}` is
refused. Such a canceller is listed in `test/ci-start-rule.test.js` in
`CANCELLER_KEYS` (`<file>:<job>`), `HEAVY_CANCELLERS` (canceller file to
suite file; the test checks that both exist and carry that group),
`TRIGGER_ALLOWLIST` (its exact triggers) and `EXACT_PERMISSIONS` (`{}`), and
not in `CANCELLERS`, which maps the cancellers of the light workflows to their
light group. A suite is started with
`gh workflow run <file> --ref <branch>` or in Actions → the workflow → Run
workflow.

Next to the workflow group, every job of a heavy workflow that takes a runner
has the same job-level group, so the heavy jobs of one branch run one after
the other, whichever suite they belong to:

```yaml
concurrency:
  group: heavy-runner-${{ github.head_ref || github.ref_name }}
  queue: max
```

`queue: max` lets the jobs wait in order; the default keeps only one waiting
job and cancels the older one. `cancel-in-progress` is not set there. A matrix
of a heavy job has `max-parallel: 1`. A job that calls a reusable workflow
(`uses:`) has no group of its own, because it would hold the group its called
jobs wait for; for the same reason no heavy job waits for another run of the
group, and no suite is named `runner`.

The workflows follow one pattern. A light workflow triggers on `push` to
exactly `develop`, `staging` and `main`, on `workflow_dispatch` with the
inputs `pr` and `head`, and on `pull_request` with `branches: [staging,
main]` and the types `opened, synchronize, reopened` only (no `labeled`, no
`ready_for_review`). Its job condition is true only for a push to those
branches, for a release pull request (base `staging` with head `develop`, or
base `main` with head `staging`, head repository this repository) and for a
dispatch. Its first step, `Require the dispatched head to be the branch head`,
runs before any checkout and fails a dispatch whose `inputs.head` is not
`github.sha`. That step has exactly the keys `name`, `env` and `run` (no `continue-on-error`, `shell`, `timeout-minutes` or `working-directory`), and neither the job nor the workflow sets `continue-on-error` or `defaults`, so nothing turns its failure into a pass.
On a `pull_request` event the first step repeats the release check of the job condition in bash, which compares case-sensitively: GitHub compares strings in expressions without case, so a head branch `Develop` or a base `Staging` passes the job condition; the step fails the run before any checkout unless base and head are exactly `staging` and `develop` or `main` and `staging` and the head repository is exactly this repository. The cost of such a case variant is stated in item 5.
A light job has no `needs`: a dependency that fails or is skipped would skip it, and a skipped required check counts as passed.
Every job and step condition of every workflow is checked as written, before any normalising: a value with `${{` counts only when it is exactly `${{ … }}`, because a padded or block-scalar template (`"${{ … }} "`, `" ${{ … }}"`, `|` with a template) becomes `format(…)`, which is always true.
The stable control workflow files are pinned as whole files in `test/ci-start-rule.test.js`: `cancel-light-test.yml` and `release-source-branch.yml`, each by the SHA-256 of its content with whitespace normalised, so any change to them, also of a comment, needs a visible update of that pin in the same pull request; `test.yml` keeps its structural checks.
The control workflow `release-gate-main.yml` is pinned the same way, and its step's behaviour runs against a fake `gh` in `test/release-gate-main.test.js` with a mutation matrix of its own (`RELEASE_GATE_MATRIX=1 node test/release-gate-main.test.js` prints it).
Which job runs what: the light job `test` runs `bash test/test-a38-guard.sh`, which runs `node test/ci-start-rule.test.js` and `node test/release-gate-main.test.js`, each with its cases and its whole mutation matrix, split over one worker process per CPU. The release gate's matrix runs, per mutation, only the static checks and the one case named for it in `CATCH` (`test/release-gate-main.test.js`), and a mutation that case no longer catches fails it; a new mutation names the case written for it. Both fit the limit of `test` (3 minutes); no part of them is a heavy suite. With a path argument (`node test/release-gate-main.test.js <workflow>`, `node test/ci-start-rule.test.js <dir>`) a file runs its checks and cases only.
A light job uses only the actions pinned exactly (name and commit) in `test/ci-start-rule.test.js`, today `actions/checkout` and `actions/setup-node` at the commits in `test.yml`; every other `uses:`, local and `docker://` ones included, and a reusable workflow at job level are refused, because a remote action can run a `pre:` hook before the fail-closed first step and change its environment through `$GITHUB_ENV` or `$GITHUB_PATH`, or start a container.
The workflow- and job-level `env` of a light job must equal an exactly pinned map in `test/ci-start-rule.test.js` (empty today), names and values, because inherited variables such as `BASH_ENV`, `ENV`, `SHELLOPTS`, `BASHOPTS`, `BASH_FUNC_*` or `PATH` would reach that first step.
No later step of a light job runs after a failed step, by a rule that does not depend on any event. A later step's condition (with `${{ }}` unwrapped, function names in any case) without a status function is allowed, because GitHub reads it as `success() && …`.
With a status function it is allowed only as exactly `success()` or a top-level conjunction that starts with `success() &&` (also `success() && (…)`, and the whole in parentheses); everything else is refused, for example `always()`, `Always()`, `cancelled()` (it runs after a failed first step when the run is then cancelled), `!success()`, `success() || true`, `always() == 1` or `always() && github.ref == 'refs/heads/main'`, except a cleanup step listed exactly in `test/ci-start-rule.test.js` (none today).
A condition that contains `${{` counts only when it is exactly `${{ … }}` with nothing before or after it, not even a space or the trailing newline of a `|` block scalar: GitHub keeps text outside the template, turns the value into `format(…)` without the implicit `success() &&`, and the step runs. Unbalanced parentheses are refused.
After one outer `${{ }}` around the whole condition is removed, a condition that still contains `${{` or `}}` anywhere, also inside a string such as `success() && '${{ always() }}'`, is refused: GitHub's template reader turns such a value into `format(…)`, drops the implicit `success() &&` and runs the step.
Its group is one string
per head branch, a pull request into a base other than `develop` keyed by its number (`release-pr:<number>`: the release pull requests, and any other pull request into `staging`, `main` or a feature base, which the Hub never dispatches) and a fork pull
request by its number (so a fork branch named like a branch of this
repository never cancels its runs). A pull request whose head is `develop`, `staging` or `main` is keyed by its number as well (`branch-pr:<number>`), so its close never cancels the push run of that branch.
The pull request keys (`release-pr:<number>`, `fork-pr:<number>`, `branch-pr:<number>`) use `:`, which Git forbids in branch names, so no branch shares a group with a pull request.
GitHub compares concurrency group names without case: branches whose names differ only in case share one light group and cancel each other's runs, so no two branch names may differ only in case, and no branch may be a case variant of `develop`, `staging` or `main` (for example `Develop`), whose runs would share the group of that long-lived branch.
Exception: a pull request that GitHub reports as conflicting starts no `pull_request` run, so closing it does not fire the canceller; its light run is then cancelled only by a push to its branch or by a newer dispatch of `test` on that branch (both use the branch's group).
Exception for release pull requests: GitHub starts no `pull_request` run while a pull request has a merge conflict, so when a newer commit on `develop` or `staging` leaves a release pull request conflicted, no `synchronize` run joins its groups (`test` in `release-pr:<number>` and `Release source branch` per pull request); the older runs go on to their end, and their check runs stay on the old head, where they count for nothing on the new one. The release pull request gets its runs again once the conflict is resolved.
Exception for skip instructions: a commit message with `[skip ci]`, `[ci skip]`, `[no ci]`, `[skip actions]` or `[actions skip]`, or the trailer `skip-checks: true` or `skip-checks:true`, skips the `push` and `pull_request` workflow runs of that commit (GitHub docs, "Skipping workflow runs"). In a pushed commit it skips that push's canceller, so the light run of the older commit is not cancelled; in the head commit of a pull request it also skips the pull request's `pull_request` runs, the close canceller included, so closing such a pull request cancels nothing. Such instructions must not be used in this repository.
Exception for branches created before this rule: their own commits carry the old `test.yml`, whose group is `test-<pull request number or ref>`, and no canceller, until `develop` is merged into the branch once. A run started there by hand runs in that old group, which neither the light group nor the canceller enters, so until that merge a newer commit or the close cancels no such run (the Hub's dispatch with the inputs `pr` and `head` cannot start such a branch's old light workflow).
The group:
`light-test-${{ github.event_name == 'pull_request' && (github.event.pull_request.head.repo.full_name != github.repository && format('fork-pr:{0}', github.event.pull_request.number) || github.base_ref != 'develop' && format('release-pr:{0}', github.event.pull_request.number) || contains(fromJSON('["develop","staging","main"]'), github.head_ref) && format('branch-pr:{0}', github.event.pull_request.number)) || github.head_ref || github.ref_name }}`
with `cancel-in-progress: true`. Its canceller (`cancel-light-test.yml`)
runs on `push` with `branches-ignore: [develop, staging, main]` and on `pull_request` with `types: [closed]`, so a newer commit and the close of a pull request both cancel its light run (within the two conflict limits above, and the limits for skip instructions and for branches created before this rule); it has exactly
the same group with `cancel-in-progress: true` and one job skipped by
`if: false`, whose name is no required check name (a skipped required check
counts as passed). A new light workflow is added to the light workflows the
Hub dispatches for this repository, gets its own canceller and is listed in
`test/ci-start-rule.test.js`.

Fail closed on the race: when the Hub's dispatch reaches a branch that moved
after its check, `test` on the newer commit is red (its first step fails),
never skipped, so it never counts as passed. That commit gets its own Review 1
record, whose dispatch gives the real run. A branch whose light workflow lacks
the inputs `pr` and `head` cannot take that dispatch (its old light workflow has
neither the inputs nor this step); take `develop` into it once.

`test/ci-start-rule.test.js` (arm `ci_start_rule` of
`test/test-a38-guard.sh`) parses every workflow with a YAML parser and fails
when any job can take a runner on a pull-request-related event
(`pull_request*`, `issue_comment`, `workflow_run`, `check_run`,
`check_suite`, `status`, `merge_group`) of an ordinary pull request: every
such job must be release-pull-request-only (the exact release condition;
`Release source branch` is the listed fail-closed exception) or skipped. It
pins the light job condition with the dispatch head check, the light trigger
set (with `workflow_dispatch` and the inputs `pr` and `head` the Hub sends),
the light and canceller groups (equal), that no job other than the owner of a
required check carries a required check name, the control steps and actions,
the deploy and serialized control groups, and the earlier rules (no service,
container, Docker, browser or workflow start outside the deploy notice; no
schedule or `workflow_run` outside control; no label other than `ci`). It
pins the complete trigger set of every workflow in an allowlist (push
branches, pull request bases and types, crons, `workflow_run` sources, input
names); an unlisted workflow may start only by hand, and no workflow may use
`status`, `check_suite`, `check_run`, `merge_group`, `pull_request_target` or
`pull_request_review`. It refuses the retired workflows of the old
in-repository gate and guard (`ci-after-review-1.yml`, `a38-guard.yml`,
`a38-pr-event.yml`) and any `workflow_run` that names `dfx pr guard`,
`a38 pr event` or `ci after review 1`. It refuses a heavy job without the
shared group `heavy-runner-<branch>` with `queue: max`, a matrix of a heavy job
without `max-parallel: 1`, and a group on a job that calls a reusable workflow.
It pins `release gate`
(`release-gate-main.yml`) exactly: its triggers, job conditions, permissions,
step env and per-pull-request queue; every workflow sets workflow-level
permissions, and only the release gate's gate and verdict jobs may write
check runs.
It evaluates the job condition of `test` against sample events, and the light
group of `test.yml` and its canceller (a push, a dispatch and the close of the
pull request of one branch share one group; a release pull request and a fork
pull request have their own). It pins the whole `run` text of the first step of `test` (equal to a constant after whitespace is normalised) and the job's `runs-on`, and runs that step as GitHub does, `bash --noprofile --norc -eo pipefail`, with `GITHUB_ACTIONS`, `GITHUB_SHA` and `RUNNER_OS` set as on a runner (a dispatch of an older or no head fails, a dispatch of
the branch head, a push and a release pull request pass, and a pull request whose base, head or head repository differs from a release pull request, also only in case, fails). It proves every
rule with a mutation matrix: each mutation alone, on a copy of the
workflows, must fail the check or a condition case
(`CI_START_RULE_MATRIX=1 node test/ci-start-rule.test.js` prints it). A new
workflow is added to one of its lists in the same pull request.

#### Default CI budget

All automatic CI triggered by one push to a branch or one pull request update must use **at most 10 runner-minutes in
total**. Sum the running time of all jobs across workflows, including parallel jobs and automatic follow-ups. Queue
time does not count.

Choose automatic checks by the risk of the change, the value of early feedback and the runner time they cost.
Prioritize fast checks that catch consequential failures and avoid duplicate work. Move all work beyond the budget to
manually triggered workflows. Required checks remain required even when run manually.

The measured pushes of `develop`, `staging` and `main` and how to reproduce a total are in
[docs/ci-runner-budget.md](docs/ci-runner-budget.md).

### CI runs

Every workflow runs on GitHub-hosted runners (`ubuntu-latest`, and
`ubuntu-24.04-arm` for the image builds); there is no self-hosted runner.
Every run that a pull request, a comment or a push starts
ends within ten minutes, together with the runs it starts and the waiting in
concurrency groups. Each job has a `timeout-minutes` that keeps it there:

- After a Review 1 record the Hub dispatches `test` (3): 3 minutes.
- A release pull request starts `test` (3) and `Release source branch` (5),
  in parallel: 5 minutes.
- A push to `staging` starts `test` (3; a newer push to the same branch
  cancels the older run), `front-api STG` (2, may queue: 2 + 2) and `Auto
  Release PR`.
- The release pull request into `main` starts the verdict job of `release
  gate` (6: it judges, and while the gate is pending it cancels its own run
  and waits at most 300 seconds for the cancel), which may queue behind a
  manual gate run of the same pull request (3): 9 minutes. A manual run of
  `release gate` (3) may queue behind a verdict run of the same pull request
  (6): 9 minutes. It writes the check runs `release gate / <item>` and
  `release gate`, a required check of `main` once an admin has set it (Test
  and review protocol).
- `test` and its canceller share one group per head branch (or release pull
  request); `Release source branch` has one group per workflow and pull
  request; all with `cancel-in-progress: true`: a newer
  commit cancels every run of the older one, and the run of the head is
  never cancelled, except while a pull request has a merge conflict: GitHub then starts no `pull_request` run, so the older runs of a conflicted release pull request go on to their end (see the canceller limits above). The deploy workflows and `Auto Release PR` cancel no run in progress: a group with `cancel-in-progress: false` holds one running and one waiting run, and a newer run replaces a still waiting one.
- `Release source branch` 5; `front-api DEV` and `front-api PRD` 4 (no
  queue); `Auto Release PR` 4 (may queue: 4 + 4); the canceller 1 (always
  skipped).
- A push to `main` (or a dispatch) starts `core publish`: `build` (4) then
  `publish` (4), 8 minutes, no queue.
- After a published image, the image jobs notify the deployment environment
  by `repository_dispatch`. That starts a run in another repository, outside
  this repository and outside these chains.

Required checks: no branch of this repository requires a status check today.
The rules of `develop`, `staging` and `main` hold only deletion,
non-fast-forward and pull request rules, no ruleset requires a status check,
and classic branch protection is off. README.md step 5, once an admin applies
it, makes only `Release source branch` a required check of `staging` and
`main`. `test` is intended to be required as well (on `develop`, and on
`staging` and `main` the run of the release pull request's head), but no
branch setting requires it yet; `lifecycle.required_checks` of
`.github/pr-guard.json` names it for the Hub, which is no branch setting. A
skipped job of a required check counts as passed, which is why `test` and
`Release source branch` run (fail closed) instead of being skipped. Both are
light or control checks; the CI start rule made no check optional. Until a
branch setting requires them, the review (REVIEW.md, item 2) and whoever
merges enforce them. Check runs belong to a commit, not to a pull request:
before its Review 1 record an ordinary pull request starts no `test` run
itself, but its head commit may already show a `test` check, for example a
run on another branch or pull request with the same commit, and GitHub may
then show it green.
Such a check does not count for the review or the merge: only a `test` run on that head dispatched by the Hub of agent.dfx.swiss or started by a person for that head counts (REVIEW.md, item 2).
The release pull requests
are opened by `Auto Release PR` with `GITHUB_TOKEN` as drafts, and GitHub
creates no workflow run for an event of `GITHUB_TOKEN`: the bot's `opened`
and every head the bot pushes start no `pull_request` run at all, so there
is no run to approve, also none of `test`, `Release source branch` or
`release gate`. A release pull request gets its runs only from an event of a
person: a person closes and reopens it (`reopened`), or a person's commit
lands on its head branch (`synchronize`); then `test` runs on the release
head (draft or not, no label needed), together with the other release runs.
Editing its title or body starts none of them.
Nothing leaves draft by itself (Draft and Ready are the author's; the A38
scope also excludes `staging` and `main`, `a38.exclude` in
`.github/pr-guard.json`), and marking it Ready starts no run. The order is: a person
closes and reopens the release pull request after the bot's last head; a real
`success` run of `test` on the head is awaited, the pull request is marked
Ready and merged under the merge conditions below (`staging` → `main` only
by a person).

A slow job is made faster, not given a higher limit. Each pushed branch has
a `test` group of its own (never one per commit): a newer push to the same
branch cancels the older run, and one commit that reaches `develop` and
`main` runs once per branch. Arm `ci_workflows` pins the exact limit of every
job and these groups.

The job that runs pull request code (`test`) reads no secret, gets a
read-only token (`contents: read`) and checks out without persisted
credentials; `Release source branch` also has a read-only token, reads no
secret and checks out without persisted credentials. No workflow starts on
a comment or on another workflow's run; the Hub of agent.dfx.swiss dispatches
the light workflows with its own credentials, outside this repository.

Every action from outside this repository is pinned to a full commit SHA.
Third-party actions carry their tag as a comment. Arm `ci_workflows` of
`test/test-a38-guard.sh` pins these rules, the pull request chain sums and the two queue sums.

## Git & PRs

- Branch from `develop`. Never commit directly to `develop`, `staging` or
  `main`.
- Feature branch names are short and unique. An 8-character work prefix plus a
  topic is fine. `feat/` and `fix/` prefixes are not required.
- Commit subjects: imperative mood, no trailing period.
- Commits must be GitHub-verified (signed with the author's GitHub-mapped
  identity). Do not rewrite already-pushed commits to re-sign.
- Open feature pull requests as drafts against `develop`.
- Squash-and-merge when merging to `develop`. GitHub's default squash message
  of a pull request with several commits holds the PR title and every commit
  message. A skip instruction in any of them (`[skip ci]`, `[ci skip]`,
  `[no ci]`, `[skip actions]`, `[actions skip]`, or the trailer
  `skip-checks: true`) would land in the `develop` commit and skip its push
  runs (`test`, `front-api DEV`, `Auto Release PR`), so whoever merges removes
  such markers from the squash message. After the merge, check that these
  push runs of the merge commit started, and start a missing one by hand.
- Release PRs (`develop` → `staging` and `staging` → `main`) are created
  automatically by `.github/workflows/auto-release-pr.yaml` — never open them
  manually. They are merged with a merge commit, never squashed or rebased.
- CI rejects a pull request into `staging` unless its head is this
  repository's `develop` branch, and one into `main` unless its head is this
  repository's `staging` branch (check name `Release source branch`). The
  check also rejects forks even if the branch has the expected name, and a
  release into `main` whose `staging` head carries a non-merge commit that is
  neither on `main` nor on `develop`.
- The same check judges `docs/response-times.csv` and `docs/test-results.csv`
  for a release into `main` ("Affected tests and response times"). It judges the moment it runs, so
  whoever merges re-runs an old run.
- The same check runs `scripts/release-ancestry.sh` on both release pull
  requests: head and base must have exactly one merge base, and a release into
  `main` fails when `main` has a commit outside the `staging` head that is no
  release merge of `staging`. GitHub judges a pull request against one merge
  base; with two (for example after `staging` was recreated from `main` while
  releases still went `develop` -> `main`) it may report a conflict for content
  that merges cleanly (DFXswiss/app#1854). GitHub starts no `pull_request`
  run while it reports a pull request as conflicting, so in that state the
  check has no run (a missing required check blocks the merge; it does not
  pass). The signal then is `auto-release-pr.yaml`: it runs the same script
  on every push to `develop` or `staging`, before it handles a pair, and its
  run fails loudly when the script does not hold. The
  repair the script prints is a merge commit built locally (`git merge
  origin/main` on a branch of `staging`, merged into `staging` through a pull
  request), because a pull request between the two branches on GitHub shows
  the same false conflict.
- Merging into `staging` publishes the `stg` image tag; merging into `main`
  publishes the production image tag, and that merge is a human decision.
  Publishing that tag is not the production rollout, which needs two valid
  approvals from whitelisted keys (Development and release workflow,
  Production rollout).
- Every job that reads a secret other than `GITHUB_TOKEN` names its GitHub
  environment (`production`, `staging` or `development`) and starts with a
  `Check publish branch` step that refuses every ref except that environment's
  branch. The publishing secrets live only in those environments once an admin
  has applied the GitHub settings listed in README.md (Release environments);
  until then they are repository secrets that any job can read.
- Every push to `main` also runs `core-publish.yaml`, which publishes the
  shared core package `@dfx.swiss/api-core` to npmjs once per version (a
  version already on npmjs is skipped): raise its version in the pull request
  that changes `packages/core` (packages/core/README.md, Versioning).

## Local CI report (A38)

Pull requests in this repository follow the A38 process.
The process is pinned at commit 3528240c62d72e8f50f8ec5ddda0c4d213f0f04a.
The standard is [docs/a38.md](https://github.com/DFXswiss/agent/blob/3528240c62d72e8f50f8ec5ddda0c4d213f0f04a/docs/a38.md).
The gate of the Hub of agent.dfx.swiss judges A38 with its check run `agent/approval`, which replaces `A38 / report`; no guard workflow runs in this repository.
The configuration is `.github/a38.json` and `.github/pr-guard.json`.
This page is a pointer to that process, not a copy of it.
Draft and Ready are the author's: the author marks the pull request Ready once the review record is valid and the required checks are green; `.github/pr-guard.json` keeps the lifecycle without auto-ready (`lifecycle.auto_ready` and `workflow_approval.enabled` are false).
Nothing returns a pull request to draft by itself: a Review 2 record with a merge blocker blocks the merge instead.

- A pull request lands complete or it does not land. Findings raised in review
  on your own pull request are fixed in that pull request — never deferred to a
  follow-up unless the reviewer grants that in writing on the pull request.
- A defect in code a pull request touches is reported with the same evidence
  whether the change introduced it or it was already there. Fixing versus
  deferring a pre-existing bug is a separate reviewer grant.

## Test and review protocol (A38)

This repository follows the A38 test and review protocol: the standard's
section "Test and review protocol" ([docs/a38.md](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#test-and-review-protocol))
and its ADR-1065 in `DFXswiss/agent`. This section is a pointer to that
protocol with this repository's row, not a copy of it. The protocol
complements the rules of this file and replaces none: "No CI before
Review 1" and "a heavy suite starts only by hand" (CI start rule, above)
hold exactly as written.

| Repository | Branches | Light checks of a feature pull request and their touched-test selector | Heavy suites (by hand; mandatory in stage 3) | Stage 3 heavy suites enforced by |
| --- | --- | --- | --- | --- |
| `DFXswiss/front-api` | develop, staging, main | `test` (the whole suite; its steps also require an entered result of every heavy test run and a response time of every endpoint the change touches) | the heavy test runs of `test/heavy-runs.json` (today `db routes pg`), and `Full-stack E2E` of the app at this head | `Release source branch` for a current result of every heavy test run in `docs/test-results.csv`; the check run `release gate` (with one check run `release gate / <item>` per item) for `Full-stack E2E` and the records, once it is a required check of `main` (admin setting below); until then the person who merges |

**Stage 1, feature pull request into `develop`.** After the Review 1 record
of the head the Hub dispatches `test`, which runs the whole light suite
(the seven bash commands of Build & Test) on every pull request. There is no
selection, so every light test the change touches runs, whatever the change:
fail closed by construction. The heavy tests of this repository are the runs
of `test/heavy-runs.json` (today `db routes pg`, against a real Postgres):
the change's author starts a touched run locally and enters its result in
`docs/test-results.csv` (see "For the heavy test runs" above), and the step
`Results of the touched heavy test runs` of `test`
(`node scripts/heavy-runs/check.js --base origin/develop`) fails while a run
the change touches has no current result. The heavy test that a change of an
offered route touches is the frontend E2E of `offered-routes.json`, which
runs in the app repository's `Full-stack E2E`. It stays a manual start and
runs at the latest in stage 3.

**Stage 2, release pull request `develop` -> `staging`.** Only the light
checks of the release pull request's own run (`test`, `Release source
branch`), as before. No review records and no heavy suite.

**Stage 3, release pull request `staging` -> `main`.** Before every merge, on
exactly its head:

1. the light checks `test` and `Release source branch` (required checks of
   `main`, as before); on a release into `main`, `Release source branch` also
   fails while a heavy test run of `test/heavy-runs.json` has no current
   result in `docs/test-results.csv` (`node scripts/heavy-runs/check.js`), so
   those runs are enforced by it, not by `release gate`;
2. the heavy suite: a person starts `Full-stack E2E` of the public app
   repository for this head, for example
   `gh workflow run full-stack-e2e.yml --repo DFXswiss/app --ref develop -f branch=staging -f front_api=<head sha>`;
   only a run on the release stack counts: the input `branch` is `staging`,
   no override of app, wallet-api or the API, front-api either not
   overridden or overridden with exactly the head, and its job
   `Resolve heads` logged `Branch staging: app <sha>, API <sha>,
   wallet-api <sha>, front-api <head>` (the gate reads the step's input
   lines and that line from the log, and any other run is no evidence);
   the newest such run (of any status, ordered by the start of its newest
   attempt, so a re-run counts as new), started by hand (event `workflow_dispatch`,
   never a `pull_request` run) in the app repository itself from its
   `develop`, `staging` or `main`, decides. A run's `head_branch` also
   carries a tag name (a run started with `--ref refs/tags/staging` shows
   `staging`), and such a tag can point at a commit with any workflow file;
   so a run counts only when the compare of its commit with
   `refs/heads/<head_branch>` of the app repository says `identical` or
   `ahead` (the commit is on that branch). Any other status, or a failed
   compare, makes the run no evidence. The deciding run must be completed and
   have succeeded: a later failed or cancelled release-stack run withdraws an
   earlier success, and so does a later one that is still queued or in
   progress, also a re-run of the deciding run. A run's stack is the one its
   newest attempt resolved; while that attempt has resolved none, a run not
   completed counts as pending, and a completed run counts when an earlier
   attempt resolved the release stack (a re-run cancelled before
   `Resolve heads` still withdraws). A completed run that never resolved its
   heads tested nothing and is no evidence. The item `release gate /
   Full-stack E2E` is pending with "not started - start by hand: gh workflow
   run full-stack-e2e.yml --repo DFXswiss/app --ref staging -f
   branch=staging" while there is no such run (a printed hint: the gate
   starts nothing; the input `branch` defaults to `develop`, whose run never
   counts, and `front_api` stays empty, which resolves the head of
   `staging`, the release head), pending with
   "running (attempt N)" while the deciding run is queued or running, success
   when it completed with `success`, every job of its newest attempt
   succeeded and that attempt has the suite's summary job named exactly
   `Full-stack E2E (branch staging, app <sha>, api <sha>, wallet-api <sha>,
   front-api <this head>)` with the commits of the resolved line (the job
   `result` of `full-stack-e2e.yml`), and failure ("failed: <conclusion>;
   start a new run by hand", or "failed: no summary job of the release
   stack") otherwise, until a newer run decides;
3. the release review: one review run of the diff between `main` and the
   head, posted on the release pull request without the A38 review marker
   (so it is no review record, and item 5 of the CI start rule holds), naming the head and reporting no defect, with the release review
   record below;
4. the Cloudflare security review of the range from the tip of `main` to the
   head, after the organization's internal security-audit procedure, posted
   on the release pull request with the head, the range and the result, and
   with the Cloudflare security review record below. Proposed pass criterion
   (waiting for the owner's confirmation): the run is complete, both
   validators passed, and no confirmed finding of severity critical, high or
   medium whose root cause the range introduced or changed is open on the
   head.

A new head needs 2, 3 and 4 again (the security review over the added commits
only), with records that name the new head.

**Release records.** A record is one machine-readable marker in a comment on
the release pull request, exactly in this form (one marker per comment,
exactly the keys `kind`, `head` and `result`; `kind` exactly
`release-review` or `cloudflare-security-review`, `head` a 40-hex SHA,
`result` exactly `pass` or `fail`; any other value makes the comment
malformed). The gate validates these values before anything else reads
them, and it never prints comment text into its log or a check run: only
the validated values, the GitHub login and fixed texts.

```text
<!-- A38-RELEASE-RECORD:v1 {"kind":"release-review","head":"<40-hex head SHA>","result":"pass"} -->
<!-- A38-RELEASE-RECORD:v1 {"kind":"cloudflare-security-review","head":"<40-hex head SHA>","result":"pass"} -->
```

A record counts only when all of these hold:

- its poster is a human GitHub user (account type `User`); no bot or App
  counts, also not the platform App `dfx-agent[bot]`;
- records count only from logins in the Actions repository variable `A38_RELEASE_RECORDERS`,
  which only an admin can change (Settings → Secrets and variables →
  Actions → Variables): a JSON array of logins (`["alice","bob"]`) or logins
  separated by commas (`alice, bob`), compared without case. Unset, empty or
  malformed (any entry that is no login) lets no record count. No file of any
  branch counts: `develop` can be changed by pull requests of agents, so a
  list in the repository would not hold. The list exists because the
  platform's agent accounts are users of type `User` with write access;
- the poster has `write`, `maintain` or `admin` permission (the gate reads
  it with the API). Only an answer whose status is
  exactly HTTP 404 means "no collaborator" (the record does not count); any
  other failure of that read decides nothing: both record items fail, and no
  older record counts in its place.

The gate reads the comments in their order (time, then id). A clean record
is an unedited comment, not posted through an App, that counts as above and
names this head. Per kind, each listed recorder's newest entry counts. An
entry is either a clean record (`pass` or `fail`) or a taint of that
recorder (below), which counts as "blocked" for both kinds at its place. A
kind passes only when no recorder's newest entry is a `fail` or "blocked",
and at least one recorder's newest entry is `pass`. Its item (`release gate
/ release review`, `release gate / Cloudflare security review`) is success
then, failure with the fixed reason when a newest entry is a `fail` or
"blocked" (or the recorder variable lists no valid recorder), and pending
("not recorded yet") while no counted record exists. Another
recorder's `pass` never overrides a `fail` or a block; a recorder corrects
their own record, and lifts their own block, with a newer clean record of
each kind.

A taint is any comment of a listed recorder (`A38_RELEASE_RECORDERS`) on the
release pull request that was edited (`updated_at` differs from
`created_at`) or posted through an App (`performed_via_github_app` is set),
whatever it shows now: the API cannot show the old body, so an edit may have
removed or broken a newer `fail` record, and an older `pass` must not count
again ("edited record - post a new record comment"). An unedited comment of
a listed recorder that names the marker `A38-RELEASE-RECORD:v1` but holds no
record that parses (no or several markers, broken JSON, other keys, or any
occurrence of the marker name that is not part of the one exact record, such
as `<!-- A38-RELEASE-RECORD:v1 { -->` next to a valid record) is a taint as
well ("malformed record - post a new record comment"). A taint is that
recorder's "blocked" entry for both kinds; the same recorder lifts it with a
newer clean record of each kind. Comments of anyone else
neither count nor block: the repository is public, and a stranger must not
be able to block a release by posting and editing a comment. The record
states the poster's result of that review; the gate does not judge the
review's content.

**The release gate.** The workflow `release gate` (`release-gate-main.yml`)
judges stage 3 on the head and writes one check run per item on that
commit, `release gate / Full-stack E2E` (item 2), `release gate / release
review` (item 3) and `release gate / Cloudflare security review` (item 4),
each `success`, `failure` or pending (a check run in progress), and the
overall check run `release gate`, the required check: `success` only when
every item is `success` and the head is this repository's `staging`,
`failure` when any item fails (or the head is another one), pending
otherwise. Each check run links the run that decides it (else the gate's
run); its text is fixed, printable ASCII and at most 140 characters. The
items are posted first and the overall check run last. An evaluation that
stops before it judged posts the overall check run as `failure`. Its gate
job (`release gate evaluation`) runs only by hand from the default branch
(`gh workflow run release-gate-main.yml -f pr=<number>` dispatches the
default branch; a dispatch with `--ref` of another branch judges nothing,
since it would run that branch's copy of the file). Its verdict job
(`release gate verdict`) runs on the release pull request into `main`
(opened, synchronize, reopened). Nothing else starts the gate: no comment,
no schedule and no finished run (develop's trigger rule, "CI start rule"
above). A record comment and a run in the app repository therefore start
nothing here: after the records are posted or the E2E run finished, a person
runs the gate again by hand or closes and reopens the release pull request,
and only that new judgement picks up the records or the new run of the heavy
suite (a later failed or running run withdraws a success only then).
It posts a check run only when its state or its text differs from the
newest check run of that name on the head, so a repeated run adds no check
run to an unchanged head (GitHub caps the checks of one commit). An item that links
a run of its own (the deciding `Full-stack E2E` run) compares that link too,
so "running (attempt N)" or "failed: ..." never keeps the link of a run that
no longer decides; a check run that links the gate's own run does not
compare the link, since every run of the gate has another one. A head the gate
never judged has no check run `release gate`, which blocks the merge while
the check is required. On a `pull_request` event the verdict job never ends
green without judging once it runs: a closed pull request, or a case variant
of the release pull request that passes the job condition (`Staging` into
`main`, `staging` into `Main`, compared case-sensitively in the step), fails
the job. A pull request into `main` from any other head does not run the
verdict job at all: its job condition skips it, and GitHub counts a skipped
required workflow as passed. Such a pull request is failed by the second
required workflow, `Release source branch` (admin settings below), and it
gets no check run `release gate`, so the required check stays missing. This
also covers a crafted pull request into `main` whose head is the release
head's commit under another branch name: its skipped gate run is green on
that commit, but `Release source branch` runs on it too and fails on the
same commit (case "Crafted pull request on the release head's commit"
below). It starts no heavy suite, checks out nothing and runs no code of the
pull request. No job is named like a check run of the gate (a skipped job of
that name would count as passed), and no workflow, job or check name carries
the protocol's name. Every trigger judges one pull request in the job-level
group `release-gate-main-pr-<number>`, which never cancels a run in
progress; the gate job judges the pull request of its input `pr`, and the
verdict job joins the same group. It shares no group with the
heavy suite. Item 1 stays with the required checks `test` and `Release
source branch`.
The verdict job ends the release pull request's own run (`pull_request`) by
the overall state, so that run's result carries the verdict: green only on
`success`, red on a `failure`, and while the gate is pending it cancels its
own run through the API (`actions: write`, which only this job has), so the
required workflow shows "cancelled", never success; if the cancel fails or
does not land within 300 seconds, the job fails. Such a run judges exactly
the head of its event and fails without judging when the pull request has
moved on (the run of the new head decides); manual runs end green and leave
the verdict in the check runs. Once stage 3 holds, a
person re-runs that failed or cancelled `pull_request` run (Actions → the
run → Re-run jobs) or a new head starts a new one. Nothing becomes mergeable
earlier than before: a pending gate never passes the required workflow.

The release pull request has no such run by itself: the release automation
opens it with `GITHUB_TOKEN`, and GitHub starts no workflow for an event
caused by `GITHUB_TOKEN`, so neither its opening nor a head that the bot
pushes with that token (a push to `staging` by `GITHUB_TOKEN`) creates a
`pull_request` run of this gate, and there is nothing to re-run. The order on
the release pull request into `main` is therefore:

1. A person creates an event on the current head: close the release pull
   request and reopen it (`reopened`), or a new commit that a person brings
   to `staging` (`synchronize`). Editing its title or body does not do it:
   this gate starts on `pull_request` only for `opened`, `synchronize` and
   `reopened` (`test/ci-start-rule.test.js` pins that set), and a workflow
   that a ruleset requires runs only on those three types as well. The run
   of that event judges the head; it is cancelled while stage 3 is pending
   and fails when an item failed.
2. The evidence and the records come in: the heavy suite runs, the release
   review and the Cloudflare security review are posted with their records.
   Nothing starts the gate on them: after the records are posted or the E2E
   run finished, a person runs the gate by hand (`gh workflow run
   release-gate-main.yml -f pr=<number>`) to update the check runs.
3. A person re-runs that `pull_request` run (Actions → the run → Re-run
   jobs), or closes and reopens the release pull request for a new one. Its
   result is the verdict the required workflow of `main` reads.

The same holds after every head the bot pushes: a person closes and reopens
the release pull request to get a `pull_request` run of that head (only
close and reopen, or a new commit, starts it; "CI runs" above states the
same for `test`).

Forging, stated plainly: any account that can push a branch to this
repository can add a workflow to that branch that writes a `success` check
run or status named `release gate` on the release head, and GitHub
shows its source as GitHub Actions, the same as the real gate. The expected
source GitHub Actions does not tell the two apart. Rule j of
`test/ci-start-rule.test.js` and the default-branch-only dispatch bind only
the reviewed files, never a branch's own workflow file. The check run alone
therefore does not hold against a writer.

Admin settings, all required:

1. In the ruleset of `main`, rule "Require status checks to pass", the check
   `release gate` with the expected source GitHub Actions (README.md,
   Release environments, step 7), instead of the former `Release gate
   (main)`. The item check runs `release gate / <item>` are information and
   need not be required: the overall check run is success only when all of
   them are.
2. A ruleset "Require workflows to pass" for pull requests into `main` of
   this repository that pins two workflows on the default branch (better: at
   a reviewed commit SHA, so a later change of `develop` does not change
   them):
   - `.github/workflows/release-gate-main.yml`: GitHub runs that pinned file
     for the release pull request and blocks the merge until its run passed;
     a branch's own workflow file cannot stand in for that result, because
     GitHub runs the pinned file, not the branch's. Another run of the same
     pinned file can, if GitHub matches required runs by commit (see "Crafted
     pull request on the release head's commit" below). This is the setting
     that makes the gate hold against a forged check run.
   - `.github/workflows/release-source-branch.yml`: its one job has no
     job-level condition and runs on every pull request into `main`, and its
     first step fails, case-sensitively and before any checkout, every head
     other than this repository's `staging`. The gate's verdict job is skipped
     for such a pull request, and a skipped required workflow counts as
     passed; this second workflow is what fails it.

Crafted pull request on the release head's commit (unverified GitHub
behaviour): a person with write access opens a pull request into `main` from
another branch that points at the same commit as the release head. The
verdict job skips it, and that skipped, green run of `release-gate-main.yml` is on
the same commit as the release pull request's failed verdict run. If "Require
workflows to pass" matches required runs by commit rather than by pull
request (not verified), the green run could stand in for the failed one. The
mitigation in place: `release-source-branch.yml`, the second pinned required
workflow, has no job-level condition, runs on that crafted pull request too
and fails on the same commit (its head is not `staging`). So whichever run is
newest on that commit, at least one required workflow on it is red, and the
merge stays blocked. Only a fail-closed run of the gate on every pull request
into `main` (a run of a few seconds, an exception to "no CI before Review 1"
and therefore not made here) would close the case fully;
`test/test-a38-guard.sh` checks the part this repository controls
(`release-source-branch.yml` has one job without a job-level condition), and
`test/ci-start-rule.test.js` fails a job-level condition there (mutation
`release-source-job-if`).

Re-runs and order: every run of the gate, the release pull request's own
`pull_request` run, its re-run and the run of the pinned required workflow
included, judges in the same job-level group `release-gate-main-pr-<number>`,
which never runs two judgements of one pull request at once. So no
`pull_request` run can post a `success` over a newer `failure` of a manual
run; each run judges the state at its own time and posts after the
runs before it.

Where the ruleset "Require workflows to pass" is not available (it is an
organization ruleset, and not every GitHub plan offers it), the gate does not hold against
a writer who forges the check run: the person who merges then checks stage 3
on the head themselves, and the check run is only an aid.

The variable `A38_RELEASE_RECORDERS` is the third admin setting: until an
admin sets it, no record counts and the gate stays red.

Limits of the gate:

- After the verdict: once the required workflow's `pull_request` run has
  passed, later records or runs of the heavy suite change only the check run
  `release gate`, which is forgeable; the passed required run stays
  passed. The person who merges checks that check run on the head at merge
  time, or closes and reopens the release pull request for a fresh required
  run.
- Pending check runs (unverified GitHub behaviour): a pending item is a
  check run in progress written with `GITHUB_TOKEN`; the gate replaces it by a
  newer check run of the same name, and GitHub shows the newest one. Whether
  GitHub links such a check run to its `details_url` or to the workflow run
  that wrote it is not verified; the text names the deciding run as well.
- The cancel of the verdict run: while the gate is pending the required
  workflow shows "cancelled" and blocks the merge; a person re-runs it once
  the gate holds. If GitHub does not cancel the run within 300 seconds, the
  run fails instead, which blocks the merge as well.
- Records: the same write access that can forge a check run can post a
  record; the recorder variable limits counted records to named persons.
- Edited comments: any edited, App-posted or malformed comment of a listed
  recorder blocks both kinds for that recorder until the same recorder posts
  a newer clean record of each kind; a stranger's comments never block.
- Edits within the same second, a residual gap: an edit made within the same
  second as the comment's creation leaves `updated_at` equal to `created_at`
  and is invisible to the gate.
- Deleted records, a residual gap: a deleted comment leaves no trace in the
  API. Whoever holds a token that may delete issue comments of this
  repository (`issues: write`, also a workflow on a pushed branch) can delete
  a `fail` record (or a tainted comment), and then any `pass` of that kind
  can count: an older `pass` of the same recorder, or the `pass` of another
  recorder that the deleted entry held back.
  The gate cannot detect that; only the restriction of write access and of
  workflow changes (CI start rule) limits it.
- Staleness: a `success` stays on its head until the gate runs again: a
  manual run, or a `pull_request` run after a person closes and reopens the
  release pull request. No comment, schedule or finished run of the heavy
  suite starts it, so a later failed run of the heavy suite withdraws nothing
  until a person runs the gate again; the person who merges runs it right
  before the merge.
- Evidence of the heavy suite: the gate reads, from the log of the app's job
  `Resolve heads`, the step's input lines (`BRANCH`, `APP`, `WALLET_API`,
  `FRONT_API`, `BACKEND`; GitHub may leave empty ones out) and the line
  `Branch staging: app <sha>, API <sha>, wallet-api <sha>, front-api <sha>`
  of the runs created after the head commit (at most 100, of any status,
  newest start first). If that format changes, or the log is gone, no run
  counts and the gate fails closed. A re-run of a run created before the head
  commit is not in that list, so it neither counts nor withdraws. The resolved app, API and wallet-api commits are the
  heads of their `staging` when that run started; the gate does not compare
  them with later heads.
- A runner that dies while it judges (the job's time limit, an outage)
  posts nothing, so the previous verdict of that head stays until the next
  judgement (a manual run, or the run after a close and reopen).
  An error the script sees posts the overall check run as `failure`. The
  required workflow's own `pull_request` run still fails when its runner
  dies.

Where two rules meet (each kept):

- Item 5 of the CI start rule (release pull requests get no review records)
  and the release review: the release review is a comment, not a review
  record given with `review.verdict`, so item 5 holds.

## PR description form

The visible summary is an EN/DE block, at most four sentences per language. The
rest goes in `<details>`. Labels stand alone on their line; leave a blank line
between the languages; leave a blank line after `</summary>` so GitHub renders
Markdown inside the details. The same rule in the one line the pull request
text checks read:

Visible summary: at most four sentences of English, then at most four sentences of German, labeled `EN:` / `DE:` on their own lines.

```
EN:
English text

DE:
Deutscher Text

<details>
<summary>Details</summary>

Full explanation.

</details>
```

This is a public repository, and everything in it is written in English:
documentation, rule texts, code comments, commit messages, pull request titles
and texts (the details body included). A rule is stated as a rule, in the
present tense, with what applies and to whom. It never quotes a person, names
no speaker and carries no verbatim sentence; the reason and the date of a
decision belong in the pull request that brings it, not in the rule text. The
only exceptions are the `DE:` block of a pull request text, which is the German
summary only (also in the release pull requests that
`.github/workflows/auto-release-pr.yaml` opens), and the sentences that `test/test-a38-guard.sh` requires word for word (for example
"the owner's order is to take `develop` into it once"), which change only
together with that guard. A pull request brings every line it adds or changes
in line with this rule; older text it does not touch is no defect of that pull
request and is brought in line when it is next changed.

## PR Completeness

When applicable, every pull request must include:

1. **Environment / image / workflow updates** when boot or the image is
   affected (`BACKEND_URL`, `SQL_*`, `FRONT_API_DB_*`, `CACHE_*`, `UPSTREAM_*`,
   `REQUEST_TIMEOUT_MS`, `FRONT_API_EXIT_AFTER_BOOT`, `PORT`, `BIND`,
   Dockerfile, `.github/workflows`).
2. **A pin** in `test/test-server.sh` (`server.js` behaviour),
   `test/test-release-source-branch.sh` (the release source gate),
   `test/test-release-ancestry.sh` (`scripts/release-ancestry.sh`),
   `test/test-auto-release-pr.sh` (the automatic release pull requests),
   `test/test-a38-guard.sh` (the CI workflows, the CI start rule and the
   A38 manifest), and/or `test/test-release-environments.sh` (the image
   workflows and publishing secrets bound to environments and branches) for
   every behaviour the pull request changes.
3. **Swagger allowlist** update when the set of paths this process answers
   itself changes (`isServedPath`, `isLocallyFilledPath`, `CACHE_PREFIXES`).
4. **`offered-routes.json`** update for every path this process answers
   itself: a `usedIn` pointer (public consumer repo + file, or
   `unidentified: true` with a note) and an `e2e` pointer
   (frontend-inclusive E2E in a public repo + file, or `unidentified: true`
   with a note). CI checks the catalog is complete and the fields are
   present. CI does **not** run foreign E2E suites — reviewers do, per
   [REVIEW.md](REVIEW.md). The E2E need not live on that other repository's
   default branch: a pointer is `repo` + `path` (default branch), `repo` +
   `branch` + `path` (a branch of that repository) or `repo` +
   `pullRequest` + `path` (the head of that pull request, also when its head
   branch lives in a fork); `branch` and `pullRequest` exclude each other,
   and `test/offered-routes.test.js` refuses any other form. An `unidentified` row is catalog-complete for CI and is
   **not** a grant to change that path. Private repositories are not named.
5. **A note in the PR body** when the outward behaviour of this layer changes
   (cache, 503 bodies, `x-front-api`, which paths are answered here versus
   forwarded). Do not name private repositories. Do not name unknown routes.
   Public consumer paths belong in `offered-routes.json`.
6. **Feature configuration** updates when a feature switch is added or
   removed or its selection changes (`FEATURE_ENV`, `src/feature/features.ts`,
   `config/features/`, the Dockerfile lines that copy them), with a pin in
   `test/features.test.js` (arm `feature_config` of `test/test-server.sh`).
   Switching an existing switch on or off is not such a change: it is the
   one-line pull request of "Switch changes" (Development and release
   workflow) and needs no pin.
7. **A pin** in `test/core-suite.sh` for every change of the shared core
   package (`packages/core`), its architecture check or its publish workflow.

Missing any applicable item = changes requested.

## Before Merge

- Remove merge markers, commented-out code, and stale comments.
- Resolve TODO comments if possible.
- No `console.log` on the production path. `console.error` and boot logs are
  allowed (this process logs with `console.error`; the Nest logger prints
  only its own errors and warnings).
- Code comments in English.

## General Principles

- **Clarity over cleverness** — readable code beats short but obscure
  expressions.
- **Consistency** — same patterns everywhere.
- **Minimal changes** — do not rebuild what already works.
- **No over-engineering** — do not add layers this process does not need.

## This process

- This process answers a **fixed listed set** (`offered-routes.json`,
  `isServedPath`). A listed route is **finished here** from local state
  (version, fresh GET/HEAD cache, optional Postgres). It is
  **forbidden** to document a route here and then forward that request to
  `BACKEND_URL`.
- A listed client request must **never wait** on `BACKEND_URL`. A cache miss
  or missing database row is `503` `not served`
  immediately. Background refresh may ping `BACKEND_URL` off the request path
  and must not delay the response. GET/HEAD `/` is local `302` `Location: swagger`
  and is not a JSON cache root.
- Listed GET/HEAD paths are exact `/`, `/version`, each `CACHE_PREFIXES`
  entry itself, and `/v1/statistic/status` (derived from the cached list
  root). A nested path under a listed prefix
  (`path.startsWith(p + '/')`) is listed only if it is known from the swagger
  snapshot (a `get` operation in a successfully loaded snapshot, templates such
  as `{id}` excluded); otherwise forwarded to `BACKEND_URL`. This process only
  answers what it can actually fill (`isLocallyFilledPath`); there is no
  forwarding list.
- A GET/HEAD on a listed path is listed only without a non-empty `Authorization` and
  without a query string. An `Authorization` header that is empty or holds
  only whitespace counts as absent (the app's SDK sends an empty header for
  visitors without a session); a non-empty `Authorization`
  still makes the request unlisted. With a non-empty `Authorization` or a
  query string it is unlisted and forwarded to
  `BACKEND_URL` like every other unlisted request, with no 100ms rule. A listed
  request still never reads a cache entry for another query or another caller.
  This forwarding of listed paths with a non-empty `Authorization` or a query string
  (introduced in #25) is a **temporary owner exception**, not the target rule:
  its reversal is tracked, and the target is that every customer endpoint,
  including authenticated and filtered calls, is answered from local state
  ([docs/target.md](docs/target.md)). Until then it stays binding as written
  here and in [REVIEW.md](REVIEW.md) item 12. The exception is the single
  generic check in `isKnownLocalRequest`; do not add further forwarding
  conditions for listed paths (other headers, methods, or per-route
  forwarding), and do not cite it as precedent for forwarding a listed route.
- HEAD on a listed path is listed. It follows the same local body rules as GET
  and sends an empty response body.
- While the switch `walletLoginMetrics` is on, `POST` and `OPTIONS` of exactly
  `/v1/telemetry/wallet-login` (no query string, with or without
  `Authorization`) are listed: a record of
  [docs/wallet-login-metrics.md](docs/wallet-login-metrics.md), checked and
  logged locally, never forwarded. It is part of `isKnownLocalRequest`; while
  the switch is off the path is unlisted.
- Unlisted requests (everything for which `isKnownLocalRequest` is false)
  are forwarded to `BACKEND_URL`. Those routes are **not** endpoints of this process; they belong to the upstream HTTP backend.
  Forwarding an unknown route does not make it a listed route. Unknown routes are **never named**
  in this repository: they are only the complement of the listed allowlist.
  Forwarded requests have **no** 100ms rule. Do not attach the 100ms budget
  to the forward path. That concerns the deadline of this process; the 100 ms
  rule of app.dfx.swiss measures a forwarded call end to end here without
  cutting it ([docs/100-ms-rule.md](docs/100-ms-rule.md)).
- The swagger snapshot is an **allowlist** of paths this process serves, not a
  denylist. It is read in the background only to find listed nested paths to
  pre-fill; this process no longer serves it. When the upstream exposes no
  swagger snapshot, no nested path is listed and all of them are forwarded.
- Never serve an expired cache body.
- Every **known** HTTP response from this process must complete within
  **100ms**. That bound is technical and always enforced, not a target. The
  process must cut a known request so the client never waits longer (`503`
  `response deadline exceeded`) and must emit an `ERROR` log. It is
  **forbidden** to add code on a known route that cannot finish in that
  budget: forwarding to the backend, unbounded awaits, blocking work,
  uncapped outbound waits, sleeps, or any other path that would let a ping
  of a known route exceed 100ms. `REQUEST_TIMEOUT_MS` may only lower
  background outbound waits for cache/swagger refresh, never raise them
  above 100ms. Do not attach that budget to forwarded unknown requests.
- Every HTTP request and upgrade path passes `applyCanonicalTarget`
  (`src/http/request-target.ts`, the only caller of `canonicalRequestTarget`
  on `req.url`) before routing: `FrontServerService.handleRequest` calls it
  right after the in-flight and drain bookkeeping, `handleUpgrade` as its
  first step. An unsafe path (not starting with `/`, `//`, a `.` or `..`
  segment, `%2f`, `%2e` or `%5c` in any case, a backslash, a `#`, a `;`, any
  other character outside the RFC 3986 path characters `PATH_CHARS` such as a
  space, `[`, `]` or U+00A0, a `%` not followed by two hex digits) is a local
  `400` `invalid path` (`rejectInvalidPath`) and is never forwarded; an unsafe
  upgrade is closed locally and never tunnelled. Unreserved escapes are
  decoded exactly once; a path that still holds an unreserved escape after
  that decode is rejected, never decoded again. Routing decisions read the
  same target that is forwarded; do not route on one form of the path and
  forward another. Code after that step reads the checked `req.url` and adds
  no missing-URL fallback (no `?? '/'` outside `splitRequestTarget`, also not
  in `requestPath`, `isKnownLocalRequest`, `cacheKey` or `isCacheable`).
- Forwarded requests (`BackendForwardService.proxy` with its retry,
  `WalletForwardService.proxyWallet` including streamed answers) and
  tunnelled upgrades (`BackendForwardService.tunnel`) get their headers from
  `forwardHeaders`: client `X-Forwarded-For`, `X-Real-IP` and `Forwarded` are
  dropped and `X-Forwarded-For` is the socket address. `CF-Connecting-IP` is
  passed unchanged.
- Do not expose internals in responses (SQL credentials, backend hosts, or
  other secrets).
- Database routes (`src/db-read/`, README.md Database routes) keep the
  100ms rule by never touching the database on the request path: a request
  reads only the body of the last background read, which is at most
  `CACHE_TTL_MS` old, or gets `503` `not served` at once. Reads run only in
  the background timer, one pass at a time; there is no read on a miss, no
  await on the request path and no fallback to the upstream cache or to
  `BACKEND_URL`. Every connection is capped (acquire 90 ms,
  `statement_timeout` 90 ms, at most 4 connections), and the boot never
  waits on the database. The entities are read-only declarations on the base
  classes of `@dfx.swiss/api-core`: no `synchronize`, no migrations, no writes;
  a read selects exactly the columns its mapper reads and keeps the
  upstream's query shape (no order of its own), and the body is the mapper's
  output serialized compactly like the upstream's. A new database route
  needs the same: a core mapper, an equal answer in the shadow comparison
  (`test/shadow/compare-master-data.js`), and a pin in
  `test/db-routes.test.js`.

## Every API call of app.dfx.swiss within 100 ms

The 100 ms rule holds for every API call of app.dfx.swiss, and the noise of a runner never excuses a slow call. The
decision record is [docs/100-ms-rule.md](docs/100-ms-rule.md). In this repository, as in the agent and the wallet API,
the rule is fully strict:

- **Every call within 100 ms.** No API call of app.dfx.swiss takes longer than 100 ms, for every single request,
  measured at this process from the request line and headers received to the last byte of the answer handed to the
  transport, every wait included; a forwarded call counts end to end here, the upstream's work included. One request
  over 100 ms breaks the rule; a percentile is never the bound. The deadline rules of "This process" stay as they are:
  a known route is cut at 100 ms, a forwarded request is measured, never cut. A call that waits on purpose (the
  wait-endpoint exception at the top of this file) is open for this rule until the owner decides on it
  ([docs/100-ms-rule.md](docs/100-ms-rule.md), item 4); its duration alone does not fail review or CI.
- **Every statement within 100 ms.** A database statement on a database route runs in the background and is capped
  below the bound (`statement_timeout` 90 ms); no statement runs on the request path.
- **A violation is a product defect and is repaired.** It is repaired in a pull request of its own with the figures
  before and after, never behind a feature switch, never explained with the noise of a CI runner and never answered
  with a higher bound; only the owner exempts a call. A forwarded call over the bound is repaired where its time is
  spent; when that is in the upstream HTTP backend, where the rule is not strict and a violation is documented, the
  call is documented with its figures in
  DFXswiss/app, `docs/100-ms-inventory.md`, and this process keeps its own share of the call within the bound.
- **Every review checks it** (REVIEW.md, section 13). A pull request that adds or changes a call shows that it holds
  the rule at a volume like production's.

A task opens only the pull requests of its job; side findings are recorded and reported, not built. An answer of the
orchestrator is no decision of the owner and must never be described as one. This does not weaken the strict rule above: a 100 ms
violation of this process is repaired as it says. A task that finds one beside its job reports it at once with its
figures, and a person or the orchestrator orders the repair at once as a job of its own; the finding task does not
open the repair pull request itself. A review lists such a reported violation whose repair is ordered under
`Set aside:` with the reason "100 ms violation recorded, repaired in its own pull request (CONTRIBUTING.md, 100 ms
rule)"; it is no defect of the pull request that reports it.

## Naming & code style

- camelCase, American English, methods are verbs, positive boolean names.
- Always `===`. Use `??`, not `||`. Guard clauses and early returns. Split
  nested ternaries into named intermediates.
- Trailing commas in multi-line literals.
- No magic booleans. Connection settings, secrets and runtime settings come
  from environment variables, not hardcoded values. Feature switches live in
  the versioned files under `config/features/` and are read only through
  `isFeatureEnabled` (Development and release workflow).

## Public repository hygiene

Never name private or internal repositories, internal hostnames, or
infrastructure internals in code, comments, docs, commit messages, PR titles,
PR bodies, or PR comments. Phrase generically ("the deployment environment",
"the infrastructure config"). Functional workflow values such as `runs-on`
labels are allowed; descriptive hostnames are not.

## Internal content belongs in DFXswiss/intern

Internal work plans, roadmaps, audits and similar are documented only in the private repository [DFXswiss/intern](https://github.com/DFXswiss/intern). This repository contains only what belongs to it and describes only the current state, without history, plans or to-dos.

This section is the single allowed mention of a private repository in this repository.

## Testing

Pin tests live under `test/`; the tests of `scripts/response-times/` stand
beside that script and run from `test/test-offered-routes.sh`. A failure mode is
tested at the lowest layer that can express it (here: the Node helper and/or
grep pins, not a production HTTP round-trip). A behaviour change without a new
or updated pin is incomplete even if CI is green.

There is no production code in this repository that may ship below 100%
coverage. The coverage gate is the CI job, not a review courtesy.

`test/routing-matrix.test.js` (arm `routing_matrix` of `test/test-server.sh`)
crosses every `offered-routes.json` path, an unsupported nested path under every
prefix row, the method, `Authorization` (absent, empty, whitespace, set), the query string
and the swagger snapshot, once with every feature off and once with the switch
`walletLoginMetrics` on through a test fixture (never through the position of an
environment file). For each row it asserts `isKnownLocalRequest` and the
real round-trip: a local answer without a backend call, exactly one forward,
or, for a path the path check rejects (the literal swagger template with `{`
and `}`), a local `400` `invalid path` without a backend call; the encoded
template `%7Bid%7D` is forwarded.
`isKnownLocalRequest` is the one predicate that decides local versus forwarded;
prefix membership or a cache entry alone never makes a request local. A change
to which requests are answered here updates the expected rule in that file in
the same pull request.

A new `test/test-*.sh` is added to `test.yml`, the npm `test` script, the
`.github/a38.json` command and the command list under Build & Test (arm
`suite_wiring` of `test/test-a38-guard.sh`). Every arm in a script's
`# Arms:` header is the last word of its line and labels at least one `fail`
in that script (arm `arms_asserted`).

There is no **known** HTTP response this process may take longer than 100ms
to finish. Known/listed routes are never forwarded. Unknown/unlisted requests
are forwarded and are not in that budget. Nested paths under a listed prefix
are listed only if known from the swagger snapshot; otherwise forwarded. HEAD
on listed paths is listed; a listed path with a non-empty `Authorization` or
a query string is not (an empty or whitespace-only `Authorization` counts as
absent).
`test/test-server.sh` pins `MAX_RESPONSE_MS = 100`, the inbound deadline on
known routes, that known routes are not forwarded, that unknown routes are
forwarded and belong to the upstream HTTP backend, the `ERROR` log, and the
background outbound cap. The Node suite
rejects any **known-route** helper round-trip over 100ms. A miss is a red
`test` job, not a review note.

Every path this process answers itself also needs **frontend E2E** coverage:
a real UI flow that hits that function, listed in `offered-routes.json`.
Those tests usually live in the consumer repository (for example
`DFXswiss/app` `e2e-stack/specs/buy.spec.ts`). This repository's CI
enforces the catalog, not the foreign suite. A mocked API intercept that
never reaches this process is not E2E of this layer. Nobody, neither a
reviewer nor an AI agent, merges a change to an offered function until that
E2E exists (on the default branch, a named branch or the head of a named pull
request of the named public repo).

`test/features.test.js` (arm `feature_config` of `test/test-server.sh`) pins
the versioned feature configuration: one file per environment, exactly the
keys of `FEATURES` with boolean values, `stg.json` equal to `prd.json` (the
raw files compared in every key and value, each differing switch named, no
allowlist; Feature configuration, Staging equals Production), the
refusal of an unknown `FEATURE_ENV`, every feature off while it is unset, and
the accessor. These checks hold whatever the current values are. Tests do not
copy the value of a switch per environment (no value pins); where a value must
be guarded, review guards it ("Switch changes", Development and release
workflow).

`test/db-routes.test.js` (arm `db_routes` of `test/test-server.sh`) pins the
database routes in both positions of the feature `dbMasterData` and of
`FRONT_API_DB_ROUTES` (with and without the route, unknown entries, no
`SQL_HOST`), the answer before the first read, after it, after a failed or
slow read and after `CACHE_TTL_MS`, a database that is down since boot, and
that a route outside the list keeps the cache behaviour.
`test/db-routes.pg.test.js` (arm `db_routes_pg`) runs the reads as a
read-only role against a real Postgres.

## Development and release workflow

This repository applies the rule "DFX binding development and release
workflow" of the DFX team rule set. Its binding core applies here as written below; where this
repository cannot meet a point today, the deviations after the list name it.

- Development, deployment and feature activation are separate steps.
- Branch flow: feature branch → `develop` → `staging` → `main`. `develop`
  deploys Develop (DEV) only, `staging` deploys Staging (STG) only, and `main`
  is the branch of Production.
- Deployments to Develop and Staging are automatic: no manual step and no
  approval between a merge and the rollout to the environment of that branch.
  There is no two-key gate and no other approval for Develop and Staging, and
  none is planned. Production is rolled out only after two valid approvals
  from whitelisted keys; a merge into `main` is not the production rollout
  (Production rollout, below).
- The release pull requests `develop` → `staging` and `staging` → `main` are
  opened only by the repository's release automation, never by hand and never
  by an AI agent, also not through the API.
- Every new feature is defined explicitly in the versioned feature
  configuration of the repository (Feature configuration, below), for every
  environment: on in Develop, off in Staging and Production. A missing entry is
  not allowed. Staging and Production always carry the same feature
  configuration, without exception (Feature configuration, Staging equals
  Production).
- A feature is safe to merge and deploy while it is off, in frontend, backend,
  API and background processes. Existing behaviour does not change
  unintentionally. A feature that is off is off everywhere: its entry points
  refuse, its jobs, observers, alerts, mails and logs are off, and nothing
  calls its client. Tests cover both positions of the switch.
- Activating or deactivating an existing feature is a pull request of its own
  that changes only the line of that switch in each environment file the step
  needs, and nothing else ("Switch changes", below): no code, bug fixes,
  refactorings, tests, documents or unrelated configuration. Configuration
  changes go through GitHub and need a merge. An AI agent prepares such a pull request only after an
  explicit order of a person; it never decides on an activation or a
  deactivation itself.
- A person or an AI agent may merge a pull request into `develop`, and the
  release pull request from `develop` into `staging`. An AI agent merges once
  every condition is met on the current head of that pull request: the
  reviews the A38 process requires for that pull request (the Review 1 and
  Review 2 records) name exactly that head and hold no merge blocker, the
  `local_ci` record is there where the A38 process requires one, every
  required check is green (red, error, cancelled, skipped or absent is not
  green), the pull request is out of draft and GitHub reports it mergeable
  without a conflict, every commit is signed and GitHub-verified, and no
  review comment is left unanswered. It merges with one explicit merge at
  exactly that head, never through auto-merge, and never approves its own
  pull request. If a condition cannot be met, it does not merge and reports
  what is missing. A person may merge into `develop` and `staging` under the
  same conditions.
- An AI agent never merges into `main`, the production branch of this
  repository. Merging into `main` publishes the production image tag; that
  merge is a human decision, and it is not the production rollout.
- The AI agent develops and tests a feature locally, merges its pull request
  into `develop` (feature on) and tests it on Develop. After passing tests it
  merges the release pull request from `develop` into `staging` (feature off),
  tests on Staging that the
  feature is really off and has no unintended effect, runs regression tests of
  the existing functions, and then reports to a person that the change is
  ready for Production. The steps up to Staging run on its own within its
  existing permissions.
- An activation follows the same path: a person orders it explicitly, the AI
  agent opens the isolated pull request with the configuration change for
  Staging and Production, merges it into `develop` (no new function test
  there, the feature is already on and tested) and then the release pull
  request into `staging`, tests the activated function and runs regression tests on Staging, and
  reports that the activation is ready for Production.
- After a failed test an AI agent neither moves on to the next release stage
  nor reports the change or the activation as ready for Production; on errors
  it gives no release recommendation.
- Only a person merges into `main`; a feature is on in Production only once
  that commit is rolled out after the two approvals.
- Emergency exception: switching a process or a feature off at runtime without
  a pull request (an operational kill switch that can only switch off), and
  later back to the value of its file, is an explicit exception to this rule
  for emergencies. Whoever uses it must follow up with a configuration pull
  request. Switching a feature on beyond the value of its file is never
  possible without a pull request; a runtime override may only switch further
  off.
- Still open in the rule: technical enforcement through GitHub permissions and
  CI checks, and the test procedure for a deactivation.

### Feature configuration

This repository follows the DFX feature configuration model of the DFX team
rule set:

- **Files.** `config/features/dev.json`, `config/features/stg.json` and
  `config/features/prd.json`, one per environment, plus
  `config/features/loc.json` for local runs and `config/features/test.json`
  for test harnesses (E2E stacks such as DFXswiss/app `e2e-stack`; every feature on, never deployed, outside
  the Staging-equals-Production comparison). They hold only non-secret boolean
  switches. Connection settings and secrets stay environment variables
  (README.md).
- **Key set.** `FEATURES` in `src/feature/features.ts` is the one list of
  feature names. Every file has exactly those keys and only boolean values.
  The files are JSON read at run time, so a test and a boot check take the
  place of a compile check:
  `test/features.test.js` (arm `feature_config` of `test/test-server.sh`) fails
  on a missing or extra key, a non-boolean value, an unknown environment name,
  a `stg.json` that differs from `prd.json`, and a `test.json` that does not
  switch every feature on; `loc.json` is checked for its
  keys but not compared. When `FEATURE_ENV` is set, the boot refuses the
  selected file if it has a missing or extra key or a non-boolean value.
- **Selection.** The process selects its environment once, at boot, from
  `FEATURE_ENV` (`loc`, `dev`, `stg`, `prd` or `test`). A set value that is not one of
  them stops the boot; there is no permissive fallback. While `FEATURE_ENV` is
  unset or empty, the process selects the all-off configuration, and the boot logs one
  line (`feature config: FEATURE_ENV unset, every feature off`). A
  deployment that sets no `FEATURE_ENV` keeps every feature off, so it runs
  as before the features existed. The switches are listed in
  `src/feature/features.ts`. The all-off selection does not read any file;
  it stays all off whatever `config/features/` holds.
- **Accessor.** Code reads a switch only through `isFeatureEnabled(name)`
  of `FeatureService` (`src/feature/feature.service.ts`), never a file
  directly. An unknown name throws.
- **New features.** A new feature is `true` in `dev.json` and `test.json` and
  `false` in `stg.json` and `prd.json`, with tests for both positions.
- **Runtime overrides.** One may be added only if it can switch a feature
  off and never on. The one override is `FRONT_API_DB_ROUTES` (README.md,
  Database routes): it names which database routes of `dbMasterData` are
  answered from the database. It can only narrow what the feature allows,
  and it is the operational kill switch of the emergency exception: removing
  a path from it (recreating the container with the new value, no code
  deploy) switches that route back to the cache. While `dbMasterData` is off
  it switches nothing on.
- **Staging equals Production.** The feature switches of Staging and
  Production are always identical; a difference between them is a bug, and
  this rule is enforced (below). There is no exception: no
  allowlist, no test exception, no second file, no override that switches a
  feature on and no environment variable that sets a feature switch (apart
  from the emergency off-switch of Development and release workflow,
  Emergency exception, which can only switch off and stays as written; its
  follow-up configuration pull request changes `stg.json` and `prd.json`
  together).
  Interpretation, which the owner may correct: the rule applies to the versioned files at every commit of
  every branch, so `stg.json` equals `prd.json` in every switch, key set and
  value. An activation or deactivation pull request therefore changes the line
  of that switch in `stg.json` and in `prd.json` together, and the only
  difference left is one in time: for the versioned files between the
  deployment of `staging` and the merge into `main`, for the running
  Production until its rollout (Production rollout, below), and for an
  emergency switch-off until its follow-up configuration pull request. A
  difference between `stg.json` and `prd.json` themselves is a bug and is
  fixed in a pull request of its own: because Production is live, the fix
  normally sets the Staging value to the Production value; where that would
  switch a feature on or off that no person ordered, or where the Production
  value is the mistaken one, a person decides which value is right.
  Enforced by `test/features.test.js` (arm `feature_config` of
  `test/test-server.sh`, job `test` of `.github/workflows/test.yml`): it
  compares the parsed `config/features/stg.json` and
  `config/features/prd.json` as a whole, every key of either file and every
  value, and fails with the name and both values of each differing switch.

The features are `dbMasterData`: `GET`/`HEAD /v1/country` and
`/v1/language` from the database (README.md, Database routes), and
`walletLoginMetrics`: `POST`/`OPTIONS /v1/telemetry/wallet-login` answered here
(docs/wallet-login-metrics.md). The list is `FEATURES` in
`src/feature/features.ts`; their values per environment are in `config/features/`.
`WALLET_API_URL` and `SQL_HOST` are connection settings: they say where the
wallet upstream and the Postgres database are, and the `503` of the wallet
paths without a valid `WALLET_API_URL` follows from the missing connection.
Without `SQL_HOST` no route is answered from the database, also while
`dbMasterData` is on. They stay environment variables.

Deviations of today's state from the model and the rule:

- No deployment sets `FEATURE_ENV` yet, so every deployment runs with every
  feature off. Setting `FEATURE_ENV` per deployment (`dev` for Develop, `stg`
  for Staging, `prd` for Production) is follow-up work in the deployment
  environment, outside this repository. Until then a feature that is on in
  `dev.json` is not on in Develop. Recommendation: once every deployment sets
  it, make an unset `FEATURE_ENV` stop the boot as well.
- In effect `WALLET_API_URL`, `SQL_HOST` and `FRONT_API_DB_ROUTES` still
  decide per environment whether the wallet paths and the database routes
  answer (the last two only within `dbMasterData`), and they can change
  without a pull request; their values per environment are not in this
  repository. They are not turned into feature switches, because that would
  need those values and could change behaviour in a running deployment.
  Which nested GET paths under a listed prefix this process answers itself
  follows the upstream's swagger snapshot, outside this repository.

### External providers: mocks on Develop and Staging

External providers such as banks and mail are covered by mocks, so that
everything can be simulated completely. The test-suite part of this rule
stands in the public app repository (DFXswiss/app, CONTRIBUTING.md, "What
100 % means").

- On Staging and Develop, external providers are covered by mocks, so that
  everything can be simulated completely.
- Whatever can be covered by tests is covered by tests.

Interpretation, which the owner may correct:

- **Upstreams of the same environment.** The upstream HTTP backend
  (`BACKEND_URL`, the DFX API), the wallet upstream (`WALLET_API_URL`) and the
  Postgres database (`SQL_*`) of a deployment are internal services of the same
  environment, not external providers: where this process uses one of them on
  Develop or Staging, it is that environment's instance, never a mock of it and
  never another environment's. The external providers behind those services,
  such as banks, exchanges, mail, KYC, screening and chains, must be covered by
  those services under the same rule.
- **External providers of this process.** An outbound integration of this
  process that is not such an upstream of the same environment is an external
  provider. On Develop and Staging it must be covered by a mock or a
  simulator, so that every flow can be simulated completely, and no listed
  route, forwarded path or background refresh may be off there because an
  external provider is absent.
- **Tests.** In the test suites, too, every external provider is replaced by a
  mock (the test-suite rule named above); this repository's suites also
  replace the upstreams with loopback HTTP backends and fake Postgres pools. A
  simulator counts as a mock. "The provider is switched off in the test
  environment" is not a mock; a disabled provider leaves the function
  untested.
- **No real effect outside Production.** A non-production host (Develop,
  Staging, a local run or a test) must never reach a real external provider
  with real effect, and never a mainnet. Production must never reach a mock or
  a simulator.
- **Test networks and sandboxes.** Whether a public test network or a
  provider's sandbox counts as a simulator or as a real provider is not decided
  here; the owner decides that.
- **Staging equals Production.** A feature switch never differs between
  `stg.json` and `prd.json` for want of a provider (Feature configuration,
  Staging equals Production): a provider that is absent on Develop or Staging
  is covered by its mock or simulator, never by a switch that differs; Staging
  must reach the mock where Production reaches the real provider.

This process has no external provider of its own today: `server.js` reaches
only `BACKEND_URL`, `WALLET_API_URL` and Postgres. Deviations of today's state
from this rule (their fixes are follow-up work in the deployment environment,
outside this repository, unless an entry names a change here):

- A Develop or Staging deployment that leaves `WALLET_API_URL` (or gives it no
  valid URL) or `SQL_HOST` unset where Production's is set answers `503` on
  the paths of that upstream (`/v1/wallet` and the paths under it;
  `/v1/country` and `/v1/language` on a cache miss), so those paths cannot be
  simulated there, against the rule above that everything can be simulated
  completely. The values per deployment are not in this
  repository, so it cannot show whether a Develop or Staging deployment does
  so.
- Nothing in the code checks that `BACKEND_URL`, `WALLET_API_URL` and
  `SQL_HOST` of a Develop or Staging deployment name that environment's
  services and not another environment's, and while no deployment sets
  `FEATURE_ENV` the process does not know its environment. Recommendation: a
  check of the upstreams per environment in the deployment configuration; a
  check at boot,
  once every deployment sets `FEATURE_ENV`, must not bring host names into this
  repository (Public repository hygiene).

### Switch changes

This applies to every per-environment on/off value of this repository: the
feature switches in `config/features/` and any comparable per-environment
switch added later.

- **One line.** Switching a feature on or off in an environment is a change
  of exactly one line of code: the line of that switch for that environment
  in its versioned configuration file (`config/features/<env>.json`). That
  line is the single source of the value there.
- **Nothing else.** Nothing else changes with it: no test, fixture, contract,
  snapshot or document.
- **Several environments.** Switching the same feature in several
  environments together is one such line per environment and nothing more.
  An activation or deactivation in Staging and Production changes the line of
  that switch in `stg.json` and in `prd.json` together, because the two files
  stay equal. The explicit order of a person, the isolation of the pull
  request, the emergency exception and the equality of `stg.json` and
  `prd.json` stay as written above.
- **`test.json` is no switch file.** `config/features/test.json` is the switch
  set of test harnesses and switches every feature on by definition; it is
  never switched in a one-line pull request. A new feature adds its `true`
  line there together with its key. "Every feature on in `test.json`" is a
  structural rule, not a position of an environment.
- **Mechanism tests, no value pins.** Tests check the mechanism of the
  switches, never the shipped value of a real switch. They check structural
  rules that hold whatever the values are: every key in every file, boolean
  values, an unknown environment refused, and dependencies between files such
  as `stg.json` equal to `prd.json` and every feature on in `test.json`.
  Where a value must be guarded, review
  guards it, not a copy in a test. A test that needs a switch in a given
  position sets it itself (for example with fixture files) or reads the value
  from the configuration file; it does not assert the position of an
  environment.
- **No position statements.** Documents, README.md, comments and examples
  name the switch and point to `config/features/`; they do not state which
  environment has it on or off. Describing what a switch does, and what each
  of its positions does, is fine. A rule that a document describes the
  current state does not require updating the position of a switch.
- **A bigger diff is a bug.** A pull request that needs more than these lines
  for a switch change shows a bug (a value pin, a position statement or a
  value copied elsewhere), which is fixed in a pull request of its own, not in
  the switch pull request.

### Branches and environments

Every pull request targets `develop`. The release path is `develop` -> `staging` -> `main`: a push to `develop` deploys DEV and a push to `staging` deploys STG; a push to `main` only publishes the image `:latest`, and PRD is rolled out only after two valid approvals from whitelisted keys (see Production rollout below). `.github/workflows/auto-release-pr.yaml` runs after every push to `develop` or `staging` (and by hand) and opens the release pull requests `develop` -> `staging` and `staging` -> `main` whenever the head has commits the base lacks and no such pull request is open; nobody opens a release pull request by hand. The check `Release source branch` fails a pull request into `staging` whose head is not this repository's `develop` and one into `main` whose head is not this repository's `staging`. Release pull requests are merged with a merge commit. An AI agent may merge into `develop` and, under the conditions of this file, the release pull request `develop` -> `staging`; only a person merges `staging` -> `main`.

| Environment | Branch | Feature configuration |
|---|---|---|
| Develop (DEV) | `develop`, after a merge of a feature pull request | `FEATURE_ENV=dev` |
| Staging (STG) | `staging`, after a merge of the release pull request from `develop` | `FEATURE_ENV=stg` (equal to `prd.json`) |
| Production | `main` (image `:latest`), rolled out only after two valid approvals from whitelisted keys | `FEATURE_ENV=prd` |

Each push to one of these branches publishes the image of its environment
only (`develop` → `:beta`, `staging` → `:stg`, `main` → `:latest`, each
with the git SHA) and notifies the deployment environment, with no manual
step in between. For Develop and Staging that is the whole release, with no
approval; for Production it is not
(see Production rollout below). Host names of the environments follow
`<env>-<service>.<zone>`, never `<env>.<service>.<zone>`; this repository
names no host.

Deviations of today's state from this flow, outside this repository's files:

- The workflows run only while GitHub Actions are enabled for this repository.
  While they are disabled, no check runs, so no pull request meets the merge
  conditions above, no release pull request is opened, and no image tag is
  published, so no test on Develop or Staging is possible.
- Each image workflow notifies the deployment environment only while
  `DISPATCH_TOKEN` and `DISPATCH_REPO` are set; otherwise it ends green with a
  warning. A published tag therefore does not show that an environment runs
  it. The proof is the running process: `/version` reports the build commit
  as `commit` (from `GIT_COMMIT`, set by the image workflows), and the image
  carries it as the label `org.opencontainers.image.revision`. A test on
  Develop or Staging counts as passed for a commit only with proof that the
  environment ran that commit.
- The image workflows can also be started by hand (`workflow_dispatch`); only
  `front-api STG` checks its branch. A manual run of `front-api DEV` or
  `front-api PRD` publishes its tag from any branch without a merge, and no
  workflow prevents a direct push to `staging` or `main`. Who may push, run a
  workflow by hand or merge into `staging` and `main`, and whether the
  source-branch check of Git & PRs blocks a merge, depend on GitHub settings
  of the repository (rulesets and required checks), which are not in its
  files. The check `Release source branch` blocks a merge only while it is a
  required check of `staging` and `main`.
- The deployment environment sets no `FEATURE_ENV` yet (Feature configuration,
  above).

### Production rollout

Production is rolled out only after exactly two valid approvals from
whitelisted keys. Nothing requires the
two approvals to come from two different devices or two different persons. A
merge into `main` by a person is not the production rollout.

Develop and Staging deploy automatically from `develop` and `staging`, without
an approval; the two approvals apply to Production only.

- `front-api PRD` (`.github/workflows/front-api-prd.yaml`) only publishes the
  image `:latest` with the git SHA. Publishing `:latest` is no production
  rollout, and neither the published tag nor the notice to the deployment
  environment may roll Production out.
- A pull agent on the production host that follows `:latest` would roll out
  without the two approvals, so such an agent must not be armed there.
- Open point: no tool for the two approvals exists yet. Without both
  approvals, Production of this service is not rolled out. Until the tool
  exists, it is rolled out only by hand, after the two approvals.
