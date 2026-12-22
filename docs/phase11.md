# Tomato Live 0.8.1 · Security and reliability review

This patch targets the Phase 10 source for commit `d9d5ca0`. It requires no dependency changes, migrations or new environment variables. It preserves the simulator and its original deadlines.

## Changes that affect clients

- GPS updates now check the signed rider identity against active evaluation accounts before writing to Redis. A deactivated rider receives HTTP 401. A failed account lookup returns HTTP 503 without database details. Concurrent updates share a query after a 5 ms collection window. Later requests recheck the database. An in-flight write authorized before deactivation can still complete.
- Send JSON numbers for counts, coordinates and totals. The API rejects strings, booleans and nulls in numeric fields. Restaurant pickup latitude now uses the same range as rider GPS, from −85.05112878 to 85.05112878 degrees, so dispatch can search the Redis GEO index.
- Use GET for order tracking. HEAD no longer creates an event stream. The owner check, short-lived location data and terminal stream closure remain in place.

## Release checks

Run `npm run check` with Node 24. Start the built API using `npm start`. In another terminal check `curl.exe http://127.0.0.1:3000/ready`. Use isolated test storage and synthetic data. The checks below create persistent test records.

| Command | Evidence to check |
|---|---|
| `npm run eval:check` | Role checks, owner access and missing credentials |
| `npm run orders:check` | Payment verification and duplicate handling |
| `npm run dispatch:check` | Capacity, duplicate acceptance and timeout recovery |
| `npm run track:check` | Owner-only updates, changing ETA and stream closure |
| `npm run support:check` | Authorized status and delay responses |
| `npm run bonus:check` | Batching, expanded radius and GPS throttling |
| `npm run sim:benchmark` | 300 orders, 100 riders, no duplicate assignments or capacity violations |

The automated dispatch recovery test deliberately logs a deferred GEO lookup. It checks that the job becomes pending, then creates one offer when service resumes.

## Before submission

1. If an exposed payment signing value is still active, replace it. Generate an independent random value in a password manager for each environment. Update the API and its corresponding test signer together. Keep any evaluator-mandated shared test value confined to isolated test infrastructure and follow the evaluator's configuration instructions. Keep the JWT key separate. Restart local Node after editing .env and redeploy after updating Render. Never post credentials in screenshots or commit .env.
2. Confirm the deployed /docs/json version, /ready response and Render commit. The readiness endpoint checks the migration marker and Redis PING. It does not verify payment configuration or prove the entire workflow.
3. Enable evaluation mode only for synthetic demos and required evaluation. It issues demo identities publicly. Turning it off also disables evaluation token authorization. Actor records persist and tokens expire after 24 hours.
4. Budget limits are per process and reset at restart. The dispatcher uses a local wake-up on READY. Keep the current single-instance deployment assumption. Readiness results can be cached for 15 seconds. Existing GPS fixes can remain visible for up to 60 seconds from their timestamp.
5. A REFUND_REQUIRED event records the need for a refund. It does not transfer funds. The signed mock webhook and local simulation are development checks. No official evaluator, production payment settlement or hosted load test was run as part of this review.

## Verification on 22 December 2026

Node 24.24.0 passed type checking, 82 tests across 12 files and the TypeScript build. The identity, orders, dispatch, tracking, support and bonus scripts passed against local PostgreSQL and Redis using test adapters. The dispatch script observed reassignment after 30.028 seconds and denied late acceptance.

The following simulator run used 14 API database connections and an artificial 80 ms round trip for PostgreSQL and Redis. It used the built API with test adapters and the existing benchmark profile. The simulator spreads orders over 100 seconds. This single run does not predict Render latency.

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
  "lastReadyMs": 101396,
  "lastDeliveryMs": 105537,
  "assignments": 300,
  "offered": 300,
  "duplicateOrders": 0,
  "overCapacityRiders": 0,
  "firstOfferMs": {
    "p50": 839,
    "p95": 1155,
    "max": 1999
  },
  "errors": {},
  "pass": true
}
```
