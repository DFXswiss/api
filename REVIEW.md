# Review

**Waiting endpoints:** An API endpoint whose purpose is to wait for an event or status change (including long polling) is an endpoint with a row of its own in [docs/response-times.csv](docs/response-times.csv): its maximum response time covers its documented wait (its timeout), and the reason in that row names this nature. Its HTTP request may remain open for that wait and is not cut before its maximum. The event itself has to release the request at once; an endpoint built this way is no polling loop in the sense of point 3 of the [hard rule on events](CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based), while one that asks its source at an interval is. No endpoint is exempt from a maximum. Every individual wait request must be logged with its actual waiting duration. All other quality requirements remain applicable, and a known endpoint is not forwarded because it waits. Implementing such endpoints is separate work.

This is the contract for a standard pull-request review in this repository. It
is not a second copy of [CONTRIBUTING.md](CONTRIBUTING.md). Each item is pass
or fail. Any fail keeps the pull request as a draft or on changes requested.

**Blocking in every review:** an event that the user sees and that arrives by a
timer or by polling instead of by an event (item 14).

## 1. CONTRIBUTING.md applied fully and correctly

Every applicable rule in CONTRIBUTING.md is checked against the diff.
Deviations are judged by rule 1 of the
[pull request quality rules](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#pull-request-quality-rules)
of the A38 method.

This item includes the EN/DE PR-body form and GitHub-verified commits. A
missing `EN:` or `DE:` block is no fail and no finding: the task that owns the
pull request adds it on the spot, before the pull request is ready.

## 2. Required CI green on the head SHA

Job `test` is `success` on **exactly this** SHA. That job includes the 100%
coverage gate (`c8 --check-coverage` on all four metrics), the offered-route
catalog check (`test/test-offered-routes.sh`), and the pins of the
response deadline on known routes. A coverage miss or a catalog miss is a red
job, not a review note. No test fails for the time a request took; the
measurement of the response times alone judges that (item 13).

- `skipped` and a missing `test` check do not count as green. When a pull
  request gets its `test` run says CONTRIBUTING.md, CI start rule.
  Check runs belong to the commit, so its head may already show a
  `test` check of another run of the same commit; that does not count. Green means a real `success` run of `test` on the head as its
  newest `test` check, dispatched by the Hub of agent.dfx.swiss or started
  by a person for that head. The pull request shows it as the commit status
  `test (workflow_dispatch)`. A `test` that failed in its first step because
  its branch moved after the Hub's check is red, not a defect of the change:
  that head needs its own dispatch. A pull request held Ready whose newest `test` check is skipped must not be merged.
  It first gets a Review 1 record for its head (or a person's dispatch of
  `test` for that head) and a real `success` run.
  A release pull request runs `test` on its head only after an event of a
  person (close and reopen, or a person's commit): the bot opens it with
  `GITHUB_TOKEN`, whose events start no run. It is not merged before that
  run is `success`.
- `cancelled` is not a test failure and also not evidence.
- Image jobs (`front-api DEV` / `front-api STG` / `front-api PRD`) run on push
  to a branch, not on feature pull requests. They are not a gate for PRs into
  `develop`.
- For a release PR into `staging`: `test` is green, and the development image
  tag was already published from `develop`. For a release PR into `main`:
  `test` is green, and the `stg` image tag was already published from
  `staging`.
- Job `Release source branch` must be `success` on PRs into `staging` and
  `main`.
- For a release PR into `main` (stage 3 of the A38 test and review protocol,
  CONTRIBUTING.md): the check run `release gate` must be `success` on
  exactly its head. In progress (pending), failure or absent is not green;
  the check runs `release gate / <item>` name the item that is missing.

## 3. Target branch and release path

The target branch and who opens a release pull request follow the A38 method
([Branch flow](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#branch-flow)).
A manually opened PR into `staging` or `main` is fail — that part
is a reviewer check, not CI. Job `Release source branch` enforces only that
the head is the previous branch of the release path in this repository (not a
fork), for `main` that `staging` carries no non-merge commit outside
`main` and `develop`, and that head and base have exactly one merge base
(for `main` also: no `main` commit outside `staging` but its release merges;
`scripts/release-ancestry.sh`). It cannot tell an automatic release PR from a
manual one. GitHub starts no run of it while it reports the pull request as
conflicting; the failing `Auto Release PR` run is the signal then.

## 4. Mergeable, no conflicts

The pull request merges cleanly against its base.

## 5. Public-repository hygiene

The diff, commit messages, PR title, body, and comments obey the public
repository hygiene rule in CONTRIBUTING.md.

## 6. Tests cover the change

New or changed branches in `src/` (503 vs 200, cache hit/miss, allowlist,
timeout, deadline on known routes, unknown forwarding, poller gate) have a pin in `test/test-server.sh`. Workflow-gate
changes have a pin in `test/test-release-source-branch.sh`. Automatic
release-PR changes have a pin in `test/test-auto-release-pr.sh`.
CI workflow, CI start rule and A38 manifest changes have a pin in `test/test-a38-guard.sh`.
Changes to the image workflows, which jobs read publishing secrets, their
environments or their branch checks have a pin in
`test/test-release-environments.sh`.
A change to which requests are answered here versus forwarded updates the
expected rule in `test/routing-matrix.test.js`.
Green CI without a pin for a behaviour change is fail. Every production `*.ts` file
in `src/` must report 100% statements, branches, functions and lines; a new
file under the coverage include that is untested fails CI.
Feature configuration changes (a switch added or removed, its selection) have
a pin in `test/features.test.js`. What else tests check of a switch follows the
A38 method (CONTRIBUTING.md, Switch changes).

## 7. Secrets and boot config

No secrets in the repository. A new environment variable read at boot is named
in README.md. If the live value is missing in the deployment environment, that
is a blocker — name no environment. The exception is `FEATURE_ENV`: README.md
documents that while it is unset every feature is off, so a missing value
keeps today's behaviour and is not a blocker; a feature that is to be on in an
environment needs it set there.

Feature switches live only in `config/features/*.json` and are read only
through `isFeatureEnabled`. Fail if a new feature switch is an environment
variable, if a
file holds a secret, a connection setting or a non-boolean value, or if code
reads a file directly.

## 8. Image and workflow changes

Dockerfile, workflows, and tags `:beta` / `:stg` / `:latest` / SHA stay on the
existing pattern (`develop` → `:beta`, `staging` → `:stg` with `staging`
fed from `develop` only through the release PR, `main` → `:latest`, notify via
`DISPATCH_TOKEN` / `DISPATCH_REPO` when set). No silent change of `runs-on`,
secret names, or dispatch payload. Every job that reads a publishing secret
keeps its `environment:` (`production` / `staging` / `development`) and its
`Check publish branch` first step (README.md, Release environments).

## 9. Scope

Only what the pull request claims. No drive-by cleanup that violates
CONTRIBUTING.md or lands untested. A pull request that activates or
deactivates a feature follows CONTRIBUTING.md, Switch changes. Review guards
the value: check each changed line of `config/features/*.json` against the
order of a person that the pull request names.

## 10. Outward behaviour of this layer

If cache, 503 body, `x-front-api`, or self-answered paths change:
it is said in the PR body, a pin is present, and the swagger allowlist matches.

## 11. Usage catalog, frontend E2E and live test

[offered-routes.json](offered-routes.json) lists every path this process
answers itself. Each row has `usedIn`, `e2e` and `liveTest` (below). A pointer
of `usedIn` or `e2e` is either a
public repo + file (`repo` + `path` on the default branch, `repo` +
`branch` + `path`, or `repo` + `pullRequest` + `path` for the head of that
pull request, also from a fork; never both `branch` and `pullRequest`), or
`unidentified: true` plus a note. CI already fails
when a served path has no row or a row has empty fields. That is not
enough to merge.

- Fail if the pull request adds, removes, or changes how a self-answered
  path answers (status, body, cache, allowlist) and that
  row's `e2e` is `unidentified` **or** the named E2E does not actually
  cover that function **including the frontend**.
- The E2E may live in another public repository. It need not be on that
  repository's default branch. This repository's CI does **not** run those
  suites — the reviewer opens the named file (or the named branch / pull
  request) and checks it.
- A test that mocks the API and never reaches this process is fail.
- A unit or widget test without a UI flow through the real endpoint is
  fail for this item (it may still be a valid pin in the consumer). Do
  not list those files as `e2e`.
- Naming a private repository in the catalog, the diff, or the pull
  request is fail (item 5). Private consumers are a generic note, not a
  `repo` field.
- `unidentified` documents a gap. It is not a consumer and not E2E.
  Changing that path still needs a real pointer, or a written grant on
  the pull request.
- Unchanged catalog rows this pull request does not touch: a weak or
  unidentified E2E is still reported; deferring it needs a written grant
  on the pull request.

**Live test.** The rule is
[Live test before an endpoint moves here](CONTRIBUTING.md#live-test-before-an-endpoint-moves-here)
in CONTRIBUTING.md. Decide first whether the diff is a switch in its sense;
the CI does not see a match widened by a query string or `Authorization`, nor
a line of `config/features/*.json` that turns such an answer on. For a switch
a missing, red or too young live test is a merge blocker, and the grants above
do not cover it. The reviewer

- opens the spec file `liveTest` names on the default branch of DFXswiss/app
  and finds the test by its title: it walks a flow of the app that uses this
  endpoint in the way the switch takes over, and asserts the status and the
  content of the endpoint's answer; fail if it only opens a page or ends at
  the login;
- opens `e2e-stack/test-environments.json` there: the file is `true` for `dev`,
  and for a release into `main` or a new `prd` time also for `prd`;
- reads the proof in the pull request (first and last green run, number of
  runs, none red) and compares it with `greenSince`; fail without a proof, or
  when its last run is not a recent one;
- opens, for a release into `main`, the `Release source branch` run of its head:
  it passed, and its log has the line on the live tests with `DEV and PRD`; a
  green `test` does not judge PRD;
- checks for an environment where the switch already runs that the test asserts
  `x-front-api`;
- fails a switch whose row stays a gap, a row added to `GAP_ROWS` or
  `FIRST_GAP_ROWS`, a raised `GAP_COUNT`, and a gap whose note is not true.

Any fail on this item keeps the pull request as a draft or on changes
requested. There is no "follow-up E2E" for a new or changed offered
function unless the reviewer grants that in writing.

## 12. Known routes: the maximum of their endpoint. Unknown routes: forwarded

This process knows a fixed listed set of local GET/HEAD routes (GET/HEAD `/`
302 to swagger, version, fresh GET/HEAD cache, optional
Postgres). Every **known**
HTTP response must finish within the maximum response time of its endpoint.
Fail if `DEFAULT_MAX_RESPONSE_MS` is not 500 or the default is defined a second
time, if `REQUEST_TIMEOUT_MS` can exceed it for background refresh, if the
inbound deadline is missing on a known route or is not the maximum of its
endpoint, if a listed route is forwarded or waits on
`BACKEND_URL` on the request path, if a deadline miss on a known route does not
emit an `ERROR` log, if the change adds a known path that cannot finish in
its maximum. Forwarding a listed route is a hard fail.

Fail if the code forwards a listed GET/HEAD (a listed prefix itself, `/`,
`/version`, `/v1/statistic/status`, or a nested path known from the loaded
swagger snapshot) that has no non-empty `Authorization` and no query string, or if it
answers a request with a non-empty `Authorization` or a query string from the
local cache instead of forwarding it. An empty or whitespace-only
`Authorization` counts as absent (the app's SDK sends an empty header for
visitors without a session); fail if such a request is
forwarded instead of answered locally. Fail if a nested path under a listed prefix that this
process cannot fill (not in the loaded swagger snapshot) is answered `503`
`not served` instead of being forwarded.

One request target with a query is listed: `/v1/asset?includePrivate=true`
(`QUERY_GET_TARGETS`), for a GET/HEAD without a non-empty `Authorization` and
for its preflight. Fail if the comparison is anything but the whole target byte
for byte (a parsed, decoded or case-folded query string, a further or repeated
parameter that still matches), if a request with a non-empty `Authorization` is
answered here, if the copy of this target and the copy of `/v1/asset` share a
key, if either request can get the copy of the other (also while its own copy
is cold or expired: that is `503` `not served`), if the background fetch of the
copy sends a token, or if a target joins the list without a live test of its
use.

The CORS preflight of a listed GET is listed too: an `OPTIONS` with
`Access-Control-Request-Method: GET` and without a query string, on a prefix
of `PREFLIGHT_PREFIXES` (`/v1/fiat`, `/v1/country`, `/v1/language`,
`/v1/setting`) or on a nested path below one that is known from the loaded
swagger snapshot. Fail if it is forwarded, if its answer is not the `204` with
the CORS headers the upstream HTTP backend gives the same preflight, if it
reads `Authorization` or a cache entry, or if any other `OPTIONS` is answered
here: one that asks for another method or for none, one with a query string
other than the listed target above, or that of any other listed path. Fail if a prefix joins `PREFLIGHT_PREFIXES`
without a live test of its preflight.

Unknown routes (everything this process does not list) **must**
be forwarded to `BACKEND_URL`. They are not endpoints of this process; they belong to the upstream HTTP backend.
They have no deadline here. This
repository never names them. Fail if an unknown request is answered with
`503` `not served` instead of being forwarded, if a deadline is
attached to the forward path, or if the diff names a route outside the
known allowlist in docs, comments, catalog notes, or PR text.

## 13. The maximum response time of every endpoint

See [docs/response-time-rule.md](docs/response-time-rule.md). Fail if a change
makes forwarding slower, if it adds or changes a listed route without figures
that show every single request holds the maximum of its endpoint, or if it
raises the default, exempts an endpoint, or explains a slow request with the
test machine. Judge the reason of every maximum above the default
(`max_reason` in `docs/response-times.csv`): fail if it does not follow from
the nature of the endpoint, or says only that the endpoint is slow today.
This item measures; it attaches no deadline to the forward path
(item 12). The measurement of the response times (`scripts/response-times/`,
`docs/response-times.csv`) alone judges a time: fail if a test or a heavy
test run fails because a request or a statement took longer than a time
bound, or if a row of `docs/test-results.csv` is red or ignored for such a
time.

## 14. Every event reaches the user in under one second, event-based

The [hard rule](CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based)
of CONTRIBUTING.md. Ask of every diff: does it add or change a path by which
news for the user (for example a payment, a balance or a changed answer of a
listed route) gets into the system or to the app, and does a schedule, repeated
asking or the end of a time to live drive that path where an event should? If
yes, the diff fails and is not merged. A short interval does not help, and
neither does older code that works the same way.

Fail as well if the diff

- holds back, buffers or cuts an event stream between the app and a service
  behind this process, or hides from the client that it broke;
- lets a reload return stored data without asking the source anew (point 4);
- adds a periodic comparison without an event path beside it, or one whose
  finds are not logged as defects of that path (point 6);
- builds on a source that sends no events while the pull request lacks
  anything point 7 asks for, the owner's decision included.
