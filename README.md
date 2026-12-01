# TaskHub API

![CI](https://github.com/<your-username>/taskhub-api/actions/workflows/ci.yml/badge.svg)

A **multi-tenant SaaS backend** for team project and task management. Many organizations share one
database with strict data isolation. Built to demonstrate production-grade backend engineering:
tenant isolation, JWT auth with refresh-token rotation, role-based access control, transactional audit
logs, Redis caching and rate limiting, background jobs, and a CI/CD pipeline.

**Design decisions and their trade-offs:** [DECISIONS.md](./DECISIONS.md)

## Highlights

- **Tenant isolation by construction.** The organization is derived from a verified membership on every
  request, never from user input. Cross-tenant access returns `404`, so ids cannot be probed.
- **Authentication done carefully.** 15-minute access JWTs, single-use rotating refresh tokens with
  reuse detection (a replayed token revokes the whole session), argon2id password hashing.
- **RBAC with explicit permissions.** Four roles mapped to permissions in one table. Routes declare the
  permission they need.
- **Audit trail in the same transaction as the change.** A change can never exist without its audit
  entry. Updates record only the fields that changed.
- **Redis for speed and protection.** Atomic Lua-script rate limiting (per IP, per email, per user,
  per organization) and a cache-aside membership lookup with invalidation after commit. Both fail open.
- **Background jobs with BullMQ.** A separate worker process sends emails with retries, backoff and
  idempotent job ids, and runs a scheduled overdue-task digest.
- **Measured performance.** Composite indexes chosen with `EXPLAIN ANALYZE` on 100k seeded rows
  (<before> ms → <after> ms for the main task-board query). Cursor pagination and Postgres full-text search.
- **Tested at three levels.** <N> unit and integration tests on a dedicated test database, security
  regression tests, coverage thresholds on security-critical files, and mutation testing.
- **Documented and automated.** OpenAPI generated from the same Zod schemas that validate requests,
  contract tests that keep docs and responses in sync, a multi-stage non-root Docker image, and GitHub
  Actions (lint, type-check, tests, image build, container smoke test).

## Quick start (only Docker required)

```bash
git clone https://github.com/<your-username>/taskhub-api.git
cd taskhub-api
docker compose up --build
```

That starts PostgreSQL, Redis, a fake mail server, runs the migrations, and launches the API and the
background worker.

| What | Where |
|---|---|
| API | http://localhost:3000/api/v1 |
| Interactive docs (Swagger UI) | http://localhost:3000/docs |
| OpenAPI document | http://localhost:3000/openapi.json |
| Emails sent by the app (Mailpit) | http://localhost:8025 |
| Health | http://localhost:3000/health |

**Take the tour.** A scripted walkthrough registers two users, builds an organization with a project and
tasks, then proves the guarantees: a viewer is refused (403), another tenant is invisible (404), and a
reused refresh token is rejected (401).

```bash
npx newman run postman/taskhub-tour.postman_collection.json --env-var baseUrl=http://localhost:3000
```

Or import `postman/taskhub-tour.postman_collection.json` into Postman and run it. Import
`http://localhost:3000/openapi.json` to get every endpoint.

> The secrets used by `docker compose up` are development defaults. Set real values before deploying
> (see [Configuration](#configuration)).

## Local development

```bash
npm install
cp .env.example .env        # PowerShell: Copy-Item .env.example .env
npm run infra               # PostgreSQL, Redis and Mailpit in Docker
npx prisma migrate deploy
npm run dev                 # terminal 1: the API (auto-reload)
npm run dev:worker          # terminal 2: background jobs
```

| Command | What it does |
|---|---|
| `npm run dev` / `npm run dev:worker` | API / worker with auto-reload |
| `npm run infra` / `npm run infra:down` | start / stop the databases |
| `npm run stack` | the whole stack in containers |
| `npm run db:migrate` | create and apply a migration during development |
| `npm run test:unit` / `test:integration` | the two test suites |
| `npm run test:coverage` | unit tests with coverage thresholds |
| `npm run mutation` | mutation testing on the critical files |
| `npm run ci` | everything CI runs: lint, type-check, tests, build |
| `npm run tour` | the Postman walkthrough against a running API |
| `npm run docs:export` | write `openapi.json` |

## Architecture

```mermaid
flowchart LR
  Client["Client<br/>Swagger UI / Postman"] -->|HTTP + JWT| API
  subgraph compose [Docker Compose]
    API["API process<br/>Express + TypeScript"]
    Worker["Worker process<br/>BullMQ"]
    PG[(PostgreSQL)]
    Redis[(Redis)]
    Mail["Mailpit<br/>SMTP + inbox"]
  end
  API -->|data, transactions| PG
  API -->|cache, rate limits, enqueue jobs| Redis
  Worker -->|consume jobs| Redis
  Worker -->|read data| PG
  Worker -->|send email| Mail
```

**What happens to a request**

```mermaid
flowchart LR
  A[Request] --> B["Request id<br/>+ logging"]
  B --> C["Security headers<br/>+ body limit"]
  C --> D["Rate limit<br/>IP / user"]
  D --> E["Authenticate<br/>verify JWT"]
  E --> F["Validate<br/>Zod"]
  F --> G["Authorize<br/>membership + permission"]
  G --> H["Service<br/>one transaction:<br/>change + audit entry"]
  H --> I[Response]
  F -. errors .-> J["Central error handler<br/>consistent JSON + request id"]
  G -. errors .-> J
  H -. errors .-> J
```

**Data model**

```mermaid
erDiagram
  USER ||--o{ MEMBERSHIP : has
  ORGANIZATION ||--o{ MEMBERSHIP : has
  ORGANIZATION ||--o{ PROJECT : owns
  PROJECT ||--o{ TASK : contains
  TASK ||--o{ COMMENT : has
  USER ||--o{ TASK : "assigned to"
  USER ||--o{ REFRESH_TOKEN : holds
  ORGANIZATION ||--o{ INVITATION : issues
  ORGANIZATION ||..o{ AUDIT_LOG : "recorded for (no foreign key)"
```

Every tenant-owned table carries `organization_id`. Audit logs deliberately have no foreign keys, so
history survives deleting an organization or a user.

## How the important parts work

**Tenant isolation.** The URL contains `/orgs/:orgId/...`, but a user can type any id there. The
`authorize` middleware therefore looks up *the caller's own membership* for that organization and stores
it on the request. Controllers and services read the organization from that verified membership, and every
query and every update or delete filters by it (`where: { id, organizationId }`). A non-member gets `404`.
Integration tests attack this boundary on every route.

**Authentication.** Access tokens are short-lived JWTs. Refresh tokens are random strings stored only as
HMAC hashes. Each use rotates the token; presenting an already-used one revokes the whole session family,
since two parties then hold the same secret.

**Audit log.** Every mutation runs inside one database transaction that also writes the audit entry.
A test makes the audit write fail and verifies the change was rolled back.

**Caching and rate limits.** The membership lookup that every request needs is cached for 60 seconds and
deleted after the transaction commits whenever a role changes, a member is removed, or an organization is
deleted. Limits use an atomic Lua script. If Redis is down, both features fail open and the API keeps working.

**Background jobs.** The API only enqueues. A separate worker sends emails with exponential backoff, treats
permanent failures as unrecoverable, and deduplicates jobs with deterministic ids. A cron job fans out one
overdue-task digest per user per day.

## API overview

Full reference at `/docs`. Roles are VIEWER < MEMBER < ADMIN < OWNER.

| Area | Endpoints | Who can use them |
|---|---|---|
| Auth | register, login, refresh, logout | anyone |
| Auth | me | any signed-in user |
| Organizations | create, list mine | any signed-in user |
| Organizations | get | VIEWER and up |
| Organizations | rename | ADMIN and up |
| Organizations | delete | OWNER |
| Members | list | VIEWER and up |
| Members | add, change role, remove | ADMIN and up |
| Invitations | create, list, revoke | ADMIN and up |
| Invitations | accept | the invited user |
| Projects | read / write | VIEWER+ / ADMIN+ |
| Tasks, comments | read / write | VIEWER+ / MEMBER+ |
| Audit log | read | ADMIN and up |

Tasks support filtering (status, priority, assignee, project, due dates, overdue), sorting, full-text
search, and cursor pagination.

## Testing

| Layer | What it proves | Command |
|---|---|---|
| Unit | each file keeps its promises, with every boundary mocked | `npm run test:unit` |
| Integration | the pieces work together on real Postgres and Redis | `npm run test:integration` |
| Security regression | forged tokens, mass assignment, cross-tenant access, data leaks | part of integration |
| Contract | every documented route exists; real responses match the documented schemas | part of integration |
| Mutation | the tests fail when the code is deliberately broken | `npm run mutation` |

Integration tests run on their own `taskhub_test` database, which is created and migrated automatically
(and refused if the name does not end in `_test`).

## Project structure

```
src/
  config/        validated environment and logger
  lib/           Prisma, Redis and cache clients
  middleware/    auth, authorization, validation, rate limits, errors
  modules/       auth, organizations, invitations, projects, tasks, comments, audit, rbac
  jobs/          BullMQ queues, processors, workers, scheduler, emails
  docs/          OpenAPI generated from the Zod schemas
  app.ts         builds the Express app
  server.ts      API entry point
  worker.ts      worker entry point
prisma/          schema and migrations
tests/           unit/ and integration/
scripts/         seed data and Postman generator
postman/         the quick-tour collection
```

## Configuration

| Variable | Purpose | Default |
|---|---|---|
| `DATABASE_URL` | PostgreSQL connection | required |
| `REDIS_URL` | Redis connection | required |
| `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET` | signing keys (32+ characters, different from each other) | required |
| `PORT` | HTTP port | `3000` |
| `ACCESS_TOKEN_TTL_SECONDS`, `REFRESH_TOKEN_TTL_DAYS` | token lifetimes | `900`, `7` |
| `RATE_LIMIT_ENABLED` | switch rate limiting on or off | `true` |
| `TRUST_PROXY_HOPS` | proxies in front of the API (set to `1` behind a load balancer) | `0` |
| `SMTP_HOST`, `SMTP_PORT`, `MAIL_FROM` | outgoing mail | Mailpit on localhost |
| `APP_URL` | public URL used in emails and the docs | `http://localhost:3000` |
| `JOB_BACKOFF_MS`, `OVERDUE_SCAN_CRON` | job retry delay and digest schedule | `2000`, `0 8 * * *` |
| `TEST_DATABASE_URL`, `TEST_REDIS_URL` | test infrastructure | local `taskhub_test`, Redis db 1 |

## Deploying

Build the image (or pull `ghcr.io/<your-username>/taskhub-api`) and run it as three roles: the API
(`node dist/server.js`), the worker (`node dist/worker.js`), and a migration step
(`npx prisma migrate deploy`) before each release. Use managed PostgreSQL and Redis, new random JWT
secrets, `NODE_ENV=production`, `TRUST_PROXY_HOPS` matching your proxy, and a real SMTP provider.

## Known limitations

Honest scope boundaries, and what I would do next:

- **Jobs can be lost in a narrow window.** Emails are queued after the database commit, so a crash
  between the two drops the job. A transactional outbox would close it.
- **Access tokens cannot be revoked early.** A removed or deleted user keeps API access for up to 15
  minutes (organization membership changes take effect immediately).
- **No email verification or password reset yet.**
- **Fixed-window rate limiting** allows bursts at window boundaries. A sliding window would be smoother.
- **Isolation is enforced in the application layer.** Postgres row-level security would add a
  database-level second layer.
- **No frontend, so no CORS configuration.**
- **The audit table is unpartitioned and has no retention policy.**

## License

MIT, see [LICENSE](./LICENSE).