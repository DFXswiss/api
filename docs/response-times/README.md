# Entries of `response-times.csv`

Every renewed row of [`response-times.csv`](../response-times.csv) is a line of one file here: `<time of the entry>-<mark>.csv`, without a header, with the columns `mark,measured_at,duration_ms,ignored_until,endpoint`.
Only `scripts/response-times/update.js` adds and removes them; nobody changes one by hand.
The list is the file with its entries, and the newest run of a row counts: `node scripts/response-times/update.js --show` prints it.
Why there is one file per entry says [ADR-3245 of DFXswiss/agent](https://github.com/DFXswiss/agent/blob/develop/docs/platform/adr/3245-two-branches-never-conflict-in-a-result-list.md).
