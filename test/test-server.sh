#!/usr/bin/env bash
# local one-command start (stub + process)          local_start
# Pin test + 100% coverage gate for the production TypeScript in src/ (c8 over
# the compiled dist/ with source maps).
#
# Arms:
#   local one-command start (stub + process)          local_start
#   listed path with a non-empty Authorization or a query is forwarded  listed_auth_query_forward
#   a path outside the allowlist is forwarded        unknown_forward
#   a client that left logs no proxy error; a refused backend does  client_gone_quiet
#   client cancel quiet; bodyless idempotent forward retried  proxy_cancel_retry
#   a closed reused upstream connection: listed GET sent again, PUT not  stale_socket_retry
#   wallet text/event-stream answers are streamed, not buffered  wallet_stream
#   /v1/wallet is forwarded to WALLET_API_URL        wallet_forward
#   a client that goes away closes the upstream request  unknown_forward, wallet_forward
#   expired GET /v1/asset after TTL → 503            ttl_expire
#   200 with an empty upstream body is cached        empty_body_cache
#   /version reports upstreams from background probe  upstream_status
#   /version and the image label name the build commit  version_commit
#   default CACHE_TTL_MS is 5 minutes                cache_ttl_default
#   attachRequestTimeout on background refresh only  refresh_timeout
#   no in-memory special-case book / stale cache     quotes_gone
#   known GET cut at the maximum of its endpoint; unknown is forwarded  max_response
#   known miss is 503 not served                     known_local
#   nested path not fillable here is forwarded       nested_unfillable_forward
#   method x Authorization x query x path x swagger table  routing_matrix
#   unsafe path → 400; route on the forwarded path   path_canonical
#   X-Forwarded-For from the socket, client copy off  forwarded_for
#   headers of one connection and Trailer are not forwarded  forward_headers
#   an exception in one forwarded request ends only that request  forward_contained
#   c8 100% lines/functions/branches/statements      coverage_100
#   c8 --all includes every new production source file  coverage_all
#   versioned feature configuration selected at boot  feature_config
#   SIGTERM/SIGINT drain: keep serving with Connection: close, exit after a quiet window or the grace  graceful_shutdown
#   shared core package suite (test/core-suite.sh)    core_package
#   master data from the database behind dbMasterData and FRONT_API_DB_ROUTES  db_routes
#   no service in the light job; the Postgres test runs outside the CI  db_routes_pg
#   regtest wallet routes (also live) forwarded unchanged, uncached, never to the backend  wallet_regtest_forward
#   wallet login records: allowlist, limits, local while on, forwarded while off  wallet_login_metrics
#   an upstream answer that breaks off mid-body is answered 503 at once, not left to time out  upstream_break
#   one line per request with its full time and its endpoint  request_time
#   a test that stops before its last line is no passed test  runs_to_end
set -euo pipefail

repo_root=$(cd "$(dirname "$0")/.." && pwd)
src="$repo_root/src"
main_ts="$src/main.ts"
app_ts="$src/app.ts"
config_ts="$src/config/config.ts"
response_time_ts="$src/config/response-time.ts"
front_server="$src/front-server/front-server.service.ts"
upstream_client="$src/upstream/upstream-client.ts"
upstream_status="$src/version/upstream-status.service.ts"
allowlist_ts="$src/listed-route/allowlist.ts"
swagger_allowlist="$src/listed-route/swagger-allowlist.service.ts"
cache_refresh="$src/listed-route/cache-refresh.service.ts"
listed_controller="$src/listed-route/listed-route.controller.ts"
deadline_ts="$src/deadline/deadline.service.ts"
forward_ts="$src/forward/backend-forward.service.ts"
wallet_ts="$src/wallet/wallet-forward.service.ts"
request_target_ts="$src/http/request-target.ts"
data_source_ts="$src/db-read/data-source.ts"
db_routes_ts="$src/db-read/db-routes.ts"
db_read_ts="$src/db-read/db-read.service.ts"
entities_ts="$src/db-read/entities.ts"
test_js="$repo_root/test/server.test.js"
wf="$repo_root/.github/workflows/test.yml"
pkg="$repo_root/package.json"

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

# src_has PATTERN: a fixed string somewhere in the production sources.
src_has() {
  grep -rFq -- "$1" "$src"
}

for f in "$main_ts" "$app_ts" "$config_ts" "$response_time_ts" "$front_server" "$upstream_client" "$upstream_status" "$allowlist_ts" "$swagger_allowlist" "$cache_refresh" "$listed_controller" "$deadline_ts" "$forward_ts" "$wallet_ts" "$request_target_ts" "$data_source_ts" "$db_routes_ts" "$db_read_ts" "$entities_ts" "$test_js"; do
  [ -f "$f" ] || fail "missing: $f"
done
grep -q 'export function isServedPath' "$allowlist_ts" || fail "isServedPath missing"
grep -q 'if (!isServedPath(p)) continue' "$swagger_allowlist" || fail "swagger snapshot must allowlist served paths"
if grep -rq 'low.includes' "$src"; then
  fail "swagger snapshot must not denylist unserved routes"
fi
for banned in quoteBook refreshQuoteBook QUOTE_BOOK_REFRESH RAM_GET_PATHS scaleQuote isQuoteFresh pairKey rememberQuote EXACT_PUT_PATHS QUOTE_TTL_MS; do
  if grep -rq "$banned" "$src"; then
    fail "quotes_gone: src/ must not contain $banned"
  fi
done
if grep -rqE "x-front-api': 'stale'|\"x-front-api\": \"stale\"" "$src"; then
  fail "quotes_gone: src/ must not serve stale cache"
fi
grep -Fq 'attachRequestTimeout(req, this.config.requestTimeoutMs, () => {' "$upstream_client" || fail "refresh_timeout: background outbound requests must use attachRequestTimeout"
[ "$(grep -roF 'attachRequestTimeout(' "$src" | wc -l)" -eq 2 ] || fail "refresh_timeout: attachRequestTimeout must have one definition and one background call only"
grep -q 'unknown_forward' "$test_js" || fail "unknown_forward: pin missing"
grep -Fq "if (!isClientGone) console.error('proxy error', req.method, route, detail, err.message);" "$forward_ts" || fail "client_gone_quiet: a proxy error must be logged only while the client is still there"
grep -Fq "p = http.request(isNewSocket ? { ...opts, agent: false } : opts" "$forward_ts" || fail "stale_socket_retry: the retry must take a new connection"
grep -Fq 'if (sent.reusedSocket && !isRetry && isAskedAgain) {' "$forward_ts" || fail "stale_socket_retry: only a GET or HEAD of the list on a reused connection is sent again, once"
grep -Fq "process.env.BACKEND_REPEATABLE_READS = '/v1/other/*';" "$test_js" || fail "stale_socket_retry: the case must list the paths it sends again"
grep -q 'stale_socket_retry' "$test_js" || fail "stale_socket_retry: pin missing"
grep -Fq 'export function streamWallet(' "$wallet_ts" || fail "wallet_stream: streaming of text/event-stream answers missing"
grep -Fq "if (!up.complete) res.destroy();" "$wallet_ts" || fail "wallet_stream: an upstream that breaks off must close the client"
grep -Fq "console.error('wallet stream'," "$wallet_ts" || fail "wallet_stream: each stream must be logged with its duration"
grep -q 'walletStreamChecks(port)' "$test_js" || fail "wallet_stream: pin missing"
grep -Fq "return type === 'text/event-stream';" "$wallet_ts" || fail "wallet_stream: only text/event-stream answers are streamed"
grep -Fq 'res.flushHeaders();' "$wallet_ts" || fail "wallet_stream: the head must go out at once"
grep -q 'wallet_stream' "$test_js" || fail "wallet_stream: pin missing"
grep -Fq 'if (!res.writableEnded) isClientGone = true;' "$forward_ts" || fail "client_gone_quiet: a response closed before it ended must mark the client gone"
awk -v h="req.on('aborted', () => {" 'index($0, h) { inside = 1; next } inside && /^    }\);$/ { exit } inside && /^      isClientGone = true;$/ { found = 1 } END { exit !found }' "$forward_ts" || fail "client_gone_quiet: an aborted request must mark the client gone"
grep -q 'client_gone_quiet' "$test_js" || fail "client_gone_quiet: pin missing"
retry_test_js="$repo_root/test/proxy-retry.test.js"
[ -f "$retry_test_js" ] || fail "proxy_cancel_retry: missing $retry_test_js"
# The default of the window is one constant; its value is pinned nowhere else,
# and the row of the wait follows it (case "default window" of the test).
[ "$(grep -Ec '^export const DEFAULT_BACKEND_RETRY_WINDOW_MS = [1-9][0-9]*;$' "$config_ts")" = "1" ] || fail "proxy_cancel_retry: the retry window default must be the one constant DEFAULT_BACKEND_RETRY_WINDOW_MS, a whole number of milliseconds"
# What a request did decides its row: it is the row of the wait only from its
# first pending retry on, and every wait is logged with the time it took.
grep -Fxq "export const FORWARDED_BACKEND = 'ANY /*';" "$src/request-time/request-time.ts" || fail "request_time: what is forwarded to the backend has the row ANY /*"
grep -Fxq "export const WAITED_BACKEND = 'WAITED /*';" "$src/request-time/request-time.ts" || fail "request_time: a request that waited for the backend has the row WAITED /*"
[ "$(grep -Fc 'WAITED_BACKEND' "$front_server")" = "2" ] || fail "request_time: only the forward to the backend may name the row of the wait, once"
awk '/^    const canWait = \(\): boolean => \{$/,/^    \};$/' "$forward_ts" | grep -Fxq '      onWait?.();' || fail "proxy_cancel_retry: a request is one that waited only once it may wait for a retry (canWait ... onWait?.())"
[ "$(grep -Fc 'onWait?.();' "$forward_ts")" = "1" ] || fail "proxy_cancel_retry: nothing but a pending retry makes a request one that waited"
grep -Fq "console.warn('proxy warn: waited for the backend', req.method, route, \`\${Math.round(now() - waitStartedAt)}ms\`);" "$forward_ts" || fail "proxy_cancel_retry: every wait must be logged with the time it took"
grep -Fq "'a request that waited for the backend has a row of its own'" "$retry_test_js" || fail "proxy_cancel_retry: pin missing (the row of a request that waited)"
grep -Fq 'orFallback(process.env.BACKEND_RETRY_WINDOW_MS, DEFAULT_BACKEND_RETRY_WINDOW_MS)' "$config_ts" || fail "proxy_cancel_retry: retry window default missing"
grep -Fq "const RETRYABLE_METHODS = ['GET', 'HEAD', 'OPTIONS'];" "$forward_ts" || fail "proxy_cancel_retry: only GET/HEAD/OPTIONS may be retried"
# One function answers whether a request may be sent again after a failure, and
# every place that sends again asks it: it is called once, with what the attempt
# was, and no resend is reached without its answer.
grep -Fxq 'export function maySendAgain(attempt: FailedAttempt): boolean {' "$forward_ts" || fail "proxy_cancel_retry: one function must answer whether a request may be sent again"
awk '/^export function maySendAgain\(/,/^}$/' "$forward_ts" | grep -Fxq '  if (!attempt.isBodylessRead || attempt.hasAnswerByte || !attempt.isClientWaiting) return false;' || fail "proxy_cancel_retry: only a bodyless read without an answer byte, whose client is still there, may be sent again"
awk '/^export function maySendAgain\(/,/^}$/' "$forward_ts" | grep -Fxq '  return !attempt.isConnectionMade || attempt.isRepeatable;' || fail "proxy_cancel_retry: a read whose connection was made is sent again only when it is on the list"
[ "$(grep -Fc 'maySendAgain(' "$forward_ts")" = "2" ] || fail "proxy_cancel_retry: the rule is asked at one place, once for every failed attempt"
grep -Fq 'const isAskedAgain = maySendAgain({' "$forward_ts" || fail "proxy_cancel_retry: the forward must ask the one rule"
for told in 'isBodylessRead: isRetryable,' 'isConnectionMade: isConnected,' 'isRepeatable,' 'hasAnswerByte: answerBytes() !== 0,' 'isClientWaiting: !isClientGone && canWrite(res),'; do
  awk '/^        const isAskedAgain = maySendAgain\(\{$/,/^        \}\);$/' "$forward_ts" | grep -Fxq "          $told" || fail "proxy_cancel_retry: the rule must be told what the attempt was ($told)"
