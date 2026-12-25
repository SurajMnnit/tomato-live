# tomato-live

Food delivery backend with queue-based order dispatch, live rider tracking with ETA, signed payment webhooks and AI order support. Built with Node.js, TypeScript, Postgres and Redis.

## Status

Ready: project setup, database schema, health check, shared error format, API docs, login with roles, the evaluation actors route, orders with their status rules, the signed payment webhook, rider locations, dispatch, live tracking with ETA, and AI support. The features are being added one at a time.

## Run it locally

You need Node.js 22.12 or newer and Docker Desktop (running).

```powershell
npm install
Copy-Item .env.example .env
npm run services:up
npm run dev
```

- API docs: http://localhost:3000/docs (OpenAPI file at `/docs/json`)
- Health check: http://localhost:3000/health

The app applies new database migrations each time it starts.

If you don't use Docker, set `DATABASE_URL` and `REDIS_URL` in `.env` to any Postgres 16 and Redis 7 servers.

## Commands

| Command | What it does |
| --- | --- |
| `npm run dev` | Runs the API and restarts it when code changes |
| `npm test` | Runs the tests against a separate Postgres database (`tomato_test`) and Redis database (1) |
| `npm run typecheck` | Checks the types |
| `npm run build` then `npm start` | Builds and runs the production version |
| `npm run db:generate` | Writes a migration after `src/db/schema.ts` changes |
| `npm run services:down` | Stops local Postgres and Redis, and keeps their data |

## Accounts and roles

There are four roles: `customer`, `restaurant`, `rider` and `admin`.

- `POST /api/auth/register` creates a customer, restaurant or rider and returns a token. Restaurants also send their `location`.
- `POST /api/auth/login` returns a token.
- `GET /api/auth/me` shows who a token belongs to.

Send the token as `Authorization: Bearer <token>`. Tokens last 24 hours. Nobody can register as an admin: set `ADMIN_EMAIL` and `ADMIN_PASSWORD` and the account is created at startup.

## Orders

`POST /api/orders` needs an `Idempotency-Key` header and this body:

```json
{
  "restaurant_id": "<restaurant id>",
  "items": [{ "name": "Masala dosa", "quantity": 2, "price": 120.5 }],
  "drop": { "lat": 12.98, "lng": 77.6 }
}
```

The server works out `total`. There is no menu service, so prices come from the request.

- The same key and body returns the first order again, with the header `Idempotency-Replayed: true`. This also holds when the requests arrive at the same moment.
- The same key with a different body returns `409 IDEMPOTENCY_KEY_REUSED`.

`POST /api/orders/:id/status` with `{ "status": "READY" }` moves an order along:

| From | To | Who |
| --- | --- | --- |
| PLACED | ACCEPTED | the payment webhook, once the order is paid |
| ACCEPTED | READY | restaurant |
| READY | PICKED_UP | the assigned rider |
| PICKED_UP | DELIVERED | the assigned rider |
| PLACED, ACCEPTED | CANCELLED | customer, restaurant |
| READY | CANCELLED | restaurant |

Admins can make any change in the table. A restaurant may also send `ACCEPTED`: before payment it gets `409 PAYMENT_REQUIRED`, and afterwards it changes nothing. Every other change returns `409 ILLEGAL_TRANSITION`.

## Payments

The provider calls `POST /api/payments/webhook` when a payment succeeds, which moves the order from `PLACED` to `ACCEPTED`.

- **Forged:** the `X-Signature` header is checked against the exact bytes received, using `PAYMENT_WEBHOOK_SECRET`. A bad signature returns `401`.
- **Replayed later:** a signature older than 5 minutes returns `401`.
- **Repeated:** each event id is stored once. A repeat returns `200` with `"result": "duplicate"` and changes nothing, so the provider can retry safely.
- **Wrong amount:** an amount that differs from the order total returns `409 AMOUNT_MISMATCH`. Amounts are in rupees, like `total`.

To try it, `POST /api/payments/mock` with `{ "order_id": "..." }` plays the provider: it signs an event and sends it to the webhook.

## Rider locations

Riders send `{ "lat": 12.97, "lng": 77.59 }` to `POST /api/riders/:id/location` every 5 seconds.

- **Writes:** a ping is one round trip to Redis and never touches Postgres. Each ping replaces the rider's last one, so storage depends on the number of riders, not on the number of pings.
- **Nearest riders:** positions are in a Redis GEO index, so a search reads only the riders near the point. `GET /api/riders/nearby?lat=..&lng=..` shows the result to restaurants and admins.
- **Offline:** a rider who is silent for 60 seconds is offline and is left out of every search. Their next ping brings them back.

`GET /api/riders/:id` shows a rider's load, position and whether they are online.

## Dispatch

When an order becomes `READY`, its id goes on a BullMQ queue in Redis. A worker offers it to the nearest online rider with room, within `DISPATCH_RADIUS_KM`. No dispatching happens inside the HTTP request.

- `GET /api/riders/:id/offers` lists the offers a rider can accept now.
- `POST /api/riders/:id/offers/:offerId/accept` takes the order.
- `POST /api/riders/:id/offers/:offerId/reject` passes it on at once.

