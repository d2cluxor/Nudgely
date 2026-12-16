# 05 — Database Design

Owner: Database Architect (Architecture team). Status: **planning document, 15 Dec 2026 — nothing is deployed.**
SQL: `db/migrations/001…011`, `db/seed/001_seed.sql`, tests `db/tests/rls_isolation_test.sql`, proof run `db/VALIDATION.md` (PostgreSQL 16.15: 11 migrations + seed applied twice without error, 73 tables, 39/39 test checks PASS, hygiene report 0 problems).
Binding inputs: doc 00 §6.6 (D8 tenant rules), §9 (canonical table names), §6.1 (consent purposes), §6.4 (`message_charges` + `wallet_ledger`), §6.5 (`app_ingress`).

Evidence tags as in doc 04: `[DIGEST §x][TAG]`, `[EXT-VERIFY]`, `ESTIMATE`, `HYPOTHESIS`.

---

## 1. Design principles

1. **Tenant key everywhere.** Every tenant table (63 of 73) has `workspace_id uuid NOT NULL` — including child tables (`journey_versions`, `segment_members`, `template_versions`, `order_items`, `journey_step_runs` …). D8.1, D8.2.
2. **Composite identity.** Every tenant table with an `id` has `UNIQUE (workspace_id, id)` (or a PK that starts with it), and every FK between tenant tables is composite `(workspace_id, x_id) → (workspace_id, id)`. A row in workspace A physically cannot point at a row in workspace B (test T01, T24). D8.3.
3. **RLS ENABLE + FORCE** on every tenant table and partition, single permissive policy `tenant_isolation` on `workspace_id = app.current_workspace_id()`, which reads the transaction-local GUC `app.workspace_id`. D8.4.
4. **Append-only ledgers** (`audit_logs`, `consent_events`, `wallet_ledger`, `platform_audit_logs`): UPDATE/DELETE/TRUNCATE revoked and blocked by trigger, even for the owner. D8.5.
5. **Secrets never in plain text**: API keys stored as HMAC + prefix with `scopes text[]` (D8.6); provider tokens AES-256-GCM in `provider_credentials`; wrapped KMS data keys in `workspace_keys`, reachable only through definer functions.
6. **Projections over mutation** for audit-sensitive state: `consents` is projected from `consent_events`; wallet balance is derived from `wallet_ledger`.
7. **Time-ordered UUIDs** (`app.uuid_v7()`) for index locality; money in `numeric`, never float; timestamps `timestamptz`.
8. **Hygiene is machine-checked**: `app.tenant_hygiene_report()` lists any tenant table missing NOT NULL `workspace_id`, RLS, FORCE, `tenant_isolation`, the `(workspace_id, id)` unique, or with a non-composite FK. CI requires 0 rows.

---

## 2. ER diagrams

Four diagrams by domain (Mermaid). Every relationship shown is a composite FK on `(workspace_id, …)` unless it points at a global table (`workspaces`, `users`, `plans`, `partners`). Attributes are abbreviated.

### 2.1 Tenancy, identity, commerce

```mermaid
erDiagram
  partners ||--o{ workspaces : refers
  users ||--o{ workspace_members : "is member"
  workspaces ||--o{ workspace_members : has
  workspaces ||--o{ invitations : has
  workspaces ||--o{ audit_logs : logs
  workspaces ||--|| workspace_settings : configures
  workspaces ||--o{ workspace_keys : "wrapped keys"
  workspace_members ||--o{ notifications : receives
  users ||--o| admin_users : "staff"
  workspaces ||--o{ stores : connects
  stores ||--o{ products : catalog
  products ||--o{ product_variants : has
  stores ||--o{ orders : receives
  orders ||--o{ order_items : contains
  order_items }o--o| products : refers
  order_items }o--o| product_variants : refers
  stores ||--o{ checkouts : tracks
  checkouts }o--o| orders : "completed as"
  orders ||--o{ fulfillments : ships
  orders ||--o| cod_confirmations : "COD state"
  orders ||--o{ payment_links : "prepaid nudge"
  workspaces ||--o{ inbound_events : "raw webhooks"
  workspaces ||--o{ inbound_event_keys : dedupe
  workspaces ||--o{ domain_events : outbox

  workspaces {
    uuid id PK
    citext slug
    workspace_status status
    billing_channel billing_channel
    uuid partner_id FK
  }
  workspace_members {
    uuid workspace_id FK
    uuid id
    uuid user_id FK
    workspace_role role
  }
  stores {
    uuid workspace_id FK
    uuid id
    commerce_platform platform
    citext shop_domain
    uuid credential_id FK
  }
  orders {
    uuid workspace_id FK
    uuid id
    uuid store_id FK
    text external_id
    uuid contact_id FK
    payment_method_kind payment_method
    cod_status cod_status
    numeric total
  }
  inbound_events {
    uuid workspace_id PK
    uuid id PK
    timestamptz received_at PK
    inbound_provider provider
    text dedupe_key
    jsonb payload
    inbound_status status
  }
```

### 2.2 Audience, consent, messaging

```mermaid
erDiagram
  contacts ||--o{ contact_identities : "phone/email/ids"
  contacts ||--o{ consents : "current state"
  contacts ||--o{ consent_events : "history"
  consent_notices ||..o{ consent_events : "notice_version"
  contacts ||--o{ segment_members : in
  segments ||--o{ segment_members : has
  contacts ||--o{ erasure_requests : subject
  contacts ||--o| contact_cod_stats : aggregates
  contacts ||--o{ orders : places
  contacts ||--o{ checkouts : starts
  channel_accounts ||--o{ templates : owns
  channel_accounts ||--o{ channel_account_status_events : health
  provider_credentials ||--o{ channel_accounts : "secret for"
  templates ||--o{ template_versions : versions
  channel_accounts ||--o{ messages : sends
  contacts ||--o{ messages : receives
  template_versions ||--o{ messages : rendered
  messages ||--o{ message_events : lifecycle
  messages ||..o{ message_charges : "soft ref (ADR-017)"
  channel_accounts ||--o{ inbound_messages : receives
  contacts ||--o{ inbound_messages : sends
  messages ||--o{ short_links : "tracked links"

  contacts {
    uuid workspace_id FK
    uuid id
    text phone_e164
    citext email
    text_array tags
    jsonb attributes
  }
  consents {
    uuid workspace_id FK
    uuid contact_id FK
    channel_type channel
    consent_purpose purpose
    consent_status status
    text notice_version
    timestamptz captured_at
    timestamptz withdrawn_at
  }
  channel_accounts {
    uuid workspace_id FK
    uuid id
    channel_type channel
    text provider
    whatsapp_billing_mode whatsapp_billing_mode
    text phone_number_id
  }
  messages {
    uuid workspace_id PK
    uuid id PK
    timestamptz created_at PK
    uuid contact_id FK
    consent_purpose purpose
    message_status status
    text skip_reason
    text idempotency_key
  }
  message_events {
    uuid workspace_id PK
    uuid id PK
    timestamptz occurred_at PK
    uuid message_id FK
    message_event_type event_type
    text skip_reason
  }
```

