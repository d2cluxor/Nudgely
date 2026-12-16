# 12 — DevOps, Deployment and Observability

Owner team: SRE (with Security Engineer and QA Lead). Status: planning document, 15 Dec 2026. **Nothing here is built or provisioned.** Every environment, pipeline, alert and runbook below is planned. Follows `docs/00-assumptions-and-decisions.md` (doc 00); disagreements are in §19.

Tags: `[DIGEST §x][TAG]` competitor facts; `[EXT-VERIFY]` vendor/regulatory facts not verified in this session (pricing, regions, limits); `ESTIMATE`; `HYPOTHESIS`; `OPEN`.

Related docs: doc 04 (architecture), doc 05 (SQL/migrations), doc 06 (API/webhooks), doc 08 (journey engine on Trigger.dev), doc 10 (security — logging and incident duties, CERT-In), doc 11 (QA — test gates, PERF/CHAOS IDs), doc 13 (billing; **owns the single support SLA table**), doc 16 (roadmap), doc 17 (risks).

---

## 1. Summary for the owner

- **Four environments**: local, preview (one per pull request), staging, production. Production runs in **Mumbai (ap-south-1 / bom1)** for data residency and CERT-In log rules [EXT-VERIFY regions].
- **Three Vercel projects**: `app` (UI + public API + admin console), `ingress` (only receives Meta/Shopify/Razorpay webhooks — doc 00 §6.5), `docs` (developer docs + marketing pages).
- **Database changes are the riskiest deploys**, so we use 17 migration safety rules (§6) and rehearse every migration on staging-size data.
- **Backups in four layers**: Supabase point-in-time recovery, daily logical dumps to our own S3 in Mumbai, weekly restore drill, schema-only snapshots on every migration. Targets: lose at most **5 minutes** of data (RPO) and be back within **4 hours** for a full database loss (RTO) — HYPOTHESIS, §7.
- **Observability** with OpenTelemetry: logs, metrics, traces; 12 SLOs; ~35 alerts; ~33 runbooks.
- **On-call**: 24×7 Sev1 coverage needs **at least 4 people** on the roster. Customer-facing response times come only from doc 13's SLA table; we will not sell 24×7 Sev1 until the roster exists (doc 00 §6.3).
- **Infra cost ESTIMATE** (rebuilt with line items, §14): ~USD 1,000–2,330/month at 1k merchants, ~USD 7,300–17,150 at 10k, ~USD 58,000–136,000 at 100k (needs re-architecture). Excluding email sending (a variable cost largely recovered through plans/wallet), the core infra totals stay close to the prior estimate.

---

## 2. Environments

| Env | Purpose | Hosting | Database | Jobs | Providers | Data | Access |
|---|---|---|---|---|---|---|---|
| **Local** | Development | `next dev` on laptop | Supabase CLI local stack (Docker, Postgres 16) | Trigger.dev dev mode (`npx trigger.dev dev`) [EXT-VERIFY CLI] | `provider-sim` (doc 11 §6.1) | Seed script | Developers |
| **Preview** | Per-PR review + E2E smoke | Vercel preview deployments for `app`, `ingress`, `docs` | Supabase **branch** per PR (Branching) [EXT-VERIFY] or shared "preview" project with per-PR schema reset (fallback) | Trigger.dev `preview` environment / branch [EXT-VERIFY preview branches support] | Simulator only | Seed per branch | Team (Vercel auth-protected previews) |
| **Staging** | Release candidates, full E2E, k6, chaos, live sandbox | Vercel "staging" custom environment or separate projects `app-staging` etc. [EXT-VERIFY custom environments] | Separate Supabase project `platform-staging` (ap-south-1), sized one step below prod | Trigger.dev `staging` | Simulator + Meta test WABA + Shopify dev stores + Razorpay test + SES sandbox | Synthetic load data (doc 11 §10) | Team; protected |
| **Production** | Customers | Vercel production, region `bom1` for functions [EXT-VERIFY] | Supabase project `platform-prod` (ap-south-1), PITR enabled | Trigger.dev `prod` | Live | Real | Least privilege, JIT |

Separation rules:
- **Separate AWS accounts**: `platform-prod` and `platform-nonprod` (KMS keys, S3 buckets, SES identities, IAM roles never shared).
- **Separate Meta apps** for non-prod and prod? Meta allows test users/numbers in the same app [EXT-VERIFY]; we plan **one production Meta app** plus **one development app** so app secrets differ.
- **Separate Shopify apps**: production public app + a development app for dev stores.
- **No prod data in non-prod**, ever (doc 11 §17).

---

## 3. Vercel projects

| Project | Domain(s) (placeholder `example.in`) | Content | Runtime | Notes |
|---|---|---|---|---|
| `app` | `app.example.in`, `api.example.in` (rewrite to `/api/v1`), `admin.example.in` (admin route group, IP/SSO-protected) | Next.js App Router UI, server actions, public REST API, admin console, OAuth callbacks (Shopify, Meta Embedded Signup) | Node.js runtime (not Edge) for DB + crypto; region `bom1` | DB role `app_user` (and `app_admin_ro` for admin routes) |
| `ingress` | `hooks.example.in` | Webhook receivers: `/meta`, `/shopify`, `/razorpay`, `/ses` (SNS) | Node.js, minimal deps, `bom1` | DB role `app_ingress` (INSERT into `inbound_events` + resolver function — doc 10 C1). Separate deploy cadence; changes need SRE approval |
| `docs` | `docs.example.in`, `www.example.in` | Developer docs (OpenAPI rendered), help centre, public INR pricing page, legal pages (DPA, sub-processors, status link) | Static/ISR | No DB access; pricing pulled at build from `plans` via read-only API |

Why `ingress` is separate (doc 00 §6.5): it must stay up during app deploys and incidents; it has the smallest attack surface; a bad UI deploy cannot break webhook intake; it scales independently during sales spikes.

Vercel settings (all projects):
- Deployment protection on previews (Vercel Authentication) [EXT-VERIFY feature name].
- Environment variables marked "sensitive"; prod secrets only in Production environment; secrets fetched from AWS Secrets Manager at cold start where rotation matters (doc 10 §8).
- Function max duration: `app` 60 s (long work goes to Trigger.dev); `ingress` 10 s.
- Log drains → our OpenTelemetry collector (§8) [EXT-VERIFY drain formats].
- Skew protection / rolling releases considered for `app` [EXT-VERIFY availability on plan].
- Firewall / WAF rules: rate-limit `ingress` per IP, block obvious bad bots on `app` login [EXT-VERIFY Vercel Firewall features].
- Fixed egress IPs: Vercel functions do not have static IPs by default [EXT-VERIFY]; outbound webhooks to merchants therefore run in Trigger.dev workers through an AWS NAT/proxy with **published static IPs** (doc 10 §11.4).

---

## 4. Supabase, Trigger.dev, Upstash, AWS

### 4.1 Supabase projects and branching
| Project | Region | Plan/compute (ESTIMATE at launch) | PITR | Use |
|---|---|---|---|---|
| `platform-prod` | ap-south-1 | Pro org; compute Large → XL [EXT-VERIFY sizes/prices] | Yes, 7 days at launch → 14 days at 1k merchants | Production |
| `platform-staging` | ap-south-1 | Medium–Large | No (daily backups only) | Staging + perf |
| Preview branches | ap-south-1 | Branching (ephemeral, per PR) [EXT-VERIFY] | No | PR previews; migrations from zero + seed |

