# How Tomato Live dispatches an order

[Overview](README.md) · [HTTP API](docs/api.md)

## Runtime

```mermaid
flowchart TD
    C[Customer, restaurant and rider clients] -->|HTTP and Bearer JWT| A[Fastify API]
    P[Mock payment signer] -->|Signed webhook| A
    A -->|Orders, assignments and jobs| D[(Neon PostgreSQL)]
    A -->|GPS updates| G[(Upstash Redis GEO)]
    W[Dispatch worker] -->|Claim jobs and reserve slots| D
    W -->|Find nearby riders| G
    A -->|Wake after READY commits| W
    A -->|Order snapshots over SSE| C
```

The worker runs inside the API process. PostgreSQL stores durable state. Redis maintains coordinates and last-seen timestamps. A nearby location makes a rider a candidate. Only a successful database reservation gives that rider an offer.

## What happens when a rider misses an offer

```mermaid
sequenceDiagram
    participant R as Restaurant
    participant A as API
    participant D as PostgreSQL
    participant W as Worker
    participant G as Redis
    R->>A: Mark paid, accepted order READY
    A->>D: Commit READY, event and dispatch job together
    A-->>R: Return updated order
    A->>W: Wake dispatcher
    W->>D: Claim due jobs with a lease
    W->>G: Read nearby riders and last-seen times
    W->>D: Lock order, check capacity and reserve slot
    Note over W,D: Offer and expiry job commit together
    alt Rider accepts before deadline
        A->>D: Verify owner and deadline under lock
        D-->>A: Assign rider and retire expiry job
    else Deadline passes
        W->>D: Expire pending offer and enqueue retry
        W->>G: Refresh candidates for the next attempt
    end
```

## Consistency and recovery

| Condition | Behavior |
|---|---|
| Two concurrent requests use the same customer key | A transaction advisory lock serializes the first write. A normalized request hash distinguishes a replay from a conflicting order. |
| Payment arrives after cancellation | The order stays cancelled. A successful payment records REFUND_REQUIRED. |
| Queue insertion fails | The READY transition rolls back with its job. |
| Two orders compete for one slot | A locked rider row serializes reservations. A second capacity check counts active assignments and unexpired pending offers. |
| A worker stops mid-job | Claims carry a 25-second lease. The worker can reclaim an expired lease. A stale lease token cannot complete a newer claim. |
| A GEO lookup fails | The worker defers the job for five seconds. If it cannot save that retry, lease recovery still applies. |
| A rider accepts late | Acceptance checks the database clock after locking, even if expiration cleanup has not run. |
| An assignment ends | Authorized REST reads select the active rider or the historical completing rider from the same order snapshot; cancellation omits the rider. Former riders lose access. Terminal SSE frames clear rider identity and location. |
| Tracking loses GPS | A snapshot drops stale coordinates at 60 seconds. Unavailable estimates are null. Delivery reports zero and closes the stream. |

## Picking a route

The worker claims up to four jobs per batch. Matching pickup coordinates and search radii share a lookup within that batch. Searches normally cover 5 km. If at least three READY orders are unassigned at one restaurant and demand exceeds nearby online riders, the radius can reach 8 km. The online count can include busy riders. Reservation still checks actual capacity.

When exactly two active READY orders share a restaurant, their destinations must be within 750 m and the extra distance to the second destination must be at most 500 m. The route planner compares direct distances, breaks ties by order ID and records a BATCHED event. The route is advisory. Each order retains its own status and access checks.

## Where to inspect the implementation

| Responsibility | Source |
|---|---|
| HTTP setup, probes and API specification | [app.ts](src/app.ts) |
| Identity and request limits | [auth.ts](src/auth.ts), [limits.ts](src/limits.ts) |
| Orders and payment receipts | [orders.ts](src/orders.ts) |
| Worker, location index and paired routes | [dispatch.ts](src/dispatch.ts), [location.ts](src/location.ts), [routes.ts](src/routes.ts) |
| Tracking and grounded responses | [tracking.ts](src/tracking.ts), [support.ts](src/support.ts), [intent.ts](src/intent.ts) |
| Tables and constraints | [001_core.sql](migrations/001_core.sql) |

## Data model

The [schema](migrations/001_core.sql) defines eleven application tables. Separate migration metadata records file checksums.

| Table | Relationship and purpose |
|---|---|
| users | Stores role, activity and evaluation status for each identity |
| restaurants, riders | Share their user IDs and add pickup coordinates or rider capacity and availability |
| orders | Connects one customer and restaurant to a destination, amount, payment state and delivery state |
| idempotency_keys | Associates a customer's request key with its fingerprint, order and original response |
| payment_events | Deduplicates provider event IDs and records processed or ignored outcomes |
| dispatch_jobs | Records due work, lease ownership, attempts and offer expiry work |
| dispatch_offers | Records each timed reservation between an order and a rider |
| assignments | Links an accepted offer to its rider and order. End times distinguish active and historical assignments |
| order_events | Captures status transitions, dispatch decisions and refund requests |
| support_audits | Logs customer and order references, intent, tools, delay code, grounding result and latency |

## Design trade-offs

- **One process for the API and worker.** The API and worker share a Node.js process. The local wake-up keeps dispatch simple. Scaling to several instances would require coordination for wake-ups and shared rate budgets.
- **Durable jobs and temporary locations.** PostgreSQL transactions protect assignments across retries. Redis accelerates proximity searches. During a Redis outage, dispatch waits and tracking can lose its ETA.
- **Dispatch retry policy.** No available rider is a normal wait condition; retries use a bounded delay. A failed dependency also defers dispatch, and expired leases can be reclaimed. The attempt counter records claims, not just permanent failures. There is currently no permanent-failure cap or dead-letter recovery workflow. A persistently bad job can keep retrying and use resources; a production extension should classify permanent errors separately, record failure reasons and support safe operator recovery without abandoning orders waiting for riders.
- **Polling for tracking.** A shared refresh reads the orders for connected customers roughly every 1.5 seconds. Status changes can trigger earlier refreshes. A reconnect returns the latest snapshot without replaying intermediate events.
- **Local support classifier.** A multinomial Naive Bayes model chooses an intent from short English training examples, with lightweight phrase normalization and conservative rules for explicit unsupported actions and overdue wording. Read-only tools and response templates use order data. The service avoids external inference latency and can miss unfamiliar phrasing. See [support examples](docs/support.md).
- **Schema refinements.** The database constrains offer statuses and payment states on orders. Requiring response timestamps on every non-pending offer and constraining payment-event processing statuses are additional integrity checks for a future migration after existing data and fixtures have been validated.
- **Direct-distance routing.** Two nearby drops can share a pickup. ETA estimates omit traffic, road geometry and time spent at another customer's stop.

[Detailed dispatch diagrams](docs/architecture.md) · [Benchmark and limitations](docs/simulator.md)
