# 02 — Product Requirements Document v2 (PRD v2)

**Owner team:** Product (Product Manager lead; Business Analyst; Product Strategist)
**Status:** Planning draft, 15 Dec 2026. Nothing is built. All requirements describe planned behaviour ("will").
**Binding inputs:** doc 00 (decisions, phase scope §4, canonical tables §9), research digest (competitor facts), doc 01 (strategy).
**Companion docs:** doc 03 (P1 feature specs with acceptance criteria), doc 04–06 (architecture, DB, API — Architecture team), doc 07 (channels and compliance), doc 08 (journey engine), doc 10 (security/privacy), doc 13 (billing, SLA owner), doc 14 (analytics/attribution).

## 0. How to read this PRD

| Convention | Meaning |
|---|---|
| `FR-<MODULE>-NNN` | Functional requirement ID. Stable; never reused. |
| `NFR-<AREA>-NNN` | Non-functional requirement ID |
| `CR-NNN` | Compliance requirement ID |
| Phase tag **P1 / P2 / P3** | Strictly per doc 00 §4. Where a requirement is a sub-part of a doc 00 P1 item, it is tagged P1 and the parent item is named. |
| Priority **Must / Should / Could** | Within the phase. "Must" = launch blocker for that phase. |
| HYPOTHESIS / ESTIMATE / [EXT-VERIFY] | As defined in doc 00 §7 |
| Table names | Only canonical names from doc 00 §9, in `code` font. New tables are listed in §12. |

---

## 1. Product scope summary

PLATFORM is a multi-tenant SaaS. A **workspace** represents one merchant brand. A workspace connects one Shopify store (P1; WooCommerce P2), one or more channel accounts (WhatsApp Business phone number via Meta Cloud API as Tech Provider; email sending domain), and runs campaigns and journeys to contacts synced from the store.

### 1.1 P1 scope (verbatim structure from doc 00 §4)

| # | Doc 00 P1 item | PRD module(s) |
|---|---|---|
| 1 | Auth + workspaces + RBAC (all plans) | AUTH, WS, RBAC |
| 2 | Shopify connect (orders, checkouts, customers, products, fulfilments) | SHOP |
| 3 | Contacts + consent ledger | CON, CNS, ERA, SUP |
| 4 | WhatsApp templates (create/submit/sync) | WA, TPL |
| 5 | Broadcast campaigns | CMP |
| 6 | Segments (incl. RFM) | SEG |
| 7 | Visual journey builder | JRN |
| 8 | Prebuilt journeys: abandoned cart 1/2/3 (default first delay 30 min), COD confirmation, COD-to-prepaid nudge, welcome, browse abandonment, order status/shipping | PBK |
| 9 | Minimal inbound processing (button replies, quick replies, STOP/opt-out keywords — no shared inbox UI) | INB |
| 10 | Email channel | EML |
| 11 | Attribution analytics (last-click within window) | ANL |
| 12 | Public REST API + API keys with scopes | API |
| 13 | Outbound webhooks with retries, exponential backoff, DLQ and replay | WHK |
| 14 | Billing (plans + wallet) | BILL |
| 15 | 14-day self-serve trial | BILL, WS |
| 16 | Public INR pricing page | BILL (marketing site) |
| 17 | Admin console | ADM |
| 18 | Audit logs | AUD |

### 1.2 P2 and P3 (doc 00 §4)

**P2:** shared inbox, SMS (DLT), AI copy/template assistant, AI support bot, inbox copilot, MCP server, pop-ups/lead capture, WooCommerce, A/B tests, agency workspaces.
**P3:** RCS, Instagram DM, web push, AI voice (adapter), catalog + in-chat payments, BSP `platform_wallet`.

---

## 2. Roles and permissions

### 2.1 Role definitions

Workspace roles are stored in `workspace_members.role` backed by the `roles` enum. A user may belong to many workspaces with a different role in each. Platform staff are separate identities in `admin_users`.

| Role | Purpose | Typical persona (doc 01 §4) | Seat counted? |
|---|---|---|---|
| `owner` | Legal/commercial owner of the workspace. Exactly one per workspace (transferable). Full control incl. deletion and ownership transfer. | Ritika (founder) | Yes |
| `admin` | Full operational control except ownership transfer, workspace deletion and owner removal. | Arjun (growth lead), agency lead | Yes |
| `marketer` | Builds and sends campaigns, journeys, segments, templates. No billing, no API keys, no member management. | Arjun's team, agency executive | Yes |
| `support_agent` | Views contacts and order-linked message timelines, manages COD statuses, handles opt-out and erasure intake. No sending of marketing. | Neha (CX/ops) | Yes |
| `analyst` | Read-only access to reports, campaigns, journeys, segments; exports aggregates. No PII export by default. | Sameer | Yes |
| `developer` | Manages API keys and webhook endpoints, views delivery logs and DLQ, replays. Reads (not edits) journeys. No sending. **New in v2.** | Vikram | Yes |
| `billing` | Manages plan, payment methods, invoices, wallet top-ups. No contact data access. | Pooja | **No** (HYPOTHESIS: billing seats free, to reduce friction) |
| Platform super-admin | Internal staff via `admin_users`; separate login; MFA required; all actions audited; impersonation only with workspace-visible audit entry. | Internal | n/a |

### 2.2 Permission matrix (workspace roles)

Legend: **F** = full (create/read/update/delete), **E** = edit/run, **R** = read, **R\*** = read without PII (masked phone/email), **–** = no access, **O** = owner-only action.

| Capability / resource | owner | admin | marketer | support_agent | analyst | developer | billing |
|---|---|---|---|---|---|---|---|
| Workspace settings (name, timezone, locale, brand) | F | F | R | R | R | R | R |
| Delete workspace | O | – | – | – | – | – | – |
| Transfer ownership | O | – | – | – | – | – | – |
| Invite / remove members, change roles | F | F (not owner) | – | – | – | – | – |
| Store connection (`stores`) connect/disconnect/resync | F | F | R | R | R | R | – |
| Channel accounts (`channel_accounts`): connect WABA, email domain | F | F | R | – | – | R | – |
| Provider credentials (`provider_credentials`) | E (via connect flows only; never displayed) | E | – | – | – | – | – |
| Contacts (`contacts`, `contact_identities`) view | F | F | R | R | R\* | R\* | – |
| Contacts import (CSV) | F | F | E | – | – | – | – |
| Contacts export (PII) | F | F | – (Should: allow with admin toggle) | – | – | – | – |
| Consent (`consents`, `consent_events`) view | R | R | R | R | R\* | – | – |
| Consent manual change (opt-out on request) | E | E | – | E (opt-out only) | – | – | – |
| Consent manual opt-in (with evidence) | E | E | – | – | – | – | – |
| Suppression list (`suppression_list`) | F | F | R | E (add only) | R\* | – | – |
| Erasure requests (`erasure_requests`) create | E | E | – | E | – | – | – |
| Erasure requests approve/execute | O | E | – | – | – | – | – |
| Segments (`segments`) | F | F | F | R | R | R | – |
| Templates (`templates`, `template_versions`) create/submit | F | F | F | R | R | R | – |
| Campaigns (`campaigns`) create/edit | F | F | F | – | R | R | – |
| Campaigns send/schedule | F | F | E | – | – | – | – |
| Journeys (`journeys`, `journey_versions`) create/edit | F | F | F | R | R | R | – |
| Journeys publish/pause | F | F | E | – | – | – | – |
| Playbooks install | F | F | E | – | – | – | – |
| COD order status view / resend confirmation | F | F | E | E | R | – | – |
| Contact message timeline (incl. inbound) | R | R | R | R | – | – | – |
| Analytics dashboards | R | R | R | R (ops views) | R | R | R (spend views only) |
| Analytics export (aggregates) | E | E | E | – | E | E | – |
| API keys (`api_keys`) | F | F | – | – | – | F | – |
| Webhook endpoints (`webhook_endpoints`) | F | F | – | – | – | F | – |
| Webhook deliveries/DLQ view + replay | F | F | – | – | – | F | – |
| Plan & subscription (`subscriptions`) | F | R | – | – | – | – | F |
| Invoices (`invoices`) | R | R | – | – | – | – | R |
| Wallet top-up (`wallets`, `wallet_ledger`, `payment_transactions`) | F | R | – | – | – | – | F |
| Message charges (`message_charges`) view | R | R | R (aggregate) | – | R (aggregate) | – | R |
| Audit logs (`audit_logs`) view | R | R | – | – | – | R (developer events only) | – |
| Support tickets to PLATFORM | E | E | E | E | E | E | E |

### 2.3 Platform super-admin permissions

| Capability | Super-admin (support tier) | Super-admin (ops tier) | Super-admin (owner tier) |
|---|---|---|---|
| Search workspaces, view health | Yes | Yes | Yes |
| View contact PII | No (masked) | With ticket reference + reason, time-boxed | Same as ops |
| Impersonate workspace user | No | Yes, with reason; banner shown to merchant; audit entry visible to workspace owner | Yes |
| Extend trial, apply credits | No | Yes | Yes |
| Toggle `feature_flags` per workspace | No | Yes | Yes |
| Suspend workspace (abuse) | No | Yes (two-person rule: Should) | Yes |
| Manage `plans` (global) | No | No | Yes |
| Manage `playbooks` (global definitions) | No | Yes | Yes |
| Manage `partners` (new table, doc 01 §17) | No | Yes | Yes |

### 2.4 RBAC requirements

| ID | Requirement | Phase | Priority |
|---|---|---|---|
| FR-RBAC-001 | The system will enforce the permission matrix (§2.2) on every UI action and every API call, server-side. UI hiding is cosmetic only. | P1 | Must |
| FR-RBAC-002 | All roles will be available on all plans (doc 00 §5: no RBAC gating). | P1 | Must |
| FR-RBAC-003 | Exactly one `owner` per workspace at all times; ownership transfer requires current owner re-authentication and new owner acceptance. | P1 | Must |
| FR-RBAC-004 | Role changes will be written to `audit_logs` with actor, before, after. | P1 | Must |
| FR-RBAC-005 | Masked PII (R\*) will show last 4 digits of phone and first character + domain of email. | P1 | Must |
| FR-RBAC-006 | Removing a member will revoke their sessions in that workspace within 60 seconds. | P1 | Must |
| FR-RBAC-007 | API keys carry their own `scopes text[]` (doc 00 §6.6) independent of the creating user's role; a key cannot be granted scopes the creator does not hold. | P1 | Must |
| FR-RBAC-008 | Custom roles (merchant-defined permission sets). | P2+ (not in doc 00; candidate) | Could |
| FR-RBAC-009 | Partner seats: agency staff flagged as partner seats (billing treatment per doc 13). | P1 (part of "workspaces") | Should |