done
[ "$(grep -Ec 'sendAgain\((true|false)\)' "$forward_ts")" = "3" ] || fail "proxy_cancel_retry: a request is sent again at three places"
[ "$(grep -Ec '^        if \(.*isAskedAgain.*\) \{$' "$forward_ts")" = "3" ] || fail "proxy_cancel_retry: each of the three places that send again must ask the one rule"
grep -Fq 'if (sent.reusedSocket && !isRetry && isAskedAgain) {' "$forward_ts" || fail "proxy_cancel_retry: after a kept connection that closed the rule decides too: the list comes first"
if grep -Fq 'isUnanswered' "$forward_ts"; then
  fail "proxy_cancel_retry: no second rule beside maySendAgain"
fi
# An OPTIONS is not on the list and is sent again like a listed read: the
# methods of the list and the methods sent like a listed read are each named
# at one place.
grep -Fxq "export const SENT_LIKE_LISTED_METHODS = ['OPTIONS'];" "$src/forward/repeatable-paths.ts" || fail "proxy_cancel_retry: an OPTIONS is sent again like a listed read, at the one place SENT_LIKE_LISTED_METHODS"
grep -Fxq '  return SENT_LIKE_LISTED_METHODS.includes(method as string) || isRepeatableRead(list, method, target);' "$src/forward/repeatable-paths.ts" || fail "proxy_cancel_retry: a request is sent like a listed read when its method says so or its path is on the list"
[ "$(grep -Fc 'SENT_LIKE_LISTED_METHODS.includes(' "$src/forward/repeatable-paths.ts")" = "1" ] && ! grep -Fq 'SENT_LIKE_LISTED_METHODS' "$forward_ts" || fail "proxy_cancel_retry: the methods sent like a listed read are asked at one place"
grep -Fxq "export const LISTABLE_METHODS = ['GET', 'HEAD'];" "$src/forward/repeatable-paths.ts" || fail "proxy_cancel_retry: the list allows a GET and a HEAD, at the one place LISTABLE_METHODS"
grep -Fxq '  if (!LISTABLE_METHODS.includes(method as string)) return false;' "$src/forward/repeatable-paths.ts" || fail "proxy_cancel_retry: a method that is not listable is never on the list"
# The line of the start names the value and how many entries were accepted.
grep -Fxq '  return `${REPEATABLE_PATHS_ENV}: entries accepted: ${list.entries.length}`;' "$src/forward/repeatable-paths.ts" || fail "proxy_cancel_retry: the start line is BACKEND_REPEATABLE_READS: entries accepted: <n>"
grep -Fq 'BACKEND_REPEATABLE_READS: entries accepted: ' "$repo_root/README.md" || fail "proxy_cancel_retry: README must give the line of the start"
grep -Fq "'one rule decides whether a request is sent again'" "$retry_test_js" || fail "proxy_cancel_retry: pin missing (the one rule)"
# A read is held back once the connection of its attempt was made, unless its
# path is on the list of the reads that may be repeated; what tells that the
# connection was made is the socket, not the error code. Which reads may be
# repeated comes from the deployment configuration alone: the code holds no
# list and names no route of the backend. No read takes a connection of its
# own: the first attempt and the attempts of the wait go to the pool.
repeatable_ts="$src/forward/repeatable-paths.ts"
[ -f "$repeatable_ts" ] || fail "proxy_cancel_retry: missing $repeatable_ts"
grep -Fq 'const isRepeatable = isSentLikeListed(this.config.repeatablePaths, req.method, opts.path);' "$forward_ts" || fail "proxy_cancel_retry: the forward must ask the list with the method and the target it sends"
grep -Fq 'const isHeldBack = isRetryable && isConnected && !isRepeatable;' "$forward_ts" || fail "proxy_cancel_retry: the error line must name a read that was not repeated because its connection was made"
grep -Fq 'first = forward(false);' "$forward_ts" || fail "proxy_cancel_retry: the first attempt of every request takes a kept connection when there is one"
grep -Fq 'retryTimer = setTimeout(() => sendAgain(false), waitMs);' "$forward_ts" || fail "proxy_cancel_retry: the attempts of the wait take the pool of the kept connections"
[ "$(grep -Fc 'sendAgain(true);' "$forward_ts")" = "2" ] || fail "proxy_cancel_retry: only the resend of a listed read after a kept connection that closed and the resend after a connect that was given up take a new connection"
grep -Fq 'isConnected = !socket.connecting;' "$forward_ts" || fail "proxy_cancel_retry: a kept connection that is used again counts as made"
awk '/^        const onConnect = \(\): void => \{$/ { inside = 1; next } inside && /^        \};$/ { exit } inside && /^          isConnected = true;$/ { found = 1 } END { exit !found }' "$forward_ts" || fail "proxy_cancel_retry: a new connection counts as made from the connect event of its socket"
# The forward leaves nothing on a connection of the backend: its one listener is
# set only on a socket that still connects, and taken off when the attempt ends.
awk '/^      p.on\(.socket., \(socket\) => \{$/,/^      \}\);$/' "$forward_ts" | awk '/^        if \(isConnected\) return;$/ { early = NR } /^        socket.once\(.connect., onConnect\);$/ { if (early && NR > early) found = 1 } END { exit !found }' || fail "proxy_cancel_retry: a kept connection, which is connected already, must get no listener for its connect"
grep -Fq "sent.once('close', () => socket.removeListener('connect', onConnect));" "$forward_ts" || fail "proxy_cancel_retry: an attempt that ends before its connect must leave no listener on its socket"
[ "$(awk '/^  proxy\(/,/^  }$/' "$forward_ts" | grep -Ec 'socket\.(on|once|addListener|prependListener|prependOnceListener|setTimeout)\(')" = "1" ] || fail "proxy_cancel_retry: the forward sets one listener on a connection of the backend, the one for its connect, and no timer"
# The bound on the connect of a bodyless read: one constant, set only on a
# socket that still connects, cleared when the connection is made, when the
# attempt ends and when the client goes away. An attempt that was given up is
# sent again at once on a new connection, a limited number of times in a row
# and never while the request waits already.
grep -Fxq 'export const BACKEND_CONNECT_BOUND_MS = 200;' "$forward_ts" || fail "proxy_cancel_retry: the bound on the connect must be the one constant BACKEND_CONNECT_BOUND_MS of 200 ms"
grep -Fxq 'export const BACKEND_CONNECT_ATTEMPTS = 2;' "$forward_ts" || fail "proxy_cancel_retry: two attempts in a row may be given up at their connect before the request waits"
grep -Fxq 'export const BACKEND_CONNECT_ADDRESS_MS = BACKEND_CONNECT_BOUND_MS / 2;' "$forward_ts" || fail "proxy_cancel_retry: an attempt with a bound waits half the bound for one address of a name"
if grep -rEq 'process\.env\.[A-Z_]*CONNECT' "$src"; then
  fail "proxy_cancel_retry: the bound on the connect has no environment value"
fi
grep -Fq '...(isRetryable ? { autoSelectFamilyAttemptTimeout: BACKEND_CONNECT_ADDRESS_MS } : {}),' "$forward_ts" || fail "proxy_cancel_retry: only a bodyless read tries a second address within the bound"
awk '/^        const giveUpConnect = \(\): void => \{$/ { inside = 1; next } inside && /^        \};$/ { exit } inside && /^          sent.destroy\(connectBoundError\(\)\);$/ { found = 1 } END { exit !found }' "$forward_ts" || fail "proxy_cancel_retry: an attempt that is given up at its connect must be destroyed, so a late connect is never used"
grep -Fq 'const boundTimer = isRetryable ? setTimeout(giveUpConnect, BACKEND_CONNECT_BOUND_MS) : undefined;' "$forward_ts" || fail "proxy_cancel_retry: only a bodyless read gets the bound on its connect"
awk '/^      p.on\(.socket., \(socket\) => \{$/,/^      \}\);$/' "$forward_ts" | awk '/^        if \(isConnected\) return;$/ { early = NR } /setTimeout\(giveUpConnect, / { if (early && NR > early) found = 1 } END { exit !found }' || fail "proxy_cancel_retry: a connection that is made already must get no bound"
[ "$(grep -Fc 'setTimeout(giveUpConnect, ' "$forward_ts")" = "1" ] || fail "proxy_cancel_retry: the bound is set at one place, on a socket that still connects"
grep -Fq 'boundTimer?.unref();' "$forward_ts" || fail "proxy_cancel_retry: a bound on a connect must not keep the process alive"
awk '/^        const onConnect = \(\): void => \{$/ { inside = 1; next } inside && /^        \};$/ { exit } inside && /^          clearTimeout\(boundTimer\);$/ { found = 1 } END { exit !found }' "$forward_ts" || fail "proxy_cancel_retry: the bound must be cleared when the connection is made, so a made connection is never cut"
grep -Fq "sent.once('close', () => clearTimeout(boundTimer));" "$forward_ts" || fail "proxy_cancel_retry: an attempt that ends must clear the bound on its connect"
for handler in "res.on('close', () => {" "req.on('aborted', () => {"; do
  awk -v h="$handler" 'index($0, h) { inside = 1; next } inside && /^    }\);$/ { exit } inside && /^      clearTimeout\(connectTimer\);$/ { found = 1 } END { exit !found }' "$forward_ts" \
    || fail "proxy_cancel_retry: a client that goes away must clear the bound on the connect ($handler ... clearTimeout(connectTimer))"
done
grep -Fq 'if (err.code === CONNECT_BOUND_CODE && isAskedAgain && !isWaiting && connectsGivenUp < BACKEND_CONNECT_ATTEMPTS) {' "$forward_ts" || fail "proxy_cancel_retry: only an attempt given up at its connect is sent again at once, not a request that waits and not more than BACKEND_CONNECT_ATTEMPTS in a row"
grep -Fq 'BACKEND_CONNECT_BOUND_MS' "$repo_root/README.md" || fail "proxy_cancel_retry: README must describe the bound on the connect"
# The kept connections to the backend are in a pool of the forward alone, which
# drops an idle one after half of what a Node.js server keeps it by default.
grep -Fxq 'export const BACKEND_KEPT_IDLE_MS = 2500;' "$forward_ts" || fail "proxy_cancel_retry: an idle kept connection must be dropped after the one constant BACKEND_KEPT_IDLE_MS of 2500 ms"
grep -Fxq "export const backendAgent = new http.Agent({ keepAlive: true, scheduling: 'lifo', timeout: BACKEND_KEPT_IDLE_MS });" "$forward_ts" || fail "proxy_cancel_retry: the forward must keep its connections in a pool of its own with the idle time BACKEND_KEPT_IDLE_MS"
grep -Fxq '      agent: backendAgent,' "$forward_ts" || fail "proxy_cancel_retry: every attempt that takes a kept connection must take it from the pool of the forward"
if grep -rEq 'process\.env\.[A-Z_]*(IDLE|KEPT)' "$src"; then
  fail "proxy_cancel_retry: the idle time of a kept connection has no environment value"
fi
grep -Fq 'BACKEND_KEPT_IDLE_MS' "$repo_root/README.md" || fail "proxy_cancel_retry: README must describe the idle time of a kept connection"
grep -Fxq "export const REPEATABLE_PATHS_ENV = 'BACKEND_REPEATABLE_READS';" "$repeatable_ts" || fail "proxy_cancel_retry: the list is the one environment value BACKEND_REPEATABLE_READS"
[ "$(grep -rhoE 'process\.env\.BACKEND_[A-Z_]*(REPEAT|PATHS)[A-Z_]*' "$src" | sort -u)" = "process.env.BACKEND_REPEATABLE_READS" ] || fail "proxy_cancel_retry: the list is read from BACKEND_REPEATABLE_READS and from no other value"
# The earlier list named the reads that are not repeated. Its name must not
# come back with another meaning, and its file must not come back.
if grep -rFq 'BACKEND_NO_REPEAT' "$src" "$repo_root/test" --include='*.ts' --include='*.js' || grep -Fq 'BACKEND_NO_REPEAT' "$repo_root/README.md" || [ -e "$src/forward/no-repeat-paths.ts" ]; then
  fail "proxy_cancel_retry: the list of the reads that are not repeated is gone; the list names what may be repeated"
