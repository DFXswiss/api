#!/usr/bin/env bash
# Pin: every path this process answers itself is listed in offered-routes.json
# with a public usedIn pointer and a frontend E2E pointer. This job does not
# run foreign E2E suites.
#
# Arms:
#   offered-routes.json exists                         catalog_file
#   CI job test runs this script                       ci_wired
#   npm test runs this script                          npm_test
#   CONTRIBUTING names the catalog and E2E review gate contributing
#   REVIEW.md has the offered-route E2E item           review_item
#   pointer forms: default, branch, pullRequest; both refused  pointer_forms
#   node test/offered-routes.test.js (1:1 + schema)    catalog_1to1
#   liveTest of every row, links to its one rule       live_tests
#   docs/response-times.csv and the script that renews it  response_times
set -euo pipefail

repo_root=$(cd "$(dirname "$0")/.." && pwd)
catalog="$repo_root/offered-routes.json"
wf="$repo_root/.github/workflows/test.yml"
pkg="$repo_root/package.json"
contrib="$repo_root/CONTRIBUTING.md"
review="$repo_root/REVIEW.md"

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

[ -f "$catalog" ] || fail "catalog_file: missing offered-routes.json"
grep -q 'test/test-offered-routes.sh' "$wf" || fail "ci_wired: test.yml must run test-offered-routes.sh"
grep -q 'test/test-offered-routes.sh' "$pkg" || fail "npm_test: package.json test must run test-offered-routes.sh"
grep -q 'offered-routes.json' "$contrib" || fail "contributing: offered-routes.json missing"
grep -q 'frontend E2E' "$contrib" || fail "contributing: frontend E2E missing"
grep -q 'offered-routes.json' "$review" || fail "review_item: offered-routes.json missing"
grep -q 'frontend E2E' "$review" || fail "review_item: frontend E2E missing"

# pointer_forms: offered-routes.test.js self-checks each pointer form before it
# reads the catalog; these pins keep each case.
pointer_js="$repo_root/test/offered-routes.test.js"
for case in "['default branch', {" "['branch', {" "['pull request', {" "['branch and pull request', {" "['pull request without path', {" "['pull request as string', {"; do
  grep -Fq "$case" "$pointer_js" || fail "pointer_forms: self-check case missing: $case"
done
grep -Fq "return 'pointer sets both branch and pullRequest; name one of them';" "$pointer_js" || fail "pointer_forms: branch and pullRequest must exclude each other"
grep -Fq 'pullRequest' "$contrib" || fail "pointer_forms: CONTRIBUTING must describe the pullRequest pointer"
grep -Fq 'pullRequest' "$review" || fail "pointer_forms: REVIEW must describe the pullRequest pointer"

# The catalog is checked against the compiled allowlist (dist/).
cd "$repo_root"
if [ ! -d node_modules/typescript ]; then
  npm ci
fi
npm run build >/dev/null || fail "catalog_1to1: npm run build failed"
bash "$repo_root/test/run-test.sh" 'ok offered-routes.json' node "$repo_root/test/offered-routes.test.js" || fail "catalog_1to1"

