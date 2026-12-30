# Wallet login metrics

While the switch `walletLoginMetrics` (`config/features/`) is on, this process answers
`POST /v1/telemetry/wallet-login`: the app (DFXswiss/app, switches `walletLoginResilience` and `walletLoginMetrics`)
sends one record per login attempt with a browser wallet (MetaMask, Rabby, Coinbase Wallet, Trust Wallet and every
other EIP-1193 wallet). `src/wallet-login-metrics/wallet-login-metrics.ts` checks the record against a closed allowlist and this process writes
it as one log line. Nothing is stored and nothing is forwarded. While the switch is off, the path is not listed and goes
to the upstream HTTP backend like any other unlisted path; the app ignores every answer of this route.

## The record

Every field is an allowlisted value, a bounded number or a rounded duration. A record with any other field, or with a
value outside its list or range, is refused whole (`400`) and not logged, so no address, signature, session, wallet
name, user agent, IP address or raw error text can reach the log through this route.

| Field            | Values                                                                                                                                                         |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `v`              | `1`                                                                                                                                                            |
| `attemptId`      | 16 hex characters, random per attempt in the app; links nothing beyond that attempt                                                                            |
| `outcome`        | `success`, `rejected`, `pending`, `timeout`, `offline`, `expired`, `cancelled`, `identityChanged`, `networkChanged`, `noAccount`, `noWallet`, `api`, `unknown` |
| `phase`          | the phase the attempt ended in: `discovery`, `permission`, `chainRead`, `chainSwitch`, `chainAdd`, `logout`, `challenge`, `signing`, `auth`, `session`         |
| `timings`        | milliseconds per phase (the same names), whole numbers from 0 to 600000                                                                                        |
| `walletFamily`   | `metamask`, `rabby`, `coinbase`, `trust`, `brave`, `okx`, `phantom`, `other`                                                                                   |
| `walletSource`   | `eip6963` (the wallet announced itself) or `legacy` (`window.ethereum`)                                                                                        |
| `walletCount`    | injected wallets found, 0 to 5 (5 means five or more)                                                                                                          |
| `browserFamily`  | `chrome`, `edge`, `firefox`, `safari`, `opera`, `brave`, `samsung`, `other`                                                                                    |
| `browserVersion` | major version, 0 to 999 (0 unknown)                                                                                                                            |
| `mobile`         | `true` or `false`                                                                                                                                              |
| `flow`           | `login` or `connect` (a wallet added to a signed-in account)                                                                                                   |
| `retry`          | number of the attempt on its screen, 0 to 5                                                                                                                    |
| `apiCode`        | optional: the stable code of a DFX API sign-in error (`[A-Z][A-Z0-9_]{1,63}`)                                                                                  |

The app's record carries no wallet version: an EIP-1193 wallet does not report one.

## Answers

| Status | When                                                                    |
| ------ | ----------------------------------------------------------------------- |
| `204`  | the record is valid; one line is logged                                 |
| `204`  | `OPTIONS` (the CORS preflight of the app's `POST`)                      |
| `400`  | anything that is not exactly such a record; nothing is logged           |
| `408`  | the record is not complete within 80 ms                                 |
| `413`  | the body is larger than 2 KiB                                           |
| `429`  | more than 20 records per second (burst 100) in this process; not logged |

Like every known answer, this one is due within the maximum response time of its endpoint, counted from the request's
arrival; the 408 comes well before that.

## The log line

```text
wallet-login {"v":1,"attemptId":"0123456789abcdef","outcome":"timeout","phase":"permission","timings":{"discovery":400,"permission":120000},"walletFamily":"rabby","walletSource":"eip6963","walletCount":1,"browserFamily":"chrome","browserVersion":131,"mobile":false,"flow":"login","retry":0}
```

The prefix `wallet-login ` and the field names are a monitoring contract: a change of them needs the matching change of
the queries and rules below. The line is written to stderr, as every line of this process. A query filters on
`wallet-login {`, with the brace: the record of the request itself ([response-time-rule.md](response-time-rule.md), "The record") ends
in the path of this route and may be followed by `aborted`.

## Queries

`<stream>` is the Loki stream selector of this process.

```logql
# attempts per outcome, 5 minutes
sum by (outcome) (count_over_time(<stream> |= "wallet-login {" | regexp "wallet-login (?P<record>.*)" | line_format "{{.record}}" | json [5m]))

# share of attempts that did not succeed, per wallet family, 15 minutes (cancelled excluded: the user chose to stop)
sum by (walletFamily) (count_over_time(<stream> |= "wallet-login {" | regexp "wallet-login (?P<record>.*)" | line_format "{{.record}}" | json | outcome!="success" | outcome!="cancelled" [15m]))
/
sum by (walletFamily) (count_over_time(<stream> |= "wallet-login {" | regexp "wallet-login (?P<record>.*)" | line_format "{{.record}}" | json [15m]))

# timeouts per phase, 15 minutes
sum by (phase) (count_over_time(<stream> |= "wallet-login {" | regexp "wallet-login (?P<record>.*)" | line_format "{{.record}}" | json | outcome="timeout" [15m]))

# p95 of the time to a successful sign-in, 30 minutes
quantile_over_time(0.95, <stream> |= "wallet-login {" | regexp "wallet-login (?P<record>.*)" | line_format "{{.record}}" | json | outcome="success" | unwrap timings_signing [30m])
```

## Alert rules

The rules for the Grafana instance that reads this process's logs, each a LogQL expression with the condition that
fires it, evaluated every minute. Each fires on an aggregate only and names no attempt. `R` stands for the record
stage `<stream> |= "wallet-login {" | regexp "wallet-login (?P<record>.*)" | line_format "{{.record}}" | json`.

| Rule                         | Expression                                                                                                                                                 | Fires when                  | Pending |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- | ------- |
| `wallet-login-failure-share` | `sum(count_over_time(R \| outcome!="success" \| outcome!="cancelled" [15m])) / sum(count_over_time(R [15m])) and on() sum(count_over_time(R [15m])) >= 20` | the value is above `0.3`    | 15m     |
| `wallet-login-timeout-phase` | `max(sum by (phase) (count_over_time(R \| outcome="timeout" [10m])))`                                                                                      | the value is above `10`     | 10m     |
| `wallet-login-api-errors`    | `sum(count_over_time(R \| outcome=~"api\|offline" [10m]))`                                                                                                 | the value is above `20`     | 10m     |
| `wallet-login-silence`       | `sum(count_over_time(<stream> \|= "wallet-login {" [60m]))`                                                                                                | no data or the value is `0` | 60m     |

`wallet-login-silence` applies only to an environment whose file has the switch on. The thresholds are starting points
for the volume of production logins: a person adjusts them in the rule, not here.

## Switching it off

The switch `walletLoginMetrics` in `config/features/` turns the route off: the path is forwarded again and nothing is
logged. The app's own switches stop the records at their source (`walletLoginMetrics`) or the whole new login screen
(`walletLoginResilience`); each is a one-line change per environment of its repository.