### 2.3 Automation and analytics

```mermaid
erDiagram
  segments ||--o{ campaigns : audience
  templates ||--o{ campaigns : uses
  campaigns ||--o{ campaign_runs : runs
  campaigns ||--o{ messages : produces
  journeys ||--o{ journey_versions : versions
  journeys ||--o{ journey_enrollments : enrolls
  journey_versions ||--o{ journey_enrollments : pinned
  contacts ||--o{ journey_enrollments : in
  journey_enrollments ||--o{ journey_step_runs : executes
  journey_enrollments ||--o{ journey_wait_tokens : waits
  journey_step_runs }o--o| messages : sent
  journey_enrollments ||--o| cod_confirmations : drives
  playbooks ||..o{ journeys : "cloned from (playbook_key)"
  contacts ||--o{ attribution_touches : touches
  short_links ||--o{ attribution_touches : clicks
  orders ||--o{ conversions : converts
  attribution_touches ||--o{ conversions : credited
  workspaces ||--o{ daily_metrics : rollups
  workspaces ||--|| attribution_settings : configures
  workspaces ||--|| messaging_policies : configures
  workspaces ||--o{ inbound_keyword_rules : keywords
  workspaces ||--o{ export_jobs : exports

  journey_enrollments {
    uuid workspace_id FK
    uuid id
    uuid journey_version_id FK
    text dedupe_key
    text short_id
    text status
  }
  journey_step_runs {
    uuid workspace_id FK
    uuid id
    text node_type
    text outcome
    text idempotency_key
  }
  conversions {
    uuid workspace_id FK
    uuid order_id FK
    text model
    int window_hours
    uuid attributed_touch_id FK
    numeric revenue
  }
```

### 2.4 Developer and billing

```mermaid
erDiagram
  workspaces ||--o{ api_keys : issues
  workspaces ||--o{ idempotency_keys : stores
  workspaces ||--o{ webhook_endpoints : registers
  provider_credentials ||--o{ webhook_endpoints : "signing secret"
  webhook_endpoints ||--o{ webhook_deliveries : delivers
  webhook_deliveries ||--o| webhook_dead_letters : "dead-lettered"
  webhook_deliveries ||--o{ webhook_deliveries : "replay of"
  plans ||--o{ subscriptions : "priced by"
  workspaces ||--o{ subscriptions : has
  subscriptions ||--o{ invoices : bills
  workspaces ||--|| wallets : has
  wallets ||--o{ wallet_ledger : entries
  payment_transactions ||--o{ wallet_ledger : funds
  message_charges ||--o| wallet_ledger : "debited by"
  invoices ||--o{ payment_transactions : "paid by"
  workspaces ||--o{ usage_counters : meters

  api_keys {
    uuid workspace_id FK
    uuid id
    text key_prefix
    bytea key_hash
    text_array scopes
    timestamptz revoked_at
  }
  webhook_deliveries {
    uuid workspace_id FK
    uuid id
    uuid endpoint_id FK
    uuid event_id
    text status
    int attempt_count
    timestamptz next_attempt_at
  }
  wallet_ledger {
    uuid workspace_id FK
    uuid id
    text entry_type
    numeric amount
    text idempotency_key
    uuid reverses_entry_id FK
  }
```

---

## 3. New tables (not in doc 00 §9)

Doc 00 §9 lists 51 tables (plus 3 reserved `ai_*` names, not created). The schema adds **22**:

### 3.1 Added by Architecture (migrations 001–007)

| Table | Why | Key columns |
|---|---|---|
| `users` | Global user record mirrored from Better Auth (its session/account tables live in schema `auth_ba`). | `id`, `email citext UNIQUE`, `name`, `mfa_enabled`, `disabled_at` |
| `platform_audit_logs` | Append-only log of staff actions not tied to one workspace (incl. every cross-tenant read reason). | `admin_user_id`, `action`, `reason NOT NULL`, `workspace_id` (nullable, no FK) |
| `product_variants` | Variant price/image/stock for cart and browse templates. | `(workspace_id, product_id)` FK, `external_id`, `sku`, `price` |
| `inbound_event_keys` | Cross-partition dedupe of provider deliveries. | PK `(workspace_id, provider, dedupe_key)`, `event_id`, `first_seen_at` |
| `inbound_events_unrouted` | Global parking lot for webhooks whose workspace cannot be resolved (also requested by Security doc 10). | `provider`, `external_account_id`, `topic`, `signature_valid`, `reason`, `payload`, `received_at` |
| `domain_events` | Transactional outbox (partitioned) feeding journeys, attribution, webhooks. | PK `(workspace_id, id, occurred_at)`, `event_type`, `aggregate_*`, `payload`, `dispatched_at` |
| `idempotency_keys` | API `Idempotency-Key`, internal send/journey/wallet dedupe. | `UNIQUE (workspace_id, scope, key)`, `request_hash`, `state`, `response_*`, `expires_at` |
| `short_links` | Click tracking short links (column set aligned with doc 14). | `code UNIQUE`, `(workspace_id, message_id, message_created_at)` FK, `destination_url`, `utm`, `source_type`, `source_id`, `node_id`, `expires_at` (90 d), `click_count` |

### 3.2 Requested by other teams via integrator (migration 011)

