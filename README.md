# tomato-live

Food delivery backend with queue-based order dispatch, live rider tracking with ETA, signed payment webhooks and AI order support. Built with Node.js, TypeScript, Postgres and Redis.

## Status

Ready: project setup, database schema, health check, shared error format, API docs, login with roles, and the evaluation actors route. The features are being added one at a time.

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
| `npm test` | Runs the tests against a separate `tomato_test` database |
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