---

## 3. Functional requirements by module

### 3.1 AUTH — Authentication and sessions

| ID | Requirement | Phase | Priority |
|---|---|---|---|
| FR-AUTH-001 | Users will sign up and sign in with email + password and with Google (Better Auth, doc 00 §2). | P1 | Must |
| FR-AUTH-002 | Email verification is required before a user can send any message or create an API key. | P1 | Must |
| FR-AUTH-003 | Password policy: min 10 chars, checked against a breached-password list [EXT-VERIFY: chosen list/service]; no composition rules beyond that. | P1 | Must |
| FR-AUTH-004 | Optional TOTP MFA for all users; owners and admins will be prompted to enable it; workspace setting "Require MFA for all members". | P1 | Should |
| FR-AUTH-005 | Sessions expire after 30 days of inactivity (HYPOTHESIS); sensitive actions (ownership transfer, API key creation, erasure execution, provider disconnect) require re-authentication within the last 10 minutes. | P1 | Must |
| FR-AUTH-006 | Password reset via email link valid for 30 minutes, single use. | P1 | Must |
| FR-AUTH-007 | Login rate limiting per IP and per account (Upstash Redis); lockout with email notice after repeated failures. | P1 | Must |
| FR-AUTH-008 | Shopify App Store install will create or link a user via Shopify OAuth session and land them in onboarding. | P1 | Must |
| FR-AUTH-009 | A user can belong to multiple workspaces and switch between them without re-login. | P1 | Must |
| FR-AUTH-010 | Super-admin login is separate (`admin_users`), MFA mandatory, IP allow-list Should. | P1 | Must |
| FR-AUTH-011 | SSO (SAML/OIDC) for Enterprise. | Not in doc 00 phases — candidate P2/P3 | Could |

### 3.2 WS — Workspaces, invitations, onboarding, trial

| ID | Requirement | Phase | Priority |
|---|---|---|---|
| FR-WS-001 | Creating a workspace will set the creator as `owner`, start a 14-day trial (no card), and create default settings (timezone Asia/Kolkata, currency INR, locale en-IN). | P1 | Must |
| FR-WS-002 | Invitations (`invitations`) by email with role; expire in 7 days; resend and revoke supported. | P1 | Must |
| FR-WS-003 | Onboarding wizard steps: (1) connect Shopify, (2) connect WhatsApp via Embedded Signup, (3) set up email sending domain, (4) consent defaults and notice text, (5) install recommended playbooks, (6) invite team. Steps 3 and 6 skippable. | P1 | Must |
| FR-WS-004 | The wizard will track and display two milestones: **M1 "armed"** (≥1 journey active, awaiting template approval or ready) and **M2 "first message delivered"** ([DIGEST §17]). | P1 | Must |
| FR-WS-005 | Wizard progress persists; a user can leave and resume at the same step. | P1 | Must |
| FR-WS-006 | Trial state: days remaining shown in header; emails at day 7, 11, 13, 14 (HYPOTHESIS cadence). | P1 | Must |
| FR-WS-007 | On trial expiry without a plan, the workspace enters **read-only paused** state: journeys and campaigns stop sending; data kept 30 days (HYPOTHESIS) before deletion warning. | P1 | Must |
| FR-WS-008 | Trial send caps (HYPOTHESIS: 1,000 marketing messages total) to limit abuse; transactional (COD, order status) not capped but rate-limited. | P1 | Must |
| FR-WS-009 | Workspace deletion by owner: 7-day grace, then hard delete of tenant data per retention rules (doc 10), with audit and confirmation email. | P1 | Must |
| FR-WS-010 | Workspace-level settings: quiet hours (default 21:00–09:00 IST for marketing, HYPOTHESIS; [EXT-VERIFY] any regulatory time windows), frequency cap (default max 2 marketing messages per contact per 24 h, HYPOTHESIS), brand name, support contact shown in templates. | P1 | Must |
| FR-WS-011 | Agency workspaces (one agency login managing many client workspaces with consolidated view). | P2 | — |
| FR-WS-012 | Workspace records `acquisition_channel` and optional partner code (doc 01 §17). | P1 | Should |

### 3.3 SHOP — Shopify connection and data sync

| ID | Requirement | Phase | Priority |
|---|---|---|---|
| FR-SHOP-001 | Connect a Shopify store via OAuth with the minimum scopes needed for orders, checkouts, customers, products, fulfilments [EXT-VERIFY: exact Shopify scope names and protected customer data approval levels]. Store record in `stores`. | P1 | Must |
| FR-SHOP-002 | One store per workspace in P1. | P1 | Must |
| FR-SHOP-003 | Initial backfill: customers, products, orders and fulfilments from the last 365 days (HYPOTHESIS), with progress bar; journeys can be armed before backfill finishes. | P1 | Must |
| FR-SHOP-004 | Subscribe to Shopify webhooks for orders (create/updated/paid/cancelled/fulfilled), checkouts (create/update), customers (create/update), products (create/update/delete), fulfilments (create/update) and app/uninstalled [EXT-VERIFY: topic names]. | P1 | Must |
| FR-SHOP-005 | All Shopify webhooks land on the separate `ingress` project, are HMAC-verified, and are inserted into `inbound_events` by DB role `app_ingress` (insert only), then processed asynchronously (doc 00 §6.5). | P1 | Must |
| FR-SHOP-006 | Ingress will acknowledge within Shopify's required window [EXT-VERIFY: Shopify timeout, commonly cited as 5 s] — target p99 < 500 ms. | P1 | Must |
| FR-SHOP-007 | Idempotent processing keyed on Shopify webhook ID + topic; duplicates ignored. | P1 | Must |
| FR-SHOP-008 | Reconciliation job every 15 minutes (HYPOTHESIS) polls recent checkouts and orders to catch missed webhooks; mismatches logged. | P1 | Must |
| FR-SHOP-009 | Map Shopify entities to `products`, `orders`, `order_items`, `checkouts`, `fulfillments`, `contacts`, `contact_identities`. | P1 | Must |
| FR-SHOP-010 | Detect COD orders by payment gateway name with a merchant-editable mapping list (defaults: "Cash on Delivery (COD)", common COD app gateway names) [EXT-VERIFY]. | P1 | Must |
| FR-SHOP-011 | Order actions on behalf of merchant (only when merchant enables): add order tags (`cod-confirmed`, `cod-cancel-requested`, `cod-unconfirmed`, `cod-address-change`), add order note, cancel order (only for COD auto-cancel when enabled). | P1 | Must |
| FR-SHOP-012 | Uninstall handling: on app/uninstalled, stop all sends for that workspace within 60 s, mark store disconnected, notify owner. | P1 | Must |
| FR-SHOP-013 | Shopify mandatory privacy webhooks (customer data request, customer redact, shop redact) [EXT-VERIFY] create `erasure_requests` or data-export tasks. | P1 | Must |
| FR-SHOP-014 | Storefront tracking for browse abandonment via Shopify-approved mechanism (Web Pixel / app embed) [EXT-VERIFY]; see spike S-3 (doc 03). | P1 | Must (with fallback) |
| FR-SHOP-015 | Sync status panel: last webhook received, last reconciliation, error counts, "Resync" button. | P1 | Must |
| FR-SHOP-016 | WooCommerce connection. | P2 | — |
| FR-SHOP-017 | Catalog sync to Meta / in-chat payments. | P3 | — |

### 3.4 CON — Contacts and identities

| ID | Requirement | Phase | Priority |
|---|---|---|---|
| FR-CON-001 | A contact is a person within one workspace. Identities (phone E.164, email lowercased, Shopify customer ID) are stored in `contact_identities`; one identity value is unique per workspace per type. | P1 | Must |
| FR-CON-002 | Merge rules: Shopify customer ID match > phone match > email match. Conflicts produce a merge log; no cross-workspace merging ever. | P1 | Must |
| FR-CON-003 | Phone normalisation to E.164 with default country +91; invalid numbers flagged and excluded from WhatsApp sends. | P1 | Must |
| FR-CON-004 | Contact profile shows: identities, consents per channel × purpose, segments, journey enrollments, message timeline (outbound + inbound), orders summary, COD history attributes. | P1 | Must |
| FR-CON-005 | CSV import with column mapping, consent source declaration (mandatory field "how did you collect consent?"), dry-run preview, max 1,00,000 rows per file (HYPOTHESIS). | P1 | Must |
| FR-CON-006 | Imported contacts without declared marketing consent are imported with consent state `unknown` and are not sendable for marketing. | P1 | Must |
| FR-CON-007 | Custom attributes (string, number, boolean, date) up to 50 per workspace (HYPOTHESIS). | P1 | Should |
| FR-CON-008 | Contact search by phone, email, name, Shopify customer ID; p95 < 500 ms for 2 lakh contacts. | P1 | Must |
| FR-CON-009 | COD history attributes (counts per doc 01 §9.2) computed per contact and available in segments/journey conditions. | P1 (part of segments + COD journeys) | Should |
| FR-CON-010 | COD risk band with reasons. | P2 (see doc 01 §15 C-4) | — |
| FR-CON-011 | Contacts count against plan limit; at 90% and 100% owner/billing notified; over limit, new contacts still sync but are not sendable for marketing until upgrade (HYPOTHESIS). | P1 | Must |

### 3.5 CNS — Consent ledger

| ID | Requirement | Phase | Priority |
|---|---|---|---|
| FR-CNS-001 | Consent will be stored per contact × channel (`whatsapp`, `email`, later `sms`) × purpose (`marketing`, `transactional`, `service`) — three purposes per doc 00 §6.1. | P1 | Must |
| FR-CNS-002 | Current state in `consents`; every change appended to `consent_events` (append-only) with `notice_version`, `source`, `actor`, `captured_at`, `withdrawn_at`. | P1 | Must |
| FR-CNS-003 | Consent states: `granted`, `withdrawn`, `unknown`. Only `granted` permits sending for that purpose. | P1 | Must |
| FR-CNS-004 | Sources: `shopify_checkout_marketing_optin`, `shopify_customer_accepts_marketing`, `order_placed_with_phone` (transactional, OPEN), `csv_import_declared`, `api`, `inbound_opt_in_keyword`, `customer_initiated_message` (service), `manual_by_member`. | P1 | Must |
| FR-CNS-005 | **Transactional consent derivation:** an order placed with a phone number and a checkout notice whose `notice_version` is recorded will create `transactional` consent for WhatsApp (and email if present). Status **OPEN — counsel to confirm** (doc 00 §6.1). Feature flag `derive_transactional_consent` default ON in beta pending counsel; can be switched OFF platform-wide. | P1 | Must |
| FR-CNS-006 | **Service purpose:** a customer-initiated inbound message creates `service` consent valid for replies within the provider's customer-service window [EXT-VERIFY: Meta 24-hour window rules]. In P1, service replies are only automated acknowledgements (no inbox). | P1 | Must |
| FR-CNS-007 | Opt-out keywords (STOP, UNSUBSCRIBE, STOP ALL, and Hindi equivalents e.g. "BAND KARO" — list editable, HYPOTHESIS) will withdraw **marketing** consent for that channel immediately. "STOP ALL" withdraws marketing and transactional (with confirmation message). | P1 | Must |
| FR-CNS-008 | Email unsubscribe link in every marketing email (one-click List-Unsubscribe header [EXT-VERIFY: Gmail/Yahoo bulk sender requirements]) withdraws email marketing consent. | P1 | Must |
| FR-CNS-009 | Send-time consent check: every message send re-checks consent and suppression at the moment of send, not only at enrollment. | P1 | Must |
| FR-CNS-010 | Merchant-configurable notice texts with versioning; each version stored; changes create a new `notice_version`. | P1 | Must |
| FR-CNS-011 | Consent export per contact (for data-principal requests) as JSON/CSV. | P1 | Must |
| FR-CNS-012 | Opt-in capture via pop-ups/lead forms. | P2 | — |

