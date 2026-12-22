# Order support

Send a customer Bearer token to `POST /api/support/ask`. Replace the example UUID with an order owned by that customer.

```json
{
  "order_id": "501ebc40-9936-40b9-b678-f5b134dc199c",
  "question": "Why is it late?"
}
```

Supply either `question` or `message`, up to 500 characters. The server returns 401 for missing credentials, 403 for another role and 404 for an unknown order or one owned by another customer.

## How answers are produced

A local multinomial Naive Bayes classifier learns word frequencies from the short English examples in `src/intent.ts` at startup. It uses equal class priors and add-one smoothing. It selects one of three read-only plans. No external model, API key or network call for inference is required.

| Intent | Tools called in order | Purpose |
| --- | --- | --- |
| TRACK | get_order, get_tracking | Current stage and available ETA |
| DELAY | get_order, get_tracking, classify_delay | Current stage and an observed condition |
| OTHER | get_order | Verify ownership and explain supported questions |

The classifier cannot supply IDs, SQL, status values or response text. The server binds the authenticated customer and the supplied order ID to a parameterized PostgreSQL query. Tracking uses the same Redis position and estimate calculation as the SSE route. Missing or stale GPS suppresses the estimate. Delivery returns zero minutes.

A delay classification describes current evidence. For example, AWAITING_READY means the restaurant has accepted the order and has yet to mark it ready. UNKNOWN means there is no confirmed cause. The system has no promised delivery deadline, traffic feed or kitchen telemetry. It cannot determine actual lateness or attribute blame. The small vocabulary may misclassify unfamiliar wording and mixed requests.

Successful calls write an audit row with structured fields including the intent, tool names, response mode, delay code and latency. The grounding flag checks the order identity and stage in the rendered reply. It does not measure the classifier's accuracy. To inspect aggregate classifications with existing database access, use the following query.

```sql
SELECT delay_reason, count(*) AS support_requests
FROM support_audits
WHERE intent = 'DELAY'
GROUP BY delay_reason
ORDER BY support_requests DESC;
```

## Verification

Run `npm run check`, then `npm start`. In a second terminal run `npm run support:check`. This creates demo actors and one test order using the configured storage. It checks access restrictions, the accepted stage, the delay classification, an in-transit estimate and delivery. Never paste tokens into reports or commit the environment file.
