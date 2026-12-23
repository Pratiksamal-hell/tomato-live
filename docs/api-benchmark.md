# Testing dispatch through the public API

Can a rider discover an offer and a customer confirm delivery without the simulator reading any database tables? This client uses only HTTP and SSE. It does not import the server, query storage or inspect worker internals.

## Run one profile at a time

Follow the [setup instructions](../README.md) with Node 24, dedicated test storage, EVAL_ENABLED=true and the local mock payment secret in .env. Run `npm run check` and `npm start`. In a second terminal, start with the smoke check.

| Command | Orders | Riders | Scheduled creation window |
|---|---:|---:|---:|
| `npm run api:gps` | 0 | 100 | Three GPS rounds only |
| `npm run api:smoke` | 12 | 6 | 6 s |
| `node --env-file-if-exists=.env scripts/api-run.mjs intermediate` | 50 | 25 | 25 s |
| `node --env-file-if-exists=.env scripts/api-run.mjs medium` | 100 | 50 | 50 s |
| `node --env-file-if-exists=.env scripts/api-run.mjs large` | 200 | 75 | 100 s |
| `npm run api:demo` | 200 | 100 | 90 s |
| `npm run api:benchmark` | 300 | 100 | 100 s |

The default target is http://127.0.0.1:3000. A local API can still use hosted Neon and Upstash. Check quotas and isolate the data first. The recorded benchmark used 7,608 HTTP requests. Storage operations have different counts. A run writes synthetic users, payments and orders that remain in storage. On failure the client attempts to finish pickups or cancel outstanding orders. This is best effort.

For the project owner's deployment only, `npm run api:smoke -- --render` targets https://tomato-live-2wor.onrender.com. Set RENDER_PAYMENT_WEBHOOK_SECRET privately in the client environment to the evaluation webhook signing value. It is separate from the local payment secret. Redirects are disabled. After a successful smoke check, run `node scripts/api-run.mjs intermediate --render` once from the project root. It uses the same environment variable and fixed Render URL. After reviewing the intermediate report and storage usage, the next command is `node scripts/api-run.mjs medium --render`. The client also accepts the GPS-only check and the controlled large profile below. The owner may also invoke the full benchmark as described below. Hosted demo remains disabled. The evaluation hooks and published test signing value belong only on synthetic test infrastructure.

### Hosted GPS isolation

Run `node scripts/api-run.mjs gps --render` once against the dedicated Render evaluation service. No payment secret or local server is required. This writes synthetic actors and locations. Run alone and leave at least 60 seconds after the final update before another scenario.

The runner checks health and readiness, creates actors once, then schedules 100 riders at 0, 5 and 10 seconds with up to 50 requests in flight. It stops scheduling rounds after a failed round or an overrun. No orders, payment calls or offer polling are scheduled. Inspect the generated api-report JSON even on failure. Require pass true, 303 calls, 300 successful pings with 300 paired timings, zero orders and every round at most 5000 ms. Missing timings fail this diagnostic even if all writes succeed. Use startUtc and finishedUtc to compare with Render metrics. This test alone cannot establish mixed workload capacity.

### Measure the hosted run

Stop local servers that share the deployment’s storage. Wait at least 60 seconds after the previous simulation so its riders go offline. Check the Redis read and write totals before and after the run. The change includes other traffic and may lag. HTTP requests and Redis commands have different counts.

The intermediate, medium and large profiles all schedule two orders per second. Medium doubles the rider count and duration while keeping the same order rate. Use each to check GPS timing, customer confirmations and request latency under a larger workload. The 120-second safety cutoff is the same as the benchmark. A pass alone cannot establish 300-order capacity. Check the target URL and keep the generated report for review before increasing load.

### Hosted large workload

After passing medium and GPS isolation and reviewing provider usage, the project owner may run `node scripts/api-run.mjs large --render` once on the synthetic evaluation deployment with the private hosted payment signing secret. The fixed workload schedules 200 orders over 100 seconds with 75 riders. The existing five-second GPS interval, 50-request GPS concurrency cap, 120-second order deadline, invariant checks and best-effort cleanup remain in place. The large profile also requires complete GPS timing evidence. The report includes UTC timestamps for session start, initial GPS, order workload start, every GPS round and completion. Match provider samples to those timestamps, allowing for clock and metrics collection differences. Review all outcomes before increasing load.

