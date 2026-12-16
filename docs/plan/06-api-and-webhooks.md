# 06 — Public API v1 and Webhooks

Owner: Backend/API Engineer (Architecture team). Status: **planning document, 15 Dec 2026 — nothing has been built yet.**
Related: doc 04 §5.2 (API request path), §5.3 (ingress), §9 (idempotency); doc 05 §5.7 (developer tables); `db/migrations/007_developer.sql`.
Evidence tags: `[DIGEST §x][TAG]`, `[EXT-VERIFY]`, `HYPOTHESIS`, `ESTIMATE`.

---

## 1. Principles

1. **Not feature-gated.** Every plan, including the 14-day trial, gets the full API, outbound webhooks and RBAC; plans differ only in rate limits and volumes (doc 00 §5). Most competitors gate API/webhooks behind higher plans [DIGEST §15.1][CONFIRMED] — e.g. Interakt offers public API from Growth and advanced webhooks only on Advanced [DIGEST §3][CONFIRMED].
2. **Reliable webhooks** are a deliberate differentiator: retries for ~24 h, dead-letter queue, replay, signed payloads. The market is weak here — Interakt has no retries and auto-disables after 5 failures in 10 minutes [DIGEST §3][CONFIRMED]; Zoko webhooks are unsigned [DIGEST §10][CONFIRMED]; Bik's API uses Basic auth [DIGEST §8][CONFIRMED].
3. **Boring REST**: JSON, resource-oriented, cursor pagination, idempotency keys, one error shape, OpenAPI 3.1 as the source of truth (`packages/api-contract`).
4. **Safe sends**: sending endpoints run the same consent, suppression, quiet-hours and frequency-cap checks as journeys; a blocked send returns a `skipped` message with a reason, never a silent drop. A dry-run estimate (audience + cost) exists for campaigns — the pattern Retner uses in its MCP send tools [DIGEST §2][CONFIRMED].

---

## 2. Basics

| Item | Rule |
|---|---|
| Base URL | `https://api.<platform-domain>/v1` (placeholder; served by the `web` Next.js project, doc 04 §3) |
| Format | JSON (UTF-8). Timestamps RFC 3339 UTC. Money as decimal **strings** with ISO currency (`"amount": "499.00", "currency": "INR"`). Phone numbers E.164. |
| IDs | Our UUIDs (time-ordered). Shopify/Meta ids appear as `external_id`. |
| Versioning | Path major version `/v1`. Additive changes ship without a version bump. Breaking changes → `/v2` with ≥ 12 months overlap (HYPOTHESIS). Webhook payloads carry `api_version` (date string, per endpoint, default `2027-01-01`). |
| Environments | `live` and `test` keys. Test keys never call Meta/SES; sends are simulated and emit the same webhooks with `"livemode": false`. |
| Request id | Every response has `X-Request-Id`; include it in support tickets. |
| Max body | 1 MB (bulk endpoints 5 MB). |

---

## 3. Authentication and scopes

- **Key format**: `pk_live_<8 lowercase alnum>.<43-char base62 secret>` (or `pk_test_…`). The part before the dot is the **prefix**, stored in `api_keys.key_prefix` (unique) and shown in the UI. The full key is shown **once** at creation.
- **Storage**: only `key_hash = HMAC-SHA256(server_pepper, full_key)` is stored (D8.6). The pepper lives in KMS-backed env secrets, not in the DB.
- **Header**: `Authorization: Bearer pk_live_xxxxxxxx.<secret>`. No Basic auth, no keys in query strings.
- **Lookup**: API computes the HMAC and calls `app.authenticate_api_key(prefix, hash)` (SECURITY DEFINER; returns workspace, scopes, environment only on match). Unknown/revoked/expired → `401 invalid_api_key`. Result cached 60 s in Redis (`apikey:{prefix}`, no secret); revocation deletes the cache entry.
- **Scopes** (`api_keys.scopes text[]`, DB-checked against `app.api_scopes()`):

