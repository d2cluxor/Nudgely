# 04 — Architecture v2

Owner: Architecture team (Principal Architect, Database Architect, Backend/API Engineer).
Status: **planning document, 15 Dec 2026. Nothing described here has been built yet.** "Will" means planned.
Binding inputs: `docs/00-assumptions-and-decisions.md` (stack §2, channel routes §3, scope §4, D8 tenant rules §6.6, table names §9) and `research/research-digest.md`.
Companion docs: `05-database-design.md` (schema), `06-api-and-webhooks.md` (public API + webhooks), `db/VALIDATION.md` (SQL proof run).

Evidence tags: competitor facts `[DIGEST §x][TAG]`; external platform rules not in the digest `[EXT-VERIFY]`; numbers we made up `ESTIMATE`; prices `HYPOTHESIS`.

---

## 1. Goals and constraints

| # | Goal / constraint | Design answer |
|---|---|---|
| G1 | One codebase, small team (~6 builders, doc 00 §4) | TypeScript monorepo, managed services (Vercel, Supabase, Trigger.dev, Upstash). No Kubernetes in P1. |
| G2 | Hard tenant isolation (D8) | Postgres RLS on every tenant table + composite FKs + per-request GUC. Proven in `db/VALIDATION.md` (20/20 tests). |
| G3 | Webhooks from Meta/Shopify must never be lost | Separate `ingress` Vercel project: verify signature → store raw → 200 fast → process async. |
| G4 | Journeys with long waits (minutes to days) | Trigger.dev durable runs (`wait`, waitpoint tokens) instead of our own scheduler. |
| G5 | Respect WhatsApp send limits per phone number | Per-phone token bucket in Upstash Redis + Trigger.dev concurrency keys. |
| G6 | Swap providers (Meta direct ↔ BSP, SES ↔ Resend, SMS vendors) | Provider adapter interfaces (§10). |
| G7 | Reliable outbound webhooks (our differentiator: competitors weak here [DIGEST §15.3][CONFIRMED]) | Outbox → deliveries table → retries ~24 h with backoff + jitter → DLQ → replay (doc 06). |
| G8 | India data residency preference | Supabase project in `ap-south-1` (Mumbai) [EXT-VERIFY region availability], KMS `ap-south-1`, SES `ap-south-1`. |

Non-functional targets (all ESTIMATE, to be confirmed with load tests):

| Metric | P1 target |
|---|---|
| Ingress p99 time-to-200 | < 300 ms (Shopify asks for fast responses; exact limit [EXT-VERIFY]) |
| Webhook → domain event (p95) | < 5 s |
| Cart-abandon first message after delay elapses (p95) | < 60 s |
| Dashboard API p95 | < 400 ms |
| Public API p95 (reads) | < 300 ms |
| Availability (app + API) | 99.9 % monthly |
| RPO / RTO | ≤ 5 min (Supabase PITR [EXT-VERIFY plan tier]) / ≤ 4 h |

---

## 2. System context

```mermaid
flowchart LR
  subgraph Users
    M[Merchant staff<br/>owner / marketer / support]
    D[Merchant developer<br/>API + webhooks]
    S[Platform staff<br/>admin console]
  end
  SH[Shopper<br/>WhatsApp / email inbox]

  P((PLATFORM<br/>engagement SaaS))

  SHOP[Shopify<br/>Admin API, webhooks, Billing API]
  META[Meta WhatsApp Cloud API<br/>Embedded Signup, webhooks]
  BSP[BSP - optional later<br/>Gupshup / 360dialog]
  MAIL[Amazon SES / Resend]
  SMS[DLT SMS aggregator - P2]
  RZP[Razorpay<br/>subscriptions + wallet top-ups]
  KMS[AWS KMS ap-south-1]
  EXT[Merchant systems<br/>OMS, CRM, Sheets]

  M --> P
  D --> P
  S --> P
  P <--> SHOP
  P <--> META
  P -.-> BSP
  P <--> MAIL
  P -.-> SMS
  P <--> RZP
  P --> KMS
  P -->|signed outbound webhooks| EXT
  EXT -->|public REST API v1| P
  META <--> SH
  MAIL --> SH
```

---

## 3. Containers

```mermaid
flowchart TB
  subgraph Vercel
    WEB["web (Next.js App Router)<br/>dashboard UI + server actions<br/>/api/internal/*"]
    API["api (same Next.js project, /v1/*)<br/>public REST API"]
    ING["ingress (separate Vercel project)<br/>/webhooks/meta, /webhooks/shopify,<br/>/webhooks/ses, /webhooks/razorpay"]
    LNK["link redirect (edge route in ingress)<br/>/l/:code"]
    ADM["admin (separate Next.js app, staff SSO)"]
  end
  subgraph TriggerDev[Trigger.dev cloud]
    WRK["workers: normalizer, dispatcher,<br/>journey runner, sender, webhook deliverer,<br/>sync/backfill, rollups, crons"]
  end
  subgraph Supabase[Supabase ap-south-1]
    PG[("Postgres 16<br/>RLS on all tenant tables")]
    ST[("Storage<br/>media, imports, exports, invoices")]
  end
  RED[("Upstash Redis<br/>rate limits, cache, locks")]
  KMS[AWS KMS]

  WEB -->|app_user + GUC| PG
  API -->|app_user + GUC| PG
  ADM -->|app_admin + reason GUC| PG
  ING -->|app_ingress: ingest function only| PG
  LNK -->|app_user: resolve_short_link| PG
  ING -->|trigger normalize task| WRK
  WEB -->|trigger tasks| WRK
  API -->|trigger tasks| WRK
  WRK -->|app_user + GUC per workspace| PG
  WEB --> RED
  API --> RED
  WRK --> RED
  WRK --> KMS
  WEB --> KMS
  WRK --> ST
  WEB --> ST
```

Why separate `ingress` (doc 00 §6.5): its blast radius is tiny (one DB role that can only insert raw events), it can be deployed and scaled independently, and a bad dashboard deploy can never drop provider webhooks.

---

## 4. Components

```mermaid
flowchart LR
  subgraph web_api[web + api]
    AUTH[Auth - Better Auth<br/>session / org plugin]
    CTX[TenantContext<br/>withWorkspace tx: set_config]
    RBAC[RBAC guard<br/>roles.permissions]
    APIK[API key auth<br/>prefix + HMAC + scopes]
    RL[Rate limiter<br/>plan api_rpm]
    IDEM[Idempotency middleware]
    SVC[Domain services<br/>contacts, consent, templates,<br/>campaigns, journeys, segments,<br/>analytics, billing, developer]
  end
  subgraph workers[Trigger.dev tasks]
    NORM[normalizer]
    DISP[outbox dispatcher]
    JR[journey runner]
    SEND[message sender]
    WHD[webhook deliverer]
    SYNC[commerce sync / backfill]
    TPL[template sync]
    SEG[segment + RFM compute]
    ATTR[attribution]
    ROLL[daily rollups]
    BILL[charges + wallet]
    CRON[partition + retention crons]
  end
  subgraph adapters[Provider adapters]
    WA[WhatsAppProvider<br/>MetaCloud / Bsp]
    EM[EmailProvider<br/>SES / Resend]
    SM[SmsProvider - P2]
    CM[CommerceProvider<br/>Shopify / Woo]
  end
  AUTH --> CTX --> RBAC --> SVC
  APIK --> RL --> IDEM --> CTX
  SVC --> DISP
  NORM --> DISP --> JR & WHD & ATTR & SEG
  JR --> SEND --> WA & EM & SM
  SYNC --> CM
  TPL --> WA
  SEND --> BILL
```