| Table | Requested by | Key columns / decision |
|---|---|---|
| `channel_account_status_events` | Messaging (doc 07) | `channel_account_id` FK, `kind` (quality, limit_tier, display_name, account_status, dns_check, auto_pause, throughput), `old_value`, `new_value`, `raw`, `occurred_at` |
| `consent_notices` | Product (doc 02) + Messaging (doc 07) — **one table** | `version int`, `channel`, `purpose`, `language`, `text`, `text_sha256` (generated), `url`, `published_at`, `retired_at`, `created_by`; UNIQUE `(workspace_id, channel, purpose, language, version)`. `consents.notice_version` / `consent_events.notice_version` store the version as text. |
| `inbound_keyword_rules` | Messaging (doc 07) | `channel`, `match_type` (exact, prefix), `pattern citext`, `action` (optout_marketing, optout_all, optin_marketing), `is_default`, `is_active` |
| `messaging_policies` | Messaging (doc 07) | one row per workspace: `quiet_hours jsonb`, `freq_caps jsonb`, `email_warmup`, `auto_pause_thresholds` (defaults HYPOTHESIS) |
| `journey_wait_tokens` | Journey engine (doc 08) | `enrollment_id` FK, `node_id`, `kind` (interrupt, event), `event_type`, `match`, `trigger_token_id`, `expires_at`, `completed_at`; index `(workspace_id, event_type, completed_at)` |
| `attribution_settings` | Analytics (doc 14) | one row per workspace: `model='last_click'`, `click_window_seconds` default **86400 (1 day)**, `max_message_age_seconds`, `influenced_view_window_seconds`, `revenue_measure`, `count_multiple_orders`, `include_pos`, `settings_version` |
| `export_jobs` | Analytics (doc 14) | `kind`, `params`, `status` (queued, running, done, failed, expired), `row_count`, `file_path`, `requested_by`, `expires_at` (7 d) |
| `workspace_settings` | Product (doc 02 §12) | one row per workspace: `cod_gateway_names text[]`, `derive_transactional_consent` (default false; counsel OPEN), `allow_journey_order_cancel` (default false; gates `commerce_action: cancel_order`), `cod_confirmation_timeout_hours`, `cart_offer_code`, `prepaid_offer_text` |
| `cod_confirmations` | Product (docs 02/03) | `order_id` FK (UNIQUE per workspace), `contact_id` FK, `journey_enrollment_id` FK, `state cod_confirmation_state` (pending, sent, reminded, confirmed, cancel_requested, address_change_requested, unconfirmed, failed, manually_confirmed), `state_changed_at`, `actor` (system, contact, member), `actor_id`, `shopify_tag_written`, `auto_cancel_applied`. Kept as its own table (not derived from step runs) because support lists and webhooks need it directly. |
| `payment_links` | Product (doc 02) | `order_id` FK, `contact_id` FK, `journey_enrollment_id` FK, `provider payment_link_provider`, `provider_link_id` (UNIQUE per workspace+provider), `url`, `amount`, `discount_amount`, `currency`, `status` (created, paid, expired, cancelled), `expires_at`, `paid_at` |
| `contact_cod_stats` | Product (doc 02) | PK `(workspace_id, contact_id)`, `cod_orders`, `cod_confirmed`, `cod_cancelled`, `rto_count`, `prepaid_orders`, `last_cod_at` |
| `notifications` | Product (doc 03 F-16) | `user_id` with FK `(workspace_id, user_id) → workspace_members` (only members can be notified), `type`, `payload`, `read_at`; extra **restrictive** policy: a member sees only own rows |
| `partners` (global) + `workspaces.partner_id` | Product (docs 01/03) | `name`, `slug`, `kind` (agency, affiliate, reseller), `rev_share_percent` (HYPOTHESIS per contract), `contact_email`, `status`. `app_user` can read only id/name/slug/kind of its own workspace's partner. |
| `workspace_keys` | Security (doc 10) | PK `(workspace_id, purpose, key_version)`, `purpose` (provider_credentials, webhook_secrets, pseudonymisation), `wrapped_data_key`, `kms_key_arn`, `created_at`, `rotated_at`, `retired_at`; one active key per purpose. **No grant to any app role**; access only via `app.get_workspace_data_key()` / `app.put_workspace_data_key()` (definer, bound to the GUC workspace). Doc 10 asked for column `encrypted_dek`; we use `wrapped_data_key` per the integrator note — same meaning. Supersedes the earlier `workspaces.kms_data_key_ref` idea. |

Other 011 changes: enum values `message_event_type` += `skipped`, `deferred`; `message_status` += `skipped`; `messages.skip_reason` and `message_events.skip_reason` (checked against `app.skip_reasons()`: no_consent, quiet_hours, frequency_cap, suppressed, insufficient_balance, template_not_approved, invalid_recipient, journey_inactive, channel_paused); `journey_enrollments.short_id` (column instead of a separate short-id table); `journey_step_runs.outcome`, `.idempotency_key`, status adds `deferred`, `cancelled`; node-type check incl. **`commerce_action`** and trigger-type checks from doc 08; `app.resolve_workspace_for_ingress()`; helper `app.apply_tenant_rls()`.

### 3.3 One home per setting

| Setting | Home | Notes |
|---|---|---|
| Quiet hours (per purpose/channel) | `messaging_policies.quiet_hours` | Journeys/campaigns read only this. |
| Frequency caps | `messaging_policies.freq_caps` | |
| Email warm-up, auto-pause thresholds | `messaging_policies` | |
| Opt-out / opt-in keywords | `inbound_keyword_rules` rows (`is_default=true` rows seeded per workspace at provisioning: STOP, UNSUBSCRIBE, START …) | Not a text[] on settings, so each keyword has its own action. |
| Attribution window / model | `attribution_settings` | Default last click, 1 day. `conversions.window_hours` records the window used per conversion. |
| COD gateway names | `workspace_settings.cod_gateway_names` | Used by normalizer to set `orders.payment_method = 'cod'`. |
| Derive transactional consent from order | `workspace_settings.derive_transactional_consent` | Default **false** until counsel confirms (doc 00 §6.1 OPEN). |
| Allow journeys to cancel orders | `workspace_settings.allow_journey_order_cancel` | Default false. |
| Offer codes / prepaid text | `workspace_settings.cart_offer_code`, `prepaid_offer_text` | Referenced by playbooks as `workspace.settings.*`. |
| Plan limits (rate limits, volumes) | `plans.limits` (global) | Not per workspace; overrides via Enterprise plan rows. |
| Feature rollout | `feature_flags` (global, allow/deny lists of workspace ids) | |

### 3.3 Integrator additions — migration 012 (cross-check, 15 Dec 2026)

| Table | Scope | Requested by | Notes |
|---|---|---|---|
| `channel_rate_cards` | global, read-only to app | doc 13 (as `meta_rate_cards`), doc 09 | One table for all channels; `is_verified=false` until checked against the provider's rate card. Used for estimates only. |
| `wallet_holds` | tenant | doc 13 §8.4 | Reservation before sends; `captured + released ≤ amount`. |
| `billing_profiles` | tenant | doc 13 §12.2 | GSTIN + address history; one current row per workspace. |
| `invoice_lines` | tenant | doc 13 | Composite FK to `invoices`. |
| `onboarding_progress` | tenant | doc 09 | Wizard resume + M1/M2 timestamps. |
| `notification_preferences` | tenant + own-user restrictive policy | doc 09 | |
| `user_preferences` | global per user, RLS by `app.current_user_id()` | doc 09 | Not workspace-scoped. |

