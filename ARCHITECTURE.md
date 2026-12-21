# Tomato Live architecture

**Proposed design for Round 2 • Implementation and load testing pending**

One Render web service runs the Fastify API and an asynchronous worker in the same Node.js process. Neon PostgreSQL owns orders, the queue, offers and assignments. The worker can recover from a restart without relying on an in-memory notification. Railway is a cold deployment alternative and has no live role.

## 1. Request handling

```mermaid
flowchart TD
    Client[Customers, riders and restaurants] --> Gate
    Provider[Mock payment provider] --> Gate
    subgraph Render[Render · TypeScript and Fastify]
        Gate[API gateway and rate limiter] --- Bucket[In-memory token buckets]
        Gate --> Auth[JWT and ownership checks]
        Gate --> Hook[Payment webhook · verify raw body]
        Auth --> Orders[Order management]
        Auth --> Location[Location ingestion]
        Auth --> Accept[Offer acceptance]
        Auth --> Support[AI support]
        Hook --> Payment[Record verified payment]
    end
```

The gateway applies a coarse per-IP limit before expensive work, then per-actor and per-route limits for authenticated calls. Separate budgets cover rider pings, offer acceptance, AI and evaluation traffic. Size the shared-IP allowance against the simulator so 100 riders can use one client. Return HTTP 429 with Retry-After when exhausted. Local buckets reset on restart. Multiple replicas would require shared limits.

The webhook uses the organizer's HMAC signature over the timestamp and raw bytes. Check freshness, order and amount, and deduplicate provider event IDs transactionally. Only a paid order can move to ACCEPTED. The actor generator is enabled by an evaluation environment flag. OpenAPI is served at `/docs`.

## 2. Durable dispatch and wake-up

```mermaid
flowchart TD
    subgraph Render[Render · one application process]
        Orders[Order management]
        Worker[Async dispatch worker]
        Orders -.->|After commit · wake only| Worker
    end
    subgraph Neon[Neon PostgreSQL]
        Tx[One transaction]
        State[orders · READY]
        Jobs[(dispatch_jobs)]
        Tx --> State
        Tx -->|Insert dispatch job| Jobs
    end
    Orders -->|Persist change| Tx
    Worker -->|Claim due jobs with SKIP LOCKED| Jobs
```

The HTTP handler commits the order transition and job together, signals the worker and returns. The signal only interrupts the worker's wait. **The worker must claim a committed job before it can select a rider.** It runs outside the HTTP handler.

- Claim due rows using `FOR UPDATE SKIP LOCKED` in a short transaction. Record a lease token and expiry. Reclaim abandoned leases and reject writes from stale lease owners.
- Find fresh candidates outside the locking transaction. Lock the order, then rider, then offer when applicable. Recheck eligibility and job ownership before writing. Commit the offer, timeout job and completion of the original job together.
- Arm one timer for the earliest due job or lease expiry. New work can advance it. When no work remains, stop frequent polling and release idle connections.
- Scan on startup and reconnect. Use a low-frequency recovery sweep while awake to catch missed signals. This reduces idle queries but still consumes some database compute. Measure actual usage.
- If the host sleeps, timers stop. On wake, process overdue work before resuming normal scheduling. Rediscovery may be late during sleep. Expired offers stay invalid regardless of worker availability.

## 3. Offer acceptance and the 30-second timeout

```mermaid
flowchart TD
    Offer[Reserve one slot and create offer] --> Timeout[Schedule timeout job for 30 seconds]
    Timeout --> Check{Worker locks and checks offer}
    Check -->|Accepted or cancelled| Stop[Finish without reassignment]
    Check -->|Still early| Wait[Reschedule for expires_at]
    Wait --> Check
    Check -->|Expired and pending| Expire[Mark offer expired]
    Expire --> Ready{Order READY and unassigned?}
    Ready -->|No| Stop
    Ready -->|Yes| Retry[Re-enqueue for next eligible rider]
    Retry --> Found{Eligible rider found?}
    Found -->|Yes| Offer
    Found -->|No| Backoff[Schedule retry with backoff]
```