Package boundaries are in §17. Domain services never import adapters directly; they call ports (§10) resolved by `channel_accounts.provider`.

---

## 5. Request paths

### 5.1 Dashboard (merchant staff)

1. Browser → `web` (Next.js server component / server action / route handler).
2. Better Auth validates the session cookie; the active workspace comes from the URL segment `/w/[slug]` and is checked against `workspace_members`.
3. `withWorkspace(workspaceId, userId, fn)` opens a transaction on the pooled connection and runs:
   `select set_config('app.workspace_id', $1, true), set_config('app.user_id', $2, true), set_config('app.actor_type', 'user', true), set_config('app.request_id', $3, true);`
   All queries in `fn` run inside that transaction. Transaction-local settings are safe with transaction-mode pooling (Supavisor) [EXT-VERIFY].
4. RBAC guard checks `roles.permissions` for the member's role before the service call.
5. Mutations that start async work write a `domain_events` row in the same transaction (outbox) and then call `tasks.trigger(...)` after commit; the outbox sweeper (§7) catches any trigger that failed.

Rule: **there is no code path that queries a tenant table outside `withWorkspace`**. A lint rule (`no-raw-db-client`) and the DB itself (no GUC ⇒ 0 rows, test T12) enforce this.

### 5.2 Public REST API (`/v1/*`)

1. `Authorization: Bearer pk_live_xxxxxxxx.<secret>` → split prefix.
2. API computes `HMAC-SHA256(server_pepper, full_key)` and calls `app.authenticate_api_key(prefix, hash)` (SECURITY DEFINER, owned by `app_definer`) → `(api_key_id, workspace_id, scopes, environment)` or nothing ⇒ 401.
3. Scope check per route (doc 06 §3) ⇒ 403 `insufficient_scope`.
4. Rate limit: Upstash sliding window keyed `rl:api:{workspace_id}` with the plan's `limits.api_rpm` (HYPOTHESIS values in seed). Limits differ by plan **volume**; no endpoint is plan-gated (doc 00 §5).
5. `Idempotency-Key` (POST/PATCH) → `idempotency_keys` (scope `api`) — see §9.
6. `withWorkspace(workspace_id, null)` with `app.actor_type='api_key'`, `app.api_key_id=<id>` so audit rows carry the key.
7. Response with `X-Request-Id`, `RateLimit-*` headers.

### 5.3 Ingress (Meta, Shopify, SES/Resend, Razorpay)

```mermaid
sequenceDiagram
  autonumber
  participant P as Provider (Meta / Shopify)
  participant I as ingress (Vercel, app_ingress)
  participant DB as Postgres
  participant T as Trigger.dev
  P->>I: POST /webhooks/{provider} (raw body + signature header)
  I->>I: verify signature on RAW bytes (constant-time compare)
  alt invalid signature
    I-->>P: 401 (nothing stored except a counter metric)
  else valid
    I->>I: split batch per account (Meta: per entry / phone_number_id)
    I->>DB: select * from app.ingest_inbound_event(provider, account, topic, dedupe_key, true, headers, payload)
    Note over I,DB: internally app.resolve_workspace_for_ingress(provider, account) + dedupe + insert
    DB-->>I: accepted | duplicate | unrouted
    I->>T: tasks.trigger("normalize-inbound", {workspaceId, eventId}, {idempotencyKey: eventId})
    I-->>P: 200 OK (target < 300 ms)
  end
```

- Signature rules: Meta `X-Hub-Signature-256` = HMAC-SHA256 of the raw body with the app secret; Shopify `X-Shopify-Hmac-Sha256` = base64 HMAC-SHA256 with the app's client secret [EXT-VERIFY both]. Verification happens on raw bytes before JSON parsing.
- Meta subscription verification (`GET hub.challenge` with our verify token) is served by ingress [EXT-VERIFY].
- Dedupe keys: Shopify `X-Shopify-Webhook-Id` (or event id header) [EXT-VERIFY]; Meta: `wamid` + status for statuses, message id for inbound messages; SES: SNS `MessageId`; Razorpay: `x-razorpay-event-id` [EXT-VERIFY]. Fallback: `sha256(raw body)`.
- If the DB is unreachable, ingress returns 503 so the provider retries (both Meta and Shopify retry failed deliveries for some period [EXT-VERIFY durations]). We do **not** buffer in Redis in P1 (keeps one source of truth); revisit in ADR-006 if DB incidents exceed the providers' retry windows.
- Shopify mandatory privacy webhooks (`customers/data_request`, `customers/redact`, `shop/redact`) [EXT-VERIFY] route even after uninstall (routing function prefers the latest store row) and create `erasure_requests`.
- Unknown accounts go to `inbound_events_unrouted` (7-day retention) for staff review; still 200 so the provider does not hammer us.
- Fallback path (Security doc 10): ingress may call `app.resolve_workspace_for_ingress(provider, account)` (EXECUTE granted to `app_ingress` only), set the GUC and `INSERT` into `inbound_events` itself (RLS WITH CHECK applies) or into `inbound_events_unrouted`. Dedupe then happens in the normalizer. The combined `ingest_inbound_event` is preferred because dedupe is atomic.

---

## 6. Event pipeline

```mermaid
flowchart LR
  IE[(inbound_events<br/>raw, partitioned)] --> N[normalizer task<br/>per workspace]
  N -->|upsert, last-writer-wins on external_updated_at| DT[(orders, checkouts,<br/>fulfillments, products,<br/>contacts, identities,<br/>message status, inbound_messages,<br/>consent_events)]
  N -->|same transaction| DE[(domain_events<br/>outbox, partitioned)]
  DE --> DSP[dispatcher task]
  DSP --> J[journey runner:<br/>enroll / resume waitpoints]
  DSP --> A[attribution:<br/>touches + conversions]
  DSP --> W[webhook fan-out:<br/>webhook_deliveries]
  DSP --> SG[segment incremental refresh]
  DSP --> RU[usage_counters / rollups]
```

Steps:

1. **Normalizer** (`normalize-inbound`, queue `normalize`, concurrencyKey = workspace_id) loads the raw event under the workspace GUC, maps it with the provider's adapter (`CommerceProvider.parseWebhook`, `WhatsAppProvider.parseWebhook`) to canonical changes, and in **one transaction**: upserts domain rows, appends `consent_events` (e.g. STOP keyword), inserts `domain_events`, marks `inbound_events.status='processed'`.
   - Out-of-order safety: commerce upserts apply only if `incoming.updated_at >= row.external_updated_at`.
   - Message statuses only move forward (`queued < sent < delivered < read`; `failed` terminal) — late `delivered` after `read` is recorded in `message_events` but does not regress `messages.status`.
2. **Dispatcher** (`dispatch-domain-event`) is triggered right after commit with `idempotencyKey = domain_event.id`. It reads the event and fans out:
   - Journeys: find active journeys whose `trigger_type` matches → `enroll` (dedupe by `journey_enrollments (workspace_id, journey_id, dedupe_key)`); for `wait_until_event` nodes and goals it completes the matching waitpoint token found in `journey_wait_tokens` (§8).
   - Goal/exit events (e.g. `order.created` for cart recovery) cancel or complete enrollments.
   - Attribution: `message.clicked` → `attribution_touches`; `order.created` → `conversions` (last-click within window).
   - Outbound webhooks: one `webhook_deliveries` row per subscribed endpoint (unique per endpoint × event).
   - Sets `domain_events.dispatched_at`.
3. **Backstops** (cron every minute, as `app_user` through definer sweep functions returning ids only): `app.pending_inbound_events()`, `app.undispatched_domain_events()`, `app.due_webhook_deliveries()` re-trigger anything stuck. These functions never return payloads, so a compromised worker key still cannot read across tenants without also setting each GUC (residual risk noted in ADR-004).

Canonical domain event names (P1): `contact.created`, `contact.updated`, `consent.granted`, `consent.withdrawn`, `checkout.created`, `checkout.abandoned`, `checkout.recovered`, `order.created`, `order.updated`, `order.paid`, `order.cancelled`, `order.cod_confirmed`, `order.cod_cancelled`, `order.cod_unconfirmed`, `fulfillment.updated`, `product.viewed`, `message.sent`, `message.delivered`, `message.read`, `message.failed`, `message.clicked`, `inbound.button_reply`, `inbound.text`, `template.status_changed`, `journey.enrollment_completed`, `campaign.completed`, `wallet.low_balance`. Doc 06 §6 lists which are exposed as outbound webhook events.

`checkout.abandoned` is our own event: emitted by a delayed check (`checkout-abandon-check`, delay = merchant setting, default 30 min — matches the 30-min cart delay seen in the reference product [DIGEST §1][CONFIRMED]; Interakt fires after 15 min [DIGEST §3][CONFIRMED]) when a checkout has a contact and no completed order. It does not depend on Shopify sending an "abandoned" webhook.

---

## 7. Trigger.dev job topology

Trigger.dev API names below (queues with `concurrencyLimit`, per-run `concurrencyKey`, `idempotencyKey`, `wait.for`, waitpoint tokens, `schedules.task`) follow its v3/v4 docs [EXT-VERIFY exact API for the version we pin].

| Task | Trigger | Queue (limit) | concurrencyKey | Retries | Notes |
|---|---|---|---|---|---|
| `normalize-inbound` | ingress after insert | `normalize` (200) | `workspace_id` | 5, exp. backoff | Per-workspace serial order keeps out-of-order updates rare. |
| `dispatch-domain-event` | after commit | `dispatch` (200) | `workspace_id` | 5 | Fan-out only; cheap. |
| `journey-enroll` | dispatcher | `journeys` (300) | `workspace_id` | 3 | Inserts enrollment, starts `journey-run`. |
| `journey-run` | enroll | `journeys` (300) | `enrollment_id` | per node | Long-lived durable run; waits are checkpointed (no compute while waiting). |
| `send-message` | journey/campaign | `send-wa` (500) / `send-email` (500) | `wa:{phone_number_id}` / `em:{channel_account_id}` | 4 for retryable provider errors | Takes Redis token before calling provider (below). |
| `campaign-snapshot` | schedule/now | `campaigns` (20) | `workspace_id` | 2 | Freezes audience, writes `campaign_runs`. |
| `campaign-batch` | snapshot | `campaigns` (20) | `campaign_run_id` | 3 | `batchTrigger` of `send-message`, 500 per batch. |
| `deliver-webhook` | dispatcher / retry schedule | `webhooks` (300) | `endpoint_id` (≤ `max_in_flight`) | handled in table, not by Trigger retries | See doc 06 §7. |
| `checkout-abandon-check` | `checkout.created/updated` with delay | `normalize` | `workspace_id` | 3 | Idempotency key `abandon:{checkout_id}:{updated_at}`. |
| `commerce-backfill` | store connect | `sync` (10) | `store_id` | 5 | Bulk import (Shopify bulk operations [EXT-VERIFY]). |
| `template-sync` | cron 15 min + webhook | `sync` (10) | `channel_account_id` | 3 | |
| `segment-compute` | cron per `refresh_minutes`, events | `segments` (20) | `segment_id` | 2 | RFM nightly. |
| `attribution-compute` | `order.created` | `analytics` (50) | `workspace_id` | 3 | |
| `rollup-daily` | cron 00:30 IST | `analytics` (50) | `workspace_id` | 3 | Writes `daily_metrics`. |
| `charges-reconcile` | provider pricing webhook / daily | `billing` (10) | `workspace_id` | 5 | `message_charges` + `wallet_ledger`. |
| `partitions-maintain` | monthly cron | `maintenance` (1) | — | 3 | `app.ensure_monthly_partitions(..., 3)`; detach/drop expired. |
| `retention-sweep` | daily cron | `maintenance` (1) | — | 3 | Deletes per retention table in doc 05 §6. |
| `erasure-run` | `erasure_requests` insert | `privacy` (5) | `workspace_id` | 5 | Pseudonymise with per-workspace HMAC key (doc 00 §6.2). |
| `backstop-sweeps` | cron 1 min | `maintenance` (1) | — | — | Calls definer sweep functions. |

Worker DB access: every task begins with `withWorkspace(payload.workspaceId, null)` and sets `app.actor_type='system'`. Tasks never accept a workspace id they did not get from a trusted source (ingress function result, DB row, or authenticated request).

### 7.1 WhatsApp rate limiting

Two separate Meta limits matter [EXT-VERIFY all numbers]:

1. **Throughput** — messages per second per phone number (commonly cited default ~80 mps, higher on request).
2. **Messaging limit tier** — unique business-initiated conversations / recipients per rolling 24 h (tiers like 250 → 1K → 10K → 100K → unlimited), raised by Meta based on quality and volume. Meta has also announced changes to how this limit is scoped (per number vs per business portfolio) — verify the current rule before building.

Mechanism:

- `channel_accounts.throughput_mps` and `messaging_limit_tier` are refreshed by `template-sync` from the Graph API.
- **Throughput:** Upstash token bucket `rl:wa:mps:{phone_number_id}` (capacity = mps, refill = mps/s). `send-message` takes a token; if none, it `wait.for`s the returned retry-after (no busy loop). Queue concurrency key `wa:{phone_number_id}` caps in-flight HTTP calls (default 20).
- **Daily tier:** Redis sorted set `rl:wa:uniq:{phone_number_id}` of recipient hashes with timestamps (24 h window). Before a **business-initiated** send to a new recipient, check count < tier limit × 0.95 (safety margin). If full, campaign sends are deferred to when the oldest entry expires; journey sends of `transactional` purpose get priority over `marketing`.
- **Per-recipient pacing:** do not send more than one marketing message to the same contact within a configurable gap (default 6 h, HYPOTHESIS) — protects quality rating.
- **Back-pressure from Meta:** provider error codes for rate/tier/spam limits [EXT-VERIFY codes] map to `ProviderError.kind = 'rate_limited' | 'tier_exceeded' | 'quality_paused'`; the sender then pauses the phone's queue (`queues.pause` or a Redis flag checked before send) and raises an in-app + email alert.
- **Quality rating drops** (webhook `phone_number_quality_update` [EXT-VERIFY]) automatically lower campaign send rate to 50 % and notify the owner.

### 7.2 Email and API limits

- SES: account-level send rate (per-second) and daily quota [EXT-VERIFY], bucket `rl:ses:{account}` shared across workspaces plus per-workspace fairness bucket `rl:em:{workspace_id}`.
- Shopify Admin API limits (GraphQL cost-based bucket) [EXT-VERIFY]: adapter reads the cost extension and sleeps when the bucket is low; concurrency key `store_id`.

---

## 8. Journey runtime

The journey definition schema (`schema_version 1.0`), node semantics and playbook JSON are owned by **doc 08 (journey engine)**; the six P1 playbooks are seeded verbatim from doc 08 §8 into `playbooks.default_definition`. Architecture provides the runtime and the DB guards:

- Node types (DB check `app.journey_node_types()` on `journey_step_runs.node_type`; seed guard rejects unknown types): `wait_delay`, `wait_until_event`, `condition`, `split_random`, `send_whatsapp`, `send_email`, `send_sms` (P2), `update_contact`, `commerce_action` (order tag/note in P1; `cancel_order` only when `workspace_settings.allow_journey_order_cancel = true`), `webhook_call`, `exit`.
- Trigger types (DB check `app.journey_trigger_types()` on `journeys.trigger_type`, `playbooks.trigger_type`): `checkout_abandoned`, `order_created`, `order_cod_created`, `order_paid`, `fulfillment_created`, `fulfillment_status_changed`, `customer_created`, `marketing_consent_granted`, `product_viewed`, `cart_updated`, `segment_entered`, `api_event`, `date_attribute`. The dispatcher maps dotted domain events (§6) to these names.
- Publishing validates (doc 08 rules): graph reachable/acyclic, templates approved for the channel account, purpose consistent with template category.
- Enrollment pins `journey_version_id`; `journey_enrollments.short_id` (10 hex chars, unique per workspace) goes into button payloads so a reply routes to the right enrollment.
- `journey-run` walks the graph; each node execution writes `journey_step_runs` with `outcome` (e.g. `sent`, `skipped_no_consent`, `branch:true`, `timeout`) and a unique `idempotency_key`; sends use it as the send key (§9).
- `wait_delay` → `wait.for` / `wait.until` (checkpointed). `wait_until_event` and goal/interrupt waits → a Trigger.dev waitpoint token recorded in `journey_wait_tokens` (`kind`, `event_type`, `match`, `trigger_token_id`, `expires_at`); the dispatcher finds open tokens by `(workspace_id, event_type, completed_at)` and completes them; expiry takes the timeout edge.
- **Before every send** the runner re-checks in one query: consent for (`channel`, `purpose`) is `granted` (transactional may rely on order-derived consent only if `workspace_settings.derive_transactional_consent` — counsel OPEN, doc 00 §6.1), not suppressed, journey and enrollment active, quiet hours and frequency caps from `messaging_policies`, wallet balance in `platform_wallet` mode. A blocked send is recorded as `messages.status = 'skipped'` with `skip_reason` (`no_consent`, `quiet_hours`, `frequency_cap`, `suppressed`, `insufficient_balance`, …) and a `message_events` row of type `skipped`, so merchants can see why (doc 07).
- `commerce_action` and `cod_confirmations`: the COD playbook writes the confirmation state machine to `cod_confirmations` and per-contact aggregates to `contact_cod_stats`; COD-to-prepaid links live in `payment_links`.

---

## 9. Idempotency strategy

| Layer | Key | Where enforced | Behaviour on repeat |
|---|---|---|---|
| Provider → ingress | provider delivery id or `sha256(body)` | `inbound_event_keys` PK `(workspace_id, provider, dedupe_key)` (30-day TTL) | Returns `duplicate`, still 200. |
| Ingress → normalizer | `inbound_events.id` | Trigger.dev `idempotencyKey` | Second trigger ignored. |
| Normalizer → domain rows | provider external ids | unique `(workspace_id, store_id, external_id)` etc. + `external_updated_at` guard | Upsert, no duplicate rows. |
| Domain event → dispatcher | `domain_events.id` | Trigger `idempotencyKey`; `dispatched_at` | Safe re-run (all fan-out targets are unique-keyed). |
| Event → enrollment | `dedupe_key` (e.g. `checkout:{id}`) | unique `(workspace_id, journey_id, dedupe_key)` | `ON CONFLICT DO NOTHING`. |
| Node → send | `jsr:{step_run_id}`; campaigns `cr:{run_id}:{contact_id}` | `idempotency_keys (scope='send')` row created **before** the provider call, in state `in_progress`, then `completed` with `provider_message_id` | Retry after a timeout first checks the key; if `in_progress` with no provider id, it queries provider status by our `biz_opaque_callback_data`/client reference where supported [EXT-VERIFY], otherwise accepts a small duplicate risk and records it. |
| Public API POST/PATCH | `Idempotency-Key` header | `idempotency_keys (scope='api')`, 24 h | Same body ⇒ replay stored response; different body ⇒ 422 `idempotency_key_reused`; concurrent ⇒ 409. |
| Event → webhook delivery | `(endpoint_id, event_id)` | partial unique index | One original delivery per endpoint; receivers dedupe on `event.id`. |
| Money | `wallet_ledger.idempotency_key` | unique `(workspace_id, idempotency_key)` | Double debit impossible; one debit per `message_charge_id`. |
| Payment provider webhooks | `payment_transactions (provider, external_payment_id)` | unique | Upsert by status. |

---