Rules:
- **Data API (PostgREST) not exposed for tenant tables**; `anon`/`authenticated` have no grants (doc 10 §7.2). Supabase Auth unused (Better Auth).
- Connections: app and workers connect through **Supavisor in transaction mode** with per-role credentials; migrations use a **direct (session) connection** as `app_migrator` [EXT-VERIFY connection modes].
- Extensions allow-list: `pgcrypto`, `pg_stat_statements`, `pgtap` (non-prod only), `pg_partman` if doc 05 chooses it [EXT-VERIFY availability], `pg_cron` only if doc 05 requires (prefer Trigger.dev schedules).
- Network restrictions: allow DB connections only from Vercel/Trigger.dev egress ranges where feasible [EXT-VERIFY Supabase network restrictions + Vercel IP ranges]; otherwise rely on strong per-role passwords + SSL enforcement.
- SSL enforced; `statement_timeout` per role (`app_user` 15 s, `app_worker` 120 s, `app_ingress` 3 s); `idle_in_transaction_session_timeout` 30 s.

### 4.2 Trigger.dev
- Projects/environments: `dev`, `staging`, `prod` (and preview branches if supported).
- Deploy with the Trigger.dev CLI from GitHub Actions on the same commit as the Vercel deploy [EXT-VERIFY CLI deploy].
- **Region / residency OPEN** (doc 10 §24 C3): if Trigger.dev cloud cannot run workers in India, options are (a) self-host Trigger.dev v3/v4 workers on AWS ap-south-1 (ECS Fargate) [EXT-VERIFY self-hosting], or (b) keep cloud but enforce "IDs-only payloads" + logs copied to India. Decision needed before staging build.
- Queues (planned; doc 08 owns final): `ingest` (process `inbound_events`), `journeys`, `broadcast`, `webhooks-out`, `sync-shopify`, `templates`, `billing`, `maintenance` (retention, rollups, erasure). Each with concurrency limits and **per-workspace concurrency keys**.
- Retry defaults: max 8 attempts, exponential backoff 1 s → 1 h with jitter; DLQ table in Postgres per domain (`webhook_dead_letters` for outbound webhooks; failed `journey_step_runs` for journeys).

### 4.3 Upstash Redis
- Region ap-south-1 if offered [EXT-VERIFY], otherwise nearest; separate databases for staging and prod.
- Uses: rate limiting (sliding window), idempotency keys (24 h TTL), short caches (session lookups, role maps ≤ 60 s), send-throttle tokens per WhatsApp number.
- **No PII values** in Redis keys/values except hashed identifiers.

### 4.4 AWS (ap-south-1)
- KMS: `alias/platform-prod-tenant-kek`, `alias/platform-prod-erasure-hmac` (HMAC key), `alias/platform-prod-backup` (S3 SSE-KMS) — doc 10 §9.
- S3 buckets: `platform-prod-backups` (versioning, Object Lock compliance mode 35 days), `platform-prod-logs` (Object Lock governance mode, 400-day lifecycle), `platform-prod-exports` (7-day lifecycle), `platform-prod-audit-anchor` (Object Lock).
- SES: per-merchant verified domains, configuration sets with event destinations (SNS → `ingress`/ses) [EXT-VERIFY].
- Secrets Manager, CloudTrail (all regions, to log bucket), GuardDuty, IAM Identity Center for staff SSO [EXT-VERIFY service names/costs].
- Terraform (OpenTofu) for AWS, Upstash, Vercel, Supabase config where providers exist [EXT-VERIFY providers]; state in S3 + DynamoDB lock in the non-prod account with a prod-only workspace.

---

## 5. CI/CD pipeline (GitHub Actions)

### 5.1 Repository and branching
- Monorepo (pnpm workspaces + Turborepo): `apps/app`, `apps/ingress`, `apps/docs`, `packages/db` (migrations, pgTAP), `packages/core` (domain), `packages/providers` (adapters), `packages/jobs` (Trigger.dev tasks), `tools/provider-sim`, `tools/seed`, `infra/` (Terraform).
- Trunk-based: short-lived feature branches → PR → `main`. `main` auto-deploys to **staging**. Production releases are **tagged** (`vYYYY.MM.DD.N`) from `main` after release gate (doc 11 §14.2).
- Branch protection: required checks, 1 review (2 for `packages/db`, `crypto`, `auth`, `billing`, `apps/ingress`), signed release tags, no force-push, CODEOWNERS.

### 5.2 Pipelines
| Workflow | Trigger | Jobs (in order / parallel) | Target time |
|---|---|---|---|
| `pr.yml` | PR opened/updated | ① install (pnpm cache) → ② parallel: lint, typecheck, unit (sharded), Semgrep, gitleaks, OSV/dependency scan → ③ DB: start Postgres 16 container, apply all migrations from zero, run migration-safety linter (§6), pgTAP incl. RLS suite (doc 11 §7) → ④ integration + contract tests (sharded, with simulator, Redis container) → ⑤ OpenAPI diff → ⑥ Vercel preview deploy (all 3 projects) + Supabase branch + Trigger.dev preview → ⑦ Playwright smoke (15 flows) against preview | ≤ 20 min |
| `main.yml` | Merge to `main` | Same checks (cached) → apply migrations to **staging** (as `app_migrator`, via OIDC-fetched secret) → deploy Trigger.dev staging → Vercel staging deploy → full E2E (nightly also) → post results | ≤ 35 min |
| `nightly.yml` | 01:00 IST | Full E2E on staging; live sandbox L-01…L-15; ZAP baseline; RLS full; restore-test of last dump (weekly on Sunday — §7) | — |
| `release.yml` | Tag `v*` (manual approval by release captain via GitHub Environments) | ① verify release gate checklist artefacts → ② backup checkpoint (trigger on-demand logical dump of schema + critical tables) → ③ **expand migrations** to prod → ④ Trigger.dev prod deploy → ⑤ Vercel prod deploy `ingress` (if changed) → ⑥ Vercel prod deploy `app` → ⑦ smoke checks (synthetic) → ⑧ announce; **contract migrations** run in a later release (§6) | ≤ 30 min |
| `perf.yml` | Weekly + manual | k6 scenarios on staging from ap-south-1 runner | — |
| `infra.yml` | Changes in `infra/` | `tofu plan` on PR (comment), `apply` on merge with approval | — |

Credentials in CI: GitHub OIDC → AWS IAM role (per environment) to read secrets (DB migrator password, Trigger.dev deploy key, Vercel token) — **no long-lived cloud keys in GitHub secrets** except the minimum that providers cannot federate (Vercel token, Trigger.dev token, Supabase access token — stored as Environment secrets with required reviewers for prod) [EXT-VERIFY OIDC support per vendor].

Supply chain: third-party Actions pinned by commit SHA; Renovate with 3-day cooldown; `pnpm install --frozen-lockfile`; build provenance (SLSA level 2 target) via GitHub attestations [EXT-VERIFY].

### 5.3 Deploy order and rollback
- Order: **DB expand → workers → ingress → app**. Workers and app must tolerate both old and new schema during the window.
- Rollback: Vercel instant rollback to previous deployment (`app`, `ingress`) [EXT-VERIFY]; Trigger.dev redeploy previous version; **DB is never rolled back by down-migrations in prod** — we roll forward with a fix migration, because expand-only migrations are backward compatible (§6). Down-migrations exist only for local/preview.
- Feature flags (`feature_flags` table, cached 60 s) gate risky features; kill switches (send pause, journey pause, ingress processing pause) are flags too (RB-18).