fi
grep -Fq 'repeatablePaths: parseRepeatablePaths(process.env.BACKEND_REPEATABLE_READS),' "$config_ts" || fail "proxy_cancel_retry: the list must be read with the other settings"
grep -Fq 'console.log(describeRepeatablePaths(parseRepeatablePaths(process.env.BACKEND_REPEATABLE_READS)));' "$main_ts" || fail "proxy_cancel_retry: the start must check the list and log one line about it"
grep -Fq "console.error(REPEATABLE_PATHS_ENV + ':', (err as Error).message);" "$main_ts" || fail "proxy_cancel_retry: a malformed entry must end the start with its message"
if grep -Eq "['\"\`]/[A-Za-z0-9]" "$repeatable_ts"; then
  fail "proxy_cancel_retry: the code must hold no path of the list; the list is deployment configuration"
fi
grep -Fq "const list: RepeatablePaths = { entries: [] };" "$repeatable_ts" || fail "proxy_cancel_retry: the list starts empty"
grep -Fq "if (raw === undefined || raw.trim() === '') return list;" "$repeatable_ts" || fail "proxy_cancel_retry: a missing or empty value must list nothing"
grep -Fq "if (entry.startsWith('!')) return 'is an exception, which this list does not have';" "$repeatable_ts" || fail "proxy_cancel_retry: the list has no exception, an entry with ! is malformed"
grep -Fq 'if (segments === null) return false;' "$repeatable_ts" || fail "proxy_cancel_retry: a path that is not plainly a listed one is not on the list"
grep -Fq "fixed.every((part, index) => part === '*' || part === segments[index]);" "$repeatable_ts" || fail "proxy_cancel_retry: a fixed segment of an entry is compared exactly, also in upper and lower case"
grep -Fxq 'const SEGMENT = /^[A-Za-z0-9._~-]+$/;' "$repeatable_ts" || fail "proxy_cancel_retry: an entry is written as the clients send the path, upper-case letters included"
if grep -Fq 'lower case' "$repeatable_ts" && grep -Eq "return '[^']*lower case" "$repeatable_ts"; then
  fail "proxy_cancel_retry: an upper-case letter in an entry is no fault"
fi
if grep -Eq 'toLowerCase|toUpperCase|decodeURI|unescape|normalize' "$repeatable_ts"; then
  fail "proxy_cancel_retry: the list compares a path as it was sent: nothing is folded or decoded"
fi
grep -Fq 'BACKEND_REPEATABLE_READS' "$repo_root/README.md" || fail "proxy_cancel_retry: README must document BACKEND_REPEATABLE_READS"
# The window is counted from the start of the outage, on a monotonic clock, and
# the order of the events decides what starts one.
outage_ts="$src/forward/backend-outage.service.ts"
[ -f "$outage_ts" ] || fail "proxy_cancel_retry: missing $outage_ts"
grep -Fq 'now: () => number = () => performance.now();' "$outage_ts" || fail "proxy_cancel_retry: the window must be counted on a monotonic clock a test can replace"
if grep -Fq 'Date.now' "$outage_ts" || awk '/^  proxy\(/,/^  }$/' "$forward_ts" | grep -Fq 'Date.now'; then
  fail "proxy_cancel_retry: the forward to the backend must not count its window on the wall clock"
fi
awk '/^  failed\(answersWhenSent: number, isCanary: boolean\): void \{$/,/^  \}$/' "$outage_ts" | grep -Fxq '    if (answersWhenSent !== this.answers) return;' || fail "proxy_cancel_retry: the failure of an attempt sent before the last answer starts no outage"
awk '/^  failed\(answersWhenSent: number, isCanary: boolean\): void \{$/,/^  \}$/' "$outage_ts" | awk '/^    if \(this.startedAt === null\) \{$/ { inside = 1; next } inside && /^    \}$/ { exit } inside && /^      this.startedAt = this.now\(\);$/ { found = 1 } END { exit !found }' || fail "proxy_cancel_retry: only the first failure since the last answer starts an outage"
awk '/^  answered\(status: number\): void \{$/,/^  \}$/' "$outage_ts" | grep -Fxq '    this.startedAt = null;' || fail "proxy_cancel_retry: any answer of the backend must end the outage"
grep -Fq 'const from = Math.min(arrivedAt, this.startedAt ?? arrivedAt);' "$outage_ts" || fail "proxy_cancel_retry: the window runs from the start of the outage, and never beyond the window from the arrival of the request"
grep -Fq 'const remainingMs = this.outage.remainingMs(startedAt, this.config.backendRetryWindowMs);' "$forward_ts" || fail "proxy_cancel_retry: the forward must take what is left of the window from the outage"
grep -Fq 'const isBackendAway = !isClientGone && !sent.reusedSocket && answerBytes() === 0 && isConnectionFailure(err);' "$forward_ts" || fail "proxy_cancel_retry: only a failed connection of the backend starts an outage: not a client that left, an answer that began or a kept connection that closed"
grep -Fq 'if (isBackendAway) this.outage.failed(answersWhenSent, isCanaryAttempt);' "$forward_ts" || fail "proxy_cancel_retry: a failed connection must be reported with the answers its attempt had seen"
[ "$(grep -Fc 'this.outage.answered(' "$forward_ts")" = "1" ] && grep -Fq 'this.outage.answered(up.statusCode as number);' "$forward_ts" || fail "proxy_cancel_retry: every answer of the backend must end the outage, at the one place an answer arrives"
# While the backend is known to be away, a bodyless read is held before its
# first attempt and sent once when the backend answers again. The state begins
# only with a failed probe after the start of an outage and ends with a good
# probe or a forwarded answer below 500; it has no switch and no environment
# value.
awk '/^  failed\(answersWhenSent: number, isCanary: boolean\): void \{$/,/^  \}$/' "$outage_ts" | awk '/^    if \(this.startedAt === null\) \{$/ { inside = 1; next } inside && /^    \}$/ { exit } inside && /^      this.probe\(\);$/ { found = 1 } END { exit !found }' || fail "proxy_cancel_retry: the start of an outage must be followed by one probe"
grep -Fxq "export const BACKEND_PROBE_PATH = '/version';" "$outage_ts" || fail "proxy_cancel_retry: the probe asks the path the upstream check reads"
grep -Fxq 'export const BACKEND_PROBE_INTERVAL_MS = 1000;' "$outage_ts" || fail "proxy_cancel_retry: the probe is repeated once a second"
grep -Fxq 'export const BACKEND_RELEASE_BATCH = 10;' "$outage_ts" || fail "proxy_cancel_retry: the held reads are sent ten at once"
grep -Fxq 'export const BACKEND_RELEASE_INTERVAL_MS = 100;' "$outage_ts" || fail "proxy_cancel_retry: the next held reads are sent after 100 ms"
grep -Fq '.getUpstreamJson(this.config.backendUrl, BACKEND_PROBE_PATH, true)' "$outage_ts" || fail "proxy_cancel_retry: the probe must go through the client of the background requests, on a new connection"
[ "$(grep -Fc 'getUpstreamJson(' "$outage_ts")" = "1" ] || fail "proxy_cancel_retry: the probe is made at one place"
grep -Fq "(got) => got.status === 200 && typeof got.json?.startedAt === 'string'," "$outage_ts" || fail "proxy_cancel_retry: only a 200 with a string startedAt says that the backend answers again"
grep -Fxq '    if (this.isAway && status >= 500) return;' "$outage_ts" || fail "proxy_cancel_retry: a forwarded 5xx must not end the away state"
grep -Fq 'if (this.held.length === 0 || this.probeTimer !== undefined || this.isProbing || this.isStopped) return;' "$outage_ts" || fail "proxy_cancel_retry: no probe while nobody is held, while one is pending or on its way, and after the shutdown began"
grep -Fq 'if (this.isProbing || this.isStopped) return;' "$outage_ts" || fail "proxy_cancel_retry: one probe at a time, and none after the shutdown began"
grep -Fq 'for (const read of this.held.splice(0, BACKEND_RELEASE_BATCH)) read.send(isCanary);' "$outage_ts" || fail "proxy_cancel_retry: the held reads are sent in the order of arrival"
grep -Fq 'this.probeTimer.unref();' "$outage_ts" && grep -Fq 'this.releaseTimer.unref();' "$outage_ts" && grep -Fq 'holdTimer.unref();' "$forward_ts" || fail "proxy_cancel_retry: no timer of a held read may keep the process alive"
grep -Fq 'if (!isRetryable || !this.outage.isAway || remainingMs <= 0) return sendFirst();' "$forward_ts" || fail "proxy_cancel_retry: only a bodyless read is held, only while the backend is away and only inside the window"
[ "$(grep -Fc 'this.outage.hold(' "$forward_ts")" = "1" ] || fail "proxy_cancel_retry: a read is held at one place, before its first attempt"
grep -Fq "console.error('proxy error', req.method, route, \`reused=false retry=false after=\${Math.round(now() - startedAt)}ms not-sent\`, 'backend away');" "$forward_ts" || fail "proxy_cancel_retry: the line of a read that was never sent must say so"
if grep -rEq 'process\.env\.[A-Z_]*(PROBE|HOLD|HELD|AWAY|RELEASE|CANARY)' "$src"; then
  fail "proxy_cancel_retry: the hold of the reads has no switch and no environment value"
fi
grep -Fq 'if (this.isAwayLogged || this.held.length === 0) return;' "$outage_ts" || fail "proxy_cancel_retry: a backend that is away leaves one line, and none while nobody is held"
grep -Fxq '    this.backendOutage.stop();' "$src/shutdown/shutdown.service.ts" || fail "proxy_cancel_retry: the shutdown must stop the probe of a backend that is away"
grep -Fq 'BACKEND_PROBE_INTERVAL_MS' "$repo_root/README.md" || fail "proxy_cancel_retry: README must describe the hold of the reads while the backend is away"
for pinned in \
  "'hold: a read that arrives while the backend is away is sent once after a good probe'" \
  "'hold: twenty held reads cause one probe a second, not twenty'" \
  "'hold: a hang up followed by a good probe holds nobody'" \
  "'hold: the read that started the outage is not held and is sent again only by the one rule'" \
  "'hold: a probe answered with 502, 503, no JSON or a 200 without startedAt releases nothing'" \
  "'hold: a forwarded 502, 503 or 504 neither starts nor ends the away state'" \
  "'hold: a released read that is made and closed gets the 503 and is not held again'" \
  "'hold: the window ends while a read is held: the 503, and the read was never sent'" \
  "'hold: a held read waits no longer than the window the row of the wait covers'" \
  "'hold: a client that leaves while it is held is taken out, and no timer is left'" \
  "'hold: the read beyond the bound of the waiting requests gets the 503 at once and is not sent'" \
  "'hold: the held reads are sent in the order of arrival, ten every 100 ms'" \
  "'hold: the first reads sent are the canary: when one fails the rest stays held'" \
  "'hold: a request with a body is never held, a HEAD and an OPTIONS are'" \
  "'hold: the probe stops when nobody waits and at the shutdown'"; do
  grep -Fq "add($pinned," "$retry_test_js" || fail "proxy_cancel_retry: pin missing ($pinned)"