The rider can accept immediately during the 30-second window. The timeout chart shows the worker's independent path. The expiry update and conditional retry insert commit together. Skip the prior rider for this search round. If no rider qualifies, schedule a bounded backoff instead of spinning.

**Late acceptance example.** An offer created at 12:00:00 expires at 12:00:30. A request arriving at 12:00:29 that acquires its locks at 12:00:32 is rejected. The acceptance transaction checks `expires_at > clock_timestamp()` after locking, even if the timeout job has not run.

**Concurrency rules**

1. Serialize offer creation and acceptance on the same order and rider rows. Keep one active assignment per order with a partial unique index.
2. Count active assignments and unexpired pending offers under the rider lock. A new reservation requires their sum to be below capacity.
3. Acceptance converts its own reservation into an assignment in one transaction. Never count the same slot twice. A duplicate request from the successful rider returns the existing result.
4. Cancellation invalidates pending offers and ends any releasable assignment in the same transaction. Completion releases the rider slot. A delayed job always rechecks the current order state.

## 4. Location writes and live tracking

```mermaid
flowchart TD
    Ping[Rider ping every 5 seconds] --> Ingest[Validate location and freshness]
    Ingest --> Store[(Redis GEO and heartbeat ZSET)]
    Store -->|Fresh candidates| Dispatch[Dispatch worker]
    Ingest -->|After successful update| Bus[In-process event bus]
    Events[Committed order and assignment events] --> Bus
    Bus --> ETA[Update ETA and freshness]
    ETA --> SSE[SSE tracking gateway]
    SSE --> Customer[Authorized customer]
```

At 100 riders the expected input is 20 pings per second, or 2,400 pings in two minutes. Update the current point and server heartbeat together. Filter out heartbeats aged 60 seconds or more during selection, even before index cleanup. Never store every ping in the durable order event log.

Upstash Redis is conditional on free access and latency testing. If unavailable before implementation, use one indexed PostGIS row per rider. Use one location store at a time. If the active store fails, defer dispatch and mark tracking stale.

At `GET /api/orders/:id/track`, verify ownership and send a snapshot, then stream authorized changes. Rebuild snapshots on reconnect from current order and location state. The local bus serves one process. Additional instances would need shared event delivery.

Estimate the remaining trip with Haversine distance, a configurable road factor and smoothed movement speed. Include travel to pickup and a handling buffer before pickup. Detect stops and stale GPS before estimating arrival.

## 5. AI support and operational evidence

`POST /api/support/ask` verifies order ownership. Gemini requests read-only tools scoped to the authenticated customer. The tools return order status, timeline, dispatch outcomes and tracking freshness. Backend rules classify observed delays, including expired offers and unavailable riders. Unknown causes remain unknown. A provider failure triggers a clearly labeled deterministic answer from the same evidence.

## 6. Proposed data model

| Table | Key fields and constraints |
|---|---|
| users, restaurants, riders | Actor ID and role, restaurant pickup point, rider capacity |
| orders | Customer, restaurant, destination, total, payment state, lifecycle status |
| idempotency_keys | Unique customer and request key, payload fingerprint, saved response |
| payment_events | Unique provider event ID, order, amount, processing outcome |
| dispatch_jobs | Order, kind, offer reference, available time, lease token and expiry, attempts, deduplication key |
| dispatch_offers | Order, rider, status, expiry and attempt number |
| assignments | Order, rider, start and end times, unique active order |
| order_events | Order, event sequence, time, reason and supporting facts |

## 7. Verification before submission

- Run concurrent accepts, competing reservations, cancellation races, duplicate webhooks and retries.
- Pause the worker past expiry. Verify rejection at 30 seconds and exactly one retry after recovery.
- Restart after READY commits but before wake-up. Verify the job is recovered.
- Run 200 orders with 100 moving riders, then 300 orders over 120 seconds with 100 riders. Record assignment progress, waiting orders, latency, unexpected throttling, duplicate assignments and capacity violations.
- Test a cold start, reconnect tracking, simulate unavailable AI and check the public URL in an incognito session. Verify quotas and hosting continuity through 31 January 2027 before locking the submission URL.