On 23 December 2026, the hosted GPS-only run reported 300/300 successful updates, three round durations of 2751, 3025 and 2650 ms, GPS p95 of 2038 ms, no missing timing measurements and no errors. See [hosted GPS evidence](evidence/hosted-gps-v085.json). This isolates the location workload and does not measure full mixed-load capacity.

### Hosted large results and controlled full benchmark

The first large workload with valid payment credentials stopped at 37/200 confirmations on 23 December 2026. GPS round 5 lasted 9960 ms. The slowest GPS response had approximately 8945 ms outside the authorization and location stages. An offer read also approached ten seconds. The unchanged retry confirmed 200/200, with 1650 successful GPS updates, maximum GPS round duration 3170 ms, 5658 HTTP requests and no invariant violations or errors. Its final confirmation was at 104637 ms and total wall time 107205 ms. This is one failed mixed-load attempt and one passing attempt; no availability percentile or sustained capacity guarantee follows. A separate attempt using an incorrect payment signing value stopped at authentication and did not exercise the intended load.

- [Large authentication failure](evidence/hosted-large-auth-failed-v085.json)
- [Large GPS overrun](evidence/hosted-large-failed-v085.json)
- [Large passing retry](evidence/hosted-large-v085.json)

In the surrounding Render metrics window (10:42–10:49 UTC), one 30-second-resolution CPU sample reached the 0.15 CPU limit and memory peaked near 104.55 MB. CPU and memory were sampled around two minutes later than the workload timestamps; the exact attribution is uncertain. The free service has limited headroom, even though one large run passed.

After reviewing current provider quotas, the project owner may run `node scripts/api-run.mjs benchmark --render` once against the dedicated synthetic evaluation deployment. This explicitly opts into the fixed benchmark of 300 orders in 100 seconds (three scheduled orders per second) and 100 riders. The five-second GPS round budget and 120-second order confirmation deadline are unchanged. The client stops producing orders after an error, attempts best-effort cleanup and writes the report even on failure. Both large and benchmark require complete GPS timing measurements.

The report also records `httpTiming` for GPS and offer responses. For responses that reach the headers, headersMs is elapsed from the request call until fetch returns response headers (including any client queue, connection, transport and server work); bodyMs is from that point until JSON parsing succeeds or fails. The slowest GPS response of each round includes both fields. These are client observations and do not isolate server or network time; requests that fail before headers have no response-stage measurements. Percentiles of the separate distributions cannot be subtracted or added. Preserve every full-benchmark outcome and judge it separately from the local benchmark.

### Hosted full benchmark result (23 December 2026)

The developer ran the full benchmark on the Render Free evaluation service (Singapore), using Neon PostgreSQL and Upstash Redis in the same region. The [original JSON report](evidence/hosted-benchmark-v085.json) records the run at 10:54:21.082–10:56:10.826 UTC. The client scheduled three orders per second over 100 seconds and updated 100 riders every five seconds with up to 50 GPS requests in flight. The order workload started at 10:54:24.713 UTC. All 300 orders were created, made ready, assigned, delivered and independently confirmed. All five sampled correctness checks passed.

| Metric | Result |
|---|---:|
| Last customer confirmation from workload start | 103.436 s |
| Total wall time | 109.746 s |
| Time inside 120 s confirmation deadline | 16.564 s |
| Client HTTP request count | 7,608 (about 69.3/s over the run) |
| GPS updates / measured timings | 2,200 / 2,200 |
| GPS rounds / maximum duration | 22 / 3.413 s |
| GPS p50 / p95 / max | 809 / 1,922 / 2,613 ms |
| First observed offer p50 / p95 / max | 1,549 / 4,650 / 5,754 ms |
| Duplicate order detections / observed over-capacity riders | 0 / 0 |
| Errors / pass | none / true |