---

## 6. Migration safety rules (17)

Enforced by a migration linter in CI (squawk-style rules [EXT-VERIFY tool]) plus review. Architecture owns the SQL (doc 05); these rules govern how it ships.

1. **Expand / contract only.** A breaking change is split: release N adds (expand), code switches, release N+1 (≥ 7 days later) removes (contract).
2. **Every migration is forward-only in prod**; a `down` script is optional and never run in prod.
3. **`lock_timeout = '3s'` and `statement_timeout = '15min'`** set at the top of every migration; failure aborts cleanly and is retried in a quieter window.
4. **No `ALTER TABLE … ADD COLUMN … DEFAULT <volatile>`** or rewrites on large tables; add nullable column, backfill in batches, then add constraint.
5. **Indexes on existing tables use `CREATE INDEX CONCURRENTLY`** (in a non-transactional migration file); `DROP INDEX CONCURRENTLY` likewise.
6. **New NOT NULL / FK / CHECK on existing large tables** use `NOT VALID` then `VALIDATE CONSTRAINT` in a separate step.
7. **Backfills run as Trigger.dev jobs in batches** (≤ 5,000 rows, sleep between batches, resumable), never inside the migration transaction.
8. **No renames of columns/tables in one step**; use add-new + dual-write + backfill + switch-read + drop-old.
9. **Every new tenant table** must: have `workspace_id uuid NOT NULL`; composite `UNIQUE (workspace_id, id)`; composite FKs; `ENABLE` + `FORCE ROW LEVEL SECURITY`; the four standard policies (or documented append-only set); an index leading with `workspace_id`; an entry in the tenant registry. CI fails otherwise (doc 11 RLS-059; doc 00 §6.6 D8).
10. **Grants are explicit** in the migration (`GRANT … TO app_user/app_worker`); default privileges never broaden access; `REVOKE ALL FROM anon, authenticated` on new tables.
11. **Append-only tables** (`audit_logs`, `consent_events`, `wallet_ledger`, `message_events`, `webhook_deliveries`) get no UPDATE/DELETE grants and the blocking trigger; linter checks.
12. **Canonical table names only** (doc 00 §9); new tables require a doc 05 entry ("New tables requested").
13. **Large-table changes are rehearsed on staging** with prod-like volume (doc 11 §10 dataset); measured duration and lock profile recorded in the PR.
14. **Partition maintenance** (create next months' partitions for `messages`, `message_events`, `inbound_events`, `webhook_deliveries`) is automated ≥ 2 months ahead; dropping old partitions follows the retention table (doc 10 §17) and is a job, not a migration.
15. **Schema-only snapshot** (`pg_dump --schema-only`) taken and stored to S3 before each prod migration (backup layer 4, §7).
16. **One migration PR at a time to prod**; migrations are numbered, immutable once merged; editing a merged migration is forbidden (add a new one).
17. **Data-destructive operations** (DROP COLUMN/TABLE, DELETE without WHERE on tenant tables, TRUNCATE) require a `destructive` label, two approvals incl. SRE, a verified fresh backup, and run only in the contract phase.

---

## 7. Backups and disaster recovery

### 7.1 Four backup layers
| Layer | What | Frequency | Retention | Where | Purpose |
|---|---|---|---|---|---|
| **L1 PITR** | Supabase point-in-time recovery (WAL archiving) [EXT-VERIFY add-on] | Continuous | 7 days (launch) → 14 days (≥ 1k merchants) | Supabase (ap-south-1) | Recover from bad deploy / accidental delete to the minute |
| **L2 Daily logical dump** | `pg_dump -Fc` of prod by `app_backup_ro` from a runner in AWS ap-south-1 (ECS task) → S3 `platform-prod-backups`, SSE-KMS, Object Lock | Daily 02:30 IST; plus on-demand before releases | 35 daily; 12 monthly (first of month) — see doc 10 §24 C5 for the 12 vs 3 months decision | Our AWS account (independent of Supabase) | Survive loss of Supabase project/account; vendor-independent copy |
| **L3 Weekly restore drill** | Restore latest L2 dump into a scratch Postgres 16 (ECS/RDS ephemeral), run integrity checks: row counts vs prod snapshot, pgTAP structural suite, checksum sample of `wallet_ledger` totals, erasure replay (doc 10 §18.3 step 11) | Weekly (Sunday 04:00 IST); quarterly full DR game day | Drill report kept 1 year | AWS | Prove backups actually restore; measure RTO |
| **L4 Schema-only snapshots** | `pg_dump --schema-only` + roles/grants/policies dump | Every prod migration + daily | 1 year | S3 + Git artefact | Rebuild structure, audit policy drift, diff RLS policies |

Also backed up: Storage bucket objects (template media, exports) via daily sync to S3 (versioned); Trigger.dev schedules/definitions live in Git; feature flags and plans in DB (covered by L1/L2); Vercel config in Terraform/Git; KMS keys are not exportable — **KMS key deletion protection**: keys scheduled for deletion only with 30-day waiting period and SCP blocking `ScheduleKeyDeletion` on tenant/backup keys [EXT-VERIFY].

Backups are encrypted with `alias/platform-prod-backup` (separate from tenant KEK). Provider tokens inside backups remain envelope-encrypted (doc 10 §9.5).

### 7.2 RPO / RTO targets (HYPOTHESIS — validated by L3 drills)
| Scenario | RPO | RTO | Method |
|---|---|---|---|
| Bad deploy (code) | 0 | 15 min | Vercel instant rollback; Trigger.dev redeploy (RB-01) |
| Bad migration / accidental data change (subset of tables) | ≤ 5 min | 2 h | PITR to a **new branch/project**, copy affected rows back (RB-07) |
| Full DB corruption / Supabase project loss (region healthy) | ≤ 5 min with PITR; ≤ 24 h if PITR unavailable (L2 dump) | 4 h (PITR) / 8 h (L2) | RB-08 |
| Supabase vendor/account unavailable for > 4 h | ≤ 24 h (L2) | 12–24 h | Restore L2 into AWS RDS Postgres 16 in ap-south-1 (pre-written Terraform), repoint apps (RB-09) |
| AWS ap-south-1 regional outage | ≤ 24 h | 24–48 h | Degraded mode; cross-region copy of L2 to ap-south-2 (Hyderabad) [EXT-VERIFY region] as an option once revenue justifies (OPEN) |
| `ingress` outage | Provider retries cover gaps [EXT-VERIFY retry windows] | 30 min | RB-03 |
| Trigger.dev outage | 0 (events stored) | Backlog drained after recovery | RB-10 |

Restore order (RB-08): restore DB → run erasure replay for `erasure_requests` completed after restore point → verify RLS/grants (L4 diff) → reconcile `wallet_ledger` with Razorpay → re-enable workers with send-pause flag ON → replay `inbound_events` after restore point from provider retries / Shopify re-sync → lift send pause per workspace after spot checks.

---

## 8. Observability

### 8.1 Stack (planned; vendor OPEN)
- **Instrumentation**: OpenTelemetry SDK for Node in `app`, `ingress`, workers (`@vercel/otel` for Next.js [EXT-VERIFY]); W3C trace context propagated through Trigger.dev task payloads (`traceparent`) and outbound HTTP.
- **Collector**: OTel Collector (ECS Fargate in ap-south-1) receives OTLP + Vercel log drains; processors: **PII scrubber** (drop `phone`, `email`, `body`, `name`, mask E.164 to last 4), tail sampling, batching; exporters: (1) observability vendor (Grafana Cloud / Axiom / Better Stack — choose by cost and region; OPEN), (2) **S3 `platform-prod-logs` ap-south-1 for 400 days** (CERT-In 180 days in India + DPDP Rules 1 year [EXT-VERIFY] — doc 10 §16).
- **Errors**: Sentry with `beforeSend` scrubbing (doc 11 SEC-022).
- **Uptime/synthetics**: Checkly (or equivalent) from Mumbai + one non-India location; public status page.
- **DB**: Supabase metrics + `pg_stat_statements`; exported to vendor via Prometheus endpoint [EXT-VERIFY Supabase metrics endpoint].

### 8.2 Logs
- JSON structured, one line per event: `ts` (UTC ISO ms), `level`, `service`, `env`, `version`, `request_id`, `trace_id`, `workspace_id`, `actor_kind`, `actor_id`, `event`, `duration_ms`, `http.*`, `error.*`.
- **Never logged**: message bodies, template params, tokens, API keys, passwords, full phone/email, addresses (doc 10 §14).
- Hot retention 30 days in vendor; archive 400 days in S3 India.
- Audit events go to `audit_logs` (DB), not only to logs.

### 8.3 Metrics (RED + USE + business)
Key custom metrics (Prometheus-style names):
- `ingress_requests_total{provider,status}`, `ingress_signature_failures_total{provider}`, `ingress_latency_ms` histogram.
- `inbound_events_backlog{queue}` (unprocessed rows), `inbound_event_age_seconds` (oldest unprocessed).
- `messages_sent_total{channel,category}`, `messages_failed_total{channel,reason}`, `send_latency_ms` (scheduled→provider accepted), `provider_429_total{provider}`, `provider_5xx_total{provider}`.
- `journey_step_lag_seconds` (actual − scheduled), `journey_runs_failed_total`.
- `webhook_out_deliveries_total{result}`, `webhook_dead_letters_total`, `webhook_out_latency_ms`.
- `consent_gate_blocks_total{purpose}`, `stop_keyword_processed_total`, `stop_processing_latency_ms`.
- `wallet_ledger_reconciliation_diff_paise`, `razorpay_webhook_failures_total`.
- `rls_guc_missing_errors_total` (42501 from `app.current_workspace_id()`).
- `kms_calls_total`, `kms_errors_total`, `dek_cache_hit_ratio`.
- `meta_quality_rating{workspace_id_hash,number_hash}` changes as events, not high-cardinality gauges.
- DB: CPU, memory, connections by role, replication lag (when replicas exist), slow queries, locks waiting, dead tuples/bloat, disk %.

Cardinality rule: no `workspace_id` label on high-volume metrics (use exemplars/logs); per-workspace views come from DB rollups (`daily_metrics`) and logs.

### 8.4 Traces
- Spans: HTTP request → DB queries (with statement name, no params) → KMS → provider call. Ingress → `inbound_events` insert → (link) ingest task → journey task → send task → provider.
- Sampling: 100% errors, 100% ingress signature failures, 10% normal (tail sampling), 100% for synthetic canary workspace.

### 8.5 Dashboards (planned)
Platform overview; Ingress; Messaging pipeline; Journeys; Outbound webhooks; Database; Billing/wallet; Security (auth failures, signature failures, break-glass sessions, rate-limit hits); Cost (Vercel/Supabase/Trigger.dev usage).

---

## 9. SLOs (HYPOTHESIS — 28-day rolling windows)

Customer-facing commitments (credits, response times) belong to doc 13; these are internal engineering SLOs that support them.

| # | SLI | SLO | Error budget (28 d) |
|---|---|---|---|
| S1 | `ingress` availability (non-5xx, signature-valid requests acknowledged) | 99.95% | ~20 min |
| S2 | Ingress ack latency p99 | < 500 ms | — |
| S3 | `app` availability (synthetic login + dashboard + API health) | 99.9% | ~40 min |
| S4 | API p95 latency (reads) | < 300 ms for 99% of 5-min windows | — |
| S5 | Inbound event processing freshness (event age at processing) | 99% < 60 s | — |
| S6 | Scheduled journey message on time (±2 min) | 95% (doc 11 §10) | — |
| S7 | Transactional message (COD/order/shipping) handed to provider within 60 s of trigger | 99% | — |
| S8 | STOP/opt-out processed within 60 s | 99.9% | — |
| S9 | Outbound webhook first-attempt delivery within 30 s of event (healthy endpoints) | 99% | — |
| S10 | Message send success at our layer (excluding provider/recipient errors) | 99.9% | — |
| S11 | Data durability: successful daily backup + weekly restore drill | 100% of days/weeks | 0 |
| S12 | Billing correctness: wallet reconciliation diff | 0 paise unexplained per day | 0 |

Error budget policy: if S1, S3, S7 or S8 burns > 50% of budget in 7 days → freeze non-reliability feature releases until burn rate normal (release captain + SRE decide).

---

## 10. Alerts (35)

Routing: **Page** = on-call phone (PagerDuty/Opsgenie/Better Stack — OPEN [EXT-VERIFY]) 24×7 for Sev1-class; **Urgent** = page in business hours, Slack after hours; **Ticket** = Slack + ticket. Multi-window burn-rate alerts for SLOs (fast: 2% budget in 1 h; slow: 5% in 6 h).

| ID | Alert | Condition (threshold — HYPOTHESIS, tune in beta) | Route | Runbook |
|---|---|---|---|---|
| A-01 | Ingress availability burn | S1 fast burn (14.4× over 1 h) | Page | RB-03 |
| A-02 | Ingress 5xx | > 1% of requests for 5 min | Page | RB-03 |
| A-03 | Ingress latency | p99 > 1 s for 10 min | Urgent | RB-03 |
| A-04 | Meta signature failures spike | > 50/min or > 5% of Meta requests for 5 min | Urgent | RB-05 |
| A-05 | Shopify HMAC failures spike | > 50/min or > 5% for 5 min | Urgent | RB-05 |
| A-06 | Shopify webhook subscription missing/removed | Daily reconcile finds missing subscription for any active store | Ticket (Urgent if > 10 stores) | RB-12 |
| A-07 | Inbound backlog / lag | oldest unprocessed `inbound_events` age > 5 min (Urgent) / > 15 min (Page) | Urgent → Page | RB-04 |
| A-08 | App availability burn | S3 fast burn | Page | RB-02 |
| A-09 | API error rate | 5xx > 2% for 5 min | Page | RB-02 |
| A-10 | Trigger.dev unhealthy | Task start failures > 5% for 5 min or no heartbeat run in 3 min | Page | RB-10 |
| A-11 | Queue depth | `broadcast`/`journeys` queue wait p95 > 10 min | Urgent | RB-11 |
| A-12 | Redis unavailable | Error rate > 10% for 2 min | Urgent | RB-13 |
| A-13 | Journey lag | `journey_step_lag_seconds` p95 > 120 s for 10 min | Urgent | RB-11 |
| A-14 | Meta 429 sustained | provider_429 > 20% of send attempts for 15 min | Urgent | RB-14 |
| A-15 | Meta 5xx / outage | provider_5xx > 10% for 5 min | Urgent (Page if transactional S7 burning) | RB-15 |
| A-16 | Transactional send SLO burn | S7 fast burn | Page | RB-15 |
| A-17 | STOP processing late | Any STOP unprocessed > 5 min | Page | RB-16 |
| A-18 | Send failure anomaly | `messages_failed_total` rate > 3× 7-day baseline for 15 min (per reason) | Urgent | RB-15 |
| A-19 | Quality rating drop | Any number to Low / flagged; or > 5 numbers to Medium in 1 h | Ticket (Urgent if > 5) | RB-17 |
| A-20 | Abuse signal | Opt-out/block > 2% in 1 h for a campaign; or review queue > 20 items | Ticket | RB-18 |
| A-21 | Outbound webhook DLQ growth | `webhook_dead_letters` +500/hour platform-wide or > 10% failure for healthy-history endpoints | Ticket | RB-19 |
| A-22 | DB CPU | > 80% for 15 min | Urgent | RB-20 |
| A-23 | DB connections | > 85% of pool/max for 5 min | Urgent | RB-21 |
| A-24 | DB disk | > 75% (Ticket) / > 85% (Urgent) | Ticket → Urgent | RB-22 |
| A-25 | Long-running locks / blocked queries | Lock wait > 30 s on any tenant table | Urgent | RB-20 |
| A-26 | RLS GUC missing | `rls_guc_missing_errors_total` > 0 in prod (any) | Urgent (code path bug) | RB-25 |
| A-27 | Cross-tenant mismatch | Any `TenantMismatch` job error (doc 11 RLS-049) | Page (possible Sev1 security) | RB-29 |
| A-28 | Daily backup failed | L2 job not successful by 06:00 IST | Urgent | RB-08 |
| A-29 | Restore drill failed | L3 drill fails or RTO > target | Ticket (Urgent if 2 consecutive) | RB-08 |
| A-30 | KMS errors | `kms_errors_total` > 1% for 5 min or throttling | Urgent | RB-26 |
| A-31 | Wallet reconciliation diff | Any unexplained diff ≠ 0 at daily reconcile; Razorpay webhook failures > 5 in 1 h | Urgent | RB-27 |
| A-32 | Auth attack | Login failures > 10× baseline for 10 min or > 500/min | Urgent | RB-28 |
| A-33 | Break-glass session started | Any staff break-glass access | Ticket (informational, security review) | RB-29 |
| A-34 | Synthetic journey canary failed | Canary workspace cart journey did not deliver to test number within 45 min | Urgent | RB-11 |
| A-35 | Certificate / domain expiry | TLS cert or domain < 14 days to expiry; SES/DKIM verification lost | Ticket | RB-31 |
| A-36 | Email bounce/complaint rate | Platform SES bounce > 2.5% or complaint > 0.05% (half of provider guidance [EXT-VERIFY]) | Urgent | RB-23 |
| A-37 | Cost anomaly | Daily spend on any vendor > 150% of 7-day average | Ticket | RB-33 |

(37 alerts; A-36/A-37 added beyond the ~35 target because email reputation and cost runaways are common failure modes.)

---

## 11. Incident management and on-call

### 11.1 Incident severity (operational)
| Sev | Definition | Examples |
|---|---|---|
| Sev1 | Platform-wide outage of ingress/sending/app; any confirmed cross-tenant data exposure or security breach; wrong/mass messages being sent; money being lost | A-01, A-16, A-17, A-27 confirmed |
| Sev2 | Major feature degraded for many merchants; partial outage; single-provider outage affecting transactional messages | A-07 page level, A-15 |
| Sev3 | Minor degradation, single merchant, workaround exists | A-21, A-19 single number |
| Sev4 | No customer impact | A-35 early warning |

Customer-facing response and update commitments for each plan are **only in doc 13's SLA table** (doc 00 §6.3). This doc does not restate them.

### 11.2 Roles
Incident Commander (IC), Ops lead (hands on keyboard), Comms lead (status page + merchant updates), Scribe. For security incidents the Security Engineer joins and starts the **CERT-In 6-hour clock** (doc 10 §16, RB-29).

### 11.3 On-call model
- **24×7 Sev1 paging requires a roster of at least 4 people** (doc 00 §6.3): one week primary in four keeps load sustainable and covers leave. Secondary escalation = founder/engineering lead.
- **At P1 launch with ~6 builders (doc 00 §4)**: roster of 4 engineers (SRE + 3 backend) + engineering lead as secondary is feasible. If the team is smaller (doc 16 scenarios), we run business-hours on-call + best-effort after hours and **must not sell any plan whose doc 13 SLA promises 24×7 Sev1 response** until the roster reaches 4.
- Shift: weekly rotation, handover Monday 11:00 IST; follow-the-sun not available at P1.
- Paging hygiene: every Page alert must have a runbook; alerts that page > 2×/week without action are tuned or downgraded in the weekly ops review.
- Compensation/time-off policy for on-call: owner decision (OPEN, doc 17).
- Post-incident review for every Sev1/Sev2 within 5 business days; blameless; action items tracked.

### 11.4 Status page and comms
Public status page (components: App, API, Webhook ingress, WhatsApp sending, Email sending, Shopify sync, Journeys, Billing); Sev1 update cadence follows doc 13; merchant emails for Sev1 affecting their workspace.

---

## 12. Runbooks index (33)

Each runbook lives in `ops/runbooks/RB-xx.md` with: trigger, impact, first 5 steps, diagnosis queries, mitigation, escalation, verification, comms template.

| ID | Runbook | Trigger (1 line) | First steps |
|---|---|---|---|
| RB-01 | Bad deploy rollback | Errors spike right after a deploy | Vercel instant rollback of affected project; redeploy previous Trigger.dev version; confirm synthetic green; open incident if customer impact |
| RB-02 | App down / API errors | A-08, A-09 | Check Vercel status + recent deploys; check DB health (A-22/23); roll back if deploy-related; enable maintenance banner |
| RB-03 | Ingress degraded | A-01…A-03 | Check Vercel `ingress` logs; check DB insert latency for `app_ingress`; scale/disable non-essential ingress paths; confirm providers retrying; never disable signature checks |
| RB-04 | Inbound backlog | A-07 | Check ingest queue concurrency + failures; identify hot workspace; raise concurrency within DB limits; pause low-priority (browse events) ingestion |
| RB-05 | Signature failure spike | A-04/A-05 | Confirm app secret unchanged/rotated? check recent secret rotation; sample failing request headers (no bodies); block abusive IPs at firewall if attack; contact Meta/Shopify status |
| RB-06 | Webhook ingress secret rotation | Planned Meta/Shopify secret rotation | Shopify: add new secret in overlap mode [EXT-VERIFY]; Meta: schedule 5-min window, update secret in Secrets Manager + Vercel, redeploy ingress, verify |
| RB-07 | Partial data restore (PITR) | Accidental delete / bad migration on subset | Freeze writes to affected feature (flag); PITR to new branch at T−1 min; extract rows; reinsert via script with audit entry; verify with merchant |
| RB-08 | Full DB restore + erasure replay | DB loss/corruption; A-28/A-29 follow-up | Declare Sev1; send-pause flag ON; restore PITR or L2; run erasure replay; L4 schema/grant diff; wallet reconcile; staged unpause |
| RB-09 | Supabase vendor failover to RDS | Supabase unavailable > 4 h | Apply Terraform `dr-rds`; restore latest L2; update DB URLs in Vercel/Trigger.dev; run RB-08 verification steps |
| RB-10 | Trigger.dev outage | A-10 | Check vendor status; confirm ingress still storing events; pause scheduling of new broadcasts; after recovery, drain backlog with concurrency ramp |
| RB-11 | Journey/queue lag | A-11, A-13, A-34 | Identify queue + workspace; check provider 429s; check DB; scale concurrency; prioritise transactional queues over marketing |
| RB-12 | Shopify webhook subscriptions missing | A-06 | Run re-subscribe job for affected stores; trigger incremental sync from `updated_at` cursor to backfill gap |
| RB-13 | Redis outage | A-12 | Confirm fail-open for API rate limits with in-memory fallback; send-throttle fail-closed (sends paused); notify; restore |
| RB-14 | Meta throttling (429) | A-14 | Check per-number throughput vs tier; reduce send concurrency; reschedule broadcasts; inform merchants of ETA |
| RB-15 | Meta / provider outage or failure spike | A-15, A-16, A-18 | Check Meta status / developer dashboard; split errors by code; pause marketing, keep transactional retrying; status page update |
| RB-16 | STOP processing delayed | A-17 | Treat as Sev1 compliance; process STOP backlog first (priority queue); pause marketing sends for affected workspaces until clear |
| RB-17 | WhatsApp quality drop | A-19 | Confirm auto-pause of marketing for number; notify merchant with campaign/opt-out stats; advise template/content fixes |
| RB-18 | Abuse / kill switch | A-20, trust review, legal request | Suspend workspace sends via flag; preserve evidence; notify merchant; trust review; platform-wide send pause only by IC + founder |
| RB-19 | Outbound webhook DLQ growth | A-21 | Check if our egress/proxy is failing vs merchant endpoints; fix egress; bulk replay once healthy; notify affected merchants |
| RB-20 | DB CPU / locks | A-22, A-25 | `pg_stat_activity` for top queries/blocked; cancel runaway queries; check recent migration; scale compute (Supabase compute upgrade) [EXT-VERIFY downtime] |
| RB-21 | DB connection exhaustion | A-23 | Check per-role connections; reduce worker concurrency; verify Supavisor transaction mode; kill idle-in-transaction |
| RB-22 | DB disk filling | A-24 | Check largest tables/partitions; run retention job; drop expired partitions; increase disk |
| RB-23 | Email reputation | A-36 | Identify workspaces driving bounces/complaints; pause them; check list quality/consent source; SES console status |
| RB-24 | DB role password rotation | 90-day schedule or staff exit | Create new password per role; update Secrets Manager + Vercel + Trigger.dev; rolling redeploy; revoke old; verify connections |
| RB-25 | RLS GUC missing in prod | A-26 | Find code path from trace; hotfix; confirm no data returned (fail-closed); add test |
| RB-26 | KMS errors/throttling | A-30 | Check AWS health + quotas; extend DEK cache TTL temporarily (max 15 min); request quota increase; sends pause if decrypt impossible |
| RB-27 | Wallet reconciliation mismatch | A-31 | Freeze wallet debits for affected workspaces; compare `wallet_ledger` with Razorpay settlement + `payment_transactions`; correct by new ledger rows with approver |
| RB-28 | Credential-stuffing attack | A-32 | Tighten login limits; enable challenge on login; block ASNs/IPs at firewall; force reset for confirmed compromised accounts; notify owners |
| RB-29 | Security incident (CERT-In 6 h) | A-27, A-33 anomaly, external report | Declare; start CERT-In clock; contain (revoke keys/tokens, kill switch); preserve logs to legal-hold; reportability decision ≤ 2 h; file ≤ 6 h [EXT-VERIFY] |
| RB-30 | Personal data breach notification | Confirmed breach affecting personal data | Scope affected workspaces/contacts; notify merchants ≤ 24 h (DPA, HYPOTHESIS); provide affected lists + draft DPDP notices; track Board 72 h timeline for merchants [EXT-VERIFY] |
| RB-31 | Certificate/domain/DKIM expiry | A-35 | Renew; verify DNS; re-verify SES identities |
| RB-32 | Shopify app uninstall wave / Shopify API version deprecation | Spike in `app/uninstalled` or deprecation notice | Check for our bug; contact merchants; plan version upgrade per doc 11 contract re-record |
| RB-33 | Cost anomaly | A-37 | Identify vendor/resource; check runaway job/loop; cap concurrency; open vendor ticket |

---

## 13. Capacity and scaling triggers (planned)

| Signal | Trigger | Action |
|---|---|---|
| DB CPU p95 > 60% weekly | Sustained 2 weeks | Next compute size; review top queries |
| `message_events` > 500M rows | — | Confirm monthly partitions + rollups; move analytics reads to ClickHouse |
| ~1k merchants | doc 00 §2 | Introduce ClickHouse for analytics (`daily_metrics` remains source for UI summaries) |
| Read-heavy reports > 30% DB time | — | Supabase read replica for reports [EXT-VERIFY] |
| ~5k–10k merchants | — | Split hot tables / move `inbound_events` to a dedicated DB or queue (Kafka/Redpanda/SQS) |
| ~30k+ merchants | — | Tenant sharding plan (workspace → shard map), queue platform self-managed; re-architecture budget (§14 at 100k) |

---

## 14. Cost model (ESTIMATE, USD/month)

### 14.1 Assumptions
| # | Assumption (ESTIMATE / HYPOTHESIS) |
|---|---|
| C-A1 | "Merchant" = active paying/trial workspace. Mix: 70% Starter, 22% Growth, 7% Scale, 1% Enterprise (HYPOTHESIS) |
| C-A2 | Avg per merchant per month: 5,000 WhatsApp messages sent, 1,500 emails, 15,000 Meta status webhooks (≈ 3 per message), 6,000 Shopify webhooks, 2,000 browse events, 20,000 contacts |
| C-A3 | **Meta WhatsApp charges are excluded** (merchant pays Meta directly in `merchant_direct_meta` mode — doc 00 §3); SMS (P2) excluded |
| C-A4 | Email sending at SES list price ~USD 0.10 per 1,000 [EXT-VERIFY]; Resend would cost more — shown as its own line because it scales with usage and is recovered through plans/wallet (doc 13) |
| C-A5 | Vendor list prices as remembered by the team at end-2026 — **all vendor prices [EXT-VERIFY]**; ranges carry ±30% uncertainty |
| C-A6 | Data growth: ~0.5 GB Postgres per merchant per year before rollups/retention (13-month raw retention, doc 10 §17) |
| C-A7 | Excludes people, compliance tooling/audits (doc 10 §23), pentests, Shopify/Razorpay fees, Meta, support tooling, and GST |
| C-A8 | At 100k merchants the architecture changes (sharded Postgres, self-managed queues/workers, ClickHouse cluster); costs are for that target design, not today's stack scaled up |

### 14.2 Line items
| Line item | 1k merchants | 10k merchants | 100k merchants (re-architected) |
|---|---|---|---|
| Vercel (`app`, `ingress`, `docs`: seats + functions + bandwidth; Enterprise likely at 10k+) | 150–300 | 800–2,200 | 5,000–14,000 (or move API/ingress to AWS) |
| Supabase prod (plan + compute + PITR + disk + egress; replica at 10k) | 290–600 | 2,400–5,200 | 15,000–38,000 (Postgres shards, Supabase or RDS/Aurora) |
| Supabase staging + preview branches | 50–120 | 150–400 | (included in DB line) |
| Trigger.dev (cloud usage; self-hosted on ECS at 100k) | 100–250 | 700–1,800 | 6,000–15,000 (workers + queue platform e.g. Kafka/SQS) |
| Upstash Redis (managed Redis cluster at 100k) | 20–80 | 150–450 | 1,500–4,000 |
| ClickHouse (from ~1k merchants per doc 00) | 0 (not yet) | 400–1,300 | 6,000–18,000 |
| AWS other: KMS, S3 backups/logs (Object Lock), Secrets Manager, CloudTrail/GuardDuty, NAT + static-IP egress, ECS for collector/backup runner | 100–220 | 350–900 | 3,000–8,000 |
| Email sending (SES at C-A2 volumes: 1.5M / 15M / 150M) | 150–300 | 1,500–2,500 | 15,000–20,000 |
| Observability vendor (logs/metrics/traces) | 60–180 | 450–1,300 | 4,000–12,000 |
| Error tracking (Sentry) | 30–80 | 100–300 | 800–2,000 |
| Synthetics + status page + paging tool | 30–60 | 60–150 | (in security/misc) |
| Security tooling (SAST/dependency/WAF extras; SIEM at 100k) | 0–80 | 200–500 | 1,500–4,000 |
| GitHub, DNS, domains, misc | 20–60 | 50–150 | 300–800 |
| **Total (rebuilt)** | **1,000–2,330** | **7,310–17,150** | **58,100–135,800** |
| Total excluding email sending (core infra) | 850–2,030 | 5,810–14,650 | 43,100–115,800 |
| Prior estimate [DIGEST §17] | 820–1,870 | 6,395–13,290 | 51,500–127,500 |
| Cost per merchant (total) | ~1.00–2.33 | ~0.73–1.72 | ~0.58–1.36 |

### 14.3 Reading the table
- The rebuilt **core infra** numbers are within roughly ±15% of the prior estimate at 1k and 10k; the prior estimate appears to have included part of email sending but not the static-IP egress, backup runner and security tooling lines. At 100k the low end is lower than before (core 43k vs 51.5k) because we assume self-managed workers; the high end is close.
- At HYPOTHESIS plan prices (Starter ₹2,499 ≈ USD 29 at ₹85/$1), infra is ~3–8% of Starter revenue per merchant at 1k merchants — infra is **not** the margin problem; Meta pass-through and payment gateway fees are (doc 13, [DIGEST §17]).
- Biggest swing factors: message volume per merchant (C-A2), raw-data retention period (13 months), Vercel vs AWS for high-volume API/ingress at 10k+, PITR window, observability ingest volume (log sampling policy matters).
- Cost controls: tail-sampled traces, log level discipline, partition drops instead of deletes, rollups, ingress kept minimal, per-vendor budget alerts (A-37).

---

## 15. First production launch — step-by-step deployment guide

Assumes P1 code complete and doc 11 launch gate in progress. Owner = release captain (SRE) unless noted. Each step has a checkbox in the launch ticket.

**T−6 weeks: accounts and legal prerequisites**
1. Owner confirms the **legal entity** that contracts with Meta, Shopify, Razorpay, AWS, Vercel, Supabase (doc 00 §8 — sole proprietorship issue flagged). All vendor accounts opened in that entity's name, billing to company card, 2FA on all, owner + SRE as admins.
2. Meta: Business verification of our business; create **production Meta app**; apply for Tech Provider / Embedded Signup access and required permissions [EXT-VERIFY process/permissions]; configure webhook callback URL `https://hooks.example.in/meta` and verify token; app review submission.
3. Shopify: Partner account; create **public app**; set App URL, redirect URLs, GDPR/privacy webhook URLs (`customers/data_request`, `customers/redact`, `shop/redact`) [EXT-VERIFY]; Billing API setup; App Store listing draft and review submission (allow several weeks [EXT-VERIFY]).
4. Razorpay: live account KYC; webhook URL + secret.
5. Domain purchased; DNS on a provider with DNSSEC; email domain for transactional mail with SPF/DKIM/DMARC (p=quarantine).
6. CERT-In point of contact named (doc 10 §16); grievance officer named; DPA, privacy policy, terms, sub-processor list published (counsel-reviewed — doc 10 §25).

**T−4 weeks: infrastructure**
7. AWS: create `platform-prod` account under organisation; IAM Identity Center SSO; CloudTrail + GuardDuty; KMS keys (tenant KEK, erasure HMAC, backup) with key policies restricting to worker/backup roles; S3 buckets with Object Lock; SES production access request + domain identity [EXT-VERIFY]; Secrets Manager entries.
8. Supabase: create `platform-prod` in ap-south-1; enable PITR; set compute size; SSL enforcement; network restrictions; disable Data API exposure for `public` tenant schema; create roles `app_migrator`, `app_user`, `app_worker`, `app_ingress`, `app_admin_ro`, `app_backup_ro` with strong passwords in Secrets Manager.
9. Run migrations from zero on prod via `release.yml` (empty DB) — verify pgTAP structural + RLS suite **against prod** using a throwaway schema/fixtures in a transaction rolled back (read-only checks: RLS-051…058).
10. Trigger.dev: `prod` environment; env vars (DB URL for `app_worker`, KMS role, provider secrets references); deploy tasks; confirm schedules (retention, rollups, partition maintenance, backups trigger, reconciliation).
11. Upstash: prod database; credentials into Vercel/Trigger.dev.
12. Vercel: create/attach `app`, `ingress`, `docs` production domains; set function region `bom1`; env vars; deployment protection; log drains to OTel collector; firewall rules for `ingress`.
13. Observability: deploy OTel collector (ECS) with PII scrubber; S3 log archive; vendor account; Sentry projects; dashboards (§8.5); alerts A-01…A-37 wired to paging tool; synthetic checks from Mumbai; status page.
14. Backups: deploy L2 dump task (ECS scheduled) + L3 restore drill task; run first dump and first restore drill; record RTO.

**T−2 weeks: verification**
15. End-to-end on prod with **our own canary workspace**: Shopify dev store install → Embedded Signup with our test number → template approval → cart journey → message to team phones → STOP → consent withdrawal → email send → outbound webhook to a test endpoint → wallet top-up in Razorpay live with ₹1,000 and refund.
16. Run chaos subset on staging (doc 11 CHAOS-001…019) and fix findings; pentest retest of fixed issues.
17. On-call roster (≥ 4 for 24×7 Sev1, or business-hours model with sales restriction per §11.3) published; runbooks reviewed; tabletop exercise including CERT-In 6-hour clock.
18. Support readiness: doc 13 SLA table live on website; help centre; macros.

**Launch day (T0) — beta to public**
19. Freeze non-launch merges 48 h before. Tag release; run `release.yml` with approval.
20. Smoke: synthetic suite green; canary journey delivered; ingress receiving Meta + Shopify webhooks with signature OK.
21. Turn on signups (feature flag `public_signup=true`); trial caps active (doc 10 ABU-C1); manual review queue staffed.
22. Shopify App Store listing published once approved; pricing page live (HYPOTHESIS prices clearly labelled internally until owner finalises).
23. War room for 72 h: dashboards on screen; hourly check of A-07 backlog, send failures, signups, abuse queue.

**T+1 to T+14 days**
24. Daily review: error budget, alerts tuning, cost per vendor vs §14.
25. First weekly restore drill post-launch passes; first post-launch retro; update estimates with real volumes (C-A2).

---

## 16. Configuration and secrets matrix (per environment)

Config lives in three places only: (1) Vercel/Trigger.dev environment variables for non-secret config and bootstrap credentials, (2) AWS Secrets Manager for rotating secrets, (3) the `feature_flags` table for runtime toggles. Nothing else (no `.env` files committed, no secrets in Redis).

| Key (illustrative) | Local | Preview | Staging | Production | Store | Consumers |
|---|---|---|---|---|---|---|
| `DATABASE_URL_APP` (`app_user`, pooled) | Docker | Supabase branch | staging project | prod project | Vercel env (sensitive) | `app` |
| `DATABASE_URL_INGRESS` (`app_ingress`, pooled) | Docker | branch | staging | prod | Vercel env (sensitive) | `ingress` |
| `DATABASE_URL_WORKER` (`app_worker`, pooled) | Docker | branch | staging | prod | Trigger.dev env | workers |
| `DATABASE_URL_MIGRATOR` (direct) | Docker | branch | staging | prod | Secrets Manager via CI OIDC | CI only |
| `BETTER_AUTH_SECRET` | dev value | per-branch random | staging secret | prod secret (+ previous for overlap) | Vercel env / Secrets Manager | `app` |
| `META_APP_ID`, `META_APP_SECRET`, `META_VERIFY_TOKEN` | sim | sim | dev Meta app | prod Meta app | Secrets Manager | `ingress`, `app` (Embedded Signup), workers |
| `SHOPIFY_CLIENT_ID`, `SHOPIFY_CLIENT_SECRET` | sim | sim | dev Shopify app | prod public app | Secrets Manager | `ingress`, `app`, workers |
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` | sim | sim | test mode | live | Secrets Manager | billing worker, `ingress` |
| `KMS_TENANT_KEK_ARN`, `KMS_ERASURE_HMAC_ARN` | LocalStack/fake KMS | fake KMS | nonprod account keys | prod account keys | env (ARNs are not secrets) | workers |
| `API_KEY_PEPPER_V{n}` | dev | random | staging | prod | Secrets Manager | `app` |
| `UPSTASH_REDIS_URL/TOKEN` | Docker Redis | shared preview DB with key prefix per branch | staging DB | prod DB | Vercel/Trigger.dev env | all |
| `SES_*` / `RESEND_API_KEY` | sim | sim | SES sandbox | SES prod | Secrets Manager | workers |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | console exporter | collector (nonprod) | collector (nonprod) | collector (prod) | env | all |
| `SENTRY_DSN` | none | nonprod project | nonprod | prod | env | all |
| `PROVIDER_MODE` (`sim` / `live`) | `sim` | `sim` (forced) | `sim` or `live` per test | `live` (forced; startup check refuses `sim`) | env | all |

Startup self-checks (fail fast on boot): production refuses to start if `PROVIDER_MODE != live`, if any DB URL points to a non-prod host, if the KMS ARN is not in the prod account, or if `BETTER_AUTH_SECRET` is shorter than 32 bytes. Preview refuses to start with `PROVIDER_MODE=live`. These checks prevent the most common "staging sent real WhatsApp messages" and "prod pointed at staging DB" accidents.

## 17. Recurring operations calendar

| Cadence | Task | Owner | Evidence kept (also for SOC 2, doc 10 §23) |
|---|---|---|---|
| Daily | Backup L2 success check; wallet reconciliation (A-31); DLQ review; abuse review queue; Shopify subscription reconcile (A-06) | On-call | Dashboard screenshot / job logs |
| Weekly | Restore drill L3; ops review (alerts fired, noisy alerts, error budgets, cost vs §14); dependency update merge (Renovate batch); flaky-test review with QA | SRE + QA Lead | Drill report; meeting notes |
| Monthly | Chaos game day (one CHAOS scenario in staging, doc 11 §11); access review of prod DB roles and cloud consoles; partition creation check (2 months ahead); KMS/Secrets usage review | SRE + Security | Game-day report; access review sign-off |
| Quarterly | Full DR exercise (RB-08 end-to-end into a scratch project, measured RTO); tabletop incident with CERT-In 6-hour clock; DB role password rotation (RB-24, 90 days); review of sub-processor list (doc 10 §21) | SRE + Security + founder | DR report; tabletop notes |
| Yearly | External pentest; DEK rotation (doc 10 §9.4); vendor contract and region review; on-call policy review; cost model refresh | Security + SRE + owner | Pentest report; rotation logs |
| Per release | Release checklist (doc 11 §14.2); migration rehearsal; schema snapshot (L4); release notes | Release captain | Release ticket |

## 18. Game days and DR exercises

Game days turn the chaos catalogue (doc 11 §11) and runbooks (§12) into practice. Format: 2 hours, staging only (never production until we have a mature practice and customer notice), a facilitator who injects the failure without telling responders which one, and responders who must use the runbook and dashboards as a real incident.

| Quarter after launch | Game day theme | Pass criteria |
|---|---|---|
| Q1 | Ingress storm + Trigger.dev outage (CHAOS-003 + CHAOS-009) | Correct alerts fired (A-07, A-10); no event lost; backlog drained; status page updated within 15 min |
| Q1 | Bad migration on a large table (CHAOS-017) + partial restore (RB-07) | Lock timeout prevents outage; PITR branch restore of a deleted table subset within 2 h |
| Q2 | Meta 429/5xx with a live broadcast and transactional traffic (CHAOS-001/002) | Transactional S7 kept; marketing ETA communicated; no duplicates |
| Q2 | Full DB loss (RB-08) including erasure replay and wallet reconciliation | RTO ≤ 4 h (PITR path) measured; erasure replay verified (doc 11 ERA-012) |
| Q3 | Security incident: leaked API key used to export contacts (tabletop + partial live) | Key revoked < 15 min; CERT-In reportability decided < 2 h; merchant notification drafted < 24 h |
| Q3 | Supabase vendor failover to RDS (RB-09) | Apps running on RDS from L2 restore within 24 h in a scratch environment |
| Q4 | Redis + KMS degradation (CHAOS-012/013) | Sends pause safely (fail-closed); no plaintext fallback; recovery clean |

Every exercise produces: timeline, what worked, what broke, runbook edits, alert tuning, and follow-up tickets with owners. Results feed doc 17 (risks) and SOC 2 evidence.

## 19. Challenges to doc 00 and open items

| # | Item | Proposal |
|---|---|---|
| D1 | Trigger.dev region/residency not fixed in doc 00 | Decide cloud vs self-hosted in India before staging (doc 10 C3) |
| D2 | `ingress` "insert only" vs workspace resolution | SECURITY DEFINER resolver + `inbound_events_unrouted` (doc 10 C1) |
| D3 | Static IPs for outbound webhooks not covered by Vercel | Send outbound webhooks from Trigger.dev workers via AWS NAT with published IPs; if Trigger.dev cloud is kept, needs its static-IP feature [EXT-VERIFY] or a proxy hop in AWS |
| D4 | Monthly backup retention 12 months vs erasure expectations | Owner decision (doc 10 C5) |
| D5 | Observability vendor and paging tool not chosen | SRE to select by T−6 weeks on cost + region |
| D6 | 24×7 Sev1 roster ≥ 4 people | Must align with doc 16 team size; if < 4, do not sell 24×7 Sev1 (doc 00 §6.3) |
| D7 | Cost estimate rebuilt; totals differ slightly from prior | Use §14 table going forward; doc 13 margin model should reference it |