## 10. Provider adapter interfaces

Ports live in `packages/core/ports`, implementations in `packages/adapters/*`. Selection: `channel_accounts.provider` → registry. All methods take an explicit `ctx` with `workspaceId` and a decrypted credential handle (decrypted just-in-time via KMS, never logged).

```ts
// packages/core/ports/common.ts
export interface AdapterContext {
  workspaceId: string;
  channelAccountId: string;
  credentials: SecretHandle;          // lazy KMS decrypt; .use(fn) zeroes buffer after use
  requestId: string;
  signal?: AbortSignal;
}

export type ProviderErrorKind =
  | 'invalid_recipient' | 'not_opted_in' | 'template_not_approved' | 'outside_service_window'
  | 'rate_limited' | 'tier_exceeded' | 'quality_paused' | 'auth_expired'
  | 'provider_unavailable' | 'bad_request' | 'unknown';

export class ProviderError extends Error {
  constructor(
    public kind: ProviderErrorKind,
    public retryable: boolean,
    public providerCode?: string,
    public retryAfterMs?: number,
  ) { super(kind); }
}

export interface SendResult {
  providerMessageId: string;
  acceptedAt: Date;
  pricingHint?: { category: 'marketing' | 'utility' | 'authentication' | 'service'; billable: boolean };
}

export type NormalizedEvent =
  | { kind: 'message_status'; providerMessageId: string; status: 'sent' | 'delivered' | 'read' | 'failed';
      occurredAt: Date; errorCode?: string; pricing?: { category: string; billable: boolean } }
  | { kind: 'inbound_message'; providerMessageId: string; from: string; occurredAt: Date;
      type: 'text' | 'button' | 'interactive' | 'media' | 'other'; text?: string;
      buttonPayload?: string; contextProviderMessageId?: string }
  | { kind: 'template_status'; externalTemplateId: string; status: string; reason?: string }
  | { kind: 'account_update'; field: 'quality_rating' | 'messaging_limit' | 'status'; value: string }
  | { kind: 'email_event'; providerMessageId: string; type: 'delivered' | 'bounced' | 'complained' | 'opened' | 'clicked';
      occurredAt: Date; bounceType?: 'hard' | 'soft' };
```

```ts
// packages/core/ports/whatsapp.ts
export interface WhatsAppTemplateInput {
  name: string; language: string;
  category: 'marketing' | 'utility' | 'authentication';
  components: unknown[];                           // header/body/footer/buttons (Graph API shape)
}

export interface WhatsAppProvider {
  readonly id: 'meta_cloud' | `bsp_${string}`;
  readonly billingModes: ReadonlyArray<'merchant_direct_meta' | 'platform_wallet'>;

  // onboarding (Embedded Signup for meta_cloud [EXT-VERIFY flow])
  completeSignup(code: string, ctx: Omit<AdapterContext, 'channelAccountId' | 'credentials'>):
    Promise<{ wabaId: string; phoneNumberId: string; phoneE164: string; credentialSecret: string }>;
  registerPhone(ctx: AdapterContext, pin: string): Promise<void>;
  subscribeAppToWaba(ctx: AdapterContext): Promise<void>;
  getPhoneHealth(ctx: AdapterContext):
    Promise<{ qualityRating?: string; messagingLimitTier?: string; throughputMps?: number; status: string }>;

  // templates
  submitTemplate(ctx: AdapterContext, t: WhatsAppTemplateInput): Promise<{ externalTemplateId: string; status: string }>;
  listTemplates(ctx: AdapterContext, cursor?: string):
    Promise<{ items: Array<{ externalTemplateId: string; name: string; language: string; status: string; category: string }>; next?: string }>;
  deleteTemplate(ctx: AdapterContext, name: string): Promise<void>;

  // messaging
  sendTemplate(ctx: AdapterContext, msg: {
    to: string; templateName: string; language: string; components: unknown[];
    clientReference: string;                       // our message id; echoed in status webhooks where supported
  }): Promise<SendResult>;
  sendSessionMessage(ctx: AdapterContext, msg: {   // only inside the customer service window [EXT-VERIFY 24h]
    to: string; body: { type: 'text' | 'interactive' | 'image' | 'document'; payload: unknown };
    clientReference: string;
  }): Promise<SendResult>;
  uploadMedia(ctx: AdapterContext, file: { bytes: Uint8Array; mime: string }): Promise<{ mediaId: string }>;
  markRead(ctx: AdapterContext, providerMessageId: string): Promise<void>;

  // webhooks
  verifyWebhook(rawBody: Uint8Array, headers: Headers, appSecret: string): boolean;
  routeKeys(payload: unknown): Array<{ externalAccountId: string; dedupeKey: string; topic: string; slice: unknown }>;
  parseWebhook(slice: unknown): NormalizedEvent[];
}
```

```ts
// packages/core/ports/email.ts
export interface EmailProvider {
  readonly id: 'ses' | 'resend';
  verifyDomain(ctx: AdapterContext, domain: string):
    Promise<{ records: Array<{ type: 'TXT' | 'CNAME' | 'MX'; name: string; value: string }> }>;
  getDomainStatus(ctx: AdapterContext, domain: string):
    Promise<{ spf: boolean; dkim: boolean; dmarc: boolean; verified: boolean }>;
  send(ctx: AdapterContext, msg: {
    from: string; to: string; replyTo?: string; subject: string; html: string; text: string;
    headers?: Record<string, string>;              // List-Unsubscribe + List-Unsubscribe-Post [EXT-VERIFY bulk sender rules]
    tags: { workspaceId: string; messageId: string; channelAccountId: string };
  }): Promise<SendResult>;
  verifyWebhook(rawBody: Uint8Array, headers: Headers): Promise<boolean>;   // SNS signature / Svix for Resend [EXT-VERIFY]
  parseWebhook(payload: unknown): NormalizedEvent[];
}
```

```ts
// packages/core/ports/sms.ts  (P2 — DLT India)
export interface SmsProvider {
  readonly id: `sms_${string}`;
  send(ctx: AdapterContext, msg: {
    to: string; text: string;
    dltEntityId: string; dltTemplateId: string; senderHeader: string;   // merchant's own DLT registration [EXT-VERIFY TRAI rules]
    category: 'transactional' | 'service_implicit' | 'service_explicit' | 'promotional';
    clientReference: string;
  }): Promise<SendResult>;
  verifyWebhook(rawBody: Uint8Array, headers: Headers): boolean;
  parseWebhook(payload: unknown): NormalizedEvent[];
}
```

