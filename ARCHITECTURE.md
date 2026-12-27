# Architecture

One Node.js process holds four parts with clear borders: the order API, the dispatch worker, rider location ingestion and the live tracking gateway. Postgres stores what must never be lost. Redis stores what changes every second.

```mermaid
flowchart LR
  C[Customer] -->|orders, support| API
  R[Restaurant] -->|READY| API
  P[Payment provider] -->|signed webhook| API
  D[Rider] -->|pings, accept| API
  API[Order API] --> PG[(Postgres)]
  API -->|order id| Q[[BullMQ queue in Redis]]
  Q --> W[Dispatch worker]
  W -->|offers| PG
  W -->|nearest riders| GEO[(Redis GEO)]
  API -->|positions| GEO
  API -->|changes| PS{{Redis pub/sub}}
  PS --> SSE[Tracking gateway]
  SSE -->|live events| C
  API -->|support questions| G[Gemini]
```

## An order, step by step

1. The customer places an order. It is `PLACED`.
2. The payment webhook arrives. The signature is checked and the order becomes `ACCEPTED`.
3. The restaurant marks it `READY`. The same statement sets `next_dispatch_at`. After the commit, the order id goes on the queue and the request ends.
4. The worker picks the best rider and saves an offer that ends in 30 seconds.
5. The rider accepts, and the order gets its `rider_id`.
6. The rider moves it to `PICKED_UP` and `DELIVERED`. Customers see each change and each ping on their stream.

## Where data lives

| Data | Place | Why |
| --- | --- | --- |
| Accounts, orders, offers, payment events, order history | Postgres | It must survive a crash, and its rules protect it |
| Rider positions and last-seen times | Redis | They change every 5 seconds, and only the newest matters |
| Dispatch queue | Redis | Fast, and it can be rebuilt from Postgres |
| Rate limit counters | Redis | Shared by all servers, and they expire by themselves |

## Data model

```mermaid
erDiagram
  users ||--o| restaurants : "is a"
  users ||--o| riders : "is a"
  users ||--o{ orders : places
  restaurants ||--o{ orders : cooks
  riders |o--o{ orders : delivers
  orders ||--o{ offers : "is offered in"
  riders ||--o{ offers : receives
  orders ||--o{ order_events : "has history in"
  orders ||--o{ payment_events : "is paid by"
  orders ||--o| idempotency_keys : "was created with"

  users {
    uuid id PK
    enum role
    text email UK
    text password_hash
  }
  restaurants {
    uuid user_id PK
    float lat
    float lng
  }
  riders {
    uuid user_id PK
    int capacity
    int active_orders "0 to capacity"
  }
  orders {
    uuid id PK
    uuid customer_id FK
    uuid restaurant_id FK
    uuid rider_id FK "empty until accepted"
    enum status
    enum payment_status
    jsonb items
    numeric total
    timestamp next_dispatch_at
  }
  offers {
    uuid id PK
    uuid order_id FK
    uuid rider_id FK
    enum status
    timestamp expires_at
  }
  order_events {
    bigint id PK
    uuid order_id FK
    enum from_status
    enum to_status
    uuid actor_id FK
  }
  payment_events {
    text id PK "the provider's event id"
    uuid order_id FK
    numeric amount
  }
  idempotency_keys {
    uuid customer_id PK
    text key PK
    text request_hash
    uuid order_id FK
  }
```

Rules that the database itself enforces:

| Rule | How |
| --- | --- |
| One open or accepted offer per order | Partial unique index on `offers.order_id` |
| A rider never carries more than their capacity | Check on `riders` |
| An order is paid before it is accepted | Check on `orders` |
| A picked-up order has a rider | Check on `orders` |
| A payment event counts once | Primary key of `payment_events` |
| An idempotency key makes one order per customer | Primary key of `idempotency_keys` |

## Never two riders for one order

Three layers, so a mistake in one is caught by the next:

1. **Lock.** Accepting, expiring and offering all lock the order's row first, so they happen one after another.
2. **Condition.** Accepting fills `rider_id` only while the order is `READY` and `rider_id` is empty.
3. **Index.** The unique index `offers_one_active_per_order` allows one open or accepted offer per order, whatever the code does.

For a rider's capacity, one `UPDATE` checks for room and takes it, and a check constraint refuses `active_orders` above `capacity`. Open offers count as taken places when a rider is chosen.

Every transaction locks the order first and then at most one rider, so two of them cannot wait for each other forever.

## Accepting after the timeout

The accept compares `expires_at` with the database clock while it holds the lock, so servers with different clocks agree. A late accept gets `409 OFFER_EXPIRED`. The worker expires the offer and asks the next rider. Accept and expiry need the same lock, so only one can win.

## Nothing gets lost

`orders.next_dispatch_at` says when an order needs attention. Every second the worker queues the orders that are due: offers that ran out, orders that found no rider, and jobs lost in a crash. The queue makes dispatch fast, and Postgres makes it certain. Redis can lose all its data without losing an order.

## Location writes

A ping is one round trip to Redis with four commands: update the GEO index, the last-seen time and the last position, then publish it. Nothing goes to Postgres.

- Each ping replaces the last one, so storage depends on the number of riders, not on time.
- One process handled about 5,700 pings a second on a 4-core machine. That is about 28,000 riders at one ping every 5 seconds.
- To grow further, run more API processes, and then split the GEO index by city.

Riders who are silent for 60 seconds are removed from the index by a script that runs before each search.

## Live tracking

Server-Sent Events, because data only flows from server to customer, and browsers reconnect by themselves. Each server has one Redis subscription and passes messages on to its own clients, so any server can serve any customer. A full snapshot every 15 seconds corrects anything pub/sub lost.

The ETA adds up the stages that are left: cooking, finding a rider, handovers, and riding at 20 km/h over the straight distance plus 30%.

## Payments

The HMAC is checked against the exact bytes received, in constant time, and signatures older than 5 minutes are refused. The provider's event id is a primary key, so a repeated event changes nothing. A database check makes an unpaid order impossible to accept.

## AI support

Gemini may only answer after it has called a tool that reads the order. The server then compares the status, known phrases and every number in its answer with the database. If something does not match, or Gemini is slow, the server writes the answer itself from the same facts. Delay reasons come from code, not AI, so they are always the same for the same order.

## Bonus features

- **Batching:** a rider who is about to collect a nearby order that goes the same way is preferred over the nearest rider.
- **Surge:** when more orders wait in an area than its riders can take, the search radius doubles and batching limits loosen.
- **Rate limits:** a counter per person or address in Redis, for orders, logins and support questions.

## Trade-offs

| Choice | Instead of | Cost |
| --- | --- | --- |
| One deployable with modules | Separate services | All parts restart together. `DISPATCH_WORKER_ENABLED` can already turn the worker off in some processes |
| Redis GEO | PostGIS | Positions are lost if Redis restarts, and come back with the next ping |
| SSE | WebSocket | One direction only, which is all tracking needs |
| Offer to one rider at a time | Offer to many, first one wins | A slow rider can cost 30 seconds, but nobody accepts an order that is already gone |
| Fixed averages for the ETA | A maps service | Less exact, but free and always available |

## What comes next

Real road distances for the ETA, refunds for cancelled orders, metrics with alerts, and the worker in its own process.
