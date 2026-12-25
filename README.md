# Tomato Live: order dispatch and live tracking backend

Node.js 22, Express 5, PostgreSQL, Redis (GEO, pub/sub), BullMQ. API docs are served at `/docs`.

## Run

```bash
docker compose up --build        # API on http://localhost:3000
```

Without Docker: start PostgreSQL and Redis, copy `.env.example` to `.env`, then
`npm ci && node --env-file=.env src/server.js`.

## Test

```bash
# Server must run with ENABLE_EVAL=true and OFFER_TIMEOUT_MS=2000
npm test
# Load test, run against a server with the default 30 s timeout
ORDERS=300 RIDERS=100 DURATION_S=120 npm run simulate
```

Local run on one machine (API, Postgres and Redis together), 100 riders and 300 orders in 120 s:
300 assigned, 300 delivered, 0 double assignments, 0 capacity violations,
READY-to-accepted p50 514 ms and p95 984 ms (simulated riders poll every second).

## Architecture

```
client ─► Order API ─► PostgreSQL (orders, offers, payments: source of truth)
              │
              ├─► BullMQ queue ─► dispatch worker ─► offers
rider ping ───┼─► Redis GEO (locations only, no SQL write)
              └─► Redis pub/sub ─► SSE gateway ─► customer
```

One deployable, separate modules in `src/modules`. Dispatch never runs inside the HTTP request.

## Order flow

`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`

| Move | Who | Rule |
|---|---|---|
| ACCEPTED, READY | restaurant | ACCEPTED needs a successful payment |
| PICKED_UP, DELIVERED | assigned rider | |
| CANCELLED | customer, restaurant | only from PLACED or ACCEPTED |
| CANCELLED | admin | also from READY |

Admins may make any legal transition. The admin account comes from `ADMIN_EMAIL` and `ADMIN_PASSWORD`.

## How double assignment is prevented

1. Every change to an order locks its row (`SELECT … FOR UPDATE`).
2. A slot is reserved atomically: `UPDATE users SET load = load + 1 WHERE id = $1 AND load < capacity`.
3. A partial unique index allows only one live offer per order.
4. `CHECK (load <= capacity)` is the final guard.

A pending offer counts towards capacity. Expiry, cancellation and delivery release the slot.

**Accept after timeout:** the database clock decides. A late accept gets `410 OFFER_EXPIRED`
(or `409` if already expired by the worker) and the order goes to the next rider.

**Lost queue jobs:** a sweeper every 2 s expires overdue offers and retries unassigned orders.

## Location write scaling

A ping is one Redis transaction (`GEOADD` + `ZADD`) with no location row in Postgres.
10,000 riders pinging every 5 s is about 2,000 pings per second (estimate, not load tested).
To go further: run more API instances, then shard the GEO key by city or zone.
Riders silent for 60 s are removed.

## Payments

`X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`, constant-time comparison,
5 minute window. A repeated event id returns `409 DUPLICATE_EVENT` and changes nothing.

## AI support

`POST /api/support/ask` `{ "order_id"?, "question" }`. With `ANTHROPIC_API_KEY` set, the model
must read data through the `get_order_facts` tool; answers claiming a stage the order has not
reached are discarded. Without a key, or on any failure, a rule-based answer is used.
`status`, `eta_seconds` and `delay_reason` always come from the database.
Delay reasons for ops: `GET /api/ops/delays` (admin).

## Live tracking

`GET /api/orders/:id/track` (SSE). Send a Bearer header, or `?token=` for browser `EventSource`.
Events: `snapshot`, `payment`, `rider_assigned`, `status`, `location` (with `eta_seconds`).
ETA uses straight-line distance × 1.3 at 20 km/h plus a kitchen estimate.

## Request bodies

```json
POST /api/orders          (header Idempotency-Key)
{ "restaurant_id": "uuid",
  "items": [{ "name": "dosa", "qty": 2, "price": 60 }],
  "delivery_location": { "lat": 13.08, "lng": 80.27 } }

POST /api/orders/:id/status    { "status": "ACCEPTED" }
POST /api/riders/:id/location  { "lat": 13.08, "lng": 80.27 }
```

Errors always look like `{ "error": { "code", "message", "details?" } }`.

## Bonus

- **Batching:** a rider already collecting from the same restaurant, for a drop within 1.5 km,
  is preferred if at most 500 m farther than the nearest free rider.
- **Rate limiting:** Redis fixed window on register, login, order creation and support.

## Known limits

- Item prices come from the client because the brief has no menu service.
- Surge-aware assignment is not implemented.
- `/api/eval/actors` is unauthenticated by design of the test hooks. Disable `ENABLE_EVAL` outside evaluation.

## Deploy (Render)

New → Blueprint → select this repository. `render.yaml` creates the API, PostgreSQL and Redis.