```ts
// packages/core/ports/commerce.ts
export interface CommerceProvider {
  readonly platform: 'shopify' | 'woocommerce';
  beginInstall(shopDomain: string, state: string): { redirectUrl: string };
  completeInstall(params: Record<string, string>):
    Promise<{ externalShopId: string; shopDomain: string; scopes: string[]; credentialSecret: string;
              currency: string; timezone: string; name: string }>;
  registerWebhooks(ctx: AdapterContext, callbackBase: string, topics: string[]): Promise<void>;
  backfill(ctx: AdapterContext, resource: 'products' | 'customers' | 'orders' | 'checkouts',
           since?: Date): AsyncIterable<CommerceRecord[]>;
  getOrder(ctx: AdapterContext, externalId: string): Promise<CommerceRecord | null>;
  tagOrder(ctx: AdapterContext, externalId: string, tags: string[]): Promise<void>;
  cancelOrder?(ctx: AdapterContext, externalId: string, reason: string): Promise<void>;  // merchant opt-in only
  createPaymentLink?(ctx: AdapterContext, order: { externalId: string; amount: number; currency: string }):
    Promise<{ url: string; expiresAt?: Date }>;          // COD→prepaid; may route via Razorpay adapter instead
  verifyWebhook(rawBody: Uint8Array, headers: Headers, secret: string): boolean;
  parseWebhook(topic: string, payload: unknown): CommerceRecord[];
}

export type CommerceRecord =
  | { type: 'order'; externalId: string; updatedAt: Date; data: unknown }
  | { type: 'checkout'; externalId: string; updatedAt: Date; data: unknown }
  | { type: 'customer'; externalId: string; updatedAt: Date; data: unknown; marketingConsent?: { email?: string; sms?: string } }
  | { type: 'product'; externalId: string; updatedAt: Date; data: unknown }
  | { type: 'fulfillment'; externalId: string; orderExternalId: string; updatedAt: Date; data: unknown }
  | { type: 'privacy_request'; kind: 'customers_data_request' | 'customers_redact' | 'shop_redact'; data: unknown }
  | { type: 'app_uninstalled' };
```

Contract tests: each adapter ships recorded fixtures (webhook samples, API responses) and must pass the same port test suite. A `FakeWhatsAppProvider` powers local dev and E2E tests.

---

## 11. Multi-tenancy

| Concern | Mechanism |
|---|---|
| Tenant key | `workspace_id` on every tenant table, NOT NULL, incl. children (`journey_versions`, `segment_members`, `template_versions`, `order_items` …) — D8.1/D8.2. |
| Cross-tenant references | Composite FKs `(workspace_id, x_id) → (workspace_id, id)`; checked by `app.tenant_hygiene_report()` in CI — D8.3. |
| Row access | RLS ENABLE + FORCE; policy `tenant_isolation` = `workspace_id = app.current_workspace_id()` (GUC `app.workspace_id`) — D8.4. |
| DB roles | `app_user` (web, api, workers), `app_ingress` (insert-only on `inbound_events` / `inbound_events_unrouted` + EXECUTE on the routing functions), `app_admin` (read with reason GUC), plus `app_definer` (owns 9 SECURITY DEFINER functions; no members; no login). None has BYPASSRLS. |
| Partitions | RLS forced on each partition; no grants ⇒ only the parent (with policies) is reachable (test T07). |
| Append-only | `audit_logs`, `consent_events`, `wallet_ledger`, `platform_audit_logs`: grants revoked + trigger blocks UPDATE/DELETE/TRUNCATE for everyone — D8.5. |
| Secrets | Envelope encryption per workspace: wrapped KMS data keys in `workspace_keys` (per purpose, versioned; no direct grant to any app role — only `app.get_workspace_data_key()` / `app.put_workspace_data_key()`, bound to the GUC workspace); secrets in `provider_credentials` as AES-256-GCM with AAD = `workspace_id|purpose`. Decrypted only inside adapters. `app_admin` has no grant on either table. |
| Pseudonymisation | `HMAC-SHA256(workspace key, normalised value)` — key = `workspace_keys` purpose `pseudonymisation` (doc 00 §6.2); stored in `contact_identities.value_hmac`, `suppression_list.address_hmac`, `erasure_requests.subject_hmac`. |
| Noisy neighbours | Trigger.dev concurrency keys per workspace; Redis per-workspace API rate limits; per-phone WhatsApp buckets; campaign batch size caps. |
| Cache keys | Always prefixed `ws:{workspace_id}:` (§12). |
| Storage | Bucket paths start with `{workspace_id}/`; Storage RLS policies check the path prefix against the JWT claim or signed URL issued by the server [EXT-VERIFY Supabase Storage policy model]. |
| Logs | Structured logs carry `workspace_id`, never message bodies or phone numbers (hash only). |

Enterprise isolation option (later): dedicated Supabase project per enterprise tenant, same migrations; router keyed by workspace → connection string. Not in P1.

---

## 12. Caching (Upstash Redis)

| Key pattern | Content | TTL | Invalidation |
|---|---|---|---|
| `ws:{id}:plan` | plan limits JSON | 10 min | subscription change event |
| `ws:{id}:flags` | evaluated feature flags | 5 min | admin flag edit publishes `flags:changed` |
| `ws:{id}:member:{user_id}` | role + permissions | 5 min | membership change |
| `apikey:{prefix}` | `{workspace_id, scopes, key_hash_digest}` (no secret) | 60 s | revoke deletes key |
| `ws:{id}:tpl:{template_id}:v{n}` | compiled template | 1 h | new version |
| `ws:{id}:seg:{segment_id}:count` | member count | until recompute | recompute |
| `rl:api:{ws}` | sliding window counter | 60 s | — |
| `rl:wa:mps:{phone_number_id}` / `rl:wa:uniq:{phone_number_id}` | token bucket / 24 h set | rolling | — |
| `lock:{resource}` | short locks (campaign start, token refresh) | 30–120 s | release |

Postgres stays the source of truth; Redis loss means slower requests and conservative rate limiting, never data loss. Next.js data cache is used only for global data (plans, playbooks).

---

## 13. File storage

Supabase Storage buckets (all private):

| Bucket | Path | Use | Retention |
|---|---|---|---|
| `media` | `{workspace_id}/templates/{template_id}/{file}` | template header images/docs; uploaded to Meta via `uploadMedia` before send | while template exists |
| `imports` | `{workspace_id}/imports/{job_id}.csv` | contact CSV imports (virus/size check, 50 MB cap HYPOTHESIS) | 7 days |
| `exports` | `{workspace_id}/exports/{job_id}.csv.gz` | analytics/contact exports; signed URL 15 min | 7 days |
| `invoices` | `invoices/{workspace_id}/{invoice_number}.pdf` | GST invoices | 8 years [EXT-VERIFY GST record rule] |
| `inbound-media` | `{workspace_id}/inbound/{inbound_message_id}` | media received from shoppers (P2 inbox; P1 stores metadata only) | 90 days |

Uploads go browser → signed upload URL; downloads via short-lived signed URLs issued by the server after RBAC check.

---

## 14. Security and observability (summary)

