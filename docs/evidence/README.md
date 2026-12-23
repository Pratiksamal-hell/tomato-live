# Tomato Live · Test evidence

22–23 December 2026

## Hosted API-only evaluation · v0.8.5

On 23 December, the dedicated Render Free deployment handled 300/300 customer-confirmed synthetic orders and 100 simulated riders. The order workload completed in 103.436 s, and the full run took 109.746 s including setup and outstanding requests. All five sampled checks passed with zero errors, duplicate order detections or observed capacity violations.

| Run | Orders confirmed | Riders | GPS updates | First observed offer p95 | Outcome |
|---|---:|---:|---:|---:|---|
| [Smoke](hosted-smoke-v085.json) | 12/12 | 6 | 12 | 1.268 s | Pass |
| [Intermediate](hosted-intermediate-v085.json) | 50/50 | 25 | 175 | 3.387 s | Pass |
| [Medium](hosted-medium-v085.json) | 100/100 | 50 | 600 | 3.701 s | Pass |
| [GPS isolation](hosted-gps-v085.json) | 0/0 | 100 | 300 | n/a | Pass |
| [Large, invalid signing value](hosted-large-auth-failed-v085.json) | 0/200 | 75 | 75 | n/a | Authentication failure |
| [Large, GPS overrun](hosted-large-failed-v085.json) | 37/200 | 75 | 375 | 4.506 s | Fail |
| [Large, unchanged retry](hosted-large-v085.json) | 200/200 | 75 | 1,650 | 5.283 s | Pass |
| [Full benchmark](hosted-benchmark-v085.json) | 300/300 | 100 | 2,200 | 4.650 s | Pass |

[Hosted bonus verification](hosted-bonus-v085.txt) covers shared pickup routing, surge dispatch and GPS rate limiting. [Render metrics](render-hosted-benchmark-v085.json) provide surrounding CPU and memory samples with timing limitations. The [benchmark guide](../api-benchmark.md) explains the workload, validation rules and latency definitions. Independent customer delivery confirmation and rider offer polling use HTTP. The single tracking check uses SSE. Official evaluation and sustained production capacity remain unverified.

## Local order-lifecycle regression · 23 December 2026

After the rider-identity correction, the unchanged API-only smoke client ran against fresh isolated local PostgreSQL and Redis instances in the engineering test environment (not against Render). It confirmed 12/12 orders with six riders, 12 GPS updates and 170 HTTP/SSE requests. All five checks passed with no reported errors, duplicates or observed capacity violations. Workload completion was 7.237 s; total wall time was 7.598 s. [Raw local smoke report](local-order-lifecycle-smoke-v085.json). This verifies the delivery-confirmation contract after the patch; the earlier 300-order hosted report remains historical evidence, not a new benchmark of this revision.

## Local simulator evidence (22 December 2026)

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


## Final hosted release verification — 23 December 2026

Tested application commit: `2bc12c0`.

The post-deployment HTTP/SSE smoke test confirmed 12/12
orders with six simulated riders, 12 GPS updates and
176 API requests.

All five functional checks passed, with zero reported
errors, duplicate orders or observed capacity violations.

Workload completion: 9.027 seconds.
Total wall time: 11.240 seconds.
First observed offer p95: 950 ms.

[Raw final hosted smoke report](hosted-final-smoke-v085.json)