### 3.6 SUP — Suppression

| ID | Requirement | Phase | Priority |
|---|---|---|---|
| FR-SUP-001 | `suppression_list` holds identity values (hashed where erasure applies) that must never be messaged on a channel, regardless of consent. Reasons: `hard_bounce`, `complaint`, `erasure`, `manual`, `invalid_number`, `provider_block`. | P1 | Must |
| FR-SUP-002 | Email hard bounces and complaints auto-add to suppression. | P1 | Must |
| FR-SUP-003 | WhatsApp provider errors indicating the user blocked the business or number not on WhatsApp [EXT-VERIFY: error codes] auto-add with reason. | P1 | Must |
| FR-SUP-004 | Suppression entries from erasure store only HMAC-SHA256 of the identity using the per-workspace KMS-derived key (doc 00 §6.2). | P1 | Must |

### 3.7 ERA — Erasure and data-principal requests

| ID | Requirement | Phase | Priority |
|---|---|---|---|
| FR-ERA-001 | Erasure requests (`erasure_requests`) can be created by owner/admin/support_agent in UI, by API (scope `erasure:write`), by Shopify privacy webhook, or by inbound keyword (Could). | P1 | Must |
| FR-ERA-002 | States: `received` → `verified` → `approved` → `executing` → `completed` / `rejected`. Owner or admin approves (auto-approve for Shopify customer redact). | P1 | Must |
| FR-ERA-003 | Execution pseudonymises PII in `contacts`, `contact_identities`, `messages` (body PII fields), `inbound_messages`, `journey_enrollments` context, `orders` customer fields as allowed: identities replaced with HMAC-SHA256 (per-workspace KMS-derived key, doc 00 §6.2); free text bodies deleted; aggregates retained. | P1 | Must |
| FR-ERA-004 | Erased identity's HMAC is added to `suppression_list` so re-import cannot message it unless a fresh consent is captured with new evidence. | P1 | Must |
| FR-ERA-005 | Target completion: within 7 days of verification (HYPOTHESIS; [EXT-VERIFY: DPDP Rules timelines]); Shopify redact within its required window [EXT-VERIFY]. | P1 | Must |
| FR-ERA-006 | Erasure execution writes `audit_logs` entry without PII; certificate of completion downloadable. | P1 | Must |
| FR-ERA-007 | Erasure propagates to outbound webhook subscribers via `contact.erased` event so merchant systems can comply. | P1 | Should |
| FR-ERA-008 | Data access request: export of contact's data (profile, consents, messages metadata) within 7 days (HYPOTHESIS). | P1 | Must |

### 3.8 WA — WhatsApp channel

| ID | Requirement | Phase | Priority |
|---|---|---|---|
| FR-WA-001 | Connect a WhatsApp Business Account and phone number via Meta Embedded Signup with PLATFORM as Tech Provider (doc 00 §3) [EXT-VERIFY: current Embedded Signup flow]. | P1 | Must |
| FR-WA-002 | All WhatsApp calls go through the `WhatsAppProvider` adapter so a BSP can be swapped in. | P1 | Must |
| FR-WA-003 | Store `channel_accounts` row (WABA ID, phone number ID, display name, quality rating, messaging limit tier) and encrypted tokens in `provider_credentials` (envelope encryption, AWS KMS ap-south-1, AES-256-GCM). | P1 | Must |
| FR-WA-004 | `whatsapp_billing_mode` stored per channel account; P1 only `merchant_direct_meta`. UI copy: "You pay Meta directly for WhatsApp messages. We add nothing." Never "0% markup". | P1 | Must |
| FR-WA-005 | Show WABA health: quality rating, messaging limit, payment method status at Meta (if exposed via API [EXT-VERIFY]), phone number status. | P1 | Must |
| FR-WA-006 | Meta status webhooks (sent, delivered, read, failed) land via `ingress` into `inbound_events` and update `message_events`. | P1 | Must |
| FR-WA-007 | Per-number send throughput governed by Meta tier [EXT-VERIFY]; our sender will respect it with a token bucket per phone number. | P1 | Must |
| FR-WA-008 | Estimated cost line per message written to `message_charges` with `billing_mode = merchant_direct_meta`, rate source = planning rate (UNVERIFIED), labelled "estimate" in UI. | P1 | Must |
| FR-WA-009 | Multiple phone numbers per workspace. | P1 | Could (default 1, HYPOTHESIS limit by plan) |
| FR-WA-010 | BSP route with `platform_wallet` billing. | P3 | — |

### 3.9 TPL — WhatsApp templates

| ID | Requirement | Phase | Priority |
|---|---|---|---|
| FR-TPL-001 | Create templates with category (marketing, utility, authentication [EXT-VERIFY: categories]), language, header (text/image/document/video), body with variables, footer, buttons (quick reply, URL, phone) within Meta limits [EXT-VERIFY]. | P1 | Must |
| FR-TPL-002 | Each edit creates a `template_versions` row; submitted versions are immutable. | P1 | Must |
| FR-TPL-003 | Submit to Meta and sync status (pending, approved, rejected, paused, disabled) via webhook + periodic poll; rejection reason shown. | P1 | Must |
| FR-TPL-004 | Variable mapping UI: map `{{1}}` etc. to contact/order/checkout fields with fallback values; preview with real sample contact. | P1 | Must |
| FR-TPL-005 | Template library: prebuilt templates for each playbook in English and Hindi (HYPOTHESIS languages), submitted on playbook install. | P1 | Must |
| FR-TPL-006 | Import existing approved templates from the connected WABA. | P1 | Must |
| FR-TPL-007 | Category-change warning when Meta reclassifies a template [EXT-VERIFY]. | P1 | Should |
| FR-TPL-008 | AI copy/template assistant. | P2 | — |

### 3.10 EML — Email channel

| ID | Requirement | Phase | Priority |
|---|---|---|---|
| FR-EML-001 | Email sending via provider adapter (Amazon SES ap-south-1 or Resend, doc 00 §2). | P1 | Must |
| FR-EML-002 | Domain verification wizard: SPF, DKIM, DMARC records shown with copy buttons; live check; status in `channel_accounts`. | P1 | Must |
| FR-EML-003 | Until domain verified, workspace may send only from a shared PLATFORM subdomain with strict limits (HYPOTHESIS 200/day) — trial only. | P1 | Should |
| FR-EML-004 | Email editor: block-based (text, image, button, product block from `products`, divider, footer) + raw HTML mode for admins; mobile preview; test send. | P1 | Must |
| FR-EML-005 | Mandatory footer with physical address [EXT-VERIFY] and unsubscribe link for marketing emails; transactional emails omit marketing unsubscribe but include preference link. | P1 | Must |
| FR-EML-006 | Bounce/complaint/open/click events processed into `message_events`; click tracking via redirect domain for attribution. | P1 | Must |
| FR-EML-007 | Email cost lines into `message_charges` (billed by us beyond included volume → `wallet_ledger`). | P1 | Must |

### 3.11 INB — Minimal inbound processing (no shared inbox UI)

| ID | Requirement | Phase | Priority |
|---|---|---|---|
| FR-INB-001 | Inbound WhatsApp messages land via `ingress` → `inbound_events` → parsed into `inbound_messages` linked to contact. | P1 | Must |
| FR-INB-002 | Button replies and quick replies are matched to the originating message (`context` message ID) and journey step, and emitted as journey events (e.g. `cod.confirm`, `cod.cancel`, `cod.change_address`). | P1 | Must |
| FR-INB-003 | Opt-out keywords processed per FR-CNS-007; case-insensitive, trimmed, exact-match or configured fuzzy list; confirmation reply sent as service message. | P1 | Must |
| FR-INB-004 | Opt-in keywords (e.g. START) re-grant marketing consent only if the contact previously had granted it (resubscribe), recorded with source `inbound_opt_in_keyword`. | P1 | Should |
| FR-INB-005 | Free-text inbound messages are stored and shown read-only on the contact timeline; an optional auto-acknowledgement (service purpose) can be configured: "Thanks, our team will reach you at <support contact>". | P1 | Must |
| FR-INB-006 | Optional email/in-app notification to support agents for free-text replies received on COD or order-status threads (digest every 15 min, HYPOTHESIS). | P1 | Should |
| FR-INB-007 | No reply composer, no assignment, no conversation status — those are the shared inbox (P2). | P1 boundary | Must |
| FR-INB-008 | Inbound events also emitted on outbound webhooks (`message.inbound`) so merchants can route to their own helpdesk. | P1 | Must |
| FR-INB-009 | Shared inbox, assignment, canned replies. | P2 | — |
| FR-INB-010 | AI support bot, inbox copilot. | P2 | — |

### 3.12 SEG — Segments