For GPS, authorization p95 was 303 ms and the location handler stage p95 was 1,406 ms. Client headers p95 was 1,922 ms and body parsing p95 was 1 ms. These separate percentiles cannot be added or subtracted. Most of the observed request time occurred before the client received response headers. Allocation among connection scheduling, network transport, server work and queuing remains unknown.

A [read-only Render metrics export](evidence/render-hosted-benchmark-v085.json) from 10:53–11:01 UTC shows a CPU sample at the 0.15 CPU limit and memory peaking near 110.67 MB (about 105.55 MiB of 512 MiB). The activity samples appear approximately two minutes later than the client timestamps, so precise benchmark attribution remains uncertain. The API client completed the workload despite the limited observed CPU headroom. Render returned no HTTP count or latency samples for this query. The provider usage snapshot immediately before the test showed 218,692 of 500,000 monthly Upstash commands, 17 MB of bandwidth, and a displayed Redis cost of zero.

This is a single successful full hosted workload, following earlier smaller passes and a recorded large-run GPS overrun. It supports the 300-order evaluation scenario under the measured conditions. Continuous production traffic, larger workloads, many simultaneous SSE streams and the official evaluator are outside the demonstrated results. Local and hosted runs use distinct measurements. This guide defines the workload and the client report records the observed results. Do not send repeated load tests to the evaluation host unnecessarily.

## Read the report

The client saves api-report-*.json in the project root and exits nonzero on failure. Reports omit tokens, signatures, individual IDs and coordinates. Generated reports are ignored by Git.

- Setup includes health, readiness, actor creation and the first position update for each rider. The 120-second workload starts after setup and ends at the last customer confirmation. totalWallMs includes setup and draining outstanding work.
- Ten customers and two restaurants participate. Each rider has two slots. Positions change every five seconds. A previous round still running at the next tick produces gps.overrun and fails the run. Check GPS request timings and database contention before retrying.
- Every order must be created, paid, accepted by the restaurant, made ready, assigned, picked up, delivered and confirmed with the expected rider. Travel is simulated with a short delay. The client retries the first creation, replays its signed payment expecting 409, and races two accepts for one offer expecting one 200 and one 409.
- One order also exercises the owner's tracking stream, location, ETA rounding, pickup support answer and tool names. Delivery must clear rider data, set ETA to zero and close the stream. This samples one subscription. It does not test 300 simultaneous streams.
- firstObservedOfferMs starts before the READY request and ends when the client sees the offer. The target poll interval is three seconds for 25, 50, 75 or 100 riders and 750 ms for smoke. Slower rounds can extend that interval. Compare this metric only with other polling runs. The earlier SQL-assisted simulator measures a different interval.
- duplicateOrders flags multiple successful accepts or an order observed with different riders. The immediate-accept scenario also treats a replacement offer as an error. Use the [delivery replay](REPLAY.md) for intentional timeouts. overCapacityRiders tracks observed distinct orders from open offers and accepted work until delivery starts. Requests can cross in flight and polls can miss transient states. The [dispatch tests](../tests/dispatch.test.ts) separately exercise server-side constraints.

### Interpreting GPS latency

gpsRounds shows the slowest response in each round. gpsTiming summarizes all GPS responses with usable Server-Timing headers. Check measured against pings on a successful run. Responses without both stages count as missing. For each measured response, outsideHandlerMs subtracts authorization and the location write from elapsed client time, rounding negative noise to zero. This remainder can include scheduling, connection setup, transport, proxy queues, other server processing and reading the body. It cannot isolate network or CPU time. Percentiles describe separate distributions and should not be added or subtracted.

## Isolated measurements

Node 24, local API, PostgreSQL with 14 pool connections and Redis. A test harness added 40 ms each way to PostgreSQL traffic and 80 ms per Redis operation. The harness used local Redis instead of Upstash REST. These are development measurements, independent of Render and the official evaluator.