Columns added by 012: `contact_identities.wa_last_inbound_at`, `wa_unreachable_at`, `hmac_key_version`; `suppression_list.hmac_key_version`, `scope`; `template_versions.requested_category`, `category`, `provider_template_ref`, `rejection_reason`, `language` (doc 07 §17). HMAC values already live in `value_hmac` / `address_hmac`.
Not created: `billing_events` (reuse `inbound_events`), `enrollment_short_ids` (column on `journey_enrollments`). P2 AI tables from doc 15 §10.2 (`ai_assistants`, `ai_knowledge_sources`, `ai_knowledge_chunks`, `approval_requests`, `campaign_dry_runs`, OAuth client/grant tables) are deferred to the P2 migration set.
Total after 012: **80 tables** (68 tenant), 168 policies, `tenant_hygiene_report()` = 0 problems.

---

## 4. Roles, RLS and access model

| Role | Login? | Used by | Can do |
|---|---|---|---|
| `app_user` | via a login role granted it | web, public API, Trigger.dev workers | CRUD on tenant tables **only for the workspace in `app.workspace_id`**; special-cased tables below; EXECUTE on API-key auth, short-link redirect, sweeps, key get/put. |
| `app_ingress` | via a login role | `ingress` Vercel project | EXECUTE `app.ingest_inbound_event`, `app.resolve_workspace_for_ingress`; INSERT on `inbound_events` (RLS WITH CHECK) and `inbound_events_unrouted`. **No SELECT anywhere.** |
| `app_admin` | via a login role | staff admin console | SELECT on tenant tables only when `app.admin_reason` (≥ 8 chars) is set for the transaction; INSERT/SELECT `platform_audit_logs`; flag edits. No access to `provider_credentials`, `workspace_keys`. No writes to tenant data. |
| `app_definer` | **no login, no members** | owner of 9 SECURITY DEFINER functions | Narrow per-table policies/column grants for pre-tenant lookups (see doc 04 ADR-004). |
| migration owner (`postgres` in Supabase) | yes (CI/CD only) | migrations, partition + retention crons | Subject to FORCE RLS on tenant tables; append-only triggers apply to it too. |

Policy catalogue (155 policies in the validated DB):

| Policy | Tables | Rule |
|---|---|---|
| `tenant_isolation` (permissive, ALL, to public) | all 63 tenant tables | `workspace_id = app.current_workspace_id()` USING + WITH CHECK |
| `admin_read` (SELECT, `app_admin`) | tenant tables except `provider_credentials`, `workspace_keys`; `users`, `workspaces`, `inbound_events_unrouted` | `app.admin_access_enabled()` |
| `member_read` / `self_read` | `workspaces`, `workspace_members` | user's own memberships (workspace switcher before GUC is set) |
| `self_rw`, `coworker_read` | `users` | own row; members of current workspace |
| `own_rows_only` (**restrictive**) | `notifications` | `app.current_user_id() is null or user_id = app.current_user_id()` |
| `own_partner_read` | `partners` | only the partner of the current workspace (column grant: id, name, slug, kind) |
| `read_all` | `plans`, `playbooks`, `roles`, `feature_flags` (global; ENABLE, not FORCE so migrations can seed) | SELECT for app roles |
| `definer_*` | `api_keys`, `stores`, `channel_accounts`, `workspaces`, `short_links`, `inbound_events`, `inbound_event_keys`, `webhook_deliveries`, `domain_events`, `inbound_events_unrouted` | scoped to `app_definer` only |
| `ingress_ins` | `inbound_events_unrouted` | INSERT for `app_ingress` |

Special privileges for `app_user` (on top of the policy): no UPDATE/DELETE on `audit_logs`, `consent_events`, `wallet_ledger`; SELECT-only on `consents` (projection) ; SELECT+UPDATE only on `inbound_events`; SELECT only on `inbound_event_keys`; no DELETE on `provider_credentials`, `invoices`, `payment_transactions`, `message_charges`; nothing on `workspace_keys`.

Partitions: RLS ENABLE + FORCE, no policies, no grants → unreachable except through the parent (test T07). `app.ensure_monthly_partitions()` applies this to every new partition.

---

## 5. Table catalogue

Legend — **RLS**: `T` = standard tenant block (ENABLE+FORCE, `tenant_isolation`, `admin_read`, app_user CRUD); deviations spelled out. **G** = global table. Retention is the default; erasure (doc 00 §6.2) can remove/pseudonymise earlier. Indexes list non-PK indexes only; every `T` table also has `UNIQUE (workspace_id, id)`.

### 5.1 Identity and tenancy (001, 011)

| Table | Purpose | Key columns | Indexes / uniques | RLS | Retention |
|---|---|---|---|---|---|
| `users` (new) | Global person record (Better Auth mirror) | `id`, `email citext`, `name`, `mfa_enabled` | `email` UNIQUE | G: self + coworkers + admin w/ reason | account life + 30 d after deletion |
| `workspaces` | Tenant root | `id`, `slug`, `status`, `billing_channel`, `timezone` (Asia/Kolkata), `trial_ends_at`, `gstin`, `partner_id` | `slug` UNIQUE, `partner_id` | own id or membership | until closure + 90 d, then purge job (audit_logs block hard delete → archive first) |
| `roles` | Enum-backed role catalogue + permission list | `role workspace_role`, `permissions text[]` | PK role | G read-only | seed |
| `workspace_members` | User ↔ workspace with role | `user_id`, `role`, `status` | `(workspace_id, user_id)` UNIQUE, `user_id` | T + self_read | while member |
| `invitations` | Pending invites | `email`, `role` (≠ owner), `token_hash`, `expires_at` | `token_hash` UNIQUE; open invite per email | T | 90 d after accept/expiry |
| `admin_users` | Platform staff | `user_id`, `level`, `mfa_required` | `user_id` UNIQUE | G: admin self | employment + 1 y |
| `feature_flags` | Global flags with per-workspace allow/deny lists | `key`, `enabled_globally`, `rollout_percent`, `workspace_allowlist uuid[]` | PK key | G read; admin write w/ reason | n/a |
| `audit_logs` | Append-only tenant audit trail | `actor_type`, `actor_id`, `action`, `target_*`, `request_id`, `before`/`after` (secrets redacted) | `(workspace_id, occurred_at desc)`, `(workspace_id, target_type, target_id)` | T minus UPDATE/DELETE; trigger blocks mutation | 3 y HYPOTHESIS (≥ 180 d CERT-In logs [EXT-VERIFY]); purge by converting to monthly partitions before year 2 (DROP of whole partitions by owner, logged in `platform_audit_logs`) |
| `platform_audit_logs` (new) | Staff actions, cross-tenant read reasons | `admin_user_id`, `action`, `reason`, `workspace_id` | `occurred_at desc` | G: app_admin insert/select; append-only | 3 y HYPOTHESIS |
| `workspace_settings` (new) | COD / consent-derivation / offers (§3.3) | see §3.2 | `workspace_id` UNIQUE | T (no delete) | workspace life |
| `workspace_keys` (new) | Wrapped per-workspace data keys | PK `(workspace_id, purpose, key_version)` | one active per purpose | ENABLE+FORCE+`tenant_isolation`; **no app grants**; definer functions only | retired keys kept until every ciphertext re-encrypted, then 1 y |
| `notifications` (new) | In-app notifications | `user_id`, `type`, `payload`, `read_at` | `(workspace_id, user_id, created_at desc) where read_at is null` | T + restrictive own-rows | 90 d |
| `partners` (new, G) | Agencies / affiliates / resellers | `name`, `slug`, `kind`, `rev_share_percent` | `slug` UNIQUE | G: admin read; app_user own partner columns only | contract life + 8 y (finance) [EXT-VERIFY] |