- OWASP basics, CSP, CSRF on server actions (Next.js built-in origin check [EXT-VERIFY]), SSRF guard on outbound webhook URLs (block private ranges, re-resolve DNS at send time).
- Staff admin console: separate app, SSO + MFA, `app_admin` role, every cross-tenant read writes `platform_audit_logs` with reason.
- Logs/traces: OpenTelemetry → vendor TBD; Trigger.dev run ids stored on `campaign_runs.trigger_run_id`, `journey_enrollments.trigger_run_id`.
- Alerts: ingress 5xx rate, normalizer lag (oldest `received` event age), dispatcher lag, webhook DLQ growth, WA quality drops, wallet low balance.
- CERT-In incident reporting obligations and DPDP Act breach notification [EXT-VERIFY] are owned by the security/compliance doc; architecture provides audit trails and log retention ≥ 180 days [EXT-VERIFY CERT-In log retention].

---

## 15. Scaling path

Infra cost figures are ESTIMATES carried from the prior session [DIGEST §17].

| Stage | Merchants | Shape | Main changes | Cost ESTIMATE (USD/mo) |
|---|---|---|---|---|
| S0 | 0–1k | As drawn above. Single Supabase project (dedicated compute), Trigger.dev cloud, Upstash. | Partitioned hot tables from day one; Postgres for analytics. | 820–1,870 |
| S1 | 1k–10k | Same topology, bigger boxes. | Supabase read replica for analytics/exports; move `daily_metrics` reads + attribution queries to replica; ClickHouse (doc 00 §2: "only after ~1k merchants") for message_events analytics via CDC; partition `journey_step_runs` and `message_charges` monthly; retention jobs detach partitions instead of DELETE; Trigger.dev concurrency raised per queue; dedicated SES IPs for high-volume senders. | 6,395–13,290 |
| S2 | 10k–100k | **Re-architecture needed** (prior estimate [DIGEST §17]). | Shard tenants across N Postgres clusters (workspace → shard map in a small global DB; same migrations per shard); move ingress buffering to a durable queue (e.g. SQS/Kafka) so DB incidents never back up providers; dedicated send workers (long-running containers) instead of serverless for WhatsApp throughput; per-region object storage; consider self-hosted Trigger.dev or a workflow engine with lower per-run cost. | 51,500–127,500 |

Capacity rule-of-thumb (ESTIMATE): a mid-size merchant generates ~20–50k inbound webhooks/day (orders, checkouts, statuses). At 10k merchants that is ~0.2–0.5 billion rows/month in `inbound_events` — the reason for monthly partitions and a 30-day raw retention.

---

## 16. Architecture Decision Records

**ADR-001 — Modular monolith in a TypeScript monorepo.**
Context: ~6 builders, 12–14 weeks for P1 (doc 00 §4). Decision: one Next.js app (dashboard + public API), one separate ingress project, one Trigger.dev worker project, shared packages. Consequences: simple deploys and refactors; must keep package boundaries enforced (eslint boundaries) to split later.

**ADR-002 — Shared database, shared schema, RLS-enforced tenancy.**
Context: thousands of small tenants; D8 rules. Decision: single schema with `workspace_id` everywhere, composite FKs, RLS FORCE, GUC per transaction. Consequences: cheap per tenant; isolation depends on DB policies we test in CI (`rls_isolation_test.sql`, hygiene report); enterprise silo option stays open.

**ADR-003 — Tenant context through a transaction-local GUC (`app.workspace_id`) rather than Supabase JWT claims.**
Context: Better Auth (not Supabase Auth) issues sessions; workers have no user JWT. Decision: server sets `set_config(..., true)` at the start of every transaction; `app.current_workspace_id()` reads it. Consequences: works the same in web, API and workers; requires every DB call to go through `withWorkspace`; never use session-level `SET` with a pooler.

**ADR-004 — Narrow SECURITY DEFINER functions owned by a no-login `app_definer` role for pre-tenant lookups.**
Context: API key auth, ingress routing, link redirects and backlog sweeps must find a workspace before a GUC exists. Decision: 9 functions (API-key auth, ingress routing + ingest, short-link redirect, 3 backlog sweeps, workspace data-key get/put), each returning the minimum, owned by `app_definer` which has per-table policies and column grants. Consequences: no role bypasses RLS; the sweep functions do expose cross-tenant ids to `app_user` (accepted, ids only). Adds a fourth DB role beyond doc 00 §6 (see §18).

**ADR-005 — Separate ingress Vercel project with `app_ingress` (doc 00 §6.5).**
Context: provider webhooks must not depend on dashboard deploys. Decision: ingress verifies signatures, calls `app.ingest_inbound_event`, triggers normalizer, returns 200. Consequences: two deploy pipelines; ingress has no read access at all (test T14).

**ADR-006 — Store-then-process webhooks in Postgres (no Redis/SQS buffer in P1).**
Context: simplicity vs. availability. Decision: raw events go straight into partitioned `inbound_events`; on DB outage return 503 and rely on provider retries. Consequences: one source of truth and easy replay; revisit at S2 (§15) or if a DB outage outlasts provider retry windows [EXT-VERIFY].

**ADR-007 — Transactional outbox (`domain_events`) feeding journeys, attribution and webhooks.**
Context: avoid dual-write bugs between DB and Trigger.dev. Decision: domain changes and their events commit together; dispatcher triggered after commit + 1-minute backstop sweep. Consequences: at-least-once delivery everywhere; consumers must be idempotent (§9).

**ADR-008 — Trigger.dev for durable journeys and all background work.**
Context: waits of minutes to days, retries, per-tenant concurrency. Decision: Trigger.dev queues + concurrency keys + waitpoints (doc 00 §2). Consequences: vendor dependency and per-run cost at scale; keep journey state in our DB (`journey_enrollments`, `journey_step_runs`) so a runtime swap is possible.

**ADR-009 — Monthly range partitions for `messages`, `message_events`, `inbound_events`, `domain_events`.**
Context: highest-volume tables, time-bounded retention. Decision: partition by created/occurred/received time; PK `(workspace_id, id, <time>)`; references carry `message_created_at`. Consequences: cheap retention (detach/drop), smaller indexes; composite keys are wider and lookups by provider id need a time bound or `clientReference`.

**ADR-010 — Provider adapters behind ports; Meta Cloud API direct as Tech Provider first.**
Context: doc 00 §3. Decision: `WhatsAppProvider` with `meta_cloud` default and `bsp_*` slot; `whatsapp_billing_mode` on `channel_accounts`, DB check forbids `platform_wallet` unless provider is a BSP. Consequences: launch copy says "you pay Meta directly, we add nothing" — no markup claims until the BSP route exists (doc 00 §3).

**ADR-011 — Consent as an append-only event ledger with a projected current state.**
Context: three purposes (doc 00 §6.1), DPDP evidence needs [EXT-VERIFY]. Decision: app writes only `consent_events`; trigger projects `consents`; out-of-order safe. Consequences: full history for audits; `consents` cannot be edited by mistake (test T08e).