done
for pinned in \
  "'the list of the reads that may be sent again'" \
  "'the start reads and checks the list'" \
  "'a listed read is sent again after its connection was made and closed'" \
  "'an unlisted read is not sent again once its connection was made'" \
  "'an entry with an upper-case letter: the path as written is sent again, another spelling is not'" \
  "'an unlisted read is asked again while its connect fails'" \
  "'a kept connection closed while idle: only a listed read is sent once more'" \
  "'without the list no read is sent again once its connection was made'" \
  "'a kept connection that sent part of an answer: the read reaches the backend exactly once'" \
  "'kept connections: an idle one is dropped before a server closes it'" \
  "'a kept connection of the backend keeps no listener of a request'" \
  "'outage window: a request that arrives during an outage waits only for what is left'" \
  "'outage window: a request that arrives after the window gets the 503 after one attempt'" \
  "'outage window: after an answer the whole window is back'" \
  "'outage window: two outages one after the other'" \
  "'outage window: a hang up while other requests are answered starts no lasting outage'" \
  "'outage window: a request waits no longer than the window from its arrival'" \
  "'connect bound: a connect that is not made is given up and the read sent again at once'" \
  "'connect bound: a connect that is never made ends in the wait and the 503 of the window'" \
  "'connect bound: a connection that was made is not cut, however long the answer takes'" \
  "'connect bound: an unlisted read reaches the backend exactly once'" \
  "'connect bound: a client that leaves ends the attempts and their bound'" \
  "'connect bound: none on a kept connection and none for a request with a body'" \
  "'connect bound: the second address of a name is tried within the bound'"; do
  grep -Fq "add($pinned," "$retry_test_js" || fail "proxy_cancel_retry: pin missing ($pinned)"
done
grep -Fq 'if (isAskedAgain && isConnectionFailure(err) && remainingMs > 0 && !isLastAttempt && canWait()) {' "$forward_ts" || fail "proxy_cancel_retry: every connection failure is retried inside the window, and only while a place to wait is free"
grep -Fq "return code !== '' && !code.startsWith('ERR_') && !code.startsWith('HPE_');" "$forward_ts" || fail "proxy_cancel_retry: an error of this process and bytes that are no answer are no connection failure"
grep -Fxq 'export const BACKEND_RETRY_MAX_WAITING = 100;' "$forward_ts" || fail "proxy_cancel_retry: at most 100 requests may wait for the backend"
grep -Fq 'if (this.waiting >= BACKEND_RETRY_MAX_WAITING) {' "$forward_ts" || fail "proxy_cancel_retry: a request beyond the bound must not wait"
grep -Fq 'if (isClientGone || !canWrite(res)) return;' "$forward_ts" || fail "proxy_cancel_retry: nothing may be written to a client that went away"
grep -Fq 'Math.min(retryDelayMs(attempt), remainingMs)' "$forward_ts" || fail "proxy_cancel_retry: the wait must follow the backoff, capped by the window"
grep -Fxq '          attempt += 1;' "$forward_ts" || fail "proxy_cancel_retry: each retry must advance the backoff"
grep -Fq 'retryTimer.unref();' "$forward_ts" || fail "proxy_cancel_retry: a pending retry must not keep the process alive"
for handler in "res.on('close', () => {" "req.on('aborted', () => {"; do
  awk -v h="$handler" 'index($0, h) { inside = 1; next } inside && /^    }\);$/ { exit } inside && /^      clearTimeout\(retryTimer\);$/ { found = 1 } END { exit !found }' "$forward_ts" \
    || fail "proxy_cancel_retry: a client that goes away must stop a pending retry ($handler ... clearTimeout(retryTimer))"
  awk -v h="$handler" 'index($0, h) { inside = 1; next } inside && /^    }\);$/ { exit } inside && /^      endWait\(\);$/ { found = 1 } END { exit !found }' "$forward_ts" \
    || fail "proxy_cancel_retry: a client that goes away must free its place among the waiting requests ($handler ... endWait())"
done
grep -Fq 'BACKEND_RETRY_WINDOW_MS' "$repo_root/README.md" || fail "proxy_cancel_retry: README must document BACKEND_RETRY_WINDOW_MS"
grep -Fq "process.env.BACKEND_RETRY_WINDOW_MS = '0';" "$test_js" || fail "proxy_cancel_retry: test/server.test.js must not wait for the retry window"
if grep -Eq 'ECONNREFUSED|setTimeout|backendRetryWindowMs|retryDelayMs|isConnectionFailure' "$wallet_ts"; then
  fail "proxy_cancel_retry: wallet forwards must not be retried"
fi
grep -q 'isWalletPath' "$test_js" || fail "wallet_forward: pin missing"
grep -Fq 'wallet-api unavailable' "$test_js" || fail "wallet_forward: 503 pin missing"
grep -Fq 'wallet-api unavailable' "$wallet_ts" || fail "wallet_forward: 503 production pin missing"
grep -Fq ", 'wallet'," "$wallet_ts" || fail "wallet_forward: via pin missing"
grep -Fq 'proxyWallet(req: http.IncomingMessage, res: http.ServerResponse): void {' "$wallet_ts" || fail "wallet_forward: proxy missing"
grep -Fq "path === '/v1/wallet'" "$wallet_ts" || fail "wallet_forward: path missing"
grep -Fq "path.startsWith('/v1/wallet/')" "$wallet_ts" || fail "wallet_forward: prefix missing"
# path_canonical: every request and upgrade target is checked once, before
# routing, in src/http/request-target.ts (README, "Request paths").
rt="$request_target_ts"
grep -Fq "const path = requestPath(url).toLowerCase();" "$wallet_ts" || fail "path_canonical: wallet decision must be case-insensitive"
grep -q 'export function canonicalRequestTarget' "$rt" || fail "path_canonical: canonical target helper missing"
grep -q 'export function isSafePath' "$rt" || fail "path_canonical: safe path check missing"
grep -Fq 'const ENCODED_SEPARATOR = /%(2f|2e|5c)/i;' "$rt" || fail "path_canonical: %2f/%2e/%5c in any case must be rejected"
grep -Fq "if (!path.startsWith('/')) return false;" "$rt" || fail "path_canonical: absolute request targets must be rejected"
grep -Fq "if (path.includes('//')) return false;" "$rt" || fail "path_canonical: // must be rejected"
grep -Fq "if (path.includes('\\\\')) return false;" "$rt" || fail "path_canonical: backslash must be rejected"
grep -Fq "if (path.includes('#')) return false;" "$rt" || fail "path_canonical: # must be rejected"
grep -Fq "if (path.includes(';')) return false;" "$rt" || fail "path_canonical: ; must be rejected"
grep -Fq "const PATH_CHARS = /^[A-Za-z0-9\\-._~!\$&'()*+,=:@%/]*\$/;" "$rt" || fail "path_canonical: only RFC 3986 path characters without ; may pass"
grep -Fq 'if (!PATH_CHARS.test(path)) return false;' "$rt" || fail "path_canonical: isSafePath must reject characters outside the path set"
grep -Fq "if (ENCODED_SEPARATOR.test(path)) return false;" "$rt" || fail "path_canonical: isSafePath must reject encoded separators"
grep -Fq "segment !== '.' && segment !== '..'" "$rt" || fail "path_canonical: dot segments must be rejected"
grep -Fq 'const MALFORMED_ESCAPE = /%(?![0-9A-Fa-f]{2})/;' "$rt" || fail "path_canonical: a % without two hex digits must be rejected"
grep -Fq 'if (MALFORMED_ESCAPE.test(path)) return false;' "$rt" || fail "path_canonical: isSafePath must reject malformed escapes"
grep -Fq 'if (!isSafePath(path) || !isSafePath(decoded) || hasUnreservedEscape(decoded)) return null;' "$rt" || fail "path_canonical: decoded path must be checked again and decoded exactly once"
grep -Fq "message: 'invalid path'" "$rt" || fail "path_canonical: 400 JSON body missing"
grep -Fq "sendJson(res, 400, { statusCode: 400, message: 'invalid path' }, 'local');" "$rt" || fail "path_canonical: the 400 must be a local answer"
grep -q 'export function applyCanonicalTarget' "$rt" || fail "path_canonical: single canonical target step missing"
grep -Fq 'const canonicalTarget = canonicalRequestTarget(req.url);' "$rt" || fail "path_canonical: check must run before routing"
grep -Fq 'req.url = canonicalTarget;' "$rt" || fail "path_canonical: routing and forwarding must use the same target"
[ "$(grep -roF 'canonicalRequestTarget(req.url)' "$src" | wc -l)" -eq 1 ] || fail "path_canonical: request targets are checked in exactly one place"
handle_request_rt=$(awk '/^  handleRequest\(/,/^  }$/' "$front_server")
canonical_line=$(echo "$handle_request_rt" | grep -n 'if (!applyCanonicalTarget(req)) {' | cut -d: -f1)
[ -n "$canonical_line" ] || fail "path_canonical: handleRequest must check the path"
echo "$handle_request_rt" | sed -n "$((canonical_line + 1))p" | grep -Fq 'rejectInvalidPath(res);' || fail "path_canonical: an unsafe request must get the local 400"
[ "$canonical_line" -gt "$(echo "$handle_request_rt" | grep -n 'if (this.draining) closeConnectionAfter(res);' | cut -d: -f1)" ] || fail "path_canonical: the in-flight and drain bookkeeping runs before the check"
[ "$canonical_line" -lt "$(echo "$handle_request_rt" | grep -n 'isWalletPath(' | cut -d: -f1)" ] || fail "path_canonical: the path check must come before every routing decision"
if ! awk '/^  handleUpgrade\(/,/^  }$/' "$front_server" | head -n 3 | grep -Fq 'if (!applyCanonicalTarget(req)) {'; then
  fail "path_canonical: the path check must be the first step of the upgrade handler"
fi
[ "$(grep -roF "?? '/'" "$src" | wc -l)" -eq 1 ] || fail "path_canonical: routing after applyCanonicalTarget must not re-add a missing-url fallback"
grep -Fq "const raw = url ?? '/';" "$rt" || fail "path_canonical: the one missing-url fallback (in splitRequestTarget) must use ??"
grep -q 'path_canonical' "$test_js" || fail "path_canonical: pin missing"
grep -Fq "'/v1/%%377allet/config'" "$test_js" || fail "path_canonical: decode-built wallet escape test missing"
grep -Fq "'/v1/%%361sset'" "$test_js" || fail "path_canonical: decode-built listed escape test missing"
grep -Fq "'/v1/wallet#x'" "$test_js" || fail "path_canonical: fragment wallet test missing"
grep -Fq "'/v1/asset#'" "$test_js" || fail "path_canonical: fragment listed test missing"
grep -Fq "'/v1/wallet;x'" "$test_js" || fail "path_canonical: path parameter wallet test missing"
grep -Fq "'/v1/telemetry%2fwallet-login'" "$repo_root/test/wallet-login-metrics.test.js" || fail "path_canonical: non-canonical wallet login records path test missing"
grep -Fq 'const INVALID_PATHS = new Set([SWAGGER_TEMPLATE]);' "$repo_root/test/routing-matrix.test.js" || fail "path_canonical: the routing matrix must expect the literal template as a local 400"
grep -Fq "upgrade X-Forwarded-For from socket" "$test_js" || fail "forwarded_for: upgrade header test missing"
grep -Fq "wallet stream X-Forwarded-For from socket" "$test_js" || fail "forwarded_for: wallet stream header test missing"
grep -Fq "const CLIENT_FORWARDING_HEADERS = ['x-forwarded-for', 'x-real-ip', 'forwarded'];" "$rt" || fail "forwarded_for: client forwarding headers must be dropped"
grep -Fq "headers['x-forwarded-for'] = remoteAddress;" "$rt" || fail "forwarded_for: X-Forwarded-For must come from the socket"
if grep -rqi "delete headers\['cf-connecting-ip'\]" "$src"; then
  fail "forwarded_for: CF-Connecting-IP must pass unchanged"
fi
[ "$(grep -roF 'headers: forwardHeaders(req, target.host),' "$src" | wc -l)" -eq 2 ] || fail "forwarded_for: backend and wallet forwarding must both use forwardHeaders"
grep -Fq 'headers: forwardHeaders(req, target.host),' "$forward_ts" || fail "forwarded_for: the backend forward must use forwardHeaders"
grep -Fq 'headers: forwardHeaders(req, target.host),' "$wallet_ts" || fail "forwarded_for: the wallet forward must use forwardHeaders"
if ! awk '/^  tunnel\(/,/^  }$/' "$forward_ts" | grep -Fq 'const headers = forwardHeaders(req, target.host);'; then
  fail "forwarded_for: the upgrade tunnel must build its headers with forwardHeaders"
