#!/usr/bin/env bash
# Pin test for .github/workflows/release-source-branch.yml
#
# Arms:
#   workflow and job name are Release source branch  job_name
#   pull_request into staging and main               trigger_bases
#   types include edited (base retarget)             trigger_types
#   BASE_REF / HEAD_REF / HEAD_REPO / THIS_REPO      env_vars
#   empty metadata refuses to pass                   empty_meta
#   staging expects develop, main expects staging    path_check
#   an unexpected base refuses to pass               unexpected_base
#   fork identity compared (HEAD_REPO vs THIS_REPO)  fork_check
#   branch compared (HEAD_REF vs expected)           head_check
#   staging extra commits rejected on main release   staging_extra
#   one merge base (scripts/release-ancestry.sh)     ancestry
#   response times checked on main release only      response_times
#   heavy test runs checked on main release only     heavy_runs
#   E2E rows of the app checked on main release only app_e2e
#   live tests on PRD checked on main release only   live_tests
#   mismatch exits 1                                 fail_closed
#   runs-on ubuntu-latest                            runner
#   no YAML if: key (skipped required check = pass)  no_skip_if
#   no continue-on-error (failed step still green)   no_continue
#   the old main-only gate is gone                   old_gate_removed
#
# The patterns below are literal workflow text, not shell expansions.
# shellcheck disable=SC2016
set -euo pipefail

repo_root=$(cd "$(dirname "$0")/.." && pwd)
wf="$repo_root/.github/workflows/release-source-branch.yml"

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

[ -f "$wf" ] || fail "job_name: missing: $wf"
grep -Fxq 'name: Release source branch' "$wf" || fail "job_name: workflow name Release source branch missing"
grep -Fxq '    name: Release source branch' "$wf" || fail "job_name: job name Release source branch missing"
grep -q 'pull_request:' "$wf" || fail "trigger_bases: pull_request missing"
grep -q '^      - staging$' "$wf" || fail "trigger_bases: branches staging missing"
grep -q '^      - main$' "$wf" || fail "trigger_bases: branches main missing"
for t in opened synchronize reopened ready_for_review edited labeled unlabeled; do
  grep -q "^      - ${t}$" "$wf" || fail "trigger_types: ${t} missing"
