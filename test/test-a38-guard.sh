#!/usr/bin/env bash
# Pin test for the CI workflows, the CI start rule and the A38 configuration
# of this repository. The Hub of agent.dfx.swiss dispatches the light checks
# after Review 1, and its gate judges A38 with the check run agent/approval
# (ADR-871 of DFXswiss/agent, phase 3). Who takes a pull request out of draft
# is defined in the A38 method
# (https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#ready-and-who-merges);
# lifecycle.auto_ready is false here. The in-repository guard, its event signal
# and the gate are retired.
#
# Arms:
#   retired gate, guard and event signal stay gone     retired_workflows
#   manifest classifies test and every workflow job     manifest
#   pr-guard enforces develop, no auto-ready           pr_guard
#   contributing pointer names the config files        contributing
#   the standard document is not copied into this repo no_copy
#   hosted runners, job time limits, pinned actions    ci_workflows
#   CI start rule: light, control, deploy, groups      ci_start_rule
#   docs/ci-workflows.md matches every workflow file   ci_workflow_table
#   heavy tests, their runs and docs/test-results.csv  heavy_runs
#   docs, workflows, tests name no private repository public_hygiene
#   every test/test-*.sh runs in CI, npm, A38, docs    suite_wiring
#   every declared arm has a fail labelled with it     arms_asserted
#   stage 3: the release gate of main and its records  release_gate_main
set -euo pipefail

repo_root=$(cd "$(dirname "$0")/.." && pwd)
test_wf="$repo_root/.github/workflows/test.yml"
manifest="$repo_root/.github/a38.json"
guard_cfg="$repo_root/.github/pr-guard.json"
contrib="$repo_root/CONTRIBUTING.md"
review="$repo_root/REVIEW.md"
pkg="$repo_root/package.json"

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

# retired_workflows: the gate, the guard and its event signal are the Hub's
# now; none of them comes back, and no workflow follows their runs.
for retired in a38-guard.yml a38-pr-event.yml ci-after-review-1.yml; do
  [ ! -e "$repo_root/.github/workflows/$retired" ] || fail "retired_workflows: ${retired} is retired; the Hub of agent.dfx.swiss dispatches the light checks after Review 1 and judges A38 with agent/approval"