fi
if grep -rFq '...req.headers, host: target.host' "$src"; then
  fail "forwarded_for: no forwarded request may copy the client headers past forwardHeaders"
fi
grep -q 'forwarded_for' "$test_js" || fail "forwarded_for: pin missing"
forward_test_js="$repo_root/test/forward-headers.test.js"
[ -f "$forward_test_js" ] || fail "forward_headers: missing $forward_test_js"
connection_headers_ts="$src/http/connection-headers.ts"
grep -Fq "const HOP_BY_HOP_HEADERS = ['connection', 'proxy-connection', 'keep-alive', 'te', 'trailer', 'upgrade'];" "$connection_headers_ts" || fail "forward_headers: headers of one connection and Trailer must be dropped"
grep -Fq "const KEPT_CONNECTION_OPTIONS = ['content-length', 'transfer-encoding', 'cf-connecting-ip'];" "$connection_headers_ts" || fail "forward_headers: Connection must not drop the framing of the body or CF-Connecting-IP"
grep -Fq 'dropConnectionHeaders(headers, req.headers.connection);' "$rt" || fail "forward_headers: forwardHeaders must drop the headers of the client's connection"
grep -Fq 'dropConnectionHeaders(headers, up.headers.connection);' "$src/http/response.ts" || fail "forward_headers: answerHeaders must drop the headers of the upstream's connection"
if grep -rFq '...up.headers' "$src" --include='*.service.ts'; then
  fail "forward_headers: an answer must get its headers from answerHeaders"
fi
for forward_file in "$forward_ts" "$wallet_ts"; do
  grep -Fq 'containSend(p);' "$forward_file" || fail "forward_contained: $forward_file must contain exceptions while sending"
  grep -Fq 'answerHeaders(up)' "$forward_file" || fail "forward_headers: $forward_file must use answerHeaders"
  [ "$(grep -Fc 'discardRestAfterAnswer(req, res);' "$forward_file")" -eq 1 ] || fail "forward_headers: $forward_file must read the rest of a request body after its answer, with one call"
done
[ "$(grep -Ec 'forward\([A-Za-z]*\)\.end\(\)' "$forward_ts")" -eq 1 ] || fail "forward_contained: a request is sent again only through sendAgain"
response_ts="$src/http/response.ts"
grep -Fq 'export function onUpstreamBreak(up: IncomingMessage, res: ServerResponse, answerUnavailable: () => void): void {' "$response_ts" || fail "upstream_break: the break handler is missing"
grep -Fq 'if (up.complete) return;' "$response_ts" || fail "upstream_break: only an answer that did not end may count as broken"
[ "$(grep -roF 'onUpstreamBreak(up, res, () => {' "$src" | wc -l)" -eq 2 ] || fail "upstream_break: both buffered paths (backend and wallet) must handle a broken answer"
grep -Fq 'onUpstreamBreak(up, res, () => {' "$forward_ts" || fail "upstream_break: the backend forward must handle a broken answer"
grep -Fq 'onUpstreamBreak(up, res, () => {' "$wallet_ts" || fail "upstream_break: the wallet forward must handle a broken answer"
grep -q 'upstream_break' "$test_js" || fail "upstream_break: pin missing"
grep -Fq 'await walletRegtestChecks(port, seen, s);' "$test_js" || fail "wallet_regtest_forward: pin missing"
grep -Fq "'/v1/wallet/waystone/regtest/prepare'" "$test_js" || fail "wallet_regtest_forward: prepare route pin missing"
grep -Fq "'/v1/wallet/waystone/regtest/verify'" "$test_js" || fail "wallet_regtest_forward: verify route pin missing"
for live in address faucet account prepare submit; do
  grep -Fq "'/v1/wallet/waystone/regtest/live/${live}'" "$test_js" || fail "wallet_regtest_forward: live ${live} route pin missing"
done
grep -Fq "'ab'.repeat(50000)" "$test_js" || fail "wallet_regtest_forward: large submit body pin missing"
grep -Fq 'WALLET_LARGE_BODY, WALLET_MALFORMED_BODY]' "$test_js" || fail "wallet_regtest_forward: large submit body not used"
grep -Fq "bodies: ['{\"to\":\"bcrt1pexample\",\"amount\":5000}', WALLET_MALFORMED_BODY]," "$test_js" || fail "wallet_regtest_forward: malformed body not used for live prepare"
grep -Fq "bodies: ['{\"signedTx\":\"0200000001aa\"}', WALLET_LARGE_BODY, WALLET_MALFORMED_BODY]," "$test_js" || fail "wallet_regtest_forward: malformed body not used for live submit"
grep -Fq 'never named' "$repo_root/CONTRIBUTING.md" || fail "unknown_forward: CONTRIBUTING must forbid naming unknown routes"
request_helper=$(sed -n '/^function request(port, method, urlPath, body, headers) {$/,/^}$/p' "$test_js")
[ -n "$request_helper" ] || fail "known_local: the request helper of the pin tests is missing"
if grep -Eq 'Date\.now|performance\.now|hrtime' <<<"$request_helper"; then
  fail "known_local: the request helper must take no time (the measurement of the response times alone judges the maximum)"
fi
grep -q 'ttl_expire' "$test_js" || fail "ttl_expire: pin missing"
grep -Fq "CACHE_TTL_MS = '2000'" "$test_js" || fail "ttl_expire: CACHE_TTL_MS pin missing"
grep -Fq 'empty: true' "$upstream_client" || fail "empty_body_cache: empty upstream body must be cached as empty"
grep -Fq 'orFallback(process.env.CACHE_TTL_MS, 300000)' "$config_ts" || fail "cache_ttl_default: 5 minutes missing"
grep -q 'upstream_status' "$test_js" || fail "upstream_status: pin missing"
grep -Fq 'orFallback(process.env.UPSTREAM_STALE_MS, 30000)' "$config_ts" || fail "upstream_status: stale default missing"
grep -Fq 'orFallback(process.env.UPSTREAM_CHECK_INTERVAL_MS, 10000)' "$config_ts" || fail "upstream_status: interval default missing"
grep -Fq "{ name: 'backend', url: config.backendUrl }," "$upstream_status" || fail "upstream_status: backend check missing"
grep -Fq "getUpstreamJson(check.url, '/version')" "$upstream_status" || fail "upstream_status: probe must read the upstream /version"
grep -Fq 'setInterval(this.checkUpstreams.bind(this), this.config.upstreamCheckIntervalMs).unref();' "$upstream_status" || fail "upstream_status: probe must run in the background"
grep -Fq 'commit: commitFrom(process.env.GIT_COMMIT),' "$config_ts" || fail "version_commit: /version must report GIT_COMMIT"
grep -Fq 'return { commit: this.config.commit, startedAt: this.config.startedAt,' "$upstream_status" || fail "version_commit: localVersion must report the build commit and the start time"
grep -q 'version_commit' "$test_js" || fail "version_commit: pin missing"
grep -Fxq 'ARG GIT_COMMIT=""' "$repo_root/Dockerfile" || fail "version_commit: Dockerfile must take the build argument GIT_COMMIT"
grep -Fxq 'ENV GIT_COMMIT=${GIT_COMMIT}' "$repo_root/Dockerfile" || fail "version_commit: Dockerfile must pass GIT_COMMIT to the process"
grep -Fxq 'LABEL org.opencontainers.image.revision=${GIT_COMMIT}' "$repo_root/Dockerfile" || fail "version_commit: Dockerfile must label the image with GIT_COMMIT"

c8rc="$repo_root/.c8rc.json"
[ -f "$c8rc" ] || fail "coverage_100: missing .c8rc.json"
grep -q '"lines": 100' "$c8rc" || fail "coverage_100: lines 100 missing from .c8rc.json"
grep -q '"functions": 100' "$c8rc" || fail "coverage_100: functions 100 missing from .c8rc.json"
grep -q '"branches": 100' "$c8rc" || fail "coverage_100: branches 100 missing from .c8rc.json"
grep -q '"statements": 100' "$c8rc" || fail "coverage_100: statements 100 missing from .c8rc.json"
grep -q '"all": true' "$c8rc" || fail "coverage_all: all missing from .c8rc.json"
grep -Fq '"include": ["dist/**/*.js"]' "$c8rc" || fail "coverage_all: include dist/**/*.js (every compiled src/ file) missing from .c8rc.json"
grep -Fq '"test/**"' "$c8rc" || fail "coverage_all: test exclude missing from .c8rc.json"
grep -Fq '"coverage/**"' "$c8rc" || fail "coverage_all: coverage exclude missing from .c8rc.json"
grep -Fq '"node_modules/**"' "$c8rc" || fail "coverage_all: node_modules exclude missing from .c8rc.json"
grep -Fq '"exclude": ["test/**", "coverage/**", "node_modules/**", "scripts/**", "packages/**"],' "$c8rc" || fail "coverage_all: the exclude list must stay test, coverage, node_modules, scripts and packages only"
grep -Fq '"sourceMap": true' "$repo_root/tsconfig.json" || fail "coverage_all: source maps are needed to report src/*.ts"
grep -Fq '"rootDir": "src"' "$repo_root/tsconfig.json" || fail "coverage_all: every production source file must live in src/"
grep -Fq '"outDir": "dist"' "$repo_root/tsconfig.json" || fail "coverage_all: compiled output must be dist/"
if find "$repo_root" -maxdepth 1 -name '*.js' | grep -q .; then
  fail "coverage_all: production code lives in src/, not as a .js file in the repository root"
fi
grep -q '"c8"' "$pkg" || fail "coverage_100: c8 missing from package.json"
grep -q 'npm ci' "$wf" || fail "coverage_100: CI must npm ci"
grep -q 'package-lock.json' "$repo_root/Dockerfile" || fail "coverage_100: image must use lockfile"
grep -q 'npm ci --omit=dev' "$repo_root/Dockerfile" || fail "coverage_100: image must npm ci omit dev"
grep -q 'require.main === module' "$main_ts" || fail "boot only when main"
[ "$(grep -rhoE 'MAX_RESPONSE_MS = [0-9]+;' "$src")" = 'MAX_RESPONSE_MS = 500;' ] || fail "max_response: src/config/response-time.ts must be the one place with the default maximum"
grep -Fq 'export const DEFAULT_MAX_RESPONSE_MS = 500;' "$response_time_ts" || fail "max_response: the default maximum is missing"
grep -q 'response deadline exceeded' "$deadline_ts" || fail "max_response: deadline 503 missing"
grep -Fq 'requestTimeoutMs: outboundTimeoutMs(' "$config_ts" || fail "max_response: REQUEST_TIMEOUT_MS must cap at the default maximum"
grep -Fq 'if (!Number.isFinite(n) || n <= 0)' "$config_ts" || fail "max_response: outbound timeout 0/NaN must not disable the cap"
grep -Fq 'DB_CONNECTION_TIMEOUT_MS = DEFAULT_MAX_RESPONSE_MS;' "$data_source_ts" || fail "max_response: pool acquire must keep to the default maximum"
grep -Fq 'connectionTimeoutMillis: DB_CONNECTION_TIMEOUT_MS,' "$data_source_ts" || fail "max_response: pool acquire must use its limit"
grep -Fq 'orFallback(process.env.REQUEST_TIMEOUT_MS, DEFAULT_MAX_RESPONSE_MS)' "$config_ts" || fail "REQUEST_TIMEOUT_MS default cap"
grep -Fq 'attachResponseBudget(req, res, maxResponseMs(requestTime.endpoint));' "$front_server" || fail "max_response: a known route must get the maximum of its endpoint as deadline"
grep -Fq 'isKnownLocalRequest(req: RequestLine): boolean {' "$swagger_allowlist" || fail "known_local: must distinguish known GET routes from unknown"
if ! grep -Fq 'proxy(req: http.IncomingMessage, res: http.ServerResponse, onWait?: () => void): void {' "$forward_ts"; then
  fail "unknown_forward: unknown requests must be forwarded"