### 5.2 Commerce and event pipeline (002, 011)

| Table | Purpose | Key columns | Indexes / uniques | RLS | Retention |
|---|---|---|---|---|---|
| `stores` | Shopify/Woo connection | `platform`, `external_shop_id`, `shop_domain`, `status`, `scopes`, `credential_id` FK, `sync_state` | live shop UNIQUE across all workspaces `(platform, shop_domain) where uninstalled_at is null` | T + definer read (ingress routing) | while connected + 48 h-ish for privacy webhooks, then redact per Shopify rules [EXT-VERIFY] |
| `products` | Catalogue cache | `store_id` FK, `external_id`, `title`, `url`, `image_url`, `price_min/max` | `(workspace_id, store_id, external_id)` UNIQUE | T | while store connected |
| `product_variants` (new) | Variant detail | `product_id` FK, `external_id`, `price`, `inventory_quantity` | `(workspace_id, product_id, external_id)` UNIQUE | T | with product |
| `orders` | Orders (incl. COD state) | `store_id` FK, `external_id`, `contact_id` FK, `total`, `payment_method`, `cod_status`, `placed_at`, `external_updated_at`, `utm` | `(workspace_id, store_id, external_id)` UNIQUE; `(workspace_id, placed_at desc)`; `(workspace_id, contact_id, placed_at desc)`; partial COD pending | T | 3 y HYPOTHESIS (attribution history); PII columns nulled on erasure |
| `order_items` | Lines | `order_id` FK, `product_id`/`variant_id` FK (set null), `quantity`, `unit_price` | `(workspace_id, order_id)`, `(workspace_id, product_id)` | T | with order |
| `checkouts` | Checkouts / carts | `store_id` FK, `external_id`, `contact_id` FK, `recovery_url`, `status`, `abandoned_at`, `completed_order_id` FK | UNIQUE external; `(workspace_id, status, abandoned_at)`; contact | T | 90 d after last update |
| `fulfillments` | Shipments | `order_id` FK, `status`, `shipment_status`, `tracking_*`, `delivered_at` | `(workspace_id, order_id, external_id)` UNIQUE | T | with order |
| `inbound_events` | Raw provider webhooks, **partitioned monthly on `received_at`** | PK `(workspace_id, id, received_at)`, `provider`, `external_account_id`, `topic`, `dedupe_key`, `signature_valid`, `payload`, `status`, `attempts` | partial `(status, received_at)` for backlog; `(workspace_id, provider, topic, received_at desc)` | T minus INSERT/DELETE for app_user; app_ingress INSERT; definer insert/read | **30 days** (drop partitions older than 2 full months) |
| `inbound_event_keys` (new) | Dedupe keys | PK `(workspace_id, provider, dedupe_key)`, `event_id` | `first_seen_at` | T (app_user SELECT only); definer insert | 30 d |
| `inbound_events_unrouted` (new, G) | Unresolvable webhooks | `provider`, `external_account_id`, `reason`, `payload` | — | ENABLE+FORCE; app_ingress/definer INSERT; admin read w/ reason | 7 d |
| `domain_events` (new) | Outbox, **partitioned monthly on `occurred_at`** | PK `(workspace_id, id, occurred_at)`, `event_type`, `aggregate_type/id`, `contact_id`, `payload`, `dispatched_at` | partial undispatched; `(workspace_id, event_type, occurred_at desc)` | T + definer read | 30 d (event replays beyond that use `webhook_deliveries` payloads) |
| `cod_confirmations` (new) | COD state machine per order | see §3.2 | `(workspace_id, order_id)` UNIQUE; `(workspace_id, state, state_changed_at desc)` | T (no delete) | with order |
| `payment_links` (new) | COD→prepaid links | see §3.2 | `(workspace_id, provider, provider_link_id)` UNIQUE | T (no delete) | 3 y (payment evidence) HYPOTHESIS |

### 5.3 Audience and consent (003, 011)

| Table | Purpose | Key columns | Indexes / uniques | RLS | Retention |
|---|---|---|---|---|---|
| `contacts` | Shopper profile | `phone_e164`, `email`, `tags[]`, `attributes jsonb`, order aggregates, RFM fields, `pseudonymised_at`, `deleted_at` | `(workspace_id, phone_e164)` UNIQUE live; email; created; RFM; GIN tags; GIN attributes; trigram name | T | until erasure / workspace closure; inactive 3 y → pseudonymise HYPOTHESIS (DPDP purpose limitation [EXT-VERIFY]) |
| `contact_identities` | phone / email / platform ids | `type`, `value` (nulled on erasure), `value_hmac` | `(workspace_id, type, value_hmac)` UNIQUE; contact | T | with contact; HMAC kept for suppression |
| `consents` | **Current** state per contact × channel × purpose | `channel`, `purpose` (marketing, transactional, service), `status`, `notice_version`, `source`, `actor_type`, `actor_id`, `captured_at`, `withdrawn_at`, `last_event_id` | `(workspace_id, contact_id, channel, purpose)` UNIQUE; `(workspace_id, channel, purpose, status)` | T but app_user SELECT only — written by trigger from `consent_events` | with contact |
| `consent_events` | Append-only consent history | `action` (grant, withdraw, reconfirm), `notice_version`, `source`, `actor_*`, `occurred_at`, `evidence jsonb` | `(workspace_id, contact_id, occurred_at desc)` | T minus UPDATE/DELETE; trigger blocks mutation | life of contact + 7 y HYPOTHESIS (proof of consent); on erasure evidence PII is not stored here (ids + hashes only) |
| `consent_notices` (new) | Versioned notice texts | see §3.2 | UNIQUE `(workspace_id, channel, purpose, language, version)` | T (no delete) | forever while referenced |
| `suppression_list` | Do-not-contact list | `channel`, `address_hmac`, `address` (nulled on erasure), `reason`, `expires_at` | `(workspace_id, channel, address_hmac)` UNIQUE | T | until `expires_at` or forever (opt-outs, erasures) |
| `segments` | Segment definitions | `kind` (dynamic, static, rfm), `definition`, `member_count`, `refresh_minutes` | `(workspace_id, name)` UNIQUE | T | until deleted |
| `segment_members` | Membership | PK `(workspace_id, segment_id, contact_id)` | `(workspace_id, contact_id)` | T | recomputed |
| `erasure_requests` | DSR / Shopify redact tracking | `subject_hmac`, `origin`, `status`, `due_at`, `steps jsonb` | open by due date | T | 3 y after completion (evidence) HYPOTHESIS |
| `contact_cod_stats` (new) | COD aggregates per contact | PK `(workspace_id, contact_id)` | — | T (no delete) | with contact |
| `inbound_keyword_rules` (new) | Opt-out/in keywords | see §3.2 | `(workspace_id, channel, match_type, pattern)` UNIQUE | T | workspace life |