done
for file in "$repo_root"/.github/workflows/*.yml "$repo_root"/.github/workflows/*.yaml; do
  [ -e "$file" ] || continue
  if grep -Eiq 'dfx pr guard|a38 pr event|ci after review 1|actions/a38-guard@' "$file"; then
    fail "retired_workflows: $(basename "$file") names the retired guard, event signal or gate"
  fi
done
grep -Fxq '      head:' "$test_wf" || fail "retired_workflows: test.yml must keep workflow_dispatch with the input head (the Hub dispatches it)"

grep -Fq '"schema": "a38/v1"' "$manifest" || fail "manifest: schema missing"
grep -Fq '"mode": "enforce"' "$manifest" || fail "manifest: mode enforce missing"
grep -Fq '"documentation": "docs/a38.md"' "$manifest" || fail "manifest: documentation token missing"
grep -Fq '"workflow": ".github/workflows/test.yml"' "$manifest" || fail "manifest: test workflow missing"
grep -Fq '"job": "test"' "$manifest" || fail "manifest: test job missing"
grep -Fq '"workflow": ".github/workflows/core-publish.yaml"' "$manifest" || fail "manifest: core publish exclusion missing"
grep -Fq '"job": "publish"' "$manifest" || fail "manifest: core publish job exclusion missing"
grep -Fq '"job": "build"' "$manifest" || fail "manifest: core build job exclusion missing"
grep -Fq 'bash test/test-server.sh' "$manifest" || fail "manifest: test-server.sh missing from the command"
grep -Fq 'bash test/test-offered-routes.sh' "$manifest" || fail "manifest: test-offered-routes.sh missing from the command"
grep -Fq 'bash test/test-release-source-branch.sh' "$manifest" || fail "manifest: test-release-source-branch.sh missing from the command"
grep -Fq 'bash test/test-release-ancestry.sh' "$manifest" || fail "manifest: test-release-ancestry.sh missing from the command"
grep -Fq 'bash test/test-auto-release-pr.sh' "$manifest" || fail "manifest: test-auto-release-pr.sh missing from the command"
grep -Fq 'bash test/test-a38-guard.sh' "$manifest" || fail "manifest: test-a38-guard.sh missing from the command"
grep -Fq 'bash test/test-release-environments.sh' "$manifest" || fail "manifest: test-release-environments.sh missing from the command"
grep -Fq '"workflow": ".github/workflows/auto-release-pr.yaml"' "$manifest" || fail "manifest: auto-release exclusion missing"
grep -Fq '"job": "create-release-pr"' "$manifest" || fail "manifest: create-release-pr exclusion missing"
grep -Fq '"workflow": ".github/workflows/front-api-dev.yaml"' "$manifest" || fail "manifest: dev image exclusion missing"
grep -Fq '"workflow": ".github/workflows/front-api-prd.yaml"' "$manifest" || fail "manifest: prd image exclusion missing"
grep -Fq '"job": "build-and-push"' "$manifest" || fail "manifest: build-and-push exclusion missing"
grep -Fq '"workflow": ".github/workflows/release-source-branch.yml"' "$manifest" || fail "manifest: release-source-branch exclusion missing"
grep -Fq '"job": "release-source"' "$manifest" || fail "manifest: release-source exclusion missing"
grep -Fq '"workflow": ".github/workflows/front-api-stg.yaml"' "$manifest" || fail "manifest: stg image exclusion missing"
grep -Fq '"workflow": ".github/workflows/cancel-light-test.yml"' "$manifest" || fail "manifest: canceller exclusion missing"
grep -Fq '"job": "cancel"' "$manifest" || fail "manifest: cancel job exclusion missing"
# every workflow file is classified in the manifest (a job or an exclusion)
for file in "$repo_root"/.github/workflows/*.yml "$repo_root"/.github/workflows/*.yaml; do
  [ -e "$file" ] || continue
  grep -Fq "\"workflow\": \".github/workflows/$(basename "$file")\"" "$manifest" || fail "manifest: $(basename "$file") is not classified"
done
# every workflow the manifest names exists, so no exclusion points at a removed file
while IFS= read -r named; do
  [ -f "$repo_root/$named" ] || fail "manifest: ${named} is named but does not exist"
done < <(grep -o '"workflow": "[^"]*"' "$manifest" | sed 's/^"workflow": "//; s/"$//')

grep -Fq '"schema": "pr-guard/v1"' "$guard_cfg" || fail "pr_guard: schema missing"
grep -Fq '"enforce": [' "$guard_cfg" || fail "pr_guard: enforce missing"
grep -Fq '"develop"' "$guard_cfg" || fail "pr_guard: develop missing"
grep -Fq '"exclude": [' "$guard_cfg" || fail "pr_guard: exclude missing"
grep -Fq '"main"' "$guard_cfg" || fail "pr_guard: main missing"
grep -Fq '"staging"' "$guard_cfg" || fail "pr_guard: staging missing from exclude"
grep -Fq '"default": "enforce"' "$guard_cfg" || fail "pr_guard: default enforce missing"
# No guard of this repository marks a pull request ready; who does is defined in the A38 method (link above). So the
# lifecycle stays on without auto-ready, and the workflow approval is off with it (the Hub's parser allows auto_ready
# only with an enabled workflow approval).
node -e '
  const cfg = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  const ok = cfg.lifecycle && cfg.lifecycle.enabled === true && cfg.lifecycle.auto_ready === false &&
    cfg.workflow_approval && cfg.workflow_approval.enabled === false;
  process.exit(ok ? 0 : 1);
' "$guard_cfg" || fail "pr_guard: lifecycle.enabled true, lifecycle.auto_ready false and workflow_approval.enabled false expected"
grep -Fq '".github/workflows/test.yml"' "$guard_cfg" || fail "pr_guard: test workflow missing"
# The Hub of agent.dfx.swiss dispatches exactly lifecycle.light_workflows after a
# Review 1 record without a merge blocker (the job of the retired gate): test.yml and no other, and
# each listed file declares workflow_dispatch with the inputs pr and head.
light_list=$(node -e '
  const cfg = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  process.stdout.write(JSON.stringify((cfg.lifecycle && cfg.lifecycle.light_workflows) || null));
' "$guard_cfg") || fail "pr_guard: could not read lifecycle.light_workflows"
[ "$light_list" = '[".github/workflows/test.yml"]' ] || fail "pr_guard: lifecycle.light_workflows must be exactly [\".github/workflows/test.yml\"], is ${light_list}"
grep -Fxq '      pr:' "$test_wf" || fail "pr_guard: test.yml must declare the workflow_dispatch input pr (the Hub passes it)"
grep -Fq 'The Hub dispatches exactly the workflows that `lifecycle.light_workflows` of `.github/pr-guard.json` lists, `.github/workflows/test.yml` and no other, and passes exactly the inputs each declares among `pr`, `head` and `base`.' "$contrib" || fail "pr_guard: CONTRIBUTING must say the Hub dispatches exactly lifecycle.light_workflows"
grep -Fq 'The Hub dispatches nothing for a fork, for a pull request into another base than `develop`' <<<"$(tr -s '[:space:]' ' ' <"$contrib")" || fail "pr_guard: CONTRIBUTING must name the Hub, not the person, as the one that dispatches nothing for a fork"
# The canceller and the release gate are no checks to wait for: both must be
# in lifecycle.ignored_workflows (parsed, not only named somewhere).
for ignored in .github/workflows/cancel-light-test.yml .github/workflows/release-gate-main.yml; do
  node -e '
    const cfg = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const list = (cfg.lifecycle && cfg.lifecycle.ignored_workflows) || [];
    process.exit(list.includes(process.argv[2]) ? 0 : 1);
  ' "$guard_cfg" "$ignored" || fail "pr_guard: ${ignored} missing from lifecycle.ignored_workflows"
done
for retired in a38-guard.yml a38-pr-event.yml ci-after-review-1.yml; do
  if grep -Fq "$retired" "$guard_cfg" || grep -Fq "$retired" "$manifest"; then
    fail "pr_guard: ${retired} is retired and must not be named in .github/pr-guard.json or .github/a38.json"
  fi
done
grep -Fq '"test"' "$guard_cfg" || fail "pr_guard: required check test missing"
for login in davidleomay TaprootFreak TaprootFreakAI Danswar davidleomayAI Daniel-DFX; do
  grep -Fq "\"${login}\"" "$guard_cfg" || fail "pr_guard: ${login} missing from one_review_authors"
done

grep -Fq 'Pull requests in this repository follow the A38 process.' "$contrib" || fail "contributing: process sentence missing"
grep -Fq 'The configuration is `.github/a38.json` and `.github/pr-guard.json`.' "$contrib" || fail "contributing: configuration sentence missing"
grep -Fq 'It is defined only in DFXswiss/agent: [docs/a38.md](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md).' "$contrib" || fail "contributing: the reference to the A38 method missing"
grep -Fq 'The gate of the Hub of agent.dfx.swiss judges A38 with its check run `agent/approval`, which replaces `A38 / report`' "$contrib" || fail "contributing: the Hub sentence (agent/approval) missing"
grep -Fq 'a maintainer with write access approves them ("Approve workflows to run"), for a fork'"'"'s pull request only after its review records exist.' <<<"$(tr -s '[:space:]' ' ' <"$contrib")" || fail "contributing: the approver of held runs missing"
# By the A38 method (link above) the Hub takes a pull request out of draft only for a task of an admin of the
# organization. The function reads a text sentence by sentence and succeeds when one says it of the Hub without that
# limit. It uses no grep -q: with pipefail an early exit would hide a match.
hub_ready_claim='Hub (leaves draft|moves (a )?pull requests? (out of|into|between)|takes [^.]* out of draft)|moves Draft/Ready'
hub_ready_limit="task of an admin|admin's task"
contradicts_ready_rule() {
  tr -s '[:space:]' ' ' | awk '{ gsub(/[.] /, ".\n"); print }' | grep -Ei "$hub_ready_claim" | grep -Eiv "$hub_ready_limit" >/dev/null
}
for claim in 'The Hub takes every pull request out of draft.' 'For a task of an admin nothing differs. The Hub moves pull requests out of draft.'; do
  contradicts_ready_rule <<<"$claim" || fail "contributing: the check of the Ready rule must refuse: ${claim}"
done
for claim in 'For a task of an admin of the organization the Hub takes the finished draft out of draft.' 'A session takes its own finished draft out of draft.'; do
  if contradicts_ready_rule <<<"$claim"; then fail "contributing: the check of the Ready rule must accept: ${claim}"; fi
done
if contradicts_ready_rule <"$contrib"; then
  fail "contributing: CONTRIBUTING contradicts the A38 method, Ready and who merges: the Hub takes a pull request out of draft only for a task of an admin"
fi
# The same for the comments of the test files (# and //, folded so a wrapped
# comment counts); the pattern above is code, not a comment, so it is not read.
hub_test_comments=$(cat "$repo_root"/test/*.sh "$repo_root"/test/*.js | grep -E '^[[:space:]]*(#|//)' | sed -E 's@^[[:space:]]*(#+|//+)[[:space:]]*@@' | tr -s '[:space:]' ' ')
if contradicts_ready_rule <<<"$hub_test_comments"; then
  fail "contributing: a test comment contradicts the A38 method, Ready and who merges: the Hub takes a pull request out of draft only for a task of an admin"
fi
grep -Fq 'bash test/test-a38-guard.sh' "$contrib" || fail "contributing: suite must name this script"
grep -Fq 'the seven bash commands documented below.' "$contrib" || fail "contributing: seven bash commands missing"
grep -Fq 'test/test-a38-guard.sh' "$test_wf" || fail "contributing: test.yml must run this script"
grep -Fq 'test/test-a38-guard.sh' "$pkg" || fail "contributing: package.json test must run this script"
grep -Fq 'test/test-release-source-branch.sh' "$test_wf" || fail "contributing: test.yml must run the release source script"
grep -Fq 'test/test-release-source-branch.sh' "$pkg" || fail "contributing: package.json test must run the release source script"
grep -Fq 'test/test-release-ancestry.sh' "$test_wf" || fail "contributing: test.yml must run the release ancestry script"
grep -Fq 'test/test-release-ancestry.sh' "$pkg" || fail "contributing: package.json test must run the release ancestry script"
grep -Fq 'bash test/test-release-ancestry.sh' "$contrib" || fail "contributing: suite must name the release ancestry script"
grep -Fq 'CI workflow, CI start rule and A38 manifest changes have a pin in `test/test-a38-guard.sh`.' "$review" || fail "contributing: REVIEW.md pin sentence missing"

if [ -e "$repo_root/docs/a38.md" ] || [ -e "$repo_root/docs/a38-guard.md" ]; then
  fail "no_copy: do not copy the A38 standard into this repository"
fi

# ci_workflows: every job runs on a GitHub-hosted runner with a time limit that
# keeps a run, waiting included, under ten minutes (CONTRIBUTING.md, CI runs),
# and every action outside this repository is pinned to a full commit SHA.
shopt -s nullglob
workflows=("$repo_root"/.github/workflows/*.yml "$repo_root"/.github/workflows/*.yaml)
[ "${#workflows[@]}" -gt 0 ] || fail "ci_workflows: no workflow found"
for file in "${workflows[@]}"; do
  base=$(basename "$file")
  while read -r runner; do
    case "$runner" in
      ubuntu-latest | ubuntu-24.04-arm) ;;
      *) fail "ci_workflows: ${base} runs on '${runner}', not on ubuntu-latest or ubuntu-24.04-arm" ;;
    esac
  done < <(sed -n 's/^    runs-on:[[:space:]]*//p' "$file")
  untimed=$(awk '
    /^jobs:[[:space:]]*$/ { in_jobs = 1; next }
    in_jobs && /^[^[:space:]#]/ { in_jobs = 0 }
    !in_jobs { next }
    /^  [A-Za-z0-9_-]+:[[:space:]]*$/ {
      if (job != "" && !timed) print job
      job = $1; sub(/:$/, "", job); timed = 0; next
    }
    /^    timeout-minutes:/ { timed = 1 }
    END { if (job != "" && !timed) print job }
  ' "$file")
  [ -z "$untimed" ] || fail "ci_workflows: ${base} jobs without timeout-minutes: ${untimed}"
  while read -r ref; do
    case "$ref" in
      ./*) ;;
      *) [[ "$ref" =~ ^[^@[:space:]]+@[0-9a-f]{40}$ ]] || fail "ci_workflows: ${base} uses ${ref}, not a full commit SHA" ;;
    esac
  done < <(sed -n 's/^[[:space:]-]*uses:[[:space:]]*\([^[:space:]]*\).*/\1/p' "$file")
  if grep -Eq 'secrets:[[:space:]]*inherit' "$file"; then
    fail "ci_workflows: ${base} passes secrets: inherit"
  fi
done
grep -Fxq '          persist-credentials: false' "$test_wf" || fail "ci_workflows: test checkout must not persist credentials"
# A newer commit cancels every run of the older one, for pull_request and push:
# one group per workflow and pull request or branch, never per commit. Limit:
# GitHub starts no pull_request run while a pull request has a merge conflict,
# so the older runs of a conflicted release pull request go on to their end.
file="$repo_root/.github/workflows/release-source-branch.yml"
base=$(basename "$file")
grep -Fxq "  cancel-in-progress: true" "$file" || fail "ci_workflows: ${base}: a newer commit must cancel the older run"
grep -Fxq "  group: \${{ github.workflow }}-\${{ github.event.pull_request.number || github.ref }}" "$file" || fail "ci_workflows: ${base}: the group must be the workflow and the pull request or branch"
# The light workflow and its canceller share one group per head branch (or
# release pull request): a push to the branch cancels the older light run.
light_group="  group: light-test-\${{ github.event_name == 'pull_request' && (github.event.pull_request.head.repo.full_name != github.repository && format('fork-pr:{0}', github.event.pull_request.number) || github.base_ref != 'develop' && format('release-pr:{0}', github.event.pull_request.number) || contains(fromJSON('[\"develop\",\"staging\",\"main\"]'), github.head_ref) && format('branch-pr:{0}', github.event.pull_request.number)) || github.head_ref || github.ref_name }}"
for file in "$test_wf" "$repo_root/.github/workflows/cancel-light-test.yml"; do
  base=$(basename "$file")
  grep -Fxq "  cancel-in-progress: true" "$file" || fail "ci_workflows: ${base}: a newer commit must cancel the older light run"
  grep -Fxq "$light_group" "$file" || fail "ci_workflows: ${base}: the group must be the light group of test.yml"
done
# ci_start_rule: the CI start rule (CONTRIBUTING.md), parsed with a YAML
# parser by test/ci-start-rule.test.js.
if [ ! -d "$repo_root/node_modules/yaml" ]; then
  (cd "$repo_root" && npm ci --no-audit --no-fund) || fail "ci_start_rule: npm ci failed"
fi
bash "$repo_root/test/run-test.sh" 'ok front-api ci start rule' node "$repo_root/test/ci-start-rule.test.js" || fail "ci_start_rule: node test/ci-start-rule.test.js failed"
# ci_workflow_table: docs/ci-workflows.md lists every workflow with its
# automatic starts per branch and its measured mean (test/ci-workflows.js).
node "$repo_root/test/ci-workflows.test.js" || fail "ci_workflow_table: node test/ci-workflows.test.js failed"
# heavy_runs: every heavy test belongs to exactly one run of
# test/heavy-runs.json, docs/test-results.csv has one row per run, and a run
# prepares, removes and reports what is its own (scripts/heavy-runs/).
node --test "$repo_root"/scripts/heavy-runs/*.test.js || fail "heavy_runs: the tests of scripts/heavy-runs failed"
# The CI job test compares what a pull request touches; its verdict is a commit
# status of its own and never a red light check.
grep -qE '^ +node scripts/heavy-runs/check\.js --base origin/develop \|\| code=\$\?$' "$repo_root/.github/workflows/test.yml" || fail "heavy_runs: test.yml must run check.js --base"
grep -Fq 'The commit status `heavy test rows` is no light check.' "$contrib" || fail "heavy_runs: CONTRIBUTING must name the commit status of the heavy test rows"
grep -Fq 'the commit status `test (workflow_dispatch)`' "$contrib" || fail "ci_start_rule: CONTRIBUTING must name the commit status of a dispatched run"
grep -Fq '**The result of the current head of `develop`.**' "$contrib" || fail "ci_start_rule: CONTRIBUTING must say how the current head of develop gets its result"
# release_gate_main: stage 3 of the A38 test and review protocol
# (CONTRIBUTING.md, Test and review protocol). The gate's step runs against a
# fake gh in every case, and each of its conditions removed alone makes the
# case named for it fail (test/release-gate-main.test.js). Cases and matrix
# run in one worker process per CPU, within the limit of this job.
bash "$repo_root/test/run-test.sh" 'ok front-api release gate' node "$repo_root/test/release-gate-main.test.js" || fail "release_gate_main: node test/release-gate-main.test.js failed"
gate_wf="$repo_root/.github/workflows/release-gate-main.yml"
grep -Fxq 'name: release gate' "$gate_wf" || fail "release_gate_main: the workflow must be named release gate"
grep -Fxq "          GATE='release gate'" "$gate_wf" || fail "release_gate_main: the overall check run must be named release gate"
# The gate starts no workflow run: the one exception is the quoted data line
# that prints the manual start of the heavy suite as a pending text, once in
# the gate script of each of the two jobs (written out there, no YAML alias).
start_hint='          e2e_start_hint="not started - start by hand: gh workflow run ${E2E_WORKFLOW} --repo ${E2E_REPO} --ref staging -f branch=staging"'
[ "$(grep -Fxc -- "$start_hint" "$gate_wf")" = "2" ] || fail "release_gate_main: the printed start hint must be exactly one data line in the script of each of the two jobs"
[ "$(sed -n '/^  release-verdict:$/q;p' "$gate_wf" | grep -Fxc -- "$start_hint")" = "1" ] || fail "release_gate_main: the printed start hint must be exactly one data line in the script of the gate job"
if grep -Fxv -- "$start_hint" "$gate_wf" | grep -Eq 'gh (workflow|run) '; then
  fail "release_gate_main: the release gate must start no workflow run; the heavy suite stays a manual start"
fi
# no workflow, job or check name of the release gate carries the protocol's name
if grep -Eq '^ *name: .*A38|^ *(GATE|E2E_ITEM|RELEASE_ITEM|SECURITY_ITEM)=.*A38' "$gate_wf"; then
  fail "release_gate_main: no name of the release gate may carry A38"
fi
grep -Fq '## Test and review protocol (A38)' "$contrib" || fail "release_gate_main: CONTRIBUTING must have the section Test and review protocol (A38)"
# The two reviews of a release count only as the commit statuses that the App
# of agent.dfx.swiss wrote on the head, and who may have one recorded is kept
# there: no list of persons in this repository, in no file and in no Actions
# variable, and the gate reads no comment and no file.
if [ -e "$repo_root/.github/release-recorders.json" ]; then
  fail "release_gate_main: .github/release-recorders.json must not exist; who may have a review recorded is kept on agent.dfx.swiss"
fi
if grep -Eq 'release-recorders|contents/|/comments|vars\.' "$gate_wf"; then
  fail "release_gate_main: the release gate must read no repository file, no comment and no Actions variable"
fi
for named in "$gate_wf" "$contrib" "$repo_root/README.md" "$manifest"; do
  if grep -Fq 'A38_RELEASE_RECORDERS' "$named"; then
    fail "release_gate_main: ${named#"$repo_root"/} must not name the retired Actions variable A38_RELEASE_RECORDERS"
  fi
done
[ "$(grep -Fxc -- "          RECORDER='dfx-agent[bot]'" "$gate_wf")" = "2" ] || fail "release_gate_main: the records must be those of dfx-agent[bot], in the script of each of the two jobs"
grep -Fq 'Without a passed record of both reviews on the head the check run `release gate` is never `success`: a missing record keeps it pending, a failed one makes it red.' "$contrib" || fail "release_gate_main: CONTRIBUTING must say the gate never passes without the records"
grep -Fq 'Admin settings, all required:' "$contrib" || fail "release_gate_main: CONTRIBUTING must name the required admin settings"
# The verdict job ends green while the gate is pending and is skipped for a
# pull request into main from another head, so neither the job nor its file may
# be required: the check run is the only verdict. Release source branch, a job
# without job-level condition that fails every other head, is the one required
# workflow, named in CONTRIBUTING and README.
grep -Fq '`.github/workflows/release-source-branch.yml`: its one job has no' "$contrib" || fail "release_gate_main: CONTRIBUTING must name Release source branch as the required workflow"
grep -Fq '**A green job is no verdict.**' "$contrib" || fail "release_gate_main: CONTRIBUTING must say a green job of the gate is no verdict"
grep -Fq '3. No rule requires a job of `release-gate-main.yml`, and no ruleset "Require' "$contrib" || fail "release_gate_main: CONTRIBUTING must forbid requiring the gate's workflow or job"
grep -Fq 'that pins `.github/workflows/release-source-branch.yml` on the default branch' "$repo_root/README.md" || fail "release_gate_main: README step 7 must pin Release source branch as the required workflow"
grep -Fq 'never pin `.github/workflows/release-gate-main.yml` in such a ruleset' "$repo_root/README.md" || fail "release_gate_main: README step 7 must forbid pinning the gate's workflow"
rs_if=$(cd "$repo_root" && node -e 'const Y=require("yaml");const w=Y.parse(require("fs").readFileSync(".github/workflows/release-source-branch.yml","utf8"));process.stdout.write(String(Object.values(w.jobs).length === 1 && !("if" in w.jobs["release-source"])))')
[ "$rs_if" = "true" ] || fail "release_gate_main: release-source-branch.yml must have exactly one job without a job-level if (it fails every pull request into main from another head)"
# The mitigation of a crafted pull request into main on the release head's
# commit (CONTRIBUTING.md): Release source branch starts on the same event
# types as the gate and fails such a head in its first step, so a required
# workflow on that commit is red. Run that first step as GitHub does.
rs_check=$(cd "$repo_root" && node -e '
  const Y = require("yaml");
  const { spawnSync } = require("child_process");
  const w = Y.parse(require("fs").readFileSync(".github/workflows/release-source-branch.yml", "utf8"));
  const on = w.on ?? w[true];
  const pr = on.pull_request ?? {};
  const types = ["opened", "synchronize", "reopened"].every((t) => (pr.types ?? []).includes(t));
  const step = w.jobs["release-source"].steps[0];
  const runStep = (head) => spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run], { env: { PATH: process.env.PATH, BASE_REF: "main", HEAD_REF: head, HEAD_REPO: "DFXswiss/front-api", THIS_REPO: "DFXswiss/front-api" } }).status;
  process.stdout.write([(pr.branches ?? []).includes("main"), types, runStep("crafted-on-release-sha") === 1, runStep("Staging") === 1, runStep("staging") === 0].join(" "));
')
[ "$rs_check" = "true true true true true" ] || fail "release_gate_main: Release source branch must start on opened, synchronize and reopened into main and fail every head but staging in its first step (got ${rs_check})"
grep -Fq 'the gate does not hold against' "$contrib" || fail "release_gate_main: CONTRIBUTING must state where the gate does not hold"
grep -Fq '`release record / release review`' "$contrib" || fail "release_gate_main: CONTRIBUTING must name the status of the release review"
grep -Fq '`release record / Cloudflare security review`' "$contrib" || fail "release_gate_main: CONTRIBUTING must name the status of the Cloudflare security review"
grep -Fq 'gh workflow run release-gate-main.yml -f pr=<number>' "$contrib" || fail "release_gate_main: CONTRIBUTING must name the manual run of the release gate"
grep -Fq '| `DFXswiss/front-api` | develop, staging, main |' "$contrib" || fail "release_gate_main: CONTRIBUTING must state this repository's row of the protocol"
# manifest: every job of every workflow (the canceller and the release gate included)
# is in jobs or exclusions of .github/a38.json, every entry names an existing
# job, and no reason states the old start rule (a draft, a label, every pull
# request).
manifest_problems=$(cd "$repo_root" && node -e '
  const fs = require("fs");
  const YAML = require("yaml");
  const m = JSON.parse(fs.readFileSync(".github/a38.json", "utf8"));
  const listed = [...m.jobs, ...m.exclusions].map((e) => `${e.workflow}:${e.job}`);
  const actual = [];
  for (const f of fs.readdirSync(".github/workflows").filter((x) => /\.ya?ml$/.test(x))) {
    const wf = YAML.parse(fs.readFileSync(`.github/workflows/${f}`, "utf8")) || {};
    for (const job of Object.keys(wf.jobs || {})) actual.push(`.github/workflows/${f}:${job}`);
  }
  const out = [];
  for (const k of actual) if (!listed.includes(k)) out.push(`job ${k} is neither in jobs nor in exclusions`);
  for (const k of listed) if (!actual.includes(k)) out.push(`entry ${k} names no existing job`);
  if (new Set(listed).size !== listed.length) out.push("a job is listed twice");
  for (const e of m.exclusions) {
    if (!e.reason || /\bdraft\b|\blabel\b|every pull request|any pull request event/i.test(e.reason)) out.push(`exclusion ${e.workflow}:${e.job} has no reason or states the old start rule: ${e.reason}`);
  }
  process.stdout.write(out.join("\n"));
')
[ -z "$manifest_problems" ] || fail "manifest: ${manifest_problems}"
manifest_flat=$(tr -s '[:space:]' ' ' <"$manifest")
grep -Fq 'on a push to a branch other than develop, staging and main and on the close of a pull request it enters the light group of test with cancel-in-progress, so the older light run is cancelled within the limits in CONTRIBUTING.md' <<<"$manifest_flat" || fail "manifest: the canceller exclusion must name the push, the close and the limits"
grep -Fq '### CI start rule' "$contrib" || fail "ci_start_rule: CONTRIBUTING must state the CI start rule"
# A pull request held Ready by hand on the skipped draft run is not merged
# (REVIEW.md item 2).
grep -Fq 'A pull request held Ready whose newest `test` check is skipped must not be merged.' "$review" || fail "ci_start_rule: REVIEW.md must forbid merging a pull request held Ready on a skipped test"
# No CI before Review 1: test.yml runs on pull requests only for the release
# pull requests (into staging and main), with no labeled and no
# ready_for_review type (CONTRIBUTING.md, CI start rule).
grep -Fxq '    types: [opened, synchronize, reopened]' "$test_wf" || fail "ci_start_rule: test.yml pull_request types must be exactly opened, synchronize, reopened"
grep -Fxq '    branches: [staging, main]' "$test_wf" || fail "ci_start_rule: test.yml runs on pull requests only into staging and main"
grep -Fq 'No CI before Review 1.' "$contrib" || fail "ci_start_rule: CONTRIBUTING must state no CI before Review 1"
# The nightly measuring run, items 4 and 5 and REVIEW.md item 2, matched on the text
# with line breaks and runs of spaces folded into one space (they wrap).
contrib_flat=$(tr -s '[:space:]' ' ' <"$contrib")
review_flat=$(tr -s '[:space:]' ' ' <"$review")
while IFS= read -r sentence; do
  [ -n "$sentence" ] || continue
  grep -Fq -- "$sentence" <<<"$contrib_flat" || fail "ci_start_rule: CONTRIBUTING must state the local fact of the CI start rule: ${sentence}"
done <<'SENTENCES'
- The nightly measuring run of agent.dfx.swiss (ADR-2852 of DFXswiss/agent) renews the rows of `docs/test-results.csv` for the head of `develop` in test VMs of the platform, never on a runner of GitHub and never for a pull request.
4. A newer commit cancels everything of the older one at once (the light group below). No deploy run in progress is cancelled: `front-api DEV`, `front-api PRD` and `core publish` have no group, so every run goes to its end; `front-api STG` queues in its group `front-api-stg`, where GitHub keeps one waiting run and a newer run (push or dispatch) replaces a still waiting one, and the last run of the group publishes its commit; a dispatch from a ref other than `staging` can replace the waiting push run and then fails its branch check, so the workflow is then run again on `staging`.
No workflow trigger has a `paths` or `paths-ignore` filter: on a release pull request or a pushed branch, a newer commit that drops every matching change would start no newer run, and the run of the older commit would not be cancelled.
The cancellers have four limits, each described with the canceller below: (1) a pull request with a merge conflict starts no `pull_request` run, so closing it fires no canceller; (2) a newer commit on `develop` or `staging` that leaves a release pull request conflicted starts no newer run there, so its older runs go on to their end; (3) a skip instruction in a commit message (`[skip ci]`, `[ci skip]`, `[no ci]`, `[skip actions]`, `[actions skip]`, or the trailer `skip-checks: true`/`skip-checks:true`) skips the cancellers of that commit, in the head commit of a pull request the close canceller too; (4) a branch created before this rule has no canceller and the old group until `develop` is merged into it once.
5. These exceptions, and no other; the first, the third and the fourth are those of the A38 method:
- The pull request of the nightly measuring run into `develop`: the Hub dispatches `test` for exactly the head it wrote itself, without a Review 1 record.
- A pull request into `develop` that no task leads: the Hub dispatches `test` for its head without a Review 1 record, because nobody orders its review.
no CI on a pull request into `develop`, except the light checks of the nightly measuring run's pull request and of a pull request no task leads (item 5).
- The release pull requests `develop` → `staging` and `staging` → `main`, opened by the release automation from this repository's own branches. By the rules of this repository they get no review records, so they keep their light checks automatically, with no Review 1 record and no label.
SENTENCES
while IFS= read -r sentence; do
  [ -n "$sentence" ] || continue
  grep -Fq -- "$sentence" <<<"$contrib_flat" || fail "ci_start_rule: CONTRIBUTING must state the conflicted release pull request limit: ${sentence}"
done <<'SENTENCES'
Exception for release pull requests: GitHub starts no `pull_request` run while a pull request has a merge conflict, so when a newer commit on `develop` or `staging` leaves a release pull request conflicted, no `synchronize` run joins its groups (`test` in `release-pr:<number>` and `Release source branch` per pull request); the older runs go on to their end, and their check runs stay on the old head, where they count for nothing on the new one.
never cancelled, except while a pull request has a merge conflict: GitHub then starts no `pull_request` run, so the older runs of a conflicted release pull request go on to their end
so a newer commit or the close cancels the light run (not while a pull request has a merge conflict: GitHub then starts no `pull_request` run; skip instructions and branches created before this rule are further limits, see the canceller)
so a newer commit and the close of a pull request both cancel its light run (within the two conflict limits above, and the limits for skip instructions and for branches created before this rule)
SENTENCES
while IFS= read -r sentence; do
  [ -n "$sentence" ] || continue
  grep -Fq -- "$sentence" <<<"$review_flat" || fail "ci_start_rule: REVIEW.md item 2 must state: ${sentence}"
done <<'SENTENCES'
- `skipped` and a missing `test` check do not count as green.
When a pull request gets its `test` run says CONTRIBUTING.md, CI start rule.
Check runs belong to the commit, so its head may already show a `test` check of another run of the same commit; that does not count.
Green means a real `success` run of `test` on the head as its newest `test` check, dispatched by the Hub of agent.dfx.swiss or started by a person for that head.
SENTENCES
# Fork pull requests: never push a fork head into this repository and dispatch
# it; a person takes the change over by a new commit after a review.
grep -Fq 'A person with write access takes the change into a branch of this repository by a new commit, only after a review confirms that no `.github/` change and no workflow or script change of the fork is taken over unreviewed.' "$contrib" || fail "ci_start_rule: CONTRIBUTING must state how a fork change is taken over"
if grep -Eq 'refs/heads/fork-pr-|--ref fork-pr-' "$contrib"; then
  fail "ci_start_rule: CONTRIBUTING must not document pushing a fork head into this repository and dispatching it"
fi
# No comment and no finished run starts a workflow here (develop's rule,
# unchanged), the release gate included; the Hub reads the review records
# and reports agent/approval.
grep -Fq 'No comment and no finished run starts a workflow of this repository: no workflow has an `issue_comment`, `schedule` or `workflow_run` trigger.' <<<"$contrib_flat" || fail "ci_start_rule: CONTRIBUTING must say no comment and no finished run starts a workflow"
grep -Fq 'This rule holds for `release gate` (stage 3 of the release, below) as well; it is no exception.' <<<"$contrib_flat" || fail "ci_start_rule: CONTRIBUTING must say the trigger rule holds for the release gate as well"
if grep -Fq 'with one exception, `release gate`' <<<"$contrib_flat"; then
  fail "ci_start_rule: CONTRIBUTING must not name the release gate as an exception to the trigger rule"
fi
grep -Fq 'a person runs the release gate again by hand (`gh workflow run release-gate-main.yml -f pr=<number>` from the default branch) or closes and reopens the release pull request' <<<"$contrib_flat" || fail "release_gate_main: CONTRIBUTING must say a person re-runs the gate after the records or the E2E run"
grep -Fq 'A condition that contains `${{` counts only when it is exactly `${{ … }}` with nothing before or after it, not even a space or the trailing newline of a `|` block scalar' "$contrib" || fail "ci_start_rule: CONTRIBUTING must refuse text outside the one template of a later-step condition"
grep -Fq 'Unbalanced parentheses are refused.' "$contrib" || fail "ci_start_rule: CONTRIBUTING must refuse unbalanced parentheses"
grep -Fq 'After one outer `${{ }}` around the whole condition is removed, a condition that still contains `${{` or `}}` anywhere, also inside a string' "$contrib" || fail "ci_start_rule: CONTRIBUTING must refuse templates inside a later-step condition"
grep -Fq 'It pins the whole `run` text of the first step of `test` (equal to a constant after whitespace is normalised) and the job'"'"'s `runs-on`, and runs that step as GitHub does, `bash --noprofile --norc -eo pipefail`, with `GITHUB_ACTIONS`, `GITHUB_SHA` and `RUNNER_OS` set as on a runner' "$contrib" || fail "ci_start_rule: CONTRIBUTING must state the exact run pin and how the first step is run"
if grep -Eq 'fake `gh` \([0-9]+ cases' "$contrib"; then
  fail "ci_start_rule: CONTRIBUTING must not state a count of gate cases (it goes stale)"
fi
grep -Fq 'use `:`, which Git forbids in branch names, so no branch shares a group with a pull request.' "$contrib" || fail "ci_start_rule: CONTRIBUTING must give the separator of the pull request keys"
grep -Fq 'GitHub compares concurrency group names without case: branches whose names differ only in case share one light group and cancel each other'"'"'s runs, so no two branch names may differ only in case, and no branch may be a case variant of `develop`, `staging` or `main`' "$contrib" || fail "ci_start_rule: CONTRIBUTING must say group names are compared without case"
grep -Fq 'On a `pull_request` event the first step repeats the release check of the job condition in bash, which compares case-sensitively' "$contrib" || fail "ci_start_rule: CONTRIBUTING must state the case-sensitive release check of the first step"
grep -Fq 'A pull request'"'"'s own changes to workflow files take effect before Review 1: the `push` and `pull_request` runs of a commit use the workflow files of that commit, so a commit that adds or changes a workflow with `push` or `pull_request` triggers can start a run that takes a runner before any Review 1 record exists.' "$contrib" || fail "ci_start_rule: CONTRIBUTING must say a pull request's own workflow changes take effect before Review 1"
grep -Fq 'The claim that a dispatch reaching a moved head fails in its first step holds only while the new tip keeps that first step of `test`: a dispatch runs the workflow file of the branch'"'"'s new tip, not the one the Hub checked.' "$contrib" || fail "ci_start_rule: CONTRIBUTING must limit the moved-head claim to a tip that keeps the first step"
grep -Fq 'Changes to workflow files (`.github/workflows/`) therefore need the review of a person before they are merged, also when no CI ran on them.' "$contrib" || fail "ci_start_rule: CONTRIBUTING must require a person's review of workflow changes"
grep -Fq 'Exception: a pull request that GitHub reports as conflicting starts no `pull_request` run, so closing it does not fire the canceller' "$contrib" || fail "ci_start_rule: CONTRIBUTING must name the conflicting-close exception of the canceller"
grep -Fq 'The review process itself takes no runner of this repository: the Hub of agent.dfx.swiss reads the review records and the `local_ci` record of the head from the Agent database and reports its decision as the check run `agent/approval`' "$contrib" || fail "ci_start_rule: CONTRIBUTING must say the review process takes no runner here"
grep -Fq 'A light job has no `needs`: a dependency that fails or is skipped would skip it' "$contrib" || fail "ci_start_rule: CONTRIBUTING must refuse needs on a light job"
grep -Fq 'Every job and step condition of every workflow is checked as written, before any normalising: a value with `${{` counts only when it is exactly `${{ … }}`' "$contrib" || fail "ci_start_rule: CONTRIBUTING must state the raw check of every condition"
grep -Fq 'The stable control workflow files are pinned as whole files in `test/ci-start-rule.test.js`: `cancel-light-test.yml` and `release-source-branch.yml`, each by the SHA-256 of its content with whitespace normalised' "$contrib" || fail "ci_start_rule: CONTRIBUTING must state the whole-file pins of the control workflows"
grep -Fq 'a pull request into a base other than `develop` keyed by its number (`release-pr:<number>`' "$contrib" || fail "ci_start_rule: CONTRIBUTING must state what the release-pr key covers"
grep -Fq 'A light job uses only the actions pinned exactly (name and commit) in `test/ci-start-rule.test.js`' "$contrib" || fail "ci_start_rule: CONTRIBUTING must pin the actions of a light job"
grep -Fq 'because a remote action can run a `pre:` hook before the fail-closed first step' "$contrib" || fail "ci_start_rule: CONTRIBUTING must give the reason for the action pin"
grep -Fq 'The workflow- and job-level `env` of a light job must equal an exactly pinned map in `test/ci-start-rule.test.js` (empty today), names and values' "$contrib" || fail "ci_start_rule: CONTRIBUTING must pin the env of a light job"
grep -Fq 'No later step of a light job runs after a failed step, by a rule that does not depend on any event.' "$contrib" || fail "ci_start_rule: CONTRIBUTING must state the event-independent later-step rule"
grep -Fq 'With a status function it is allowed only as exactly `success()` or a top-level conjunction that starts with `success() &&`' "$contrib" || fail "ci_start_rule: CONTRIBUTING must name the allowed later-step conditions"
grep -Fq '`cancelled()` (it runs after a failed first step when the run is then cancelled)' "$contrib" || fail "ci_start_rule: CONTRIBUTING must refuse cancelled() as a later-step condition"
grep -Fq 'a head that is a case variant of `develop` or `staging` (for example `Develop` into `staging`) passes the job condition of `test`, because GitHub compares strings in expressions without case, and its first step, a case-sensitive bash check, fails it before any checkout. Such a pull request costs only the seconds of the failing first steps of `test` and `Release source branch` and of the two report jobs of `test`, and into `main` (a head `Staging`, or a base `Main`) also the seconds of `release gate`, whose verdict step fails it case-sensitively before it writes a check run, nothing else: no other run follows.' "$contrib" || fail "ci_start_rule: CONTRIBUTING item 5 must state the exact cost of a case-variant release head"
grep -Fq 'Check runs belong to a commit, not to a pull request' "$contrib" || fail "ci_start_rule: CONTRIBUTING must say check runs belong to the commit"
grep -Fq 'Such a check does not count for the review or the merge: only a `test` run on that head dispatched by the Hub of agent.dfx.swiss or started by a person for that head counts (REVIEW.md, item 2).' "$contrib" || fail "ci_start_rule: CONTRIBUTING must say which test run counts"
if grep -Fq 'has no `test` check at all until its' "$contrib"; then
  fail "ci_start_rule: CONTRIBUTING must not claim an ordinary pull request has no test check before Review 1 (check runs belong to the commit)"
fi
# (no pipe into grep -q: with pipefail its early exit would hide the match)
ci_rule_text=$(awk '/^### CI start rule$/ { on = 1 } /^## Git & PRs$/ { on = 0 } on' "$contrib")
if grep -Eiq '\btrusted\b[^.]*\b(comment|comments|commenter|poster|posters|author|authors)\b' <<<"$ci_rule_text"; then
  fail "ci_start_rule: CONTRIBUTING must not call the comments trusted without naming the write check"
fi
# Fail closed on the race: a dispatch of an older head is red, never skipped.
grep -Fq 'A dispatch is never skipped, because a skipped required check counts as passed.' "$contrib" || fail "ci_start_rule: CONTRIBUTING must say a dispatch is never skipped"
grep -Fq 'When the branch moved between the Hub'"'"'s check and the dispatch (`inputs.head` is not `github.sha`), the first step of `test`, before any checkout, fails the run: "the branch moved after the gate'"'"'s check; the new head needs its own dispatch".' "$contrib" || fail "ci_start_rule: CONTRIBUTING must state how the race fails closed"
grep -Fq 'This costs seconds of a runner only in that race; the newer commit needs its own dispatch.' "$contrib" || fail "ci_start_rule: CONTRIBUTING must state the cost of the race"
grep -Fq 'The failed run starts no further run: no workflow of this repository has a `workflow_run` trigger, so nothing listens to a light run.' "$contrib" || fail "ci_start_rule: CONTRIBUTING must say the failed race run starts nothing further"
grep -Fq 'The accepted cost of the race is exactly one `test` job that takes a runner for a few seconds' "$contrib" || fail "ci_start_rule: CONTRIBUTING must name the accepted race cost precisely"
grep -Fq 'a dispatch runs the file of the ref it names, so the Hub'"'"'s dispatch of `test` runs the `test.yml` of the head branch.' "$contrib" || fail "ci_start_rule: CONTRIBUTING must say which file a dispatch runs"
grep -Fq 'The canceller runs the file of the event'"'"'s commit: on `push` the pushed commit, on `pull_request` closed the pull request'"'"'s commit' "$contrib" || fail "ci_start_rule: CONTRIBUTING must say the canceller runs the event commit's file"
grep -Fq 'Skip instructions in commit messages (`[skip ci]` and the others listed in the canceller limits below) stop the cancellers; such markers must not be used in this repository.' "$contrib" || fail "ci_start_rule: CONTRIBUTING must forbid skip markers and point to the canceller limits"
# The limits of the cancellers: skip instructions (push and pull_request, the
# close canceller included) and branches created before this rule.
while IFS= read -r sentence; do
  [ -n "$sentence" ] || continue
  grep -Fq -- "$sentence" <<<"$contrib_flat" || fail "ci_start_rule: CONTRIBUTING must state the canceller limit: ${sentence}"
done <<'SENTENCES'
Exception for skip instructions: a commit message with `[skip ci]`, `[ci skip]`, `[no ci]`, `[skip actions]` or `[actions skip]`, or the trailer `skip-checks: true` or `skip-checks:true`, skips the `push` and `pull_request` workflow runs of that commit (GitHub docs, "Skipping workflow runs").
In a pushed commit it skips that push's canceller, so the light run of the older commit is not cancelled; in the head commit of a pull request it also skips the pull request's `pull_request` runs, the close canceller included, so closing such a pull request cancels nothing. Such instructions must not be used in this repository.
Exception for branches created before this rule: their own commits carry the old `test.yml`, whose group is `test-<pull request number or ref>`, and no canceller, until `develop` is merged into the branch once.
A run started there by hand runs in that old group, which neither the light group nor the canceller enters, so until that merge a newer commit or the close cancels no such run (the Hub's dispatch with the inputs `pr` and `head` cannot start such a branch's old light workflow).
SENTENCES
# Item 4 names every limit of the cancellers (no "one exception", no fewer
# than the canceller limits list).
item4=$(awk '/^4\. A newer commit cancels/ { on = 1 } /^5\. These exceptions/ { on = 0 } on' "$contrib" | tr -s '[:space:]' ' ')
for part in 'closing it fires no canceller' 'leaves a release pull request conflicted' '`skip-checks: true`/`skip-checks:true`' '`[skip ci]`, `[ci skip]`, `[no ci]`, `[skip actions]`, `[actions skip]`' 'a branch created before this rule has no canceller'; do
  grep -Fq -- "$part" <<<"$item4" || fail "ci_start_rule: CONTRIBUTING item 4 must name every limit of the cancellers (missing: ${part})"
done
if grep -Eiq '\b(one|only one|a single|two more|three) (exception|limit)s?\b' <<<"$item4"; then
  fail "ci_start_rule: CONTRIBUTING item 4 must not name fewer exceptions than the canceller limits list"
fi
limits_listed=$(grep -c '^Exception' "$contrib")
[ "$limits_listed" -eq 4 ] || fail "ci_start_rule: the canceller limits list ${limits_listed} exceptions; item 4 names four"
if grep -Eiq 'names? no pull request|queues per head and' "$contrib" "$repo_root"/.github/workflows/*.yml; then
  fail "ci_start_rule: no text may say a dispatched run names no pull request, or that the guard queues per head only"
fi
# The deploy workflows as they are: only front-api STG has a group (no run in
# progress is cancelled; a newer run replaces a waiting one); DEV and PRD have
# none.
grep -Fq '| runs on a push to its branch and by hand; `DEV` and `PRD` have no group, so every run goes to its end; `STG` queues in its group `front-api-stg`: no run in progress is cancelled, a newer run (push or dispatch) replaces a still waiting run, and the last run of the group publishes its commit; a dispatch from a ref other than `staging` fails its branch check, so the workflow is then run again on `staging` |' "$contrib" || fail "ci_start_rule: the deploy row must say STG queues in front-api-stg (a newer run replaces a waiting run, the last run publishes) and DEV and PRD have no group"
# A group with cancel-in-progress: false holds one running and one waiting
# run; a newer run replaces a waiting one. Only the run in progress is safe.
contrib_flat_now=$(tr -s '[:space:]' ' ' <"$contrib")
grep -Fq 'The deploy workflows and `Auto Release PR` cancel no run in progress: a group with `cancel-in-progress: false` holds one running and one waiting run, and a newer run replaces a still waiting one.' <<<"$contrib_flat_now" || fail "ci_start_rule: CONTRIBUTING must say what cancel-in-progress: false protects (the run in progress) and that a newer run replaces a waiting one"
stg_flat=$(tr -s '[:space:]#' ' ' <"$repo_root/.github/workflows/front-api-stg.yaml")
grep -Fq 'a run in progress is never cancelled. The group holds one running and one waiting run: a newer run (push or dispatch) replaces a still waiting run, and the last run of the group publishes its commit. A dispatch from a ref other than staging can replace the waiting push run and then fails its branch check; the workflow is then run again on staging.' <<<"$stg_flat" || fail "ci_start_rule: the front-api-stg comment must say a newer run (push or dispatch) replaces a waiting run and the last run publishes"
# The comment lines of the test files themselves (# and //), so a stale claim
# cannot survive in a test comment either. The claim list below is code, not
# a comment, so it does not match itself.
test_comments=$(cat "$repo_root"/test/*.sh "$repo_root"/test/*.js | grep -E '^[[:space:]]*(#|//)' | sed -E 's@^[[:space:]]*(#+|//+)[[:space:]]*@@' | tr -s '[:space:]' ' ')
arp_flat=$(tr -s '[:space:]#' ' ' <"$repo_root/.github/workflows/auto-release-pr.yaml")
grep -Fq 'The group holds one running and one waiting run; a newer run replaces a still waiting one' <<<"$arp_flat" || fail "ci_start_rule: the Auto Release PR comment must say a newer run replaces a waiting one"
for claim in 'No deploy run is cancelled' 'none is cancelled' 'never cancel a run;' 'queues and never cancels' 'never cancelled, so no guard decision is lost' 'a newer push waits for the publish of the older one' 'runs queue instead of cancelling' 'always published' 'has a group (never cancelled)' 'the newest commit is published'; do
  if grep -Fiq -- "$claim" <<<"$contrib_flat_now $stg_flat $arp_flat $test_comments"; then
    fail "ci_start_rule: '${claim}' is false: a newer run (push or dispatch) replaces a waiting run in a group with cancel-in-progress: false, and the last run of the group publishes"
  fi
done
grep -Fxq '  group: front-api-stg' "$repo_root/.github/workflows/front-api-stg.yaml" || fail "ci_start_rule: front-api-stg.yaml must keep its group front-api-stg"
for file in front-api-dev.yaml front-api-prd.yaml; do
  if grep -Eq '^[[:space:]]*concurrency:' "$repo_root/.github/workflows/$file"; then
    fail "ci_start_rule: ${file} has a concurrency group; the deploy row and item 4 say it has none"
  fi
done
if grep -Fq 'serialized, never cancelled' "$contrib" || grep -Fq 'The deploy workflows keep their serialization.' "$contrib"; then
  fail "ci_start_rule: CONTRIBUTING must not call every deploy workflow serialized (only front-api STG has a group)"
fi
# public_hygiene: no file in CONTRIBUTING.md, REVIEW.md, README.md, .github/,
# docs/ or test/ names a private repository of the organisation
# (CONTRIBUTING.md, Public repository hygiene). The lists hold only SHA-256
# hashes: of the lower-case owner/name of each private repository, of the
# organisation that has only private repositories, and of bare repository
# names used in review references; so this check names none of them in clear
# text. Add the hash of a new private repository here.
# The one exception is the section of CONTRIBUTING.md on internal content,
# found by the hash of its heading line: the owner allows exactly that section
# to name one private repository. In its lines, up to the next heading, only
# that repository (also by hash) is not a finding; every other check stays. A
# second section with that heading is a finding.
private_names=$(cd "$repo_root" && node -e '
  const fs = require("fs");
  const path = require("path");
  const crypto = require("crypto");
  const hashes = new Set([
    "022e33925dc00e768cf9dc3fb86ff0471a9044b512471c67e559125a6b1652f4", "0990a75cb8705db54e0de51d57ad77ada38c915377d56ee8e5cd05c90f60932a",
    "0cc140ab241804636a8d523974b9473b14bd4a51f93671a269c3ff1422654371", "1285123abe289653fc22764408fb8331a55c637b0a05c5b61ee91284b00ca3bc",
    "12a241a742e83fa6a376676d6761342c124b00d5ce27b9295afd0c8c4754fe0b", "2bfacf4bcecae7e59a779a2965db4bbe9bcb22465dab7d0fa82340233d420600",
    "2e8c5387efba70cddd24b347a597f4a38c18ec2fdb4221a897d14d61e685de76", "311865436706dff04efe9be29087fa4ab3e40de440bdb69b71318fc1f37f3707",
    "39668859198e001f810211f2f8c6018175fc337e59b5fe7af4b9c0461d73b4d8", "39a334465ef65569a0c228d8636f7ed9c8afc90867a4f1b78397370baf27d779",
    "3ae9ad5f8cde5b3d446bbf0a5441a8fdb47d4cca296404265d2e40a881eb30dc", "445590ccceaa93733b05773628dd5cc2c64adaa72d22d17732951a62e65e435e",
    "51d68bd7f8bca4eb1fc16bddc77454bd56efafb0c4662c48e5930da3bb90ea07", "524c92fed80e9a34276dd4508e3777910a82336e03978929a2207362f3fc9ffb",
    "532f1c937914ca9db73e4198b2b3b2c885bd851ff250dcad663727ea59961d97", "5d73fbd82694d891a7797eea03742544b20780786bcd24b6d7ee13ea0965deea",
    "66679114b28e87ae7775353548bfc359ee09997b48803d7966152237b970f453", "79ac820b7dbc9322f345b0ff5a3c040454a4c80ba0eee38a8b3975c08051a0e7",
    "80f00d5c41d43c6efd7a50212222f22dfe68b01da0c39ff817a0c8afb0e95321", "856b10ed7dca96644042f0373712b51926396a2d8ce49235b616aa04ca8eb684",
    "8eaf89dfcbe098243a6996703d57d8b77699393cb23f1e28fc5a39458144cf90", "90c882f4b4bb511795e14e6a580a89a4b1ea5ab0df0963e3ee3e6a368a777473",
    "9f546390ee2f7104829407a413bc87bc8d16d77d283418a2a6cffbd05a622926", "aa3cb800ac8e8522029301b9885592be7c43373a28c7fac1d343714f7c40f1ab",
    "e394f767c5ef7f7e2c10192ac90344cc9f76b9b1803014ad40bfe31d20a1bbe8", "ec15500dec0069ba8d26c439cbcf3167a0b1fdf2bcaf453013d44e174c326a4e",
    "f16866287a1edb961e2cc6c782f7e482e28ec6efad0347ed4bc83d10aa84ebe9", "f9645c2e18d97bdc7821a95fb8c7c35ecaa3e8865a2d52cd5570aeb1eb31d25a",
    "fb626cec3ae95d44e3a95ab26d6e6f89652c5ca424ca3961a2c59f640bd7228f",
    "d772e4562928368516c0a24938250635b4f055fdffb147ad21765e11912996dc",
  ]);
  // bare repository names that are used in review references
  const bareHashes = new Set(["10e08a419e850eba1ebba18fdd28eb7ec1b7e8baa9bcc3b973e2b8891ec726be"]);
  const sha = (s) => crypto.createHash("sha256").update(s.toLowerCase()).digest("hex");
  const files = ["CONTRIBUTING.md", "REVIEW.md", "README.md"];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else files.push(p);
    }
  };
  walk(".github");
  walk("docs");
  walk("test");
  // the heading line of the one allowed section, and the one private
  // repository that section may name, compared by hash
  const allowedHeading = "d82e7609cc929b92309c913760f39a41474fa3dfe9d1ea0ff5329b0e008977aa";
  const allowedRepo = "524c92fed80e9a34276dd4508e3777910a82336e03978929a2207362f3fc9ffb";
  const out = [];
  for (const f of files) {
    if (!fs.existsSync(f)) continue;
    const lines = fs.readFileSync(f, "utf8").split("\n");
    let inAllowed = false;
    let allowedSeen = 0;
    lines.forEach((line, i) => {
      if (/^#/.test(line)) inAllowed = false;
      if (f === "CONTRIBUTING.md" && sha(line) === allowedHeading) {
        allowedSeen += 1;
        if (allowedSeen > 1) out.push(`${f}:${i + 1}`);
        else inAllowed = true;
      }
      // inside the allowed section only the allowed repository is skipped
      const isPrivate = (h) => hashes.has(h) && !(inAllowed && h === allowedRepo);
      // every word, and every pair of words joined by one slash (owner/name,
      // also inside a URL such as github.com/<owner>/<name>.git)
      const words = [...line.matchAll(/[A-Za-z0-9_.-]+/g)].map((m) => ({ text: m[0].replace(/\.git$/, "").replace(/[.]+$/, ""), start: m.index, end: m.index + m[0].length }));
      words.forEach((w, k) => {
        if (isPrivate(sha(w.text))) out.push(`${f}:${i + 1}`);
        const next = words[k + 1];
        if (next && line[w.end] === "/" && next.start === w.end + 1 && isPrivate(sha(`${w.text}/${next.text}`))) out.push(`${f}:${i + 1}`);
      });
      // a bare private repository name in a review or repository reference:
      // the word before such a noun, compared by hash
      for (const m of line.matchAll(/([A-Za-z0-9_.-]+) (?:Review|review|exhaustive|pass|repository|repo|pull request|PR)\b/g)) {
        if (bareHashes.has(sha(m[1]))) out.push(`${f}:${i + 1}`);
      }
    });
  }
  process.stdout.write([...new Set(out)].join(" "));
')
[ -z "$private_names" ] || fail "public_hygiene: a private repository of the organisation is named at ${private_names}"
# The workflow table states the present, not a change ("new", "unchanged").
if grep -Eq '^\| `.*\| (new;|new \||unchanged)' "$contrib"; then
  fail "ci_start_rule: the CONTRIBUTING workflow table must describe each workflow as it is, not as new or unchanged"
fi
# The workflow comments that say a newer commit or the close cancels the run
# point to those limits.
grep -Fxq '  # enters the same group), within the limits of the cancellers in' "$test_wf" || fail "ci_start_rule: the test.yml group comment must point to the limits of the cancellers"
grep -Fxq '# a newer commit or the close cancels the light run at once, within the limits' "$repo_root/.github/workflows/cancel-light-test.yml" || fail "ci_start_rule: the canceller comment must point to the limits of the cancellers"
grep -Fq 'That step has exactly the keys `name`, `env` and `run` (no `continue-on-error`, `shell`, `timeout-minutes` or `working-directory`), and neither the job nor the workflow sets `continue-on-error` or `defaults`, so nothing turns its failure into a pass.' "$contrib" || fail "ci_start_rule: CONTRIBUTING must state the exact keys of the first step"
# Old branches: when the required check would never run, and the remedy.
# The rule is stated without decision dates.
ci_sections=$(awk '/^### CI start rule$/ { on = 1 } /^## Git & PRs$/ { on = 0 } on' "$contrib")
if grep -Eq '20[0-9]{2}-[0-9]{2}-[0-9]{2}' <<<"$ci_sections"; then
  fail "ci_start_rule: the CI start rule and CI runs sections state the rule without decision dates"
fi
if grep -Eq '20[0-9]{2}-[0-9]{2}-[0-9]{2}' "$repo_root/.github/workflows/cancel-light-test.yml"; then
  fail "ci_start_rule: cancel-light-test.yml states the rule without decision dates"
fi
# The second, narrow exception (a fail-closed exception submitted to the owner
# for confirmation, not yet an owner's ruling): Release source branch runs
# fail closed on a non-release pull request into staging or main.
narrow='a non-release pull request into `staging` or `main` runs `Release source branch`, which fails in its first step without checkout (about 10 seconds'
submitted='a fail-closed exception submitted to the owner for confirmation'
grep -Fq "   - Second, narrow exception, ${submitted}: ${narrow})." "$contrib" || fail "ci_start_rule: CONTRIBUTING item 5 must state the second, narrow exception as submitted to the owner for confirmation"
grep -Fq "item 5, ${submitted}: ${narrow}; limit 5)." "$contrib" || fail "ci_start_rule: 'What still runs before Review 1' must name the second, narrow exception as submitted to the owner for confirmation"
grep -Fq "the second, narrow exception of item 5 (${submitted}); an ordinary pull request into \`develop\` never starts it |" "$contrib" || fail "ci_start_rule: the Release source branch table row must name the exception as submitted to the owner for confirmation"
grep -Fq '# being skipped: the second, narrow exception, a fail-closed exception' "$repo_root/.github/workflows/release-source-branch.yml" || fail "ci_start_rule: release-source-branch.yml must name the exception as submitted to the owner for confirmation"
# Not confirmed by the owner yet: no text may call it an owner decision.
for doc in "$contrib" "$review" "$repo_root"/.github/workflows/*.yml "$repo_root"/.github/workflows/*.yaml; do
  if grep -Fiq 'owner decision' "$doc"; then
    fail "ci_start_rule: $(basename "$doc") calls the Release source branch exception an owner decision; it is submitted to the owner for confirmation"
  fi
done
# It fails in its first step, before any checkout (the order is pinned).
first_step=$(awk '/^    steps:$/ { s = 1; next } s && /^      - name: / { sub(/^      - name: /, ""); print; exit }' "$repo_root/.github/workflows/release-source-branch.yml")
[ "$first_step" = 'Reject any head other than the previous branch of the release path' ] || fail "ci_start_rule: Release source branch must reject a wrong head in its first step, before checkout"
# A draft needs no label ci: the Review 1 record starts its light checks; no
# labeled trigger exists.
grep -Fq 'On a draft the Review 1 record starts the light checks as on any other pull request; the label `ci` is no condition and starts nothing.' <<<"$contrib_flat" || fail "ci_start_rule: CONTRIBUTING must say a draft needs no label ci"
for stale in 'The order on a draft' 'a draft also needs the label `ci`' 'on a draft only with the label `ci`'; do
  if grep -Fq -- "$stale" <<<"$contrib_flat"; then
    fail "ci_start_rule: CONTRIBUTING must not make the label ci a condition on a draft: ${stale}"
  fi
done
grep -Fq "For such a branch the owner's order is to take \`develop\` into it once (a merge of \`develop\`), then the new head needs its own dispatch" "$contrib" || fail "ci_start_rule: CONTRIBUTING must name the remedy for an old branch"
grep -Fq 'cannot take that dispatch (its old light workflow has neither the inputs nor this step); take `develop` into it once.' <<<"$contrib_flat" || fail "ci_start_rule: CONTRIBUTING must say a branch without the inputs cannot take the dispatch"
if grep -Fq 'still runs its old light workflow' "$contrib"; then
  fail "ci_start_rule: CONTRIBUTING must not say an old branch still runs its old light workflow (the Hub never dispatches it)"
fi
if grep -Fq 'dispatches without inputs and logs' "$contrib"; then
  fail "ci_start_rule: CONTRIBUTING must not describe a dispatch without inputs"
fi
grep -Fq 'gh workflow run test.yml --ref <head branch> -f pr=<number> -f head=<head sha>' "$contrib" || fail "ci_start_rule: CONTRIBUTING must name the manual light command"
if grep -E '^  group:.*github\.sha' "$test_wf"; then
  fail "ci_workflows: test.yml: a group per commit never cancels the run of an older commit"
fi
# Exact limit of every job. A changed limit changes this table and the
# chain sums below; a limit above it fails.
expected_limits=(
  "cancel-light-test.yml|1"
  "test.yml|3;1;1"
  "release-source-branch.yml|5"
  "front-api-stg.yaml|2"
  "front-api-dev.yaml|4"
  "front-api-prd.yaml|4"
  "auto-release-pr.yaml|4"
  "core-publish.yaml|4"
  "db-routes-pg.yml|5"
  "release-gate-main.yml|3;3"
)
for file in "${workflows[@]}"; do
  base=$(basename "$file")
  expected=""
  for row in "${expected_limits[@]}"; do
    [ "${row%%|*}" = "$base" ] && expected="${row#*|}"
  done
  [ -n "$expected" ] || fail "ci_workflows: ${base} has no expected time limit in this check"
  if [[ "$expected" == *";"* ]]; then
    # one limit per job, in the order of the file
    limits=$(sed -n 's/^    timeout-minutes:[[:space:]]*//p' "$file" | paste -sd ';')
    [ "$limits" = "$expected" ] || fail "ci_workflows: ${base} timeout-minutes '${limits}', expected '${expected}'"
    continue
  fi
  while read -r limit; do
    [ "$limit" = "$expected" ] || fail "ci_workflows: ${base} timeout-minutes '${limit}', expected '${expected}'"
  done < <(sed -n 's/^    timeout-minutes:[[:space:]]*//p' "$file")
done
# Chains, waiting included, stay strictly under ten minutes:
#   Review 1: the Hub dispatches test (test);
#   release pull request: test and Release source branch run beside each
#   other (each under ten);
#   queued groups: Auto Release PR and front-api STG may each wait behind
#   one run of their own group (2 x their limit).
job_limit() {
  sed -n 's/^    timeout-minutes: \([0-9][0-9]*\)$/\1/p' "$1"
}
stg_wf="$repo_root/.github/workflows/front-api-stg.yaml"
arp_wf="$repo_root/.github/workflows/auto-release-pr.yaml"
rsb_wf="$repo_root/.github/workflows/release-source-branch.yml"
# test and the two jobs that post its commit status: one of them runs beside
# test, so the sum of all three is an upper bound of the chain
test_limit=$(job_limit "$test_wf" | awk '{ sum += $1 } END { print sum }')
rsb_limit=$(job_limit "$rsb_wf")
stg_limit=$(job_limit "$stg_wf")
arp_limit=$(job_limit "$arp_wf")
for limit in "$test_limit" "$rsb_limit" "$stg_limit" "$arp_limit"; do
  [[ "$limit" =~ ^[0-9]+$ ]] || fail "ci_workflows: a chain time limit is missing or not a single number"
done
[ "$test_limit" -lt 10 ] || fail "ci_workflows: test ${test_limit} minutes is not under ten"
[ "$rsb_limit" -lt 10 ] || fail "ci_workflows: Release source branch ${rsb_limit} minutes is not under ten"
[ $((2 * stg_limit)) -lt 10 ] || fail "ci_workflows: 2 x STG ${stg_limit} minutes is not under ten"
[ $((2 * arp_limit)) -lt 10 ] || fail "ci_workflows: 2 x Auto Release PR ${arp_limit} minutes is not under ten"
grep -Fq 'Every run that a pull request, a comment or a push starts' "$contrib" || fail "ci_workflows: CONTRIBUTING must state the ten-minute limit"

# suite_wiring: a test/test-*.sh that is not listed in all four places is a
# scenario that never runs in one of them.
shopt -s nullglob
scripts=("$repo_root"/test/test-*.sh)
[ "${#scripts[@]}" -gt 0 ] || fail "suite_wiring: no test/test-*.sh found"
for script in "${scripts[@]}"; do
  cmd="bash test/$(basename "$script")"
  grep -Fxq "      - run: ${cmd}" "$test_wf" || fail "suite_wiring: test.yml must have the step '- run: ${cmd}'"
  grep -Eq "\"test\": \".*${cmd}( &&|\")" "$pkg" || fail "suite_wiring: package.json test must run ${cmd}"
  grep -Eq "\"command\": \".*${cmd}( &&|\")" "$manifest" || fail "suite_wiring: .github/a38.json command must run ${cmd}"
  grep -Fxq "${cmd}" "$contrib" || fail "suite_wiring: the CONTRIBUTING command list must name ${cmd}"
done
run_steps=$(grep -c '^      - run: bash test/test-' "$test_wf")
[ "$run_steps" -eq "${#scripts[@]}" ] || fail "suite_wiring: test.yml runs ${run_steps} test scripts, test/ has ${#scripts[@]}"

# arms_asserted: every arm in an `# Arms:` header block is the last word of
# its line and must label at least one `fail "<arm>..."` in the same script.
for script in "${scripts[@]}"; do
  arms=$(awk '/^# Arms:$/ { inside = 1; next } inside && /^#   / { print $NF; next } inside { exit }' "$script")
  for arm in $arms; do
    [[ "$arm" =~ ^[a-z0-9_]+$ ]] || fail "arms_asserted: $(basename "$script") arm '${arm}' must be the last word of its line"
    grep -Eq "fail \"${arm}[:\" ]" "$script" || fail "arms_asserted: $(basename "$script") declares ${arm} but no fail is labelled with it"
  done
done

echo "ok front-api a38-guard (CI workflows, CI start rule, A38 manifest)"