# live_tests: the script reads offered-routes.json only. Here it judges DEV;
# Release source branch judges PRD (arm live_tests of
# test/test-release-source-branch.sh).
node --test "$repo_root/scripts/live-tests/check.test.js" || fail "live_tests: the tests of scripts/live-tests failed"
node "$repo_root/scripts/live-tests/check.js" || fail "live_tests: a row of offered-routes.json has no valid live test"
[ "$(grep -Fxc '## Live test before an endpoint moves here' "$contrib")" = "1" ] || fail "live_tests: CONTRIBUTING must have the section on the live test exactly once"
# A row with only a valid DEV time may enter develop, so it turns nothing red
# that the job test runs; only the release asks for PRD. Run every script of the
# job that judges a liveTest on a copy whose first row has such a live test.
dev_only=$(mktemp -d)
trap 'rm -rf "$dev_only"' EXIT
cp -R "$repo_root/.github" "$repo_root/scripts" "$repo_root/test" "$catalog" "$dev_only"
ln -s "$repo_root/dist" "$repo_root/node_modules" "$dev_only"
ROOT=$dev_only node -e '
  const fs = require("fs");
  const root = process.env.ROOT;
  const edit = (file, change) => {
    const text = fs.readFileSync(`${root}/${file}`, "utf8");
    fs.writeFileSync(`${root}/${file}`, change(text));
  };
  const { GAP_ROWS, rowName } = require(`${root}/scripts/live-tests/check.js`);
  const catalog = JSON.parse(fs.readFileSync(`${root}/offered-routes.json`, "utf8"));
  const [row] = catalog.routes;
  const gaps = GAP_ROWS.filter((name) => name !== rowName(row));
  const dev = `${new Date(Date.now() - 25 * 3600000).toISOString().slice(0, 19)}Z`;
  row.liveTest = { repo: "DFXswiss/app", path: "e2e-stack/specs/shared/a.spec.ts", test: "a", greenSince: { dev } };
  edit("offered-routes.json", () => JSON.stringify(catalog));
  edit("scripts/live-tests/check.js", (text) => text.replace(/^const GAP_ROWS = \[[^\]]*\];$/m, () => `const GAP_ROWS = ${JSON.stringify(gaps)};`));
  edit("test/offered-routes.test.js", (text) => text.replace(/^const GAP_COUNT = \d+;$/m, `const GAP_COUNT = ${gaps.length};`));
' || fail "live_tests: the copy with a DEV time only could not be written"
for command in 'node scripts/live-tests/check.js' 'node test/offered-routes.test.js' 'node --test scripts/heavy-runs/app-e2e.test.js' 'bash test/test-release-source-branch.sh'; do
  out=$(cd "$dev_only" && $command 2>&1) || fail "live_tests: a row with only a DEV time must not turn '${command}' red: $out"
done
if out=$(node "$dev_only/scripts/live-tests/check.js" --release); then fail "live_tests: a release must fail for a row with only a DEV time"; fi
grep -Fq 'greenSince.prd missing' <<<"$out" || fail "live_tests: the release must name the missing PRD time: $out"
for doc in "$review" "$repo_root/README.md" "$repo_root/docs/target.md" "$catalog"; do
  grep -Fq '#live-test-before-an-endpoint-moves-here' "$doc" || fail "live_tests: $(basename "$doc") must link to the section on the live test"
done
for heading in '## PR Completeness' '## Testing' '## Test and review protocol (A38)'; do
  section=$(HEADING=$heading awk '/^## / { on = ($0 == ENVIRON["HEADING"]) } on' "$contrib")
  grep -Fq '(#live-test-before-an-endpoint-moves-here)' <<<"$section" || fail "live_tests: the section '${heading}' of CONTRIBUTING must link to the section on the live test"
done

# response_times: the script reads the routes from src/ and never writes another
# path into the file (scripts/response-times/).
node --test "$repo_root/scripts/response-times/update.test.js" "$repo_root/scripts/response-times/routes.test.js" "$repo_root/scripts/response-times/touched.test.js" "$repo_root/scripts/response-times/check.test.js" "$repo_root/scripts/response-times/measure.test.js" "$repo_root/scripts/response-times/measuring.test.js" || fail "response_times: the tests of scripts/response-times failed"
# The CI job test compares what a pull request touches.
grep -qE '^ +node scripts/response-times/check\.js --base origin/develop$' "$wf" || fail "response_times: test.yml must run check.js --base"
# Exactly one row for every endpoint of the code, and no other row.
node "$repo_root/scripts/response-times/update.js" --check || fail "response_times: docs/response-times.csv does not have exactly one row per endpoint"

echo "ok offered-routes.json"
