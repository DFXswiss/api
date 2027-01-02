# Contributing

This repository works by the [A38 method](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md), the working
method of DFX. It is defined only there and is binding here. This file holds the facts of this repository: its
commands, checks, workflows, lists and its deviations from the method.

**Waiting endpoints:** An API endpoint whose purpose is to wait for an event or status change (including long polling) is an endpoint with a row of its own in [docs/response-times.csv](docs/response-times.csv): its maximum response time covers its documented wait (its timeout), and the reason in that row names this nature. Its HTTP request may remain open for that wait and is not cut before its maximum. The event itself has to release the request at once; an endpoint built this way is no polling loop in the sense of point 3 of the [hard rule on events](#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based), while one that asks its source at an interval is. No endpoint is exempt from a maximum. Every individual wait request must be logged with its actual waiting duration. All other quality requirements remain applicable, and a known endpoint is not forwarded because it waits. Implementing such endpoints is separate work.

## Hard rule: every event reaches the user in under one second, event-based

This rule binds every change in this repository. Nothing is exempt from it without the decision that point 7 describes.

1. **Instant experience.** The user never waits for news. A new transaction, a changed status, a balance, a message,
   an approval: anything that alters what the user sees appears in the open app within one second of the moment our
   systems are able to know of it.
2. **Events from end to end.** Every link of the chain pushes. The source announces the event (a subscription, a
   stream, a webhook, a database notification), the service forwards it immediately, and the app takes it from a
   connection it keeps open (server-sent events or a WebSocket, for example) and displays it.
3. **No timer as the path.** Real events, such as a new transaction or a status change, must not arrive in the system
   or at the user through a cron job, a timer or a polling loop. Checking once a minute does not meet the rule, and
   checking more often does not either where the source can send an event.
4. **Reload compares for real.** The user may request the current state whenever they want. A reload starts a fresh
   comparison with the source immediately instead of merely returning the last stored state, and the app shows that
   the comparison is in progress until its result has arrived.
5. **Reconnect and catch up.** When the open connection breaks, it is re-established without any action of the user,
   and everything missed in between is delivered immediately.
6. **Periodic comparison only as a safety net.** A periodic comparison is allowed solely as an extra that detects lost
   events. It is no substitute for the event path, no user may depend on it, and each event it detects is logged as a
   defect of the event path.
7. **No silent exception for a source without events.** If a source provably provides no events, the pull request
   states the source, the evidence and the fastest way that remains, and the owner decides before the merge.
8. **Violations are defects, old and new.** Code that already breaks this rule is a defect awaiting repair and
   justifies nothing. A path that is added or changed and breaks the rule is a blocking defect in every review.

**What this means in this repository.** This process is the API the app talks to and the layer in front of the services
behind it. The following are requirements; where the code does not meet one today, that is a defect under point 8. The
source of an answer of this process (the cache, the database routes) has to report a change, by whatever means it
offers, and the report has to renew the answer; today timers renew it. Point 7 covers a source without events. A timer
also renews the upstream status in `/version`; the app does not show that status, so this rule does not cover it
([README.md](README.md#local-answers)). An event stream between the app and a service behind this process has to pass
through event by event. Today two kinds do: a `text/event-stream` answer of `WALLET_API_URL`, and an upgrade (for
example a WebSocket) tunnelled to `BACKEND_URL`, whose bytes pass in both directions as they arrive. An upgrade is
closed here, not tunnelled, when its path is invalid, when its path is `/v1/wallet` or below it, or when the request is
listed (`isKnownLocalRequest`); every other upgrade is tunnelled to `BACKEND_URL`. Whether a request is listed depends
on more than its path ([This process](#this-process)). The answer to an HTTP request forwarded to `BACKEND_URL` is held
back until its end. When a stream breaks, the client has to learn it at once, so that the app reconnects and catches up.
A reload has to start the real comparison at once, off the request path of a listed route, and the app has to learn that
it runs and how it ended; today a reload that sends a listed request only reads what is stored. The rules of this
repository on response times stay as they are: a listed request never waits on `BACKEND_URL`, and an event stream of
`WALLET_API_URL` is judged by its opening ([docs/response-time-rule.md](docs/response-time-rule.md), item 4). That item
does not cover a tunnelled upgrade, which leaves no response-time line. What the app may do and which connections it may
open is defined only in its own repository
([DFXswiss/app](https://github.com/DFXswiss/app/blob/develop/CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based)).

## Affected tests and response times

The rule is defined once, in DFXswiss/agent:
[What a pull request tests and measures](https://github.com/DFXswiss/agent/blob/develop/images/harness/RULES.md#what-a-pull-request-tests-and-measures).
Here it means:

- The tests of the software and the measurement of the response times are
  separate. No test of `test/`, `scripts/` or `packages/core`, and no run of
  `test/heavy-runs.json`, fails because a request or a statement took longer
  than a time bound; a row of `docs/test-results.csv` is never red or ignored
  for such a time. The measurement below alone judges the rule, and a time
  over the maximum of its endpoint stands only in its list. A test may still pin which timer of
  the software ends a request (the deadline of a known route, the cut of a
  statement, a retry window, the shutdown grace) with a lower bound, its log
  line or the recorded timer, never with an upper bound on elapsed time. A
  watchdog of several seconds that names an event that never arrives (a
  stream event, a child process that hangs) only replaces a hang of the job.
- A test that stops before its last check is no passed test. Node ends with
  exit code 0 also in the middle of a check, so the light suites start each
  script test with `bash test/run-test.sh '<its last line>' <command>`
  (arm `runs_to_end` of `test/test-server.sh`).
- The list of the endpoints is `docs/response-times.csv` with the entries in
  `docs/response-times/`. A renewed row is a new file there, so two pull
  requests that renew one row do not conflict
  ([README](docs/response-times/README.md));
  `node scripts/response-times/update.js --show` prints the list.
  `node scripts/response-times/check.js` names the rows that are due for a
  release, with `--base origin/develop` those of a change. The light check
  `test` runs the latter on a pull request into `develop` and the former on
  `develop` and on the release pull request into `staging`; `Release source
  branch` runs the former on the release pull request into `main`.
- Every row holds the maximum response time of its endpoint (`max_ms`), written
  out also for the default of 500 ms, and a maximum above the default its reason
  (`max_reason`): the nature of the endpoint, never that it is slow today.
  `node scripts/response-times/update.js --max '<endpoint>' <ms> ['<reason>']`
  sets it in the CSV file itself, since an entry has no place for it; a new
  endpoint gets its row there with the default. A maximum other than the default
  of an endpoint this process answers itself goes into
  `ENDPOINT_MAX_RESPONSE_MS` (`src/config/response-time.ts`) as well.
  `check.js` is red, whatever a change touches, for any row without a valid
  maximum, for one above the default without a reason, for an endpoint without
  a row, and when the row and that table differ.
- `node scripts/response-times/measure.js ['<endpoint>' ... | --base <commit>]`
  measures them after `npm run build`. The rows `ANY ...` go to a local
  upstream that answers at once, so their time holds only the route and the
  forwarding.
- For a release a value may also come from the log of staging or Production:
  `node scripts/response-times/update.js <log>`.
- The rule also says when a row may be ignored until a time (its column
  `ignored_until`). Set and end it with
  `node scripts/response-times/update.js --ignore '<endpoint>' 2027-01-10T00:00:00Z`
  and `--unignore '<endpoint>'`.
- `.agent/measuring.json` tells the nightly measuring run of agent.dfx.swiss how
  to renew this list and `docs/test-results.csv`. It names only the commands of
  this file; a change of their output or of what they need changes it and
  `scripts/measuring-setup.sh` as well. That run alone writes measured results
  into the two CSV files (`--into-file`, `--new`). Its `over` is one number for
  the whole list and repeats the default maximum.
- A value over the maximum of its endpoint from the log of Production goes into
  `docs/production-values.csv` too: that run then keeps its row when a test VM
  was faster (`node scripts/response-times/update.js --keep-production`).
  Whoever repairs the endpoint removes its line there.

## Deviating From These Rules

These guidelines are binding. A deviation is declared and granted as rule 1 of the
[pull request quality rules](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#pull-request-quality-rules)
of the A38 method says.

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

The 100% coverage gate applies to all production TypeScript in `src/`. c8 measures the compiled `dist/**/*.js` and reports it against `src/` through the source maps. The `scripts/` directory contains local start helpers, the script that renews `docs/response-times.csv` (its tests run in `bash test/test-offered-routes.sh`), the check of the live tests (`scripts/live-tests/`, its tests run there too) and the scripts that start one heavy test run and enter its result (their tests run in `bash test/test-a38-guard.sh`) and is not copied into the Docker image, so c8 excludes `scripts/**`. The root gate also excludes `packages/**`: packages/core has its own 100% gate on its TypeScript sources (`packages/core/.c8rc.json`, run by `test/core-suite.sh` inside `bash test/test-server.sh`), and it is not copied into the Docker image either. Production code in `src/` must not be excluded, and production code must not be listed in `--exclude`.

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
allowlist, the field `liveTest` of every row, and the tests of
`scripts/response-times/`, which also fail when `docs/response-times.csv`
lacks an endpoint of the code),
`bash test/test-release-source-branch.sh`,
`bash test/test-release-ancestry.sh` (the cases of
`scripts/release-ancestry.sh` on synthetic histories),
`bash test/test-auto-release-pr.sh`, `bash test/test-a38-guard.sh`,
`bash test/test-release-environments.sh`, and last the checks of the response
times and of the heavy test runs ("Affected tests and response times").
The job has `timeout-minutes: 3` (see "CI runs" for the chain limits), and
every other job that starts by itself has a limit under 10 minutes. No heavy check runs in the CI, neither by itself nor by hand; the CI only judges the
rows of the heavy runs ("Heavy suites" below).
Employees are not required to run it locally; those seven commands and those two checks are the
local equivalent (`npm ci` first if `c8` or `yaml` is missing; `jq` is needed
by the CI start rule test). A pull request runs `test` only after the Review 1
record of its head; see "CI start rule" below. No label starts anything; there is no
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

The light job `test` starts no service, and `bash test/test-server.sh` never
starts `test/db-routes.pg.test.js`. That test needs a real Postgres: it is the
heavy run `db routes pg` of `test/heavy-runs.json`, which starts its own
`postgres:17` in Docker and runs outside the CI only.

For the heavy test runs the rule stands in
[DFXswiss/agent](https://github.com/DFXswiss/agent/blob/develop/images/harness/RULES.md#what-a-pull-request-tests-and-measures).
Only here:

- List: `docs/test-results.csv` with the entries in `docs/test-results/`, which
  work like those of the response times ([README](docs/test-results/README.md));
  `node scripts/heavy-runs/enter.js --show` prints it. Definition of the runs:
  `test/heavy-runs.json`; after a run is added or removed there,
  `node scripts/heavy-runs/enter.js --rows` gives the list its rows;
  the arm `heavy_runs` of `test/test-a38-guard.sh` fails when a heavy test
  belongs to no run or a file of `src/` to no topic and is not `central`.
- Start: `node scripts/heavy-runs/run.js 'db routes pg'`. It needs
  `npm ci` and Docker. Enter the result:
  `node scripts/heavy-runs/enter.js <log>`.
- Check: `node scripts/heavy-runs/check.js` names the runs that are due for a
  release, with `--base origin/develop` those of a change. They run in the same
  places as those of the response times ("Affected tests and response times"),
  but on a pull request into `develop` the verdict is the commit status
  `heavy test rows` and never turns `test` red.
- On `develop` a row that is red, missing or too old turns `test` red until it
  is renewed or ignored. That holds the release into `staging`, not a pull
  request into `develop`, so the repair can be merged.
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

No CI before Review 1. When the checks of a pull request start, and what a
review record is, is defined in the A38 method:
[Start and budget of the checks](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#start-and-budget-of-the-checks)
and [Review records](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#review-records).
It applies to every workflow of this repository. Local facts:

- The review process itself takes no runner of this repository: the Hub of agent.dfx.swiss reads the review records and the `local_ci` record of the head from the Agent database and reports its decision as the check run `agent/approval` (see "What still runs before Review 1").
   No comment starts a run, and no commit status either, also not a release record of stage 3 of the release (Test and review protocol, below): `release gate` reads the records when it runs, on the release pull request's own events or by hand.
- The nightly measuring run of agent.dfx.swiss (ADR-2852 of DFXswiss/agent)
  renews the rows of `docs/test-results.csv` for the head of `develop` in test
  VMs of the platform, never on a runner of GitHub and never for a pull
  request.

Items 4 and 5 keep the numbers that workflows and tests name:

4. A newer commit cancels everything of the older one at once (the light
   group below). No deploy run in progress is cancelled: `front-api DEV`, `front-api PRD` and `core publish` have no group, so every run goes to its end; `front-api STG` queues in its group `front-api-stg`, where GitHub keeps one waiting run and a newer run (push or dispatch) replaces a still waiting one, and the last run of the group publishes its commit; a dispatch from a ref other than `staging` can replace the waiting push run and then fails its branch check, so the workflow is then run again on `staging`.
   No workflow trigger has a `paths` or `paths-ignore` filter: on a release pull request or a pushed branch, a newer commit that drops every matching change would start no newer run, and the run of the older commit would not be cancelled.
   The cancellers have four limits, each described with the canceller below: (1) a pull request with a merge conflict starts no `pull_request` run, so closing it fires no canceller; (2) a newer commit on `develop` or `staging` that leaves a release pull request conflicted starts no newer run there, so its older runs go on to their end; (3) a skip instruction in a commit message (`[skip ci]`, `[ci skip]`, `[no ci]`, `[skip actions]`, `[actions skip]`, or the trailer `skip-checks: true`/`skip-checks:true`) skips the cancellers of that commit, in the head commit of a pull request the close canceller too; (4) a branch created before this rule has no canceller and the old group until `develop` is merged into it once.
5. These exceptions, and no other; the first, the third and the fourth are those of the A38 method:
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
     a head that is a case variant of `develop` or `staging` (for example `Develop` into `staging`) passes the job condition of `test`, because GitHub compares strings in expressions without case, and its first step, a case-sensitive bash check, fails it before any checkout. Such a pull request costs only the seconds of the failing first steps of `test` and `Release source branch` and of the two report jobs of `test`, and into `main` (a head `Staging`, or a base `Main`) also the seconds of `release gate`, whose verdict step fails it case-sensitively before it writes a check run, nothing else: no other run follows.
   - The pull request of the nightly measuring run into `develop`: the Hub
     dispatches `test` for exactly the head it wrote itself, without a
     Review 1 record.
   - A pull request into `develop` that no task leads: the Hub dispatches
     `test` for its head without a Review 1 record, because nobody orders its
     review.

Whether a review stays valid at a later head is decided only by
[the central rule of DFXswiss/agent](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#review-records).
The light checks must be green at every head, and what this file asks for beside the reviews stays.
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
When the branch moved between the Hub's check and the dispatch (`inputs.head` is not `github.sha`), the first step of `test`, before any checkout, fails the run: "the branch moved after the gate's check; the new head needs its own dispatch".
This costs seconds of a runner only in that race; the newer commit needs its own dispatch.
The failed run starts no further run: no workflow of this repository has a `workflow_run` trigger, so nothing listens to a light run. The accepted cost of the race is exactly one `test` job that takes a runner for a few seconds (its first step fails before any checkout), its two short report jobs, and a red `test` check on the newer commit until its own dispatch gives the real run.

Where each run takes its workflow file from: a dispatch runs the file of the ref it names, so the Hub's dispatch of `test` runs the `test.yml` of the head branch. The canceller runs the file of the event's commit: on `push` the pushed commit, on `pull_request` closed the pull request's commit as for every `pull_request` event. A branch whose files lack the canceller therefore cancels nothing.
A pull request's own changes to workflow files take effect before Review 1: the `push` and `pull_request` runs of a commit use the workflow files of that commit, so a commit that adds or changes a workflow with `push` or `pull_request` triggers can start a run that takes a runner before any Review 1 record exists.
The claim that a dispatch reaching a moved head fails in its first step holds only while the new tip keeps that first step of `test`: a dispatch runs the workflow file of the branch's new tip, not the one the Hub checked.
Changes to workflow files (`.github/workflows/`) therefore need the review of a person before they are merged, also when no CI ran on them.
Skip instructions in commit messages (`[skip ci]` and the others listed in the canceller limits below) stop the cancellers; such markers must not be used in this repository.

Old branches and required checks: a branch created from `develop` before the light workflow had the inputs `pr` and `head` cannot take a dispatch with them, so the intended required check `test` does not run on that branch. Its pull request events use the workflows of the merge with `develop` (no run before Review 1).
For such a branch the owner's order is to take `develop` into it once (a merge of `develop`), then the new head needs its own dispatch.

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
`develop`, except the light checks of the nightly measuring run's pull request
and of a pull request no task leads (item 5). On a pull request into `staging`
or `main` that is no release, the one CI run is the second, narrow exception of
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
`A38 / report`).

This rule holds for `release gate` (stage 3 of the release, below) as well; it is no exception.
A release record therefore starts nothing here: after both reviews are recorded, a person runs the release gate again by hand (`gh workflow run release-gate-main.yml -f pr=<number>` from the default branch) or closes and reopens the release pull request.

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
| `release gate` (`release-gate-main.yml`), control | the release pull request `staging` → `main` (opened, synchronize, reopened; its verdict job); by hand from the default branch (its gate job); no comment and no schedule | job `if:` skips every other pull request and branch of a dispatch, except a case variant (GitHub compares the condition without case: a branch `Staging` into `main`, or `staging` into `Main`), whose `pull_request` run fails in the verdict step's case-sensitive release check and never ends green; it writes the check runs `release gate / <item>` and `release gate` on the head of a pull request into `main` only (Test and review protocol); it starts and cancels no run and reads none, and its verdict job ends green while the gate is pending, which is no verdict; its job-level queue per pull request number never cancels a run in progress |

Light checks of this repository:

- `test` (`.github/workflows/test.yml`): `npm ci`, the seven bash commands
  and the checks of the response times and heavy test runs above, the unit and pin tests of `server.js` with its c8 coverage gate, no
  service container, database, browser or Docker build. It has a limit of 3
  minutes and takes about 1 to 1.5 minutes.
  GitHub does not count the check runs of a dispatched run on a pull request.
  So the jobs `report-pending` and `report-result` of the same file post the
  result of a dispatched run on its commit as
  the commit status `test (workflow_dispatch)`: `pending` first, the
  result last, `error` when the run was cancelled. A run of a push or of a
  release pull request has the check run `test`, which counts, and posts no
  status. There the two jobs run for a few seconds and do nothing: skipped,
  they would leave skipped check runs, and the Hub merges a release only when
  every check run of its head is a `success`.
- The commit status `heavy test rows` is no light check. On a dispatch
  elsewhere than `develop`, `test` judges the rows of the heavy test runs the
  change touches and stays green when one is missing or red; `report-result`
  posts that verdict as this status, before the result of `test`. It is red
  until each of these runs has a renewed row that passed or is ignored, and it
  holds Ready and the merge through the Hub. A list that cannot be judged makes
  `test` red. When this status could not be posted, the result of `test` is not
  posted either and stays `pending`; re-run `report-result`.

**The result of the current head of `develop`.** Every push to `develop`
starts `test`, and a newer push cancels the run of the older one. The older
commit then has no result, which holds nothing: only the current head counts,
and it has a push run of its own. A head that is red because of a row of a list
gets green only by the commit that renews or ignores the row, which has a push
run of its own; a re-run judges the same row again. When the push run of the
head was cancelled or is missing, a person gets a result like this:

- Re-run the cancelled push run: `gh run list --workflow test.yml --branch develop --event push --limit 1`
  names it, `gh run rerun <run id>` starts it again. It gives the check run
  `test` on the same commit.
- When the head has no push run, dispatch one:
  `gh workflow run test.yml --ref develop -f head=<head sha>`. It gives the
  commit status above. Do not dispatch while the push run is in progress: both
  are in one group, so the dispatch cancels it.

#### Heavy suites

A heavy check (a test against a database or a browser, the full-stack E2E, a
coverage or load run of that size) never runs in the CI: not for a pull
request, not for a branch, not by itself and not by hand. No workflow may
start one, also not one with only `workflow_dispatch` or `workflow_call`. The
CI does one thing about heavy runs: it judges whether their rows meet the
rules (`node scripts/heavy-runs/check.js` and
`node scripts/heavy-runs/app-e2e.js`).

Heavy runs happen outside the CI, in the nightly measuring run of
agent.dfx.swiss (`.agent/measuring.json`) and with
`node scripts/heavy-runs/run.js`, whose result
`node scripts/heavy-runs/enter.js` enters as a row. The heavy runs of this
repository are those of `test/heavy-runs.json`, today `db routes pg`, the
Postgres integration test of the database routes
(`test/db-routes.pg.test.js`). The full-stack E2E of the product belongs to
DFXswiss/app, which has its rows. A new heavy suite is a new run in
`test/heavy-runs.json` with its row, never a workflow.

`test/ci-start-rule.test.js` fails when a heavy check returns: every job of
every workflow must be in its lists of light, canceller, control and deploy
jobs, whatever starts it, and no listed job, no script of `test/` and no npm
script of any `package.json` may start a heavy run. It reads their commands and
those of the shell files they call, wherever these are in the repository and at
any depth. It finds a start from another folder, without the file ending, over
two lines, by a path like `heavy-runs/./run.js`, through a variable that the
command or the `env` of its workflow, job or step sets, and by `node --test`
with a folder, a glob or no file at all. A command that names the tool counts as
a start, and so does a variable that holds it, unless the name stands in a
condition (`test`, `[`, `[[`), which starts nothing.

It does not follow these, so the review has to find them: a start inside a file
of another kind (a JavaScript file, a `Makefile`, an action), a path or a file
name that comes from an array, a parameter, `$GITHUB_ENV` or the output of
another command, a variable a shell file gets from its caller, the folder a
shell file is called from (it is read as if it started in the root), a copy of
the tool or of a heavy test under another name, and what lies in a folder named
`node_modules`, `dist`, `build-test` or `coverage`.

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
The two report jobs of `test.yml` are no light jobs: `test/ci-start-rule.test.js` pins each as a whole (the condition of `test`, only steps that post, and only on a dispatch, no checkout, only `statuses: write`), and no other job may write commit statuses.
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
never skipped, so it never counts as passed. That commit needs its own
dispatch, which gives the real run. A branch whose light workflow lacks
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
names); a workflow that is not listed is refused, and no workflow may use
`status`, `check_suite`, `check_run`, `merge_group`, `pull_request_target` or
`pull_request_review`. It refuses the retired workflows of the old
in-repository gate and guard (`ci-after-review-1.yml`, `a38-guard.yml`,
`a38-pr-event.yml`) and any `workflow_run` that names `dfx pr guard`,
`a38 pr event` or `ci after review 1`. It refuses every heavy
check in the CI, also one that starts only by hand ("Heavy suites" above).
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

The budget is defined in the A38 method:
[Start and budget of the checks](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#start-and-budget-of-the-checks).
The measured pushes of `develop`, `staging` and `main` and how to reproduce a total are in
[docs/ci-runner-budget.md](docs/ci-runner-budget.md).

### CI runs

Every workflow runs on GitHub-hosted runners (`ubuntu-latest`, and
`ubuntu-24.04-arm` for the image builds); there is no self-hosted runner.
Every run that a pull request, a comment or a push starts
ends within ten minutes, together with the runs it starts and the waiting in
concurrency groups. Each job has a `timeout-minutes` that keeps it there:

- After a Review 1 record the Hub dispatches `test` (3), beside it
  `report-pending` (1) and after both `report-result` (1): 4 minutes. The two
  belong to every run of `test` below as well.
- A release pull request starts `test` (3) and `Release source branch` (5),
  in parallel: 5 minutes.
- A push to `staging` starts `test` (3; a newer push to the same branch
  cancels the older run), `front-api STG` (2, may queue: 2 + 2) and `Auto
  Release PR`.
- The release pull request into `main` starts the verdict job of `release
  gate` (3), which may queue behind a
  manual gate run of the same pull request (3), and the other way round: 6
  minutes. It writes the check runs `release gate / <item>` and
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
Nothing leaves draft by itself (the A38
scope excludes `staging` and `main`, `a38.exclude` in
`.github/pr-guard.json`), and marking it Ready starts no run. The order is: a person
closes and reopens the release pull request after the bot's last head; a real
`success` run of `test` on the head is awaited, the pull request is marked
Ready and merged under the merge conditions of the A38 method
([Ready and who merges](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#ready-and-who-merges))
(`staging` → `main` only
by a person).

A slow job is made faster, not given a higher limit. Each pushed branch has
a `test` group of its own (never one per commit): a newer push to the same
branch cancels the older run, and one commit that reaches `develop` and
`main` runs once per branch. Arm `ci_workflows` pins the exact limit of every
job and these groups.

The job that runs pull request code (`test`) reads no secret, gets a
read-only token (`contents: read`) and checks out without persisted
credentials. The two jobs that post its commit statuses may write statuses and
run no code of the repository; `Release source branch` also has a read-only token, reads no
secret and checks out without persisted credentials. No workflow starts on
a comment or on another workflow's run; the Hub of agent.dfx.swiss dispatches
the light workflows with its own credentials, outside this repository.

Every action from outside this repository is pinned to a full commit SHA.
Third-party actions carry their tag as a comment. Arm `ci_workflows` of
`test/test-a38-guard.sh` pins these rules, the pull request chain sums and the two queue sums.

## Git & PRs

- The branch flow, the draft, signed commits and who opens and merges a pull
  request follow the A38 method:
  [Branch flow](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#branch-flow),
  [Draft and lifecycle](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#draft-and-lifecycle) and
  [Ready and who merges](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#ready-and-who-merges).
  The points below are local facts.
- Feature branch names are short and unique. An 8-character work prefix plus a
  topic is fine. `feat/` and `fix/` prefixes are not required.
- Commit subjects: imperative mood, no trailing period.
- Do not rewrite already-pushed commits to re-sign.
- Squash-and-merge when merging to `develop`. GitHub's default squash message
  of a pull request with several commits holds the PR title and every commit
  message. A skip instruction in any of them (`[skip ci]`, `[ci skip]`,
  `[no ci]`, `[skip actions]`, `[actions skip]`, or the trailer
  `skip-checks: true`) would land in the `develop` commit and skip its push
  runs (`test`, `front-api DEV`, `Auto Release PR`), so whoever merges removes
  such markers from the squash message. After the merge, check that these
  push runs of the merge commit started, and start a missing one by hand.
- The release automation that opens the release pull requests is
  `.github/workflows/auto-release-pr.yaml`.
- CI rejects a pull request into `staging` unless its head is this
  repository's `develop` branch, and one into `main` unless its head is this
  repository's `staging` branch (check name `Release source branch`). The
  check also rejects forks even if the branch has the expected name, and a
  release into `main` whose `staging` head carries a non-merge commit that is
  neither on `main` nor on `develop`.
- The same check judges `docs/response-times.csv` and `docs/test-results.csv`,
  each with its entries, for a release into `main` ("Affected tests and response times"). It judges the moment it runs, so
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
It is defined only in DFXswiss/agent: [docs/a38.md](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md). Local facts:

The gate of the Hub of agent.dfx.swiss judges A38 with its check run `agent/approval`, which replaces `A38 / report`; no guard workflow runs in this repository.
The configuration is `.github/a38.json` and `.github/pr-guard.json`.
`.github/pr-guard.json` keeps the lifecycle without auto-ready (`lifecycle.auto_ready` and `workflow_approval.enabled` are false).

### Which reviews Ready and a merge need

This is the only place of this repository that says it, and it is a pointer:

- A pull request into `develop` gets Review 1 and then Review 2. Which of them Ready and a merge need, who decides it and
  the exceptions are defined in the A38 method:
  [Which reviews Ready and a merge need](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#which-reviews-ready-and-a-merge-need).
- The value of the organization's merge setting for this repository and a base branch is read on the page
  `/o/<org>/settings/merge-rules` of agent.dfx.swiss or with `agent-platform repo merge-rule list --org <org>`.
  No file of this repository repeats that value.
- The reviews of this repository are review records of agent.dfx.swiss. While these records decide, the list
  `one_review_authors` of `.github/pr-guard.json` waives no review there, neither for Ready nor for a merge, and only the
  local command line tool `agent` acts on it: for a pull request opened by an account of the list, its own task records
  and steps can go on without the second review.

## Test and review protocol (A38)

This repository follows the A38 test and review protocol: the standard's
section "Test and review protocol" ([docs/a38.md](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#test-and-review-protocol))
and its ADR-1065 in `DFXswiss/agent`. This section is a pointer to that
protocol with this repository's row, not a copy of it. The protocol
complements the rules of this file and replaces none: when the light checks
start stays as the A38 method defines it
([Start and budget of the checks](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#start-and-budget-of-the-checks))
and the CI start rule above applies it.

| Repository | Branches | Light checks of a feature pull request and their touched-test selector | Heavy runs (outside the CI; their rows are mandatory in stage 3) | Stage 3 rows and records enforced by |
| --- | --- | --- | --- | --- |
| `DFXswiss/front-api` | develop, staging, main | `test` (the whole suite; its steps also require a response time of every endpoint the change touches; the entered results of the heavy test runs it touches are the commit status `heavy test rows`, no light check) | the heavy test runs of `test/heavy-runs.json` (today `db routes pg`), and the runs `e2e/…` of DFXswiss/app | `Release source branch` for a current row of each of them; the check run `release gate` (with one check run `release gate / <item>` per item) for the records, once it is a required check of `main` (admin setting below); until then the person who merges |

**Stage 1, feature pull request into `develop`.** After the Review 1 record
of the head the Hub dispatches `test`, which runs the whole light suite
(the seven bash commands of Build & Test) on every pull request. There is no
selection, so every light test the change touches runs, whatever the change:
fail closed by construction. The heavy tests of this repository are the runs
of `test/heavy-runs.json` (today `db routes pg`, against a real Postgres):
once `test` is green ([the order of the runs](https://github.com/DFXswiss/agent/blob/develop/images/harness/topics/run-order.md)),
the change's author starts a touched run outside the CI and enters its result in
the list of `docs/test-results.csv` and its entries (see "For the heavy test runs" above). The commit
status `heavy test rows` (CI start rule, light checks) is red while a run
the change touches has no current result. The heavy test that a change of an
offered route touches is the frontend E2E of `offered-routes.json`, which
belongs to the runs `e2e/…` of the app repository. It runs in the nightly
measuring run there, never in the CI.

**Stage 2, release pull request `develop` -> `staging`.** Only the light
checks of the release pull request's own run (`test`, `Release source
branch`). `test` judges both lists as a whole here, as it did on the push to
`develop`, so the release into `main` is not the first to see an old or red
row. No review records.

**Stage 3, release pull request `staging` -> `main`.** Before every merge, on
exactly its head:

1. the light checks `test` and `Release source branch` (required checks of
   `main`, as before); on a release into `main`, `Release source branch` also
   fails while a heavy test run of `test/heavy-runs.json` has no current
   result in the list of `docs/test-results.csv` and its entries (`node scripts/heavy-runs/check.js`), so
   those runs are enforced by it, not by `release gate`; it also
   judges the live tests on PRD
   ([Live test before an endpoint moves here](#live-test-before-an-endpoint-moves-here));
2. the rows of the full-stack E2E: on a release into `main`, `Release source
   branch` also reads the rows of the runs `e2e/…` of the public app
   repository from its `develop` (`node scripts/heavy-runs/app-e2e.js`) and
   fails unless each is green and at most 72 hours old, or ignored for now, as
   the app's own release does. A row whose run is gone is only named. It
   starts no test and reads no run of GitHub.
   What a green row says: the nightly measuring run tested `develop` of the
   app with `develop` of this repository, wallet-api and the API within 72
   hours. It does not say that exactly this release head was in that stack;
3. the release review: one review of the diff between `main` and the head,
   started on the page of the release pull request on agent.dfx.swiss and
   recorded there without a defect, with the release record below;
4. the Cloudflare security review of the range from the tip of `main` to the
   head, after the organization's internal security-audit procedure, started
   and recorded in the same place. Proposed pass criterion
   (waiting for the owner's confirmation): the run is complete, both
   validators passed, and no confirmed finding of severity critical, high or
   medium whose root cause the range introduced or changed is open on the
   head.

A new head needs 3 and 4 again (the security review over the added commits
only), with records on the new head.

**Release records.** The results of the two reviews are kept on
agent.dfx.swiss, not in this repository. Who may have a review recorded is
decided there alone: a person with a live grant to merge this repository into
`main`, which a merge manager gives and takes back
([how a release is recorded](https://github.com/DFXswiss/agent/blob/develop/docs/platform/pull-request-records.md)).
This repository holds no list of these persons, in no file and in no Actions
variable.

agent.dfx.swiss writes each result as one commit status on exactly the head it
is of, with its GitHub App `dfx-agent[bot]`:

- `release record / release review` (item 3);
- `release record / Cloudflare security review` (item 4).

The state is `success` for a passed review and `failure` for a failed one. A
status counts only when it has exactly one of these names, is on the head the
gate judges, and was created by the account `dfx-agent[bot]` of type `Bot`, as
GitHub names its creator. No other account, no other App and no workflow of
this repository can write a status with that creator; a status of anyone else
neither passes nor blocks. Per name the newest such status decides (time, then
id), so a new result replaces an older one: `success` passes; `failure` and any
other state are a failure of the item (`release gate / release review`,
`release gate / Cloudflare security review`); no status yet leaves the item
pending, because a review that is not recorded has not failed. A failed read of
the statuses stops the evaluation, which fails the gate. The gate never prints
the text of a status. No comment on the pull request is a record.

Without a passed record of both reviews on the head the check run `release gate` is never `success`: a missing record keeps it pending, a failed one makes it red.
The gate does not judge the content of the reviews.

**The release gate.** The workflow `release gate` (`release-gate-main.yml`)
judges stage 3 on the head and writes one check run per item on that
commit, `release gate / release
review` (item 3) and `release gate / Cloudflare security review` (item 4),
each `success`, `failure` or pending (a check run in progress), and the
overall check run `release gate`, the required check: `success` only when
every item is `success` and the head is this repository's `staging`,
`failure` when any item fails (or the head is another one), pending
otherwise. An item is pending until its record is there. Each check run links the run of the
gate that wrote it (the first one with its text); its text is fixed, printable ASCII and at most 140 characters. The
items are posted first and the overall check run last. An evaluation that
stops before it judged posts the overall check run as `failure`. Its gate
job (`release gate evaluation`) runs only by hand from the default branch
(`gh workflow run release-gate-main.yml -f pr=<number>` dispatches the
default branch; a dispatch with `--ref` of another branch judges nothing,
since it would run that branch's copy of the file). Its verdict job
(`release gate verdict`) runs on the release pull request into `main`
(opened, synchronize, reopened). Nothing else starts the gate: no comment,
no schedule and no finished run (develop's trigger rule, "CI start rule"
above). A release record therefore starts nothing here: after the reviews are
recorded, a person
runs the gate again by hand or closes and reopens the release pull request,
and only that new judgement picks up the records.
It posts a check run only when its state or its text differs from the
newest check run of that name on the head, so a repeated run adds no check
run to an unchanged head (GitHub caps the checks of one commit). The link is
not compared, since every run of the gate has another one. A head the gate
never judged has no check run `release gate`, which blocks the merge while
the check is required. On a `pull_request` event the verdict job never ends
green without judging once it runs: a closed pull request, or a case variant
of the release pull request that passes the job condition (`Staging` into
`main`, `staging` into `Main`, compared case-sensitively in the step), fails
the job. A pull request into `main` from any other head does not run the
verdict job at all: its job condition skips it, and a skipped job shows as
passed. Such a pull request gets no check run `release gate`, so the required
check stays missing, and the required workflow `Release source branch` (admin
settings below) fails it. This
also covers a crafted pull request into `main` whose head is the release
head's commit under another branch name: its skipped gate run is green on
that commit, but `Release source branch` runs on it too and fails on the
same commit (case "Crafted pull request on the release head's commit"
below). It starts nothing, checks out nothing and runs no code of the
pull request. No job is named like a check run of the gate (a skipped job of
that name would count as passed), and no workflow, job or check name carries
the protocol's name. Every trigger judges one pull request in the job-level
group `release-gate-main-pr-<number>`, which never cancels a run in
progress; the gate job judges the pull request of its input `pr`, and the
verdict job joins the same group. Items 1 and 2 stay with the required
checks `test` and `Release source branch`.
The verdict job ends the release pull request's own run (`pull_request`) red
on a `failure` and green otherwise, also while the gate is pending: an open
item is no failed check, so the release pull request shows no red job for it.
It does not cancel itself and does not wait; its log names the open items.
**A green job is no verdict.** It says only that the run judged the head
without a failure. The verdict is the check run `release gate` alone, which
stays pending until every item holds and so keeps the merge out once it is
required. Only that check run may be required on `main`, never the job
`release gate verdict` and never a rule "Require workflows to pass" with
this file. Such a run judges exactly
the head of its event and fails without judging when the pull request has
moved on (the run of the new head decides); manual runs end green and leave
the verdict in the check runs.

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
   `reopened` (`test/ci-start-rule.test.js` pins that set). The run
   of that event judges the head; it fails when a review has a failed record,
   and ends green while a review only has no record yet. The check run
   `release gate` is pending then.
2. The records come in: the release
   review and the Cloudflare security review are recorded on agent.dfx.swiss.
   Nothing starts the gate on them: after the reviews are recorded, a person
   runs the gate by hand (`gh workflow run
   release-gate-main.yml -f pr=<number>`) to update the check runs. The merge
   needs the check run `release gate` as `success`.
3. Only when the `pull_request` run ended red, a person also re-runs it
   (Actions → the run → Re-run jobs), or closes and reopens the release pull
   request for a new one, so no red job of an older state stays on the head.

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
the reviewed files, never a branch's own workflow file. The check run
therefore does not hold against a writer, and the result of the verdict job
is no substitute, because it is green for a pending head too. What holds is
that a person merges into `main`: before the merge that person opens the link
of the check run `release gate` on the head, checks that it is a run of
`release-gate-main.yml` in this repository, and checks the items and the
release records of the head themselves.

Admin settings, all required:

1. In the ruleset of `main`, rule "Require status checks to pass", the check
   `release gate` with the expected source GitHub Actions (README.md,
   Release environments, step 7), instead of the former `Release gate
   (main)`. The item check runs `release gate / <item>` are information and
   need not be required: the overall check run is success only when all of
   them are.
2. A ruleset "Require workflows to pass" for pull requests into `main` of
   this repository that pins exactly one workflow on the default branch
   (better: at a reviewed commit SHA, so a later change of `develop` does not
   change it):
   - `.github/workflows/release-source-branch.yml`: its one job has no
     job-level condition and runs on every pull request into `main`, and its
     first step fails, case-sensitively and before any checkout, every head
     other than this repository's `staging`.
3. No rule requires a job of `release-gate-main.yml`, and no ruleset "Require
   workflows to pass" names that file. Its verdict job ends green while the
   gate is pending and is skipped for any other head, so such a rule would
   let a merge through that the gate still holds back. A rule that names the
   file or the job today is taken out.

Crafted pull request on the release head's commit: a person with write access
opens a pull request into `main` from another branch that points at the same
commit as the release head. Check runs belong to the commit, so it carries
the same check run `release gate` as the release pull request, pending or
failed as well, and never an earlier `success`. The verdict job skips it;
that green run proves nothing, like every green run of this workflow.
`release-source-branch.yml` has no job-level condition, runs on that crafted
pull request too and fails (its head is not `staging`);
`test/test-a38-guard.sh` checks the part this repository controls
(`release-source-branch.yml` has one job without a job-level condition), and
`test/ci-start-rule.test.js` fails a job-level condition there (mutation
`release-source-job-if`).

Re-runs and order: every run of the gate, the release pull request's own
`pull_request` run and its re-run included, judges in the same job-level group `release-gate-main-pr-<number>`,
which never runs two judgements of one pull request at once. So no
`pull_request` run can post a `success` over a newer `failure` of a manual
run; each run judges the state at its own time and posts after the
runs before it.

Even with all of these settings the gate does not hold against
a writer who forges the check run ("Forging" above): the person who merges
checks stage 3 on the head themselves. Where the ruleset "Require workflows to
pass" is not available (it is an organization ruleset, and not every GitHub
plan offers it), `Release source branch` is a required check only (README.md,
Release environments, step 5).

The records need no setting in this repository: the installation of the App
DFX Agent covers it with the permission to write commit statuses, and who may
have a review recorded is changed on agent.dfx.swiss.

Limits of the gate:

- The verdict job: a green run of it may stand for a pending gate and stays
  green whatever later records say. The person who
  merges reads the check run `release gate` on the head at merge time, never
  the job.
- Pending check runs (unverified GitHub behaviour): a pending item is a
  check run in progress written with `GITHUB_TOKEN`; the gate replaces it by a
  newer check run of the same name, and GitHub shows the newest one.
- Records: write access to this repository forges no record, since GitHub names
  the creator of a status and only the platform's App carries the name
  `dfx-agent[bot]`. It can still forge the check run `release gate` itself
  (above). Whoever can act as that App can write a record; the gate trusts it.
- A record that comes late: the platform writes a result to GitHub shortly
  after the review finished and tries again when GitHub does not take it.
  Until the status is there, the item is pending.
- Staleness: a `success` stays on its head until the gate runs again: a
  manual run, or a `pull_request` run after a person closes and reopens the
  release pull request. No status, comment or schedule
  starts it, so a later failed record withdraws nothing
  until a person runs the gate again; the person who merges runs it right
  before the merge.
- A runner that dies while it judges (the job's time limit, an outage)
  posts nothing, so the previous verdict of that head stays until the next
  judgement (a manual run, or the run after a close and reopen).
  An error the script sees posts the overall check run as `failure`. The
  job itself is red when its runner dies.

Where two rules meet (each kept):

- Item 5 of the CI start rule (release pull requests get no review records)
  and the release review: the release review is a release record, not a review
  record given with `review.verdict`, so item 5 holds.

## PR description form

The text of a pull request is defined in the A38 method:
[Pull request text and notes](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#pull-request-text-and-notes).
Local facts:

- Leave a blank line after `</summary>` so GitHub renders Markdown inside the
  details.
- The platform reads the next two lines from this file, so they stay word for
  word:

Visible summary: at most four sentences of English, then at most four sentences of German, labeled `EN:` / `DE:` on their own lines.
Required summary: both `EN:` and `DE:`, in every pull request, also a Markdown-only one and a draft.

The language of everything in this repository and the wording of its rules follow the A38
method ([Language](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#language)). The
only exceptions to the language and the wording are the required `DE:` block of a pull request text, which is
the German summary only (also in the release pull requests that
`.github/workflows/auto-release-pr.yaml` opens), and the sentences that `test/test-a38-guard.sh` requires word for word (for example
"the owner's order is to take `develop` into it once"), which change only
together with that guard. The reason and the date of a decision belong in the
pull request that brings it, not in the rule text.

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
   The row also has the field `liveTest`:
   [Live test before an endpoint moves here](#live-test-before-an-endpoint-moves-here).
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
- Live tests of the app check the use of endpoints this process answers on the
  development and the production system. The app repository describes what such
  a test checks to count as coverage of an endpoint, the table of the endpoints
  with their tests per environment, and the rules for tests on production:
  [What counts as live coverage of an endpoint](https://github.com/DFXswiss/app/blob/develop/docs/test-environments.md#what-counts-as-live-coverage-of-an-endpoint).
- A listed client request must **never wait** on `BACKEND_URL`. A cache miss
  or missing database row is `503` `not served`
  immediately. Background refresh may ping `BACKEND_URL` off the request path
  and must not delay the response. That a timer starts this refresh, and not a
  change reported by the upstream, is a defect against the
  [hard rule on events](#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based).
  GET/HEAD `/` is local `302` `Location: swagger`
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
  `BACKEND_URL` like every other unlisted request, with no deadline. A listed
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
- One request target with a query is listed all the same
  (`QUERY_GET_TARGETS`): a GET/HEAD without a non-empty `Authorization` whose
  target is byte for byte `/v1/asset?includePrivate=true`, the asset list with
  the private assets that can be traded, as the app asks for it without a
  token. The comparison is of the whole target after the path check: the query
  string is never parsed, decoded or folded, so another value or case, another
  or a further parameter, a repeated one, an escape or a trailing `&` is
  forwarded, and so is every request with a non-empty `Authorization`. Its copy
  is fetched in the background with that query and without a token and kept
  under the whole target (`cacheKey`), apart from the copy of `/v1/asset`:
  neither request ever gets the copy of the other, also while its own is cold
  or expired (then `503` `not served`, never a forward). Its preflight, an
  `OPTIONS` of the same target with `Access-Control-Request-Method: GET`, is
  answered like the ones below. A target joins the list only with a live test
  of its use.
- HEAD on a listed path is listed. It follows the same local body rules as GET
  and sends an empty response body.
- The CORS preflight of a listed GET is listed: an `OPTIONS` with
  `Access-Control-Request-Method: GET` and without a query string, on a
  `PREFLIGHT_PREFIXES` entry (`/v1/fiat`, `/v1/country`, `/v1/language`,
  `/v1/setting`) or on a nested path below one that is known from the swagger
  snapshot (`isLocalPreflight`, part of `isKnownLocalRequest`). These are the
  listed prefixes the app asks for with a GET without a query, so that a live
  test can cover the preflight; a prefix joins the list only with such a test.
  It is answered `204` with the CORS headers of the upstream HTTP backend and
  `x-front-api: local`, from no state, and `Authorization` is not read. Every
  other `OPTIONS` is unlisted: one that asks for another method or for none,
  one with a query string other than the listed target above, and that of
  every other listed path (`/`,
  `/version`, `/v1/asset`, `/v1/statistic`, `/v1/coin`, `/v1/bank` and the
  paths below them).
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
  Forwarded requests have **no** deadline in this process. Do not attach one
  to the forward path. A forwarded call is measured end to end here against
  the maximum of its row without being cut
  ([docs/response-time-rule.md](docs/response-time-rule.md)).
- The swagger snapshot is an **allowlist** of paths this process serves, not a
  denylist. It is read in the background only to find listed nested paths to
  pre-fill; this process no longer serves it. When the upstream exposes no
  swagger snapshot, no nested path is listed and all of them are forwarded.
- Never serve an expired cache body.
- Every **known** HTTP response from this process must complete within the
  **maximum response time** of its endpoint, 500 ms unless its row says
  otherwise (`src/config/response-time.ts`). That bound is technical and always
  enforced, not a target. The process must cut a known request so the client
  never waits longer (`503` `response deadline exceeded`) and must emit an
  `ERROR` log that names the maximum. It is
  **forbidden** to add code on a known route that cannot finish in that
  time: forwarding to the backend, unbounded awaits, blocking work,
  uncapped outbound waits, sleeps, or any other path that would let a ping
  of a known route exceed it. `REQUEST_TIMEOUT_MS` may only lower
  background outbound waits for cache/swagger refresh, never raise them
  above the default maximum. Do not attach that deadline to forwarded unknown
  requests.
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
  passed unchanged. Headers of one connection only and `Trailer` are dropped in
  both directions (`dropConnectionHeaders`; README.md, Forwarding headers); an
  answer gets its headers from `answerHeaders`. The tunnel passes the bytes of
  its upstream unchanged.
- An exception while a forwarded request is built, sent or answered ends that
  request only (`containSend`, `endFailedForward`), never the process. Code
  that builds, sends or answers a forwarded request inside an event handler or
  a timer catches there: nothing above it does.
- Do not expose internals in responses (SQL credentials, backend hosts, or
  other secrets).
- Database routes (`src/db-read/`, README.md Database routes) keep the
  maximum of their endpoint by never touching the database on the request path: a request
  reads only the body of the last background read, which is at most
  `CACHE_TTL_MS` old, or gets `503` `not served` at once. Reads run only in
  the background, one pass at a time. Today a timer starts them; that is a
  defect against the
  [hard rule on events](#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based):
  a change in the database has to start the read. There is no read on a miss, no
  await on the request path and no fallback to the upstream cache or to
  `BACKEND_URL`. Every connection is capped (acquire and
  `statement_timeout` at the default maximum of 500 ms, at most 4 connections),
  and the boot never
  waits on the database. The entities are read-only declarations on the base
  classes of `@dfx.swiss/api-core`: no `synchronize`, no migrations, no writes;
  a read selects exactly the columns its mapper reads and keeps the
  upstream's query shape (no order of its own), and the body is the mapper's
  output serialized compactly like the upstream's. A new database route
  needs the same: a core mapper, an equal answer in the shadow comparison
  (`test/shadow/compare-master-data.js`), and a pin in
  `test/db-routes.test.js`.

## The maximum response time of every endpoint

Every endpoint has its own maximum response time, 500 ms by default. The rule is defined in the A38 method:
[Response times](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#response-times). The decision record of
this repository is [docs/response-time-rule.md](docs/response-time-rule.md). Local facts:

- **Measured at this process**, from the request line and headers received to the last byte of the answer handed to the
  transport, every wait included; a forwarded call counts end to end here, the upstream's work included.
  The deadline rules of "This process" stay as they are:
  a known route is cut at the maximum of its endpoint, a forwarded request is measured, never cut. An endpoint that
  waits on purpose has a maximum of its own that covers its wait ("Waiting endpoints" at the top of this file); what of
  an event stream is judged says [docs/response-time-rule.md](docs/response-time-rule.md), item 4.
- **Statements.** A database statement on a database route runs in the background and is capped at the default
  maximum (`statement_timeout`); no statement runs on the request path.
- **Violations.** A request over the maximum of its endpoint is a defect of priority 1, and no call is exempt. A
  forwarded call over it is repaired where its time is
  spent; when that is in the upstream HTTP backend, where the rule is not strict and a violation is documented, the
  call is documented with its figures in
  DFXswiss/app, `docs/response-time-inventory.md`, and this process keeps its own share of the call within the maximum.
- **Review:** REVIEW.md, section 13.

## Live test before an endpoint moves here

The live check runs the shared tests of DFXswiss/app
([docs/test-environments.md](https://github.com/DFXswiss/app/blob/develop/docs/test-environments.md)) against the
running systems around the clock, every few minutes. An endpoint is switched to this process only when one of these
tests covers its use in the app. This section is the whole rule; every other text links to it.

1. **What a switch is.** Every change after which this process itself answers a method and path it forwarded before.
   A wider match of a route that is already listed is a switch too, for example with a query string or a non-empty
   `Authorization`, and so is turning on a feature switch that has this effect.
2. **What covers an endpoint.** The live test walks a real flow of the app that uses the endpoint and checks the status
   and the content of the endpoint's answer. Once the switch runs in an environment, the test also checks there that
   this process gave the answer: `x-front-api` is `local`, `hit` or `db`, a header a forwarded answer does not get here.
   A page that merely opens, or a redirect to the login, covers nothing.
3. **Before the merge into `develop`** the live test has been green on DEV for 24 hours without a break.
4. **Before the release into `main`** it has been green on PRD for 24 hours without a break as well. That is possible
   before the switch: the upstream HTTP backend still answers the endpoint there, and the test checks the same use.
5. **After the switch** the live test keeps running, and its failure on PRD raises an alarm. As long as the endpoint is
   answered here, nobody removes the test, switches it off or takes its checks out.
6. **Proof.** The CI cannot read the monitoring. Someone who can read it therefore gives the proof in the pull request
   that enters the time: for each environment the first and the last green run, the number of runs between them, and
   that none of them was red.
7. **Merge blocker.** A live test that is missing, red or green for less than 24 hours blocks the merge: on DEV the
   merge into `develop`, on PRD the release into `main`. The rule comes on top of the frontend E2E ("Testing") and
   replaces no part of it.

**The field `liveTest`.** Every row of [offered-routes.json](offered-routes.json) has it. It names the spec file on the
default branch of DFXswiss/app, the title of the test and, per environment, the first green run of the unbroken series
in UTC:

```json
"liveTest": {
  "repo": "DFXswiss/app",
  "path": "e2e-stack/specs/shared/<file>.spec.ts",
  "test": "<title of the test>",
  "greenSince": { "dev": "2026-01-31T12:00:00Z", "prd": "2026-02-02T12:00:00Z" }
}
```

`node scripts/live-tests/check.js` judges the field in `bash test/test-offered-routes.sh`, without network or secret.
It fails for a row without the field or with a malformed one, and while `dev` is less than 24 hours old. It judges the
moment it runs, so a run that failed for the age alone is started again later.

PRD is judged by `Release source branch` alone, and only on a pull request into `main`: its step on the full-stack E2E
of DFXswiss/app calls `node scripts/heavy-runs/app-e2e.js`, which also runs the check with `--release` and then fails
while `prd` is missing or less than 24 hours old. A green `test` says nothing about PRD. When `Release source branch`
runs on the release pull request, and that no branch requires it today, says "CI runs"; until it is required, whoever
merges makes sure that it ran on the head and passed.

The check does not see a match widened by a query string or `Authorization`, a feature switch that is turned on, or a
red run in the monitoring; the review does ([REVIEW.md](REVIEW.md), item 11). It does not see either that the upstream
newly lists a nested path in its swagger snapshot, which this process then answers without a pull request here.

**Gaps.** The rows of `GAP_ROWS` in `scripts/live-tests/check.js` are answered here without a live test that meets this
rule. Such a row has `"gap": true` and a `note` that says what is missing. A gap allows no switch: a wider match needs
the live test first. No row is added to `GAP_ROWS`, and a row leaves it for good: `test/offered-routes.test.js` pins its
names and its length. A gap is closed in one pull request with the times of both environments, because the release into
`main` needs both; it takes the row off `GAP_ROWS` and lowers `GAP_COUNT` in that test.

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
and the swagger snapshot, and an `OPTIONS` also with what it asks for (nothing,
a GET, a POST), once with every feature off and once with the switch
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

There is no **known** HTTP response this process may take longer to finish
than the maximum of its endpoint. Known/listed routes are never forwarded.
Unknown/unlisted requests are forwarded and have no deadline here. Nested paths under a listed prefix
are listed only if known from the swagger snapshot; otherwise forwarded. HEAD
on listed paths is listed; a listed path with a non-empty `Authorization` or
a query string is not (an empty or whitespace-only `Authorization` counts as
absent).
`test/test-server.sh` pins `DEFAULT_MAX_RESPONSE_MS = 500` as its only
definition, the maximum of its endpoint as the inbound deadline of a known
route, that known routes are not forwarded, that unknown routes are
forwarded and belong to the upstream HTTP backend, the `ERROR` log, and the
background outbound cap. These pins check what the software does; no test
fails for the time a request, a statement or any other work took. How long a
request takes is judged only by the measurement of the response times and its
list ("Affected tests and response times"), never by a test or a heavy test
run.

Every path this process answers itself also needs **frontend E2E** coverage:
a real UI flow that hits that function, listed in `offered-routes.json`.
Those tests usually live in the consumer repository (for example
`DFXswiss/app` `e2e-stack/specs/buy.spec.ts`). This repository's CI
enforces the catalog, not the foreign suite. A mocked API intercept that
never reaches this process is not E2E of this layer. Nobody, neither a
reviewer nor an AI agent, merges a change to an offered function until that
E2E exists (on the default branch, a named branch or the head of a named pull
request of the named public repo). Before an endpoint is switched to this
process it also needs a live test
([Live test before an endpoint moves here](#live-test-before-an-endpoint-moves-here)).

`test/features.test.js` (arm `feature_config` of `test/test-server.sh`) pins
the versioned feature configuration: one file per environment, exactly the
keys of `FEATURES` with boolean values, `stg.json` equal to `prd.json` (the
raw files compared in every key and value, each differing switch named, no
allowlist; Feature configuration, Staging equals Production), the
refusal of an unknown `FEATURE_ENV`, every feature off while it is unset, and
the accessor. These checks hold whatever the current values are (no value pins;
"Switch changes", Development and release workflow).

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
The branch flow, who opens and merges a pull request, and feature switches are
defined in the A38 method:
[Branch flow](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#branch-flow),
[Ready and who merges](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#ready-and-who-merges) and
[Feature switches](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#feature-switches).
Beside the conditions of a merge named there, one more holds here: no review
comment on the pull request is left unanswered.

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
- An AI agent never merges into `main`, the production branch of this
  repository. Merging into `main` publishes the production image tag; that
  merge is a human decision, and it is not the production rollout.
- The AI agent develops and tests a feature locally, merges its pull request
  into `develop` (a feature with a switch is on there) and tests it on Develop. After passing tests it
  merges the release pull request from `develop` into `staging` (a feature with a switch is off there),
  tests on Staging that a feature with a switch
  is really off and has no unintended effect, runs regression tests of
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
- **New switches.** `dev.json`, `stg.json` and `prd.json` follow the A38 method
  ([Feature switches](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#feature-switches));
  in `test.json` a new switch is `true`.
- **Runtime overrides.** One may be added only if it can switch a feature
  off and never on. The one override is `FRONT_API_DB_ROUTES` (README.md,
  Database routes): it names which database routes of `dbMasterData` are
  answered from the database. It can only narrow what the feature allows,
  and it is the operational kill switch of the emergency exception: removing
  a path from it (recreating the container with the new value, no code
  deploy) switches that route back to the cache. While `dbMasterData` is off
  it switches nothing on.
- **Staging equals Production.** The rule is the one of the A38 method
  ([Feature switches](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#feature-switches)).
  Here nothing is exempt from it: no allowlist, no test exception, no second
  file, no override that switches a feature on and no environment variable that
  sets a feature switch (apart from the emergency off-switch of Development and
  release workflow, Emergency exception, which can only switch off; its
  follow-up configuration pull request changes `stg.json` and `prd.json`
  together).
  Because Production is live, the repair of a difference normally sets the
  Staging value to the Production value; where the Production
  value is the mistaken one, a person decides.
  An activation or deactivation pull request therefore changes the line
  of that switch in `stg.json` and in `prd.json` together, and the only
  difference left is one in time: for the versioned files between the
  deployment of `staging` and the merge into `main`, for the running
  Production until its rollout (Production rollout, below), and for an
  emergency switch-off until its follow-up configuration pull request.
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

Switching a feature on or off follows the A38 method: rule 6 of the
[pull request quality rules](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#pull-request-quality-rules)
and [Feature switches](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#feature-switches).
Local facts:

- **File.** The versioned configuration file of an environment is
  `config/features/<env>.json`.
- **`test.json` is no switch file.** `config/features/test.json` is the switch
  set of test harnesses and switches every feature on by definition; it is
  never switched in a one-line pull request. A new feature adds its `true`
  line there together with its key. "Every feature on in `test.json`" is a
  structural rule, not a position of an environment.

### Branches and environments

The branches follow the A38 method ([Branch flow](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#branch-flow)). Local facts: a push to `develop` deploys DEV and a push to `staging` deploys STG; a push to `main` only publishes the image `:latest`, and PRD is rolled out only after two valid approvals from whitelisted keys (see Production rollout below). `.github/workflows/auto-release-pr.yaml` runs after every push to `develop` or `staging` (and by hand) and opens the release pull requests `develop` -> `staging` and `staging` -> `main` whenever the head has commits the base lacks and no such pull request is open. The check `Release source branch` fails a pull request into `staging` whose head is not this repository's `develop` and one into `main` whose head is not this repository's `staging`.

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
  conditions of the A38 method
  ([Ready and who merges](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#ready-and-who-merges)),
  no release pull request is opened, and no image tag is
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
