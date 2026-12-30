#!/usr/bin/env bash
# Pin test: publishing secrets are bound to protected environments.
#
# Every job in .github/workflows that reads a secret other than GITHUB_TOKEN
# must name an environment (production, staging or development) and must start
# with a "Check publish branch" step that refuses every ref except the branch
# of that environment, before any step reads a secret. The environments'
# deployment branch policies and the secrets themselves are GitHub settings;
# README.md lists them for the admin.
#
# The check fails closed: every occurrence of "secrets" in any letter case,
# other than exactly secrets.GITHUB_TOKEN, must be a plain secrets.NAME inside
# a job this check recognises. Anything else is reported.
#
# The branch check refuses only when REF comes from github.ref, it compares
# the environment's branch inside the first step, and that step has no if:
# and no continue-on-error: (then it would refuse nothing); a comparison in
# a later step does not count. It runs before every secret only when it is
# the first step, no secret is read before the comparison, the first step
# reads no secret anywhere (its env: is set before its run:, whether
# written above or below it), and no secret is read at job level outside
# the steps list (a job-level env: above or below steps: is set before the
# first step runs).
#
# This is a text match line by line, not an evaluation of the YAML or of
# the shell. What it reads: jobs: unquoted at column 0; job keys unquoted at
# 2 spaces; environment: and steps: at 4 spaces; steps as "- " at 6 spaces;
# step keys if: and continue-on-error: on the "- " line or at 8 spaces;
# name: on the "- " line; REF: at any depth with exactly ${{ github.ref }};
# the comparison "${REF}" != "refs/heads/<branch>" inside the first step. A
# trailing comment is a blank, then # and the rest of the line. The
# keys environment, steps, name, if, continue-on-error and REF match plain,
# 'single-' or "double-quoted". Refused as job_layout: a quoted or otherwise
# written jobs: or job key, tab indentation, anchors, aliases, merge keys,
# tags, ? keys and escapes in a double-quoted key. Limits: flow style
# ({...} or [...]) is not parsed; a job or steps list in flow style is not
# recognised and its secrets fail the check, but a flow-style mapping inside
# the guard step (for example env: {...}) is read only as text. The check
# does not run the shell, so it does not prove the comparison's branch
# leads to exit 1.
#
# Arms:
#   every secret-using job names a known environment   job_environment
#   first step refuses refs other than its branch      job_ref_guard
#   guard runs before the first secret is read         guard_first
#   no secret form that hides from this check          secret_forms
#   no secret read outside jobs (workflow-level env)   workflow_secrets
#   jobs use the 2-space layout this check reads       job_layout
#   prd, stg and dev publish from main, staging, develop  image_workflows
#   the checker catches unbound fixtures               self_check
#   README lists the admin settings                    admin_docs
set -euo pipefail

repo_root=$(cd "$(dirname "$0")/.." && pwd)
wf_dir="$repo_root/.github/workflows"
readme="$repo_root/README.md"
contrib="$repo_root/CONTRIBUTING.md"

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

# branch_for_environment ENV: the only branch that may publish with ENV.
branch_for_environment() {
  case "$1" in
    production) echo main ;;
    staging) echo staging ;;
    development) echo develop ;;
    *) echo "" ;;
  esac
}