| Scope | Grants |
|---|---|
| `contacts:read` / `contacts:write` | contacts, identities, tags, attributes, erasure requests |
| `consents:read` / `consents:write` | consent state; append consent events |
| `orders:read` | orders, checkouts, fulfilments, COD confirmations, payment links |
| `products:read` | products, variants |
| `messages:read` / `messages:send` | message log; send template/session messages |
| `templates:read` / `templates:write` | templates and versions; submit for approval |
| `campaigns:read` / `campaigns:write` | campaigns, runs, estimates, schedule/cancel |
| `journeys:read` / `journeys:write` | journeys, enrollments; enroll/exit contacts; pause/resume |
| `segments:read` / `segments:write` | segments, members (static) |
| `events:write` | custom events (journey `api_event` trigger) |
| `analytics:read` | rollups, conversions |
| `webhooks:read` / `webhooks:write` | endpoints, deliveries, dead letters, replay, secret rotation |

- Missing scope → `403 insufficient_scope` with `"required_scope"` in the error.
- Only workspace members with the `developer`, `admin` or `owner` role can create keys (doc 05 `roles`). Creation, scope change and revocation write `audit_logs` (trigger, hash redacted).
- Keys can have `expires_at`; the UI nudges rotation after 365 days (HYPOTHESIS). IP allowlists per key: P2.

---

## 4. Resources and endpoints (P1)