done
grep -Fq 'BASE_REF: ${{ github.event.pull_request.base.ref }}' "$wf" || fail "env_vars: BASE_REF missing"
grep -Fq 'HEAD_REF: ${{ github.event.pull_request.head.ref }}' "$wf" || fail "env_vars: HEAD_REF missing"
grep -Fq 'HEAD_REPO: ${{ github.event.pull_request.head.repo.full_name }}' "$wf" || fail "env_vars: HEAD_REPO missing"
grep -Fq 'THIS_REPO: ${{ github.repository }}' "$wf" || fail "env_vars: THIS_REPO missing"
grep -Fq 'Missing pull_request base or head metadata' "$wf" || fail "empty_meta: refusal message missing"
grep -Fq '[ -z "$BASE_REF" ] || [ -z "$HEAD_REF" ] || [ -z "$HEAD_REPO" ] || [ -z "$THIS_REPO" ]' "$wf" || fail "empty_meta: empty checks must be OR-combined"
grep -Fq 'staging) expected=develop ;;' "$wf" || fail "path_check: staging must expect develop"
grep -Fq 'main) expected=staging ;;' "$wf" || fail "path_check: main must expect staging"
grep -Fq "Unexpected base '\${BASE_REF}'; refusing to pass." "$wf" || fail "unexpected_base: refusal missing"
grep -Fq '"$HEAD_REPO" != "$THIS_REPO"' "$wf" || fail "fork_check: HEAD_REPO vs THIS_REPO missing"
grep -q 'not a fork' "$wf" || fail "fork_check: fork error message missing"
grep -Fq '"$HEAD_REF" != "$expected"' "$wf" || fail "head_check: HEAD_REF vs expected missing"
grep -Fq 'open every other pull request against develop' "$wf" || fail "head_check: error message missing"
grep -Fq 'git rev-list --no-merges "$HEAD_SHA" ^origin/main ^origin/develop' "$wf" || fail "staging_extra: extra-commit check missing"
grep -Fq 'if [ "$BASE_REF" != "main" ]; then' "$wf" || fail "staging_extra: the check must decide its base in shell"
grep -Fq 'ref: ${{ github.event.pull_request.head.sha }}' "$wf" || fail "staging_extra: checkout of the head SHA missing"
exits=$(grep -c 'exit 1' "$wf" || true)
[ "$exits" -ge 5 ] || fail "fail_closed: expected >=5 exit 1 paths, got ${exits}"
grep -Fxq '    runs-on: ubuntu-latest' "$wf" || fail "runner: ubuntu-latest missing"
grep -Fxq '      - name: Require one merge base with the base branch' "$wf" || fail "ancestry: step missing"
grep -Fq 'git fetch --quiet origin "+refs/heads/${BASE_REF}:refs/remotes/origin/${BASE_REF}"' "$wf" || fail "ancestry: fetch of the base missing"
grep -Fq 'bash scripts/release-ancestry.sh "$BASE_REF" "origin/${BASE_REF}" "$HEAD_SHA"' "$wf" || fail "ancestry: script call missing"
[ -f "$repo_root/scripts/release-ancestry.sh" ] || fail "ancestry: scripts/release-ancestry.sh missing"
# The ancestry step runs after the head check and after the checkout of the head.
head_line=$(grep -n 'name: Reject any head other than the previous branch of the release path' "$wf" | cut -d: -f1)
checkout_line=$(grep -n 'uses: actions/checkout@' "$wf" | cut -d: -f1)
ancestry_line=$(grep -n 'name: Require one merge base with the base branch' "$wf" | cut -d: -f1)
if [ "$head_line" -ge "$checkout_line" ] || [ "$checkout_line" -ge "$ancestry_line" ]; then
  fail "ancestry: step order must be head check, checkout, ancestry"
