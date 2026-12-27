# Entries of `test-results.csv`

Every renewed row of [`test-results.csv`](../test-results.csv) is a line of one file here: `<time of the entry>-<mark>.csv`, without a header, with the columns `mark,last_run,duration_seconds,cpu_cores,result,ignored_until,test`.
Only `scripts/heavy-runs/enter.js` adds and removes them; nobody changes one by hand.
The list is the file with its entries, and the newest run of a row counts: `node scripts/heavy-runs/enter.js --show` prints it.
Why there is one file per entry says [ADR-3245 of DFXswiss/agent](https://github.com/DFXswiss/agent/blob/develop/docs/platform/adr/3245-two-branches-never-conflict-in-a-result-list.md).