### 5.4 Messaging (004, 011)

| Table | Purpose | Key columns | Indexes / uniques | RLS | Retention |
|---|---|---|---|---|---|
| `provider_credentials` | Encrypted provider secrets | `provider`, `purpose`, `ciphertext`, `nonce`, `auth_tag`, `wrapped_data_key`, `kms_key_arn`, `fingerprint`, `revoked_at` | — | T minus DELETE; **no admin_read** | until revoked + 30 d |
| `channel_accounts` | WABA phone / email domain / SMS sender | `channel`, `provider`, `status`, `credential_id` FK, **`whatsapp_billing_mode`** (`merchant_direct_meta` default \| `platform_wallet` — DB check: only with `bsp_*` provider), `waba_id`, `phone_number_id`, `quality_rating`, `messaging_limit_tier`, `throughput_mps`, email/SMS fields | `phone_number_id` UNIQUE (live) — ingress routing; `(workspace_id, channel)` | T + definer read | while connected + 1 y |
| `channel_account_status_events` (new) | Health history | see §3.2 | `(workspace_id, channel_account_id, occurred_at desc)` | T (insert/select) | 13 months |
| `templates` | Template header | `channel_account_id` FK, `name`, `language`, `category`, `status`, `current_version_id` FK, `external_template_id`, `playbook_key` | `(workspace_id, channel_account_id, name, language)` UNIQUE | T | until deleted + 13 months (messages reference) |
| `template_versions` | Immutable versions | `version`, `components`, `variable_bindings`, email/SMS fields | `(workspace_id, template_id, version)` UNIQUE | T | as template |
| `messages` | Outbound messages, **partitioned monthly on `created_at`** | PK `(workspace_id, id, created_at)`, `channel`, `channel_account_id` FK, `contact_id` FK, `to_address`, `purpose`, template/campaign/journey FKs, `idempotency_key`, `status`, `skip_reason`, `provider_message_id`, timestamps | `provider_message_id`; `(workspace_id, contact_id, created_at desc)`; campaign; journey; `(workspace_id, idempotency_key)` | T | **13 months** (partition drop), aggregates live on in `daily_metrics`; `to_address`/`rendered` nulled on erasure |
| `message_events` | Status lifecycle, **partitioned monthly on `occurred_at`** | PK `(workspace_id, id, occurred_at)`, FK `(workspace_id, message_id, message_created_at)`, `event_type` (queued, sent, delivered, read, failed, clicked, opened, bounced, complained, unsubscribed, skipped, deferred), `skip_reason`, `payload` | `(workspace_id, message_id, occurred_at)` | T | 13 months |
| `message_charges` | Per-message cost lines (canonical, doc 00 §6.4) | soft ref `(message_id, message_created_at)` (ADR-017), `billing_mode`, `pricing_category`, `unit_cost`, `platform_fee`, `amount` (generated), `source` (estimate, provider_reported, reconciled) | `(workspace_id, message_id, source)` UNIQUE; `(workspace_id, occurred_at desc)` | T minus DELETE | 8 y (financial) [EXT-VERIFY]; partition by month at S1 |
| `inbound_messages` | Replies / button taps / STOP | `channel_account_id` FK, `contact_id` FK, `provider_message_id`, `message_type`, `body`, `context_provider_message_id`, `intent` | `(workspace_id, channel_account_id, provider_message_id)` UNIQUE; contact | T | 13 months (P2 inbox may extend) |

### 5.5 Automation (005, 011)

| Table | Purpose | Key columns | Indexes / uniques | RLS | Retention |
|---|---|---|---|---|---|
| `campaigns` | Broadcasts | `channel_account_id`, `template_id`, `segment_id` FKs, `kind`, `purpose`, `status`, `scheduled_at`, `send_rate_per_minute` | `(workspace_id, status, scheduled_at)` | T | until deleted (stats in rollups) |
| `campaign_runs` | One execution | `run_number`, counters, `trigger_run_id` | `(workspace_id, campaign_id, run_number)` UNIQUE | T | with campaign |
| `journeys` | Journey header | `status`, `trigger_type` (checked vs doc 08 list), `trigger_filter`, `playbook_key`, `active_version_id` FK | partial active by trigger | T | until deleted |
| `journey_versions` | Immutable published graphs (doc 08 schema 1.0) | `version`, `definition`, `checksum`, `published_*` | `(workspace_id, journey_id, version)` UNIQUE | T | while referenced by enrollments |
| `journey_enrollments` | Contact in a journey | `journey_version_id` FK (pinned), `contact_id` FK, `dedupe_key`, `short_id`, `status`, `current_node_id`, `context`, `exit_reason` | `(workspace_id, journey_id, dedupe_key)` UNIQUE; `(workspace_id, short_id)` UNIQUE; contact; active | T | 13 months after exit |
| `journey_step_runs` | Node executions | `node_id`, `node_type` (check incl. `commerce_action`), `attempt`, `status`, `outcome`, `idempotency_key`, message ref | `(workspace_id, enrollment_id, node_id, attempt)` UNIQUE; `(workspace_id, idempotency_key)` UNIQUE | T | 13 months; partition at S1 |
| `journey_wait_tokens` (new) | Waitpoint index | see §3.2 | `(workspace_id, trigger_token_id)` UNIQUE; `(workspace_id, event_type, completed_at)` | T | 30 d after completion/expiry |
| `playbooks` (G) | Prebuilt journey definitions | `key`, `trigger_type`, `default_definition`, `required_templates`, `version` | PK key | G read-only | seed |
| `messaging_policies` (new) | Quiet hours / caps | see §3.2 | `workspace_id` UNIQUE | T (no delete) | workspace life |

### 5.6 Analytics (006, 011)