fi
# current_step <name>: the shell of the step.
current_step() {
  awk -v name="      - name: $1" '
  $0 == name { step = 1; next }
  /^      [-#]/ { step = inside = 0 }
  step && /^        run: \|$/ { inside = 1; next }
  inside { sub(/^          /, ""); print }
' "$wf"
}
# The step's shell with stand-ins for node, mktemp and git, so it fetches
# nothing: it runs the check for main only and fails with it. Prints what is
# wrong with the step.
current_gate() {
  local script=$1 step
  step=$(current_step "$2")
  [ -n "$step" ] || { echo "step missing"; return; }
  gate() {
    BASE_REF=$1 CHECK=$2 SCRIPT=$script bash -c 'mktemp() { echo /app; }; git() { echo "$*" >>"${FETCHED:-/dev/null}"; }; node() { [ "$*" = "$SCRIPT" ] && return "$CHECK"; return 9; }; '"$step" >/dev/null 2>&1
  }
  gate staging 1 || echo "a release into staging must not be checked"
  gate main 0 || echo "a passed check must pass"
  if gate main 1; then echo "a red check must fail"; fi
  if gate main 2; then echo "a check that could not judge must fail"; fi
}
problems=$(current_gate scripts/response-times/check.js 'Require a current response time of every endpoint')
[ -z "$problems" ] || fail "response_times: $problems"
problems=$(current_gate scripts/heavy-runs/check.js 'Require a current result of every heavy test run')
[ -z "$problems" ] || fail "heavy_runs: $problems"
app_step='Require a current result of every full-stack E2E run of DFXswiss/app'
problems=$(current_gate 'scripts/heavy-runs/app-e2e.js --root /app' "$app_step")
[ -z "$problems" ] || fail "app_e2e: $problems"
# It fetches the rows of the public app as files, without a token, and asks
# GitHub for no run of the app.
fetched=$(mktemp)
FETCHED=$fetched current_gate 'scripts/heavy-runs/app-e2e.js --root /app' "$app_step" >/dev/null
expected='-C /app checkout --quiet HEAD -- docs/test-results.csv scripts/test-runs/runs.json
-C /app ls-tree --name-only HEAD -- docs/test-results
clone --quiet --depth 1 --filter=blob:none --no-checkout --branch develop https://github.com/DFXswiss/app.git /app'
[ "$(LC_ALL=C sort -u "$fetched")" = "$expected" ] || fail "app_e2e: the step must fetch exactly the rows and the names of the runs of DFXswiss/app"
rm -f "$fetched"
if current_step "$app_step" | grep -E 'gh |api\.github\.com|TOKEN' >/dev/null; then fail "app_e2e: the step must use no token and read no run of GitHub"; fi
# The step with the real git and the real check, on local repositories in place
# of DFXswiss/app. The row of the list is green; the entry holds a red run.
app_work=$(mktemp -d)
trap 'rm -rf "$app_work"' EXIT
app_csv=docs/test-results.csv
app_runs=scripts/test-runs/runs.json
app_entry=docs/test-results/$(date -u +%Y%m%dT%H%M%SZ)-0123abcd.csv
# app_repo <name> <file>...: a repository whose develop tracks only these files.
app_repo() {
  local dir=$app_work/$1 now
  shift
  now=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  git init -q -b develop "$dir"
  mkdir -p "$dir/docs/test-results" "$dir/scripts/test-runs"
  printf 'test,last_run,duration_seconds,cpu_cores,result,ignored_until\ne2e/a,%s,1.0,1,pass,\n' "$now" >"$dir/$app_csv"
  printf '{"runs":[{"name":"e2e/a"}]}\n' >"$dir/$app_runs"
  printf '0123abcd,%s,1.0,1,fail,,e2e/a\n' "$now" >"$dir/$app_entry"
  git -C "$dir" add -- "$@"
  git -C "$dir" -c user.name=test -c user.email=test@example.invalid -c commit.gpgsign=false commit -q -m rows
}
# The step also judges the live tests on PRD (scripts/live-tests/check.js). So
# it runs on a copy of this repository's scripts with a catalog of its own: the
# job test must not judge PRD on the real offered-routes.json.
live_root=$app_work/live
mkdir "$live_root"
cp -R "$repo_root/scripts" "$live_root"
# live_row <hours green on PRD, or none>: the catalog of the copy is one row, no
# gap, green on DEV for 48 hours.
live_row() {
  LIVE_ROOT=$live_root PRD=$1 node -e '
    const fs = require("fs");
    const { LIVE_ROOT: root, PRD: prd } = process.env;
    const at = (hours) => `${new Date(Date.now() - hours * 3600000).toISOString().slice(0, 19)}Z`;
    const check = `${root}/scripts/live-tests/check.js`;
    fs.writeFileSync(check, fs.readFileSync(check, "utf8").replace(/^const GAP_ROWS = \[[^\]]*\];$/m, "const GAP_ROWS = [];"));
    const greenSince = { dev: at(48), ...(prd === "none" ? {} : { prd: at(Number(prd)) }) };
    const liveTest = { repo: "DFXswiss/app", path: "e2e-stack/specs/shared/a.spec.ts", test: "a", greenSince };
    const routes = [{ method: "GET", path: "/v1/new", match: "prefix", liveTest }];
    fs.writeFileSync(`${root}/offered-routes.json`, JSON.stringify({ routes }));
  ' || fail "live_tests: the catalog of the copy could not be written"
}
# app_rows <name> [<git command that fails>]: runs the step on that repository,
# in the copy.
app_shell=$(current_step "$app_step")
app_rows() {
  (
    cd "$live_root"
    export BASE_REF=main BROKEN=${2:-none} TMPDIR=$app_work
    export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="url.file://$app_work/$1.insteadOf"
    export GIT_CONFIG_VALUE_0=https://github.com/DFXswiss/app.git
    bash -c 'git() { case " $* " in *" $BROKEN "*) return 128 ;; esac; command git "$@"; }; '"$app_shell" 2>&1
  )
}
app_repo folded "$app_csv" "$app_runs"
app_repo entries "$app_csv" "$app_runs" "$app_entry"
app_repo no-list "$app_runs" "$app_entry"
app_repo no-runs "$app_csv" "$app_entry"
live_row 25
out=$(app_rows folded) || fail "app_e2e: a list without a tracked entry must be judged: $out"
if out=$(app_rows entries); then fail "app_e2e: a red run in an entry must fail"; fi
grep -Fxq -- '- e2e/a: red' <<<"$out" || fail "app_e2e: the entries must be read when Git tracks some: $out"
for name in no-list no-runs no-repository; do
  if app_rows "$name" >/dev/null; then fail "app_e2e: ${name} must fail"; fi
