# front-api

> **Hard rule: every event reaches the user in under one second, event-based.** Anything that alters what the user sees appears in the open app within one second of the moment our systems are able to know of it. Events carry it the whole way; no scheduled job, no timer and no repeated asking does. The binding text is in [CONTRIBUTING.md](CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based); a path that breaks it is a defect.

**Waiting endpoints:** An API endpoint whose purpose is to wait for an event or status change (including long polling) is an endpoint with a row of its own in [docs/response-times.csv](docs/response-times.csv): its maximum response time covers its documented wait (its timeout), and the reason in that row names this nature. Its HTTP request may remain open for that wait and is not cut before its maximum. The event itself has to release the request at once; an endpoint built this way is no polling loop in the sense of point 3 of the [hard rule on events](CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based), while one that asks its source at an interval is. No endpoint is exempt from a maximum. Every individual wait request must be logged with its actual waiting duration. All other quality requirements remain applicable, and a known endpoint is not forwarded because it waits. Implementing such endpoints is separate work.

Public HTTP layer in front of the DFX backend. Listed routes (`GET`/`HEAD /` 302 to swagger, `/version`, GET/HEAD cache, optional database routes for country/language) are completed locally within the maximum response time of their endpoint (500 ms by default), never forwarded, and never wait on `BACKEND_URL` for that client request. Background cache and swagger refresh may ping the upstream HTTP backend. Unlisted traffic is forwarded to the upstream HTTP backend and is **not** an endpoint of this process.

The target for customer endpoints is [docs/target.md](docs/target.md). That page does not change the rules on this page. An endpoint follows these rules until it has moved.

