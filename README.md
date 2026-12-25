# Tomato Live

A food delivery backend that takes an order from a signed payment event to a live delivery update. When two orders compete for the last slot on a rider's route, PostgreSQL decides which reservation wins. Redis finds nearby riders, and a background worker handles offers and timeouts.

[Live API explorer](https://tomato-live-2wor.onrender.com/docs/) · [Readiness](https://tomato-live-2wor.onrender.com/ready) · [API guide](docs/api.md) · [Architecture](ARCHITECTURE.md) · [Benchmark evidence](docs/evidence/README.md) · [Release verification](docs/release-verification.md)

## Hosted API benchmark

**300/300 simulated orders delivered and independently confirmed by customers with 100 riders in 103.436 seconds**, measured from the start of the scheduled order workload on the hosted v0.8.5 evaluation deployment on 23 December 2026.

| Metric | Observed result |
|---|---:|
| Total elapsed time including setup and draining | 109.746 s |
| API calls | 7,608 |
| GPS updates | 2,200 across 22 rounds |
| Slowest GPS round | 3.413 s (5 s budget) |
| GPS request p95 | 1.922 s |
| First observed offer p95 | 4.650 s |
| Duplicate order detections / observed rider capacity violations | 0 / 0 |
| Idempotency, payment replay, accept race, support and tracking checks | Passed |

[Hosted benchmark JSON](docs/evidence/hosted-benchmark-v085.json) · [Methodology and limitations](docs/api-benchmark.md) · [Complete evidence](docs/evidence/README.md)

This run uses HTTP and SSE only against Render Free with Neon PostgreSQL and Upstash Redis in Singapore. It schedules three synthetic orders per second over 100 seconds, with one GPS update per rider every five seconds. Customer tracking is sampled for one order and travel is simulated. One earlier 200-order run exceeded the GPS deadline before the unchanged retry passed. A surrounding Render sample reached the CPU limit. These measurements demonstrate the completed test workload. Sustained capacity, all-customer SSE concurrency and official evaluation remain unverified.

The earlier [local SQL-assisted simulator](docs/evidence/phase11-result.png) delivered 300 orders in 105.235 seconds. Its first-offer measurement interval differs from the API-only client’s observed offer latency.

## Follow an order

1. **Place once.** A customer supplies an idempotency key. Retrying the same request returns the original response. Changing the order under that key returns HTTP 409.
2. **Confirm payment.** The API checks a signature over the exact request bytes, checks the amount and records each provider event once. The restaurant can then accept the order.
3. **Find a rider.** Marking an order READY also writes a dispatch job in the same transaction. The worker reserves a slot for 30 seconds. When an offer expires, the worker prefers an untried rider.
4. **Deliver.** Compatible orders from one restaurant can share a pickup. The rider sees the nearer delivery first. Each customer sees only their own tracking stream. A delivered order receipt retains the completing rider ID, while cancellation omits it and terminal tracking clears rider identity and location.
5. **Explain delays.** A local Naive Bayes classifier with lightweight phrase normalization and conservative intent rules selects read-only tools. The answer uses recorded order events, assignment state and recent GPS data. No external inference key is needed.

## Run locally

Use Node.js 24, npm and Git. Run commands from the repository root. These examples use Windows Command Prompt.

### Test without cloud credentials

```cmd
npm ci
npm run check
```

The check runs TypeScript validation, Vitest and the production build. The current v0.8.5 regression suite contains 125 tests across 18 files, including explicit checks for the evaluator-facing OpenAPI contract, support paraphrases, a local credential-history scanner and active/cancelled/delivered order identity. The earlier release review passed 115 tests. Database-backed tests use PGlite.

### Start the full workflow

Use a dedicated Neon PostgreSQL database and Upstash Redis REST instance for synthetic data. For a fresh checkout, create the local file once.

```cmd
if not exist .env copy .env.example .env
git check-ignore .env
```

Confirm Git prints `.env` before adding credentials. Fill in the three storage values below. Keep real values out of commits, screenshots and logs.

| Environment variable | Purpose |
|---|---|
| DATABASE_URL | Neon connection string with database and role credentials |
| UPSTASH_REDIS_REST_URL | HTTPS REST endpoint for the Upstash database |
| UPSTASH_REDIS_REST_TOKEN | REST token with permission to read and update rider locations |
| JWT_SECRET | Independent signing key for demo identities |
| PAYMENT_WEBHOOK_SECRET | Shared only by the mock payment signer and its corresponding API |
| EVAL_ENABLED | Set to true for synthetic actor creation and evaluation access |

Run the interactive setup and approve local demo mode. It fills missing signing secrets. Replace any exposed values separately. Leave the local port at 3000 for the check scripts.

```cmd
npm run eval:setup
npm run db:migrate
npm start
```

Keep the server running. In a second terminal in the same folder, verify readiness before running the smoke test.

```cmd
curl.exe http://127.0.0.1:3000/ready
npm run eval:check
npm run sim:check
```

A ready service reports both storage checks as true. Open [local Swagger UI](http://127.0.0.1:3000/docs/) to inspect the routes. The smoke test uses 12 orders and six riders. Test records remain in storage.

## Reproduce the checks

| Command | What to look for |
|---|---|
| `npm run orders:check` | Concurrent retries return one order and duplicate payments are rejected |
| `npm run dispatch:check` | Separate riders for capacity-one orders, timeout and reassignment |
| `npm run track:check` | Owner-only stream, changing ETA and closure at delivery |
| `npm run support:check` | Answers change with the order state |
| `npm run bonus:check` | Shared pickup, wider search and HTTP 429 for excessive GPS requests |
| `npm run simulate` | 200 orders with 100 moving riders |
| `npm run api:gps` | Local preflight with 100 riders, 300 GPS updates and zero orders |
| `npm run api:smoke` | HTTP and SSE checks with 12 orders and six riders |
| `npm run api:demo` | 200 orders and 100 riders using the API only |
| `npm run api:benchmark` | 300 orders and 100 riders via the API. [Read the quota and timing notes first](docs/api-benchmark.md) |
| `npm run sim:benchmark` | 300 orders with 100 moving riders and a 120-second completion target |

For local credential-history verification, use `npm run security:check` with your private environment values; see [security scope](docs/release-verification.md#5-security-and-operating-scope).

Run one profile at a time. Large runs consume hosted quotas. Separate local and hosted storage to prevent workers from competing for the same jobs.

## Payment webhook behavior

Send the signed JSON bytes to `POST /api/payments/webhook`. The signature covers the timestamp, a dot and the exact body. See the [signing example](docs/api.md) and [Swagger](https://tomato-live-2wor.onrender.com/docs/).

| HTTP | Code | Meaning |
|---|---|---|
| 200 | received | Recorded event. Check ignored for a redundant state update |
| 401 | INVALID_SIGNATURE | Missing or invalid signature, or timestamp more than 300 seconds ahead or behind |
| 409 | EVENT_REPLAY | Previously recorded provider event ID (JSON id). No second payment is applied |
| 409 | AMOUNT_MISMATCH | Amount differs from the stored order total |
| 400 | INVALID_EVENT or INVALID_AMOUNT | Invalid signed event or amount |
| 503 | WEBHOOK_UNCONFIGURED | Signing secret unavailable |

Use a fresh signature when retrying outside the window. Keep the same event ID for the same provider event. The timestamp check runs before duplicate detection.

## Operations and replay

- Run `npm run admin:check` after building and starting the local server. The operator needs database access and the local signing key. A five-minute JWT stays in memory. The script checks the admin identity, reads aggregate counts from `GET /api/admin/dispatch` and removes its temporary account in a finally block. Abrupt termination or database loss may leave a row. The token still expires. A local server on port 3000 must use the same configuration.
- The public actor generator issues customer, restaurant and rider identities only. Admins can inspect orders and queue counts. They cannot change order status, subscribe to customer streams or perform rider actions. Due jobs are a subset of pending jobs. Expired leases are a subset of processing jobs.
- Run `npm run replay:check` to record a synthetic delivery through HTTP and SSE. Open [the offline replay](docs/Delivery-Replay.html) from disk and load the generated JSON. [Replay instructions](docs/REPLAY.md) explain the polling interval and scope. Active ETA estimates round to the nearest minute with a minimum of one. Support describes a positive ETA below 60 seconds as less than a minute. Delivered is zero and unavailable is null.

## Deployment and scope

The service runs as one Node.js process with Fastify and a dispatch worker. Build with `npm ci && npm run build`, run `npm run db:migrate` against the intended database before serving traffic, then start with `npm start`. Render supplies PORT. Leave HOST unset on Render so the process binds to all interfaces.

The free-tier deployment can take about a minute to wake after inactivity. A successful liveness check alone is not proof that storage is ready; wait for /ready to report both PostgreSQL and Redis as true. Check provider quota usage before additional simulations. The organizer-provided mock signing value belongs only in the evaluation deployment environment, never committed configuration.

Evaluation mode allows public creation of synthetic actors. Use isolated data. Disabling evaluation also disables evaluation token authorization. Request limits reset on process restart. Payment events are simulated, and a refund event records work still required. ETAs use distance and fixed speed assumptions.

[Order support](docs/support.md) · [Batching and limits](docs/bonus.md) · [Security and recovery checks](docs/phase11.md)

## Test access / logins

Open [Swagger UI](https://tomato-live-2wor.onrender.com/docs/) and use **Try it out** on `POST /api/eval/actors` when evaluation mode is enabled. Use synthetic data only. This creates persistent test records.

```json
{"customers":1,"restaurants":1,"riders":1,"rider_capacity":2,"near":{"lat":20.2961,"lng":85.8245}}
```

Alternatively, generate one synthetic identity per evaluation role from Windows Command Prompt:

```cmd
curl.exe -sS --max-time 90 -X POST "https://tomato-live-2wor.onrender.com/api/eval/actors" -H "Content-Type: application/json" -d "{\"customers\":1,\"restaurants\":1,\"riders\":1,\"rider_capacity\":2,\"near\":{\"lat\":20.2961,\"lng\":85.8245}}"
```

This creates real synthetic test records and returns credentials; do not include the response in public screenshots. Each array in the response contains an actor ID and a 24-hour token. In Swagger's **Authorize** dialog, paste the token alone for the role you want to test. Use `GET /api/auth/me` to check the selected identity. Switch identities for customer order creation, restaurant status updates and rider operations. For direct HTTP calls use `Authorization: Bearer <token>`. There are no shared passwords. Keep tokens private. See the [delivery walkthrough](docs/api.md) for payment and tracking.

| Identity | What to test |
|---|---|
| Customer | Create and read own orders, tracking and support |
| Restaurant | Update orders belonging to that restaurant |
| Rider | Submit own GPS updates, view and accept own offers |
| Admin (local operator only) | Inspect aggregate dispatch state and authorized order reads |

Check the active identity from CMD by replacing only the placeholder with the selected token:

```cmd
curl.exe -sS -H "Authorization: Bearer YOUR_TOKEN" "https://tomato-live-2wor.onrender.com/api/auth/me"
```

The public actor endpoint deliberately does not issue admin tokens. For admin verification, use an isolated local database and the setup above, run the server on port 3000 and run `npm run admin:check` from a second terminal. This operator-only check issues a short-lived admin JWT in memory, exercises `GET /api/admin/dispatch` and removes the temporary actor. No public admin login or signing key is provided. The mandatory evaluator roles can all be created through the public actor endpoint.

## Feature status

These are implementation, local verification and hosted evaluation results through v0.8.5. Official evaluation is pending.

| ID | Implemented behavior | Verification |
|---|---|---|
| M1 | JWT role and ownership checks | [Authentication tests](tests/auth.test.ts) |
| M2 | Order transitions and idempotency | [Order tests](tests/orders.test.ts) |
| M3 | Redis GEO positions and freshness filtering | [Location tests](tests/location.test.ts) |
| M4 | Asynchronous dispatch, reservation and expiry | [Dispatch tests](tests/dispatch.test.ts) |
| M5 | Customer SSE tracking and dynamic ETA | [Tracking run](docs/evidence/tracking.png) |
| M6 | Signed mock payment events and replay rejection | [Payment checks](scripts/orders.mjs) |
| M7 | Local intent classifier and read-only order support | [Support run](docs/evidence/support.png), [paraphrase regression](tests/intent-paraphrases.test.ts) |
| G1 | Competing orders, capacity checks and timeout recovery | [Dispatch run](docs/evidence/dispatch.png) |
| G2 | Moving riders and concurrent order simulation | [Hosted 300-order API run](docs/evidence/hosted-benchmark-v085.json) |
| B1 | Shared pickup and nearest drop first | [Route tests](tests/bonus.test.ts) |
| B2 | Expanded search under local demand | [Surge check](docs/evidence/bonus.png) |
| B3 | Per-actor and per-route request budgets | [Rate-limit check](docs/evidence/bonus.png) |

## AI usage log

| Date | Tool | Contribution |
|---|---|---|
| 21 Dec 2026 | ChatGPT | Requirement analysis, technical research, architecture evaluation and initial documentation assistance |
| 22 Dec 2026 | ChatGPT and Codex | Generated and revised backend code, tests, simulator scripts and documentation. Assisted with debugging, performance tuning, isolated test runs, benchmark interpretation and review of deployment evidence. |
| 23 Dec 2026 | Codex | Built the API-only client, grouped concurrent rider reads, added isolation and failure tests, measured runs with isolated storage, added GPS connection isolation and timing diagnostics, prepared controlled hosted profiles, reviewed successful and failed hosted runs and Render metrics, and updated benchmark documentation. Added explicit evaluator API contract regression checks and release verification instructions, improved local support intent recognition, added paraphrase and integration regression tests, clarified evaluator and admin access, and added a local known-value Git history audit with synthetic fixtures. Corrected order rider-identity lifecycle reads, tested historical versus active assignments and cancellation, and documented dispatch retry and additional schema constraints as operating limitations. |
| 24 Dec 2026 | ChatGPT and Codex | Assisted with clean-room release verification, diagnosis of a Windows Git-subprocess test timeout, targeted test correction, dependency security auditing and offline benchmark evidence review. |
| 25 Dec 2026 | ChatGPT / Codex | Reviewed final acceptance results, Git consistency, test and build results, credential audit scope, saved workload evidence, live service readiness and mandatory OpenAPI declarations. Assisted with final acceptance documentation and reproducibility instructions. |

The v0.8.2 review also used Codex for admin access, webhook documentation, ETA rounding, replay controls and regression tests.

The developer applied the changes locally, configured the services, ran integration checks and benchmarks, and committed the project to GitHub. At runtime, order support uses the local classifier described in the [architecture](ARCHITECTURE.md).