# scan_workflow FILE BASE: one line per finding, fields separated by \037 (a
# tab would let read collapse empty fields):
#   P, "<arm>: <BASE> <problem>"
#   J, job, environment, guard branch, guard line, first secret line,
#      REF env present (1/0), first step name, secret read at job level
#      outside the steps list (1/0), first step with if: or
#      continue-on-error: (1/0), secret read inside the first step (1/0),
#      secret names (comma list)
scan_workflow() {
  awk -v base="$2" '
    # A mapping key as this check matches it: plain, single- or
    # double-quoted, then optional blanks and the colon.
    function key(name) {
      return "[\"\047]?" name "[\"\047]?[ \t]*:"
    }
    function problem(arm, text) {
      printf "P\037%s: %s %s\n", arm, base, text
    }
    function flush() {
      if (job != "") {
        printf "J\037%s\037%s\037%s\037%d\037%d\037%d\037%s\037%d\037%d\037%d\037%s\n", job, envname, guard, guard_line, secret_line, ref_env, first_step, job_level, guard_cond, guard_secret, secrets
      }
      job = ""; envname = ""; guard = ""; guard_line = 0; secret_line = 0
      ref_env = 0; first_step = ""; in_steps = 0; secrets = ""
      job_level = 0; guard_cond = 0; step_count = 0; guard_secret = 0
    }
    function add_name(list, name) {
      if (index("," list ",", "," name ",") > 0) return list
      return list == "" ? name : list "," name
    }
    # Every "secrets" in any case must be a plain secrets.NAME; the reads
    # are recorded on the current job, or reported outside a job.
    function scan_secrets(line, lc, off, at, before, tail, token, name) {
      lc = tolower(line)
      off = 1
      while ((at = index(substr(lc, off), "secrets")) > 0) {
        at = off + at - 1
        before = at > 1 ? substr(lc, at - 1, 1) : ""
        tail = substr(lc, at)
        if (before !~ /[a-z0-9_]/ && match(tail, /^secrets\.[a-z_][a-z0-9_]*/)) {
          token = substr(line, at, RLENGTH)
          name = substr(token, 9)
          off = at + RLENGTH
          if (token == "secrets.GITHUB_TOKEN") continue
          if (!in_jobs) {
            outside = add_name(outside, name)
          } else if (job == "") {
            problem("job_layout", "line " NR " reads secrets." name " outside a recognised job")
          } else {
            if (secret_line == 0) secret_line = NR
            if (!in_steps) job_level = 1
            if (in_steps && step_count == 1) guard_secret = 1
            secrets = add_name(secrets, name)
          }
        } else {
          problem("secret_forms", "line " NR " reads secrets in a form this check cannot bind")
          off = at + 7
        }
      }
    }
    {
      line = $0
      sub(/\r$/, "", line)
    }
    # Top level: a plain jobs: key opens the jobs block; any other top-level
    # key closes it.
    line ~ /^[^ \t#]/ {
      flush()
      in_jobs = 0
      if (line ~ /^jobs:([ \t]+#.*)?[ \t]*$/) {
        in_jobs = 1
        next
      }
      if (tolower(line) ~ /^["\047]?jobs["\047]?[ \t]*:/) problem("job_layout", "line " NR " opens jobs in a form this check cannot read")
      scan_secrets(line)
      next
    }
    !in_jobs { scan_secrets(line); next }
    line ~ /^[ \t]*$/ { next }
    line ~ /^[ \t]*#/ { scan_secrets(line); next }
    line ~ /^ *\t/ {
      problem("job_layout", "line " NR " is indented with a tab")
      scan_secrets(line)
      next
    }
    {
      match(line, /^ */)
      indent = RLENGTH
    }
    indent == 2 {
      if (line ~ /^  [A-Za-z0-9_-]+:([ \t]+#.*)?[ \t]*$/) {
        flush()
        job = line
        sub(/^  /, "", job)
        sub(/:.*$/, "", job)
        next
      }
      problem("job_layout", "line " NR " is not a plain job key at the job-key depth of 2 spaces")
      scan_secrets(line)
      next
    }
    indent < 2 || job == "" {
      problem("job_layout", "line " NR " is not inside a job key indented by 2 spaces")
      scan_secrets(line)
      next
    }
    # Anchors, aliases and merge keys would let one place of the file stand
    # for another, which a line-by-line check cannot follow.
    line ~ /:[ \t]+[&*][^ \t]/ || line ~ /^ *- +[&*][^ \t]/ || line ~ /^ *(- +)?<<[ \t]*:/ {
      problem("job_layout", "line " NR " uses a YAML anchor, alias or merge key this check cannot follow")
    }
    # A tag, a complex key or an escape in a quoted key would spell a key in
    # a form the text match below does not see (for example "\x69f" for if).
    line ~ /^ *(- +)?[!?]/ || line ~ /^ *(- +)?"[^"]*\\/ {
      problem("job_layout", "line " NR " writes a key with a tag, ? or an escape this check cannot read")
    }
    line ~ ("^    " key("environment")) {
      envname = line
      sub("^    " key("environment") "[ \t]*", "", envname)
      sub(/([ \t]+#.*)?[ \t]*$/, "", envname)
      if (envname ~ /^".*"$/ || envname ~ /^\047.*\047$/) envname = substr(envname, 2, length(envname) - 2)
    }
    # The steps list runs from steps: to the next job key at 4 spaces; a
    # secret read anywhere else in the job is a job-level read.
    line ~ /^    [^ ]/ { in_steps = 0 }
    line ~ ("^    " key("steps") "([ \t]+#.*)?[ \t]*$") { in_steps = 1 }
    in_steps && line ~ /^      - / {
      step_count++
      if (first_step == "") {
        first_step = line
        sub("^      - (" key("name") "[ \t]*)?", "", first_step)
        sub(/([ \t]+#.*)?[ \t]*$/, "", first_step)
        if (first_step ~ /^".*"$/ || first_step ~ /^\047.*\047$/) first_step = substr(first_step, 2, length(first_step) - 2)
      }
    }
    # A guard step that is skipped or whose failure is ignored refuses nothing.
    in_steps && step_count == 1 && (line ~ ("^      - (" key("if") "|" key("continue-on-error") ")") || line ~ ("^        (" key("if") "|" key("continue-on-error") ")")) { guard_cond = 1 }
    line ~ ("^ +" key("REF") "[ \t]*\\$\\{\\{ github\\.ref \\}\\}([ \t]+#.*)?[ \t]*$") { ref_env = 1 }
    # The comparison counts only inside the first step, the step whose if:
    # and continue-on-error: are checked above.
    {
      marker = "\"${REF}\" != \"refs/heads/"
      at = index(line, marker)
      if (at > 0 && guard == "" && in_steps && step_count == 1) {
        rest = substr(line, at + length(marker))
        guard = substr(rest, 1, index(rest, "\"") - 1)
        guard_line = NR
      }
      scan_secrets(line)
    }
    END {
      flush()
      if (outside != "") problem("workflow_secrets", "reads " outside " outside a job, where no environment binds them")
    }
  ' "$1"
}

# check_dir DIR: prints one "<arm>: <file> <problem>" line per problem; prints
# "bound <n>" last with the number of secret-using jobs that passed.
check_dir() {
  local dir=$1 file base kind job envname guard guard_line secret_line ref_env first_step job_level guard_cond guard_secret secrets expected bound=0
  shopt -s nullglob
  for file in "$dir"/*.yml "$dir"/*.yaml; do
    base=$(basename "$file")
    while IFS=$'\037' read -r kind job envname guard guard_line secret_line ref_env first_step job_level guard_cond guard_secret secrets; do
      if [ "$kind" = P ]; then
        echo "$job"
        continue
      fi
      [ -n "$secrets" ] || continue
      expected=$(branch_for_environment "$envname")
      if [ -z "$expected" ]; then
        echo "job_environment: ${base} job ${job} reads ${secrets} without environment production, staging or development"
        continue
      fi
      if [ "$guard" != "$expected" ] || [ "$ref_env" != 1 ]; then
        echo "job_ref_guard: ${base} job ${job} (environment ${envname}) must refuse every ref except refs/heads/${expected}"
        continue
      fi
      if [ "$guard_cond" = 1 ]; then
        echo "job_ref_guard: ${base} job ${job} has if: or continue-on-error: on its step Check publish branch, which then refuses nothing"
        continue
      fi
      if [ "$first_step" != "Check publish branch" ]; then
        echo "guard_first: ${base} job ${job} must start with the step Check publish branch"
        continue
      fi
      if [ "$guard_line" -ge "$secret_line" ]; then
        echo "guard_first: ${base} job ${job} reads a secret before the branch check"
        continue
      fi
      if [ "$guard_secret" = 1 ]; then
        echo "guard_first: ${base} job ${job} reads a secret inside its step Check publish branch, which GitHub sets before the check runs"
        continue
      fi
      if [ "$job_level" = 1 ]; then
        echo "guard_first: ${base} job ${job} reads a secret at job level, outside its steps, where it is set before the branch check runs"
        continue
      fi
      bound=$((bound + 1))
    done < <(scan_workflow "$file" "$base")
  done
  echo "bound ${bound}"
}

[ -d "$wf_dir" ] || fail "job_environment: missing $wf_dir"
result=$(check_dir "$wf_dir")
problems_for() {
  printf '%s\n' "$result" | grep "^$1: " | sed "s/^$1: //" | tr '\n' ' ' || true
}
problems=$(problems_for secret_forms)
[ -z "$problems" ] || fail "secret_forms: ${problems}"
problems=$(problems_for workflow_secrets)
[ -z "$problems" ] || fail "workflow_secrets: ${problems}"
problems=$(problems_for job_layout)
[ -z "$problems" ] || fail "job_layout: ${problems}"
problems=$(problems_for job_environment)
[ -z "$problems" ] || fail "job_environment: ${problems}"
problems=$(problems_for job_ref_guard)
[ -z "$problems" ] || fail "job_ref_guard: ${problems}"
problems=$(problems_for guard_first)
[ -z "$problems" ] || fail "guard_first: ${problems}"
if printf '%s\n' "$result" | grep -Ev '^(bound [0-9]+|(secret_forms|workflow_secrets|job_layout|job_environment|job_ref_guard|guard_first): .*)$'; then
  fail "job_environment: unexpected checker output"
fi
bound=$(printf '%s\n' "$result" | sed -n 's/^bound //p')
[ "$bound" -ge 3 ] || fail "job_environment: expected at least 3 bound publishing jobs, found ${bound}"

# image_workflows: each image workflow is bound to its own environment and branch.
check_image() {
  local file=$1 envname=$2 branch=$3 tag=$4
  [ -f "$wf_dir/$file" ] || fail "image_workflows: missing $file"
  grep -Fxq "    environment: ${envname}" "$wf_dir/$file" || fail "image_workflows: $file must use environment ${envname}"
  grep -Fq "branches: [${branch}]" "$wf_dir/$file" || fail "image_workflows: $file must publish on push to ${branch}"
  grep -Fq "\"\${REF}\" != \"refs/heads/${branch}\"" "$wf_dir/$file" || fail "image_workflows: $file must refuse refs other than ${branch}"
  grep -Fq "The ${tag} tag publishes only from refs/heads/${branch}" "$wf_dir/$file" || fail "image_workflows: $file refusal message missing"
  grep -Fq "TAG: ${tag}" "$wf_dir/$file" || fail "image_workflows: $file must publish the ${tag} tag"
  [ "$(grep -cFx '          build-args: GIT_COMMIT=${{ github.sha }}' "$wf_dir/$file")" -eq 1 ] || fail "image_workflows: $file must pass github.sha as GIT_COMMIT"
  [ "$(grep -cFx '          labels: org.opencontainers.image.revision=${{ github.sha }}' "$wf_dir/$file")" -eq 1 ] || fail "image_workflows: $file must label the image with github.sha"
  if grep -E '^    environment:' "$wf_dir/$file" | grep -Fvxq "    environment: ${envname}"; then
    fail "image_workflows: $file names another environment"
  fi
}
check_image front-api-prd.yaml production main latest
check_image front-api-stg.yaml staging staging stg
check_image front-api-dev.yaml development develop beta

# self_check: the checker must report each way a job can be unbound.
fixtures=$(mktemp -d)
trap 'rm -rf "$fixtures"' EXIT

write_fixture() {
  # write_fixture NAME ENVIRONMENT_LINE GUARD_BRANCH ORDER
  local name=$1 env_line=$2 branch=$3 order=$4
  local guard login
  guard=$(cat <<EOF
      - name: Check publish branch
        env:
          REF: \${{ github.ref }}
        run: |
          set -euo pipefail
          if [ "\${REF}" != "refs/heads/${branch}" ]; then
            exit 1
          fi
EOF
)
  login=$(cat <<'EOF'
      - name: Log in
        uses: docker/login-action@v3
        with:
          password: ${{ secrets.DOCKER_PASSWORD }}
EOF
)
  {
    printf 'name: fixture\non:\n  workflow_dispatch:\njobs:\n  publish:\n    runs-on: ubuntu-latest\n'
    [ -z "$env_line" ] || printf '%s\n' "$env_line"
    printf '    steps:\n'
    if [ "$order" = guard-first ]; then
      printf '%s\n%s\n' "$guard" "$login"
    else
      printf '%s\n%s\n' "$login" "$guard"
    fi
  } >"$fixtures/$name"
}

# write_raw_fixture NAME JOBS_BLOCK: a workflow whose jobs: block is JOBS_BLOCK.
write_raw_fixture() {
  printf 'name: fixture\non:\n  workflow_dispatch:\njobs:\n%s\n' "$2" >"$fixtures/$1"
}

# expect_problem NAME ARM [TEXT]: NAME is reported under ARM (with TEXT in
# the message, when given).
expect_problem() {
  local name=$1 arm=$2 text=${3:-} out hits
  out=$(check_dir "$fixtures")
  hits=$(printf '%s\n' "$out" | grep "^${arm}: ${name} " || true)
  if [ -z "$hits" ] || ! printf '%s\n' "$hits" | grep -Fq -- "$text"; then
    fail "self_check: ${name} must be reported as ${arm}${text:+ ($text)}, got: ${out}"
  fi
  rm -f "$fixtures/$name"
}

write_fixture no-env.yml '' main guard-first
expect_problem no-env.yml job_environment
write_fixture unknown-env.yml '    environment: preview' main guard-first
expect_problem unknown-env.yml job_environment
write_fixture wrong-branch.yml '    environment: production' develop guard-first
expect_problem wrong-branch.yml job_ref_guard
write_fixture late-guard.yml '    environment: production' main secret-first
# The guard as second step: its comparison is not in the first step.
expect_problem late-guard.yml job_ref_guard
# The fixtures below hold literal GitHub expressions, not shell expansions.
# shellcheck disable=SC2016
{
  write_raw_fixture inherit.yml '  call:
    uses: ./.github/workflows/x.yml
    secrets: inherit'
  expect_problem inherit.yml secret_forms
  write_fixture workflow-env.yml '    environment: production' main guard-first
  sed -i 's/^jobs:$/env:\n  LEAK: ${{ secrets.DOCKER_PASSWORD }}\njobs:/' "$fixtures/workflow-env.yml"
  expect_problem workflow-env.yml workflow_secrets
  write_raw_fixture key-comment.yml '  leak: # comment
    runs-on: ubuntu-latest
    steps:
      - run: echo "${{ secrets.DOCKER_PASSWORD }}"'
  expect_problem key-comment.yml job_environment
  # Each layout fixture below is reported by exactly one rule of the checker.
  # Jobs at 4 spaces: lines inside jobs that are not inside a job key.
  write_raw_fixture indent-4.yml '    leak:
      runs-on: ubuntu-latest
      steps:
        - run: echo hi'
  expect_problem indent-4.yml job_layout
  # A quoted job key after a plain job: not a plain job key at the 2-space depth.
  write_raw_fixture quoted-key.yml '  first:
    runs-on: ubuntu-latest
  "leak":
    runs-on: ubuntu-latest'
  expect_problem quoted-key.yml job_layout
  # A secret in a comment before the first job: a read outside a recognised job.
  write_raw_fixture comment-before-job.yml '  # ${{ secrets.DOCKER_PASSWORD }}
  build:
    runs-on: ubuntu-latest'
  expect_problem comment-before-job.yml job_layout
  # A quoted top-level jobs key.
  printf 'name: fixture\non:\n  workflow_dispatch:\n"jobs":\n  build:\n    runs-on: ubuntu-latest\n' >"$fixtures/quoted-jobs.yml"
  expect_problem quoted-jobs.yml job_layout
  write_raw_fixture upper-case.yml '  leak:
    runs-on: ubuntu-latest
    steps:
      - run: echo "${{ SECRETS.DOCKER_PASSWORD }}"'
  expect_problem upper-case.yml job_environment
  write_raw_fixture join-all.yml '  leak:
    runs-on: ubuntu-latest
    steps:
      - run: echo "${{ join(secrets.*, '"' '"') }}"'
  expect_problem join-all.yml secret_forms
  write_raw_fixture index-space.yml '  leak:
    runs-on: ubuntu-latest
    steps:
      - run: echo "${{ secrets ['"'DOCKER_PASSWORD'"'] }}"'
  expect_problem index-space.yml secret_forms
  write_raw_fixture to-json.yml '  leak:
    runs-on: ubuntu-latest
    steps:
      - run: echo "${{ tojson(secrets) }}"'
  expect_problem to-json.yml secret_forms
  # A tab after the 4-space indent of a job line (YAML allows no tab in
  # indentation): only the tab rule reports it.
  write_raw_fixture tab-indent.yml "$(printf '  build:\n    runs-on: ubuntu-latest\n    \ttimeout-minutes: 5\n    steps:\n      - run: echo hi')"
  expect_problem tab-indent.yml job_layout
  # A comment that names the word in another form than secrets.NAME.
  write_raw_fixture comment-word.yml '  build:
    runs-on: ubuntu-latest
    # reads no secrets here
    steps:
      - run: echo hi'
  expect_problem comment-word.yml secret_forms
  # A comment with a plain secrets.NAME counts as a read of that secret, so the
  # job needs an environment like any other.
  write_raw_fixture comment-read.yml '  build:
    runs-on: ubuntu-latest
    # ${{ secrets.DOCKER_PASSWORD }}
    steps:
      - run: echo hi'
  expect_problem comment-read.yml job_environment
  # The right guard and environment, but the first step has another name.
  write_fixture renamed-guard.yml '    environment: production' main guard-first
  sed -i 's/- name: Check publish branch/- name: Verify branch/' "$fixtures/renamed-guard.yml"
  expect_problem renamed-guard.yml guard_first
  # The first step is the right guard, but a job-level env: reads the secret
  # above steps:, before the guard runs.
  write_fixture env-before-guard.yml "$(printf '    environment: production\n    env:\n      LEAK: ${{ secrets.DOCKER_PASSWORD }}')" main guard-first
  expect_problem env-before-guard.yml guard_first
  # A job-level env: written below steps: also reads the secret before the
  # guard runs (GitHub sets job env before the first step).
  write_fixture env-after-steps.yml '    environment: production' main guard-first
  printf '    env:\n      LEAK: ${{ secrets.DOCKER_PASSWORD }}\n' >>"$fixtures/env-after-steps.yml"
  expect_problem env-after-steps.yml guard_first
  # The guard step itself reads the secret in its env:, on a line before its
  # comparison (the line-order rule reports it).
  write_fixture secret-in-guard-step.yml '    environment: production' main guard-first
  sed -i 's/^          REF: \${{ github.ref }}$/&\n          LEAK: ${{ secrets.DOCKER_PASSWORD }}/' "$fixtures/secret-in-guard-step.yml"
  expect_problem secret-in-guard-step.yml guard_first 'reads a secret before the branch check'
  # A guard step that is skipped (if:) or whose failure is ignored
  # (continue-on-error:) refuses nothing.
  write_fixture guard-if.yml '    environment: production' main guard-first
  sed -i "s/^      - name: Check publish branch$/&\n        if: github.event_name == 'push'/" "$fixtures/guard-if.yml"
  expect_problem guard-if.yml job_ref_guard
  write_fixture guard-continue.yml '    environment: production' main guard-first
  sed -i 's/^      - name: Check publish branch$/&\n        continue-on-error: true/' "$fixtures/guard-continue.yml"
  expect_problem guard-continue.yml job_ref_guard
  # The guard step reads the secret in an env: written below its run:, which
  # GitHub sets before the step runs as well.
  write_raw_fixture env-below-run.yml '  publish:
    runs-on: ubuntu-latest
    environment: production
    steps:
      - name: Check publish branch
        run: |
          if [ "${REF}" != "refs/heads/main" ]; then
            exit 1
          fi
        env:
          REF: ${{ github.ref }}
          LEAK: ${{ secrets.DOCKER_PASSWORD }}'
  expect_problem env-below-run.yml guard_first
  # The first step is named as the guard, but the comparison stands in a later
  # step, after a step that reads the secret: no comparison in the first step.
  write_raw_fixture guard-in-later-step.yml '  publish:
    runs-on: ubuntu-latest
    environment: production
    steps:
      - name: Check publish branch
        env:
          REF: ${{ github.ref }}
        run: echo checking
      - name: Log in
        with:
          password: ${{ secrets.DOCKER_PASSWORD }}
      - name: Compare
        run: |
          if [ "${REF}" != "refs/heads/main" ]; then
            exit 1
          fi'
  expect_problem guard-in-later-step.yml job_ref_guard
  # The first step only echoes; the comparison stands in step 2 under
  # if: false, so nothing refuses the ref before step 3 reads the secret.
  write_raw_fixture guard-later-if.yml '  publish:
    runs-on: ubuntu-latest
    environment: production
    steps:
      - name: Check publish branch
        env:
          REF: ${{ github.ref }}
        run: echo checking
      - name: Compare
        if: false
        run: |
          if [ "${REF}" != "refs/heads/main" ]; then
            exit 1
          fi
      - name: Log in
        with:
          password: ${{ secrets.DOCKER_PASSWORD }}'
  expect_problem guard-later-if.yml job_ref_guard
  # A # right after the value, without a blank, is part of the value.
  write_fixture env-hash.yml '    environment: production#x' main guard-first
  expect_problem env-hash.yml job_environment
  # Quoted if and continue-on-error keys on the guard step.
  write_fixture guard-if-quoted.yml '    environment: production' main guard-first
  sed -i 's/^      - name: Check publish branch$/&\n        "if": false/' "$fixtures/guard-if-quoted.yml"
  expect_problem guard-if-quoted.yml job_ref_guard
  write_fixture guard-continue-quoted.yml '    environment: production' main guard-first
  sed -i "s/^      - name: Check publish branch$/&\n        'continue-on-error': true/" "$fixtures/guard-continue-quoted.yml"
  expect_problem guard-continue-quoted.yml job_ref_guard
  # An anchor or alias in a job: one place could stand for another.
  write_fixture anchor.yml "$(printf '    environment: production\n    env: &shared\n      MODE: x')" main guard-first
  expect_problem anchor.yml job_layout
  # An escaped or tagged key spells if: in a form the text match misses.
  write_fixture guard-if-escaped.yml '    environment: production' main guard-first
  sed -i 's/^      - name: Check publish branch$/&\n        "\\x69f": false/' "$fixtures/guard-if-escaped.yml"
  expect_problem guard-if-escaped.yml job_layout
  write_fixture guard-if-tagged.yml '    environment: production' main guard-first
  sed -i 's/^      - name: Check publish branch$/&\n        !!str if: false/' "$fixtures/guard-if-tagged.yml"
  expect_problem guard-if-tagged.yml job_layout
  # The guard compares REF, but REF is not set from github.ref.
  write_fixture no-ref.yml '    environment: production' main guard-first
  sed -i '/REF: \${{ github.ref }}/d' "$fixtures/no-ref.yml"
  expect_problem no-ref.yml job_ref_guard
}
write_fixture good.yml '    environment: production' main guard-first
[ "$(check_dir "$fixtures")" = "bound 1" ] || fail "self_check: a bound fixture must pass"
rm -f "$fixtures/good.yml"
# The same job with every key this check reads written quoted is bound too.
# shellcheck disable=SC2016
write_raw_fixture good-quoted.yml '  publish:
    runs-on: ubuntu-latest
    "environment": "production"
    "steps":
      - "name": "Check publish branch"
        env:
          "REF": ${{ github.ref }}
        run: |
          if [ "${REF}" != "refs/heads/main" ]; then
            exit 1
          fi
      - name: Log in
        with:
          password: ${{ secrets.DOCKER_PASSWORD }}'
[ "$(check_dir "$fixtures")" = "bound 1" ] || fail "self_check: a bound fixture with quoted keys must pass"

# admin_docs: the GitHub settings an admin applies are written down. The
# backticks below are literal Markdown, not command substitution.
grep -Fq '## Release environments' "$readme" || fail "admin_docs: README Release environments section missing"
# shellcheck disable=SC2016
for row in '`production`: deployment branch `main`' '`staging`: deployment branch `staging`' '`development`: deployment branch `develop`'; do
  grep -Fq "$row" "$readme" || fail "admin_docs: README must list ${row}"
done
# The section is read once into a variable: `awk | grep -q` under pipefail
# fails at random when grep exits on its first match and awk gets SIGPIPE.
release_section=$(awk '/^## Release environments/,/^## Contributing/' "$readme")
for secret in DOCKER_USERNAME DOCKER_PASSWORD DISPATCH_TOKEN DISPATCH_REPO; do
  grep -Fq "\`${secret}\`" <<< "$release_section" || fail "admin_docs: README must name ${secret}"
done
# shellcheck disable=SC2016
grep -Fq 'Delete `DOCKER_USERNAME`, `DOCKER_PASSWORD`, `DISPATCH_TOKEN` and `DISPATCH_REPO` from the repository secrets' "$readme" || fail "admin_docs: README must say to remove the repository-level secrets"
grep -Fq 'README.md (Release environments)' "$contrib" || fail "admin_docs: CONTRIBUTING must point to the release environments"

echo "ok front-api release-environments"
