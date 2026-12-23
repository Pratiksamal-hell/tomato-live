# Tomato Live API guide

[Overview](../README.md) · [Interactive documentation](https://tomato-live-2wor.onrender.com/docs/) · [Live OpenAPI JSON](https://tomato-live-2wor.onrender.com/docs/json)

Use `http://127.0.0.1:3000` for local checks. Send JSON with `Content-Type: application/json`. For authenticated routes, use `Authorization: Bearer <token>`. Replace path parameters with UUIDs. Keep tokens out of URLs.

## Endpoint index

| Method | Path | Access and purpose |
|---|---|---|
| GET | `/health` | Public process liveness |
| GET | `/ready` | Public migration marker and Redis PING, cached for 15 seconds |
| POST | `/api/eval/actors` | Public when evaluation is enabled. Creates synthetic identities |
| GET | `/api/admin/dispatch` | Admin only. Aggregate counts of pending, due, processing and expired-lease jobs |
| GET | `/api/auth/me` | Current authenticated identity |
| GET | `/api/riders/{id}/profile` | Rider's own capacity and availability |
| POST | `/api/orders` | Customer creates an order with an Idempotency-Key |
| GET | `/api/orders/{id}` | Owning customer, restaurant, actively assigned rider or authorized admin |
| POST | `/api/payments/webhook` | Payment signer submits a signed event |
| POST | `/api/orders/{id}/status` | Authorized actor advances or cancels an order |
| POST | `/api/riders/{id}/location` | Rider updates their own GPS fix |
| GET | `/api/riders/{id}/offers` | Rider lists pending offers before expiry |
| POST | `/api/riders/{id}/offers/{offerId}/accept` | Rider accepts their offer within 30 seconds |
| GET | `/api/riders/{id}/route` | Rider reads active pickup and drop-off stops |
| GET | `/api/orders/{id}/track` | Owning customer opens a server-sent event stream |
| POST | `/api/support/ask` | Owning customer asks about progress, ETA or delays |

## Walk through a delivery

### 1. Create test identities

Send this body to the evaluation endpoint. The response contains arrays named riders, restaurants and customers. Keep each actor's ID and token together. Tokens expire after 24 hours.

```json
{"riders":1,"restaurants":1,"customers":1,"rider_capacity":2,"near":{"lat":20.2961,"lng":85.8245}}
```

As the rider, send a location update about every five seconds. Coordinates must be numbers. Use a pickup and rider latitude between −85.05112878 and 85.05112878 degrees.

```json
{"lat":20.2965,"lng":85.825}
```

### 2. Place an order

Use the customer token and a new `Idempotency-Key` header. Replace the example restaurant UUID with one from step 1.

```json
{"restaurant_id":"f87fad6e-b822-4df7-9538-86764b1ec466","total":450,"delivery_location":{"lat":20.305,"lng":85.832}}
```

Save the returned order ID. HTTP 201 also applies to an identical retry. Use a positive numeric total with at most two decimal places.

### 3. Confirm mock payment

For a complete automatic example, run `npm run orders:check`. It creates its own order and cancels it after testing payment. For a manual order, use the following Node.js snippet in an ES module with the local signing secret loaded. Replace the example order ID and match the order total.

```js
import { createHmac, randomUUID } from "node:crypto";
const secret = process.env.PAYMENT_WEBHOOK_SECRET;
if (!secret) throw Error("Missing local signing secret");
const body = JSON.stringify({
  id: randomUUID(), type: "payment.succeeded",
  data: { order_id: "b16be202-9084-45ef-8730-c85bac05bad6", amount: 450 }
});
const t = Math.floor(Date.now() / 1000);
const mac = createHmac("sha256", secret).update(t + "." + body).digest("hex");
const response = await fetch("http://127.0.0.1:3000/api/payments/webhook", {
  method: "POST", redirect: "error", body,
  headers: { "Content-Type": "application/json", "X-Signature": "t=" + t + ",v1=" + mac }
});
console.log(response.status, await response.json());
```

A missing or invalid signature or an absolute timestamp difference greater than 300 seconds returns HTTP 401 (INVALID_SIGNATURE). The boundary is inclusive. Send the exact signed bytes. A duplicate event ID returns HTTP 409. A payment.failed event can later be followed by a distinct success event.

### 4. Dispatch and deliver

| Actor | Action |
|---|---|
| Restaurant | Submit `{"status":"ACCEPTED"}`, then `{"status":"READY"}` to the order status endpoint |
| Rider | Keep updating GPS. List offers and select the offer_id for this order. POST to its accept URL with no body or Content-Type header |
| Rider | Read the route, then submit `{"status":"PICKED_UP"}` at pickup and `{"status":"DELIVERED"}` at drop-off |
| Customer | Open tracking before delivery. Ask support using the same customer's token |

Customers can cancel PLACED or ACCEPTED orders. Restaurants can also cancel a READY order with a nonblank reason. Riders cannot cancel orders. Cancellation releases pending reservations and active assignments.

### 5. Read tracking and support responses

`GET /api/orders/{id}` returns authorized order details. The optional `rider_id` identifies an active assignment on READY or PICKED_UP orders, or the historical rider who completed a DELIVERED order (for the delivery receipt and confirmation). It is omitted if there is no active assignment on an open order or if the order is CANCELLED. A former rider cannot read the order after their assignment ends. Assignment history remains in PostgreSQL for audit. The REST receipt does not include rider GPS coordinates.

Tracking is different: the stream reports current assignment and live location only. Its final DELIVERED or CANCELLED frame has null rider_id and rider_location; delivered ETA is zero, and cancelled ETA is null.

Open the tracking URL with a Bearer header using a streaming HTTP client. Each SSE data frame contains order_id, status, rider_id, rider_location, eta_seconds and eta_minutes. Ignore comment heartbeats. Reconnect for a fresh snapshot after an interruption. Delivery and cancellation close the stream.

Send a support question with the customer's actual order ID.

```json
{"order_id":"b16be202-9084-45ef-8730-c85bac05bad6","question":"Why is my order delayed?"}
```

The response includes the answer, intent, status, ETA, delay reason and tools used. [Support logic and limitations](support.md)

## Handling errors

Use `error.request_id` for troubleshooting. HTTP 400 indicates invalid input, 401 missing or invalid credentials or signature, 403 forbidden access, 404 an unavailable resource and 409 a conflicting operation. For HTTP 429, wait the number of seconds in Retry-After. On HTTP 503 check storage and service configuration before retrying. Reuse the original idempotency key for an interrupted order creation.