fi
grep -q 'req.pipe' "$forward_ts" || fail "unknown_forward: must pipe unknown requests outbound"
for cleanup in "res.on('finish', () => p.destroy());" "res.on('close', () => p.destroy());" "req.on('aborted', () => p.destroy());"; do
  grep -Fq "$cleanup" "$wallet_ts" || fail "wallet_forward: $wallet_ts must destroy the upstream request when the client goes away ($cleanup)"
done
# The backend forward also marks a client that went away (client_gone_quiet),
# so its close and aborted handlers are blocks that end with p.destroy().
grep -Fq "res.on('finish', () => p.destroy());" "$forward_ts" || fail "unknown_forward: $forward_ts must destroy the upstream request when the response finished"
for handler in "res.on('close', () => {" "req.on('aborted', () => {"; do
  awk -v h="$handler" 'index($0, h) { inside = 1; next } inside && /^    }\);$/ { exit } inside && /^      p\.destroy\(\);$/ { found = 1 } END { exit !found }' "$forward_ts" \
    || fail "unknown_forward: $forward_ts must destroy the upstream request when the client goes away ($handler ... p.destroy())"
done
for pin in "expectUpstreamDestroyed('unknown_forward finish'" "expectUpstreamDestroyed('unknown_forward close'" "expectUpstreamDestroyed('unknown_forward aborted'" "expectUpstreamDestroyed('wallet_forward finish'" "expectUpstreamDestroyed('wallet_forward close'" "expectUpstreamDestroyed('wallet_forward aborted'"; do
  grep -Fq "$pin" "$test_js" || fail "unknown_forward/wallet_forward: client-gone pin missing ($pin)"
done
grep -q 'net.connect' "$forward_ts" || fail "unknown_forward: upgrades must be tunnelled"
grep -Fq "this.server.on('upgrade', (req, socket, head) => this.handleUpgrade(req, socket, head));" "$front_server" || fail "known_local: upgrades must go through handleUpgrade"
if ! awk '/^  handleUpgrade\(/,/^  }$/' "$front_server" | grep -q 'isKnownLocalRequest'; then
  fail "known_local: listed upgrades must not be tunnelled"
fi
# Forwarded requests bypass Nest: the raw request listener forwards before
# the request is handed to the Nest (Express) handler, and Nest adds no body
# parser, x-powered-by or ETag of its own.
handle_request=$(awk '/^  handleRequest\(/,/^  }$/' "$front_server")
echo "$handle_request" | grep -q 'this.walletForward.proxyWallet(req, res);' || fail "unknown_forward: wallet paths must be forwarded in the raw request listener"
echo "$handle_request" | grep -q 'this.backendForward.proxy(req, res, () => {' || fail "unknown_forward: unlisted requests must be forwarded in the raw request listener"
[ "$(echo "$handle_request" | grep -n 'this.backendForward.proxy(req, res, () => {' | cut -d: -f1)" -lt "$(echo "$handle_request" | grep -n 'getInstance()(req, res);' | cut -d: -f1)" ] || fail "unknown_forward: forwarding must happen before the request reaches Nest"
[ "$(echo "$handle_request" | grep -n 'attachResponseBudget(req, res, ' | cut -d: -f1)" -gt "$(echo "$handle_request" | grep -n 'this.backendForward.proxy(req, res, () => {' | cut -d: -f1)" ] || fail "max_response: the budget must not wrap forwarded requests"
grep -Fq 'http.createServer((req, res) => this.handleRequest(req, res));' "$front_server" || fail "unknown_forward: the raw request listener must be the server's only request handler"
grep -Fq 'bodyParser: false' "$app_ts" || fail "unknown_forward: Nest must not parse request bodies"
grep -Fq "disable('x-powered-by')" "$app_ts" || fail "known_local: Express must not add x-powered-by"
grep -Fq "disable('etag')" "$app_ts" || fail "known_local: Express must not add an ETag"
grep -Fq 'ERROR response exceeded' "$deadline_ts" || fail "max_response: production must ERROR-log a deadline miss"
grep -Fq 'DB_STATEMENT_TIMEOUT_MS = DEFAULT_MAX_RESPONSE_MS;' "$data_source_ts" || fail "max_response: every statement must keep to the default maximum"
grep -Fq 'statement_timeout: DB_STATEMENT_TIMEOUT_MS,' "$data_source_ts" || fail "max_response: every connection must start with its statement_timeout"
grep -q 'limit - 10' "$deadline_ts" || fail "max_response: fire before the maximum so the 503 still finishes within it"
src_has 'if (!canWrite(res)) return;' || fail "max_response: writers must refuse after the deadline"
grep -Fq 'if (!res.destroyed) req.destroy();' "$deadline_ts" || fail "max_response: deadline must cut an unfinished drain"
grep -Fq "connection: 'close'" "$deadline_ts" || fail "max_response: deadline 503 must close the connection"
src_has 'export function rejectUnserved' || fail "known_local: uncached known GETs must 503 not served"
grep -q 'refreshCache' "$cache_refresh" || fail "known_local: GET cache must fill off the request path"
src_has "GET /v1/statistic/status" || fail "known_local: statistic status must fan-out from the list root"
src_has 'export function embeddedStatisticStatus' || fail "known_local: statistic status fan-out helper missing"
grep -Fq "location: 'swagger'" "$listed_controller" || fail "known_local: GET / must 302 to swagger"
grep -Fq 'const roots = [...CACHE_PREFIXES];' "$cache_refresh" || fail "known_local: background refresh must not include GET /"
grep -Fq 'cacheRefreshPaths(): string[] {' "$cache_refresh" || fail "known_local: GET cache refresh set must include roots and listed swagger paths"
grep -Fq "req.method !== 'GET' && req.method !== 'HEAD'" "$swagger_allowlist" || fail "known_local: GET and HEAD must be listed and cacheable"
grep -Fq "startsWith(prefix + '/')" "$allowlist_ts" || fail "known_local: CACHE_PREFIXES must scope nested paths for the swagger allowlist"
grep -Fq 'isLocallyFilledPath(path: string): boolean {' "$swagger_allowlist" || fail "nested_unfillable_forward: listed check must be limited to paths this process can fill"
grep -Fq 'return this.isLocallyFilledPath(url);' "$swagger_allowlist" || fail "nested_unfillable_forward: isKnownLocalRequest must use isLocallyFilledPath"
grep -Fq 'return this.swaggerListsGet(p);' "$swagger_allowlist" || fail "nested_unfillable_forward: nested paths are listed only from the loaded swagger snapshot"
grep -Fq "'/v1/statistic/status'," "$allowlist_ts" || fail "nested_unfillable_forward: derived statistic status must be enumerated"
grep -q 'nested_unfillable_forward' "$test_js" || fail "nested_unfillable_forward: pin missing"
grep -Fq 'otherwise forwarded' "$repo_root/README.md" || fail "nested_unfillable_forward: README must say unfillable nested paths are forwarded"
grep -Fq 'otherwise forwarded' "$repo_root/CONTRIBUTING.md" || fail "nested_unfillable_forward: CONTRIBUTING must say unfillable nested paths are forwarded"
grep -Fq "if ((req.headers.authorization ?? '').trim() !== '') return false;" "$swagger_allowlist" || fail "listed_auth_query_forward: a non-empty Authorization header must make a listed request unlisted; an empty or whitespace-only one counts as absent"
if grep -Fq 'req.headers.authorization !== undefined' "$swagger_allowlist"; then
  fail "listed_auth_query_forward: an empty Authorization header must not make a listed request unlisted"
fi
grep -Fq "url.includes('?')" "$swagger_allowlist" || fail "listed_auth_query_forward: a query string must make a listed request unlisted"
if src_has 'function swaggerHtml'; then
  fail "listed_auth_query_forward: swagger HTML must not be served locally"
fi
if src_has "'/v1/app'"; then
  fail "listed_auth_query_forward: /v1/app must not be listed"
fi
if src_has 'return isCacheable(req)' || src_has 'return this.isCacheable(req)'; then
  fail "known_local: listed check must not reuse isCacheable"
fi
grep -Fq "if (!this.allowlist.isKnownLocalRequest(req))" "$front_server" || fail "known_local: budget must not wrap forwarded requests"
grep -Fq "forbidden** to" "$repo_root/CONTRIBUTING.md" || fail "known_local: CONTRIBUTING must forbid waiting on the backend for known routes"
grep -Fq "no** deadline" "$repo_root/CONTRIBUTING.md" || fail "unknown_forward: CONTRIBUTING must say forwarded requests have no deadline in this process"
rule_doc="$repo_root/docs/response-time-rule.md"
test -f "$rule_doc" || fail "max_response: docs/response-time-rule.md missing"
[ ! -e "$repo_root/docs/100-ms-rule.md" ] || fail "max_response: the rule stands in docs/response-time-rule.md alone"
for doc in README.md CONTRIBUTING.md REVIEW.md docs/target.md docs/wallet-login-metrics.md; do
  if grep -Eq '100-ms-(rule|inventory)|100 ?ms (rule|bound|budget)' "$repo_root/$doc"; then
    fail "max_response: $doc must not name the former bound"
  fi
done
grep -Fq 'Those routes are **not** endpoints of this process; they belong to the upstream HTTP backend.' "$repo_root/CONTRIBUTING.md" || fail "unknown_forward: CONTRIBUTING process bullet must say those routes are not endpoints of this process"
grep -Fq 'Forwarding an unknown route does not make it a listed route.' "$repo_root/CONTRIBUTING.md" || fail "unknown_forward: CONTRIBUTING process bullet must say forwarding an unknown route does not list it"
grep -Fq 'Unlisted traffic is forwarded to the upstream HTTP backend and is **not** an endpoint of this process.' "$repo_root/README.md" || fail "unknown_forward: README must say unlisted routes are not this process"
grep -Fq 'Those routes belong to the upstream HTTP backend, not to this process.' "$repo_root/README.md" || fail "unknown_forward: README local-answers must say those routes belong to the upstream HTTP backend"
grep -Fq 'never forwarded' "$repo_root/README.md" || fail "known_local: README must say listed routes are never forwarded"
target_doc="$repo_root/docs/target.md"
test -f "$target_doc" || fail "target: docs/target.md missing"
grep -Fq 'docs/target.md' "$repo_root/README.md" || fail "target: README must link docs/target.md"
grep -Fq "Today, listed routes are answered here and unlisted traffic is forwarded. An endpoint keeps today's rules until that endpoint has moved." "$target_doc" || fail "target: today's rules stay until an endpoint moves"
grep -Fq 'Every customer API endpoint will be answered by this process.' "$target_doc" || fail "target: customer endpoints are answered here"
grep -Fq 'Endpoints move one at a time.' "$target_doc" || fail "target: endpoints move one at a time"
grep -Fq 'A customer endpoint does not stay on the upstream as the lasting place that answers it.' "$target_doc" || fail "target: a customer endpoint does not stay on the upstream"
grep -Fq 'Staff and operator tools are not customer endpoints.' "$target_doc" || fail "target: staff tools are not customer endpoints"
grep -Fq 'This repository does not name them.' "$target_doc" || fail "target: staff tools are not named"
grep -Fq 'They move later to a separate staff API, which is not this process.' "$target_doc" || fail "target: staff tools move to a separate staff API"
grep -Fq 'This process reads and writes the backend database directly.' "$target_doc" || fail "target: direct database access"
grep -Fq 'There is no read copy per instance and no write log.' "$target_doc" || fail "target: no read copy and no write log"
grep -Fq 'A write that changes only rows of this database and fits in the time budget is done in the request itself' "$target_doc" || fail "target: fast local writes are synchronous"
grep -Fq 'The call validates the request and stores a command in the database in the same transaction, and answers at once with the ID of that command.' "$target_doc" || fail "target: slow or external work becomes a command"
grep -Fq 'A client sends an idempotency key, so a retry never runs a command twice.' "$target_doc" || fail "target: commands are idempotent"
grep -Fq 'The worker, a background process of the backend, executes each command once and stores its result in the database.' "$target_doc" || fail "target: the worker executes each command once"
grep -Fq 'This process never calls an outside service.' "$target_doc" || fail "target: no outside call from this process"
grep -Fq 'Money moves only when the worker executes a command.' "$target_doc" || fail "target: money moves only in the worker"
grep -Fq 'A client follows its command through two generic endpoints of this process, the same for every command.' "$target_doc" || fail "target: one generic status and wait endpoint"
grep -Fq 'A customer call finishes within the maximum response time of its endpoint' "$target_doc" || fail "target: customer calls finish within the maximum of their endpoint"
grep -Fq 'The call needs only this process and the database.' "$target_doc" || fail "target: calls need only this process and the database"
grep -Fq 'It does not wait on the upstream for that answer.' "$target_doc" || fail "target: the call does not wait on the upstream"
grep -Fq 'A route that stays open while it waits for an event is an endpoint with a row of its own whose maximum covers its documented wait.' "$target_doc" || fail "target: a waiting endpoint has a maximum of its own"
grep -Fq 'An update of the backend or of the worker is not visible to the customer.' "$target_doc" || fail "target: backend and worker updates are invisible to customers"
grep -Fq 'While the worker is down, a new command stays in the database as `pending` and is executed when the worker runs again.' "$target_doc" || fail "target: commands wait for the worker"
grep -Fq 'What one endpoint does when such a value is too old is decided by that endpoint' "$target_doc" || fail "target: each endpoint decides about stale values"
grep -Fq 'A restart of the database itself stays visible to customers.' "$target_doc" || fail "target: a database restart stays visible"
grep -Fq 'Two instances of this process come later' "$target_doc" || fail "target: two instances come later"
grep -Fq 'if one instance restarts, the other keeps answering.' "$target_doc" || fail "target: the other instance keeps answering"
for gone in 'Two instances of this process run at the same time.' 'The read copy is a full copy of the upstream database.' 'The write log only accepts commands.' 'A sync carries those rows to the upstream.' 'The call reads and writes only the local databases on the machine where this process runs.' 'An update or an outage of the upstream or of the worker is not visible to the customer.'; do
  if grep -Fq "$gone" "$target_doc"; then
    fail "target: superseded sentence still present: $gone"
  fi
