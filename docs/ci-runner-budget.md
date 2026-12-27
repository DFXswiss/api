# CI runner budget

The budget is defined in the A38 method
([Start and budget of the checks](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#start-and-budget-of-the-checks)).
This page counts it in runner-seconds, 600 per push to `develop`, `staging` or `main`, for every automatic job the push
starts, including the runs of the release pull request it opens or updates. The
`Ø mm:ss` column of the [workflow table](ci-workflows.md) is a per-workflow mean and is no budget evidence.

## Measured (2026-12-19)

| Branch  | Push and release PR                                                                 | First-attempt jobs (s)                                                       | Total             |
| ------- | ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | ----------------- |
| develop | `6160330`, [#92](https://github.com/DFXswiss/front-api/pull/92) synchronize         | test 84, DEV 26, Auto Release PR 6; PR: test 93, Release source branch 6     | **215**           |
| staging | `60bf5b4`, [#99](https://github.com/DFXswiss/front-api/pull/99) opened              | test 95, STG 18, Auto Release PR 7; PR: test and Release source branch held  | unknown (≥ 120)   |
| main    | `c757eb9` (2026-12-15)                                                              | test 159, PRD 21; `core publish` was not on `main` yet and has never run    | unknown (≥ 180)   |

No measured push is over budget, so no trigger changed. Staging is partial until the held runs of the release pull
request into `main` are approved. The release pull request into `main` also runs `release gate verdict` of
[release-gate-main.yml](../.github/workflows/release-gate-main.yml) (stage 3 of the release, CONTRIBUTING.md), which
has no run yet: it checks out nothing and judges in well under a minute; while the gate is pending it cancels its own
run, and its job fails after at most 300 more seconds if that cancel does not land (job limit 6 minutes). Measure the
staging push again with its first run. Main is unknown until `core publish` runs on its first push to `main`. A pull request
into `develop` runs `test` only after Review 1 (131 and 156 s for the two dispatches on
[#82](https://github.com/DFXswiss/front-api/pull/82)). Since these
measurements every run of `test` has two more jobs of a few seconds, `report-pending` and `report-result`, with a limit
of 1 minute each. They are not measured yet; at their limit the develop push above, with two runs of `test`, stays at
455 s. A head that meets the CI start rule but has no `test` run since
its Review 1 record is a blocker, not evidence (open for [#98](https://github.com/DFXswiss/front-api/pull/98)).
The push run tests the pushed commit and the release pull request tests its merge, so both stay.

`test/ci-workflows.test.js` fails when the set of workflows a push starts changes; measure again then.

## Reproduce a total

Match runs by event, branch, time and pull request, not by SHA alone. Sum `completed_at - started_at` of every job
with a runner in the first attempt of each automatic run, each job ID once, overlaps included. Queue time, skipped
jobs, manual runs and re-runs do not count; held or unfinished work is partial.

```bash
for run in 50354719739 50354719807 50354719816 50354727055 50354727107; do
  gh api --paginate "repos/DFXswiss/front-api/actions/runs/$run/attempts/1/jobs?per_page=100" --jq '.jobs[]'
done | jq -s 'unique_by(.id) | map(select(.conclusion != "skipped" and (.runner_id // 0) > 0))
  | map((.completed_at | fromdateiso8601) - (.started_at | fromdateiso8601)) | add'
```

The result is 215, the develop push above.