| Method & path | Scope | Notes |
|---|---|---|
| `GET /v1/workspace` | any valid key | Workspace name, timezone, plan code, limits (`api_rpm`, contacts, MTU), environment. |
| `GET /v1/contacts` | `contacts:read` | Filters: `phone`, `email`, `tag`, `segment_id`, `updated_after`. Cursor pagination. |
| `POST /v1/contacts` | `contacts:write` | **Upsert** by `phone` or `email` (or `external_id`). Returns `201` (created) or `200` (merged). Idempotency-Key supported. |
| `GET /v1/contacts/{id}` | `contacts:read` | Includes identities and consent summary. |
| `PATCH /v1/contacts/{id}` | `contacts:write` | Name, tags (`add_tags`/`remove_tags`), attributes (merge). |
| `DELETE /v1/contacts/{id}` | `contacts:write` | Creates an `erasure_requests` row (async pseudonymisation, doc 00 §6.2); returns `202` with request id. |
| `GET /v1/contacts/{id}/consents` | `consents:read` | Current state per channel × purpose. |
| `POST /v1/contacts/{id}/consents` | `consents:write` | Appends a consent event `{channel, purpose: marketing|transactional|service, action: grant|withdraw, notice_version, source, evidence}`. `notice_version` must exist in `consent_notices`. |
| `GET /v1/contacts/{id}/consent_events` | `consents:read` | Full history (append-only). |
| `GET /v1/orders`, `GET /v1/orders/{id}` | `orders:read` | Includes `cod_status`, items, fulfilments. |
| `GET /v1/checkouts` | `orders:read` | Filter `status=abandoned`. |
| `GET /v1/cod_confirmations` | `orders:read` | Filter `state`, `updated_after`; for OMS/RTO tooling. |
| `GET /v1/payment_links` | `orders:read` | COD→prepaid links and status. |
| `GET /v1/products` | `products:read` | Synced catalogue. |
| `POST /v1/messages` | `messages:send` | Send a WhatsApp template / email to one contact. Body: `contact_id` or `to`, `channel`, `template` (name+language or id), `variables`, `purpose`. Returns **`202`** with message `status: queued` or `skipped` + `skip_reason`. Idempotency-Key **required**. |
| `GET /v1/messages/{id}`, `GET /v1/messages` | `messages:read` | Status timeline from `message_events`; filters `contact_id`, `campaign_id`, `journey_id`, `status`, `created_after`. Retained 13 months. |
| `GET /v1/templates`, `GET /v1/templates/{id}` | `templates:read` | Status incl. Meta approval state. |
| `POST /v1/templates` | `templates:write` | Create + submit for approval; async; `template.status_changed` webhook on decision. |
| `GET/POST /v1/campaigns`, `GET /v1/campaigns/{id}` | `campaigns:read` / `:write` | |
| `POST /v1/campaigns/{id}/estimate` | `campaigns:read` | Dry run: audience after consent/suppression filters, estimated cost (HYPOTHESIS rates labelled), skipped counts by reason. |
| `POST /v1/campaigns/{id}/schedule`, `/cancel` | `campaigns:write` | |
| `GET /v1/journeys`, `GET /v1/journeys/{id}` | `journeys:read` | |
| `POST /v1/journeys/{id}/enrollments` | `journeys:write` | Enroll a contact into an `api_event`-triggered journey with `context`. Deduped by `dedupe_key`. |
| `DELETE /v1/journeys/{id}/enrollments/{enrollment_id}` | `journeys:write` | Exit with reason `api`. |
| `POST /v1/journeys/{id}/pause`, `/resume` | `journeys:write` | |
| `POST /v1/events` | `events:write` | Custom event `{name, contact (id/phone/email), properties, occurred_at}` → `domain_events` → matching `api_event` journeys. Up to 100 events per call. |
| `GET /v1/segments`, `GET /v1/segments/{id}/members` | `segments:read` | |
| `POST /v1/segments/{id}/members`, `DELETE …` | `segments:write` | Static segments only. |
| `GET /v1/analytics/daily` | `analytics:read` | From `daily_metrics`; `dimension=workspace|channel|campaign|journey|template`, date range ≤ 400 days. (Interakt limits reports to 31 days [DIGEST §3][CONFIRMED].) |
| `GET /v1/analytics/conversions` | `analytics:read` | Last-click conversions with window used. |
| `GET/POST /v1/webhook_endpoints`, `GET/PATCH/DELETE /v1/webhook_endpoints/{id}` | `webhooks:read` / `:write` | Secret returned once on create. |
| `POST /v1/webhook_endpoints/{id}/rotate_secret` | `webhooks:write` | New secret; old one keeps signing for 24 h (both signatures sent). |
| `POST /v1/webhook_endpoints/{id}/test` | `webhooks:write` | Sends `ping` event synchronously; returns receiver status + latency. |
| `POST /v1/webhook_endpoints/{id}/resume` | `webhooks:write` | Un-pause; backlog delivered oldest-first. |
| `GET /v1/webhook_deliveries` | `webhooks:read` | Filter `endpoint_id`, `status`, `event_type`, `created_after`; includes attempt log. 30-day retention. |
| `POST /v1/webhook_deliveries/{id}/replay` | `webhooks:write` | New delivery row with `replay_of_delivery_id`; same `event.id`. |
| `GET /v1/webhook_dead_letters` | `webhooks:read` | Open dead letters. |
| `POST /v1/webhook_dead_letters/replay` | `webhooks:write` | Bulk replay by ids or filter (`endpoint_id`, time range); max 10,000 per call. |

---

## 5. Cross-cutting rules

### 5.1 Pagination

Cursor-based on list endpoints: `?limit=50&cursor=<opaque>` (limit 1–200, default 50). Response:

```json
{ "data": [ ... ], "has_more": true, "next_cursor": "eyJpZCI6IjAxOT..." }
```

The cursor encodes `(sort key, id)`; default sort is `created_at desc, id desc`. Offset pagination is not offered (unstable on large tables).

### 5.2 Idempotency

- Header `Idempotency-Key: <8–255 chars>` on any `POST`/`PATCH`; **required** on `POST /v1/messages`, `POST /v1/events`, `POST /v1/campaigns/{id}/schedule`.
- Stored in `idempotency_keys (scope='api')` for **24 h** with `request_hash = sha256(method + path + canonical body)`.
- Same key + same hash → stored status + body replayed, header `Idempotent-Replayed: true`.
- Same key + different hash → `422 idempotency_key_reused`.
- Same key while the first request is still running → `409 request_in_progress` (retry after `Retry-After`).
- Keys are per workspace; test and live keys do not share them.

