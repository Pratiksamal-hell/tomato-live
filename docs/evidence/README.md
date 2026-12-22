# Tomato Live · Test evidence

22 December 2026 · Local Node.js API with configured PostgreSQL and Redis

## Phase 11 · v0.8.1

**All 300 orders were delivered in 105.235 seconds with 100 simulated riders.** The simulator recorded 300 assignments, zero duplicate orders, zero riders over capacity and no errors. The final delivery came 14.765 seconds before the 120-second deadline.

| Metric | Result |
|---|---:|
| Last order ready | 101.536 s |
| GPS updates | 2,200 over 22 rounds |
| Median first offer | 849 ms |
| 95th percentile first offer | 1,457 ms |
| Slowest first offer | 1,885 ms |

[Progress through 105 seconds](phase11-progress.png) · [Final output](phase11-result.png)

![Phase 11 simulator output](phase11-result.png)

This local simulator run used the configured storage. Official evaluation and hosted timings may differ.

## Earlier optimization runs

**300 orders, 100 simulated riders, 106.044 seconds.** The follow-up run recorded one assignment per order, zero duplicate orders and zero riders over capacity. All 300 orders reached READY by 101.076 seconds. The last delivery completed 13.956 seconds inside the simulator’s two-minute target.

[Progress through 105 seconds](300-progress.png) · [Final benchmark output](300-result.png)

![Final 300-order benchmark summary](300-result.png)

## Results across runs

| Run | Delivered | Last delivery | First offer p50 | First offer p95 | Result |
|---|---:|---:|---:|---:|---|
| [200-order demo](200-result.png) · [progress](200-progress.png) | 200 | 100.232 s | 1.240 s | 1.792 s | Pass |
| [300-order baseline](baseline-result.png) · [progress](baseline-progress.png) | 300 | 153.736 s | 1.384 s | 1.994 s | Missed deadline |
| [300-order follow-up](300-result.png) · [progress](300-progress.png) | 300 | 106.044 s | 0.928 s | 1.762 s | Pass |

First-offer latency measures the time from READY to the first offer being created. The follow-up recorded 2,200 GPS pings over 22 rounds and a maximum first-offer latency of 2.383 seconds.

## What changed

The baseline reached 266 READY orders and 216 deliveries by 120 seconds. The follow-up grouped database writes, increased the API connection pool from 8 to 14 and increased the simulator’s producer and fulfillment concurrency. Completion time fell by 47.692 seconds (31.0%) across these two runs. Multiple settings changed, so the comparison cannot isolate the gain from any one change.

The simulator schedules 300 orders over 100 seconds and simulates 1.2 seconds of travel after pickup. It uses SQL to discover pending offers and checks them via the rider API. These screenshots document development runs. Hosted traffic and the official evaluator may behave differently.

## Feature checks from earlier development stages

| Evidence | What the screenshot shows |
|---|---|
| [Dispatch](dispatch.png) | Two simultaneous orders, distinct riders, duplicate acceptance rejection, timeout and reassignment |
| [Live tracking](tracking.png) | Owner access, denied access for other actors, ETA change from 601 to 201 seconds and stream closure |
| [Order support](support.png) | Access checks and responses at restaurant acceptance, pickup and delivery |
| [Earlier automated test run](phase9-tests.png) | 62 tests passed across 10 files during Phase 9. This is a historical count. |

Screenshots were cropped to remove local paths and unrelated terminal output. The figures shown in the terminal are unchanged.

## Phase 10 bonus checks (v0.8.0)

The local `npm run bonus:check` run passed all three scenarios.

- The rider shared a pickup and visited the nearer drop first. Customer access was denied and the route cleared after completion.
- Three unassigned orders reached a rider about 6.1 km away.
- GPS requests hit HTTP 429 with `Retry-After` while the route remained accessible.

![Bonus check output](bonus.png)