done
grep -Fq 'must **never wait** on `BACKEND_URL`' "$repo_root/CONTRIBUTING.md" || fail "known_local: listed requests must never wait on BACKEND_URL"
grep -Fq 'Forwarding a listed route is a hard fail' "$repo_root/REVIEW.md" || fail "known_local: REVIEW must fail listed forwarding"
grep -q 'Unknown routes' "$repo_root/REVIEW.md" || fail "unknown_forward: REVIEW must require forwarding unknown routes"
grep -Fq 'They are not endpoints of this process; they belong to the upstream HTTP backend.' "$repo_root/REVIEW.md" || fail "unknown_forward: REVIEW must say unknown routes are not endpoints of this process"
grep -q 'forbidden' "$repo_root/CONTRIBUTING.md" || fail "max_response: CONTRIBUTING must forbid code that cannot meet the maximum on known routes"
grep -q 'ERROR' "$repo_root/CONTRIBUTING.md" || fail "max_response: CONTRIBUTING must require an ERROR log on a deadline miss"
grep -q 'FRONT_API_EXIT_AFTER_BOOT=1' "$repo_root/test/run-main-coverage.sh" || fail "coverage_100: require.main collection missing"
grep -Fq 'node dist/main.js' "$repo_root/test/run-main-coverage.sh" || fail "coverage_100: require.main collection must run the compiled entry"
grep -q 'coverage:report' "$pkg" || fail "coverage_100: coverage:report script missing"
grep -q -- '--check-coverage' "$pkg" || fail "coverage_100: check-coverage missing from package.json"

grep -Fq '"start": "node scripts/start-local.js"' "$repo_root/package.json" || fail "local_start: package.json must define npm start"
grep -Fq '"prestart": "npm run build"' "$repo_root/package.json" || fail "local_start: npm start must build dist/ first"
test -f "$repo_root/scripts/start-local.js" || fail "local_start: scripts/start-local.js missing"
test -f "$repo_root/scripts/local-backend.js" || fail "local_start: scripts/local-backend.js missing"
grep -Fq '"scripts/**"' "$repo_root/.c8rc.json" || fail "local_start: scripts must be excluded from production coverage"
if grep -q scripts "$repo_root/Dockerfile"; then fail "local_start: Dockerfile must not copy scripts/"; fi
grep -Fq 'npm start' "$repo_root/README.md" || fail "local_start: README must document npm start"
grep -Fq 'npm start' "$repo_root/CONTRIBUTING.md" || fail "local_start: CONTRIBUTING must document npm start"
grep -Fq 'scripts/**' "$repo_root/CONTRIBUTING.md" || fail "local_start: CONTRIBUTING must document scripts coverage"
if grep -rEq 'createLocalBackend|shouldStartLocalBackend|applyLocalDefaults' "$src"; then
  fail "local_start: stub helpers must not be added to production code in src/"
fi
test -f "$repo_root/test/local-start.test.js" || fail "local_start: test/local-start.test.js missing"

features_ts="$src/feature/features.ts"
feature_service="$src/feature/feature.service.ts"
features_test="$repo_root/test/features.test.js"
test -f "$features_ts" || fail "feature_config: src/feature/features.ts missing"
test -f "$feature_service" || fail "feature_config: src/feature/feature.service.ts missing"
test -f "$features_test" || fail "feature_config: test/features.test.js missing"
for env in loc dev stg prd test; do
  test -f "$repo_root/config/features/${env}.json" || fail "feature_config: config/features/${env}.json missing"
done
grep -Fq "const FEATURE_ENVIRONMENTS = ['loc', 'dev', 'stg', 'prd', 'test'];" "$features_ts" || fail "feature_config: environment list changed"
grep -Fq 'test.json must switch every feature on' "$features_test" || fail "feature_config: the test switch set must turn every feature on"
grep -Fq 'selectFeatureConfig(process.env.FEATURE_ENV)' "$main_ts" || fail "feature_config: src/main.ts must select the configuration once from FEATURE_ENV"
[ "$(grep -c 'selectFeatureConfig(' "$main_ts")" -eq 1 ] || fail "feature_config: src/main.ts must select the configuration exactly once"
[ "$(grep -rl 'selectFeatureConfig(' "$src" | grep -vxF -e "$main_ts" -e "$features_ts" | wc -l)" -eq 0 ] || fail "feature_config: only src/main.ts may select the configuration"
[ "$(grep -c 'createFeatureAccessor(' "$feature_service")" -eq 1 ] || fail "feature_config: FeatureService must create exactly one accessor"
[ "$(grep -rl 'createFeatureAccessor(' "$src" | grep -vxF -e "$feature_service" -e "$features_ts" | wc -l)" -eq 0 ] || fail "feature_config: only FeatureService may create an accessor"
if grep -rlE 'config/features|readFeatureConfig|readFileSync' "$src" | grep -vxF "$features_ts" | grep -q .; then
  fail "feature_config: production code must read switches only through the accessor, never the files"
fi
grep -Fxq 'COPY src ./src' "$repo_root/Dockerfile" || fail "feature_config: image build must compile src/ (with src/feature/features.ts)"
grep -Fxq 'COPY --from=0 /app/dist ./dist' "$repo_root/Dockerfile" || fail "feature_config: image must contain the compiled dist/"
grep -Fxq 'COPY config/features ./config/features' "$repo_root/Dockerfile" || fail "feature_config: image must contain config/features"
if grep -Eq '^config|^features|^src' "$repo_root/.dockerignore"; then
  fail "feature_config: .dockerignore must not drop the feature configuration or the sources"
fi
grep -Fq '`FEATURE_ENV`' "$repo_root/README.md" || fail "feature_config: README must name FEATURE_ENV"
grep -Fq 'the DFX feature configuration model' "$repo_root/CONTRIBUTING.md" || fail "feature_config: CONTRIBUTING must describe the feature configuration"

# db_routes: read-only TypeORM entities on the core base classes, no schema
# changes, the core mappers with an explicit projection and the upstream's
# unordered query, the feature as upper bound, the env list only narrowing,
# and a request path that never waits on the database.
grep -Fq "@Entity('country')" "$entities_ts" || fail "db_routes: CountryEntity must be declared on table country"
grep -Fq 'class CountryEntity extends CountryBase {}' "$entities_ts" || fail "db_routes: CountryEntity must extend CountryBase of @dfx.swiss/api-core"
grep -Fq "@Entity('language')" "$entities_ts" || fail "db_routes: LanguageEntity must be declared on table language"
grep -Fq 'class LanguageEntity extends LanguageBase {}' "$entities_ts" || fail "db_routes: LanguageEntity must extend LanguageBase of @dfx.swiss/api-core"
grep -Fq 'synchronize: false,' "$data_source_ts" || fail "db_routes: the database must never be synchronized"
grep -Fq 'migrationsRun: false,' "$data_source_ts" || fail "db_routes: no migration may run"
grep -Fq 'migrations: [],' "$data_source_ts" || fail "db_routes: no migration may be registered"
grep -Fq 'max: 4,' "$data_source_ts" || fail "db_routes: the pool holds at most 4 connections"
grep -Fq 'SQL_HOST set but SQL_PORT/SQL_DB/SQL_USERNAME/SQL_PASSWORD missing' "$data_source_ts" || fail "db_routes: an incomplete SQL_* set must stop the boot"
grep -Fq 'selectColumns<CountryEntity>(COUNTRY_DTO_COLUMNS)' "$db_routes_ts" || fail "db_routes: the country read must select exactly COUNTRY_DTO_COLUMNS"
grep -Fq 'CountryDtoMapper.entitiesToDto(' "$db_routes_ts" || fail "db_routes: the country body must come from the core mapper"
grep -Fq 'LanguageDtoMapper.entitiesToDto(' "$db_routes_ts" || fail "db_routes: the language body must come from the core mapper"
if grep -Eq 'order:|orderBy\(' "$db_routes_ts"; then
  fail "db_routes: the reads must keep the upstream's unordered query (no order)"
fi
if grep -rEq "from 'pg'|require\('pg'\)|SET statement_timeout" "$src"; then
  fail "db_routes: the raw pg read is replaced by the TypeORM data source"
fi
grep -Fq "export const DB_MASTER_DATA_FEATURE = 'dbMasterData';" "$db_read_ts" || fail "db_routes: the feature dbMasterData must gate the database routes"
grep -Fq 'selectDbRoutes(features.isFeatureEnabled(DB_MASTER_DATA_FEATURE), dataSource !== null, config.dbRoutes)' "$db_read_ts" || fail "db_routes: feature, database and FRONT_API_DB_ROUTES must select the routes"
grep -Fq "if (!featureOn) return { routes: [], ignored, reason: 'feature dbMasterData off' };" "$db_routes_ts" || fail "db_routes: the list must never switch on a route while the feature is off"
grep -Fq "dbRoutes: orFallback(process.env.FRONT_API_DB_ROUTES, '')," "$config_ts" || fail "db_routes: FRONT_API_DB_ROUTES unset must name no route"
grep -Fq 'dbRefreshMs: +(orFallback(process.env.FRONT_API_DB_REFRESH_MS, 30000)),' "$config_ts" || fail "db_routes: background read every 30 s by default"
grep -Fq 'if (now - snapshot.readAt > this.config.cacheTtlMs) return null;' "$db_read_ts" || fail "db_routes: a database body older than CACHE_TTL_MS must not be served"
grep -Fq 'setInterval(() => void this.refresh(), this.config.dbRefreshMs).unref();' "$db_read_ts" || fail "db_routes: the database is read in the background only"
grep -Fq 'this.dbRead.startBackgroundRefresh();' "$front_server" || fail "db_routes: the background read starts after listen"
answer_listed=$(awk '/^  answerListed\(/,/^  }$/' "$listed_controller")
[ "$(echo "$answer_listed" | grep -n 'this.dbRead.servesPath(path)' | cut -d: -f1)" -lt "$(echo "$answer_listed" | grep -n 'this.listedCache.getCached(key)' | cut -d: -f1)" ] || fail "db_routes: a database route must not answer from the upstream cache"
echo "$answer_listed" | grep -Fq "sendJson(res, 200, body, 'db');" || fail "db_routes: database answers carry x-front-api: db"
if echo "$answer_listed" | grep -Eq 'await|\.then\('; then
  fail "db_routes: a request must never wait on the database"