### 5.3 Rate limits (per plan — volume, not features)

Sliding window per workspace in Upstash Redis (`rl:api:{workspace_id}`), shared by all keys of the workspace. Values are **HYPOTHESIS** (from `db/seed/001_seed.sql` `plans.limits.api_rpm`):

| Plan (HYPOTHESIS price) | Requests / minute | Burst (10 s) | Concurrent in-flight |
|---|---|---|---|
| Trial (14 days) | 60 | 20 | 5 |
| Starter (₹2,499/mo) | 120 | 40 | 10 |
| Growth (₹5,999/mo) | 300 | 100 | 20 |
| Scale (₹14,999/mo) | 600 | 200 | 40 |
| Enterprise (custom) | 1,200+ | custom | custom |

For comparison, Interakt documents 300/min on Growth and 600/min on Advanced [DIGEST §3][CONFIRMED].

- Headers on every response: `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset` (seconds), and on 429 `Retry-After`.
- `POST /v1/messages` is **accepted** within the API limit but **delivered** at the channel's pace (WhatsApp per-number throughput and messaging tier, doc 04 §7.1); responses are `202` with `status: queued`.
- Bulk endpoints (`/events`, segment members, DLQ replay) count each item as 1/10 request (HYPOTHESIS).

### 5.4 Errors

One shape for every non-2xx:

```json
{
  "error": {
    "type": "invalid_request",
    "code": "consent_missing",
    "message": "Contact has no granted marketing consent for whatsapp.",
    "param": "contact_id",
    "request_id": "req_01JF3Q4X8K7Z",
    "doc_url": "https://docs.<platform-domain>/errors#consent_missing"
  }
}
```

