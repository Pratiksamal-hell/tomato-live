# Dispatch simulator

Run from the repository root with Node 24. Use a dedicated test database and Redis store if available. The HTTP client is fixed to 127.0.0.1 port 3000. The server and simulator need matching local configuration, including DATABASE_URL and PAYMENT_WEBHOOK_SECRET. The API must have evaluation mode enabled.

1. Run `npm run check` to compile and test.
2. Start `npm start` in one terminal and keep it running.
3. In a second terminal run one profile at a time. Start small.

| Command | Riders | Orders | Target submission window |
| --- | ---: | ---: | ---: |
| npm run sim:check | 6 | 12 | 6 seconds |
| npm run simulate | 100 | 200 | 90 seconds |
| npm run sim:benchmark | 100 | 300 | 100 seconds |

Each run creates synthetic actors, orders, payments and assignment history in configured storage. These records remain for inspection. Large runs use thousands of requests and can consume hosted quotas. If local and deployed servers share storage, the deployed worker may also process these jobs. Avoid overlapping simulations. Keep the terminal open until it prints the summary. Interrupting it can leave unfinished orders.

## Workload

The simulator creates two restaurants, ten customers and moving riders at capacity two. The first GPS round is setup. Riders follow circular paths and refresh their coordinates every five seconds. The timer starts after initial registration and GPS writes. Up to twelve producers create orders with unique keys, sign mock payments and advance the restaurant state to READY. Up to sixteen concurrent consumers retrieve offers, accept them and perform pickup and delivery. One offer receives two competing acceptance requests. Exactly one must succeed and one must return HTTP 409.

The simulator uses read-only SQL to discover the test orders with pending offers, then calls the rider offers API to verify each one. This avoids repeated HTTP polling of 100 idle riders. All changes go through the API. Simulated delivery takes 1.2 seconds after pickup. It does not model real travel times. Run `npm run dispatch:check` separately for the full 30-second timeout, reassignment and late acceptance case.

## Reading the report

- `firstOfferMs` measures READY to first offer creation using PostgreSQL timestamps. It excludes polling, network receipt and human response time. p95 is the nearest-rank 95th percentile.
- `duplicateOrders` counts orders with multiple assignment records, even when those records no longer overlap.
- `overCapacityRiders` counts riders whose occupancy exceeded capacity for the simulated orders. A slot runs from offer creation through assignment completion, or until the unused reservation expires or closes. The audit processes releases before acquisitions at a shared timestamp.
- `pass` requires all requested orders ready, offered, assigned and delivered, no detected duplicates or capacity violations, a successful acceptance race, multiple GPS rounds, no recorded errors and completion within 120 seconds. The report uses wall time through the final delivery response. The final audit and cleanup are outside that measurement.
- If production is slow the script allows extra time for diagnosis, but a late completion still fails the target. On failure it attempts to close unfinished test orders and reports cleanup errors.

This is a reproducible local workload. Hosted network latency, throttling, cold starts and the official evaluator's arrival pattern can change the results.

## Example run on 22 December 2026

An isolated development run used Node 24, local PostgreSQL 19 and Redis 6.2.14. The harness injected a local PostgreSQL pool and direct Redis transport in place of Neon and Upstash REST. It used the application routes, dispatch worker and simulation module. These measurements exclude hosted-service overhead and are independent of the official evaluator.

```json
{
  "profile": "benchmark",
  "orders": 300,
  "riders": 100,
  "created": 300,
  "ready": 300,
  "delivered": 300,
  "pings": 2100,
  "rounds": 21,
  "lastReadyMs": 99691,
  "lastDeliveryMs": 100994,
  "assignments": 300,
  "offered": 300,
  "duplicateOrders": 0,
  "overCapacityRiders": 0,
  "firstOfferMs": {
    "p50": 15,
    "p95": 355,
    "max": 614
  },
  "errors": {},
  "pass": true
}
```

## Follow-up benchmark and tuning

A separate run of commit `d5fa3f8` through the local HTTP server with remote storage completed 300 assignments with no duplicate orders or rider capacity violations. At the two-minute mark, 266 orders were ready and 216 had completed delivery. The last READY response arrived at 136.796 s and the last delivery at 153.736 s. READY-to-first-offer latency was 1.384 s at p50 and 1.994 s at p95. This run failed the simulator time limit. Those intervals show a backlog before READY as well as after it. They do not isolate the latency of any one provider.

The follow-up version makes these changes.

- Each status change writes the order, event, queue entry or slot release together in PostgreSQL. Authorization and transition checks still precede the write.
- A payment receipt controls whether payment state, audit history and a potential refund event are written. A repeated provider ID has no effects.
- The API database pool can open up to 14 connections per process, previously 8. Consider the total connection budget across processes when deploying.
- The simulator can process up to 12 concurrent order creation workflows and 16 concurrent fulfillment workflows, previously 8 and 10. These are concurrency limits. The same 300 orders are scheduled over 100 seconds and the pass deadline is still 120 seconds.

These changes affect both the server and the load generator. A comparison between runs measures their combined effect. Preserve the complete JSON report, the commit, the test environment and any errors when recording results. The official evaluator may use a different load pattern.

### Isolated follow-up result

This run used PostgreSQL and Redis on the test machine. A proxy added 40 ms per direction to PostgreSQL traffic for the API and the simulator. Each Redis command had 80 ms added. The test used local database adapters with the same application routes and simulation logic. It did not exercise the hosted providers or official evaluator.

```json
{
  "profile": "benchmark",
  "orders": 300,
  "riders": 100,
  "created": 300,
  "ready": 300,
  "delivered": 300,
  "pings": 2200,
  "rounds": 22,
  "lastReadyMs": 101376,
  "lastDeliveryMs": 105154,
  "assignments": 300,
  "offered": 300,
  "duplicateOrders": 0,
  "overCapacityRiders": 0,
  "firstOfferMs": {
    "p50": 870,
    "p95": 1770,
    "max": 4708
  },
  "errors": {},
  "pass": true
}
```