The previous server failed the strict workload when one GPS round overlapped the next tick. The client stopped creating orders and confirmed 176 of 300. In v0.8.3, authorized rider polls share account checks and group offer reads over five milliseconds. Each response includes only that rider's unexpired pending offers. Later polls start fresh reads. Acceptance still uses the existing transaction.

| Run | Confirmed | Last confirmation | Wall time | Observed offer p95 | Duplicate / over capacity |
|---|---:|---:|---:|---:|---:|
| Smoke | 12/12 | 11.543 s | 12.431 s | 1.927 s | 0 / 0 |
| [Benchmark](evidence/api-benchmark-v083.json) | 300/300 | 108.173 s | 110.529 s | 4.884 s | 0 / 0 |
| Repeat | 300/300 | 107.762 s | 111.115 s | 5.543 s | 0 / 0 |

The linked JSON records the first passing benchmark. Two runs cannot establish a production latency guarantee. Neither run used the evaluator's traffic generator.

## Diagnosing a missed GPS interval in v0.8.4

The first v0.8.3 smoke run on the developer's machine confirmed 11 of 12 orders. One GPS request took 6,450 ms. A payment request also took 6,331 ms. The earlier report did not separate database time from other latency. The run remains a failure.

The API now reserves one of its 14 PostgreSQL connections for batched rider account checks during location updates. The other 13 handle general traffic. This trades some general concurrency for isolation. JWT, ownership, rate limits and account checks remain mandatory. A database failure still rejects the ping. Each API instance has its own pools.

In an isolated contention experiment, the test held all 13 general connections for six seconds and sent two concurrent location requests after warmup. Authorization through the busy pool produced a 6,169 ms response. The separate connection produced a 173 ms response. This demonstrates the effect of contention under a controlled condition. It cannot establish the cause of an earlier run.

Run `npm run api:smoke` after rebuilding and restarting the API. Look for gpsRounds. Each row shows durationMs for the whole round and slowestMs for the slowest response received. For that response, the Server-Timing header provides two measurements.

- authMs includes token and ownership checks, rate limiting, the short batching window, connection wait and the active rider query.
- locationMs includes the location write through Redis. A long value warrants checking the Redis service and network path.
- A large gap between slowestMs and those two stages can include client scheduling, transport and time outside the handler. Null stage values mean no usable timing header was received. Verify the running server version.
- A large durationMs with smaller individual timings can indicate multiple waves of updates. Version 0.8.4 permitted 12 concurrent GPS submissions.

A missed five-second interval still fails the run. The client stops polling and attempts cleanup, so an incomplete confirmation count alone does not establish a lost order. Preserve failures with their reports and avoid running overlapping workloads.

## GPS preflight and scheduling in v0.8.5

The developer's v0.8.4 benchmark stopped after 23 confirmations. The first 100 updates took 8.183 seconds, before the order workload began. The second round took 7.187 seconds. The slowest individual update was 1.044 seconds. At 12 simultaneous requests and a median near one second, the client could not sustain 20 updates per second.

Run `npm run api:gps` locally before generating orders. This creates synthetic actors and sends real authenticated requests through the configured storage. It makes 303 HTTP calls on success. Do not run other scenarios concurrently. Wait at least 60 seconds after the last GPS update before another run so that synthetic riders go offline. For the GPS-only profile, checks is empty and order counts are zero by design. Require 300 successful pings, three rounds within five seconds each, no errors and pass true. An overrun in the initial round now fails before orders are scheduled.

The simulator permits 50 concurrent location requests, still one per rider every five seconds. Round starts use the initial GPS start as their time reference. The workload timer for orders continues to begin after initial GPS setup. The five-second limit applies to setup and the final round too. The 120-second order deadline is unchanged. Compare this client version separately from earlier reports.

On the server, the dedicated GPS connection collects requests for 20 ms. During a database read, incoming authorized identities wait for a fresh query in groups of up to 128. No account decision is cached. An outage rejects the affected group. The offer endpoint retains its separate reader.

On failure the producer stops scheduling new order slots. Already scheduled sleeps, outstanding requests and best-effort cleanup can still add time to the report. Preserve unsuccessful reports for diagnosis.