fi
grep -Fq 'const buf = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body, null, 2) ' "$src/http/response.ts" || fail "db_routes: a serialized body must be sent byte for byte (compact like the upstream)"
grep -Fq '"typeorm": "0.3.27"' "$pkg" || fail "db_routes: typeorm must be 0.3.27 like the core peer"
grep -Fq '"@dfx.swiss/api-core": "0.5.0"' "$pkg" || fail "db_routes: the process must depend on the core package"
grep -Fq '`FRONT_API_DB_ROUTES`' "$repo_root/README.md" || fail "db_routes: README must document FRONT_API_DB_ROUTES"
grep -Fq 'only narrow' "$repo_root/README.md" || fail "db_routes: README must say the list only narrows the feature"
grep -Fq 'Database routes' "$repo_root/CONTRIBUTING.md" || fail "db_routes: CONTRIBUTING must state the rules of the database routes"
test -f "$repo_root/test/db-routes.test.js" || fail "db_routes: test/db-routes.test.js missing"
# The shadow comparison is tooling under test/ (outside the coverage gate and
# the image, like scripts/) and compares all four master-data prefixes.
shadow_js="$repo_root/test/shadow/compare-master-data.js"
test -f "$shadow_js" || fail "db_routes: test/shadow/compare-master-data.js missing"
grep -Fq "const PREFIXES = ['/v1/asset', '/v1/fiat', '/v1/country', '/v1/language'];" "$shadow_js" || fail "db_routes: the shadow comparison must cover asset, fiat, country and language"
grep -Fq "'/swagger-json'" "$shadow_js" || fail "db_routes: the shadow comparison must read the nested paths from the upstream swagger snapshot"
grep -Fq 'test/shadow/' "$repo_root/CONTRIBUTING.md" || fail "db_routes: CONTRIBUTING must document the shadow tooling exclude"
if grep -q 'test' "$repo_root/Dockerfile"; then fail "db_routes: the image must not contain test/ (shadow tooling)"; fi
# db_routes_pg: the integration test against a real Postgres is the heavy run
# `db routes pg` of test/heavy-runs.json, which runs outside the CI only. This
# script never starts it, and the light job test.yml has no service.
if grep -Eq '^\s+(services|container):' "$wf"; then fail "db_routes_pg: the light job test.yml must not start a service"; fi
test -f "$repo_root/test/db-routes.pg.test.js" || fail "db_routes_pg: test/db-routes.pg.test.js missing"
grep -Fq '"test/db-routes.pg.test.js"' "$repo_root/test/heavy-runs.json" || fail "db_routes_pg: test/heavy-runs.json must run test/db-routes.pg.test.js"
# The image builds and contains the core package the process loads.
grep -Fxq 'COPY packages/core ./packages/core' "$repo_root/Dockerfile" || fail "db_routes: the image build must build packages/core"
grep -Fxq 'COPY --from=0 /app/packages/core/dist ./packages/core/dist' "$repo_root/Dockerfile" || fail "db_routes: the image must contain the built core package"

shutdown_ts="$src/shutdown/shutdown.service.ts"
shutdown_test="$repo_root/test/shutdown.test.js"
test -f "$shutdown_ts" || fail "graceful_shutdown: src/shutdown/shutdown.service.ts missing"
test -f "$shutdown_test" || fail "graceful_shutdown: test/shutdown.test.js missing"
grep -Fq 'orFallback(process.env.SHUTDOWN_GRACE_MS, 5000)' "$config_ts" || fail "graceful_shutdown: SHUTDOWN_GRACE_MS default 5000 missing"
grep -Fq "export const SHUTDOWN_SIGNALS = ['SIGTERM', 'SIGINT'];" "$shutdown_ts" || fail "graceful_shutdown: SIGTERM and SIGINT must be handled"
grep -Fq 'app.get(ShutdownService).install();' "$main_ts" || fail "graceful_shutdown: src/main.ts must install the signal handlers"
if grep -Eq 'server\.close\(|server\.closeIdleConnections\(' "$shutdown_ts"; then
  fail "graceful_shutdown: http.Server.close()/closeIdleConnections() destroy just-accepted connections; use FrontServerService.stopListening()/closeIdleConnections()"
fi
grep -Fq 'setImmediate(() => NetServer.prototype.close.call(this.server));' "$front_server" || fail "graceful_shutdown: the listener must close without destroying connections"
grep -Fq 'if (state.active === 0 && state.bytesAtIdle === socket.bytesRead && !socket.writableEnded) socket.destroy();' "$front_server" || fail "graceful_shutdown: only a connection that served a request, received nothing since and is not ended is idle"
grep -Fq "fail('a wallet login ' + method + ' during the drain must be answered locally with Connection: close: '" "$shutdown_test" || fail "graceful_shutdown: local answers of the wallet login records must carry Connection: close during the drain"
grep -Fq 'export const SHUTDOWN_QUIET_MS = 100;' "$shutdown_ts" || fail "graceful_shutdown: quiet window of 100 ms missing"
grep -Fq 'if (!closing && front.inFlight === 0 && Date.now() - front.lastActivityAt >= SHUTDOWN_QUIET_MS) {' "$shutdown_ts" || fail "graceful_shutdown: a single instance keeps listening until the quiet window"
grep -Fq 'if (this.draining) closeConnectionAfter(res);' "$front_server" || fail "graceful_shutdown: responses during the drain must carry Connection: close"
grep -Fq "writeHead(status, { ...headers, connection: 'close' })" "$front_server" || fail "graceful_shutdown: Connection: close must win over a forwarded connection header"
grep -Fq 'if (forced) server.closeAllConnections();' "$shutdown_ts" || fail "graceful_shutdown: connections open after the grace must be cut"
grep -Fq 'void this.dbRead.stopBackgroundRefresh();' "$shutdown_ts" || fail "graceful_shutdown: the drain must stop the database read and close its pool"
grep -Fq 'await dataSource.destroy();' "$db_read_ts" || fail "graceful_shutdown: stopping the database read must close the connection pool"
grep -Fq 'streams += this.walletForward.endStreams();' "$shutdown_ts" || fail "graceful_shutdown: event streams started during the drain must be ended"
awk '/^  endStreams\(\): number \{$/,/^  \}$/' "$wallet_ts" | grep -Fq 'this.streams.delete(res);' || fail "graceful_shutdown: endStreams must remove each stream it ends, or a client that does not read is ended and counted on every tick"
grep -Fq 'SHUTDOWN_GRACE_MS' "$repo_root/README.md" || fail "graceful_shutdown: README must document SHUTDOWN_GRACE_MS"
grep -Fxq 'CMD ["node", "dist/main.js"]' "$repo_root/Dockerfile" || fail "graceful_shutdown: node must be the container's main process to get the signal"

cd "$repo_root"
if [ ! -d node_modules/c8 ] || [ ! -d node_modules/typescript ]; then
  npm ci
fi

npm run build || fail "coverage_100: npm run build failed"

# runs_to_end: Node ends with 0 also in the middle of a check, so every script
# test below starts through test/run-test.sh, which asks for its last line.
if bash "$repo_root/test/run-test.sh" 'ok' node -e 'new Promise(() => {}).then(() => console.log("ok"))' >/dev/null 2>&1; then
  fail "runs_to_end: a test that stops before its last line must fail"
fi
if bash "$repo_root/test/run-test.sh" 'ok' node -e 'console.log("ok"); process.exit(3)' >/dev/null 2>&1; then
  fail "runs_to_end: a test that ends with an error must fail"
fi
bash "$repo_root/test/run-test.sh" 'ok' node -e 'console.log("ok")' >/dev/null || fail "runs_to_end: a test that ran to its end must pass"

bash "$repo_root/test/run-test.sh" 'ok front-api server' npx c8 --reporter=text --reporter=text-summary node test/server.test.js || fail "server tests failed"

bash "$repo_root/test/run-main-coverage.sh" || fail "require.main coverage run failed"

bash "$repo_root/test/run-test.sh" 'ok front-api features' npx c8 --clean=false --reporter=none node test/features.test.js || fail "feature_config: node test/features.test.js failed"

bash "$repo_root/test/run-test.sh" 'ok front-api db routes' npx c8 --clean=false --reporter=none node test/db-routes.test.js || fail "db_routes: node test/db-routes.test.js failed"


grep -F -A1 'handleRequest(req: http.IncomingMessage, res: http.ServerResponse): void {' "$front_server" | grep -Fq 'const requestTime = recordRequestTime(req, res);' || fail "request_time: every request must be recorded from its arrival"
bash "$repo_root/test/run-test.sh" 'ok request-time' npx c8 --clean=false --reporter=none node test/request-time.test.js || fail "request_time: node test/request-time.test.js failed"

bash "$repo_root/test/run-test.sh" 'ok proxy_cancel_retry' npx c8 --clean=false --reporter=none node "$retry_test_js" || fail "proxy_cancel_retry: node test/proxy-retry.test.js failed"

bash "$repo_root/test/run-test.sh" 'ok forward_headers' npx c8 --clean=false --reporter=none node "$forward_test_js" || fail "forward_headers: node test/forward-headers.test.js failed"

bash "$repo_root/test/run-test.sh" 'ok graceful_shutdown' npx c8 --clean=false --reporter=none node "$shutdown_test" || fail "graceful_shutdown: node test/shutdown.test.js failed"
metrics_dir="$src/wallet-login-metrics"
metrics_service="$metrics_dir/wallet-login-metrics.service.ts"
metrics_controller="$metrics_dir/wallet-login-metrics.controller.ts"
for f in "$metrics_dir/wallet-login-metrics.ts" "$metrics_service" "$metrics_controller" "$metrics_dir/wallet-login-metrics.module.ts"; do
  [ -f "$f" ] || fail "wallet_login_metrics: missing $f"
done
grep -Fq "if (!this.features.isFeatureEnabled('walletLoginMetrics')) return false;" "$metrics_service" || fail "wallet_login_metrics: the route must be answered only while the feature is on"
grep -Fq "console.error('wallet-login ' + JSON.stringify(record));" "$metrics_service" || fail "wallet_login_metrics: only the checked record may be logged"
if grep -Fq '|= "wallet-login "' "$repo_root/docs/wallet-login-metrics.md"; then fail "wallet_login_metrics: a query must filter on 'wallet-login {', the response-time record of an aborted request also holds 'wallet-login '"; fi
grep -Fq 'if (this.walletLoginMetrics.isWalletLoginMetricsRequest(req)) return true;' "$swagger_allowlist" || fail "wallet_login_metrics: the records path must be part of isKnownLocalRequest (budget, never forwarded while on)"
grep -Fq 'WalletLoginMetricsModule,' "$src/app.module.ts" || fail "wallet_login_metrics: the application must contain the module (the image compiles src/)"
bash "$repo_root/test/run-test.sh" 'ok wallet-login-metrics' npx c8 --clean=false --reporter=none node test/wallet-login-metrics.test.js || fail "wallet_login_metrics: node test/wallet-login-metrics.test.js failed"

npm run coverage:report || fail "coverage 100% gate failed"

bash "$repo_root/test/run-test.sh" 'ok local-start' node "$repo_root/test/local-start.test.js" || fail "local_start: node test/local-start.test.js failed"

# The run with every feature off starts the second one and prints its line first.
bash "$repo_root/test/run-test.sh" 'ok routing matrix walletLoginMetrics on' node "$repo_root/test/routing-matrix.test.js" || fail "routing_matrix: node test/routing-matrix.test.js failed"

# The shared core package (packages/core) has its own suite and 100% gate.
bash "$repo_root/test/core-suite.sh" || fail "core_package: bash test/core-suite.sh failed"

echo "ok front-api server"
