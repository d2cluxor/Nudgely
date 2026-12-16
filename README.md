# Nudgely

WhatsApp + email engagement and marketing automation for Indian D2C brands (Shopify first).

**Status: P0 (setup).** The build plan lives in [`docs/plan/`](docs/plan/README.md). Start with
[doc 00 — assumptions and decisions](docs/plan/00-assumptions-and-decisions.md) and
[doc 16 — roadmap](docs/plan/16-roadmap-and-sprints.md).

## Layout

```text
apps/
  web/        Next.js App Router: dashboard UI (later: server actions, /v1 public API)
  ingress/    Separate Next.js/Vercel project for provider webhooks (app_ingress DB role)
packages/
  core/       Domain constants + provider ports (WhatsApp, email, SMS, commerce). No framework imports.
  crypto/     KMS envelope encryption (AES-256-GCM), erasure HMAC, API keys, webhook signatures
  db/         withWorkspace(): transaction + SET LOCAL ROLE + tenant GUCs for RLS
db/
  migrations/ 001–012 SQL (80 tables, forced RLS on every tenant table)
  seed/       Plans, playbooks, roles, feature flags
  tests/      run_validation.sh + rls_isolation_test.sql
docs/plan/    Planning pack (docs 00–17, research)
```

Not here yet, by design: `apps/admin`, `apps/jobs` (Trigger.dev), `packages/adapters`,
`packages/journey-engine`, `packages/api-contract`. They arrive with the sprints that need them (doc 16).

## Getting started

Requires Node 22 and pnpm 10.

```bash
pnpm install
pnpm dev          # web on :3000, ingress on :3001
pnpm lint && pnpm typecheck && pnpm test
```

### Database checks (local Postgres 16)

`db/tests/run_validation.sh` recreates a `platform_test` database, applies every migration and the
seed twice (idempotency), and runs the RLS isolation suite. It reads `PGHOST`, `PGPORT`, `PGUSER`
and `PGBIN` (folder holding `psql`).

```bash
PGHOST=localhost PGPORT=5432 PGUSER=postgres PGBIN=/usr/bin pnpm db:validate
```

Then run the `withWorkspace()` integration tests against that database:

```bash
DATABASE_URL_TEST=postgres://postgres@localhost:5432/platform_test pnpm --filter @nudgely/db test
```

## Rules that the code enforces

- Only `packages/db` may import a Postgres client (ESLint `no-restricted-imports`). Every query runs
  inside `withWorkspace()`, which sets `app.workspace_id` with `set_config(..., true)`, never a session `SET`.
- `packages/core` stays framework-free.
- TypeScript enums and API scopes are tested against the SQL so they cannot drift.
- Provider tokens are encrypted per field with AAD `workspace_id|credential_id|key_version|field`;
  data keys are cached in memory for at most 5 minutes.
