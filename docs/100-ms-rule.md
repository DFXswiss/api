# Every API call of app.dfx.swiss within 100 ms

This is the decision record of the rule in this repository. The rules of the [README](../README.md) and of
[CONTRIBUTING.md](../CONTRIBUTING.md), "This process", stay as they are; this page says how they relate to it.

## Origin

The rule is defined in the A38 method:
[Response times](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#response-times). It holds for app.dfx.swiss
as well; this page says how this process applies it. DFXswiss/app holds it for its pages and the calls it makes
(`docs/100-ms-rule.md` there).

## Decision

1. A call of app.dfx.swiss is measured at this process, the server at `api.dfx.swiss` that receives it: from the
   request line and headers received to the last byte of the answer handed to the transport, every wait included.
2. A listed route of this process holds it here, as the README says: it is finished from local state within 100 ms,
   and a slower answer is a hard bug (`503` `response deadline exceeded`, an `ERROR` log, a row over the bound in the
   list of the response times).
3. A request this process forwards (to `BACKEND_URL`, or `WALLET_API_URL` for `/v1/wallet`) holds the same bound, end
   to end at this process: this process's own share and the upstream's whole work together within 100 ms. This is a
   measure, not a deadline: this process does not cut a forwarded request and attaches no deadline to the forward path
   (CONTRIBUTING.md, "This process"). A forwarded request over the bound is a defect of the call, repaired where its
   time is spent; a change that makes forwarding slower is a defect of this process.
4. This decision grants no exemption. The README's wait-endpoint exception concerns the deadline of this process; for
   the 100 ms rule of app.dfx.swiss, a call that waits on purpose is open until the owner decides on it, with the
   proposal that its opening and its answer once the awaited event is there hold the bound and the wait itself does
   not count. The open calls are listed in DFXswiss/app, `docs/100-ms-inventory.md`.
5. That a violation is repaired, and with which priority, says the A38 method. Beside it, here: the repair is a pull
   request of its own with the figures before and after, it is never behind a feature switch and never waits for another
   feature, and the noise of a runner never excuses a slow call. A pull request that adds or changes a call shows that it
   holds the bound at a volume like production's.

## What the rule requires of its enforcement

A test of the software and the measurement of the 100 ms rule are two separate things and are never mixed (A38 method,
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
  or secrets; a metric of these durations and an alarm for every single request over the bound.

## The record

`src/request-time/request-time.ts` writes one line to stderr per request, when its response closes:

```text
response-time 2026-01-31T08:58:08.537Z 3.377ms 200 GET /v1/asset
```

It holds the time of day the response closed, the duration as item 1 measures it, the status and the endpoint, and
nothing the client sent but the method: the method and path of a listed route, `<prefix>/*` for a nested path below a
listed prefix, `ANY /v1/wallet/*` (`/v1/wallet` itself and any spelling of it included) and `ANY /*` for what this
process forwards, and `<method> unmatched` for a refused target. A connection that closed before the last byte ends the
line with `aborted`; its status is 200 when no head was sent yet. An event stream of `WALLET_API_URL` ends the line with
`stream`, whoever closed it: the time it stayed open is no answer time.
The time starts when this process handles the request: a wait before that, while its event loop is busy, is not in it.
An upgrade, a request Node refuses before the handler and a request cut when the process exits leave no line. On
Linux a pipe at stderr is written asynchronously: while the reader of the log stops, the lines wait in memory and do not
hold up this process, and what still waits when the process exits may be lost.

## Measured

Measured 2026-12-17 on `develop` (bcad163) in the full-stack harness of DFXswiss/app, end to end in the browser through
this process (network time zero, the browser's own queueing included):

- The listed paths the app called: `GET /v1/asset` slowest 15.3 ms, `GET /v1/fiat` 33.7 ms, `GET /v1/country`
  10.1 ms, `GET /v1/language` 11.2 ms. These figures may mix answers of this process and forwarded ones: a request
  with `Authorization` or a query string is forwarded (README, "Local answers"), and the browser's figure per path
  does not tell the two apart. A local answer alone: `GET /v1/asset` 1.5 ms by `curl` without `Authorization` on the
  same machine.
- Every call the app made, local or forwarded, in the third of three runs: the slowest 77.5 ms, every other one at
  most 49.7 ms. The first two runs had two forwarded requests of about 5 s, a known violation that DFXswiss/app,
  `docs/100-ms-inventory.md`, lists with its repair, together with the figures per call (this repository names no
  forwarded route).

In production, from Zurich through Cloudflare, the listed routes answered within 3 ms of the median of a forwarded 404
(23.7 ms), network included.
