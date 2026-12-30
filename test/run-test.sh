#!/usr/bin/env bash
# Runs one script test and passes only when it ran to its end: exit code 0 and
# its own last line in the output.
#
#   bash test/run-test.sh '<last line of the test, or its start>' <command> ...
#
# Node ends with exit code 0 when nothing keeps the process alive any more, also
# in the middle of a check: a promise that never settles would count as passed.
set -uo pipefail

last_line="$1"
shift
out=$(mktemp)
trap 'rm -f "$out"' EXIT

"$@" | tee "$out"
code=${PIPESTATUS[0]}
[ "$code" -eq 0 ] || exit "$code"
awk -v want="$last_line" 'index($0, want) == 1 { found = 1 } END { exit !found }' "$out" || {
  echo "FAIL: the test ended before its last line '${last_line}': $*" >&2
  exit 1
}
