# Delivery replay

Open Delivery-Replay.html in a browser and click Play. The included recording is from an isolated local run against Tomato Live v0.8.2 with PostgreSQL and Redis. A timestamp is the time the script observed an event. Play advances once every four seconds. Select any row to inspect it.

## Record another run

Use a dedicated test store and an API on 127.0.0.1 port 3000 with evaluation enabled. The script creates two riders, two customers, a restaurant, one order and a simulated payment. Records persist. Keep other simulations stopped so unrelated riders cannot take the offer.

In Windows CMD, run npm start in the project root after building the server. In another terminal in the same folder run

```cmd
npm run replay:check
```

The script uses the local payment secret. It makes HTTP and SSE calls only. It writes delivery-<timestamp>.json in the current directory after all assertions pass. Use Load a run in the viewer to open that file. The viewer reads the file locally. The report contains descriptions, support answers and timings. Review new reports before sharing. Do not commit .env.

## What to explain

- The same order key returns the original ID. A repeated payment event has a different API contract and returns HTTP 409.
- The first rider deliberately does nothing. The server checks the deadline under lock. The replacement appears roughly 30 seconds later. Observations come from independent polling calls.
- Two requests try to accept the same replacement offer. Exactly one succeeds. This does not test two different orders competing for a slot. Run npm run dispatch:check for that case.
- Support and tracking agree on the order status at four checkpoints. The test also compares the ETA in minutes after movement and checks two delay codes. It does not grade the prose or test every possible question.
- The final SSE message contains no rider identity or location. The stream closes. This does not imply that the rider's GPS entry was removed from Redis.

The recording demonstrates a single synthetic order, not an official evaluator run. No deployment changes are needed.
