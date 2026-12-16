# 00 — Assumptions and Decisions (shared by every expert team)

Status: planning baseline, 15 Dec 2026. Nothing here is built yet. Every team must follow this file; if a team disagrees, it writes the disagreement in its own doc under "Challenges to doc 00" and does NOT silently diverge.

## 1. What we are building
A multi-channel customer-engagement and marketing-automation SaaS for Indian D2C brands (Shopify first, WooCommerce later), in the category of GoKwik KwikEngage, Retner, Interakt, Wati, AiSensy, BiteSpeed, LimeChat, Bik, Gallabox, Zoko, DoubleTick, Spur and QuickReply.
Working name: **PLATFORM** (placeholder). Do not use "Kwik", "GoKwik" or any competitor brand in names, copy or UI.

## 2. Stack (default, owner may change)
| Layer | Choice |
|---|---|
| App | Next.js (App Router, TypeScript), deployed on Vercel |
| DB / storage | Supabase Postgres 16 (+ Storage), Row Level Security on every tenant table |
| Auth | Better Auth (email + Google; org/workspace plugin) |
| Background jobs / journeys | Trigger.dev (durable runs, delays, retries) |
| Cache / rate limit | Upstash Redis |
| UI | Tailwind, shadcn/ui, TanStack Table/Query, React Flow (journey canvas), next-intl |
| Secrets for provider tokens | Envelope encryption: AWS KMS (ap-south-1) per-workspace data key, AES-256-GCM |
| Email | Amazon SES (ap-south-1) or Resend behind an adapter |
| SMS | DLT-registered Indian aggregator behind an adapter (merchant's own DLT entity/headers) |
| Analytics store | Postgres first; ClickHouse only after ~1k merchants |

## 3. Channel routes
- **WhatsApp:** direct Meta Cloud API as Tech Provider (Embedded Signup), behind a `WhatsAppProvider` adapter so a BSP (e.g. Gupshup/360dialog) can be swapped in.
- **Billing mode field:** `whatsapp_billing_mode` = `merchant_direct_meta` (Meta bills merchant directly — default at launch) or `platform_wallet` (only possible via BSP / Solution Partner route).
- Prior session verified against Meta docs that Tech Providers have no credit line and Meta bills the merchant directly → **do NOT publish "0% markup on Meta rates"** until we run the BSP/Solution-Partner route. Say "you pay Meta directly, we add nothing" instead.
- Shopify App Store listed apps must use Shopify Billing (verified in prior session against Shopify requirements) → two billing channels: `direct` (Razorpay, INR) and `shopify` (Shopify Billing API, USD).

## 4. Phase scope (resolves D7)
**P1 (launch, 12–14 weeks with ~6 builders; see doc 16):**
auth + workspaces + RBAC (all plans), Shopify connect (orders, checkouts, customers, products, fulfilments), contacts + consent ledger, WhatsApp templates (create/submit/sync), broadcast campaigns, segments (incl. RFM), visual journey builder, **prebuilt journeys: abandoned cart 1/2/3 (default first delay 30 min), COD confirmation, COD-to-prepaid nudge, welcome, browse abandonment, order status/shipping**, **minimal inbound processing** (button replies, quick replies, STOP/opt-out keywords — no shared inbox UI), email channel, attribution analytics (last-click within window), public REST API + API keys with scopes, **outbound webhooks with retries, exponential backoff, dead-letter queue and replay**, billing (plans + wallet), 14-day self-serve trial, public INR pricing page, admin console, audit logs.
**P2:** shared inbox, SMS (DLT), AI copy/template assistant, AI support bot, inbox copilot, MCP server, pop-ups/lead capture, WooCommerce, A/B tests, agency workspaces.
**P3:** RCS, Instagram DM, web push, AI voice (adapter), catalog + in-chat payments, BSP platform_wallet.

## 5. Commercial hypotheses (label as HYPOTHESIS everywhere)
- Plans: Starter ₹2,499/mo, Growth ₹5,999/mo, Scale ₹14,999/mo, Enterprise custom. Plans differ by **volume (contacts, monthly messages handled (MMH), seats)**, not by locking API/webhooks/RBAC (Zoko-style model).
- 14-day trial, no card. Wallet minimum recharge ₹1,000 (only for channels we bill).
- Meta India marketing rate planning figure: ₹0.8631/msg (from Retner's list; Gallabox docs show ₹0.9926 — run sensitivity on both). Utility ~₹0.145 (AiSensy published). UNVERIFIED — check Meta rate card before publishing.
- AI support: ₹5 per resolved chat is a planning figure only; pilot before publishing.
- Gateway fee assumption on wallet top-ups: 2% (unverified) → steer to UPI/bank transfer.

## 6. Resolved cross-doc conflicts (from prior session — binding)
1. **Consent purposes = three:** `marketing`, `transactional` (order/COD/shipping utility messages), `service` (customer-initiated conversation replies). Stored per contact × channel × purpose with notice_version, source, actor, captured_at, withdrawn_at. Transactional consent can be derived from an order placed with a phone number + checkout notice (counsel to confirm — mark OPEN).
2. **Erasure / pseudonymisation hashing:** HMAC-SHA256 with a per-workspace key derived from KMS (not plain SHA-256 + salt).
3. **Support SLA:** single table owned by doc 13 — Starter: 1 business day first response (email); Growth: 8 business hours (email+chat); Scale: 4 business hours + named CSM; Enterprise: 1h Sev1 24×7 (requires ≥4-person on-call roster before selling). Other docs reference doc 13, never restate different numbers.
4. **Charges table name:** canonical table is `message_charges` (per-message cost lines) plus `wallet_ledger` (money movements). Docs must use these names exactly.
5. **Webhook ingress:** separate Vercel project `ingress` with its own DB role `app_ingress` (insert into `inbound_events` only).
6. **Tenant isolation rules (D8):** (1) every tenant table has `workspace_id NOT NULL`; (2) child tables carry `workspace_id` too (incl. `journey_versions`, `segment_members`); (3) cross-table FKs are composite `(workspace_id, id)` so cross-tenant references are impossible; (4) RLS enabled + forced on every tenant table; (5) `audit_logs` append-only (no UPDATE/DELETE grants, trigger blocks changes); (6) `api_keys` have `scopes text[]`, store only hash + prefix.
7. **Meta INR billing deadline (31 Dec 2026)** was relayed from a third-party source — UNVERIFIED, flagged URGENT for owner to confirm with Meta.

## 7. Evidence rules for all docs
- Competitor facts only from `research/research-digest.md`, tagged [CONFIRMED], [VENDOR-CLAIM], [THIRD-PARTY] or [INFERRED]. Never invent a competitor fact.
- External rules (Meta, Shopify, TRAI/DLT, DPDP Act 2023, CERT-In) not in the digest get tag [EXT-VERIFY].
- Estimates are labelled ESTIMATE; prices HYPOTHESIS.
- Nothing is described as built. Use "will", "planned".
- Write in clear English (owner reads Hinglish-English; keep sentences plain).

## 9. Canonical table names (Architecture owns the SQL; everyone uses these exact names)
Identity/tenancy: `workspaces`, `workspace_members`, `invitations`, `roles` (enum-backed), `audit_logs`, `admin_users`, `feature_flags`.
Commerce: `stores` (Shopify/Woo connection), `products`, `orders`, `order_items`, `checkouts`, `fulfillments`, `inbound_events` (raw webhook payloads).
Audience: `contacts`, `contact_identities` (phone/email/shopify id), `consents` (current state), `consent_events` (append-only history), `suppression_list`, `segments`, `segment_members`, `erasure_requests`.
Messaging: `channel_accounts` (WABA/phone, email domain, SMS sender), `provider_credentials` (encrypted), `templates`, `template_versions`, `messages`, `message_events` (sent/delivered/read/failed/clicked), `message_charges`, `inbound_messages`.
Automation: `campaigns`, `campaign_runs`, `journeys`, `journey_versions`, `journey_enrollments`, `journey_step_runs`, `playbooks` (prebuilt journey definitions, global).
Analytics: `attribution_touches`, `conversions`, `daily_metrics` (rollup).
Developer: `api_keys`, `webhook_endpoints`, `webhook_deliveries`, `webhook_dead_letters`.
Billing: `plans` (global), `subscriptions`, `invoices`, `wallets`, `wallet_ledger`, `usage_counters`, `payment_transactions`.
AI (P2, reserve names only): `ai_conversations`, `ai_actions`, `ai_policies`.
If a team needs a new table, it adds it in its doc under "New tables requested" with columns; Architecture/integrator will merge.

## 8. Open owner decisions (tracked in doc 17)
Final product name; team size & budget; legal entity contracting with Meta/Shopify/Razorpay (owner's agency is a sole proprietorship — flagged); direct Tech Provider vs BSP; whether WhatsApp spend runs through a wallet; AI drafting in P1 or P2; AI approval limits (default ₹500 cap, no auto refunds); DPDP counsel engagement; telecom/DND counsel before P3 voice.