**ADR-012 — Wallet as an append-only signed ledger; balance derived.**
Decision: `wallet_ledger` rows are never updated; corrections are `reversal` rows; `wallet_balances` view is the truth, `wallets.balance_cached` is a cache. Consequences: auditable money trail; balance reads need an index-backed SUM (fine to S1; add monthly snapshots later).

**ADR-013 — Plans differ by volume, not features (doc 00 §5).**
Decision: API, webhooks, RBAC on every plan; only rate limits / contacts / MTU / seats vary. Consequences: contrasts with most competitors that gate API/webhooks [DIGEST §15.1][CONFIRMED]; rate limits must be strict to protect shared infra.

**ADR-014 — Outbound webhooks: ~24 h retry schedule, DLQ, replay, auto-pause only after sustained failure.**
Context: competitor webhook reliability is weak — e.g. Interakt auto-disables after 5 failures in 10 min with no retries [DIGEST §3][CONFIRMED]. Decision: doc 06 §7. Consequences: more storage (`webhook_deliveries` 30-day retention) and a deliverer queue; strong developer story.

**ADR-015 — Postgres for analytics until ~1k merchants, then ClickHouse (doc 00 §2).**
Decision: `daily_metrics` rollups + attribution tables in Postgres; CDC to ClickHouse at S1. Consequences: dashboards read rollups, never raw `message_events` in P1.

**ADR-016 — UUIDv7-style ids generated in DB (`app.uuid_v7()`).**
Context: index locality on hot tables. Decision: time-ordered UUIDs by default; app may also generate v7 ids. Consequences: ids leak creation time (acceptable; never used as secrets).

**ADR-017 — Soft reference from `message_charges` to partitioned `messages`.**
Context: charges are financial records (kept ~8 years [EXT-VERIFY]) and `wallet_ledger` (append-only) references them; `messages` partitions are dropped after 13 months, and Postgres will not detach/drop a partition whose rows are still referenced. Decision: `message_charges` keeps `(workspace_id, message_id, message_created_at)` without an FK; the billing worker validates on insert and a nightly job reports orphans. Consequences: one deliberate exception to "every reference is an FK" (D8.3 only requires that FKs which exist are composite); retention stays partition-drop cheap.

---

## 17. Repository / monorepo layout

pnpm workspaces + Turborepo.

```text
platform/
├─ apps/
│  ├─ web/                 Next.js App Router — dashboard UI, server actions, /v1 public API routes
│  │  ├─ app/(dashboard)/w/[slug]/...
│  │  ├─ app/v1/[...]/route.ts          public REST API (thin; calls packages/core services)
│  │  └─ middleware.ts                  auth, request id
│  ├─ ingress/             separate Vercel project — /webhooks/*, /l/:code redirect
│  ├─ admin/               staff console (SSO + MFA, app_admin)
│  └─ jobs/                Trigger.dev project — task definitions only, import from packages
├─ packages/
│  ├─ core/                domain services + ports (no framework imports)
│  │  ├─ ports/            whatsapp.ts, email.ts, sms.ts, commerce.ts, payments.ts
│  │  ├─ contacts/ consent/ templates/ campaigns/ journeys/ segments/ analytics/ billing/ developer/
│  │  └─ events/           domain event types (zod) + webhook event catalogue
│  ├─ adapters/
│  │  ├─ meta-cloud/  bsp-gupshup/ (P3)  ses/  resend/  shopify/  woocommerce/ (P2)  razorpay/  sms-*/ (P2)
│  ├─ db/                  SQL migrations (this repo's db/), typed queries (Kysely or Drizzle), withWorkspace()
│  ├─ journey-engine/      doc 08 schema_version 1.0 (zod), validator, interpreter used by jobs
│  ├─ crypto/              KMS envelope encryption, HMAC pseudonymisation, webhook signing
│  ├─ ratelimit/           Upstash buckets (api, wa mps, wa tier, email)
│  ├─ api-contract/        OpenAPI 3.1 spec (source of truth) + generated types + SDK
│  ├─ ui/                  shadcn/ui components, React Flow journey canvas
│  ├─ i18n/                next-intl messages
│  └─ config/              eslint (incl. boundaries + no-raw-db-client), tsconfig, tailwind
├─ db/
│  ├─ migrations/ 001…010  seed/  tests/rls_isolation_test.sql
├─ e2e/                    Playwright + fake providers
└─ .github/workflows/      ci.yml: typecheck, unit, migrate fresh PG16, rls test, hygiene report, OpenAPI lint
```

CI gate for every PR touching `db/`: apply all migrations to a fresh Postgres 16, run `rls_isolation_test.sql`, assert `app.tenant_hygiene_report()` returns 0 rows (same steps as `db/VALIDATION.md`).

---

## 18. Challenges to doc 00

1. **Fourth DB role `app_definer`.** Doc 00 names three roles. We add a no-login, no-member role that only owns SECURITY DEFINER lookup functions (ADR-004). It does not weaken D8 (no BYPASSRLS) and avoids giving any real role cross-tenant read. Integrator please confirm.
2. **New tables** beyond §9 (details in doc 05 §3): 22 in total — Architecture: `users`, `platform_audit_logs`, `product_variants`, `inbound_event_keys`, `inbound_events_unrouted`, `domain_events`, `idempotency_keys`, `short_links`; requested by other teams (migration 011): `journey_wait_tokens`, `channel_account_status_events`, `consent_notices`, `inbound_keyword_rules`, `messaging_policies`, `attribution_settings`, `workspace_settings`, `export_jobs`, `cod_confirmations`, `payment_links`, `contact_cod_stats`, `notifications`, `partners`, `workspace_keys`.
3. `roles` is planned as an enum `workspace_role` plus a global `roles` catalogue table (permissions list), matching "enum-backed".

## 19. Open issues

| # | Issue | Owner |
|---|---|---|
| A1 | Verify Meta throughput defaults, messaging-limit tiers and whether limits are per number or per business portfolio [EXT-VERIFY]. | Backend |
| A2 | Verify Shopify webhook headers, timeout, retry schedule and mandatory privacy webhooks [EXT-VERIFY]. | Backend |
| A3 | Confirm Supabase `postgres` role can create `app_definer` and own functions as tested on vanilla PG16 [EXT-VERIFY]. | DB |
| A4 | Transactional consent derived from order + checkout notice — counsel OPEN (doc 00 §6.1). | Owner/legal |
| A5 | Load test RLS + partitions at 50M `messages` rows before S1. | DB |
| A6 | Choose query layer (Kysely vs Drizzle) — must support `withWorkspace` transactions cleanly. | Backend |
| A7 | Browse abandonment depends on storefront pixel events (Shopify Web Pixels [EXT-VERIFY]); flag `journeys.browse_abandonment`. | Backend |