| ID | Requirement | Phase | Priority |
|---|---|---|---|
| FR-SEG-001 | Rule-based segment builder: AND/OR groups over contact attributes, consent state, order facts (count, total spent, last order date, product/collection purchased, payment method), checkout facts, message engagement (delivered/read/clicked in last N days), COD history attributes, custom attributes. | P1 | Must |
| FR-SEG-002 | Segments are **dynamic** (re-evaluated) or **static** (snapshot). Membership stored in `segment_members` with `workspace_id`. | P1 | Must |
| FR-SEG-003 | Live count preview with breakdown by sendable on WhatsApp marketing / email marketing. | P1 | Must |
| FR-SEG-004 | Prebuilt **RFM** segments: compute Recency, Frequency, Monetary quintiles per workspace from `orders` (nightly); provide named cohorts (e.g. Champions, Loyal, Potential Loyalists, New, At Risk, Can't Lose, Hibernating, Lost — list HYPOTHESIS; Bik publishes 11 RFM segments [DIGEST §8][CONFIRMED]). | P1 | Must |
| FR-SEG-005 | Dynamic segment refresh: on relevant event (near-real-time for journey entry) and full refresh nightly; p95 refresh for 2 lakh contacts < 5 min (ESTIMATE). | P1 | Must |
| FR-SEG-006 | Segment export (PII) restricted to owner/admin; aggregate export for analyst. | P1 | Must |
| FR-SEG-007 | Segment usage view: which campaigns/journeys use it; prevent deletion while in use. | P1 | Should |

### 3.13 CMP — Broadcast campaigns

| ID | Requirement | Phase | Priority |
|---|---|---|---|
| FR-CMP-001 | Create a campaign: channel (WhatsApp or Email), audience (one or more segments, exclusions), template/content, schedule (now / later in workspace timezone), UTM/attribution settings. | P1 | Must |
| FR-CMP-002 | Pre-send summary: audience count, sendable count after consent/suppression/frequency/quiet-hours, estimated cost (Meta planning rate labelled estimate; email cost), and a **dry-run** API equivalent returning the same numbers. | P1 | Must |
| FR-CMP-003 | Sending creates a `campaign_runs` row and `messages` rows; throttled per channel account. | P1 | Must |
| FR-CMP-004 | Pause, resume and cancel a running campaign; cancelled messages not yet handed to provider are not sent. | P1 | Must |
| FR-CMP-005 | Quiet hours and frequency caps apply (workspace settings, FR-WS-010); campaign can override quiet hours only with admin confirmation. | P1 | Must |
| FR-CMP-006 | Campaign report: sent, delivered, read (WA), opened (email, flagged as unreliable due to privacy proxies [EXT-VERIFY]), clicked, failed (by reason), opt-outs, attributed orders and revenue, estimated cost. | P1 | Must |
| FR-CMP-007 | Duplicate campaign; save as draft; approval step optional ("marketer drafts, admin approves" workspace toggle). | P1 | Should |
| FR-CMP-008 | Large-send guard: sends > 10,000 recipients (HYPOTHESIS) require typed confirmation. | P1 | Must |
| FR-CMP-009 | A/B test variants. | P2 | — |
| FR-CMP-010 | SMS campaigns (DLT). | P2 | — |

### 3.14 JRN — Visual journey builder and engine

| ID | Requirement | Phase | Priority |
|---|---|---|---|
| FR-JRN-001 | React Flow canvas with node types: Trigger, Delay (duration / until time / until event with timeout), Condition (if/else on attributes, events, consent, channel availability), Split by reply (button reply outcomes + timeout), Send WhatsApp, Send Email, Update contact (attribute/tag), Update order (Shopify tag/note — guarded), Webhook call (outbound HTTP to merchant endpoint), Goal/Exit. | P1 | Must |
| FR-JRN-002 | Triggers: checkout abandoned (configurable after N min), order created, order paid, order fulfilled, fulfilment status updated, order cancelled, customer created, segment entered, product viewed (browse), API event (custom), date attribute (birthday — Should). | P1 | Must |
| FR-JRN-003 | Branching and webhook nodes available on all plans (doc 00 §5; contrast Interakt [DIGEST §3]). | P1 | Must |
| FR-JRN-004 | Versioning: edits create a draft `journey_versions` row; publishing makes it active; existing enrollments continue on their version unless "migrate" chosen (Could). | P1 | Must |
| FR-JRN-005 | Entry rules: re-entry policy (never / after N days / always), max one active enrollment per contact per journey (default), exit on goal (e.g. order placed). | P1 | Must |
| FR-JRN-006 | Multiple active journeys per trigger allowed, with priority and mutual-exclusion groups (contrast Interakt one ongoing campaign per event [DIGEST §3]). | P1 | Must |
| FR-JRN-007 | Durable execution via Trigger.dev: delays survive deploys; each step run recorded in `journey_step_runs`; retries for transient failures. | P1 | Must |
| FR-JRN-008 | Validation before publish: unreachable nodes, missing template approval (allowed: armed state), consent purpose mismatch (marketing template in transactional journey blocked), missing fallbacks. | P1 | Must |
| FR-JRN-009 | Channel fallback pattern: "Send WhatsApp; if not delivered in X or no WA consent → send Email". | P1 | Must |
| FR-JRN-010 | Journey analytics on canvas: enrollments, per-node counts, conversion, revenue. | P1 | Must |
| FR-JRN-011 | Pause journey: new enrollments stop; in-flight enrollments hold at next send step (configurable: hold or exit). | P1 | Must |
| FR-JRN-012 | Test mode: enroll a test contact and fast-forward delays. | P1 | Should |
| FR-JRN-013 | Mobile: canvas view and pause only (UX decision recorded in prior session). | P1 | Should |
| FR-JRN-014 | Journeys marked `purpose` = marketing or transactional; send nodes check matching consent purpose. | P1 | Must |
| FR-JRN-015 | SMS, RCS, IG DM, web push, voice nodes. | P2 (SMS) / P3 (others) | — |
| FR-JRN-016 | A/B split node. | P2 | — |

### 3.15 PBK — Prebuilt playbooks

Global definitions in `playbooks`; installing creates a workspace `journeys` + `journey_versions` row the merchant can edit. Detailed specs in doc 03 F-11A–F.

| ID | Requirement | Phase | Priority |
|---|---|---|---|
| FR-PBK-001 | **Abandoned cart 1/2/3:** trigger on checkout with contact phone/email and no order; reminders at defaults 30 min / 24 h / 72 h (defaults, editable); exits on order; WhatsApp with email fallback; optional discount code on reminder 3 (merchant-provided). | P1 | Must |
| FR-PBK-002 | **COD confirmation:** on COD order, send utility template with buttons Confirm / Cancel / Change address; on Confirm → tag order `cod-confirmed`; on Cancel → tag `cod-cancel-requested` (auto-cancel in Shopify only if merchant enabled; default OFF); on Change address → tag + notify support + acknowledgement; timeout (default 24 h, HYPOTHESIS) with one reminder at 4 h (HYPOTHESIS) → mark `cod-unconfirmed`; optional auto-cancel on timeout default OFF. | P1 | Must |
| FR-PBK-003 | **COD-to-prepaid nudge:** offer a payment link to convert a COD order to prepaid; optional merchant-set discount (flat ₹ or %), default no discount; on payment confirmation update order status/tag and send thanks. Payment link mechanism per spike S-5 (doc 03). | P1 | Must |
| FR-PBK-004 | **Welcome:** trigger on customer created with marketing consent; 1–3 messages over 7 days (defaults HYPOTHESIS: immediate, day 2, day 5). | P1 | Must |
| FR-PBK-005 | **Browse abandonment:** trigger on product viewed by an identified contact with no add-to-cart/checkout within 60 min (default HYPOTHESIS), max once per 7 days per contact. | P1 | Must |
| FR-PBK-006 | **Order status/shipping:** order confirmation, shipped (with tracking link), out-for-delivery/delivered where status available [EXT-VERIFY: Shopify shipment status availability], cancelled. Transactional purpose. | P1 | Must |
| FR-PBK-007 | Playbook install wizard: choose channels, review defaults, auto-submit templates, publish → M1 armed. | P1 | Must |
| FR-PBK-008 | Playbook updates by platform (new global version) are offered to merchants, never auto-applied to their edited journeys. | P1 | Should |
| FR-PBK-009 | Additional playbooks (win-back, replenishment, review request, back-in-stock). Not listed in any doc 00 phase; merchants can build them with the P1 journey builder. Packaging as prebuilt playbooks needs an owner decision. | Unphased (owner decision) | — |

### 3.16 ANL — Attribution and analytics

| ID | Requirement | Phase | Priority |
|---|---|---|---|
| FR-ANL-001 | Attribution model: **last-click within window** (doc 00 §4). A touch is a tracked click on a PLATFORM message link (`attribution_touches`). An order (`conversions`) is attributed to the most recent touch by that contact within the window. | P1 | Must |
| FR-ANL-002 | Default windows (HYPOTHESIS; doc 14 owns final): WhatsApp click 3 days, email click 5 days; configurable per workspace 1–30 days. | P1 | Must |
| FR-ANL-003 | Identity for attribution: click link carries signed token → contact; order matched by contact identity (Shopify customer ID, phone, email); also by discount code issued by a journey (secondary rule; doc 14 to confirm precedence). | P1 | Must |
| FR-ANL-004 | COD orders: attributed revenue shown as "booked"; separate "realised" view excludes cancelled and (if tagged) RTO orders. | P1 | Must |
| FR-ANL-005 | Home dashboard: attributed revenue (journeys vs campaigns), messages delivered, CTR, orders, estimated Meta spend (estimate label), email spend, COD confirmation outcomes, COD-to-prepaid conversions, cart recovery rate. | P1 | Must |
| FR-ANL-006 | Report history: per plan (doc 01 §10.1 HYPOTHESIS: 13/13/25 months) — never limited to 31 days (contrast Interakt [DIGEST §3]). | P1 | Must |
| FR-ANL-007 | Rollups in `daily_metrics` (Postgres first; ClickHouse after ~1k merchants per doc 00 §2). Dashboard p95 < 2 s for 13 months of data. | P1 | Must |
| FR-ANL-008 | CSV export of aggregates; scheduled weekly email report to owner (Should). | P1 | Must / Should |
| FR-ANL-009 | Attribution disclaimer shown on reports: "Last-click attribution; does not prove causation." | P1 | Must |
| FR-ANL-010 | Holdout/incrementality measurement. | P2 (with A/B tests) | — |

### 3.17 API — Public REST API and API keys

| ID | Requirement | Phase | Priority |
|---|---|---|---|
| FR-API-001 | Versioned REST API (`/v1`) with JSON, documented with OpenAPI; public docs site (not robots-blocked; contrast [DIGEST §1]). | P1 | Must |
| FR-API-002 | API keys (`api_keys`) created by owner/admin/developer; shown once; only hash + prefix stored; scopes `text[]` (doc 00 §6.6). | P1 | Must |
| FR-API-003 | Scope set (initial): `contacts:read`, `contacts:write`, `consents:read`, `consents:write`, `segments:read`, `campaigns:read`, `campaigns:write`, `campaigns:send`, `journeys:read`, `events:write` (custom trigger events), `messages:read`, `messages:send` (transactional template send), `templates:read`, `analytics:read`, `webhooks:manage`, `erasure:write`. | P1 | Must |
| FR-API-004 | Auth via `Authorization: Bearer <key>`; no Basic auth (contrast Bik [DIGEST §8]). | P1 | Must |
| FR-API-005 | Rate limits per plan (doc 01 §10.1 HYPOTHESIS) with `X-RateLimit-*` headers and 429 + `Retry-After`. | P1 | Must |
| FR-API-006 | Idempotency keys on all POST endpoints (`Idempotency-Key` header, 24 h retention). | P1 | Must |
| FR-API-007 | Send endpoints support `dry_run=true` returning audience size, sendable count and estimated cost (pattern from Retner MCP [DIGEST §2]) — MCP-ready. | P1 | Must |
| FR-API-008 | Key management: rotate, revoke, last-used timestamp and IP, expiry date optional. | P1 | Must |
| FR-API-009 | All API writes write `audit_logs` with actor = API key prefix. | P1 | Must |
| FR-API-010 | Pagination (cursor), filtering, consistent error model (`code`, `message`, `request_id`). | P1 | Must |
| FR-API-011 | Sandbox/test mode keys that do not send real messages (simulated provider). | P1 | Should |
| FR-API-012 | MCP server built on the same API with dry-run and inactive-by-default assistants. | P2 | — |

### 3.18 WHK — Outbound webhooks

| ID | Requirement | Phase | Priority |
|---|---|---|---|
| FR-WHK-001 | Developers register endpoints (`webhook_endpoints`) with URL (HTTPS only), event subscriptions, description; endpoint count limited by plan (HYPOTHESIS). | P1 | Must |
| FR-WHK-002 | Event catalogue (initial): `message.sent`, `message.delivered`, `message.read`, `message.failed`, `message.clicked`, `message.inbound`, `consent.changed`, `contact.created`, `contact.updated`, `contact.erased`, `journey.enrolled`, `journey.exited`, `journey.goal_reached`, `cod.confirmed`, `cod.cancel_requested`, `cod.address_change_requested`, `cod.unconfirmed`, `cod.converted_to_prepaid`, `campaign.completed`, `conversion.attributed`, `template.status_changed`, `channel.health_changed`. | P1 | Must |
| FR-WHK-003 | Each delivery signed with HMAC-SHA256 over `timestamp.body` using a per-endpoint secret; headers include event ID, timestamp, signature; secret rotation with overlap window (24 h). | P1 | Must |
| FR-WHK-004 | Delivery: at-least-once; success = 2xx within 10 s (HYPOTHESIS); otherwise retry with exponential backoff + jitter, e.g. 1m, 5m, 15m, 1h, 3h, 6h, 12h, 24h (ESTIMATE schedule; doc 06 owns final) — total ~24 h. | P1 | Must |
| FR-WHK-005 | After final retry failure, event moves to `webhook_dead_letters`; developer and owner notified (email + in-app), digest max once per hour. | P1 | Must |
| FR-WHK-006 | Replay: single event, filtered batch (by event type/time range), or all DLQ for an endpoint; via UI and API; replays keep the original event ID and add `replay=true` header. | P1 | Must |
| FR-WHK-007 | Delivery log (`webhook_deliveries`) with request/response status, latency, attempt number; bodies retained 7 days (HYPOTHESIS), metadata 30 days. | P1 | Must |
| FR-WHK-008 | Endpoints are **never auto-disabled silently.** If failure rate > 95% for 72 h (HYPOTHESIS), endpoint moves to `paused_failing` after two warning emails; events continue to accumulate in DLQ for replay (retention 14 days HYPOTHESIS). | P1 | Must |
| FR-WHK-009 | "Send test event" and "Simulate failure" tools in UI. | P1 | Must |
| FR-WHK-010 | Ordering: no global ordering guarantee; each event carries `occurred_at` and per-resource `sequence` so consumers can order. | P1 | Must |
| FR-WHK-011 | Endpoint URL validation blocks private IP ranges/SSRF targets (doc 10). | P1 | Must |

### 3.19 BILL — Billing, plans, wallet, trial, pricing page

Doc 13 owns billing design; these are product-level requirements.

| ID | Requirement | Phase | Priority |
|---|---|---|---|
| FR-BILL-001 | Plans in `plans` (global): Starter, Growth, Scale, Enterprise; prices HYPOTHESIS (doc 00 §5); differ by volume (contacts, MTU, seats, API rate, webhook endpoints, included email), not by features. | P1 | Must |
| FR-BILL-002 | Two billing channels per `subscriptions.billing_channel`: `direct` (Razorpay, INR) and `shopify` (Shopify Billing API, USD) (doc 00 §3). Shopify App Store installs default to `shopify`. | P1 | Must |
| FR-BILL-003 | Plan selection, upgrade (immediate, prorated), downgrade (end of period), cancel (end of period). | P1 | Must |
| FR-BILL-004 | Invoices (`invoices`) with GST details for direct channel [EXT-VERIFY GST invoice rules]; Shopify channel invoices via Shopify. | P1 | Must |
| FR-BILL-005 | Wallet (`wallets`, `wallet_ledger`) for channels we bill; minimum recharge ₹1,000 HYPOTHESIS; top-up via UPI/bank transfer preferred (gateway fee steering, doc 00 §5); every debit links to `message_charges` lines. | P1 | Must |
| FR-BILL-006 | Usage counters (`usage_counters`) for contacts, MTU, seats, email sends; visible in billing page with % of limit. | P1 | Must |
| FR-BILL-007 | Low-balance alerts at configurable threshold; at zero balance, billable channel sends pause (not WhatsApp under `merchant_direct_meta`). | P1 | Must |
| FR-BILL-008 | Trial: 14 days, no card (doc 00 §5); conversion screen shows plan comparison and current usage; no wallet charge for platform fees in trial. | P1 | Must |
| FR-BILL-009 | Public INR pricing page (marketing site) listing plans, limits, included volumes, overage, WhatsApp cost explanation ("You pay Meta directly. We add nothing."), Shopify USD equivalents, SLA table link (doc 13), FAQ. No placeholder text (contrast [DIGEST §3]). | P1 | Must |
| FR-BILL-010 | Dunning for direct channel: retries + emails over 7 days (HYPOTHESIS), then read-only paused state. Transactional journeys (COD, order status) continue for 7 more days grace (HYPOTHESIS) to avoid hurting merchant's customers. | P1 | Must |
| FR-BILL-011 | `payment_transactions` record every gateway interaction; reconciliation daily. | P1 | Must |
| FR-BILL-012 | Platform wallet for WhatsApp spend (BSP route). | P3 | — |

### 3.20 ADM — Platform admin console

| ID | Requirement | Phase | Priority |
|---|---|---|---|
| FR-ADM-001 | Separate admin app/route accessible only to `admin_users` with MFA. | P1 | Must |
| FR-ADM-002 | Workspace search and 360 view: plan, trial state, store sync health, WABA health (quality rating, limit tier), email domain status, journey counts, send volumes, webhook DLQ size, open tickets. | P1 | Must |
| FR-ADM-003 | Actions: extend trial, apply credit, change plan (with reason), suspend/unsuspend, force resync, toggle `feature_flags`, resend invitation. | P1 | Must |
| FR-ADM-004 | Impersonation with reason; merchant sees a banner and an `audit_logs` entry; PII masked unless ops tier with ticket reference. | P1 | Must |
| FR-ADM-005 | Abuse monitoring queue: trials with send spikes, high opt-out or failure rates, WABA quality drops. | P1 | Must |
| FR-ADM-006 | Playbook definitions management (`playbooks`): versioned, publish to merchants (offer, not auto-apply). | P1 | Must |
| FR-ADM-007 | Platform metrics: MRR, trials, M1/M2 funnel, uptime, queue depths. | P1 | Should |
| FR-ADM-008 | Partner management (`partners`, doc 01 §17). | P1 | Should |

### 3.21 AUD — Audit logs

| ID | Requirement | Phase | Priority |
|---|---|---|---|
| FR-AUD-001 | `audit_logs` is append-only (no UPDATE/DELETE grants; trigger blocks changes) (doc 00 §6.6). | P1 | Must |
| FR-AUD-002 | Logged events: auth (login, MFA change), member/role changes, store connect/disconnect, channel connect/disconnect, credential rotation, template submit, campaign send/cancel, journey publish/pause, consent manual change, suppression manual add, erasure lifecycle, export of PII, API key create/rotate/revoke, webhook endpoint changes, replays, billing changes, super-admin actions incl. impersonation. | P1 | Must |
| FR-AUD-003 | Each entry: `workspace_id`, actor type (user/api_key/system/admin), actor ID, action, target type/ID, before/after (PII-redacted), IP, user agent, request ID, timestamp. | P1 | Must |
| FR-AUD-004 | Workspace audit viewer for owner/admin with filters and CSV export; retention 1 year (HYPOTHESIS) or per plan. | P1 | Must |

### 3.22 NTF — In-app and email notifications to workspace members

| ID | Requirement | Phase | Priority |
|---|---|---|---|
| FR-NTF-001 | Notification centre in app; per-user email preferences. | P1 | Must |
| FR-NTF-002 | Notifiable events: template approved/rejected, WABA quality drop, store disconnected, webhook DLQ growth, usage at 90/100%, trial ending, payment failed, erasure request received, COD address-change requests (digest). | P1 | Must |

---

## 4. Non-functional requirements

Targets are planning targets (ESTIMATE unless stated) to be validated by doc 11 (QA) and doc 12 (SRE).

### 4.1 Performance and latency

| ID | Requirement | Target |
|---|---|---|
| NFR-PERF-001 | Web app page load (authenticated, cached shell) | p75 LCP < 2.5 s on 4G India profile |
| NFR-PERF-002 | API read endpoints | p95 < 300 ms, p99 < 800 ms |
| NFR-PERF-003 | API write endpoints (excluding sends) | p95 < 500 ms |
| NFR-PERF-004 | Ingress webhook acknowledgement (Shopify/Meta) | p99 < 500 ms |
| NFR-PERF-005 | Event-to-journey-enrollment (e.g. order created → COD confirmation enrollment) | p95 < 30 s from ingress receipt |
| NFR-PERF-006 | Delay expiry to message handed to provider | p95 < 60 s |
| NFR-PERF-007 | COD confirmation: order created → WhatsApp message accepted by Meta | p95 < 60 s (ESTIMATE; depends on Meta) |
| NFR-PERF-008 | Inbound button reply → journey branch executed + order tag written | p95 < 30 s |
| NFR-PERF-009 | Segment count preview | p95 < 3 s for 2 lakh contacts |
| NFR-PERF-010 | Dashboard load | p95 < 2 s for 13 months of `daily_metrics` |
| NFR-PERF-011 | Outbound webhook first attempt after event | p95 < 10 s |

### 4.2 Availability and reliability

| ID | Requirement | Target |
|---|---|---|
| NFR-AVL-001 | Monthly uptime: app, public API, ingress | **99.9%** target (≈ 43.8 min downtime/month) |
| NFR-AVL-002 | Ingress availability (critical: missed Shopify events = missed COD/cart) | 99.95% internal target (ESTIMATE); plus reconciliation polling (FR-SHOP-008) |
| NFR-AVL-003 | No message loss: every accepted send intent ends in a terminal state (`delivered`, `read`, `failed`, `cancelled`, `suppressed`) | 100%; daily reconciliation job |
| NFR-AVL-004 | Duplicate message prevention: same journey step to same contact sent at most once | Idempotency key per (enrollment, step, attempt) |
| NFR-AVL-005 | Webhook delivery success after retries (to healthy endpoints) | ≥ 99.9% |
| NFR-AVL-006 | RPO / RTO for primary DB | RPO ≤ 15 min, RTO ≤ 4 h (ESTIMATE; doc 12 owns) |
| NFR-AVL-007 | Status page public, updated within 15 min of incident start | — |
| NFR-AVL-008 | Graceful degradation: if Meta API down, queue sends with expiry (cart messages expire after 6 h, COD after 24 h, HYPOTHESIS) | — |

### 4.3 Throughput and scale

| ID | Requirement | Target (ESTIMATE) |
|---|---|---|
| NFR-THR-001 | Platform design capacity at launch | 1,000 workspaces, 50 M contacts total |
| NFR-THR-002 | Sustained outbound send rate (platform) | 200 messages/s, burst 1,000/s (bounded by per-number Meta limits [EXT-VERIFY]) |
| NFR-THR-003 | Per-workspace broadcast | 1,00,000 WhatsApp messages in ≤ 60 min, subject to Meta throughput tier |
| NFR-THR-004 | Ingress | 500 events/s sustained, 2,000/s burst (sale days) |
| NFR-THR-005 | Concurrent journey enrollments in delay | 10 M |
| NFR-THR-006 | Sale-day readiness | Load test at 5× normal peak before Diwali/BFCM-type events |

### 4.4 Data residency and security

| ID | Requirement |
|---|---|
| NFR-SEC-001 | **Data residency India:** primary database, storage, backups and KMS keys in India region (Supabase region Mumbai, AWS ap-south-1) [EXT-VERIFY: provider region availability and backup location]. Compute that processes PII should run in India region where provider supports it (Vercel function region `bom1`, Trigger.dev, Upstash) [EXT-VERIFY each]. Any sub-processor outside India listed in the public sub-processor list with transfer basis [EXT-VERIFY DPDP cross-border rules]. |
| NFR-SEC-002 | Tenant isolation per doc 00 §6.6: `workspace_id NOT NULL` on every tenant table, composite FKs, RLS enabled + forced, append-only audit. |
| NFR-SEC-003 | Provider tokens encrypted with per-workspace data keys (AWS KMS ap-south-1, AES-256-GCM); never returned by API or UI. |
| NFR-SEC-004 | TLS 1.2+ everywhere; HSTS. |
| NFR-SEC-005 | Security target ASVS Level 2 (doc 10). |
| NFR-SEC-006 | Incident reporting to CERT-In within the mandated window [EXT-VERIFY: 6 hours per CERT-In directions]; log retention per same directions [EXT-VERIFY]. |
| NFR-SEC-007 | PII minimisation in logs: phone/email masked in application logs. |

### 4.5 Usability, accessibility, localisation

| ID | Requirement |
|---|---|
| NFR-UX-001 | WCAG 2.1 AA for core flows (doc 09). |
| NFR-UX-002 | UI in English at launch; next-intl framework ready for Hindi UI (decision later). Templates support English and Hindi at launch. |
| NFR-UX-003 | Mobile responsive for dashboards, COD order list, journey view/pause. |
| NFR-UX-004 | All times shown in workspace timezone with IST default. |
| NFR-UX-005 | INR formatting with lakh/crore grouping (₹1,00,000). |

### 4.6 Observability and supportability

| ID | Requirement |
|---|---|
| NFR-OBS-001 | Every request and job carries a `request_id`/`trace_id` visible to merchant in error messages and to support in admin console. |
| NFR-OBS-002 | Per-workspace health signals (store sync lag, WABA quality, DLQ size) computed every 5 min. |
| NFR-OBS-003 | Support SLA tracking per doc 13; ticket tool integration so first-response time is measured. |

---

## 5. User journeys

Each journey lists actors, preconditions, steps, success criteria and failure paths. Diagrams are Mermaid.

### 5.1 UJ-01 Onboarding to M1 "armed" and M2 "first message delivered"

**Actor:** Owner (Ritika). **Precondition:** Shopify store live; owner has a phone number for WhatsApp Business (not in use on WhatsApp consumer app, or ready to migrate [EXT-VERIFY]); Facebook/Meta business login.

| Step | User action | System behaviour | Requirement IDs |
|---|---|---|---|
| 1 | Installs from Shopify App Store or signs up on website | Creates user + workspace (owner), starts 14-day trial; if from Shopify, store auto-connected | FR-AUTH-008, FR-WS-001 |
| 2 | (Website path) Connects Shopify | OAuth; scopes; webhooks registered; backfill starts | FR-SHOP-001..004 |
| 3 | Starts WhatsApp Embedded Signup | Meta popup; WABA + number created/linked; tokens encrypted; health shown | FR-WA-001..005 |
| 4 | Email domain setup (optional) | DNS records shown; verification checked | FR-EML-002 |
| 5 | Reviews consent defaults and notice text | Notice version v1 recorded; transactional derivation flag shown with explanation | FR-CNS-005, FR-CNS-010 |
| 6 | Picks recommended playbooks (COD confirmation, cart 1/2/3, order status preselected) | Templates auto-submitted to Meta; journeys published in armed state | FR-PBK-007, FR-TPL-005 |
| 7 | — | **M1 "armed" reached**: ≥1 journey active; templates pending approval | FR-WS-004 |
| 8 | Invites team (optional) | Invitations sent | FR-WS-002 |
| 9 | — | Template approved (minutes to hours — outside our control [EXT-VERIFY]); next real trigger sends; or email fallback sends | FR-TPL-003 |
| 10 | — | First `message_events` delivered → **M2 reached**; celebratory notice + link to timeline | FR-WS-004 |

```mermaid
sequenceDiagram
    actor O as Owner
    participant P as PLATFORM app
    participant S as Shopify
    participant M as Meta (Embedded Signup / Cloud API)
    participant I as ingress
    O->>P: Sign up / install
    P->>S: OAuth + register webhooks
    S-->>P: Token, scopes
    P->>S: Backfill (async)
    O->>P: Start WhatsApp connect
    P->>M: Embedded Signup
    M-->>P: WABA ID, phone number ID, token
    O->>P: Install playbooks
    P->>M: Submit templates
    P-->>O: M1 "armed" (awaiting approval)
    M-->>I: Template status = approved
    S-->>I: orders/create (COD)
    I->>P: inbound_events -> journey enrollment
    P->>M: Send COD confirmation
    M-->>I: status delivered
    P-->>O: M2 "first message delivered"
```

**Failure paths:** Embedded Signup abandoned → wizard saves progress, email reminder after 2 h; template rejected → show reason, suggest edited template, resubmit; no real trigger for days → "Send test to my number" uses an approved template to reach M2 on owner's own phone (counts as M2-test, tracked separately).

**Success criteria:** M1 p50 ≤ 30 min, M2 p50 ≤ 24 h (ESTIMATE targets; doc 01 §12.3).

### 5.2 UJ-02 Cart recovery

**Actors:** Shopper; system; Marketer (configures). **Precondition:** Cart 1/2/3 playbook active; shopper entered phone or email at checkout.

```mermaid
sequenceDiagram
    participant Sh as Shopper
    participant S as Shopify
    participant I as ingress
    participant J as Journey engine
    participant WA as WhatsApp (Meta)
    participant E as Email
    Sh->>S: Starts checkout, enters phone/email, leaves
    S-->>I: checkouts/create, checkouts/update
    I->>J: checkout event (stored in checkouts)
    J->>J: Wait 30 min (default)
    J->>J: Check: order placed? consent? suppression? quiet hours?
    alt WA marketing consent granted
        J->>WA: Reminder 1 (template, recovery link)
    else no WA consent, email marketing consent
        J->>E: Reminder 1 email
    end
    J->>J: Wait 24 h (default) -> Reminder 2
    J->>J: Wait 72 h (default) -> Reminder 3 (+ optional merchant discount)
    Sh->>S: Clicks link, completes order
    S-->>I: orders/create
    I->>J: Goal reached -> exit enrollment
    J->>J: Attribution touch -> conversion (last-click within window)
```

Key rules: exits immediately on order by same contact or same checkout token; quiet-hours deferral; frequency cap; one active cart enrollment per contact (latest checkout replaces older). Detailed in doc 03 F-11A.

### 5.3 UJ-03 COD confirmation

**Actors:** Shopper; system; Support agent (Neha). **Precondition:** COD confirmation playbook active; utility template approved; order has phone; transactional consent present (derived per FR-CNS-005, OPEN).

```mermaid
stateDiagram-v2
    [*] --> Pending: COD order created
    Pending --> Sent: Utility template sent (Confirm / Cancel / Change address)
    Sent --> Confirmed: Button "Confirm"
    Sent --> CancelRequested: Button "Cancel"
    Sent --> AddressChange: Button "Change address"
    Sent --> Reminded: No reply after 4 h (default)
    Reminded --> Confirmed: Confirm
    Reminded --> CancelRequested: Cancel
    Reminded --> AddressChange: Change address
    Reminded --> Unconfirmed: No reply by 24 h (default timeout)
    Sent --> Failed: Message failed / no WhatsApp
    Failed --> Unconfirmed: Email fallback unanswered or not configured
    Confirmed --> [*]: tag cod-confirmed
    CancelRequested --> [*]: tag cod-cancel-requested (+ Shopify cancel only if enabled; default OFF)
    AddressChange --> [*]: tag cod-address-change + notify support
    Unconfirmed --> [*]: tag cod-unconfirmed (+ auto-cancel only if enabled; default OFF)
```

Support agent view: COD orders list filtered by state; actions: resend confirmation, mark confirmed manually (with note, audited), open order in Shopify. Detailed in doc 03 F-11B.

### 5.4 UJ-04 Campaign send

**Actor:** Marketer (Arjun); optional Admin approver.

| Step | Action | System | IDs |
|---|---|---|---|
| 1 | Create campaign, choose WhatsApp | Draft `campaigns` row | FR-CMP-001 |
| 2 | Select RFM segment "At Risk", exclude "Ordered in last 7 days" | Live counts per channel sendability | FR-SEG-003, FR-SEG-004 |
| 3 | Pick approved marketing template, map variables, preview | Preview with sample contact | FR-TPL-004 |
| 4 | Schedule for Friday 11:00 IST | Quiet hours/frequency check | FR-CMP-005 |
| 5 | Review pre-send summary | Audience, sendable after filters, estimated Meta cost (labelled estimate; billed by Meta), large-send guard | FR-CMP-002, FR-CMP-008 |
| 6 | (If approval toggle on) Admin approves | Audit entry | FR-CMP-007, FR-AUD-002 |
| 7 | At schedule time | `campaign_runs` created; throttled sends; consent re-checked at send | FR-CMP-003, FR-CNS-009 |
| 8 | Monitor | Live progress; pause/cancel | FR-CMP-004 |
| 9 | Review report after 3 days | Delivered/read/clicked/opt-outs/attributed revenue | FR-CMP-006, FR-ANL-001 |

### 5.5 UJ-05 Developer webhook setup

**Actor:** Developer (Vikram). **Precondition:** Developer role invited.

```mermaid
sequenceDiagram
    actor D as Developer
    participant P as PLATFORM
    participant EP as Merchant endpoint
    D->>P: Create API key (scopes: contacts:read, events:write, webhooks:manage)
    P-->>D: Key shown once (prefix stored + hash)
    D->>P: Register endpoint URL + events (cod.*, message.*)
    P-->>D: Signing secret (shown once, rotatable)
    D->>P: Send test event
    P->>EP: POST signed payload
    EP-->>P: 200 OK
    Note over P,EP: Later: endpoint down
    P->>EP: POST event (attempt 1)
    EP-->>P: 503
    P->>EP: Retries with exponential backoff (~24 h)
    P->>P: Move to webhook_dead_letters
    P-->>D: Email + in-app alert
    D->>P: Fix endpoint, Replay DLQ (filtered)
    P->>EP: Replayed events (replay=true, same event IDs)
    EP-->>P: 200 OK
```

Success: endpoint verified in < 15 min (ESTIMATE); zero silent loss.

### 5.6 UJ-06 Erasure request

**Actors:** Customer (data principal) → merchant support agent; or Shopify customer redact webhook.

| Step | Action | System | IDs |
|---|---|---|---|
| 1 | Customer emails merchant asking deletion | — | — |
| 2 | Support agent finds contact, clicks "Erasure request", records verification method | `erasure_requests` (received → verified) | FR-ERA-001..002 |
| 3 | Owner/admin approves | State approved; audit | FR-ERA-002 |
| 4 | System executes | Active enrollments exited; queued messages cancelled; PII pseudonymised with HMAC-SHA256 (per-workspace KMS-derived key); identity HMAC to `suppression_list`; `contact.erased` webhook | FR-ERA-003..004, FR-ERA-007 |
| 5 | Completion | Certificate; audit entry without PII; agent informs customer | FR-ERA-006 |

Shopify `customers/redact` path: auto-approved, executes within required window [EXT-VERIFY].

```mermaid
flowchart LR
    A[Request received] --> B{Verified identity?}
    B -- No --> R[Rejected with reason]
    B -- Yes --> C{Approved by owner/admin or Shopify redact}
    C --> D[Exit enrollments, cancel queued sends]
    D --> E[Pseudonymise PII: HMAC-SHA256 per-workspace key]
    E --> F[Add identity HMAC to suppression_list]
    F --> G[Emit contact.erased webhook]
    G --> H[Completed + certificate + audit]
```

---

## 6. Compliance requirements

External rules not in the digest carry [EXT-VERIFY]. Counsel review required before beta for all CR items marked OPEN.

### 6.1 Consent (three purposes per doc 00 §6.1)

| ID | Requirement | Status |
|---|---|---|
| CR-001 | Consent purposes are exactly three: `marketing`, `transactional` (order/COD/shipping utility messages), `service` (customer-initiated conversation replies). | Binding |
| CR-002 | Consent stored per contact × channel × purpose with `notice_version`, `source`, `actor`, `captured_at`, `withdrawn_at`; history in append-only `consent_events`. | Binding |
| CR-003 | Marketing messages require `marketing` consent = granted for that channel. | Binding |
| CR-004 | Transactional messages (COD confirmation, order status/shipping; COD-to-prepaid see CR-005) require `transactional` consent. Derivation from order + checkout notice is **OPEN — counsel to confirm** (doc 00 §6.1). | OPEN |
| CR-005 | **COD-to-prepaid classification:** the nudge offers a payment option and may include a discount. Whether it is transactional (utility) or marketing — both under Meta template categories [EXT-VERIFY] and under consent purpose — is **OPEN**. Planning default: treat as `transactional` only when it has no discount and relates to the specific order; with discount → treat as `marketing` and require marketing consent. | OPEN |
| CR-006 | Service replies only to customer-initiated messages within provider window [EXT-VERIFY]. | Binding (P1 limited to auto-acks) |
| CR-007 | Withdrawal is as easy as giving consent: STOP keyword, unsubscribe link, preference link; processed within 1 minute for WhatsApp keywords and within the email standard window [EXT-VERIFY]. | Binding |
| CR-008 | Notices: merchant must publish a notice describing purposes, data processed, and rights; PLATFORM provides template text; counsel review [EXT-VERIFY DPDP notice requirements]. | OPEN |

### 6.2 Data protection (DPDP Act 2023 [EXT-VERIFY all])

| ID | Requirement |
|---|---|
| CR-010 | Role model: merchant = data fiduciary; PLATFORM = data processor for merchant's customer data [EXT-VERIFY]; DPA offered to every merchant at signup (click-through) and signed version for Enterprise. |
| CR-011 | Public sub-processor list (contrast Retner: none [DIGEST §2][CONFIRMED]) with change-notification process. |
| CR-012 | Data principal rights supported: access (FR-ERA-008), correction (contact edit), erasure (FR-ERA-*), grievance contact field in workspace settings. |
| CR-013 | Pseudonymisation on erasure uses HMAC-SHA256 with per-workspace KMS-derived key (doc 00 §6.2); plain SHA-256 not permitted. |
| CR-014 | Retention schedule (doc 10 owns): message bodies, inbound text, webhook bodies, audit logs — each with defined retention; defaults HYPOTHESIS. |
| CR-015 | Breach notification process to merchants and authorities [EXT-VERIFY DPDP Rules timelines]; CERT-In reporting [EXT-VERIFY]. |
| CR-016 | Children's data: platform not intended for processing data of minors; merchant attestation in terms [EXT-VERIFY DPDP verifiable parental consent rules]. |

### 6.3 Channel rules

| ID | Requirement |
|---|---|
| CR-020 | WhatsApp: comply with Meta Business Messaging policy and commerce policy; template categories; opt-in requirement [EXT-VERIFY]. |
| CR-021 | WhatsApp quality: monitor quality rating; auto-throttle marketing sends when rating drops to low (HYPOTHESIS rule). |
| CR-022 | Email: SPF/DKIM/DMARC alignment; one-click unsubscribe; complaint rate below bulk-sender thresholds [EXT-VERIFY Gmail/Yahoo requirements]. |
| CR-023 | SMS (P2): TRAI TCCCPR/DLT — merchant's own DLT entity, headers and templates [EXT-VERIFY]. Not in P1. |
| CR-024 | Shopify: protected customer data access approvals, privacy webhooks, App Store billing rules (doc 00 §3) [EXT-VERIFY]. |
| CR-025 | Never publish "0% markup on Meta rates" while on `merchant_direct_meta` (doc 00 §3). |

### 6.4 Financial / billing compliance

| ID | Requirement |
|---|---|
| CR-030 | GST invoices for direct INR billing [EXT-VERIFY]. |
| CR-031 | Wallet: verify whether a closed-loop prepaid wallet for our own services falls under RBI prepaid payment instrument rules [EXT-VERIFY]; design wallet as prepaid service credit, non-refundable except as required by law/terms (HYPOTHESIS; counsel). |
| CR-032 | Razorpay recurring/e-mandate rules for Indian cards [EXT-VERIFY RBI e-mandate AFA]. |

---

## 7. What changed from PRD v1

PRD v1 is not in this project folder; the table below is reconstructed from the prior-session transcript (`research/prior-chat-transcript.txt`) and doc 00. Where v1 content is uncertain we say "v1 (as recalled)".

| # | Area | PRD v1 (as recalled) | PRD v2 | Reason / source |
|---|---|---|---|---|
| 1 | Evidence base | Built mainly from competitor homepages | Built from research digest with tagged facts | Deep research session; doc 00 §7 |
| 2 | COD-to-prepaid nudge | P2 | **P1** prebuilt playbook | Doc 00 §4 (resolves D7) |
| 3 | COD confirmation | Generic flow | **P1** prebuilt with Confirm / Cancel / Change address buttons, timeout → unconfirmed, auto-cancel OFF by default | Doc 00 §4; high competition [DIGEST §15 item 8] |
| 4 | Abandoned cart | Single reminder | **Cart 1/2/3**, default first delay 30 min; defaults 30m/24h/72h | Doc 00 §4; Kwik delay 30 min [DIGEST §1] |
| 5 | Browse abandonment, welcome, order status | Partly listed | Explicit P1 prebuilt playbooks | Doc 00 §4 |
| 6 | Inbound handling | Inbound flows P2 | **Minimal inbound in P1** (button replies, quick replies, STOP); shared inbox stays P2 | COD needs replies; doc 00 §4 |
| 7 | Outbound webhooks | P2 | **P1** with retries, exponential backoff, DLQ, replay | Doc 00 §4; [DIGEST §15 items 3, 8] |
| 8 | Public API + API keys | P2 | **P1**, scoped keys, hash + prefix only | Doc 00 §4, §6.6 |
| 9 | Billing | P2 | **P1**: plans + wallet; two channels (direct INR, Shopify USD) | Doc 00 §3, §4 |
| 10 | Pricing page | Not specified | Public INR pricing page in P1 | Doc 00 §4; [DIGEST §15 item 9] |
| 11 | Trial | Not specified | 14-day self-serve, no card | Doc 00 §5 |
| 12 | Plan differentiation | Feature-gated tiers | Volume-only; API/webhooks/RBAC on all plans | Doc 00 §5; Zoko model [DIGEST §10] |
| 13 | Roles | owner/admin/marketer/support/analyst/billing | **+ developer** role; platform super-admin tiers | API/webhooks in P1 need a least-privilege role |
| 14 | Consent purposes | Two (marketing, transactional) | **Three**: marketing, transactional, service | Doc 00 §6.1 |
| 15 | Transactional consent | Assumed | Derived from order + checkout notice — **OPEN (counsel)** | Doc 00 §6.1 |
| 16 | Erasure hashing | SHA-256 + salt | **HMAC-SHA256, per-workspace KMS-derived key** | Doc 00 §6.2 |
| 17 | Support SLA | Not a product feature; conflicting numbers between docs | Feature; single table owned by doc 13 | Doc 00 §6.3; [DIGEST §15 item 2] |
| 18 | WhatsApp cost message | "0% markup on Meta rates" | "You pay Meta directly, we add nothing"; `whatsapp_billing_mode` field | Doc 00 §3 |
| 19 | "Live in 30 minutes" | Single claim | Split into **M1 armed** and **M2 first delivered** | [DIGEST §17] |
| 20 | Charges table | Varied names | `message_charges` + `wallet_ledger` exactly | Doc 00 §6.4 |
| 21 | Webhook ingress | Main app | Separate `ingress` project, `app_ingress` role, `inbound_events` | Doc 00 §6.5 |
| 22 | Tenant isolation | RLS on contacts only | `workspace_id` everywhere incl. child tables; composite FKs; forced RLS; append-only audit | Doc 00 §6.6; [DIGEST §17] |
| 23 | Journey builder gating | Branching/webhook nodes on higher plans (as recalled) | All nodes on all plans; multiple journeys per trigger | Doc 00 §5; contrast Interakt [DIGEST §3] |
| 24 | Attribution | Not specified | Last-click within window; booked vs realised for COD | Doc 00 §4 |
| 25 | Email channel | Later phase (as recalled) | P1 in same journey canvas | Doc 00 §4 |
| 26 | AI features | Mixed into P1 (as recalled) | All AI in P2 (copy assistant, support bot, copilot); MCP P2 | Doc 00 §4 |
| 27 | Data residency | Not specified | India region target with [EXT-VERIFY] per provider | NFR-SEC-001 |
| 28 | Dry-run on sends | Not present | `dry_run=true` on send APIs (MCP-ready) | Retner pattern [DIGEST §2] |

---

## 8. Out of scope (P1)

| Item | Phase | Note |
|---|---|---|
| Shared inbox (assignment, reply composer, canned replies) | P2 | P1 shows inbound read-only on contact timeline only |
| SMS (DLT) | P2 | Requires merchant's DLT entity/headers |
| AI copy/template assistant | P2 | Owner decision pending whether to pull into P1 (doc 00 §8) |
| AI support bot, inbox copilot | P2 | Pilot before pricing (₹5/resolution is planning only) |
| MCP server | P2 | See Challenges §9 |
| Pop-ups / lead capture | P2 | Welcome playbook uses Shopify customer creation + consent in P1 |
| WooCommerce | P2 | — |
| A/B tests | P2 | — |
| Agency workspaces | P2 | P1: agencies invited per workspace |
| RCS, Instagram DM, web push, AI voice | P3 | — |
| Catalog + in-chat payments | P3 | COD-to-prepaid uses an external payment link, not in-chat payments |
| BSP `platform_wallet` billing for WhatsApp | P3 | P1 = `merchant_direct_meta` only |
| COD risk band score | P2 (proposed; doc 01 §15 C-4) | P1 has raw COD history attributes |
| Logistics integrations (Shiprocket, ClickPost etc.) | Not in doc 00 phases | Order status relies on Shopify fulfilment data in P1 |
| Custom roles, SSO | Not in doc 00 phases | Candidates |
| Multi-store per workspace | Not in doc 00 phases | One store per workspace in P1 |
| Native mobile apps | Not in doc 00 phases | Responsive web only |
| Hindi UI | Not decided | Templates in Hindi supported |

---

## 9. Challenges to doc 00

| ID | Doc 00 ref | Challenge | Proposal | Status |
|---|---|---|---|---|
| PRD-C1 | §6.1 three consent purposes | COD-to-prepaid nudge with a discount is arguably marketing, not transactional. Doc 00 lists COD under transactional without addressing the discount case. | CR-005 planning default: discount → marketing consent + marketing template; no discount → transactional. Counsel + Meta category check [EXT-VERIFY]. | OPEN |
| PRD-C2 | §4 "minimal inbound … no shared inbox UI" | "Change address" button needs a human follow-up channel. Without an inbox, merchant must reply from WhatsApp Business app (not possible on a Cloud API number [EXT-VERIFY]) or by phone/email. | P1: tag + notify support + acknowledgement asking customer to reply with the new address as free text (stored, visible read-only); support agent updates address in Shopify and resends confirmation. Recommend a minimal "reply to this contact with a template" action in P1 if owner agrees — this is not a shared inbox but is close to it. | OPEN — owner |
| PRD-C3 | §4 P1 MCP not included | See doc 01 §15 C-1. | Dry-run API in P1 to make P2 MCP cheap. | OPEN |
| PRD-C4 | §5 wallet in P1 | Little to bill in P1 (only email overage). | Narrow P1 wallet; see doc 01 §15 C-2. | OPEN |
| PRD-C5 | §3 billing channels + §4 INR pricing page | USD on Shopify vs INR public prices. | Dual display; doc 01 §15 C-3. | OPEN |
| PRD-C6 | §4 browse abandonment P1 | Needs storefront pixel + identity; highest technical risk among playbooks. | Spike S-3 (doc 03); beta label fallback. | OPEN |
| PRD-C7 | §6.3 SLA | Growth includes chat support from day one; staffing must exist at launch. | Doc 13/16 confirm. | OPEN |

---

## 10. Open questions

| ID | Question | Owner |
|---|---|---|
| PRD-OQ-01 | Counsel: transactional consent derivation from order + checkout notice (CR-004) | Owner + counsel |
| PRD-OQ-02 | COD-to-prepaid category and consent purpose (CR-005) | Counsel + Meta docs |
| PRD-OQ-03 | Payment link mechanism for COD-to-prepaid: Shopify-native vs merchant's gateway (spike S-5) | Eng + owner |
| PRD-OQ-04 | Default timeouts: COD confirmation 24 h, reminder 4 h (HYPOTHESIS) — validate with beta merchants' dispatch cut-offs | PM |
| PRD-OQ-05 | Attribution windows (FR-ANL-002) | Doc 14 |
| PRD-OQ-06 | Retention defaults (CR-014) | Doc 10 |
| PRD-OQ-07 | Trial send cap (FR-WS-008) | Doc 13 |
| PRD-OQ-08 | Which Hindi opt-out keywords to recognise by default | PM + counsel |
| PRD-OQ-09 | Data residency feasibility for each vendor (NFR-SEC-001) | Architecture (doc 04) |
| PRD-OQ-10 | Do partner seats count against plan seat limits (FR-RBAC-009) | Doc 13 |
| PRD-OQ-11 | Meta INR billing deadline 31 Dec 2026 (UNVERIFIED, URGENT) | Owner |

---

## 11. Assumptions and dependencies

| ID | Assumption / dependency | Impact if wrong |
|---|---|---|
| A-01 | PLATFORM will be approved as Meta Tech Provider with Embedded Signup [EXT-VERIFY] | WhatsApp onboarding blocked; fallback BSP route (adapter) |
| A-02 | Shopify approves protected customer data access for our scopes [EXT-VERIFY] | Contact sync limited; playbooks degraded |
| A-03 | Shopify App Store listing approved [EXT-VERIFY] | GTM channel delayed; direct channel continues |
| A-04 | Trigger.dev supports required delay volumes and durations (doc 08) | Journey engine redesign |
| A-05 | Legal entity decided before Meta business verification (doc 00 §8) | Onboarding of our own Meta app delayed |
| A-06 | Supabase/AWS India regions available for our plan tiers [EXT-VERIFY] | Residency claim must be softened |

---

## 12. New tables requested

| Proposed | Columns | Reason |
|---|---|---|
| `notifications` (tenant) | `workspace_id` NOT NULL, `id`, `user_id`, `type`, `payload` jsonb, `read_at`, `created_at`; composite FK `(workspace_id, user_id)` via `workspace_members` | FR-NTF-001 |
| `consent_notices` (tenant) | `workspace_id` NOT NULL, `id`, `version` int, `channel`, `purpose`, `text`, `published_at`, `created_by` | FR-CNS-010 (notice_version source of truth) |
| `cod_confirmations` (tenant) | `workspace_id` NOT NULL, `id`, `order_id` (composite FK), `contact_id` (composite FK), `journey_enrollment_id`, `state` enum (`pending`,`sent`,`reminded`,`confirmed`,`cancel_requested`,`address_change_requested`,`unconfirmed`,`failed`,`manually_confirmed`), `state_changed_at`, `actor` (system/contact/member), `shopify_tag_written` bool, `auto_cancel_applied` bool, `created_at` | Support agent COD list (UJ-03); reporting; webhook events. Could alternatively be derived from `journey_step_runs` — Architecture to decide. |
| `payment_links` (tenant) | `workspace_id` NOT NULL, `id`, `order_id`, `contact_id`, `provider` enum, `provider_link_id`, `amount`, `discount_amount`, `currency`, `status` (`created`,`paid`,`expired`,`cancelled`), `expires_at`, `paid_at` | COD-to-prepaid (FR-PBK-003) |
| `workspace_settings` or columns on `workspaces` | quiet hours, frequency cap, COD gateway mapping list, opt-out keyword list, attribution windows, `derive_transactional_consent` | FR-WS-010, FR-SHOP-010, FR-CNS-007, FR-ANL-002 |
| `partners` + `workspaces.partner_id` | See doc 01 §17 | FR-WS-012, FR-ADM-008 |
| `contact_cod_stats` | See doc 01 §17 | FR-CON-009 |

All tenant tables follow doc 00 §6.6 (workspace_id NOT NULL, composite FKs, RLS forced).

---

## 13. Traceability: doc 00 §4 P1 items → requirements → doc 03 specs

| Doc 00 P1 item | Requirements | Doc 03 spec |
|---|---|---|
| Auth + workspaces + RBAC | FR-AUTH-*, FR-WS-*, FR-RBAC-* | F-01, F-02 |
| Shopify connect | FR-SHOP-* | F-03 |
| Contacts + consent ledger | FR-CON-*, FR-CNS-*, FR-SUP-*, FR-ERA-* | F-04 |
| WhatsApp templates | FR-WA-*, FR-TPL-* | F-05 |
| Email channel | FR-EML-* | F-06 |
| Minimal inbound | FR-INB-* | F-07 |
| Segments (incl. RFM) | FR-SEG-* | F-08 |
| Broadcast campaigns | FR-CMP-* | F-09 |
| Visual journey builder | FR-JRN-* | F-10 |
| Prebuilt journeys (6) | FR-PBK-* | F-11A … F-11F |
| Attribution analytics | FR-ANL-* | F-12 |
| Public REST API + keys | FR-API-* | F-13 |
| Outbound webhooks | FR-WHK-* | F-14 |
| Billing, trial, pricing page | FR-BILL-* | F-15 |
| Admin console + audit logs | FR-ADM-*, FR-AUD-*, FR-NTF-* | F-16 |