| HTTP | `type` | Example `code`s |
|---|---|---|
| 400 | `invalid_request` | `validation_failed` (with `errors[]` per field), `unknown_template`, `invalid_phone` |
| 401 | `authentication_error` | `invalid_api_key`, `key_revoked`, `key_expired` |
| 403 | `permission_error` | `insufficient_scope`, `test_key_on_live_resource` |
| 404 | `not_found` | `resource_not_found` (also returned for other tenants' ids — never 403, to avoid id probing) |
| 409 | `conflict` | `request_in_progress`, `state_conflict` (e.g. cancel a completed campaign) |
| 422 | `unprocessable` | `idempotency_key_reused`, `template_not_approved`, `consent_missing` (only when caller sets `"on_block": "error"`; default is `202` + `skipped`) |
| 429 | `rate_limited` | `rate_limited` |
| 500/502/503 | `api_error` | `internal_error`, `provider_unavailable` — safe to retry with the same Idempotency-Key |

---

## 6. Outbound webhooks

### 6.1 Event catalogue (P1)

Events come from `domain_events` (doc 04 §6). Endpoints subscribe to a list of types (or `*`).

| Event type | When | `data.object` |
|---|---|---|
| `ping` | Test button / `…/test` | `{}` |
| `contact.created`, `contact.updated` | Contact upserted (Shopify, API, import) | contact |
| `consent.granted`, `consent.withdrawn` | Consent event appended (incl. STOP keyword) | consent + event (channel, purpose, notice_version, source) |
| `checkout.abandoned`, `checkout.recovered` | Abandon detection / order placed from a reminded checkout | checkout |
| `order.cod_confirmed`, `order.cod_cancelled`, `order.cod_unconfirmed` | COD confirmation outcome | order + `cod_confirmation` |
| `cod_confirmation.state_changed` | Any COD state change (incl. `address_change_requested`) | cod_confirmation |
| `payment_link.paid`, `payment_link.expired` | COD→prepaid link outcome | payment_link |
| `message.sent`, `message.delivered`, `message.read`, `message.failed`, `message.clicked`, `message.skipped` | Message lifecycle (skipped includes `skip_reason`) | message (no rendered body by default) |
| `inbound.button_reply`, `inbound.text`, `inbound.opt_out` | Shopper replies | inbound_message (+ matched enrollment) |
| `template.status_changed` | Meta approval / rejection / pause | template |
| `campaign.completed` | Campaign run finished | campaign_run with counters |
| `journey.enrollment_completed`, `journey.enrollment_exited` | Enrollment ends | enrollment (exit_reason) |
| `conversion.attributed` | Order attributed (last-click) | conversion |
| `wallet.low_balance` | Balance below threshold (wallet-billed channels) | wallet summary |
| `erasure_request.completed` | Erasure finished | erasure_request (no PII) |

High-volume types (`message.*`) are opt-in per endpoint; the UI warns about volume.

### 6.2 Envelope

```json
{
  "id": "0193f2c4-7a1e-7c3d-9d5e-2f6b1a0c9e11",
  "type": "order.cod_confirmed",
  "api_version": "2027-01-01",
  "created_at": "2026-12-20T10:15:03Z",
  "workspace_id": "aaaaaaaa-0000-0000-0000-000000000000",
  "livemode": true,
  "data": {
    "object": {
      "id": "0193f2c1-...",
      "object": "order",
      "external_id": "5512345678901",
      "order_number": "#1042",
      "cod_status": "confirmed",
      "total": "999.00",
      "currency": "INR",
      "cod_confirmation": { "state": "confirmed", "actor": "contact", "state_changed_at": "2026-12-20T10:15:02Z" }
    }
  }
}
```

- `id` = `domain_events.id`; **stable across retries and replays** → receivers dedupe on it.
- No ordering guarantee; include `created_at` and object `updated_at` so receivers can discard stale updates.
- Payload ≤ 256 KB; larger objects are truncated to ids + a `GET` link.
- Phone/email are included only for event types where the subscriber needs them and only if the endpoint has the `include_pii` option (default **off**).

### 6.3 Signature, timestamp, replay window

Headers on every delivery:

```
Platform-Webhook-Id: 0193f2c4-7a1e-7c3d-9d5e-2f6b1a0c9e11
Platform-Webhook-Timestamp: 1766225703
Platform-Signature: t=1766225703,v1=5f2b0c…e91a,v1=a81d…07c2
User-Agent: PLATFORM-Webhooks/1.0
Content-Type: application/json
```

- `v1 = hex( HMAC-SHA256( endpoint_secret, "{t}.{raw_body}" ) )`. During secret rotation (24 h) two `v1` values are sent (new and old secret).
- Receivers must: (1) parse `t`; (2) reject if `|now − t| > 300 s` (**replay window, 5 min**); (3) compute HMAC over the **raw** body; (4) constant-time compare against any `v1`; (5) dedupe on `Platform-Webhook-Id`.
- Each attempt is **re-signed with a fresh timestamp**, so retries hours later still pass the 5-minute window.
- Secrets: 32 random bytes, shown once, stored encrypted in `provider_credentials` (purpose `signing_secret`) under the workspace's `webhook_secrets` key (`workspace_keys`).
- SDK helpers (`verifyWebhook(rawBody, headers, secret)`) in TypeScript and Python; docs show Express/Next.js/PHP snippets.

### 6.4 Delivery, retries, backoff with jitter

- Success = any `2xx` within **10 s** (connect + response). Redirects are not followed. Response body ignored (first 2 KB stored for debugging).
- Retry on: timeout, connection/TLS error, `408`, `409`, `425`, `429` (honour `Retry-After` up to 1 h), `5xx`, and other `4xx` (configuration mistakes are often fixed within hours). **Exception:** `410 Gone` → endpoint moved to `disabled` immediately and owner notified.
- Schedule (12 attempts, `webhook_deliveries.max_attempts = 12`); each delay multiplied by a random factor in **[0.8, 1.2]** (jitter) to avoid thundering herds:

| Attempt | Delay after previous attempt | Cumulative (approx.) |
|---|---|---|
| 1 | immediate | 0 |
| 2 | 30 s | 30 s |
| 3 | 2 min | 2.5 min |
| 4 | 5 min | 7.5 min |
| 5 | 15 min | 22.5 min |
| 6 | 30 min | 52.5 min |
| 7 | 1 h | 1 h 53 min |
| 8 | 2 h | 3 h 53 min |
| 9 | 3 h | 6 h 53 min |
| 10 | 4 h | 10 h 53 min |
| 11 | 5 h | 15 h 53 min |
| 12 | 8 h | **≈ 23 h 53 min** |

- State lives in `webhook_deliveries` (`status`, `attempt_count`, `next_attempt_at`, `attempt_log`). Trigger.dev task `deliver-webhook` (queue `webhooks`, concurrencyKey = `endpoint_id`, ≤ `max_in_flight`, default 5) performs one attempt and schedules the next by setting `next_attempt_at` and re-triggering with a delay; the 1-minute backstop sweep (`app.due_webhook_deliveries()`) catches anything missed.
- SSRF guard: URL must be `https`, resolve to a public IP (re-checked at send time), port 443 or 8443 (HYPOTHESIS).

### 6.5 Dead-letter queue and replay

- After attempt 12 fails, the delivery becomes `dead_lettered` and a row is written to `webhook_dead_letters` (kept **30 days**).
- Merchants can replay from the dashboard or API: one delivery, a selection, or "everything for endpoint X between T1 and T2". A replay creates a **new** `webhook_deliveries` row (`replay_of_delivery_id`) with the **same event id**, and goes through the normal schedule.
- Replays of events older than 30 days are not possible (payload retention); `GET` endpoints remain the reconciliation path.

### 6.6 Endpoint health, auto-pause and owner email

| Condition | Action |
|---|---|
| First delivery for an endpoint reaches the DLQ | In-app notification + email to workspace owner and developer-role members: endpoint, error sample, replay link. |
| No successful delivery for **24 h** while deliveries are failing | Warning email: "will pause in 48 h if this continues". |
| No successful delivery for **72 h** **and** ≥ 50 consecutive failed attempts (HYPOTHESIS thresholds) | Endpoint → `paused_auto`, `paused_reason` set, `owner_notified_at` stamped; email + in-app notice with one-click resume. |
| While paused | New events are still recorded as `pending` deliveries (not attempted) for up to 30 days, so nothing is lost; resume sends backlog oldest-first at `max_in_flight`. |
| Any `2xx` | `consecutive_failures = 0`, `failing_since = null`. |

Contrast: Interakt auto-disables after 5 failures in 10 minutes and does not retry [DIGEST §3][CONFIRMED]. Our endpoint stays live through day-long receiver outages, and a pause only happens after sustained failure with the owner told twice beforehand.

---

## 7. Inbound webhooks (Meta, Shopify, email, payments)

Served by the separate `ingress` Vercel project with DB role `app_ingress` (doc 00 §6.5; flow in doc 04 §5.3).

| Step | Meta WhatsApp Cloud API | Shopify |
|---|---|---|
| Endpoint | `POST /webhooks/meta` (+ `GET` subscription verification with our verify token, echo `hub.challenge`) [EXT-VERIFY] | `POST /webhooks/shopify` |
| Verify | `X-Hub-Signature-256: sha256=<hex HMAC of raw body with app secret>` [EXT-VERIFY] | `X-Shopify-Hmac-Sha256: <base64 HMAC of raw body with app client secret>` [EXT-VERIFY] |
| Account → workspace | `entry[].changes[].value.metadata.phone_number_id` → `channel_accounts.phone_number_id` (batches split per entry) | `X-Shopify-Shop-Domain` → `stores.shop_domain` (latest connection, even after uninstall) |
| Dedupe key | message: `messages[].id`; status: `statuses[].id + status`; template/account updates: sha256(slice) | `X-Shopify-Webhook-Id` [EXT-VERIFY] |
| Topic | `messages`, `statuses`, `message_template_status_update`, `phone_number_quality_update`, `account_update` … [EXT-VERIFY field names] | `orders/create`, `orders/updated`, `orders/paid`, `orders/cancelled`, `checkouts/create`, `checkouts/update`, `customers/create`, `customers/update`, `fulfillments/create`, `fulfillments/update`, `products/update`, `app/uninstalled`, mandatory privacy topics `customers/data_request`, `customers/redact`, `shop/redact` [EXT-VERIFY] |
| Respond | `200` right after `app.ingest_inbound_event` returns (target p99 < 300 ms); never wait for processing | same; Shopify expects a fast response and retries on failure [EXT-VERIFY timeout and retry schedule] |
| On DB outage | `503` → provider retries [EXT-VERIFY retry window] | `503` → Shopify retries; repeated failures can remove the webhook subscription [EXT-VERIFY] → daily `registerWebhooks` health check re-subscribes |
| Bad signature | `401`, metric + alert; payload not stored | same |

Processing guarantees (all async, doc 04 §6):

- **Fast ack, async work**: ingress only verifies, routes, dedupes and stores; `normalize-inbound` does the rest.
- **Out-of-order**: commerce upserts use `external_updated_at` (last writer wins); message statuses only move forward.
- **Missed webhooks**: a reconciliation job pulls Shopify orders/checkouts updated since the last cursor every 15 minutes (HYPOTHESIS) — webhooks are not treated as guaranteed delivery [EXT-VERIFY Shopify guidance].
- **Privacy topics** create `erasure_requests` (`origin = shopify_customers_redact / shopify_shop_redact`) with due dates per Shopify rules [EXT-VERIFY].
- **Email** (SES via SNS, or Resend via Svix-style signatures [EXT-VERIFY]) and **Razorpay** (`X-Razorpay-Signature` HMAC [EXT-VERIFY]) follow the same pattern; outbound mail is tagged with `channel_account_id` so events route without guessing.
- Replay for debugging: staff can re-run normalization for an `inbound_events` row (30-day retention); merchants never see raw payloads.

---

## 8. OpenAPI skeleton (excerpt)

Full spec lives in `packages/api-contract/openapi.yaml`; this excerpt fixes conventions.

```yaml
openapi: 3.1.0
info:
  title: PLATFORM API
  version: "1.0.0"
  description: Planning draft. Not implemented.
servers:
  - url: https://api.example-platform.in/v1
security:
  - apiKey: []
components:
  securitySchemes:
    apiKey:
      type: http
      scheme: bearer
      bearerFormat: "pk_(live|test)_<8>.<secret>"
  parameters:
    IdempotencyKey:
      name: Idempotency-Key
      in: header
      required: false
      schema: { type: string, minLength: 8, maxLength: 255 }
    Cursor:
      name: cursor
      in: query
      schema: { type: string }
    Limit:
      name: limit
      in: query
      schema: { type: integer, minimum: 1, maximum: 200, default: 50 }
  headers:
    RateLimit-Limit: { schema: { type: integer } }
    RateLimit-Remaining: { schema: { type: integer } }
    RateLimit-Reset: { schema: { type: integer } }
  schemas:
    Error:
      type: object
      required: [error]
      properties:
        error:
          type: object
          required: [type, code, message, request_id]
          properties:
            type: { type: string, enum: [invalid_request, authentication_error, permission_error, not_found, conflict, unprocessable, rate_limited, api_error] }
            code: { type: string }
            message: { type: string }
            param: { type: string }
            request_id: { type: string }
            doc_url: { type: string, format: uri }
    ConsentPurpose:
      type: string
      enum: [marketing, transactional, service]
    SendMessageRequest:
      type: object
      required: [channel, template, purpose]
      properties:
        contact_id: { type: string, format: uuid }
        to: { type: string, description: "E.164 phone or email; used when contact_id absent (contact is upserted)" }
        channel: { type: string, enum: [whatsapp, email] }
        template:
          type: object
          required: [name, language]
          properties:
            name: { type: string }
            language: { type: string, example: en }
        variables: { type: object, additionalProperties: { type: string } }
        purpose: { $ref: "#/components/schemas/ConsentPurpose" }
        on_block: { type: string, enum: [skip, error], default: skip }
    Message:
      type: object
      properties:
        id: { type: string, format: uuid }
        object: { type: string, const: message }
        channel: { type: string }
        status: { type: string, enum: [queued, sending, sent, delivered, read, failed, cancelled, suppressed, skipped] }
        skip_reason:
          type: [string, "null"]
          enum: [no_consent, quiet_hours, frequency_cap, suppressed, insufficient_balance, template_not_approved, invalid_recipient, journey_inactive, channel_paused, null]
        created_at: { type: string, format: date-time }
    WebhookEnvelope:
      type: object
      required: [id, type, api_version, created_at, workspace_id, livemode, data]
      properties:
        id: { type: string, format: uuid }
        type: { type: string }
        api_version: { type: string }
        created_at: { type: string, format: date-time }
        workspace_id: { type: string, format: uuid }
        livemode: { type: boolean }
        data: { type: object, properties: { object: { type: object } } }
paths:
  /messages:
    post:
      operationId: sendMessage
      summary: Send a template message to one contact
      x-required-scopes: [messages:send]
      parameters:
        - $ref: "#/components/parameters/IdempotencyKey"
      requestBody:
        required: true
        content:
          application/json:
            schema: { $ref: "#/components/schemas/SendMessageRequest" }
      responses:
        "202":
          description: Accepted (queued) or skipped with reason
          headers:
            RateLimit-Remaining: { $ref: "#/components/headers/RateLimit-Remaining" }
          content:
            application/json:
              schema: { $ref: "#/components/schemas/Message" }
        "401": { description: Unauthorized, content: { application/json: { schema: { $ref: "#/components/schemas/Error" } } } }
        "403": { description: Insufficient scope, content: { application/json: { schema: { $ref: "#/components/schemas/Error" } } } }
        "422": { description: Unprocessable, content: { application/json: { schema: { $ref: "#/components/schemas/Error" } } } }
        "429": { description: Rate limited, content: { application/json: { schema: { $ref: "#/components/schemas/Error" } } } }
  /webhook_deliveries/{id}/replay:
    post:
      operationId: replayWebhookDelivery
      x-required-scopes: [webhooks:write]
      parameters:
        - { name: id, in: path, required: true, schema: { type: string, format: uuid } }
      responses:
        "202": { description: Replay scheduled (new delivery id, same event id) }
webhooks:
  order.cod_confirmed:
    post:
      summary: COD order confirmed by the shopper
      parameters:
        - { name: Platform-Signature, in: header, required: true, schema: { type: string } }
        - { name: Platform-Webhook-Timestamp, in: header, required: true, schema: { type: integer } }
      requestBody:
        content:
          application/json:
            schema: { $ref: "#/components/schemas/WebhookEnvelope" }
      responses:
        "200": { description: Any 2xx within 10 s acknowledges the delivery }
```

---

## 9. Open issues

| # | Issue |
|---|---|
| W1 | Final API domain/brand (doc 00 §8 — product name open); header prefix `Platform-` is a placeholder. |
| W2 | Rate-limit and auto-pause thresholds are HYPOTHESIS; tune after beta. |
| W3 | Verify all Meta, Shopify, SES/Resend and Razorpay webhook header names, timeouts and retry windows [EXT-VERIFY]. |
| W4 | `orders:write` scope (manual COD confirm, tag orders via API) deferred to P2; dashboard covers it in P1. |
| W5 | MCP server (P2, doc 00 §4) should reuse these scopes and add a dry-run mode for send tools (Retner pattern [DIGEST §2][CONFIRMED]). |
