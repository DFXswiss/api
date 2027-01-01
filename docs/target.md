# Target

This page is the target. It is not what the process does today. Today, listed routes are answered here and unlisted traffic is forwarded. An endpoint keeps today's rules until that endpoint has moved. The exception today is `/v1/wallet` and `/v1/wallet/`, which are forwarded to `WALLET_API_URL`, or answered 503 when that URL is missing.

## Customer endpoints

Every customer API endpoint will be answered by this process. Endpoints move one at a time. An endpoint moves only when a live test checks its use in the app around the clock ([CONTRIBUTING.md](../CONTRIBUTING.md#live-test-before-an-endpoint-moves-here)). A customer endpoint does not stay on the upstream as the lasting place that answers it.

Staff and operator tools are not customer endpoints. This repository does not name them. They move later to a separate staff API, which is not this process.

## One database

This process reads and writes the backend database directly. There is no read copy per instance and no write log. Every read selects the fields it needs and nothing more.

A write that changes only rows of this database and fits in the time budget is done in the request itself, for example a profile setting. It needs no command.

## Commands

Work that needs anything outside the database, or more time than the budget allows, is not done here. Examples are a bank, a chain, an exchange, an identification provider or a mail. The call validates the request and stores a command in the database in the same transaction, and answers at once with the ID of that command. A client sends an idempotency key, so a retry never runs a command twice.

The worker, a background process of the backend, executes each command once and stores its result in the database. This process never calls an outside service. Money moves only when the worker executes a command.

A client follows its command through two generic endpoints of this process, the same for every command. The status endpoint answers at once with the state `pending`, `done` or `failed`, an error code when the state is `failed`, and a reference to the resource the command concerns. The wait endpoint holds the request until the command has finished or its timeout ends, and then answers like the status endpoint. The data itself comes from the endpoint of that resource, not from the command.

The finished command itself releases the wait endpoint: the database notifies this process when the result is stored. The endpoint never reads the status in a loop, and a client never asks the status endpoint at an interval.

Events from outside, such as an incoming payment, a chain confirmation or an identification result, follow the [hard rule on events](../CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based). The worker stores the new status, the database notifies this process immediately, and this process sends the event to the app on the event stream the app keeps open. The whole way takes less than one second. When that stream breaks, the app opens it again without the user and receives what it missed. The data itself comes from the endpoint of the resource.

## The maximum response time

A customer call finishes within the maximum response time of its endpoint, 500 ms by default ([response-time-rule.md](response-time-rule.md)). The call needs only this process and the database. It does not wait on the upstream for that answer.

A route that stays open while it waits for an event is an endpoint with a row of its own whose maximum covers its documented wait. The reason in that row names this nature. It logs its waiting time and answers with the current status when its timeout ends, never with an error because the worker has not finished the command.

## When the backend or the worker is down

An update of the backend or of the worker is not visible to the customer.

While the worker is down, a new command stays in the database as `pending` and is executed when the worker runs again. The customer sees `pending`, not an error.

Values the worker keeps current, such as prices, fees and limits, are read from the database. What one endpoint does when such a value is too old is decided by that endpoint, for example refusing a quote instead of computing it with an old price. There is no default value as a fallback.

A change of the database schema is rolled out in steps that work with the code of every service that runs at that moment: first add, then switch the code, then remove the old form. A restart of the database itself stays visible to customers.

## Later

Two instances of this process come later, once the customer endpoints are answered here. The public edge will then send each customer to one of them, and if one instance restarts, the other keeps answering.