| Table | Purpose | Key columns | Indexes / uniques | RLS | Retention |
|---|---|---|---|---|---|
| `short_links` (new) | Click tracking | see §3.1 | `code` UNIQUE (global) | T + definer read/update (redirect) | `expires_at` 90 d, then delete |
| `attribution_touches` | Clicks/reads/replies | `contact_id`, `channel`, `touch_type`, message/campaign/journey/short_link refs, `occurred_at` | `(workspace_id, contact_id, occurred_at desc)` | T | 13 months |
| `conversions` | Attributed orders | `order_id` FK, `model`, `window_hours`, `attributed_touch_id` FK, `channel`, `campaign_id`, `journey_id`, `revenue` | `(workspace_id, order_id, model)` UNIQUE; time; campaign; journey | T | 3 y HYPOTHESIS |
| `daily_metrics` | Rollups per day × dimension | `metric_date`, `dimension_type`, `dimension_key`, counters, `revenue`, `message_cost` | `(workspace_id, metric_date, dimension_type, dimension_key)` UNIQUE | T | 3 y HYPOTHESIS |
| `attribution_settings` (new) | Per-workspace attribution config | see §3.2 | `workspace_id` UNIQUE | T (no delete) | workspace life |
| `export_jobs` (new) | Async exports | see §3.2 | `(workspace_id, requested_at desc)` | T (no delete) | file 7 d; row 90 d |

### 5.7 Developer (007)

| Table | Purpose | Key columns | Indexes / uniques | RLS | Retention |
|---|---|---|---|---|---|
| `api_keys` | Scoped API keys | `name`, `environment`, **`key_prefix`** (`pk_live_xxxxxxxx`, UNIQUE), **`key_hash`** (HMAC-SHA256, 32 bytes), **`scopes text[]`** (non-empty, ⊆ `app.api_scopes()`), `last_used_*`, `expires_at`, `revoked_at` | prefix UNIQUE; live keys per workspace | T + definer column-level read (auth) | revoked + 1 y |
| `idempotency_keys` (new) | Idempotency records | `scope` (api, send, journey, wallet), `key`, `request_hash`, `state`, `response_*`, `expires_at` | `(workspace_id, scope, key)` UNIQUE; `expires_at` | T | 24 h (api), 7 d (send), purge by `expires_at` |
| `webhook_endpoints` | Merchant endpoints | `url` (https), `event_types[]`, `api_version`, `signing_credential_id` FK, `previous_credential_id` FK (rotation), `status` (active, paused_auto, paused_manual, disabled), `consecutive_failures`, `failing_since`, `paused_*`, `owner_notified_at`, `max_in_flight` | — | T | until deleted |
| `webhook_deliveries` | Delivery attempts state | `endpoint_id` FK, `event_id`, `event_type`, `payload`, `status`, **`attempt_count`**, `max_attempts` (12), **`next_attempt_at`**, `last_response_*`, `attempt_log` (last 20), `replay_of_delivery_id` | one original per `(endpoint, event)`; `(next_attempt_at) where pending/retrying`; `(workspace_id, endpoint_id, created_at desc)` | T + definer read (sweeper) | 30 d |
| `webhook_dead_letters` | DLQ | `delivery_id` FK (UNIQUE), `endpoint_id`, `event_*`, `payload`, `attempt_count`, `final_*`, `replayed_*` | open DLQ per endpoint | T | 30 d (`expires_at`) |

### 5.8 Billing (008)

| Table | Purpose | Key columns | Indexes / uniques | RLS | Retention |
|---|---|---|---|---|---|
| `plans` (G) | Plan catalogue (HYPOTHESIS prices: Starter ₹2,499, Growth ₹5,999, Scale ₹14,999, Enterprise custom; 14-day trial) | `code`, `price_inr_monthly`, `price_usd_monthly` (null — Shopify Billing USD prices undecided), `is_hypothesis`, `limits jsonb` (contacts, MTU, seats, api_rpm, webhook_endpoints), `features` (identical — not gated) | `code` UNIQUE | G read-only | n/a |
| `subscriptions` | Plan subscription per channel (`direct` Razorpay / `shopify` Billing) | `plan_id`, `billing_channel`, `status`, `external_subscription_id`, periods | one live per workspace | T | 8 y [EXT-VERIFY] |
| `invoices` | GST invoices | `invoice_number` UNIQUE, totals, `buyer_gstin`, `place_of_supply`, `pdf_storage_path`, `lines` | — | T minus DELETE | 8 y [EXT-VERIFY GST record rule] |
| `wallets` | One per workspace | `balance_cached` (cache only), `low_balance_threshold`, `status` | `workspace_id` UNIQUE | T | workspace life + 8 y |
| `wallet_ledger` | **Append-only** signed money movements | `entry_type` (topup, message_debit, refund, adjustment, reversal, gateway_fee, promo_credit), `amount` (±), `payment_transaction_id`, `message_charge_id`, `reverses_entry_id`, `idempotency_key` | `(workspace_id, idempotency_key)` UNIQUE; one debit per charge; `(workspace_id, wallet_id, created_at)` | T minus UPDATE/DELETE; trigger blocks mutation | 8 y |
| `wallet_balances` (view) | Derived balance = Σ amount | security_invoker | — | caller's RLS | — |
| `usage_counters` | Metered usage per period | `period_start`, `metric`, `value` | `(workspace_id, period_start, metric)` UNIQUE | T | 3 y |
| `payment_transactions` | Razorpay / Shopify / bank payments | `provider`, `purpose`, `external_payment_id`, `amount`, `fee_amount`, `method`, `status` | `(provider, external_payment_id)` UNIQUE | T minus DELETE | 8 y |

---

## 6. Partitioning plan

| Table | Key | Granularity | PK | Kept online | Volume ESTIMATE @1k merchants |
|---|---|---|---|---|---|
| `inbound_events` | `received_at` | month | `(workspace_id, id, received_at)` | current + 1 previous month (≥ 30 d) | 20–50M rows/mo |
| `domain_events` | `occurred_at` | month | `(workspace_id, id, occurred_at)` | current + 1 | 10–30M rows/mo |
| `messages` | `created_at` | month | `(workspace_id, id, created_at)` | 13 months | 5–20M rows/mo |
| `message_events` | `occurred_at` | month | `(workspace_id, id, occurred_at)` | 13 months | 15–60M rows/mo |

Mechanics:

- `app.ensure_monthly_partitions(parent, from_date, months_ahead)` creates `<parent>_pYYYYMM` partitions idempotently and sets RLS ENABLE+FORCE on each. Migrations create Dec 2026–Mar 2027 plus a `<parent>_default` partition as a safety net. Cron `partitions-maintain` (monthly, owner role) keeps **3 months ahead** and alerts if any row lands in a default partition.
- Retention = `ALTER TABLE … DETACH PARTITION … CONCURRENTLY` then `DROP TABLE` (no bulk DELETE, no vacuum storm). Order for month M: (1) delete/NULL references from non-partitioned tables (`journey_step_runs`, `short_links`, `attribution_touches` older than retention), (2) drop `message_events` partition M, (3) drop `messages` partition M. `message_charges` keeps a soft reference (ADR-017) so financial lines survive.
- Partitioned PKs must include the partition key, so references to messages carry `message_created_at`. Lookups by provider id (status webhooks) use the per-partition index on `provider_message_id`; the sender also passes our message id + created month as client reference where the provider echoes it [EXT-VERIFY], letting the normalizer prune to one partition.
- Candidates at S1 (doc 04 §15): `journey_step_runs`, `message_charges`, `attribution_touches`, `audit_logs` (monthly), `webhook_deliveries` (weekly).

---

## 7. Integrity rules beyond FKs

| Rule | Mechanism |
|---|---|
| `platform_wallet` only via BSP | `channel_accounts` CHECK: `channel <> 'whatsapp' or whatsapp_billing_mode <> 'platform_wallet' or provider like 'bsp_%'` (doc 00 §3) |
| WhatsApp accounts always have a billing mode | CHECK `channel <> 'whatsapp' or whatsapp_billing_mode is not null` |
| Withdrawn consent has a timestamp | `consents` CHECK `(status = 'withdrawn') = (withdrawn_at is not null)` |
| Consent projection is order-safe | trigger ignores events older than the current state |
| Skipped messages explain why | CHECK `(status/event_type = 'skipped') = (skip_reason is not null)` and reason ∈ `app.skip_reasons()` |
| Journey node / trigger vocabulary | CHECK against `app.journey_node_types()` / `app.journey_trigger_types()`; seed guard checks playbook JSON |
| Ledger sign rules | CHECKs: topups/refunds/promos > 0; debits/fees < 0; reversal ⇔ `reverses_entry_id` |
| API key scopes | CHECK non-empty and ⊆ `app.api_scopes()` |
| workspace_id immutable | `BEFORE UPDATE OF workspace_id` trigger on every tenant table |
| Soft refs (`message_charges`) | billing worker validates on insert; nightly orphan report (ADR-017) |
| Single live shop / phone number | partial unique indexes on `stores (platform, shop_domain)` and `channel_accounts (phone_number_id)` |

Audit triggers (`app.audit_row_change`, secrets redacted) are attached to: `api_keys`, `webhook_endpoints`, `workspace_members`, `invitations`, `channel_accounts`, `provider_credentials`, `stores`, `subscriptions`, `wallets`, `erasure_requests`, `journeys`, `campaigns`, `messaging_policies`, `attribution_settings`, `workspace_settings`, `inbound_keyword_rules`, `consent_notices`. Shopper-PII tables (`contacts`, `contact_identities`) are deliberately **not** audited row-by-row, because append-only audit rows could not be erased later; their changes are covered by `consent_events` and `erasure_requests.steps`.

---

## 8. Migration conventions

1. **Files**: `db/migrations/NNN_snake_name.sql`, forward-only, applied in lexical order. No down migrations; fixes are new files. Seeds in `db/seed/` contain global catalogue rows only (never tenant data).
2. **Idempotent**: `create … if not exists`, `create or replace`, enum types via `do $$ … exception when duplicate_object`, policies `drop policy if exists` + `create`, constraints added in guarded `do` blocks. The full set is applied twice in CI (validated).
3. **Transactions**: each file wraps its DDL in `begin … commit`. Exceptions: `ALTER TYPE … ADD VALUE` runs before `begin` (new enum values cannot be used in the same transaction); `CREATE INDEX CONCURRENTLY` on large live tables goes in its own file without a transaction.
4. **Every new tenant table** must, in the same migration: have `workspace_id uuid NOT NULL`, `UNIQUE (workspace_id, id)`, only composite FKs to tenant tables, and call `select app.apply_tenant_rls('<table>', '<app_user privileges>' [, admin_read])`. Append-only tables also get the `app.forbid_mutation` triggers and revoked UPDATE/DELETE.
5. **CI gate** (`db/tests/run_validation.sh`): fresh PG16 → apply twice → `rls_isolation_test.sql` → `app.tenant_hygiene_report()` = 0 rows. A PR adding a tenant table adds at least one isolation assertion for it.
6. **Zero-downtime rules** (after launch): add columns nullable or with constant defaults; backfill in batches from a Trigger.dev task; add NOT NULL via `CHECK … NOT VALID` → `VALIDATE`; never rename a column in one step (add → dual-write → switch → drop); enum values only appended.
7. **Naming**: tables plural snake_case; FKs `(workspace_id, <entity>_id)`; indexes `<table>_<cols>_idx`, uniques `_uq`, checks `_chk`; timestamps `*_at timestamptz`; money `numeric(14,2)` (`numeric(14,4)` for per-message costs and ledger).
8. **Functions**: in schema `app`; SECURITY DEFINER functions must `set search_path = public, app`, be owned by `app_definer`, have EXECUTE revoked from PUBLIC and granted to exactly the role that needs it, and return the minimum columns.
9. **Supabase**: run migrations with the Supabase CLI against the `postgres` role; keep Supabase's own schemas (`auth`, `storage`) untouched; Better Auth tables go in `auth_ba` via its CLI [EXT-VERIFY adapter schema option].

---

## 9. Challenges to doc 00

1. Fourth DB role `app_definer` (doc 04 ADR-004) — owns definer functions; no login; not BYPASSRLS.
2. `message_charges` keeps a soft reference to `messages` instead of an FK (ADR-017) so that message partitions can be dropped while financial records stay.
3. Global catalogue tables (`plans`, `playbooks`, `roles`, `feature_flags`, `partners`) use RLS ENABLE without FORCE so migrations/seeds can write; they hold no tenant data. Doc 10 §C4 takes the same view.

## 10. Open issues

| # | Issue |
|---|---|
| D1 | Doc 07 §17 column requests outside the integrator notes are **not yet applied**: `contact_identities.wa_last_inbound_at`, `wa_unreachable_at`, `hmac_key_version`; `suppression_list.scope`, `hmac_key_version`; `template_versions.requested_category`, `category`, `provider_template_ref`, `rejection_reason`, `language`. Low risk; next migration. |
| D2 | Doc 08 §2 lists `journey_step_runs.visit` and status `deferred` semantics; `visit` not added (always 1 in P1). |
| D3 | Retention numbers marked HYPOTHESIS / [EXT-VERIFY] need DPDP + GST counsel review. |
| D4 | Supabase `postgres` role behaviour with `app_definer` ownership [EXT-VERIFY]. |
| D5 | `audit_logs` will need conversion to a partitioned table before its first retention purge (~year 2). |
| D6 | Integrator asked for file name `011_messaging_additions.sql`; we used `011_cross_team_additions.sql` because it also carries Product and Security tables. |
