# Dispatch extras · version 0.8.0

## Two orders on one route

Call `GET /api/riders/:id/route` with the rider's Bearer token. Only the owner may read the stop coordinates. Each entry in `routes` has a `batched` flag and a list of `stops`. A shared pickup has both order IDs. Each delivery stop has its own order ID.

After offer acceptance, while the rider is locked, the planner checks for exactly two active READY orders at the same restaurant. The two destinations must be within 750 m. Starting at the restaurant, the planner compares the two possible sequences using great-circle distances. It visits the closer destination first, breaking equal distances by order ID. The trip to the second destination may add at most 500 m over its direct trip. A BATCHED event records the sequence on the newly assigned order.

Riders still accept both offers separately. They mark both orders PICKED_UP at the restaurant and mark each DELIVERED at its own stop. The route is advisory. Cancellation and delivery remove inactive stops. Incompatible orders stay on separate routes. Batching never increases rider capacity. Customer tracking remains per order and estimates direct travel without the other customer's address or stop time.

## Surge handling

At job claim, the worker counts READY orders without a current assignment for that restaurant, including orders awaiting offer acceptance. At least three such orders and more demand than online riders within 5 km trigger a search up to 8 km. The local count is an approximation of supply and can include busy riders. The worker still checks actual slot availability, active status, location age and offer history when reserving. The OFFERED event includes surge and radius_m. No price changes are applied.

## Request budgets

An authenticated actor has separate 60-second windows per registered route. Support allows 20 requests, GPS allows 60 and other authenticated routes allow 600. Requests exceeding a budget receive HTTP 429 with Retry-After in seconds. Budgets are in memory on one Node instance, reset at restart and are not shared across replicas. The actor-creation budget and payment signature checks are separate.

## Reproduce locally

Run `npm run check`, then `npm start`. In another terminal run `npm run bonus:check`. Use an isolated test store if available. The script creates synthetic identities and five orders, delivers two, cancels three and intentionally triggers a GPS limit on a new test rider. It uses the existing local mock payment secret. The normal test run generates one expected HTTP 429. Test records remain in configured storage.

For a walkthrough, show the route before pickup, explain why one pickup serves both orders, then explain what happens when either order is cancelled. The integration tests cover cross-rider denial and the 8 km ceiling.

## Isolated regression run

Local PostgreSQL and Redis with 80 ms of simulated round-trip delay. This run exercised the application and simulator with local storage adapters. It does not establish hosted performance. The separate bonus check exercised batching, surge expansion and HTTP 429.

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
  "lastReadyMs": 101500,
  "lastDeliveryMs": 105206,
  "assignments": 300,
  "offered": 300,
  "duplicateOrders": 0,
  "overCapacityRiders": 0,
  "firstOfferMs": {
    "p50": 925,
    "p95": 2155,
    "max": 3340
  },
  "errors": {},
  "pass": true
}
```