The maximum response time of every endpoint (A38 method,
[Response times](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#response-times)) is measured end to end at
this process, forwarded calls included, without a deadline on the forward path
([docs/response-time-rule.md](docs/response-time-rule.md)).

## Run

The process is a NestJS application written in TypeScript (`src/`, compiled to `dist/`; Node.js 24). After cloning the repository, install the dependencies once, then start the front API and its loopback-only HTTP stub with one command:

```bash
npm ci
npm start
```

`npm start` builds `dist/` first (`npm run build`). The local stub uses only the Node.js standard library, and the process creates its database connection only when `SQL_HOST` is set (it connects only while a database route is switched on, see Database routes). The same `npm ci` installs the test suite.

By default, the front API listens on `http://127.0.0.1:3000` and the stub listens on `http://127.0.0.1:3004`. Set `BACKEND_URL` to use an upstream HTTP backend and skip the local stub:

```bash
BACKEND_URL=http://127.0.0.1:4000 npm start
```

Local start settings:

- `PORT` sets the front API port and defaults to `3000`.
- `BIND` sets the front API bind address and defaults to `127.0.0.1` for `npm start`.
- `LOCAL_BACKEND_PORT` sets the stub port and defaults to `3004`.

Direct production start does not create a stub and remains available with an explicit upstream HTTP backend, after `npm run build`:

```bash
BACKEND_URL=http://127.0.0.1:4000 node dist/main.js
```

Direct `node dist/main.js` continues to default `BIND` to `0.0.0.0`; the loopback bind default applies only to `npm start`.

Optional: `PORT` (3000), `BIND` (`0.0.0.0`), `CACHE_TTL_MS` (default 300000), `CACHE_MAX`, `REQUEST_TIMEOUT_MS` (the wait of a background read for the upstream; default 500, the default maximum response time, which it can only lower), `UPSTREAM_CHECK_INTERVAL_MS` (default 10000), `UPSTREAM_STALE_MS` (default 30000), `BACKEND_RETRY_WINDOW_MS` (default: the constant `DEFAULT_BACKEND_RETRY_WINDOW_MS` of `src/config/config.ts`, where its value and derivation stand; how long a forwarded GET/HEAD/OPTIONS without a body is retried with a short backoff while the connection to `BACKEND_URL` fails before a first answer byte, whatever the failure of the connection is, before the usual `503` `backend-api unavailable`; the window is counted from the start of the outage, not from the arrival of each request, see Retry during an outage of the backend; an answer of the upstream HTTP backend, a request with a body and an answer that began are never sent again, at most 100 requests wait at the same time and one more gets the `503` at once; a request that waited this way logs its wait and is recorded under the row `WAITED /*`, see Response times; `0` turns the retry off), `BACKEND_REPEATABLE_READS` (default none; the paths of the forwarded reads that may be sent a second time after their connection was made and closed without an answer byte; a path that is not on it is never sent again then, and while the value is not set none is; see Retry during an outage of the backend), `SHUTDOWN_GRACE_MS` (default 5000; see Shutdown), `SQL_HOST` / `SQL_PORT` / `SQL_DB` / `SQL_USERNAME` / `SQL_PASSWORD` / `SQL_SSL`, `FRONT_API_DB_ROUTES` (default none), `FRONT_API_DB_REFRESH_MS` (default 30000); see Database routes. `GIT_COMMIT` is set by the image build (build argument from the image workflows, the built commit); `/version` reports it as `commit` (`null` unless it is a full 40-hex commit), and the image carries it as the label `org.opencontainers.image.revision`. `FRONT_API_EXIT_AFTER_BOOT=1` is for the coverage collection run only: the process exits shortly after listen.

`FEATURE_ENV` (`loc`, `dev`, `stg`, `prd` or `test`) selects the versioned feature configuration in `config/features/` once at boot; any other set value stops the boot. While it is unset or empty, every feature is off and the boot logs one line saying so. Feature switches live only in those files; connection settings and secrets such as `BACKEND_URL`, `WALLET_API_URL` and `SQL_*` stay environment variables. The features are `dbMasterData` (Database routes) and `walletLoginMetrics` (Local answers); they are listed in `src/feature/features.ts` and their values per environment are in `config/features/`. `test` (`config/features/test.json`, every feature on) is the switch set for test harnesses such as E2E stacks only; it is never deployed, and the rule that Staging equals Production is unaffected. See [CONTRIBUTING.md](CONTRIBUTING.md), Development and release workflow.

## Local answers

- `GET`/`HEAD /` — answered locally with 302 `Location: swagger`; HEAD has an empty body
- `GET`/`HEAD /version` — answered locally (JSON, or HTML when `Accept` includes `text/html`); HEAD has an empty body. Its `upstreams` object has one entry per upstream (today `backend`, the upstream HTTP backend) with `status`, `commit`, `startedAt` and `seenAt` from a background probe of that upstream's `GET /version` every `UPSTREAM_CHECK_INTERVAL_MS`. `status` is `up` while the last successful probe is at most `UPSTREAM_STALE_MS` old, otherwise `down`; the `/version` response itself stays `200` and never waits on an upstream. A timer starts this probe. The status is operating information: the app does not show it, and [offered-routes.json](offered-routes.json) names only a test as its reader. The [hard rule on events](CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based) concerns what the user sees in the app, so it does not cover this timer; it would as soon as the app showed the status.
- GET/HEAD cache (default 5 minutes) for the public prefixes `/v1/asset`, `/v1/fiat`, `/v1/country`, `/v1/language`, `/v1/statistic`, `/v1/coin`, `/v1/setting`, `/v1/bank` (only without a non-empty `Authorization` and without a query string). A nested path under these prefixes is listed only if it is known from the swagger snapshot (a `get` operation in a successfully loaded `/swagger-json`); otherwise forwarded to `BACKEND_URL`. Without a loaded swagger snapshot every nested path is forwarded. Nested `GET`/`HEAD /v1/statistic/status` is always listed and is answered from the cached list-root `status` object. HEAD follows the same local rules as GET and has an empty body.
- A `200` with an empty upstream body is cached and served as an empty `200`.
- `GET`/`HEAD /v1/country` and `GET`/`HEAD /v1/language` from the database while they are database routes (Database routes, below); otherwise from the cache like every other prefix
- A GET/HEAD with a non-empty `Authorization` or a query string is not listed and is forwarded to `BACKEND_URL`. An empty or whitespace-only `Authorization` counts as absent.
- `POST`/`OPTIONS /v1/telemetry/wallet-login` while the switch `walletLoginMetrics` is on: one privacy-safe outcome record of a browser wallet login attempt, checked against a closed allowlist, logged as one `wallet-login {…}` line and answered `204` (`400` for any other record, `413` above 2 KiB, `408` when the record is not complete within 80 ms, `429` above 20 records per second with a burst of 100 per process). Like every known answer it is due within the maximum response time of its endpoint, counted from the request's arrival. While the switch is off the path is not listed and is forwarded like any other. See [docs/wallet-login-metrics.md](docs/wallet-login-metrics.md).

Only fresh cache hits are served for known GETs. The cache is filled in the
background, not during a client request. After the TTL the next known GET
is `503` `not served` until a background refresh succeeds — never an
expired cache body, never a live backend wait on that request.

Timers fill this cache today: every listed path once a minute, the swagger
snapshot every 10 minutes. A change at the upstream therefore reaches the user
only with the next refresh. This is a defect against the
[hard rule on events](CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based),
not the intended design.

Everything this process does not list is forwarded to `BACKEND_URL` with
no deadline of this process: a forwarded request is never cut. It is still measured end to end here, against the
maximum of its row ([docs/response-time-rule.md](docs/response-time-rule.md)). Those routes belong to the upstream HTTP backend, not to this process.
This repository does not name them.
`/v1/wallet` and paths under `/v1/wallet/` are forwarded to `WALLET_API_URL`, or answered 503 when that URL is missing and not forwarded to `BACKEND_URL`. An answer of `WALLET_API_URL` with the type `text/event-stream` is passed on event by event as it arrives, not after its end, and logged with its duration when it closes; a client that leaves stops the request to `WALLET_API_URL`. The `/v1/wallet` prefix is matched without regard to case.

Every **known** HTTP response must finish within the maximum response time of
its endpoint. Forwarding a known route is forbidden because that cannot
guarantee it. A slower known response is a hard bug: the process answers
`503` `response deadline exceeded` and emits an `ERROR` log that names the
maximum. No test fails for the time a request took: the measurement of the
response times (below) alone judges it.

## Retry during an outage of the backend

A forwarded GET, HEAD or OPTIONS without a body that gets no first answer byte, because the connection to `BACKEND_URL`
fails, is sent again (which of them, and after which failure, says Reads that may be repeated, below) with a short backoff (100, 200, 400, 800 ms, then every second) until the backend answers or the
window of `BACKEND_RETRY_WINDOW_MS` ends; then the client gets the usual `503` `backend-api unavailable`. A request
with a body, an answer of the backend (also a 5xx) and an answer that began are never sent again. An attempt whose
connect is not made within 200 ms counts as a failed connection and is first sent again at once (A connect that is
not made, below).

**The window is counted from the start of the outage**, not from the arrival of each request (rule of 2027-01-02):

- An outage starts with the first failed connection since the backend last answered anything.
- A request that arrives during the outage waits only for what is left of the window: with the default of 30 s, a
  request that arrives 20 s into the outage waits at most 10 s. A request that arrives after the window makes its one
  attempt and gets the `503` at once.
- Any answer of the backend to a forwarded request, also a 5xx, ends the outage; after it the whole window is back
  (while the backend is known to be away, below, only an answer below 500 does).
- A restart of the backend is covered as before, because its gap is shorter than the window. What no longer happens
  is that every request of a longer outage holds its client for a window of its own.
- One connection that hangs up while other requests are answered starts no outage that outlives them: the failure of
  an attempt that was sent before the last answer starts nothing, and neither does a kept connection that closed while
  it was idle or a client that left. A request never waits longer than the window from its own arrival.
- The window is counted on a monotonic clock, so a step of the wall clock neither shortens nor stretches it.

**Reads are held while the backend is known to be away** (rule of 2027-01-02). Without this, every read that arrives
during an outage asks the backend again by itself. Instead this process asks once for all of them:

- The failed connection that starts an outage is followed at once by one probe: a `GET /version` of `BACKEND_URL` on a
  new connection, through the client of the background requests with its deadline (`REQUEST_TIMEOUT_MS`, 500 ms by
  default). **Only when that probe fails is the backend known to be away.** A probe is good when it is answered with
  `200` and a JSON body that holds a string `startedAt`. Everything else is a failed probe: a `502`, `503` or `504`,
  any other status, a `200` without that body, a failed connection and the deadline. A failed connection that is
  followed by a good probe holds nobody.
- While the backend is away, every GET, HEAD and OPTIONS without a body is **held before its first attempt instead of
  sent**, on the list `BACKEND_REPEATABLE_READS` or not, and the probe is repeated once a second
  (`BACKEND_PROBE_INTERVAL_MS`, a constant of `src/forward/backend-outage.service.ts`) while a read is held, however
  many are held. Nobody held: no probe.
- The state ends with the first good probe, and with an answer below 500 to a forwarded request. **A forwarded `502`,
  `503` or `504` neither starts nor ends it**; while the backend is away a forwarded 5xx also leaves the start of the
  outage where it is.
- The held reads are then sent in the order they arrived, ten at once and the next ten every 100 ms
  (`BACKEND_RELEASE_BATCH`, `BACKEND_RELEASE_INTERVAL_MS`), each exactly once. The first ones are the canary: when the
  connection of one of them fails before the backend answered a forwarded request, the backend is away again, and what
  is still held stays held and was never sent.
- A read that was held and sent is decided like every other attempt, by the one rule of Reads that may be repeated,
  below, and is never held a second time.
- A read is held for what is left of the window at most. When the window ends first, it gets the usual `503` with
  `retry-after` and was never sent; its `proxy error` line carries `not-sent`. A read that arrives after the window is
  not held and makes its one attempt, as before, so the state also ends when nobody is held.
- Unchanged: the read whose failed connection starts the outage is not held and is asked again as described here; a
  request with a body is never held, also one whose body has not arrived (its headers decide); a held read takes one
  of the 100 places of the waiting requests, and the read beyond them gets the `503` at once and is not sent; a client
  that leaves while its read is held gives the place back, and nothing is sent for it.
- The check of the upstream status in `/version` (Local answers) reads the same path with the same client on its own
  schedule; it starts no hold and ends none. The probe stops when nobody is held and when the shutdown begins.
- No switch and no environment value. Lines: `proxy warn: the backend is away, bodyless reads are held`, once each
  time the backend is away and only when a read is held, and
  `proxy warn: the backend answers again, held reads are sent <n>` when held reads are sent.

**Reads that may be repeated** (rule of 2027-01-02). Two failures are told apart by whether the connection of the
attempt was made:

- The connect failed (no connection was made, the backend got nothing): every GET, HEAD and OPTIONS without a body is
  sent again, whatever its path.
- The connection was made and closed without an answer byte: the request may have run. A GET or HEAD is sent again
  **only when its path is on the list `BACKEND_REPEATABLE_READS`**, the paths that were checked as reading only.
  Every other GET or HEAD gets the `503` at once and is not sent again; its `proxy error` line carries `not-repeated`. The list names
  what may be repeated, so a path that was forgotten and a path that is new are never repeated. The list decides for
  a GET and a HEAD; a HEAD counts as the GET of its path.
- **An OPTIONS without a body has a rule of its own:** it is not on the list and is sent again like a listed read,
  on every path and whatever the list holds, also while the value is missing: the backend's answer to a preflight is
  known to write nothing. An OPTIONS with a body is a request with a body and is never sent again.
- **An unlisted GET or HEAD is never sent a second time once its connection was made, also not on a kept connection.**
  Every read takes a kept connection to the backend when there is one, listed or not; none opens a connection of its
  own. A kept connection that the backend closed while it was idle fails the next request on it before any answer,
  without any outage. A kept connection was made, and this process cannot tell a connection that closed while idle
  from one that closed just after it took the request. So here too the list decides first: a listed GET or HEAD, and
  an OPTIONS without a body, is sent once more, at once, on a new connection (`proxy warn: reused connection closed,
  sent again`); an unlisted GET or HEAD gets the `503` and reaches the backend at most once.
- So that no client meets such a closed connection, this process leaves an idle kept connection before the backend
  closes it: the forward keeps its connections to the backend in a pool of its own and drops an idle one itself
  after `BACKEND_KEPT_IDLE_MS` (2.5 s, a constant of `src/forward/backend-forward.service.ts`; no environment value,
  no switch). A Node.js HTTP server keeps an idle connection for 5 s by default (`server.keepAliveTimeout`), and the
  default pool of Node.js drops an idle one after the same 5 s, so without a hint in the answer both sides would
  close at the same moment. With half of that default this process stops writing on a kept connection 2.5 s before
  such a server closes it. Where an answer names a time (`Keep-Alive: timeout=N`), Node.js drops the connection one
  second before it when that is earlier. The idle time is no deadline: on a connection in use it ends nothing.
- What is left: a request that is on its way on a made connection in the moment the backend stops. Listed, or an
  OPTIONS without a body, it is sent again and waits; an unlisted GET or HEAD gets the `503`. The same holds for a backend that closes an idle
  connection earlier than a Node.js server does by default.
- A read that is sent again reaches the backend a second time. Whatever counts requests in memory there counts such
  a read twice. That is an explicit, accepted exception (decided 2027-01-02).

**A connect that is not made** (rule of 2027-01-02). When the first packet of a new connection is lost, the operating
system sends it again only a second later, so an attempt whose connect stalls would hold a read for seconds although
the backend is up. The forward bounds the connect of every attempt of a GET, HEAD or OPTIONS without a body:

- An attempt whose connection is not made within `BACKEND_CONNECT_BOUND_MS` (200 ms, a constant of
  `src/forward/backend-forward.service.ts`, where its measured derivation stands; no environment value, no switch) is
  given up and the request is sent at once on another new connection. Its line is
  `proxy warn: connect not made in time, sent again on a new connection <method> <area> 200ms`.
- No connection was made, and a request is written only once its socket is connected, so the backend got nothing. This
  is safe for every such request, also for one that is not on the list `BACKEND_REPEATABLE_READS`. The socket of the
  attempt is destroyed, so a connect that comes late is never used.
- The bound holds for the connect only, which includes the lookup of the backend's name. A connection that was made
  is never cut by it, however long the answer takes; the forward still has no deadline.
- Two attempts in a row may be given up this way (`BACKEND_CONNECT_ATTEMPTS`): the first one and the one sent at once.
  One lost first packet is chance; two in a row on two connections are a backend that cannot be reached. After them
  the request waits with the backoff like after every other failed connect, inside the same window, and an attempt of
  a request that waits already is not sent again at once. The last attempt of a window may take one bound more.
- The attempt sent at once is no wait: such a request stays under the row `ANY /*`. A request that cannot wait
  (the window is over or `0`, or no place to wait is free) gets the `503` after its two attempts, so after at most
  400 ms of the 500 ms of that row.
- A name with several addresses: Node tries them one after the other and waits 250 ms for each by default, more than
  the bound. An attempt with a bound waits 100 ms for an address instead (`BACKEND_CONNECT_ADDRESS_MS`), so a second
  address is tried before the attempt is given up; a third one is not reached within the bound.
- A request with a body keeps the connect of the operating system and is never sent a second time, as before: its
  body is piped into the first attempt as it arrives, so a second attempt could not be shown to carry all of it.

The list is deployment configuration, not code: this repository names no route of the upstream HTTP backend.
`BACKEND_REPEATABLE_READS` is one environment value, read and checked at the start:

- The name is `BACKEND_REPEATABLE_READS`, exactly; there is no second name and no older name that is still read.
- Entries are separated by commas; white space and line breaks around an entry are ignored (accepted).
- An entry is a path that starts with `/`, **written exactly as the clients send it**, of segments made of `A`–`Z`,
  `a`–`z`, `0`–`9`, `.`, `_`, `~` and `-`. Upper-case letters are allowed, and upper and lower case are different:
  two entries that differ only in case are two entries, both accepted.
- A segment `*` stands for exactly one segment.
- `/**` as the last segment stands for one or more segments below (`/x/one/**` is `/x/one/a` and `/x/one/a/b`, not
  `/x/one`).
- There is no exception: an entry that starts with `!` is malformed.
- Not allowed either: a query, `?`, `#`, `%`, an empty segment (so no `//` and no slash at the end), a `.` or `..`
  segment, `**` anywhere but at the end, a space inside an entry.
- Each of these ends the start: an empty entry (two commas in a row, or a comma at the start), a comma at the end,
  the same entry twice (letter for letter).
- Two different entries that cover the same path are both accepted.
- The value lists paths only, never a method: a listed path is repeated for GET and HEAD. An OPTIONS without a body needs no
  entry: it is sent again like a listed read.

Example: `BACKEND_REPEATABLE_READS=/x/one/*/two, /x/three/**, /x/camelCase`.

The list allows something, so only a request whose path is plainly a listed one is on it. The path is compared as
this process forwards it (after the check of the request target, which decodes an escaped letter, digit, `.`, `_`, `~`
or `-` and refuses a dot segment), without its query string, and then exactly:

- A fixed segment of an entry must be the segment of the request letter for letter. **Upper and lower case are
  different** and nothing is folded: `/x/camelCase` is on the list of the example, `/x/camelcase`, `/X/camelCase` and
  `/X/One/a/two` are not.
- A segment that stands for `*` or lies below `/**` may hold letters in upper or lower case, digits, `.`, `_`, `~` and
  `-`, and nothing else.
- A slash at the end, a repeated slash, a percent escape that is left, and any other character put a path off the
  list. Nothing is folded, and nothing more is decoded.

A spelling that is not on the list costs a retry, never a second run.

A malformed entry ends the start with `BACKEND_REPEATABLE_READS: entry <position> "<entry>" <reason>`; the
message holds nothing of the value but that entry, the process ends with status 1 and listens on nothing.

**The line of the start.** Every start that accepts the value logs exactly one line about it, on standard output,
before the process listens:

`BACKEND_REPEATABLE_READS: entries accepted: <n>`

`<n>` is the number of entries that were accepted, `0` while the value is missing or empty. A rollout is checked
against this line: the number must be the number of entries of the value that was rolled out. **While the value is
missing or empty the list is empty:** no GET and no HEAD is sent again once its connection was made (a failed connect still
is). There is no feature switch.

**The value is set before this code runs.** A version of this process that does not know the value does not read it,
so setting it there changes nothing. The order is therefore: the value is rolled out first, then the code that reads
it, so the code never runs without its value where the value is wanted. Which of the two comes first changes no
answer while the backend is up; code that runs without the value answers a read whose connection was made and closed
during a restart of the backend with the `503` instead of a retry.

## Response times

The last measured time of every endpoint is in [docs/response-times.csv](docs/response-times.csv) with its
[entries](docs/response-times/README.md) (`node scripts/response-times/update.js --show` prints both as one list), measured as
[docs/response-time-rule.md](docs/response-time-rule.md), item 1 says. The same row holds the maximum of the endpoint
(`max_ms`, 500 by default) and, for one above the default, its reason (`max_reason`). `GET <prefix>/*` is every nested path this process answers below
a listed prefix; what it forwards has two rows, `ANY /v1/wallet/*` and `ANY /*`, because no forwarded route is named
here. Measured by the script, these two hold only the route and the forwarding, not the work of the upstream. A request
forwarded to `BACKEND_URL` that waited for the backend (a connection failed before a first answer byte and the request was
asked again, `BACKEND_RETRY_WINDOW_MS`) is recorded under a third row, `WAITED /*`, whose maximum covers the default of
that window; what the request did gives it that row, not its path, and `ANY /*` keeps the default for every other
forwarded request, also for one whose connect was given up and that was sent again at once (`BACKEND_CONNECT_BOUND_MS`). No forwarded request takes a connection of its own to the
backend: every one uses a kept connection when there is one (Retry during an outage of the backend). How to renew the list: [CONTRIBUTING.md](CONTRIBUTING.md), "Affected tests and response times".

## Request paths

Before routing, every HTTP request path is checked (`src/http/request-target.ts`). The process answers `400` with the JSON body `{"statusCode": 400, "message": "invalid path"}` and forwards nothing when the path:

- does not start with `/` (for example an absolute request target `http://host/...`),
- contains `//`,
- has a `.` or `..` segment,
- contains `%2f`, `%2e` or `%5c` in any case,
- contains a backslash,
- contains a `#` (for example `/v1/wallet#x`, which an upstream reads as `/v1/wallet`),
- contains a `;` (for example `/v1/wallet;x`, which upstreams that strip path parameters read as `/v1/wallet`),
- contains any other character outside the RFC 3986 path characters (`A`–`Z`, `a`–`z`, `0`–`9`, `-`, `.`, `_`, `~`, `!`, `$`, `&`, `'`, `(`, `)`, `*`, `+`, `,`, `=`, `:`, `@`, `/`, `%`), for example a space, `[`, `]`, `|`, a control character or a non-ASCII character such as a no-break space; such characters must be percent-encoded,
- contains a `%` that is not followed by two hex digits (for example `%%377`).

A percent-encoded unreserved character (`A`–`Z`, `a`–`z`, `0`–`9`, `-`, `.`, `_`, `~`) is decoded once before routing, and the decoded path is checked again. The path is also rejected if the decoded path still holds an escape of an unreserved character, so no second decoding step by an upstream can turn the path into a different route. The local-or-forward decision, the wallet-or-backend decision and the wallet login records route are decided on that path, and exactly that path is forwarded. The query string is not checked and is forwarded unchanged.

Upgrade requests (for example WebSocket) go through the same check. An upgrade with an invalid path is closed locally and is never tunnelled to `BACKEND_URL`.

## Forwarding headers

On every forwarded HTTP request (to `BACKEND_URL` and to `WALLET_API_URL`, streamed `text/event-stream` answers included), including upgrades tunnelled to `BACKEND_URL`, the client's `X-Forwarded-For`, `X-Real-IP` and `Forwarded` headers are removed, and `X-Forwarded-For` is set to the socket address of the connection. `CF-Connecting-IP` is forwarded unchanged.

Headers of one connection only are not forwarded (RFC 9110, section 7.6.1): `Connection` and every header it names, `Proxy-Connection`, `Keep-Alive`, `TE`, `Upgrade`, and also `Trailer`, because trailer fields are not passed on. `Content-Length`, `Transfer-Encoding` and `CF-Connecting-IP` stay also when `Connection` names them. A tunnelled upgrade carries `Connection: Upgrade` (`close, Upgrade` when the client's `Connection` names `close`) and the client's `Upgrade` header. The same headers of an upstream answer, and its `Transfer-Encoding`, do not reach the client: the client's own request decides whether its connection stays open. When an answer ends before the request body arrived completely and the connection stays open, the rest of the body is read and discarded, so the connection can serve the next request. When the answer closes the connection (the client's own request asks for it, the `503` of `wallet-api`, or a graceful shutdown), the client gets the end of the answer at once, and the connection closes when the rest of the body arrived, or after 2 seconds. A tunnelled upgrade passes the bytes of the upstream unchanged, also when the upstream declines the upgrade.

An error while a forwarded request is built, sent or answered ends that request only: the client gets the `503` of that upstream (`backend-api unavailable` or `wallet-api unavailable`), or its connection is closed when the answer had already started.

## Database routes

`GET`/`HEAD /v1/country` and `/v1/language` can be answered from the
database instead of the upstream cache. The rows are read with read-only
TypeORM entities on the base classes of `@dfx.swiss/api-core` (`src/db-read/`)
and mapped with its mappers, so the body is the JSON the upstream backend
returns for the same rows: the same keys in the same order (country with
`symbol3`, `realunit`, the TIN settings `tinIndividual`, `tinEntity`,
`tinFormat`, `tinFormatDescription` and the CARF settings `carfEnable`,
`carfReciprocal`), the same row order, compact as the
upstream sends it. The country read selects the four TIN columns and the two
CARF columns of the upstream's schema: against a `country` table that lacks them the read fails,
is logged (`db read /v1/country ...`) and `/v1/country` answers `503` `not
served` (no fallback to the cache); removing `/v1/country` from
`FRONT_API_DB_ROUTES` switches it back to the cache. A path is a database
route only while all three hold:

1. the feature `dbMasterData` is on in the selected feature configuration
   (`FEATURE_ENV`; its value per environment is in `config/features/`; off
   while `FEATURE_ENV` is unset);
2. `SQL_HOST` is set (with `SQL_PORT`, `SQL_DB`, `SQL_USERNAME`,
   `SQL_PASSWORD`, optional `SQL_SSL=true`; an incomplete set stops the boot);
3. `FRONT_API_DB_ROUTES` names the path. `FRONT_API_DB_ROUTES` is a comma
   list of exact paths; the value for this stage is
   `/v1/country,/v1/language`. Unset or empty names none. Entries other than
   `/v1/country` and `/v1/language` are ignored and named in the boot log line
   `db routes: ...`.

This stage switches only `/v1/country` and `/v1/language`. `/v1/asset` and
`/v1/fiat` follow in a later step, each after its own shadow comparison; their
mappers stay in `@dfx.swiss/api-core` until then.

`FRONT_API_DB_ROUTES` can only narrow what the feature allows: it switches a
route off (back to the cache) without a pull request, but it never switches a
route on while the feature is off. It is a runtime setting like `SQL_HOST`:
changing it means recreating the container with the new value, which is no
code deploy and no image change. A path that is not a database route keeps
the cache behaviour exactly (filled from the upstream in the background,
`503` `not served` on a miss).

A database route never waits on the database or the upstream. The process
reads each database route in the background, at boot and then every
`FRONT_API_DB_REFRESH_MS` (default 30000), and keeps the serialized body of
the last successful read. A request gets that body (`x-front-api: db`,
`content-type: application/json; charset=utf-8`) while it is at most
`CACHE_TTL_MS` old; otherwise, and while there has been no successful read
(for example the database is down since boot), it gets `503` `not served`
at once. A failed read keeps the previous body until it is older than
`CACHE_TTL_MS`. The boot never waits on the database and does not fail when
it is down; the connection is opened in the background and retried with every
read. The connection pool holds at most 4 connections, acquiring one is
capped at the default maximum response time (500 ms), and so is every
statement (`statement_timeout`). The
database user needs `SELECT` on `country` and `language` only; nothing is
written, synchronized or migrated.

That a timer starts these reads, and not a change in the database, is a defect
against the
[hard rule on events](CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based),
not the intended design.

The row order is the upstream's: it reads both tables without an order, so
Postgres returns the rows in the order of a sequential scan, and the database
routes issue the same unordered query. Against the same database (or a
physical copy of it) both return the same order. `test/shadow/compare-master-data.js`
compares the answers of this process and the upstream for `/v1/asset`,
`/v1/fiat`, `/v1/country`, `/v1/language` and their listed nested paths:

```bash
node test/shadow/compare-master-data.js --front http://127.0.0.1:3000 --upstream http://127.0.0.1:3001
```

## Shutdown

On `SIGTERM` or `SIGINT` the process drains. It keeps listening and still answers new requests, because a single instance has nobody to hand them to, but every response then carries `Connection: close`, and idle keep-alive connections are closed. The background refresh and upstream probes stop, and so does the background read of the database routes, whose connection pool is closed. `text/event-stream` answers of `WALLET_API_URL` are ended cleanly (the client gets the end of the stream), also ones that start during the drain. Once no request has been in flight for 100 ms (`SHUTDOWN_QUIET_MS` in `src/shutdown/`), the listener closes and the process exits with 0, or it exits when `SHUTDOWN_GRACE_MS` (default 5000) runs out; connections still open then are cut, and the exit code is 0 as well. A second signal exits at once with 1. Keep `SHUTDOWN_GRACE_MS` below the stop timeout of the container runtime (10 s for `docker stop`).

## Images

Push to `develop` publishes `dfxswiss/front-api:beta` and the git SHA. Push to `staging` publishes `dfxswiss/front-api:stg` and the git SHA. Push to `main` publishes `dfxswiss/front-api:latest` and the git SHA; publishing `:latest` is no production rollout. Production is rolled out only after two valid approvals from whitelisted keys, and no tool for these approvals exists yet ([CONTRIBUTING.md](CONTRIBUTING.md), Production rollout). The release path is `develop` → `staging` → `main`: `staging` and `main` take changes only through the automatic release pull requests (`auto-release-pr.yaml`), checked by `Release source branch`. After a successful push the workflow notifies the configured infrastructure repo (`DISPATCH_TOKEN` + `DISPATCH_REPO`). If those secrets are unset, the image is still published.

This repository does not describe a particular deployment environment.

## Release environments

Once an admin has applied the settings below, the image workflows read their publishing secrets only from GitHub environments, one per branch (until then the secrets are repository secrets that any job can read):

- `production`: deployment branch `main` (`front-api-prd.yaml`, tag `latest`)
- `staging`: deployment branch `staging` (`front-api-stg.yaml`, tag `stg`)
- `development`: deployment branch `develop` (`front-api-dev.yaml`, tag `beta`)
- `npm-publish`: deployment branch `main` (`core-publish.yaml`, the shared core package `@dfx.swiss/api-core`). It holds no secret: npm Trusted Publishing signs in with the job's OIDC token, and the trusted publisher on npmjs names this environment (packages/core/README.md, One-time setup).

Each publishing job names its environment and first runs `Check publish branch`, which fails on any other ref. That step is a second line only: `workflow_dispatch` runs the workflow file of the dispatched ref, so a branch could remove it. The protection comes from the GitHub settings below, which a repository admin applies in Settings → Environments and Settings → Secrets and variables → Actions:

1. Create the environments `production`, `staging`, `development` and `npm-publish`.
2. In each environment set Deployment branches and tags to "Selected branches and tags" with exactly one branch rule: `main` for `production`, `staging` for `staging`, `develop` for `development`, `main` for `npm-publish`. Add no tag rule. `npm-publish` gets no secret in step 3.
3. Add `DOCKER_USERNAME`, `DOCKER_PASSWORD`, `DISPATCH_TOKEN` and `DISPATCH_REPO` as environment secrets to each of the three environments, with separate credentials per environment:
   - Docker Hub: for each of `production`, `staging` and `development` either a Docker Hub account of its own whose rights cover only the repository that environment publishes to, or an organization access token scoped to that repository. A personal access token is no option: it has one permission level for every repository its account can reach. Docker Hub scopes neither kind to tags: in one repository `dfxswiss/front-api`, credentials that can push `beta` or `stg` can also push `latest`. Separate credentials therefore keep `:latest` safe only once `stg` and `beta` are published to repositories of their own (for example `dfxswiss/front-api-stg` and `dfxswiss/front-api-dev`, with the workflows and the stacks changed to match). Until then the residual stays: whoever can run a job in the `staging` or `development` environment holds credentials that can overwrite `:latest`.
   - `DISPATCH_TOKEN`: one token per environment, each of a user of its own, and the infrastructure repository (`DISPATCH_REPO`) accepts `image-published` for a tag only from the user of that tag's environment. Otherwise the residual stays: a `staging` or `development` job can send `image-published` with the tag `latest`.
4. Delete `DOCKER_USERNAME`, `DOCKER_PASSWORD`, `DISPATCH_TOKEN` and `DISPATCH_REPO` from the repository secrets, and make sure no organization secret of the same names is available to this repository. A job without an environment, for example one in a pushed branch that removed `environment:`, then gets none of them.
5. Branch protection: keep `develop`, `staging` and `main` behind pull-request rulesets and protect them against direct pushes and force pushes. `develop` takes changes only through pull requests with at least one required approval, so a push to it (which publishes `beta`) needs reviewed code. `staging` and `main` take changes only through the release pull requests, with `Release source branch` as a required check; no workflow pushes to them. A write collaborator can still run a workflow of their own branch with `contents: write` and `actions: write` (a `push` trigger for that branch, or a changed copy of a dispatchable workflow dispatched with `--ref` of their branch).
6. Optional for `production`: add required reviewers and turn on "Prevent self-review".
7. Release gate of `main` (stage 3 of the A38 test and review protocol, CONTRIBUTING.md): in the ruleset of `main`, rule "Require status checks to pass", add the check `release gate` (instead of the former `Release gate (main)`) with the expected source GitHub Actions, next to `Release source branch`. The workflow `release gate` (`release-gate-main.yml`) writes that check run, with one check run `release gate / <item>` per item, on the head of the release pull request; until it is required, the person who merges checks stage 3 on the head. Required as well: a ruleset "Require workflows to pass" for pull requests into `main` that pins `.github/workflows/release-source-branch.yml` on the default branch (better at a reviewed commit SHA); it runs its one job on every pull request into `main` and fails every head other than this repository's `staging`. Never require the job `release gate verdict` and never pin `.github/workflows/release-gate-main.yml` in such a ruleset: its job ends green while the gate is pending, so that rule would let the merge through; where a rule names either of them today, take it out. Any account that can push a branch can add a workflow that writes a forged `release gate` check run or status with the source GitHub Actions; no setting here holds against that, so the person who merges checks stage 3 on the head (CONTRIBUTING.md). The results of the release review and the Cloudflare security review come from agent.dfx.swiss as commit statuses of its GitHub App (CONTRIBUTING.md, Release records); who may have them recorded is kept there, so this repository needs no variable for it. Until both are recorded the gate stays pending; a failed one makes it red.

Until steps 1 to 4 are done, a write collaborator can still start the PRD workflow from any branch with the repository secrets. Steps 1 to 5 together close the finding for `:latest` only once `stg` and `beta` are published to repositories of their own, each with Docker Hub credentials that reach only its repository, and each environment has its own `DISPATCH_TOKEN` whose tags the infrastructure repository checks (step 3); until then the `staging` and `development` credentials can still overwrite `:latest` or announce it, and the limit of step 5 stays in any case.

## Shared core package

`packages/core` is the npm package `@dfx.swiss/api-core`: TypeORM entity base classes with the public columns of the shared tables (language, country, fiat, asset), the DTOs of their public routes and the mappers that build them. The mappers reproduce the JSON of the upstream backend's mappers. A mapper is not a whole route: the upstream fiat route applies a display mask per currency after its mapper (see [packages/core/README.md](packages/core/README.md)). This process uses its country and language entities and mappers for the database routes (see Database routes); the upstream backend is planned to consume it. It is an npm workspace of this repository: `npm run build` builds it first, and the image contains its `dist/`. The package never holds AML, risk or sanction rules, bank matching, payout or liquidity logic, integrations, secrets or internal names; code review keeps them out, and a static architecture check over the syntax tree guards its mechanical part (imports, global and environment access, names); it is no sandbox for hostile code. Spacing, comments and escapes cannot hide a name written as an identifier or as a single string literal. A name assembled from parts (`+`, `join`, template parts) is not seen by the rules that compare string values, so the internal-name and forbidden-word rules miss it; code review covers that. A regular-expression literal is read only as raw text, so an escaped name in it is not decoded and gets through those two rules as well. A computed module name and a computed property key are refused, and the global object and `process` cannot be named directly. An assembled name passed as an argument to a runtime function (for example `__lookupGetter__` or `Object.defineProperty`) is not seen and can reach them; the check is a static guard, not a sandbox, and code review covers that. A merge into `main` that changes `packages/core` publishes a new version through `core-publish.yaml` (npm Trusted Publishing, no token). See [packages/core/README.md](packages/core/README.md) for its rules, versioning and the one-time setup on npmjs.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Reviewers follow [REVIEW.md](REVIEW.md).
Every path this process answers itself is listed in [offered-routes.json](offered-routes.json)
with a public usage pointer and a frontend E2E pointer, or `unidentified: true`
plus a note when none is named. A pointer names `repo` and `path`, and at most
one of `branch` or `pullRequest` when the file is not on the default branch.
Each row also names its live test, without which no endpoint moves to this process:
[Live test before an endpoint moves here](CONTRIBUTING.md#live-test-before-an-endpoint-moves-here).
