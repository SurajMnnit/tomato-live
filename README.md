# tomato-live

Food delivery backend with queue-based order dispatch, live rider tracking with ETA, signed payment webhooks and AI order support. Built with Node.js, TypeScript, Postgres and Redis.

## Status

Ready: project setup, database schema, health check, shared error format and API docs. The features are being added one at a time.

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
