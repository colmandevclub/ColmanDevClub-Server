# API runbook

Operational setup for the API. Secrets never go in this file: it records names and
where values live, not the values.

## MongoDB (S-0.20 / KAN-112, T-20, R-44.1, R-44.7)

### One shared database

The club runs **one** MongoDB Atlas M0 cluster and **one** database. Local
development, every Vercel preview and production all use it. This is a deliberate
owner decision (2026-11-28) and replaces the earlier plan of separate `dev` and
`prod` clusters (S-0.5, DESIGN §14).

What keeps it safe:

| Risk                                     | Guard                                                                                                       |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Tests writing to real data               | Tests use `mongodb-memory-server`; `connectToDatabase()` refuses any non-localhost URI when `NODE_ENV=test` |
| A seed or reset wiping production data   | Seed steps are additive and idempotent only. No `drop`, `deleteMany({})` or reset step runs against Atlas   |
| Preview or local code changing real data | Treat every preview and local run as production. Use clearly marked sample records and remove them by hand  |
| Running out of M0 connections (~500)     | `maxPoolSize: 5` per function instance, connection cached on `globalThis`                                   |

If a second database is ever added, give it its own `MONGODB_URI` on the Vercel
Preview environment. The code needs no change.

### Environment variable

| Name          | Where it is set                                                                       | Required                                                |
| ------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `MONGODB_URI` | Vercel API project → Settings → Environment Variables, **Preview** and **Production** | Yes on Vercel (boot fails without it); optional locally |
|               | Local `.env` (value from a lead)                                                      | Only for database-backed routes                         |
|               | CI                                                                                    | Not set; tests use the in-memory server                 |

Vercel environment names: `development` (local `vercel dev`), `preview` (every PR),
`production` (`main`). `VERCEL_ENV` is set by Vercel automatically.

Validation (`src/config/env.ts`): the value must be a `mongodb://` or
`mongodb+srv://` URI. Deployed environments (`VERCEL_ENV=preview|production`, or
`NODE_ENV=production`) require it and require `mongodb+srv://`, which Atlas
serves over TLS (R-44.1). Validation errors print the field name only.

### How the connection works

- `src/config/database.ts`: `connectToDatabase()` opens one Mongoose connection
  per function instance and caches the promise on `globalThis.__cdcMongoose`.
  Concurrent requests share the in-flight promise. A failed attempt clears the
  cache so the next request retries. Options: `maxPoolSize: 5`,
  `bufferCommands: false` (fail fast instead of queueing),
  `serverSelectionTimeoutMS: 5000`.
- `src/middleware/database.ts`: `requireDatabase`. Each database-backed domain
  router mounts it first (`router.use(requireDatabase)`). Health
  (`/api/v1/health`) and `/api/docs` never touch the database.
- Failures return `503 SERVICE_UNAVAILABLE` in the standard error envelope. Logs
  record only `{ event: 'database.connect_failed', reason: <error class name> }`,
  never the URI, host or driver message.

### Atlas setup checklist

- [ ] Cluster: M0, database user with `readWrite` on the club database only
- [ ] Network access: allow `0.0.0.0/0` (Vercel has no fixed egress IPs on Hobby); the strong generated password is the control
- [ ] `MONGODB_URI` set on Vercel Preview and Production
- [ ] **At-rest encryption (R-44.7):** confirm Atlas encryption at rest (on by default for every tier) and record it below

### Manual evidence

| Item                                                                   | Checked by | Date | Evidence |
| ---------------------------------------------------------------------- | ---------- | ---- | -------- |
| Atlas encryption at rest (R-44.7)                                      |            |      |          |
| Preview deploy boots with `MONGODB_URI` set                            |            |      |          |
| Swagger on the preview shows `SERVICE_UNAVAILABLE` in the error schema |            |      |          |