**No answer within 30 seconds:** the offer expires and the order goes to the next nearest rider. Riders who have not seen the order come first. If all of them let it pass, the nearest is asked again.

**An accept after the timeout** returns `409 OFFER_EXPIRED`. Accept and expiry both lock the order's row first, so only one of them can succeed.

**Never two riders for one order**
- An order has a single `rider_id` column, and accepting only fills it while it is empty.
- A unique index allows one open or accepted offer per order.

**Never more than a rider can carry**
- Accepting checks for room and takes it in one SQL statement.
- A database check refuses `active_orders` above `capacity`.
- Open offers count as taken places, so riders are not offered more than they can accept.

**Nothing gets lost:** `orders.next_dispatch_at` is saved together with the `READY` status. Every second the worker queues the orders that are due. This covers expired offers, orders that found no free rider, and jobs lost in a crash.

The worker runs inside the API process. Set `DISPATCH_WORKER_ENABLED=false` to run a process that only serves the API. Several workers can run at once.

## Live tracking

`GET /api/orders/:id/track` is a Server-Sent Events stream for the order's customer, restaurant, rider and admins. Send the token in the `Authorization` header, or as `?token=` from a browser `EventSource`, which cannot set headers.

| Event | When |
| --- | --- |
| `snapshot` | on connecting, then every 15 seconds |
| `status` | the status changes or a rider is assigned |
| `location` | the rider sends a ping |

Every event has the same fields:

```json
{
  "type": "location",
  "order_id": "...",
  "status": "PICKED_UP",
  "rider": {
    "id": "...",
    "location": { "lat": 12.97, "lng": 77.59, "seen_at": "2026-12-25T15:00:00.000Z" },
    "online": true
  },
  "pickup": { "lat": 12.96, "lng": 77.58 },
  "drop": { "lat": 12.98, "lng": 77.6 },
  "eta_seconds": 540,
  "eta_at": "2026-12-25T15:09:00.000Z"
}
```

The stream ends after `DELIVERED` or `CANCELLED`. The client should then close its `EventSource`, which would otherwise reconnect.

**ETA** adds up what is left: cooking (15 minutes), finding a rider (3), handovers (2 each) and riding at 20 km/h, with straight lines made 30% longer to allow for roads. It is worked out again on every event. These are fixed averages, not learned from past deliveries or traffic.

**More than one server:** pings and status changes travel over Redis pub/sub, so a customer connected to one server sees a rider who pings another. Pub/sub can lose a message if a connection drops, and the 15-second snapshot corrects that.

## AI support

`POST /api/support/ask` with `{ "question": "why is it late?", "order_id": "..." }` answers in plain words. Without an `order_id` it uses the person's latest unfinished order.

```json
{
  "answer": "Sorry about the wait! The restaurant needs longer than planned, and your food should arrive in about 14 minutes.",
  "source": "ai",
  "tools_used": ["get_delay_reason"],
  "order": { "order_id": "...", "status": "ACCEPTED", "eta_minutes": 14, "late": true, "delay_reason": "KITCHEN_SLOW" }
}
```

**How it stays with the facts**
1. Gemini must call a tool that reads the order from the database before it can answer. The tools only show orders that the person may see.
2. It has to state the order's status next to its message. The server compares both with the database: a wrong status, a phrase that does not fit the status, or a number that is not in the order data gets the answer thrown away.
3. If that happens, or Gemini is busy or not set up, the server writes the answer itself from the same facts, and `source` is `rules`.

`order` always comes from the database, never from the model. Step 2 looks for known phrases, so an unusual wording could slip through, and `order` is the field to rely on.

**Delay reasons for ops:** `GET /api/support/delays` (admin) lists the late orders and counts them by reason. An order is late when it will arrive more than 2 minutes after the time planned at payment. The reason is the stage that ran over the most: `AWAITING_PAYMENT`, `KITCHEN_SLOW`, `NO_RIDER_AVAILABLE`, `RIDERS_DID_NOT_ACCEPT`, `RIDER_SLOW_TO_RESTAURANT`, `RIDER_OFFLINE` or `SLOW_RIDE`. This is worked out by code from the order's history, not by AI, so the same order always gets the same reason.

Set `GEMINI_API_KEY` to turn the AI on.

## Evaluation actors

`POST /api/eval/actors` creates riders, restaurants and customers in bulk and returns their tokens. It exists only when `EVAL_ROUTES_ENABLED=true`, and needs no login while it is on.

## Error format

Every error has the same shape:

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "The request is not valid.",
    "details": [{ "path": "body.lat", "message": "Invalid input" }],
    "request_id": "0b9c6a1e-..."
  }
}
```

## Layout

```
src/
  server.ts    starts the process
  app.ts       builds the API and connects Postgres and Redis
  config.ts    checks environment settings
  db/          schema, connection and migrations runner
  http/        shared error format and docs
  modules/     one folder per feature
drizzle/       SQL migrations
test/          tests against real Postgres and Redis
```