done
for broken in clone ls-tree checkout; do
  if app_rows folded "$broken" >/dev/null; then fail "app_e2e: a failed git ${broken} must fail"; fi
done
# live_tests: the same step on the times of the row on PRD. What the job test
# asks of the row (the check without --release) passes each time.
out=$(app_rows folded) || fail "live_tests: 24 green hours on PRD must pass: $out"
grep -Fq '(DEV and PRD, for a release into main)' <<<"$out" || fail "live_tests: the step must judge PRD: $out"
for case in '23|green in prd for less than 24 hours' 'none|greenSince.prd missing'; do
  live_row "${case%%|*}"
  out=$(node "$live_root/scripts/live-tests/check.js") || fail "live_tests: the check without --release must not judge PRD: $out"
  if out=$(app_rows folded); then fail "live_tests: the step must fail: ${case#*|}"; fi
  grep -Fq "GET /v1/new prefix: ${case#*|}" <<<"$out" || fail "live_tests: the step must say '${case#*|}': $out"
done
if grep -E '^[[:space:]]+(- )?["'"'"']?if["'"'"']?[[:space:]]*:' "$wf"; then
  fail "no_skip_if: YAML if: key would skip a required check"
fi
if grep -E '^[[:space:]]+continue-on-error:' "$wf"; then
  fail "no_continue: continue-on-error would keep a failed gate green"
fi
[ ! -e "$repo_root/.github/workflows/main-from-develop.yml" ] || fail "old_gate_removed: main-from-develop.yml must be gone"
[ ! -e "$repo_root/.github/workflows/staging-from-main.yml" ] || fail "old_gate_removed: staging-from-main.yml must be gone"

# The gate's shell, run against every case: the first step's run block is
# extracted and executed with the event values.
script=$(awk '
  /^      - name: Reject any head other than the previous branch of the release path$/ { step = 1; next }
  step && /^        run: \|$/ { inside = 1; next }
  inside && /^      - / { exit }
  inside { sub(/^          /, ""); print }
' "$wf")
[ -n "$script" ] || fail "path_check: gate shell not found"
gate() {
  BASE_REF=$1 HEAD_REF=$2 HEAD_REPO=$3 THIS_REPO=DFXswiss/front-api bash -c "$script" >/dev/null 2>&1
}
gate staging develop DFXswiss/front-api || fail "path_check: develop -> staging must pass"
gate main staging DFXswiss/front-api || fail "path_check: staging -> main must pass"
if gate main develop DFXswiss/front-api; then fail "path_check: develop -> main must fail"; fi
if gate staging feature DFXswiss/front-api; then fail "head_check: feature -> staging must fail"; fi
if gate main feature DFXswiss/front-api; then fail "head_check: feature -> main must fail"; fi
if gate staging develop someone/front-api; then fail "fork_check: a fork's develop must fail"; fi
if gate main staging someone/front-api; then fail "fork_check: a fork's staging must fail"; fi
if gate develop feature DFXswiss/front-api; then fail "unexpected_base: base develop must fail"; fi
if gate '' develop DFXswiss/front-api; then fail "empty_meta: empty base must fail"; fi
if gate staging '' DFXswiss/front-api; then fail "empty_meta: empty head must fail"; fi
if gate staging develop ''; then fail "empty_meta: empty head repository must fail"; fi

echo "ok front-api release-source-branch"
