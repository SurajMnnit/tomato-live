# tomato-live

Food delivery backend with queue-based order dispatch, live rider tracking with ETA, signed payment webhooks and AI order support. Built with Node.js, TypeScript, Postgres and Redis.

**Live app:** https://tomato-live-5uzn.onrender.com ([API docs](https://tomato-live-5uzn.onrender.com/docs))

See [ARCHITECTURE.md](ARCHITECTURE.md) for how it works and why.

## Test logins

These accounts are on the live app. Log in with `POST /api/auth/login`, then paste the token under **Authorize** in the [docs](https://tomato-live-5uzn.onrender.com/docs).

| Role | Email | Password |
| --- | --- | --- |
| Customer | `customer@tomato.test` | `demo12345` |
| Restaurant | `restaurant@tomato.test` | `demo12345` |
| Rider | `rider@tomato.test` | `demo12345` |

For many accounts at once, call `POST /api/eval/actors`. It needs no login and returns tokens. The live admin password is not published here. A local copy creates the admin from `.env.example`.

## Feature status

| Feature | Status |
| --- | --- |
| M1 Accounts, four roles, validation, one error format | Done |
| M2 Order states and idempotent orders | Done |
| M3 Rider locations, nearest riders, offline after 60 seconds | Done |
| M4 Dispatch with a 30-second accept, safe in parallel | Done |
| M5 Live tracking with ETA | Done |
| M6 Signed payment webhook and mock provider | Done |
| M7 AI support and delay reasons | Done. Rules answer when Gemini is slow or busy |
| G1 Tests for dispatch races | Done |
| G2 Simulator with 200 orders and 100 riders | Done |
| Bonus: batching, surge-aware dispatch, rate limits | Done |
| Refunds, road distances, frontend | Not built |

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

[.env.example](.env.example) explains each setting. Only `GEMINI_API_KEY` is empty, and the app also works without it.

## Commands

| Command | What it does |
| --- | --- |
| `npm run dev` | Runs the API and restarts it when code changes |
| `npm test` | Runs the tests against a separate Postgres database (`tomato_test`) and Redis database (1) |
| `npm run simulate` | Plays 200 orders and 100 moving riders against a running server |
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

**Two orders on one route:** a rider who is about to collect an order gets the next one first, if it is collected within 300 m of the first and dropped within 2 km of it. `GET /api/riders/:id/route` returns all of a rider's stops in one order: always the nearest stop next, and never a drop before its pickup.

**Surge:** an area is in surge when more orders wait there than its online riders have room for. Dispatch then searches twice as far, and also combines orders collected within 1 km and dropped within 4 km. `GET /api/riders/surge?lat=..&lng=..` shows restaurants and admins the numbers. Waiting orders are counted over the last 10 minutes, so an order that is stuck does not cause a surge.

## Rate limits

| What | Limit a minute | Setting |
| --- | --- | --- |
| Placing orders | 600 per customer | `RATE_LIMIT_ORDERS` |
| Support questions | 30 per person | `RATE_LIMIT_SUPPORT` |
| Register, and login | 60 each per address | `RATE_LIMIT_LOGIN` |

Above the limit the answer is `429 RATE_LIMITED` with a `Retry-After` header. The counts are in Redis, so several servers share them. If Redis is down, requests are let through. Rider pings and payment webhooks have no limit. Behind a proxy, set `TRUST_PROXY_HOPS` to the number of proxies, or everyone appears to share one address.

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

## Simulator

With the server running, open a second terminal:

```powershell
npm run simulate
npm run simulate -- --orders 300 --riders 100 --seconds 120
npm run simulate -- --url https://your-app.onrender.com
```

It uses only the HTTP API. Customers place every order twice at the same moment and pay through the signed webhook, restaurants cook, and riders move, ping every 5 seconds, accept, reject, and sometimes accept after the 30 seconds are over. Some customers follow the live stream to the end. The script fails if two riders get one order, a rider carries too many, a late accept works, or an order is not delivered. Riders move faster than real ones so that a run takes minutes.

With 300 orders in 2 minutes and 100 riders, all 300 were delivered and no order had two riders. In that run riders answered their offers at once: an order waited 0.6 s for its rider in the typical case, and 1.3 s or less in 95% of cases. It ran on one machine with the server, Postgres and Redis together.

GitHub Actions runs the type check, all tests and a simulation on every push to `main` (`.github/workflows/test.yml`).

## Deploy

`render.yaml` describes the whole setup for [Render](https://render.com): the app (built from the `Dockerfile`), Postgres and Redis, all on free plans.

1. Sign up with GitHub, then choose New and Blueprint, and pick this repository.
2. Apply it. Render creates the three parts, connects them and makes a random `JWT_SECRET`.
3. Open `https://<your app>.onrender.com/health` and `/docs`, then run the simulator against that address.
4. To turn the AI on, add `GEMINI_API_KEY` under Environment in the web service.

A free web service sleeps after 15 minutes without requests, and dispatch and live streams stop with it. The next request wakes it in about a minute, and orders that were waiting are then dispatched. An uptime monitor that opens `/health` every 5 minutes keeps it awake. Free Postgres expires after 30 days.

The app stops at startup and names the setting in its logs if one is wrong or missing. Turn `EVAL_ROUTES_ENABLED` off when the evaluation is over.

## Known limits

- ETAs use straight lines and fixed averages, not real roads or traffic.
- Surge and batching use fixed distances. Real ones would be tuned per city.
- If Redis is down, orders and payments still work, but rider locations and dispatch wait until it is back.
- Refunds are not built, so cancelling a paid order does not return the money.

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

## AI usage log

I built this with Claude (Anthropic) as a coding assistant, working from the brief one feature at a time.

| Part | What Claude did | What I did |
| --- | --- | --- |
| Plan and design | Listed the requirements, proposed the stack and the design | Agreed the stack and the order of work |
| Code, database schema and migrations | Wrote most of it | Ran each step on my machine, reported what failed, committed it |
| Tests and simulator | Wrote them and ran them | Ran the tests and set up GitHub Actions |
| Deployment | Wrote the `Dockerfile`, `render.yaml` and the steps | Chose Render, deployed, set the secrets and the uptime monitor |
| Checks on the live app | Ran the simulator and API checks against it | Reviewed the results |
| README and ARCHITECTURE | Wrote the drafts | Decided what to include |

Inside the app, Gemini writes support answers. The server checks them against the database, as described under AI support.

## Layout

```
ARCHITECTURE.md  how it works and why
src/
  server.ts    starts the process
  app.ts       builds the API and connects Postgres and Redis
  config.ts    checks environment settings
  db/          schema, connection and migrations runner
  http/        shared error format, login checks, rate limits and docs
  modules/     one folder per feature
drizzle/       SQL migrations
scripts/       the simulator
test/          tests against real Postgres and Redis
```
