#!/usr/bin/env bash
# Pin test, build, unit tests with the 100% coverage gate and the architecture
# check of the shared core package packages/core (@dfx.swiss/api-core).
# test/test-server.sh runs this suite as its arm core_package; it is no
# test/test-*.sh command of its own (CONTRIBUTING.md, Build & Test).
#
# Arms:
#   package manifest: name, version, peer, engines, files     core_manifest
#   test-server.sh runs it; build emits dist; workflow pack     core_build
#   unit tests with 100% coverage of packages/core/src         core_coverage
#   src and dist import only allowed packages, no env, names  core_architecture
#   the architecture check reports each kind of violation      architecture_self_check
#   publish workflow: trusted publishing, main, time limit     core_publish
#   first publish step refuses every ref except main           publish_branch
#   root coverage leaves packages/ to the core's own gate      coverage_scope
#   README documents the package, its limits and the setup     core_docs
set -euo pipefail

repo_root=$(cd "$(dirname "$0")/.." && pwd)
core="$repo_root/packages/core"
core_pkg="$core/package.json"
publish_wf="$repo_root/.github/workflows/core-publish.yaml"
manifest="$repo_root/.github/a38.json"

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

# core_manifest
[ -f "$core_pkg" ] || fail "core_manifest: missing packages/core/package.json"
manifest_check=$(node -e '
  const pkg = require(process.argv[1]);
  const problems = [];
  const expect = (ok, text) => { if (!ok) problems.push(text); };
  expect(pkg.name === "@dfx.swiss/api-core", "name must be @dfx.swiss/api-core");
  expect(/^\d+\.\d+\.\d+$/.test(pkg.version), "version must be x.y.z");
  expect(pkg.license === "MIT", "license must be MIT like the repository");
  expect(pkg.private !== true, "the package must not be private");
  expect(JSON.stringify(pkg.files) === JSON.stringify(["dist", "README.md"]), "files must be dist and README.md only");
  expect(pkg.main === "dist/index.js" && pkg.types === "dist/index.d.ts", "main and types must point to dist");
  expect(pkg.engines && pkg.engines.node === ">=24 <25", "engines.node must be >=24 <25");
  expect(JSON.stringify(pkg.peerDependencies) === JSON.stringify({ typeorm: "0.3.27" }), "the only peer dependency must be typeorm 0.3.27");
  expect(JSON.stringify(pkg.dependencies) === JSON.stringify({ "bignumber.js": "^9.3.1" }), "the only runtime dependency must be bignumber.js 9");
  expect(pkg.devDependencies && pkg.devDependencies.typeorm === "0.3.27", "the dev typeorm must equal the peer");
  for (const script of ["build", "test", "check:architecture"]) expect(pkg.scripts && pkg.scripts[script], "script " + script + " missing");
  expect(pkg.scripts && pkg.scripts["check:architecture"] === "node scripts/check-architecture.js src --built dist", "check:architecture must check src and the built dist");
  console.log(problems.join("; "));
' "$core_pkg")
[ -z "$manifest_check" ] || fail "core_manifest: ${manifest_check}"
[ -f "$core/package-lock.json" ] || fail "core_manifest: packages/core/package-lock.json missing"
grep -Fq '"version": "0.3.27"' "$core/package-lock.json" || fail "core_manifest: the lockfile must hold typeorm 0.3.27"

# core_publish
[ -f "$publish_wf" ] || fail "core_publish: missing .github/workflows/core-publish.yaml"
grep -Fxq '    branches: [main]' "$publish_wf" || fail "core_publish: must publish on push to main"
# No paths filter on any trigger (CONTRIBUTING.md, CI start rule item 4); the
# publish job skips a version that is already published.
if grep -Eq '^ +paths(-ignore)?:' "$publish_wf"; then
  fail "core_publish: no trigger may have a paths or paths-ignore filter"
fi
grep -Fxq '  workflow_dispatch:' "$publish_wf" || fail "core_publish: workflow_dispatch missing"
# job_block NAME: the lines of one job, from its key to the next job key.
job_block() {
  awk -v key="  $1:" '$0 == key { inside = 1; print; next } inside && /^  [^ ]/ { exit } inside { print }' "$publish_wf"
}
jobs=$(awk '/^jobs:$/ { inside = 1; next } inside && /^[^ ]/ { exit } inside && /^  [A-Za-z0-9_-]+:$/ { name = $0; sub(/:$/, "", name); sub(/^  /, "", name); print name }' "$publish_wf" | tr '\n' ' ')
[ "$jobs" = 'build publish ' ] || fail "core_publish: the workflow must have exactly the jobs build and publish, got: ${jobs}"
workflow_head=$(awk '/^jobs:$/ { exit } { print }' "$publish_wf")
grep -Fxq '  contents: read' <<<"$workflow_head" || fail "core_publish: workflow permissions must be contents read"
if grep -Fq 'id-token' <<<"$workflow_head"; then
  fail "core_publish: id-token must not be granted at workflow level, only to the publish job"
fi
build_job=$(job_block build)
publish_job=$(job_block publish)
for job in build publish; do
  block=$(job_block "$job")
  grep -Fxq '    runs-on: ubuntu-latest' <<<"$block" || fail "core_publish: job ${job} must run on ubuntu-latest"
  # build then publish: 4 + 4 minutes stays under ten.
  grep -Fxq '    timeout-minutes: 4' <<<"$block" || fail "core_publish: job ${job} must end within 4 minutes"
  # The Node pin of develop (Dockerfile, test.yml).
  grep -Fxq '          node-version: "24.24.0"' <<<"$block" || fail "core_publish: job ${job} must use node 24.24.0"
  node -e '
    const [file, job] = process.argv.slice(1);
    const excluded = require(file).exclusions.some((e) => e.workflow === ".github/workflows/core-publish.yaml" && e.job === job && e.reason);
    process.exitCode = excluded ? 0 : 1;
  ' "$manifest" "$job" || fail "core_publish: .github/a38.json must exclude the job ${job} of core-publish.yaml"
done
# build: no OIDC token and no environment; it tests and packs the package.
if grep -Eq 'id-token|environment:|registry-url|npm publish' <<<"$build_job"; then
  fail "core_publish: the build job must not get the OIDC token, the environment or publish"
fi
grep -Fxq '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1' <<<"$build_job" || fail "core_publish: the build job must check out with the pinned checkout action"
grep -Fxq '          persist-credentials: false' <<<"$build_job" || fail "core_publish: the build checkout must not persist credentials"
if grep -E '^[[:space:]-]*uses:' "$publish_wf" | grep -Ev 'uses: [^@[:space:]]+@[0-9a-f]{40} # v[0-9.]+$'; then
  fail "core_publish: every action must be pinned to a full commit SHA with its tag as comment"
fi
pack_step='npm pack --pack-destination ../../core-package'
for step in 'npm ci --no-audit --no-fund' 'npm run build' 'npm test' 'npm run check:architecture' "$pack_step"; do
  grep -Fxq "      - run: ${step}" <<<"$build_job" || fail "core_publish: build step ${step} missing"
  step_next=$(grep -Fx -A1 -- "      - run: ${step}" <<<"$build_job")
  grep -Fxq '        working-directory: packages/core' <<<"$step_next" || fail "core_publish: build step ${step} must run in packages/core"
done
# npm pack does not create its destination: the step right before the pack
# creates core-package at the repository root (no working-directory).
mkdir_step='mkdir -p core-package'
next_step=$(grep -Fx -A1 -- "      - run: ${mkdir_step}" <<<"$build_job" | tail -n 1) || next_step=''
[ "$next_step" = "      - run: ${pack_step}" ] || fail "core_publish: the step right before the pack must be ${mkdir_step} at the repository root"
grep -Fxq '      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2' <<<"$build_job" || fail "core_publish: the build job must upload the tarball"
grep -Fxq '          path: core-package/*.tgz' <<<"$build_job" || fail "core_publish: the artifact must be the packed tarball"
grep -Fxq '          if-no-files-found: error' <<<"$build_job" || fail "core_publish: a missing tarball must fail the build"
# publish: needs build, environment, id-token, publishes the built tarball.
grep -Fxq '    needs: build' <<<"$publish_job" || fail "core_publish: publish must need build"
grep -Fxq '    environment: npm-publish' <<<"$publish_job" || fail "core_publish: environment npm-publish missing"
grep -Fxq '      id-token: write' <<<"$publish_job" || fail "core_publish: id-token write missing on the publish job (trusted publishing)"
grep -Fxq '      contents: read' <<<"$publish_job" || fail "core_publish: publish job permissions must be contents read"
grep -Fxq '          registry-url: https://registry.npmjs.org' <<<"$publish_job" || fail "core_publish: registry-url missing"
# Trusted publishing needs npm 11.5.1 or newer: the publish job checks the npm
# of the pinned Node and installs no other npm.
if grep -Eq 'npm (install|i|add) (-g|--global)|npm@' "$publish_wf"; then
  fail "core_publish: the publish job must use the npm of the pinned Node, not install one"
fi
npm_check=$(awk '/^      - name: Check npm version$/ { inside = 1; next } inside && /^      - / { exit } inside { print }' "$publish_wf")
grep -Fxq '        run: |' <<<"$npm_check" || fail "core_publish: the npm version check must be a run step"
npm_check_index=$(printf '%s\n' "$publish_job" | grep -Fxn '      - name: Check npm version' | cut -d: -f1)
publish_index=$(printf '%s\n' "$publish_job" | grep -Fxn '      - name: Publish when the version is new' | cut -d: -f1)
[ -n "$npm_check_index" ] && [ -n "$publish_index" ] && [ "$npm_check_index" -lt "$publish_index" ] ||
  fail "core_publish: the publish job must check the npm version before it publishes"
# Run the check with a stub npm: it must refuse below 11.5.1 and pass from it.
npm_stub=$(mktemp -d)
printf '%s\n' "$npm_check" | sed -n '/^        run: |$/,$p' | tail -n +2 | sed 's/^          //' >"$npm_stub/check.sh"
printf '%s\n' '#!/usr/bin/env bash' 'echo "$NPM_STUB_VERSION"' >"$npm_stub/npm"
chmod +x "$npm_stub/npm"
for version in 10.9.4 11.4.2 11.5.0; do
  if NPM_STUB_VERSION=$version PATH="$npm_stub:$PATH" bash "$npm_stub/check.sh" >/dev/null 2>&1; then
    rm -rf "$npm_stub"
    fail "core_publish: the npm version check must refuse npm ${version}"
  fi
done
for version in 11.5.1 11.5.10 11.12.0 12.0.0; do
  if ! NPM_STUB_VERSION=$version PATH="$npm_stub:$PATH" bash "$npm_stub/check.sh" >/dev/null 2>&1; then
    rm -rf "$npm_stub"
    fail "core_publish: the npm version check must pass npm ${version}"
  fi
done
rm -rf "$npm_stub"
if grep -Eq 'actions/checkout|npm ci|npm install [^-]|npm run' <<<"$publish_job"; then
  fail "core_publish: the publish job must not check out or run the package's code and dependencies"
fi
grep -Fxq '      - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2' <<<"$publish_job" || fail "core_publish: the publish job must download the built tarball"
grep -Fxq '          name: core-package' <<<"$publish_job" || fail "core_publish: the publish job must download the core-package artifact"
grep -Fq 'npm view "${name}@${version}" version' <<<"$publish_job" || fail "core_publish: must skip a version that is already published"
grep -Fxq '          npm publish "${tarball}" --access public --provenance' <<<"$publish_job" || fail "core_publish: publish command missing"
# Run the publish step with a stub npm on a small tarball: npm must get the
# tarball as a ./ path, because it reads "a/b" as the GitHub repository a/b.
publish_stub=$(mktemp -d)
mkdir -p "$publish_stub/bin" "$publish_stub/package" "$publish_stub/run/core-package"
printf '%s\n' '{"name":"@dfx.swiss/api-core","version":"9.9.9"}' >"$publish_stub/package/package.json"
tar -czf "$publish_stub/run/core-package/dfx.swiss-api-core-9.9.9.tgz" -C "$publish_stub" package
awk '/^      - name: Publish when the version is new$/ { inside = 1; next } inside && /^      - / { exit } inside { print }' "$publish_wf" |
  sed -n '/^        run: |$/,$p' | tail -n +2 | sed 's/^          //' >"$publish_stub/publish.sh"
# The stub knows no published version and records what it is told to publish.
printf '%s\n' '#!/usr/bin/env bash' '[ "$1" = publish ] || exit 1' 'printf "%s\n" "$*" >>"$NPM_STUB_LOG"' >"$publish_stub/bin/npm"
chmod +x "$publish_stub/bin/npm"
if ! (cd "$publish_stub/run" && NPM_STUB_LOG="$publish_stub/log" PATH="$publish_stub/bin:$PATH" bash "$publish_stub/publish.sh" >/dev/null); then
  rm -rf "$publish_stub"
  fail "core_publish: the publish step must publish a version that is new"
fi
published=$(cat "$publish_stub/log")
rm -rf "$publish_stub"
[ "$published" = 'publish ./core-package/dfx.swiss-api-core-9.9.9.tgz --access public --provenance' ] ||
  fail "core_publish: npm must publish the tarball as a ./ path, got: ${published}"

# publish_branch: like the image workflows, the first step of the publish job
# refuses every ref except main, before any publish.
first_step=$(printf '%s\n' "$publish_job" | awk '/^    steps:$/ { inside = 1; next } inside && /^      - / { print; exit }')
[ "$first_step" = '      - name: Check publish branch' ] || fail "publish_branch: the first step must be Check publish branch, got: ${first_step}"
guard_block=$(awk '/^      - name: Check publish branch$/ { inside = 1; print; next } inside && /^      - / { exit } inside { print }' "$publish_wf")
grep -Fxq '          REF: ${{ github.ref }}' <<<"$guard_block" || fail "publish_branch: the guard must read REF from github.ref"
grep -Fq 'if [ "${REF}" != "refs/heads/main" ]; then' <<<"$guard_block" || fail "publish_branch: the guard must refuse refs other than main"
grep -Fq 'echo "::error::The core package publishes only from refs/heads/main"' <<<"$guard_block" || fail "publish_branch: refusal message missing"
grep -Fxq '            exit 1' <<<"$guard_block" || fail "publish_branch: the guard must exit 1"
if printf '%s\n' "$guard_block" | grep -E '^ +(if|continue-on-error|working-directory):'; then
  fail "publish_branch: the guard step must not be skipped, ignored or depend on the checkout"
fi
grep -Fq '`npm-publish`: deployment branch `main`' "$repo_root/README.md" || fail "publish_branch: README Release environments must list npm-publish with branch main"
if grep -Eiq 'secrets\.|NODE_AUTH_TOKEN|NPM_TOKEN' "$publish_wf"; then
  fail "core_publish: trusted publishing reads no token secret"
fi
if grep -E '^[[:space:]]+(if|continue-on-error):' "$publish_wf"; then
  fail "core_publish: a skipped or ignored step would publish unchecked code"
fi

# coverage_scope
grep -Fq '"packages/**"' "$repo_root/.c8rc.json" || fail "coverage_scope: root .c8rc.json must leave packages/ to the core gate"
grep -Fq -- "--exclude='packages/**'" "$repo_root/CONTRIBUTING.md" || fail "coverage_scope: CONTRIBUTING exclude list must name packages/**"
grep -Fq 'packages/core has its own 100% gate' "$repo_root/CONTRIBUTING.md" || fail "coverage_scope: CONTRIBUTING must say why packages/ is excluded"
grep -Fq '"lines": 100' "$core/.c8rc.json" || fail "coverage_scope: core lines 100 missing"
grep -Fq '"functions": 100' "$core/.c8rc.json" || fail "coverage_scope: core functions 100 missing"
grep -Fq '"branches": 100' "$core/.c8rc.json" || fail "coverage_scope: core branches 100 missing"
grep -Fq '"statements": 100' "$core/.c8rc.json" || fail "coverage_scope: core statements 100 missing"
grep -Fq '"all": true' "$core/.c8rc.json" || fail "coverage_scope: core all missing"
grep -Fq '"check-coverage": true' "$core/.c8rc.json" || fail "coverage_scope: core check-coverage missing"

# core_docs
core_readme="$core/README.md"
[ -f "$core_readme" ] || fail "core_docs: packages/core/README.md missing"
grep -Fq '"name": "@dfx.swiss/api-core"' "$core/package-lock.json" || fail "core_manifest: the lockfile must name @dfx.swiss/api-core"
if grep -rFq '@dfx.swiss/core' "$core/README.md" "$repo_root/README.md" "$repo_root/CONTRIBUTING.md" "$publish_wf" "$core_pkg" "$core/package-lock.json"; then
  fail "core_docs: the npm name @dfx.swiss/core belongs to another package; use @dfx.swiss/api-core"
fi
for text in '@dfx.swiss/api-core' 'Blockchain values outside the enum' '## What never goes into this package' '## Versioning' '## One-time setup' 'core-publish.yaml' 'npm-publish' 'DFXswiss/front-api' 'reflect-metadata'; do
  grep -Fq "$text" "$core_readme" || fail "core_docs: packages/core/README.md must name ${text}"
done
grep -Fq '## Shared core package' "$repo_root/README.md" || fail "core_docs: README must describe the core package"
grep -Fq 'packages/core/README.md' "$repo_root/README.md" || fail "core_docs: README must point to packages/core/README.md"
# A mapper is not a whole route, and the upstream backend does not consume the package yet.
if grep -Eiq 'same bytes|byte for byte|byte-for-byte|answer (those|these|the) routes with the same' "$repo_root/README.md"; then
  fail "core_docs: README must not claim the routes answer with the same bytes"
fi
if grep -Eiq '(consume|consumes|use|uses) the same package' "$repo_root/README.md"; then
  fail "core_docs: README must not say the processes consume the package already"
fi
for text in "The mappers reproduce the JSON of the upstream backend's mappers." 'A mapper is not a whole route' 'This process uses its country and language entities and mappers for the database routes (see Database routes); the upstream backend is planned to consume it.'; do
  grep -Fq "$text" "$repo_root/README.md" || fail "core_docs: README must say: ${text}"
done
grep -Fq 'A mapper is not a whole route.' "$core_readme" || fail "core_docs: packages/core/README.md must say a mapper is not a whole route"
# The architecture check judges names and single string literals; a string
# assembled from parts or a regular expression literal is left to code review.
# Each text is read with its line breaks joined (the check's header without //).
core_readme_text=$(tr '\n' ' ' <"$core_readme" | tr -s ' ')
check_header_text=$(sed -n 's|^// \{0,1\}||p' "$core/scripts/check-architecture.js" | tr '\n' ' ' | tr -s ' ')
root_readme_text=$(tr '\n' ' ' <"$repo_root/README.md" | tr -s ' ')
for doc in core_readme_text check_header_text root_readme_text; do
  if grep -Eiq 'concatenation[^.]*cannot hide|cannot hide what a rule looks for' <<<"${!doc}"; then
    fail "core_docs: ${doc} must not claim that string concatenation cannot hide what a rule looks for"
  fi
done
# The limitation is stated in the same words in all three places.
# shellcheck disable=SC2016
limitation='Spacing, comments and escapes cannot hide a name written as an identifier or as a single string literal. A name assembled from parts (`+`, `join`, template parts) is not seen by the rules that compare string values, so the internal-name and forbidden-word rules miss it; code review covers that. A regular-expression literal is read only as raw text, so an escaped name in it is not decoded and gets through those two rules as well. A computed module name and a computed property key are refused, and the global object and `process` cannot be named directly. An assembled name passed as an argument to a runtime function (for example `__lookupGetter__` or `Object.defineProperty`) is not seen and can reach them; the check is a static guard, not a sandbox, and code review covers that.'
for doc in core_readme_text check_header_text root_readme_text; do
  grep -Fq "$limitation" <<<"${!doc}" || fail "core_docs: ${doc} must state the limitation of the architecture check: ${limitation}"
  if grep -Fq 'An assembled name cannot be used to load a module' <<<"${!doc}"; then
    fail "core_docs: ${doc} must not promise that an assembled name cannot reach a module, the global object or the environment"
  fi
done

# core_build: test/test-server.sh runs this suite as its arm core_package, so
# the test job and npm test run it.
grep -Fq 'bash "$repo_root/test/core-suite.sh" || fail "core_package:' "$repo_root/test/test-server.sh" || fail "core_build: test/test-server.sh must run test/core-suite.sh as arm core_package"
grep -Fq '`core_package`' "$repo_root/CONTRIBUTING.md" || fail "core_build: CONTRIBUTING must say that test/test-server.sh runs the core suite"

cd "$core"
# --prefix: install the package on its own lockfile into packages/core/node_modules;
# without it npm treats packages/core as a workspace of the root and replaces
# the root node_modules with the dependencies of this one workspace, and the
# scripts after test/test-server.sh could no longer build.
npm ci --prefix "$core" --no-audit --no-fund || fail "core_build: npm ci failed"
npm run build || fail "core_build: build failed"
[ -f dist/index.js ] || fail "core_build: dist/index.js missing"
[ -f dist/index.d.ts ] || fail "core_build: dist/index.d.ts missing"
packed=$(npm pack --dry-run --json 2>/dev/null | node -e 'let s="";process.stdin.on("data",(d)=>s+=d).on("end",()=>{console.log(JSON.parse(s)[0].files.map((f)=>f.path).join("\n"))})')
if printf '%s\n' "$packed" | grep -Ev '^(dist/.*|README\.md|package\.json|LICENSE)$'; then
  fail "core_build: the package must contain only dist, README.md and package.json"
fi
# The pack of the publish workflow, run as its build job runs it: mkdir at the
# repository root, then the pack in packages/core into a missing directory.
pack_dir="$repo_root/core-package"
[ ! -e "$pack_dir" ] || fail "core_build: core-package must not exist before the pack check; remove it"
trap 'rm -rf "$pack_dir"' EXIT
(cd "$repo_root" && bash -c "$mkdir_step") || fail "core_build: ${mkdir_step} failed"
(cd "$core" && bash -c "$pack_step" >/dev/null) || fail "core_build: ${pack_step} failed"
shopt -s nullglob
tarballs=("$pack_dir"/*.tgz)
shopt -u nullglob
[ "${#tarballs[@]}" -eq 1 ] || fail "core_build: the pack must leave exactly one tarball in core-package, found ${#tarballs[@]}"
[ "$(find "$pack_dir" -mindepth 1 | wc -l)" -eq 1 ] || fail "core_build: core-package must hold only the tarball"
tar_files=$(tar -tzf "${tarballs[0]}") || fail "core_build: the tarball cannot be read"
if printf '%s\n' "$tar_files" | grep -Ev '^package/(dist/.+|README\.md|package\.json)$'; then
  fail "core_build: the tarball must contain only dist/**, README.md and package.json"
fi
for file in package/README.md package/package.json package/dist/index.js package/dist/index.d.ts; do
  grep -Fxq "$file" <<<"$tar_files" || fail "core_build: the tarball must contain ${file#package/}"
done
rm -rf "$pack_dir"
trap - EXIT

# core_coverage
npm test || fail "core_coverage: unit tests or the 100% coverage gate failed"

# core_architecture
npm run check:architecture || fail "core_architecture: packages/core/src breaks the architecture rules"
allowlist_check=$(node -e '
  const denylist = require(process.argv[1]);
  const problems = [];
  if (JSON.stringify(denylist.allowedPackages) !== JSON.stringify(["typeorm", "bignumber.js"])) problems.push("allowedPackages must be typeorm and bignumber.js");
  const words = denylist.allowedWords.map((entry) => entry.file + ":" + entry.word);
  if (JSON.stringify(words) !== JSON.stringify(["src/entity/realunit.enum.ts:sanction"])) problems.push("allowedWords must lift only sanction in src/entity/realunit.enum.ts");
  if (!denylist.allowedWords.every((entry) => entry.reason)) problems.push("every allowedWords entry needs a reason");
  console.log(problems.join("; "));
' "$core/architecture/denylist.json")
[ -z "$allowlist_check" ] || fail "core_architecture: ${allowlist_check}"
# The file with the lifted word holds enums only, so it can carry no rule.
if grep -Ev '^(export enum [A-Za-z]+ \{|  [A-Z_0-9]+ = '"'"'[A-Za-z0-9]+'"'"',|\}|)$' src/entity/realunit.enum.ts; then
  fail "core_architecture: src/entity/realunit.enum.ts must hold enum members only"
fi
# The TIN requirement of the country columns: enum members only, exported from
# the package root (the backend's CHECK constraints stay in the backend).
if grep -Ev '^(export enum [A-Za-z]+ \{|  [A-Z_0-9]+ = '"'"'[A-Za-z0-9]+'"'"',|\}|)$' src/entity/tax-tin.enum.ts; then
  fail "core_architecture: src/entity/tax-tin.enum.ts must hold enum members only"
fi
grep -Fxq "export * from './entity/tax-tin.enum';" src/index.ts || fail "core_architecture: src/index.ts must export TaxTinRequirement"
if grep -Eq '@Check|Check\(' src/entity/country.base.ts; then
  fail "core_architecture: CountryBase declares no CHECK constraint; the backend owns its constraints"
fi
fixtures=$(mktemp -d)
trap 'rm -rf "$fixtures"' EXIT
# The published README describes the forbidden areas and shows imports, so
# only the internal names apply to it.
mkdir -p "$fixtures/readme"
cp README.md "$fixtures/readme/README.md"
readme_check=$(node scripts/check-architecture.js "$fixtures/readme" 2>&1 || true)
if printf '%s\n' "$readme_check" | grep -E 'FAIL internal_name:'; then
  fail "core_architecture: packages/core/README.md names an internal system"
fi

# architecture_self_check: each fixture must fail with its arm.
# expect_violation and expect_built_violation write their fixture and queue the
# case; run_violation_cases (after the last case) runs the checks in parallel,
# one node process per case as before, and judges every case in queue order.
# Run one after another, the ~140 node starts took most of this suite's time.
violation_cases=()
expect_violation() {
  local name=$1 arm=$2 content=$3
  mkdir -p "$fixtures/$name"
  printf '%s\n' "$content" >"$fixtures/$name/file.ts"
  violation_cases+=("${name}|FAIL ${arm}:|${arm}|$fixtures/$name")
}
run_violation_cases() {
  local i entry name want arm args out code jobs
  jobs=$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 2)
  mkdir -p "$fixtures/.cases"
  for i in "${!violation_cases[@]}"; do
    IFS='|' read -r name want arm args <<<"${violation_cases[$i]}"
    printf '%s\n' "$args" >"$fixtures/.cases/$i.args"
  done
  # Each case: the check with its arguments, its output and its exit code.
  # shellcheck disable=SC2016
  seq 0 $((${#violation_cases[@]} - 1)) | xargs -P "$jobs" -I{} bash -c \
    'read -ra args <"$1/{}.args"; code=0; node scripts/check-architecture.js "${args[@]}" >"$1/{}.out" 2>&1 || code=$?; echo "$code" >"$1/{}.code"' \
    _ "$fixtures/.cases"
  for i in "${!violation_cases[@]}"; do
    IFS='|' read -r name want arm args <<<"${violation_cases[$i]}"
    out=$(cat "$fixtures/.cases/$i.out")
    code=$(cat "$fixtures/.cases/$i.code")
    [ "$code" != 0 ] || fail "architecture_self_check: ${name} must fail, got: ${out}"
    grep -Fq "$want" <<<"$out" || fail "architecture_self_check: ${name} must be reported as ${arm}, got: ${out}"
  done
  rm -rf "$fixtures/.cases"
}
expect_violation nest import "import { Injectable } from '@nestjs/common';"
expect_violation node-builtin import "import fs from 'node:fs';"
expect_violation require import "const x = require('axios');"
expect_violation dynamic import "const name = 'x'; void import(name);"
expect_violation reexport import "export * from 'class-validator';"
# Imports without spaces or with comments between the parts, which tsc still
# compiles to require("node:fs").
expect_violation import-no-space import "import{readFileSync}from'node:fs';"
expect_violation export-no-space import 'export{readFileSync}from"node:fs";'
expect_violation namespace-no-space import 'import * as fs from"node:fs";'
expect_violation import-comments import "import/**/fs/**/from/**/'node:fs';"
expect_violation import-equals import "import fs = require('node:fs');"
expect_violation import-type import "export type Stats = import('node:fs').Stats;"
# The fixtures below hold literal template literals, not shell expansions.
# shellcheck disable=SC2016
{
  expect_violation template-require import 'const fs = require(`node:${'"'"'fs'"'"'}`);'
  expect_violation template-import import 'export * from `${name}`;'
  expect_violation require-alias dynamic_code "const r = require; r('node:fs');"
  expect_violation global-process dynamic_code "export const env = (globalThis as any)['pro' + 'cess'].env;"
  expect_violation global-node dynamic_code "export const env = (global as any).process;"
  expect_violation eval dynamic_code "export const value = eval('1 + 1');"
  expect_violation new-function dynamic_code "export const value = new Function('return 1')();"
  expect_violation module-require dynamic_code "export const load = module.require;"
  expect_violation arrow-constructor dynamic_code "export const env = (() => 0).constructor('return glob' + 'alThis.pro' + 'cess.env')();"
  expect_violation array-constructor dynamic_code "export const one = [].constructor.constructor('return 1')();"
  expect_violation index-constructor dynamic_code "export const one = ({})['constructor'];"
  # Paths the syntax tree closes: computed keys, Reflect, escapes, destructuring.
  expect_violation computed-constructor dynamic_code "const k = 'constr' + 'uctor'; export const env = ([] as any)[k][k]('return pro' + 'cess')().env;"
  # A name assembled from parts is no string value the rules see, but reading
  # with it needs a computed key, which fails.
  expect_violation concat-constructor dynamic_code "declare const a: any; export const c = a['constr' + 'uctor'];"
  expect_violation join-constructor dynamic_code "declare const a: any; export const c = a[['constr', 'uctor'].join('')];"
  expect_violation template-part-constructor dynamic_code "declare const a: any; export const c = a[\`constr\${'uctor'}\`];"
  expect_violation concat-process dynamic_code "declare const o: any; export const env = o['proc' + 'ess'].env;"
  expect_violation reflect-constructor dynamic_code "export const env = Reflect.get(Reflect.get([], 'constructor'), 'constructor')('return pro' + 'cess')().env;"
  expect_violation computed-index dynamic_code "const key = 'a'; export const value = ({ a: 1 } as any)[key];"
  expect_violation computed-destructuring dynamic_code "const k = 'a'; const { [k]: v } = {} as any; export const value = v;"
  expect_violation computed-assignment-pattern dynamic_code "let f: unknown; const k = 'a'; ({ [k]: f } = {} as any); export const value = f;"
  expect_violation destructured-constructor dynamic_code "const { constructor: F } = [] as any; export const f = F;"
  expect_violation proxy dynamic_code "export const p = new Proxy({}, {});"
  expect_violation escaped-global dynamic_code "export const env = (glob\\u0061lThis as any).env;"
  expect_violation escaped-constructor dynamic_code "export const c = ({} as any)['constr\\u0075ctor'];"
  expect_violation with-statement dynamic_code "declare const o: any; with (o) { void 0; }"
  # Each name of DYNAMIC_CODE_NAMES, each place a destructuring assignment
  # reads a computed key, and each syntax rule has a case of its own.
  for name in require module eval Function globalThis global Reflect Proxy constructor __proto__ getPrototypeOf setPrototypeOf \
    getOwnPropertyDescriptor getOwnPropertyDescriptors arguments caller callee prepareStackTrace captureStackTrace; do
    expect_violation "name-$name" dynamic_code "declare const o: any; export const v = o.$name;"
  done
  for name in process __dirname __filename; do
    expect_violation "name-$name" environment "declare const o: any; export const v = o.$name;"
  done
  expect_violation for-of-pattern dynamic_code "let f: unknown; const k = 'a'; for ({ [k]: f } of [{}] as any[]) void f; export const value = f;"
  expect_violation for-in-pattern dynamic_code "let f: unknown; const k = 'a'; for ({ [k]: f } in {} as any) void f; export const value = f;"
  expect_violation spread-pattern dynamic_code "let f: unknown; const k = 'a'; ({ ...{ [k]: f } } = {} as any); export const value = f;"
  expect_violation spread-element-pattern dynamic_code "let f: unknown; const k = 'a'; [...{ [k]: f }] = [] as any[]; export const value = f;"
  expect_violation array-pattern dynamic_code "let f: unknown; const k = 'a'; [{ [k]: f }] = [{}] as any[]; export const value = f;"
  expect_violation nested-pattern dynamic_code "let f: unknown; const k = 'a'; ({ a: { [k]: f } } = {} as any); export const value = f;"
  expect_violation parenthesized-pattern dynamic_code "let f: unknown; const k = 'a'; [({ [k]: f })] = [{}] as any[]; export const value = f;"
  # A default value inside a destructuring target is judged as part of it.
  expect_violation default-in-pattern dynamic_code "let a: unknown; let f: unknown; const k = 'a'; ({ a = { [k]: f } } = {} as any); export const value = [a, f];"
  expect_violation computed-call dynamic_code "declare const f: any; export const o = { [f()]: 1 };"
  expect_violation computed-call-member dynamic_code "declare const f: any; export const o = { [f().a]: 1 };"
  expect_violation computed-private-member dynamic_code "export class A { static #p = 'k'; static o = { [A.#p]: 1 }; }"
  expect_violation template-process environment 'export const name = `process`;'
  expect_violation import-meta dynamic_code "export const url = import.meta.url;"
  expect_violation new-target dynamic_code "export function F(): unknown { return new.target; }"
  expect_violation escaped-private dynamic_code "export class A { #\\u0061 = 1; }"
  # A .ts file is no JSX: <any>process is a type assertion of process.
  expect_violation type-assertion environment "export const v = <any>process;"
  expect_violation import-two-arguments import "void import('typeorm', {});"
  expect_violation import-type-computed import "type X = 'typeorm'; export type T = import(X);"
  expect_violation import-backslash import "import { x } from './a\\\\b'; void x;"
}
expect_violation reference-lib import '/// <reference lib="dom" />'
expect_violation env environment "export const url = process.env.BACKEND_URL;"
expect_violation env-index environment "export const url = process['env'];"
expect_violation escaped-process environment "export const env = pro\\u0063ess.env;"
expect_violation escaped-process-string environment "export const name = '\\x70rocess';"
expect_violation dirname environment "export const dir = __dirname;"
expect_violation leave-root import "import * as cp from '../../x'; void cp;"
expect_violation leave-root-export import "export * from '../../../child_process_shim';"
expect_violation reference-path import '/// <reference path="../../x.ts" />'
expect_violation reference-absolute import '/// <reference path="/tmp/x.d.ts" />'
expect_violation reference-drive import '/// <reference path="C:/x.d.ts" />'
expect_violation reference-types import '/// <reference types="node" />'
expect_violation escaped-internal-name internal_name "export const host = '10\\x2e1.2.3';"
expect_violation private-10 internal_name "export const host = '10.1.2.3';"
expect_violation private-172 internal_name "export const host = '172.20.0.5';"
expect_violation private-192 internal_name "export const host = '192.168.1.10';"
expect_violation internal-domain internal_name "export const host = 'db.internal';"
expect_violation secret-store internal_name "// read it from the Vault"
expect_violation env-host internal_name "export const host = 'dev-service.example';"
expect_violation credential internal_name "const password = 'x';"
expect_violation aml forbidden_word "export const amlRule = 1;"
expect_violation sanction forbidden_word "export class SanctionList {}"
expect_violation scorechain forbidden_word "export const SCORECHAIN_URL = '';"
expect_violation ikna forbidden_word "export const iknaCheck = true;"
expect_violation liquidity forbidden_word "export function getLiquidity() {}"
expect_violation payout forbidden_word "export const payoutOrder = 1;"
expect_violation risk forbidden_word "export const riskLevel = 1;"
# A regular-expression literal is read as raw text: a plain word in it fails.
expect_violation regex-word forbidden_word "export const r = /payout/;"
# An assembled module name is a computed module name.
expect_violation import-concat import "void import('node:' + 'fs');"
# A forbidden word matches at the start of an identifier part (prefix), and an
# acronym run splits before its last capital (getHTTPAmlFlag -> get HTTP Aml Flag).
expect_violation prefix-sanctioned forbidden_word "export const sanctioned = 1;"
expect_violation prefix-payouts forbidden_word "export const payouts = 2;"
expect_violation acronym-run forbidden_word "export const getHTTPAmlFlag = 3;"
mkdir -p "$fixtures/clean"
printf '%s\n' "import { Column } from 'typeorm';" "import { BigNumber } from 'bignumber.js';" "import { x } from './x';" "void BigNumber;" "export const iban = x; export const ibanAllowed = Column;" "export const literal = { ['a']: 1, [2]: 2 };" >"$fixtures/clean/file.ts"
# Computed keys that write or declare a member, literal keys, an object
# literal on the right of = or in an expression, a namespace alias, an export
# list and a tagged template whose escape has no decoded text all pass.
# shellcheck disable=SC2016
printf '%s\n' "const k = 'a';" "let o: unknown;" "o = { [k]: 1 };" "export const both = { [k]: 1 } || o;" \
  "for (const v of [{ [k]: 1 }]) void v;" "for (const v in { [k]: 1 }) void v;" "export const read = literal['a'] + literal[2];" \
  "const { ['a']: first, [2]: second } = literal;" "export const nested = { a: { b: { [k]: 1 } } };" \
  "let c: unknown; [class { [k]() {} }] = [c];" "declare const t: any; export const raw = t\`\\unicode\`;" \
  "namespace N { export const a = first + second; }" "import A = N.a;" "export { A };" "import { literal } from './file';" "export type Row = import('typeorm').ObjectLiteral;" >"$fixtures/clean/patterns.ts"
node scripts/check-architecture.js "$fixtures/clean" >/dev/null || fail "architecture_self_check: a clean file must pass"
# expect_output NAME CODE TEXT ARGS...: the check of ARGS exits with CODE and
# prints exactly TEXT, with the fixtures directory written as @.
expect_output() {
  local name=$1 want_code=$2 want=$3 out code=0
  shift 3
  out=$(node scripts/check-architecture.js "$@" 2>&1) || code=$?
  out=${out//"$fixtures"/@}
  [ "$code" -eq "$want_code" ] && [ "$out" = "$want" ] ||
    fail "architecture_self_check: ${name} must exit ${want_code} with: ${want}; got ${code}: ${out}"
}
expect_output clean 0 'ok architecture: 2 files' "$fixtures/clean"
expect_output usage 2 'usage: check-architecture.js <dir> [<dir> ...] [--built <dir> [<dir> ...]]'
expect_output usage-built 2 'usage: check-architecture.js <dir> [<dir> ...] [--built <dir> [<dir> ...]]' "$fixtures/clean" --built
expect_output reference-absolute 1 "FAIL import: @/reference-absolute/file.ts:1 references '/tmp/x.d.ts', an absolute path" "$fixtures/reference-absolute"
expect_output reference-drive 1 "FAIL import: @/reference-drive/file.ts:1 references 'C:/x.d.ts', an absolute path" "$fixtures/reference-drive"
expect_output import-concat 1 "FAIL import: @/import-concat/file.ts:1 imports a computed module name" "$fixtures/import-concat"
# The documented limitation: an escaped name in a regular-expression literal is
# not decoded, so it gets through the forbidden-word rule.
mkdir -p "$fixtures/regex-escaped"
printf '%s\n' 'export const r = /pay\x6fut/;' >"$fixtures/regex-escaped/file.ts"
expect_output regex-escaped 0 'ok architecture: 1 files' "$fixtures/regex-escaped"
# Line numbers of the text rules and of the decoded strings; a string without
# an escape is judged once, by the text rules.
mkdir -p "$fixtures/lines"
printf '%s\n' "export const a = 1;" "export const host = 'db\\x2einternal';" "export const word = '\\x61mlRule';" "export const plain = 'amlRule';" "// vault" >"$fixtures/lines/file.ts"
expect_output lines 1 "FAIL internal_name: @/lines/file.ts:2 internal domain suffix
FAIL forbidden_word: @/lines/file.ts:3 names 'aml' (amlRule)
FAIL internal_name: @/lines/file.ts:5 secret store name
FAIL forbidden_word: @/lines/file.ts:4 names 'aml' (amlRule)" "$fixtures/lines"
# The parser follows the file extension: JSX text is no code in .js, .cjs,
# .mjs, .jsx and .tsx files.
mkdir -p "$fixtures/kinds"
for kind in js cjs mjs jsx tsx; do
  printf '%s\n' "export const v = <b>process</b>;" >"$fixtures/kinds/file.$kind"
done
expect_output kinds 0 'ok architecture: 5 files' "$fixtures/kinds"
# A symbolic link counts as an import, also in the build.
mkdir -p "$fixtures/link" "$fixtures/built-link"
ln -s ../clean/file.ts "$fixtures/link/file.ts"
ln -s ../clean "$fixtures/built-link/dir"
expect_output link 1 'FAIL import: @/link/file.ts:1 is a symbolic link' "$fixtures/link"
expect_output built-link 1 'FAIL import: @/built-link/dir:1 is a symbolic link' "$fixtures/clean" --built "$fixtures/built-link"
# '.' and '..' are relative: '..' from a subdirectory stays inside, '../..' leaves.
mkdir -p "$fixtures/clean-parent/sub" "$fixtures/leave-parent/sub"
printf '%s\n' "export const a = 1;" >"$fixtures/clean-parent/index.ts"
printf '%s\n' "export const b = 2;" >"$fixtures/leave-parent/index.ts"
printf '%s\n' "import { a } from '..';" "import { c } from '.';" "import { a as d } from '../index';" "export const b = a + c + d;" >"$fixtures/clean-parent/sub/file.ts"
printf '%s\n' "export const c = 3;" >"$fixtures/clean-parent/sub/index.ts"
printf '%s\n' "import { x } from '../..';" "export const b = x;" >"$fixtures/leave-parent/sub/file.ts"
clean_parent=$(node scripts/check-architecture.js "$fixtures/clean-parent" 2>&1) ||
  fail "architecture_self_check: sub/file.ts importing '..' must pass, got: ${clean_parent}"
if leave_parent=$(node scripts/check-architecture.js "$fixtures/leave-parent" 2>&1); then
  fail "architecture_self_check: sub/file.ts importing '../..' must fail, got: ${leave_parent}"
fi
grep -Fq "FAIL import:" <<<"$leave_parent" ||
  fail "architecture_self_check: sub/file.ts importing '../..' must be reported as import, got: ${leave_parent}"
mkdir -p "$fixtures/empty"
expect_output empty 1 'FAIL: no files to check' "$fixtures/empty"
# The built output (--built): every require of a dist *.js file must name an
# allowed package or a relative path inside dist, require must not appear
# otherwise, and the syntax tree rules apply; only the exact tsc helpers pass.
expect_built_violation() {
  local name=$1 arm=$2 content=$3
  mkdir -p "$fixtures/built-$name"
  printf '%s\n' "$content" >"$fixtures/built-$name/index.js"
  violation_cases+=("built ${name}|FAIL ${arm}: $fixtures/built-$name/index.js|${arm}|$fixtures/clean --built $fixtures/built-$name")
}
expect_built_violation require-builtin import 'const fs = require("node:fs");'
expect_built_violation require-no-space import 'const fs=require("node:fs");'
expect_built_violation require-computed import 'const name = "fs"; const fs = require(name);'
expect_built_violation require-alias import 'const r = require; r("node:fs");'
expect_built_violation require-leave-root import 'const x = require("../../x");'
expect_built_violation computed-index dynamic_code 'const typeorm_1 = require("typeorm"); const k = "a"; exports.a = typeorm_1[k];'
expect_built_violation process environment 'exports.env = process.env;'
expect_built_violation forged-helper dynamic_code 'var __metadata = (this && this.__metadata) || function (k, v) { return Reflect.get(k, v); };'
run_violation_cases
mkdir -p "$fixtures/built-clean"
# The words and internal names apply to the source only, also to its escaped strings.
printf '%s\n' '"use strict";' 'const typeorm_1 = require("typeorm");' 'const x_1 = require("./x");' 'exports.a = [typeorm_1, x_1, "\x61mlRule"];' >"$fixtures/built-clean/index.js"
printf '%s\n' 'import fs from "node:fs";' >"$fixtures/built-clean/index.d.ts"
node scripts/check-architecture.js "$fixtures/clean" --built "$fixtures/built-clean" >/dev/null || fail "architecture_self_check: a clean build must pass (only *.js files count)"
expect_output built-clean 0 'ok architecture: 2 files, 1 built files' "$fixtures/clean" --built "$fixtures/built-clean"
# A computed require call is reported once, a require passed as a value once more.
expect_output built-require-computed 1 "FAIL import: @/built-require-computed/index.js:1 imports a computed module name" "$fixtures/clean" --built "$fixtures/built-require-computed"
mkdir -p "$fixtures/built-require-argument"
printf '%s\n' 'require("typeorm")(require);' >"$fixtures/built-require-argument/index.js"
expect_output built-require-argument 1 "FAIL import: @/built-require-argument/index.js:1 uses require other than as a call" "$fixtures/clean" --built "$fixtures/built-require-argument"
# expect_built_output NAME TEXT CONTENT: a build of CONTENT fails with exactly TEXT.
expect_built_output() {
  mkdir -p "$fixtures/built-$1"
  printf '%s\n' "$3" >"$fixtures/built-$1/index.js"
  expect_output "built $1" 1 "$2" "$fixtures/clean" --built "$fixtures/built-$1"
}
expect_built_output require-itself "FAIL import: @/built-require-itself/index.js:1 imports a computed module name
FAIL import: @/built-require-itself/index.js:1 uses require other than as a call" 'require(require);'
expect_built_output require-concat "FAIL import: @/built-require-concat/index.js:1 imports a computed module name" "const fs = require('f' + 's');"
expect_built_output require-member "FAIL import: @/built-require-member/index.js:1 uses require other than as a call" 'require.resolve("typeorm");'
# A string called as a function is no require call.
expect_built_output require-string "FAIL dynamic_code: @/built-require-string/index.js:1 names 'require' in a string" '"require"("node:fs");'
# The import rule reads every statement, also one tsc emits next to its helpers.
expect_built_output helper-output "FAIL import: @/built-helper-output/index.js:1 imports 'a'" 'const a_1 = __importDefault(require("a"));'
# Every helper tsc emits for the package's options passes in the build.
mkdir -p "$fixtures/built-helpers"
node -e '
  const ts = require("typescript");
  const { config } = ts.readConfigFile("tsconfig.build.json", ts.sys.readFile);
  const { options } = ts.parseJsonConfigFileContent(config, ts.sys, ".");
  const source = ["import d from \"typeorm\";", "import * as n from \"bignumber.js\";", "export * from \"./x\";", "export { d, n };",
    "declare const dec: any;", "export class C {", "  @dec p: string;", "  constructor(@dec x: string) { void x; }", "}"];
  process.stdout.write(ts.transpileModule(source.join("\n"), { compilerOptions: { ...options, declaration: false }, fileName: "index.ts" }).outputText);
' >"$fixtures/built-helpers/index.js"
grep -Fq 'var __importStar = ' "$fixtures/built-helpers/index.js" || fail "architecture_self_check: the helper fixture must hold __importStar"
expect_output built-helpers 0 'ok architecture: 2 files, 1 built files' "$fixtures/clean" --built "$fixtures/built-helpers"
if node scripts/check-architecture.js "$fixtures/clean" --built "$fixtures/empty" >/dev/null 2>&1; then
  fail "architecture_self_check: a built directory without *.js files must fail"
fi
# The real build: dist of the package must pass, and holds a require.
grep -rqF 'require("typeorm")' dist || fail "core_architecture: dist must hold the built require of typeorm"

echo "ok front-api core"
