# The maximum response time of every endpoint

This is the decision record of the rule in this repository. The rules of the [README](../README.md) and of
[CONTRIBUTING.md](../CONTRIBUTING.md), "This process", say how the process keeps to it; this page says what is measured
and judged.

## Origin

The rule is defined in the A38 method:
[Response times](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#response-times). It holds for app.dfx.swiss
as well; this page says how this process applies it. DFXswiss/app holds it for its pages and the calls it makes
(`docs/response-time-rule.md` there).

Until 2026-12-30 the bound was 100 ms for every call and statement; the owner's order of 2026-12-30 replaced it.

## The maximum

- Every endpoint has its own maximum response time: the column `max_ms` of its row in
  [response-times.csv](response-times.csv). The default is 500 ms, defined once in
  [`src/config/response-time.ts`](../src/config/response-time.ts) and written out in every row.
- An endpoint gets more time only when its nature justifies it. The reason stands in the same row (`max_reason`), and
  a review judges it. That an endpoint is slow today is no reason. A maximum below the default needs none.
- Every single request stays within the maximum of its endpoint. No average and no percentile excuses one over it, and
  no timeout and no error answer hides one.
- `node scripts/response-times/update.js --max '<endpoint>' <ms> ['<reason>']` sets it. For an endpoint this process
  answers itself, the same maximum stands in `ENDPOINT_MAX_RESPONSE_MS` of `src/config/response-time.ts`, which is the
  deadline of the route. `scripts/response-times/check.js` is red for every row of the list without a maximum or with one
  above the default without a reason, for an endpoint without a row, and when the two places differ.
- A maximum is a whole number of milliseconds from 1 to 2147483647, the longest delay of a Node.js timer, which runs a
  longer one after 1 ms. The two scripts refuse any other, and the process gives such an entry the default.

## Decision

1. A call of app.dfx.swiss is measured at this process, the server at `api.dfx.swiss` that receives it: from the
   request line and headers received to the last byte of the answer handed to the transport, every wait included.
2. A listed route of this process holds its maximum here, as the README says: it is finished from local state within
   it, and a slower answer is a hard bug (`503` `response deadline exceeded`, an `ERROR` log that names the maximum, a
   row over its maximum in the list of the response times).
3. A request this process forwards (to `BACKEND_URL`, or `WALLET_API_URL` for `/v1/wallet`) holds the maximum of its
   row (`ANY /*`, `ANY /v1/wallet/*`), end to end at this process: this process's own share and the upstream's whole
   work together. This is a measure, not a deadline: this process does not cut a forwarded request and attaches no
   deadline to the forward path (CONTRIBUTING.md, "This process"). A forwarded request over the maximum is a defect of
   the call, repaired where its time is spent; a change that makes forwarding slower is a defect of this process.
   One kind of forwarded request waits on purpose and has a row of its own, `WAITED /*`, as item 4 asks: a GET, HEAD or
   OPTIONS without a body whose connection to `BACKEND_URL` failed before a first answer byte and that was asked again,
   for at most `BACKEND_RETRY_WINDOW_MS`, the gap a rollout of the upstream HTTP backend leaves (README, "Retry during
   an outage of the backend"). The window is counted from the start of the outage, the first failed connection since
   the backend last answered anything, and not from the arrival of each request (rule of 2027-01-02): a request that
   arrives later waits only for what is left of it, so no request waits longer than the window, and one that arrives
   after it does not wait at all and stays under `ANY /*`. A read whose connection was made and
   closed, also a kept one, is asked again only when it is an OPTIONS or a GET or HEAD whose path is on the list
   `BACKEND_REPEATABLE_READS`; every other one is not asked again and does not wait either. What the request did gives it that row, never its path: the forward names it when the
   request gets its first pending retry, and logs every such wait with the time it took
   (`proxy warn: waited for the backend <method> <area> <ms>ms`). A read that is held while the backend is known to be
   away (rule of 2027-01-02; README, "Retry during an outage of the backend") waits in the same way and has the same
   row: it is named when it is held, it is held for what is left of the same window at most, and once it is sent it
   waits no longer than a read that was asked again, so the row and its maximum cover it unchanged. A read that finds
   no place to wait is not held, gets the `503` at once and stays under `ANY /*`. The maximum of `WAITED /*` is the default of the window
   and, for the answer of the last attempt, the default maximum; a deployment that sets a longer window lets a request
   wait beyond that maximum, and the row then names it. `ANY /*` keeps the default maximum: a forwarded request that did
   not wait this way, also one sent again at once on a new connection or refused for want of a place to wait, is judged
   under `ANY /*` and named there when it is over the default.
   The forward bounds one part of its own share, the connect of an attempt of such a bodyless read (rule of 2027-01-02;
   README, "Retry during an outage of the backend"): an attempt whose connection is not made within
   `BACKEND_CONNECT_BOUND_MS` (200 ms) is given up and sent at once on another new connection, and after
   `BACKEND_CONNECT_ATTEMPTS` (2) such attempts in a row the request waits as above. This is no deadline of the
   request: a connection that was made is never cut. It keeps a lost first packet of a connection, which the operating
   system sends again only a second later, from taking a request over its maximum: a request that does not wait spends
   at most 400 ms of the 500 ms of `ANY /*` on connects that were given up, and the last attempt of a request that
   waited at most 200 ms of the 500 ms the maximum of `WAITED /*` holds for it. Neither maximum changes.
4. No endpoint is exempt. One that waits on purpose for an event has a row of its own whose maximum covers its
   documented wait (its timeout) and whose reason names that nature; every single wait is logged with its duration. This
   process answers no such endpoint itself today; the one wait of a forwarded request is the row `WAITED /*` of item 3.
   An event stream of `WALLET_API_URL` is judged by its opening, until its head
   is sent, against the maximum of `ANY /v1/wallet/*`. How long it stays open afterwards is no answer time and is judged
   against no row: the client, the upstream or a shutdown ends it, and no documented limit exists that a maximum could
   name. That time is logged with each stream.
5. That a violation is repaired, and with which priority, says the A38 method. Beside it, here: a request over the
   maximum of its endpoint is a defect of priority 1; the repair is a pull request of its own with the figures before
   and after, it is never behind a feature switch and never waits for another feature, and the noise of a runner never
   excuses a slow call. A pull request that adds or changes a call shows that it holds its maximum at a volume like
   production's.
6. A database statement may take as long as the endpoint it works for, at least the default. All statements of this
   process run in the background (README, "Database routes") and none on the request path, so each has the default
   maximum: it is the `statement_timeout` of every connection and the limit for acquiring one.

## What the rule requires of its enforcement

A test of the software and the measurement of the response times are two separate things and are never mixed (A38
method,
[Tests, result lists and coverage](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#tests-result-lists-and-coverage)).
Here the measurement is `scripts/response-times/` with its list `docs/response-times.csv` (CONTRIBUTING.md, "Affected
tests and response times"); it alone judges the rule. No test of `test/` and no row of `docs/test-results.csv` fails
for the time a request or a statement took; a test still pins which timer of the software ends a request, such as the
deadline of a known route, the cut of a statement or a retry window.

The rule requires the following. The record of every request exists (below), and the measurement exists with one
request per row of its list; the full coverage, the metric and the alarm are requirements, not things that exist:

- The measurement covers every single request through this process, listed or forwarded, end to end (today it does
  not yet cover answers from the database, a `HEAD`, local misses and refusals, or the opening of an event stream).
- This process records the duration of every request, per route, as point 1 measures it, without bodies, parameters
  or secrets; a metric of these durations and an alarm for every single request over the maximum of its endpoint.

## The record

`src/request-time/request-time.ts` writes one line to stderr per request, when its response closes:

```text
response-time 2026-01-31T08:58:08.537Z 3.377ms 200 GET /v1/asset
```

It holds the time of day the response closed, the duration as item 1 measures it, the status and the endpoint, and
nothing the client sent but the method: the method and path of a listed route, `<prefix>/*` for a nested path below a
listed prefix, `ANY /v1/wallet/*` (`/v1/wallet` itself and any spelling of it included) and `ANY /*` for what this
process forwards, `WAITED /*` for a request forwarded to `BACKEND_URL` that waited for the backend (item 3), and
`<method> unmatched` for a refused target. A connection that closed before the last byte ends the
line with `aborted`; its status is 200 when no head was sent yet. An event stream of `WALLET_API_URL` ends the line with
`stream`, whoever closed it: the time it stayed open is no answer time.
The time starts when this process handles the request: a wait before that, while its event loop is busy, is not in it.
An upgrade, a request Node refuses before the handler and a request cut when the process exits leave no line. On
Linux a pipe at stderr is written asynchronously: while the reader of the log stops, the lines wait in memory and do not
hold up this process, and what still waits when the process exits may be lost.

## Measured

Measured 2026-12-17, when the bound was 100 ms, on `develop` (bcad163) in the full-stack harness of DFXswiss/app, end to
end in the browser through this process (network time zero, the browser's own queueing included):

- The listed paths the app called: `GET /v1/asset` slowest 15.3 ms, `GET /v1/fiat` 33.7 ms, `GET /v1/country`
  10.1 ms, `GET /v1/language` 11.2 ms. These figures may mix answers of this process and forwarded ones: a request
  with `Authorization` or a query string is forwarded (README, "Local answers"), and the browser's figure per path
  does not tell the two apart. A local answer alone: `GET /v1/asset` 1.5 ms by `curl` without `Authorization` on the
  same machine.
- Every call the app made, local or forwarded, in the third of three runs: the slowest 77.5 ms, every other one at
  most 49.7 ms. The first two runs had two forwarded requests of about 5 s, a known violation that DFXswiss/app,
  `docs/response-time-inventory.md`, lists with its repair, together with the figures per call (this repository names
  no forwarded route). Both are over the maximum of today as well.

In production, from Zurich through Cloudflare, the listed routes answered within 3 ms of the median of a forwarded 404
(23.7 ms), network included.
