# Release verification

This guide is for reviewers who want to reproduce the published checks without consuming the hosted workload budget. It does not replace the official automated evaluation. Commands assume Windows Command Prompt in the repository root and Node 24.

## 1. Check the source and build

```cmd
git status
git log -1 --oneline
npm ci --include=dev
npm run check
```

The check validates TypeScript, runs 125 Vitest cases across 18 files, and builds the application. No hosted credentials are needed for these tests. The suite includes two explicit regression checks covering the ten evaluator paths, bearer authentication declarations, idempotency header, webhook signature header, SSE media type, actor request/response fields, order fields and offer response fields. Other integration tests exercise functional behavior, including active rider identity, cancellation hiding the ended rider, historical delivery confirmation, former-rider access denial and terminal SSE location/identity removal. A schema assertion alone does not prove a deployed operation works. The [local order-lifecycle HTTP/SSE smoke report](evidence/local-order-lifecycle-smoke-v085.json) records an isolated engineering run with 12 confirmed orders and six riders after this correction; the hosted 300-order evidence predates the correction.

## 2. Verify the live deployment

The root redirects to Swagger. Open [the API explorer](https://tomato-live-2wor.onrender.com/docs/) in a signed-out browser. Allow for cold start.

```cmd
curl.exe -sS --max-time 90 https://tomato-live-2wor.onrender.com/health
curl.exe -sS --max-time 90 https://tomato-live-2wor.onrender.com/ready
```

Expected liveness is `{"service":"tomato-live","status":"ok"}`. Expected readiness is `{"status":"ready","postgres":true,"redis":true}`. These are read-only checks. Use [the OpenAPI specification](https://tomato-live-2wor.onrender.com/docs/json) and [API guide](api.md) to inspect the exact paths and request shapes. If readiness fails, check provider availability and limits instead of launching a load test.

```cmd
node -e "fetch('https://tomato-live-2wor.onrender.com/docs/json',{signal:AbortSignal.timeout(90000)}).then(r=>{if(r.ok===false)throw Error('HTTP '+r.status);return r.json()}).then(s=>{const required=[['post','/api/orders'],['post','/api/orders/{id}/status'],['post','/api/riders/{id}/location'],['post','/api/riders/{id}/offers/{offerId}/accept'],['get','/api/orders/{id}'],['get','/api/orders/{id}/track'],['post','/api/eval/actors'],['get','/api/riders/{id}/offers'],['post','/api/payments/webhook'],['post','/api/support/ask']];for(const [m,p] of required){const ok=Boolean(s.paths?.[p]?.[m]);console.log(ok?'PASS':'FAIL',m.toUpperCase(),p);if(ok===false)process.exitCode=1}}).catch(e=>{console.error(e.message);process.exitCode=1})"
```

Expect ten PASS results. This checks OpenAPI declarations, not live mutation or performance. The dedicated evaluation actor hook and signed mock payment fixture are intended for synthetic data only. No production credentials or user data are needed.

## 3. Revalidate the saved hosted report

```cmd
node --input-type=module -e "import {readFileSync} from 'node:fs';import {passed} from './scripts/api-audit.mjs';const r=JSON.parse(readFileSync('docs/evidence/hosted-benchmark-v085.json','utf8'));const ok=passed(r);console.log(JSON.stringify({pass:ok,confirmed:r.confirmed,riders:r.riders,workloadSeconds:r.lastConfirmedMs/1000,wallSeconds:r.totalWallMs/1000,pings:r.pings,duplicateOrders:r.duplicateOrders,overCapacityRiders:r.overCapacityRiders,errors:r.errors},null,2));if(ok===false)process.exitCode=1"
```

Expected: pass true, 300 confirmed, 100 riders, workload 103.436 seconds, wall time 109.746 seconds, 2,200 pings, zero observed duplicate orders and capacity violations, no reported errors. This evaluates the already recorded report; it does not repeat the benchmark. Read [all run outcomes](evidence/README.md), including failures, and [methodology](api-benchmark.md). The report uses mock payment, synthetic travel and a sampled customer SSE stream, not sustained production traffic.

## 4. Reproduce the demonstration without cloud writes

```cmd
start "" "docs\Delivery-Replay.html"
```

The built-in recording was collected from an isolated earlier v0.8.2 HTTP/SSE integration run. Play or step through all events. It demonstrates one order surviving a retry, signed payment replay rejection, owner-only tracking, 30-second offer timeout, rejected late acceptance, one successful concurrent acceptance, changing ETA, grounded order support and terminal delivery. Explain the current hosted benchmark separately. To record a new local run, use [the replay instructions](REPLAY.md) and dedicated storage; do not start a competing local worker against the hosted evaluation store.

## 5. Security and operating scope

- `.env` and real keys are excluded from Git. Use `.env.example` only as a template; never publish database URLs with passwords, Redis tokens, real signing keys or JWTs.
- The preliminary Git audit on 23 December found no unexpected sensitive filenames and no matches for the selected common credential patterns in reachable commits. Pattern checks do not prove that every possible secret is absent; review provider alerts, exact known exposed values and screenshots privately.
- Run the known-value check locally after loading the actual private values for this repository:

  ```cmd
  npm run security:check
  ```

  The scanner loads the local ignored `.env` and existing process environment, checks all reachable local commit snapshots for the exact loaded database URL, encoded and decoded password, Redis REST token, JWT secret and payment secret, and includes optional `RENDER_PAYMENT_WEBHOOK_SECRET` and `GEMINI_API_KEY` if present. It outputs only source names, counts and redacted matching commit/file references. Exit 0 means no matches for the supplied values with required sources available, exit 1 indicates a match, and exit 2 indicates incomplete coverage or an error. Never paste credential values or `.env` into a chat, screenshot or report. If the deployed values differ, repeat with the actual values in an environment file outside the repository (for example, `node --env-file="C:\private\tomato-audit.env" scripts/secret-audit.mjs`). Existing process environment variables take precedence, so use a fresh terminal without conflicting overrides. Include the organizer's mock signing fixture in the private inputs when checking its absence from Git. The audit does not cover unknown/rotated values, remote-only or unreachable commits, commit messages, screenshot OCR, or arbitrary derived encodings. It is a supplemental check, not a guarantee.
- Keep the Render evaluation deployment and storage isolated. If a credential is exposed, rotate real credentials and update affected configuration; preserve the organizer's required mock test fixture.
- The worker retries unavailable riders and dependency failures with delayed scheduling. Persistent failures are not automatically dead-lettered. See the [design trade-offs](../ARCHITECTURE.md#design-trade-offs) for operational limitations and future integrity checks.
- The live service runs on free-tier infrastructure. Cold starts, quota exhaustion and maintenance can affect availability. Check Render, Neon and Upstash on the judging dates. There is no always-on or future-uptime guarantee.
- The 300-order hosted API run and bonus checks passed on 23 December. Official scoring remains pending. The code has not been certified for unrestricted production use.

## 6. Clean-room verification — 24 December 2026

A fresh GitHub clone of commit `fb91641` was tested on Windows
without copying existing dependencies or local credentials.

- Clean dependency installation using `npm ci --include=dev` succeeded.
- The initial test run passed 124/125 tests. One Git-history audit
  test exceeded Vitest's default five-second timeout.
- Applied a targeted 20-second timeout to the two Git-subprocess
  tests without changing their security assertions.
- After the correction, all 125 tests across 18 files passed.
  TypeScript validation and the production build also passed.
- Production-only and full npm dependency audits both reported
  zero known vulnerabilities at the time of verification.
- All three saved benchmark and smoke reports passed offline
  revalidation, without consuming hosted workload resources.

No production application logic, database schema, API contract
or deployment configuration was changed during this correction.


## 25 December 2026 — Final acceptance review

Release version: v0.8.5

Reviewed baseline commit: `2f5a4db`.

### Verification results

| Check | Observed result |
|---|---|
| Git working tree | Clean |
| Local and remote HEAD | Identical |
| Automated tests | 125/125 passed across 18 files |
| TypeScript and production build | Passed |
| Known-value credential audit | 31 reachable commits checked; no matches for loaded credential values |
| Credential audit exit code | 0 |
| Hosted liveness | OK |
| Hosted PostgreSQL and Redis readiness | Both true |
| Mandatory OpenAPI paths | 10/10 present |
| OpenAPI verification exit code | 0 |

### Recorded workload evidence revalidation

All three existing reports passed offline validation on
25 December using the repository's API audit helper.

| Evidence | Orders confirmed | Riders | Total wall time |
|---|---:|---:|---:|
| Hosted benchmark | 300 | 100 | 109.746 seconds |
| Final hosted smoke | 12 | 6 | 11.240 seconds |
| Local order-lifecycle smoke | 12 | 6 | 7.598 seconds |

Each report recorded no errors, duplicate orders or
over-capacity riders.

Evidence files:

- [Hosted benchmark](evidence/hosted-benchmark-v085.json)
- [Final hosted smoke](evidence/hosted-final-smoke-v085.json)
- [Local lifecycle smoke](evidence/local-order-lifecycle-smoke-v085.json)

These are previously recorded workloads, not new load tests
performed on 25 December. The 300-order hosted benchmark
predates the final rider-identity lifecycle correction.
The later hosted smoke and local regression evidence cover
the corrected application.

### Reproduce the evidence check

From the repository root, run the following read-only command:

```cmd
node --input-type=module -e "import {readFileSync} from 'node:fs';import {passed} from './scripts/api-audit.mjs';for(const name of ['hosted-benchmark-v085.json','hosted-final-smoke-v085.json','local-order-lifecycle-smoke-v085.json']){const r=JSON.parse(readFileSync('docs/evidence/'+name,'utf8'));const ok=passed(r);console.log(name,{pass:ok,confirmed:r.confirmed,riders:r.riders,wallSeconds:r.totalWallMs/1000,errors:r.errors,duplicateOrders:r.duplicateOrders,overCapacityRiders:r.overCapacityRiders});if(ok===false)process.exitCode=1}"
```

### Acceptance scope

No new application defects were identified during the checks
performed today. No additional full hosted benchmark was
executed, preserving resources for official evaluation.

The credential audit excludes unknown or rotated credentials
and values not supplied to the scanner. The hosted payment
secret and Gemini API key were not configured in today's
local audit environment.

OpenAPI verification confirms the presence of the required
operation declarations, not independently demonstrated
functional behavior of every operation.

Official evaluation remains pending. Free-tier availability,
approximate ETA, persistent dispatch retries, process-local
rate limiting and local intent classification remain documented
operating limitations.

The acceptance record does not represent production
certification or guaranteed availability.
