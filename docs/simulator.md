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

The simulator creates two restaurants, ten customers and moving riders at capacity two. The first GPS round is setup. Riders follow circular paths and refresh their coordinates every five seconds. The timer starts after initial registration and GPS writes. Up to eight producers create orders with unique keys, sign mock payments and advance the restaurant state to READY. Up to ten concurrent consumers retrieve offers, accept them and perform pickup and delivery. One offer receives two competing acceptance requests. Exactly one must succeed and one must return HTTP 409.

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
