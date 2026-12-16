# 07 — Channels and Compliance

Owner team: Messaging (WhatsApp/SMS/Email Channel Engineer, Workflow/Journey Engineer, Data Engineer)
Status: planning document, 15 Dec 2026. **Nothing in this document is built.** Everything is described as "will" or "planned".
Binding inputs: `docs/00-assumptions-and-decisions.md` (doc 00) and `research/research-digest.md` (the digest).
Sister docs: 08 (journey engine), 14 (analytics and attribution), 10 (security and privacy, owns retention table and DPA), 13 (billing and wallet, owns `message_charges` / `wallet_ledger` pricing logic), 05 (database, owns SQL).

Evidence tags used in this doc:
- `[DIGEST §x][CONFIRMED|VENDOR-CLAIM|THIRD-PARTY|INFERRED]` — competitor facts, only from the digest.
- `[EXT-VERIFY]` — rules from Meta, Google/Yahoo/Microsoft, TRAI, DPDP Act 2023 / DPDP Rules, Shopify, AWS that are written from team knowledge and **must be checked against the current official source before build or publish**.
- `HYPOTHESIS` — commercial numbers. `ESTIMATE` — our own estimates. `OPEN` — needs owner or counsel decision.

---

## 0. URGENT — read this first

> **URGENT / UNVERIFIED: Meta INR billing deadline of 31 Dec 2026.**
> A prior session relayed (from a third-party source, not from Meta) that WhatsApp Business Accounts serving India must move to INR billing by **31 Dec 2026**. Today is 15 Dec 2026 — 16 days away. This is **not verified** (doc 00 §6.7).
> If true, it affects: (a) every merchant we onboard via Embedded Signup with `whatsapp_billing_mode = merchant_direct_meta` (their Meta payment method / currency setup), (b) our onboarding checklist copy, (c) cost estimates in `message_charges` (currency field), (d) any USD-denominated rate cards we show.
> **Action for owner (this week):** confirm with Meta (Business Support / Tech Provider partner manager / official pricing and billing docs). Record the answer in doc 17 decision log. Until confirmed, onboarding UI will show a neutral note: "Make sure your WhatsApp Business Account has a valid payment method in Meta Business Manager" and will **not** state any deadline.
> Engineering impact if true: `channel_accounts.billing_currency` must be captured at onboarding (read from WABA `currency` field [EXT-VERIFY]) and a non-INR WABA must raise a blocking warning on the channel health page.

---

## 1. Summary of decisions in this doc

| # | Decision | Status |
|---|---|---|
| C1 | WhatsApp via direct Meta Cloud API as **Tech Provider using Embedded Signup**, behind a `WhatsAppProvider` adapter | Binding (doc 00 §3) |
| C2 | `whatsapp_billing_mode = merchant_direct_meta` is the only mode at launch; `platform_wallet` only after BSP/Solution Partner route (P3) | Binding (doc 00 §3, §4) |
| C3 | Public copy: "You pay Meta directly, we add nothing." Never "0% markup" until wallet route exists | Binding (doc 00 §3) |
| C4 | Three consent purposes only: `marketing`, `transactional`, `service`, stored per contact × channel × purpose | Binding (doc 00 §6.1) |
| C5 | Transactional consent may be **derived** from an order placed with a phone/email + checkout notice | **OPEN — counsel** |
| C6 | Every send passes one **pre-send gate** (consent → suppression → window/category → quiet hours → frequency cap → template status → channel health) | Proposed here, used by doc 08 |
| C7 | STOP / opt-out keywords processed in P1 (minimal inbound), no shared inbox UI | Binding (doc 00 §4) |
| C8 | Email in P1 via SES (ap-south-1) or Resend behind `EmailProvider` adapter; merchant's own sending domain with SPF/DKIM/DMARC required before any marketing email | Proposed |
| C9 | SMS is P2, merchant's own DLT entity/headers/templates via an aggregator adapter | Binding (doc 00 §2, §4) |
| C10 | Erasure / pseudonymisation hashing = **HMAC-SHA256 with per-workspace KMS-derived key** | Binding (doc 00 §6.2) |
| C11 | Default marketing quiet hours 21:00–09:00 contact-local time; SMS promotional fixed to legal window | Proposed (DEFAULT, configurable) |
| C12 | Default marketing frequency cap: 2 per contact per channel per 24h, 5 per 7 days (configurable) | Proposed (DEFAULT) |

---

## 2. Channel roadmap at a glance

| Channel | Phase | Route | Merchant brings | We store |
|---|---|---|---|---|
| WhatsApp | P1 | Meta Cloud API, Tech Provider, Embedded Signup | Facebook login, business portfolio, phone number, payment method in Meta | `channel_accounts` (WABA id, phone number id), `provider_credentials` (business token, encrypted) |
| Email | P1 | SES ap-south-1 or Resend via adapter | A domain they control; DNS access | `channel_accounts` (domain, from addresses, DKIM state) |
| SMS | P2 | DLT-registered aggregator via adapter | DLT entity (PE-ID), headers, approved templates, aggregator account (or ours) | `channel_accounts` (sender headers), `provider_credentials`, `templates` (DLT template ids) |
| RCS | P3 | Aggregator / Google RBM partner | Verified brand agent | `channel_accounts` |
| Instagram DM | P3 | Meta Messenger Platform / IG API | IG professional account linked to FB page | `channel_accounts` |
| Web push | P3 | VAPID / service worker on storefront | Theme app extension consent | `channel_accounts` |
| AI voice | P3 | Voice provider adapter | Caller ID, telecom compliance | `channel_accounts` (needs telecom/DND counsel first — doc 00 §8) |

Competitor context: unified Email + SMS + RCS + WhatsApp in one journey builder was seen only at Kwik, Retner and BiteSpeed [DIGEST §15.6][CONFIRMED]. Retner lists 7 channels incl. DLT SMS, RCS, IG DM, push, AI voice [DIGEST §2][CONFIRMED]. Our P1 is deliberately WhatsApp + Email; we do not claim channel parity at launch.

---

## 3. WhatsApp (P1)

### 3.1 Route and architecture

```mermaid
flowchart LR
  subgraph Merchant
    FB[Facebook login + Business Portfolio]
    PH[Phone number]
  end
  subgraph PLATFORM
    UI[Onboarding wizard - Next.js]
    API[App API - Vercel]
    ADP[WhatsAppProvider adapter]
    TD[Trigger.dev workers]
    ING[ingress project - Vercel\nDB role app_ingress]
    DB[(Supabase Postgres\nchannel_accounts, provider_credentials,\ntemplates, template_versions, messages,\nmessage_events, message_charges,\ninbound_messages, inbound_events)]
    KMS[AWS KMS ap-south-1]
  end
  subgraph Meta
    ES[Embedded Signup popup]
    GA[Graph API / Cloud API]
    WH[Webhooks]
  end
  UI -->|launch| ES
  ES -->|code + waba_id + phone_number_id| API
  API -->|exchange code -> business token| GA
  API -->|encrypt token| KMS
  API --> DB
  TD --> ADP --> GA
  WH -->|POST signed| ING -->|insert raw| DB
  TD -->|process inbound_events| DB
```

Adapter interface (planned, TypeScript sketch):

```ts
interface WhatsAppProvider {
  kind: 'meta_cloud' | 'bsp_gupshup' | 'bsp_360dialog';     // BSP kinds are P3
  sendTemplate(acct: ChannelAccountRef, to: E164, tpl: TemplateSend, opts: SendOpts): Promise<ProviderSendResult>;
  sendSession(acct: ChannelAccountRef, to: E164, body: SessionMessage, opts: SendOpts): Promise<ProviderSendResult>;
  submitTemplate(acct: ChannelAccountRef, tv: TemplateVersionPayload): Promise<ProviderTemplateRef>;
  syncTemplates(acct: ChannelAccountRef): AsyncIterable<ProviderTemplateState>;
  getAccountHealth(acct: ChannelAccountRef): Promise<AccountHealth>;   // quality, tier, display name, status
  parseWebhook(raw: InboundEventRow): NormalisedEvent[];               // statuses, inbound msgs, template + account updates
  verifyWebhookSignature(headers: Headers, rawBody: Buffer): boolean;
}
```

Everything outside the adapter speaks normalised types (`messages.status`, `message_events.type`). This is what makes the BSP swap (§3.11) a configuration change rather than a rewrite.

### 3.2 Prerequisites on our side (one-time, owner action)

These must be complete before the first merchant can onboard. Lead time is outside our control — start immediately.

| # | Step | Owner | Notes |
|---|---|---|---|
| P-1 | Decide the **legal entity** that contracts with Meta | Owner | Doc 00 §8 flags the owner's agency is a sole proprietorship. Meta business verification needs a registered business identity [EXT-VERIFY]. Blocking. |
| P-2 | Create Meta Business Portfolio for PLATFORM, complete **business verification** | Owner | Documents: registration certificate, GST, address proof [EXT-VERIFY]. |
| P-3 | Create a Meta app (type Business), add WhatsApp product | Eng | Separate apps for staging and production recommended. |
| P-4 | Apply to become a **Tech Provider** (Meta's partner track for ISVs onboarding their own customers) | Owner + Eng | Includes app review for advanced access to `whatsapp_business_management`, `whatsapp_business_messaging` and `business_management` permissions [EXT-VERIFY]. Needs a screencast of the flow and a privacy policy URL. |
| P-5 | Configure **Embedded Signup** (Facebook Login for Business configuration id, solution/feature types) | Eng | [EXT-VERIFY] current config options, incl. "coexistence" (onboard a number already on WhatsApp Business app). |
| P-6 | Subscribe app to webhooks: `messages`, `message_template_status_update`, `message_template_quality_update`, `template_category_update`, `phone_number_quality_update`, `phone_number_name_update`, `account_update`, `account_review_update`, `business_capability_update` | Eng | Field names [EXT-VERIFY]. Endpoint lives in the `ingress` project (doc 00 §6.5). |
| P-7 | Publish privacy policy, terms, DPA, sub-processor list | Owner + doc 10 | Required by app review and DPDP. Retner lacks a separate DPA/sub-processor list [DIGEST §2][CONFIRMED] — we will not. |
| P-8 | Confirm **INR billing** question (§0) | Owner | URGENT. |

### 3.3 Merchant onboarding via Embedded Signup — steps

```mermaid
sequenceDiagram
  autonumber
  actor M as Merchant (Owner/Admin role)
  participant UI as PLATFORM onboarding UI
  participant ES as Meta Embedded Signup
  participant API as PLATFORM API
  participant G as Meta Graph API
  participant DB as Postgres
  M->>UI: Click "Connect WhatsApp"
  UI->>ES: FB.login with config_id (popup)
  M->>ES: Log in, pick/create Business Portfolio
  M->>ES: Pick/create WABA, enter display name, category, phone
  ES->>M: OTP to phone (SMS/voice)
  M->>ES: Enter OTP
  ES-->>UI: message event: waba_id, phone_number_id + auth code
  UI->>API: POST /channels/whatsapp/complete {code, waba_id, phone_number_id}
  API->>G: Exchange code for business integration system user token
  API->>DB: provider_credentials (AES-256-GCM, per-workspace KMS data key)
  API->>G: Subscribe our app to WABA webhooks (subscribed_apps)
  API->>G: Register phone number (Cloud API) with 6-digit 2-step PIN
  API->>G: Read WABA + phone fields (name_status, quality_rating, messaging limit, currency, account_review_status)
  API->>DB: channel_accounts row (status=connected or pending_review)
  API-->>UI: Show health card + next steps (payment method in Meta, templates)
  UI->>M: Step 2 - install prebuilt template pack (submit for approval)
```

Step-by-step with failure handling:

| Step | What happens | Stored | Failure / edge case | Our handling |
|---|---|---|---|---|
| 1 | Merchant opens wizard. RBAC: only `owner`/`admin` may connect channels. | `audit_logs` entry `channel.connect.started` | Merchant is not admin of their Facebook Business Portfolio | Show help text: "Ask the portfolio admin to do this step or grant you admin access." |
| 2 | Embedded Signup popup | — | Popup blocked | Detect, show "allow popups" instruction. |
| 3 | Merchant chooses existing or new WABA | — | Number already on WhatsApp consumer/Business app | Offer: (a) coexistence flow if available for their number [EXT-VERIFY], or (b) delete account from app first (loses chat history on app). Explain clearly. |
| 4 | OTP verification | — | OTP not received | Retry with voice call option inside popup. |
| 5 | Popup returns `code`, `waba_id`, `phone_number_id` via `message` event | session-scoped temp | Merchant closes popup mid-way | Wizard resumable; we poll `GET /me/businesses` only with a valid token — otherwise ask to restart. |
| 6 | Server exchanges code for token | `provider_credentials` (encrypted) | Code expired (short life) [EXT-VERIFY] | Restart signup; idempotent by `waba_id`. |
| 7 | Subscribe app to WABA webhooks | `channel_accounts.webhook_subscribed_at` | API error | Retry 3× with backoff; health card shows "webhooks not connected" (blocking for journeys). |
| 8 | Register phone number with Cloud API + 2-step verification PIN | PIN encrypted in `provider_credentials` | Number already registered with another provider/BSP | Show "migrate from other provider" guide; requires the merchant to disable 2FA at old BSP [EXT-VERIFY]. |
| 9 | Read health fields | `channel_accounts` columns | Display name `PENDING_REVIEW` / `DECLINED` | Allow template submission; block sending until name approved? → Meta allows sending with pending name in some cases [EXT-VERIFY]; we show a warning, do not block. |
| 10 | Payment method check | `channel_accounts.meta_payment_status` (best-effort) | No payment method on WABA | Template messages beyond any free allowance will fail with a payment error [EXT-VERIFY]. Show blocking banner "Add payment method in Meta Business Manager" with deep link. |
| 11 | Install template pack (§3.7) | `templates`, `template_versions` | Rejections | See lifecycle. |

Onboarding time ESTIMATE: Embedded Signup portion 5–10 min; doc 09's p50 for full onboarding ≈ 26 min, and the "live in 30 min" promise is split into **M1 armed** (journey active, waiting on template approval) and **M2 first message delivered** [DIGEST §17][INFERRED from prior session]. Template approval time is Meta's, not ours, so marketing copy must not promise M2 within 30 min.

Interakt limits merchants to 10 chats + 2 notifications/day before Meta business verification [DIGEST §3][CONFIRMED]. Meta itself applies lower limits to unverified businesses [EXT-VERIFY]; we will show the merchant's current limit from Meta rather than inventing our own.

### 3.4 `channel_accounts` fields needed for WhatsApp (input to doc 05)

| Column | Type | Source |
|---|---|---|
| `workspace_id` | uuid NOT NULL | tenancy |
| `channel` | enum `whatsapp|email|sms|rcs|instagram|push|voice` | — |
| `provider_kind` | enum `meta_cloud|bsp_gupshup|bsp_360dialog|ses|resend|sms_aggregator_x` | adapter |
| `external_account_id` | text | WABA id |
| `external_sender_id` | text | phone_number_id |
| `display_phone_e164` | text | Graph |
| `display_name`, `display_name_status` | text, enum `approved|pending_review|declined|none` | Graph + `phone_number_name_update` |
| `quality_rating` | enum `green|yellow|red|unknown` | Graph + `phone_number_quality_update` |
| `messaging_limit_tier` | text (e.g. `TIER_250`, `TIER_1K`, …, `UNLIMITED`) | Graph [EXT-VERIFY values] |
| `account_status` | enum `connected|pending_review|restricted|disabled|disconnected` | `account_update`, `account_review_update` |
| `whatsapp_billing_mode` | enum `merchant_direct_meta|platform_wallet` | doc 00 §3; default `merchant_direct_meta` |
| `billing_currency` | char(3) | WABA field [EXT-VERIFY] — see §0 |
| `meta_payment_status` | enum `ok|missing|unknown` | best-effort |
| `webhook_subscribed_at` | timestamptz | — |
| `health_checked_at` | timestamptz | hourly job |

Health history is requested as a new table `channel_account_status_events` (see §17) so we can show "quality dropped to yellow on 12 Jan after campaign X".

### 3.5 Display name

- The display name is reviewed by Meta against its display-name guidelines (must relate to the business, consistent with website/branding, no generic terms only, correct capitalisation, etc.) [EXT-VERIFY].
- Until approved, messages may show the phone number instead of the name; certain limits may stay low [EXT-VERIFY].
- Name changes trigger re-review; frequent changes are discouraged [EXT-VERIFY].
- **Our UX:** pre-check the name in the wizard with simple rules (length, not all caps, not only a generic word like "Shop", matches store name from `stores`), and show the merchant's website URL alongside as Meta will check consistency. Status updates arrive via `phone_number_name_update` webhook into `channel_account_status_events`.
- Official Business Account (blue/green tick) is a separate Meta process; we will link to it, not promise it.

### 3.6 Quality rating and messaging limits

**Quality rating** (Meta): Green (high), Yellow (medium), Red (low), driven by recent user feedback such as blocks, reports and stated block reasons [EXT-VERIFY].

**Messaging limits** (Meta): cap on business-initiated messages/conversations to unique users in a rolling 24h window. Historically tiers were 250 → 1K → 10K → 100K → unlimited, with automatic upgrade when the number uses a high share of its limit with good quality, and downgrade/flags on sustained low quality. Meta announced changes in 2025 (limits moving to business-portfolio level shared across numbers, and changes to the lowest tiers after verification) [EXT-VERIFY — must re-check current rules before building the limiter].

**Per-user marketing limits:** Meta also limits how many marketing templates a single WhatsApp user receives from all businesses in a period; sends beyond that fail with a specific error (historically 131049, "healthy ecosystem") [EXT-VERIFY]. Such failures are **not charged** [EXT-VERIFY] and must **not** be retried quickly.

**Template pacing:** Meta may pace a new/low-quality marketing template — holding part of a large send to observe feedback first [EXT-VERIFY]. Our campaign UI must show "Pacing by Meta" as a state, not as a failure.

Planned handling:

| Signal | Source | Action |
|---|---|---|
| Quality → Yellow | `phone_number_quality_update` | Banner on dashboard + email to admins; auto-reduce broadcast throughput by 50% (DEFAULT); suggest pausing low-performing marketing templates. |
| Quality → Red | same | Auto-pause **broadcast campaigns** (not transactional journeys) pending admin confirmation; show top templates by block rate. |
| Limit tier change | same / Graph poll | Update `channel_accounts.messaging_limit_tier`; recompute the campaign limiter. |
| Account restricted / disabled | `account_update` | Stop all sends on that account; mark journeys `blocked_channel`; notify admins; link to Meta appeal. |
| Template paused | `message_template_status_update` (PAUSED) | Mark `template_versions.status = paused`; journeys using it fail over to fallback (doc 08) or hold. |

**Our own limiter (Upstash Redis):** before each business-initiated send, increment a key `wa:limit:{workspace}:{phone_number_id}:{yyyymmddhh}` set and count **unique recipients in rolling 24h** (HyperLogLog or sorted set of hashed recipients). When ≥ 90% of tier, broadcasts are deferred; journey messages (cart/COD) get priority reserve of 10% (DEFAULT). Throughput to Meta per phone number is bounded too (Cloud API documents a per-number messages-per-second rate; default historically ~80 mps, upgradeable) [EXT-VERIFY].

### 3.7 Templates

#### 3.7.1 Categories

| Meta category | Meaning (short) | Typical PLATFORM uses | Consent purpose needed (§8) |
|---|---|---|---|
| `MARKETING` | Promotions, offers, re-engagement, anything not strictly utility or auth | Abandoned cart 1/2/3, browse abandonment, welcome with offer, broadcasts, COD-to-prepaid **with discount** | `marketing` |
| `UTILITY` | Specific, agreed transaction or account update triggered by user action | Order confirmation, COD confirmation, shipping/delivery updates, COD-to-prepaid **without incentive** (payment request for existing order) | `transactional` |
| `AUTHENTICATION` | One-time passcodes, fixed format, limited content | Not used in P1 (maybe P2 login-by-OTP for storefront) | `transactional` |

Meta may **re-categorise** a template (e.g. a "utility" template containing promotional content becomes marketing) and notifies via `template_category_update` [EXT-VERIFY]. Re-categorisation changes cost and **changes the consent purpose required**. Therefore:

- `template_versions.category` stores Meta's current category, and `template_versions.requested_category` stores what we asked for.
- When category changes from UTILITY → MARKETING, the pre-send gate automatically starts requiring `marketing` consent for that template. Journeys using it show a warning: "This message is now marketing; contacts without marketing consent will be skipped."
- Our template editor runs a **lint** before submission: flags words like "offer", "% off", "discount", "sale", "coupon" in a template requested as UTILITY.

#### 3.7.2 Components and limits

Header (text/image/video/document/location), body with numbered or named variables, footer, buttons (quick reply, URL, phone, copy code, flow) [EXT-VERIFY exact limits: body length, number of buttons, variable rules, media size]. Interakt documents interactive messages with 1,024 chars, 3 buttons, 10 list items [DIGEST §3][CONFIRMED] — those are Interakt's surfaced limits, not Meta's full template limits; we will read limits from Meta's current docs.

Rules we enforce in the editor (DEFAULT, safe side):
- Variables cannot be at the very start or end of body, and cannot be adjacent with no text between [EXT-VERIFY].
- Sample values required for every variable and for media headers.
- URL buttons use our short-link domain with a dynamic suffix (for click tracking, doc 14) — the base URL must be fixed in the template, dynamic part as variable [EXT-VERIFY].
- Marketing templates get an auto-added footer "Reply STOP to unsubscribe" **and** a quick-reply button "Stop promotions" (DEFAULT ON; merchant may remove the button but not the footer). Meta also offers its own marketing opt-out button type [EXT-VERIFY]; if available we prefer it.
- Language: one `template_versions` row per language (`en`, `hi`, `en_IN` etc.). Hinglish copy is submitted as `en` or `en_IN`.

#### 3.7.3 Approval lifecycle

```mermaid
stateDiagram-v2
  [*] --> draft
  draft --> submitting: user clicks Submit (lint passed)
  submitting --> pending: Meta accepted request
  submitting --> draft: API validation error (shown inline)
  pending --> approved: status_update APPROVED
  pending --> rejected: status_update REJECTED (+reason)
  rejected --> draft: user edits -> new template_version
  rejected --> in_appeal: user appeals via Meta
  in_appeal --> approved
  in_appeal --> rejected
  approved --> paused: quality low (PAUSED)
  paused --> approved: pause ends / quality recovers
  approved --> disabled: repeated low quality (DISABLED)
  approved --> recategorised: template_category_update
  recategorised --> approved
  approved --> pending_deletion: user deletes
  pending_deletion --> [*]
```

Rules:
- **`template_versions` are immutable once submitted.** Editing an approved template creates a new `template_versions` row and a new submission (Meta allows limited edits of approved templates [EXT-VERIFY]; we treat any edit as a new version so journeys pinned to a version are never silently changed — doc 08 §3).
- Template name in Meta = `p_{slug}_{shortid}` to avoid collisions across re-submissions; Meta blocks reusing a deleted name for a period [EXT-VERIFY].
- Sync job (Trigger.dev, every 15 min + on webhook) reconciles `templates` with Meta's list, catching changes made directly in WhatsApp Manager.
- Rejection reasons are mapped to plain-English fixes (e.g. "variable formatting", "promotional content in utility", "policy violation") in the UI.
- Approval time: often minutes, can be up to 24–48h [EXT-VERIFY]. UI shows "submitted at" and the merchant can keep building the journey (M1 "armed").

#### 3.7.4 Prebuilt template pack (P1)

Submitted at onboarding, in English and Hindi (merchant may untick):

| Key | Category requested | Used by (doc 08 playbook) | Buttons |
|---|---|---|---|
| `cart_reminder_1` | MARKETING | cart_abandonment step 1 | URL (resume checkout), QR "Stop promotions" |
| `cart_reminder_2_offer` | MARKETING | cart step 2 | URL, QR stop |
| `cart_reminder_3_last` | MARKETING | cart step 3 | URL, QR stop |
| `browse_reminder` | MARKETING | browse_abandonment | URL, QR stop |
| `welcome_offer` | MARKETING | welcome | URL, QR stop |
| `order_confirmed` | UTILITY | order_status | URL (track) |
| `cod_confirm` | UTILITY | cod_confirmation | QR "Confirm order", QR "Cancel order", QR "Change address" (P2 handling) |
| `cod_confirm_reminder` | UTILITY | cod_confirmation (timeout reminder) | same |
| `cod_to_prepaid_link` | UTILITY (no incentive) **or** MARKETING (with incentive) — two variants | cod_to_prepaid | URL (payment link) |
| `order_shipped` | UTILITY | order_status | URL (track) |
| `out_for_delivery` | UTILITY | order_status | — |
| `order_delivered` | UTILITY | order_status | — |
| `optout_confirm` | session text (not a template) | STOP handler (§4) | QR "Resubscribe" |

### 3.8 24-hour customer service window

Rule [EXT-VERIFY]: when a user messages the business, a **customer service window** of 24 hours opens (refreshed by each new user message). Inside it, the business may send free-form (non-template) messages. Outside it, only approved templates may be sent. Entry from Click-to-WhatsApp ads or Page CTA opens a longer free entry point window (historically 72h) [EXT-VERIFY].

Implementation:
- `contacts` gets (or a per-channel-account child table gets) `wa_last_inbound_at` per `(workspace_id, contact_id, channel_account_id)`. Requested as columns on `contact_identities` (WhatsApp identity row) — see §17.
- Pre-send gate: if message is `session` (free-form) and `now() - wa_last_inbound_at > 24h` → **reject** with `window_closed`; journey node falls back to its template variant if configured.
- P1 uses session messages only for: STOP confirmation, COD button acknowledgements ("Thanks, your order is confirmed"), and simple auto-replies. All journey sends default to templates.
- Utility templates sent within an open window are free under the per-message model [EXT-VERIFY] — the cost estimator (§3.9) uses the window state.

### 3.9 Pricing model (per message) [EXT-VERIFY]

As understood by the team (must verify against Meta's current pricing page and rate card before any number is shown in product):

- From mid-2025 Meta moved from per-conversation to **per-message pricing for template messages**: each delivered template is charged by **category** (marketing / utility / authentication) and **recipient market** (India rate for +91 numbers) [EXT-VERIFY].
- **Service** (non-template replies inside the customer service window) are free [EXT-VERIFY].
- **Utility templates inside an open customer service window** are free [EXT-VERIFY].
- **Volume tiers**: utility and authentication rates decrease with monthly volume per business [EXT-VERIFY].
- Charges occur on **delivery**, not on send; failed messages are not charged [EXT-VERIFY].
- Status webhooks carry a `pricing` object (billable flag, pricing model, category) [EXT-VERIFY] — we use that as the source of truth for `message_charges`, not our estimate.

Planning rates (HYPOTHESIS, doc 00 §5): marketing ₹0.8631/msg (Retner's list) with sensitivity at ₹0.9926 (Gallabox docs) [DIGEST §9][CONFIRMED]; utility ~₹0.145 (AiSensy published) [DIGEST §5][CONFIRMED]. Interakt publishes ₹0.970/0.958/0.949 marketing and ₹0.160/0.150/0.140 utility by plan [DIGEST §3][CONFIRMED] — these include Interakt's own markup or pass-through structure; they are not Meta's rate card. AiSensy publishes ₹1.09 marketing [DIGEST §5][CONFIRMED]. The spread (₹0.86–1.09) is exactly why we must quote Meta's own rate card, versioned and dated.

**How we record cost** (`message_charges`, canonical, doc 00 §6.4):

| Column | Meaning |
|---|---|
| `workspace_id`, `message_id` | composite FK to `messages` |
| `channel` | whatsapp/email/sms |
| `pricing_category` | marketing/utility/authentication/service/email/sms_promo/sms_trans |
| `billable` | bool (from provider) |
| `estimated_amount_minor`, `actual_amount_minor`, `currency` | estimate at send; actual from provider/invoice reconciliation when available |
| `rate_card_version` | id of our stored Meta rate card snapshot |
| `billed_by` | `meta_direct` (merchant pays Meta) / `platform_wallet` / `email_included` / `sms_aggregator` |
| `wallet_ledger_id` | null when `billed_by = meta_direct` |

With `merchant_direct_meta`, rows exist only for **analytics/ROI** (doc 14) — no wallet debit. Doc 13 owns the wallet debit logic for `platform_wallet`.

### 3.10 `whatsapp_billing_mode` handling

| Aspect | `merchant_direct_meta` (P1 default) | `platform_wallet` (P3, BSP/Solution Partner route only) |
|---|---|---|
| Who Meta bills | Merchant (their payment method on WABA) | Our BSP / Solution Partner, who bills us |
| Merchant needs in Meta | Payment method on WABA | None (credit line shared by partner) [EXT-VERIFY] |
| Our wallet debit | None | Debit `wallet_ledger` per delivered billable message |
| Pre-send check | `meta_payment_status != missing` (best-effort) | Wallet balance ≥ estimated cost × batch (doc 13) |
| `message_charges.billed_by` | `meta_direct` | `platform_wallet` |
| Public copy | "You pay Meta directly, we add nothing" | Only after verified: our markup statement (could be 0% if contract allows) |
| Failure when no funds | Meta returns payment error → mark `failed` reason `meta_payment` | We block before send → `skipped` reason `wallet_low` |
| Mode switch | — | Requires migrating WABA to partner's credit line; one workspace at a time; audited |

The field lives on `channel_accounts` (per WABA), not on `workspaces`, so a workspace with two WABAs could in future run mixed modes.

### 3.11 BSP swap path

Why we may need it: (a) wallet billing (`platform_wallet`), (b) if Tech Provider approval is slow or refused, (c) SMS/RCS bundles from the same partner, (d) support escalation access.

Swap steps (planned):
1. Implement `bsp_*` adapter satisfying the same interface (§3.1). Contract-test against recorded payloads (doc 11 tiers: simulator, recorded payloads, live sandbox).
2. Feature flag `wa_provider_kind` per workspace (`feature_flags`).
3. For an existing merchant: number migration from our Tech Provider app to the BSP (Meta supports migrating numbers between providers, keeping display name/quality/templates in some cases) [EXT-VERIFY]. Templates may need re-sync under the new WABA.
4. Webhook path: BSP posts to `ingress` at `/hooks/wa/{provider_kind}/{channel_account_id}` with that BSP's signature scheme; adapter's `parseWebhook` normalises.
5. Dual-run window: inbound from both, outbound only via new provider after cutover timestamp stored in `channel_accounts`.
6. Rollback: reverse migration (Meta lead time applies) [EXT-VERIFY].

ESTIMATE: 3–4 engineer-weeks per BSP adapter including contract tests.

### 3.12 Webhook processing (WhatsApp)

```mermaid
flowchart TD
  A[Meta POST /hooks/wa/meta] --> B{Verify X-Hub-Signature-256\nwith app secret}
  B -- bad --> R[401, count metric]
  B -- ok --> C[INSERT inbound_events\nrole app_ingress\nprovider, dedupe_key, raw jsonb]
  C --> D[200 OK fast < 1s]
  C -. trigger .-> E[Trigger.dev task process_inbound_event\nidempotency key = dedupe_key]
  E --> F{type}
  F -- status --> G[upsert messages.status\ninsert message_events\nupsert message_charges.actual]
  F -- inbound message --> H[insert inbound_messages\nupdate wa_last_inbound_at\nkeyword + button router §4 / doc 08]
  F -- template status/category/quality --> I[update template_versions\nnotify]
  F -- account/phone quality --> J[update channel_accounts\ninsert channel_account_status_events]
```

- `dedupe_key` = provider message id + status (+ timestamp) for statuses; provider message id for inbound. Meta can deliver duplicates and out of order [EXT-VERIFY]. Status transitions are monotonic: `queued < sent < delivered < read`; `failed` can override `sent` but not `read`. We store every event in `message_events` but only advance `messages.status` forward.
- Webhook handlers never call Meta synchronously.

### 3.13 Error classes (WhatsApp) — handling table

| Class | Examples (codes [EXT-VERIFY]) | Retry? | Effect |
|---|---|---|---|
| Throttling / rate limit | per-number throughput, too many requests | Yes, exponential backoff with jitter, max 6 tries over ~30 min | Campaign slows |
| Per-user marketing limit | "healthy ecosystem" style error | **No immediate retry**; optional single retry after 24h for journeys if still relevant | `failed` reason `meta_user_limit` |
| Recipient not on WhatsApp / invalid | invalid number | No | `failed` reason `not_whatsapp_user`; flag identity `wa_unreachable_at` |
| Window closed | re-engagement required | No; fallback to template | `failed` reason `window_closed` |
| Template issues | paused, disabled, param mismatch | No | Alert merchant; journey holds |
| Payment | WABA payment issue | No | Banner; pause marketing sends |
| Account restricted | policy | No | Stop all; alert |
| Transient 5xx | — | Yes | — |

### 3.14 Competitor notes relevant to WhatsApp setup

- Interakt: Shopify abandoned checkout fires after 15 min; one ongoing campaign per event [DIGEST §3][CONFIRMED]. We default first cart reminder at 30 min, consistent with Kwik's shown 30-min delay [DIGEST §1][CONFIRMED]; doc 08 allows multiple journeys per trigger with re-entry rules.
- Bik requires ₹10,000 minimum wallet recharge [DIGEST §8][CONFIRMED]; Retner charges wallet even during trial [DIGEST §2][CONFIRMED]. With `merchant_direct_meta` we have no wallet for WhatsApp at all.

---

## 4. Opt-out / STOP keyword handling (P1, minimal inbound)

### 4.1 Triggers that count as an opt-out

| Trigger | Channel | Scope of withdrawal (DEFAULT) |
|---|---|---|
| Exact/trimmed text match (case-insensitive) of: `STOP`, `STOP ALL`, `UNSUBSCRIBE`, `OPT OUT`, `OPTOUT`, `CANCEL ALERTS`, `END`, `QUIT`, Hindi/Hinglish: `रुको`, `बंद करो`, `बंद`, `band karo`, `band`, `mat bhejo`, `nahi chahiye` | WhatsApp, SMS (P2) | `marketing` on that channel |
| `STOP ALL` / `STOP EVERYTHING` / `सब बंद` | WhatsApp, SMS | `marketing` + `transactional` on that channel (service stays: they can still talk to us) |
| Quick-reply button payload `optout:marketing` ("Stop promotions") or Meta's marketing opt-out button | WhatsApp | `marketing` on WhatsApp |
| Email `List-Unsubscribe` one-click POST or footer link | Email | `marketing` on email (from that workspace) |
| Email spam complaint (feedback loop) | Email | `marketing` on email + suppression (§5.6) |
| User blocks business number / reports spam | WhatsApp | We cannot always see blocks; Meta reflects it in quality [EXT-VERIFY]. If a "report" signal reaches us, treat as `marketing` withdrawal. |
| Merchant/agent manual action in contact page | any | chosen purposes; `actor = user:{id}` |
| API call `POST /contacts/{id}/consents` with `status=withdrawn` | any | per payload |

Matching rules:
- Normalise: trim, collapse whitespace, strip punctuation and emojis, lowercase; Devanagari kept as-is.
- **Exact whole-message match** for single words (`stop`), and "starts with" match for phrases (`stop sending`, `please stop`). We do **not** opt out on a word inside a longer sentence like "don't stop the delivery" — ambiguous messages go to `inbound_messages` with flag `possible_optout` for P2 inbox review. False positives harm transactional delivery; false negatives harm compliance. DEFAULT errs toward opt-out for marketing only.
- Keyword list is per workspace editable (add-only for the defaults; defaults cannot be removed).

### 4.2 Processing flow

```mermaid
sequenceDiagram
  autonumber
  participant U as Customer
  participant M as Meta
  participant I as ingress
  participant T as Trigger.dev
  participant DB as Postgres
  U->>M: "STOP"
  M->>I: webhook messages
  I->>DB: inbound_events (raw)
  I-->>M: 200
  T->>DB: inbound_messages + wa_last_inbound_at
  T->>T: keyword router -> optout(marketing, whatsapp)
  T->>DB: consent_events (withdrawn, source=keyword, actor=contact, raw text, message id)
  T->>DB: consents (marketing/whatsapp -> withdrawn_at=now)
  T->>T: cancel active marketing journey enrollments on WhatsApp (doc 08 §6)
  T->>M: session message optout_confirm (window is open because user just wrote)
  T->>DB: audit_logs, outbound webhook contact.consent_withdrawn (doc 06)
```

- Confirmation text (DEFAULT, editable): "You won't get offers from {brand} on WhatsApp anymore. Order updates will still come. Reply START to subscribe again." Plus quick-reply "Resubscribe".
- Re-subscribe: `START`, `SUBSCRIBE`, `UNSTOP`, `shuru`, button payload `optin:marketing` → new `consent_events` row `granted`, `source=keyword`, with the **current notice_version** shown in the confirmation message (the confirmation carries a link to the notice).
- Processing SLO: opt-out effective within **60 seconds** of webhook receipt (p99), and any marketing send already queued for that contact is re-checked by the pre-send gate at dispatch time, so a queued broadcast won't go out after STOP.
- Opt-out is **per workspace** (brand). A customer who stops Brand A is not opted out of Brand B, even if both use PLATFORM. We never share consent across workspaces.

---

## 5. Email (P1)

### 5.1 Provider and architecture

- `EmailProvider` adapter: `ses` (Amazon SES, ap-south-1, Mumbai — data residency friendly) or `resend`. DEFAULT choose SES for cost at scale; Resend for faster DX in early dev. Decision owned by doc 04/12; this doc is provider-neutral.
- Event intake: SES → configuration set → SNS/EventBridge → `ingress` (`/hooks/email/ses`) → `inbound_events`. Resend → signed webhook → same path [EXT-VERIFY event types].
- Each workspace gets its own sending identity (domain). Shared PLATFORM domain only for system mail (invites, password reset), never for merchant marketing.
- SES sandbox: new SES accounts start in sandbox and need production access request [EXT-VERIFY]. Owner action in week 1.

### 5.2 Domain verification (merchant)

Wizard steps:
1. Merchant enters sending domain. Recommend a **subdomain** (e.g. `mail.brand.in`) to isolate reputation from corporate email.
2. We generate DNS records:
   - **DKIM**: 3 CNAMEs (SES Easy DKIM) or TXT key (Resend) [EXT-VERIFY formats].
   - **SPF**: for custom MAIL FROM subdomain (e.g. `bounce.mail.brand.in`), `TXT "v=spf1 include:amazonses.com ~all"` + MX record for the MAIL FROM domain [EXT-VERIFY]. This gives SPF alignment with the From domain (relaxed alignment).
   - **DMARC**: if the organisational domain has no DMARC record, we instruct `_dmarc.brand.in TXT "v=DMARC1; p=none; rua=mailto:dmarc@brand.in"` as a minimum, and recommend moving to `quarantine` after monitoring.
3. "Verify" button polls provider verification status; also a nightly re-check job (DNS can be removed later).
4. Channel is `connected` only when DKIM verified **and** DMARC record exists **and** SPF or DKIM aligned. Marketing email is blocked until then; transactional email may use a PLATFORM-shared fallback only if merchant opts in (OPEN — doc 10 may forbid for reputation reasons).

```mermaid
flowchart LR
  A[Enter domain] --> B[Generate DKIM/SPF/MAIL FROM/DMARC records]
  B --> C[Merchant adds DNS]
  C --> D{Verify}
  D -- DKIM ok + DMARC present --> E[connected]
  D -- missing --> F[show which record failed + copy buttons]
  F --> C
  E --> G[Nightly recheck]
  G -- record removed --> H[degraded: block marketing, alert]
```

### 5.3 Bulk-sender rules (Gmail / Yahoo / Microsoft) [EXT-VERIFY]

As understood (rules effective from 2024 for Gmail/Yahoo; Microsoft Outlook consumer from 2025) for senders of roughly 5,000+ messages/day to their users:

| Requirement | Our implementation |
|---|---|
| SPF and DKIM both set up; DMARC published (at least `p=none`) | Enforced in §5.2 before marketing |
| From-domain alignment with SPF or DKIM | Custom MAIL FROM + DKIM on From domain |
| One-click unsubscribe (RFC 8058) for marketing | `List-Unsubscribe` + `List-Unsubscribe-Post: List-Unsubscribe=One-Click` headers (§5.4) |
| Honour unsubscribes within 2 days | Ours: immediate (< 60s) |
| Spam complaint rate below 0.3% (target < 0.1%) in Postmaster Tools | Per-workspace complaint-rate monitor; auto-pause marketing email at 0.2% over 7 days (DEFAULT) |
| Valid forward and reverse DNS, TLS | Provider handles |
| RFC 5322 compliant messages | Template renderer validation |

We apply these rules to **all** merchants regardless of volume — simpler and protects shared IP pools.

### 5.4 Unsubscribe headers and footer

- Every **marketing** email carries:
  - `List-Unsubscribe: <https://u.{platform-domain}/e/{token}>, <mailto:unsub+{token}@{bounce-domain}>`
  - `List-Unsubscribe-Post: List-Unsubscribe=One-Click`
  - Footer: physical address of merchant (from `stores`/workspace settings), reason for receiving, visible unsubscribe link, link to the merchant's privacy notice.
- `{token}` = signed, opaque (HMAC with workspace key, contains message id) — no raw email in URL.
- POST to the one-click URL must work without cookies or a confirmation page; GET shows a small preference page (marketing on/off; P2: topics).
- **Transactional** emails (order/shipping) carry no List-Unsubscribe by default, but include a "manage notifications" link (counsel-OPEN whether transactional opt-out must be offered).

### 5.5 Bounces

| Event | Classification | Action |
|---|---|---|
| Hard bounce (5xx permanent: user unknown, domain not found) | `bounce_permanent` | Add email to `suppression_list` reason `hard_bounce`, scope workspace, all purposes |
| Soft bounce (mailbox full, temporary) | `bounce_transient` | Count; after 3 soft bounces in 30 days → suppress reason `soft_bounce_repeated` for 30 days |
| Block / policy bounce (sender reputation) | `bounce_block` | Do not suppress the recipient; alert workspace; feed reputation monitor |
| Delivery delay | `deferred` | No action |

### 5.6 Complaints

- Feedback loop (FBL) complaints arrive via SES/Resend events [EXT-VERIFY: Gmail does not send per-message FBL to senders; Yahoo/Outlook do via providers].
- Action: `consent_events` withdrawn (`marketing`, `email`, `source=complaint`), `suppression_list` reason `complaint` (marketing scope), cancel marketing email enrollments.
- Rates monitored per workspace (complaints / delivered, 7-day rolling). Over **0.1%** → warning; over **0.2%** → auto-pause marketing email, admin must review list source (DEFAULT thresholds).
- SES account-level: AWS may review/pause the whole SES account at high bounce (>~5%) or complaint (>~0.1%) rates [EXT-VERIFY] — one bad merchant can hurt all. Hence per-workspace auto-pause is mandatory, and new workspaces get a **warm-up schedule** (DEFAULT: day 1 max 500 marketing emails, doubling daily if bounce < 2% and complaint < 0.1%).
- Dedicated IPs: P2 option for Scale/Enterprise; shared pool at launch.

### 5.7 `suppression_list` semantics (all channels)

| Column | Notes |
|---|---|
| `workspace_id` | NOT NULL — suppression is per workspace. A global platform-level list (`workspace_id` = system workspace) holds addresses that hard-bounced repeatedly across many workspaces and known spam traps — OPEN (privacy review). |
| `channel` | whatsapp/email/sms |
| `identity_hmac` | HMAC-SHA256(per-workspace KMS-derived key, normalised identity) — used so suppression **survives erasure** of the contact (§11) |
| `identity_plain` | nullable; present while contact not erased (helps support) |
| `reason` | `hard_bounce`, `soft_bounce_repeated`, `complaint`, `optout_keyword`, `manual`, `erasure`, `invalid_number`, `dnd` (SMS) |
| `scope` | `marketing` or `all` |
| `expires_at` | null = permanent |
| `created_at`, `actor` | — |

Gate rule: a send is blocked if any active row matches `(workspace_id, channel, identity_hmac)` with `scope = all` or `scope = marketing` and message purpose is marketing.

Why suppression is separate from consent: consent records what the person agreed to; suppression records deliverability/safety facts (bounces, invalid numbers) and survives erasure. A contact can have marketing consent but a hard-bounced email — we still never send.

---

## 6. SMS (P2) — TRAI DLT

All rules in this section are [EXT-VERIFY]: TRAI's Telecom Commercial Communications Customer Preference Regulations (TCCCPR, 2018) and its amendments, plus operator DLT portal procedures, change often (major amendments in 2024–2025). Counsel or the chosen aggregator must confirm before build.

### 6.1 Concepts

| Concept | Meaning | Who owns in our model |
|---|---|---|
| **Principal Entity (PE)** | The brand sending SMS; registers on an operator DLT portal (Jio, Airtel, Vi, BSNL) and gets a PE-ID | Merchant (their own entity — doc 00 §2) |
| **Telemarketer (TM)** | Aggregator who delivers; must be linked to PE in DLT ("TM binding" / chain declaration) | Aggregator; PLATFORM may be registered as a TM-intermediary if required — OPEN |
| **Header (Sender ID)** | 6-character alphabetic for transactional/service; numeric for promotional | Merchant registers |
| **Content template** | Exact text with variables `{#var#}`, categorised; gets a template id | Merchant registers; we store DLT template id on `template_versions` |
| **Consent template** | For explicit-consent service messages | Merchant |
| **Categories** | Promotional; Transactional (banks/OTP-like, limited); Service-Implicit (order/delivery updates to existing customers); Service-Explicit (needs recorded consent) | Mapped below |
| **Scrubbing** | Operator checks every SMS: header, template match, variables, consent, DND preference — mismatches rejected | Operator |
| **URL / callback whitelisting** | Links in SMS must use whitelisted domains/URLs registered in DLT (TRAI direction effective late 2024) | Merchant must whitelist our short-link domain |
| **Header suffix** | Recent amendments introduce suffixes identifying message type (e.g. -P, -S, -T, -G) | Display only |

### 6.2 Mapping our purposes to DLT categories

| Our purpose | Message examples | DLT category | Time window | DND handling |
|---|---|---|---|---|
| `marketing` | Cart reminder, offers | Promotional | Only 10:00–21:00 [EXT-VERIFY] | Not delivered to DND-registered numbers (fully or by category preference) |
| `transactional` | Order confirmed, shipped, COD confirm | Service-Implicit | Any time (we still apply our own quiet hours DEFAULT for non-urgent) | Delivered despite DND |
| `transactional` (explicit opt-in required content) | Some updates requiring consent | Service-Explicit | Any time | Requires consent via consent template |
| `service` | Replies to customer queries | Service-Implicit | Any time | — |

Important: a cart reminder by SMS is **promotional**, so it cannot go to DND numbers and cannot go at night. Our gate pre-checks the window; DND scrubbing is the operator's, but we cache `dnd` rejections into `suppression_list` (reason `dnd`, scope `marketing`, expires 30 days) to avoid paying for repeated rejections.

### 6.3 Onboarding steps (P2)

1. Merchant confirms they have a DLT PE-ID (or we guide them to register — typically several days, needs GST/PAN/authorisation letter) [EXT-VERIFY].
2. Merchant registers headers and templates — we generate **exact template text** from our journey templates with `{#var#}` placeholders and a copy button, so the DLT text matches 100% (most rejections are mismatches).
3. Merchant enters PE-ID, header(s), template ids into PLATFORM; we store on `channel_accounts` / `template_versions.provider_template_ref`.
4. Merchant binds the aggregator as TM in DLT.
5. Test send to merchant's own number per template → mark `verified`.
6. Short-link domain whitelisted in DLT by merchant.

### 6.4 Pricing

SMS cost via aggregator, per segment (160 GSM-7 chars / 70 Unicode chars). Hindi SMS are Unicode → 2–3× segments. Billed to `platform_wallet` (doc 13) since we resell aggregator SMS, or merchant brings own aggregator credentials (`provider_credentials`) — OPEN (doc 13).

Competitors: Retner offers DLT SMS in Full Suite ₹10,000/mo [DIGEST §2][CONFIRMED]; Wati uses SMS only as fallback in Shopify automations [DIGEST §4][CONFIRMED].

---

## 7. Later channels (P3) — notes only

| Channel | Key constraints to research [EXT-VERIFY] | Our prep in P1 |
|---|---|---|
| RCS | Google RBM brand verification, carrier launch approvals; India operator support; fallback to SMS | `channel` enum includes `rcs`; journey send node is channel-generic |
| Instagram DM | 24h messaging window like WhatsApp; human-agent tag extends to 7 days; no cold outreach; comment-to-DM automations allowed | Consent model already per channel |
| Web push | Browser permission = consent record; VAPID keys; Safari specifics | Consent `source = web_push_permission` reserved |
| AI voice | TRAI rules for promotional calls (series numbers, DND), call recording consent; doc 00 §8 says telecom/DND counsel before P3 | Do not build without counsel |
| SMS fallback for WhatsApp failures | Needs DLT; only for `transactional` | Journey node `fallback_channel` field reserved (doc 08) |

---

## 8. Consent model — three purposes

### 8.1 Purposes (binding, doc 00 §6.1)

| Purpose | Definition | Legal basis idea [EXT-VERIFY, counsel] | Default state for new contacts |
|---|---|---|---|
| `marketing` | Promotional or re-engagement messages: offers, cart/browse reminders, welcome offers, broadcasts, back-in-stock, review requests (DEFAULT treat as marketing) | Consent under DPDP §6; channel opt-in required by Meta policy for WhatsApp [EXT-VERIFY] | **Not granted** unless captured |
| `transactional` | Messages about a specific order/transaction the customer started: order confirmation, COD confirmation, payment request for that order, shipping, delivery, returns/refunds | Consent captured at checkout **or** "legitimate use" under DPDP §7 for data voluntarily provided for a purpose [EXT-VERIFY] — **OPEN, counsel** | Derived from order (§8.4) — **OPEN** |
| `service` | Replies in a conversation the customer started (inside WhatsApp 24h window, email reply thread) | Customer-initiated | Granted on inbound, per conversation |

Stored **per contact × channel × purpose** in `consents` (current state) with full history in `consent_events` (append-only). Columns (input to doc 05; names from doc 00 §6.1):

`consents`: `workspace_id`, `contact_id`, `channel`, `purpose`, `status` (`granted|withdrawn|unknown`), `notice_version`, `source`, `actor`, `captured_at`, `withdrawn_at`, `last_event_id`.

`consent_events`: `workspace_id`, `id`, `contact_id`, `channel`, `purpose`, `action` (`grant|withdraw|derive|expire`), `notice_version`, `source`, `actor`, `evidence` jsonb (e.g. checkbox label text, IP, user agent, inbound message id, order id, import file id), `occurred_at`, `recorded_at`.

`source` enum (DEFAULT list): `shopify_checkout_marketing`, `shopify_customer_marketing_state`, `storefront_widget`, `whatsapp_keyword`, `whatsapp_button`, `ctwa_ad`, `email_link`, `order_derived`, `import_attested`, `api`, `manual_agent`, `complaint`, `bounce`, `erasure`.

`actor`: `contact`, `user:{id}`, `api_key:{prefix}`, `system:{job}`.

### 8.2 Which message types need which purpose

| Message type | Typical Meta category | Required purpose (on that channel) | Also checked |
|---|---|---|---|
| Abandoned cart 1/2/3 | MARKETING | `marketing` | quiet hours, frequency cap |
| Browse abandonment | MARKETING | `marketing` | same |
| Welcome (with offer) | MARKETING | `marketing` | same |
| Welcome (pure "thanks for subscribing", no offer) | MARKETING (Meta usually treats as marketing) [EXT-VERIFY] | `marketing` | same |
| Broadcast campaign | MARKETING | `marketing` | same |
| Order confirmation | UTILITY | `transactional` | not capped; dedupe per order |
| COD confirmation + reminder | UTILITY | `transactional` | transactional quiet hours (soft) |
| COD-to-prepaid **without** incentive (pay now link for your order) | UTILITY [EXT-VERIFY — Meta may classify as marketing] | `transactional` | — |
| COD-to-prepaid **with** discount/cashback | MARKETING | `marketing` | caps |
| Shipping / OFD / delivered | UTILITY | `transactional` | — |
| Review request after delivery | MARKETING (DEFAULT, conservative) | `marketing` | — |
| Back-in-stock (P2) | MARKETING | `marketing` | — |
| STOP confirmation, button acknowledgements, auto-replies | session (service) | `service` (window open) | window open |
| Agent replies (P2 inbox) | session | `service` | window open |
| OTP (P2) | AUTHENTICATION | `transactional` | — |

Rule of thumb in product copy: **"If it would make sense to send even if the customer never wanted offers, it's transactional. Anything that tries to sell is marketing."**

Note on cart recovery: competitors present cart recovery as a core flow [DIGEST §1, §2][CONFIRMED]. Under our model cart reminders require `marketing` consent on WhatsApp. That reduces the reachable audience versus sending to every checkout phone number. We accept this. Capture is made easy: Shopify checkout marketing checkbox (SMS/email consent states) [EXT-VERIFY: Shopify exposes `email_marketing_consent` and `sms_marketing_consent` on customers; there is no native "WhatsApp" consent field], a storefront WhatsApp opt-in widget (theme app extension), and post-purchase opt-in. **Whether Shopify SMS marketing consent can be treated as WhatsApp marketing consent is OPEN (counsel)** — DEFAULT: **no**, unless the checkout label explicitly names WhatsApp (merchant edits checkout text, we provide copy: "Send me offers and updates on WhatsApp/SMS").

### 8.3 Consent decision function (used by the pre-send gate)

```
requiredPurpose(message) =
  if message.kind == 'session' then 'service'
  else if template_version.category in ('MARKETING') then 'marketing'
  else 'transactional'          -- UTILITY, AUTHENTICATION

allowed(contact, channel, purpose) =
  purpose == 'service'       -> window_open(contact, channel)
  purpose == 'transactional' -> consents[c, ch, 'transactional'].status == 'granted'
                                 OR (workspace.allow_order_derived_transactional  -- OPEN, default ON pending counsel
                                     AND exists order for contact within 90 days with this phone/email)
                                 AND NOT withdrawn
  purpose == 'marketing'     -> consents[c, ch, 'marketing'].status == 'granted'
```

Withdrawn always wins. `unknown` = not allowed (except derived transactional, §8.4).

### 8.4 Transactional consent derived from orders — **OPEN (counsel)**

Doc 00 §6.1: transactional consent can be derived from an order placed with a phone number + checkout notice. Proposed mechanics:

1. Shopify `orders/create` (or checkout completed) arrives with phone/email.
2. If the store has confirmed in settings that its checkout shows a notice like "We'll send order updates on WhatsApp/SMS/email to this number" (`notice_version` registered by merchant, we provide default text), we insert `consent_events` `action=derive`, `purpose=transactional`, `channel=whatsapp` (and `email`), `source=order_derived`, `evidence={order_id, checkout_notice_version}`.
3. Scope: messages **about that order** and later orders. Expiry: none while relationship active; revisited on withdrawal.
4. If the merchant has **not** confirmed the checkout notice, we still derive (DEFAULT ON) but tag `evidence.notice_confirmed = false` and show a compliance warning on the consent dashboard — OPEN whether default should be OFF.
5. "STOP ALL" withdraws transactional; COD confirmation then cannot go on WhatsApp — the merchant's own fallback (call/IVR) must be used. We show this in the COD playbook UI.

Questions for counsel (listed in §16): is §7 "legitimate use" sufficient for order updates on WhatsApp; must the checkout notice name the channel; does Meta's opt-in policy require explicit WhatsApp opt-in even for utility [EXT-VERIFY — Meta's business policy requires opt-in before messaging; the form of opt-in is flexible].

### 8.5 Consent capture UX requirements (all sources)

- The opt-in text must name **the brand, the channel(s), and the kind of messages** ("offers and reminders on WhatsApp") and link to the notice.
- Pre-ticked boxes are not consent (DEFAULT; DPDP requires clear affirmative action [EXT-VERIFY]).
- Imports (CSV) require the uploader to pick a source and tick an attestation ("These contacts gave marketing consent for WhatsApp; I can show proof"). Imported consent stored with `source=import_attested`, `actor=user:{id}`, `evidence={file_id, row}`. Imported-without-attestation → `unknown`.
- Each `notice_version` is a stored text snapshot (requested table `consent_notices`, §17), so we can show exactly what the customer saw.

### 8.6 Consent flows diagram

```mermaid
flowchart TD
  subgraph Capture
    A1[Shopify checkout checkbox] --> CE
    A2[Storefront WA widget] --> CE
    A3[WA keyword START / button] --> CE
    A4[CTWA ad first message] --> CE
    A5[CSV import + attestation] --> CE
    A6[API / agent] --> CE
    A7[Order placed + checkout notice\nOPEN] --> CE
  end
  CE[(consent_events\nappend-only)] --> P[projector] --> C[(consents\ncurrent state)]
  subgraph Withdraw
    W1[STOP keyword / button] --> CE
    W2[Email one-click unsubscribe] --> CE
    W3[Spam complaint] --> CE
    W4[Erasure request] --> CE
  end
  C --> G{pre-send gate}
  SL[(suppression_list)] --> G
```

---

## 9. Quiet hours and frequency caps

### 9.1 Quiet hours

| Purpose | Default quiet hours (contact-local) | Behaviour when inside quiet hours | Configurable? |
|---|---|---|---|
| `marketing` WhatsApp / email | 21:00–09:00 | **Defer** to next 09:00 + random jitter 0–30 min (spreads load). If deferral pushes past the step's `max_delay` (doc 08) → skip with reason `quiet_hours_expired` | Yes, workspace can narrow (e.g. 22:00–08:00); cannot set less than 8h quiet DEFAULT guardrail |
| `marketing` SMS (P2) | outside 10:00–21:00 [EXT-VERIFY TRAI] | Defer | No (legal) |
| `transactional` | none for order confirmation / shipping; COD confirmation DEFAULT 22:00–08:00 soft quiet | COD: defer to 08:00 unless merchant chooses "send immediately" | Yes |
| `service` | none | — | — |

Contact local time: from phone country code (+91 → Asia/Kolkata) or shipping address country; fallback workspace timezone (DEFAULT `Asia/Kolkata`). India has one timezone, so in P1 this is mostly IST.

### 9.2 Frequency caps

| Cap | Default | Scope | Counts | Exempt |
|---|---|---|---|---|
| Marketing per channel per 24h | 2 | contact × channel | delivered or sent marketing messages (journeys + campaigns) | transactional, service |
| Marketing per channel per 7 days | 5 | contact × channel | same | same |
| Same journey re-send guard | 1 per step per enrollment | enrollment × step | — | — |
| Same order transactional dedupe | 1 per template per order | order × template_key | — | — |
| Campaign-level "skip if contacted in last X hours" | off | campaign | — | — |

Behaviour when capped: journey step **skips** (not defers) with `journey_step_runs.outcome = skipped_freq_cap` and continues to next node; campaigns skip recipient. Rationale: deferral of reminders creates bunching later.

Priority: if a cart reminder and a broadcast compete, the cap counter is checked at dispatch; first come first served. P2 idea: priority classes (journey > broadcast).

Implementation: Redis sorted set per `(workspace, contact, channel)` with timestamps of marketing sends; authoritative fallback query on `messages` if Redis unavailable (fail **closed** for marketing: if we cannot check caps, we defer).

Meta's own per-user marketing limits (§3.6) are separate and stricter in some cases; our cap helps but cannot guarantee delivery.

---

## 10. DPDP Act 2023 — notice and related requirements [EXT-VERIFY all]

Context as understood by the team (counsel to confirm; doc 10 owns the full privacy program):
- The Digital Personal Data Protection Act, 2023 and the DPDP Rules (notified in Nov 2025) apply in phases; many core obligations (notice, consent, rights, security safeguards, breach notification) commence roughly 18 months after notification, i.e. around **May 2027**; Consent Manager provisions earlier [EXT-VERIFY dates]. We design to comply at P1 launch anyway.
- **Roles:** the merchant is the **Data Fiduciary** for its customers' data; PLATFORM is a **Data Processor** acting under contract (DPA). For our own users (merchant staff), PLATFORM is the Data Fiduciary.

### 10.1 Notice requirements (what a merchant's notice must contain, and what we help with)

| Requirement [EXT-VERIFY] | How PLATFORM helps |
|---|---|
| Notice given **before or at** the time of asking consent | Opt-in widget and checkout text link to the notice |
| Itemised description of personal data collected and the **specific purpose** | Template notice generator lists: name, phone, email, order details, browsing events (if browse abandonment enabled) and purposes mapped to our three purposes |
| How to **withdraw consent**, with ease comparable to giving it | STOP keyword, one-click unsubscribe, preference page — included in notice text automatically |
| How to exercise rights (access, correction, erasure, grievance) | Preference page has "request my data / delete my data" → `erasure_requests` (doc 10) |
| How to **complain to the Data Protection Board** | Standard clause in template |
| Contact of grievance officer / DPO if applicable | Workspace settings field (required before enabling marketing) |
| Available in English or a language in the Eighth Schedule on request | Notice generator supports English + Hindi in P1; other languages P2 |
| Standalone, clear, plain language | Our template is short; merchant edits are versioned |

`notice_version` (doc 00 §6.1) references the exact notice text the consent was captured under (§8.5, `consent_notices`).

### 10.2 Other DPDP points affecting messaging

| Topic | Planned behaviour |
|---|---|
| Children | DPDP requires verifiable parental consent for under-18s [EXT-VERIFY]. D2C stores rarely know age. Merchants selling child-targeted products get a warning; OPEN for counsel. |
| Purpose limitation | Browse-event data only used for browse abandonment if notice lists it. |
| Retention | Erase when purpose served / consent withdrawn unless law requires retention; doc 10 owns retention table. Consent records themselves are retained as proof (OPEN duration; DEFAULT 7 years after withdrawal per evidence needs — counsel). |
| Breach notification | To Board and affected principals [EXT-VERIFY]; CERT-In 6-hour reporting for cyber incidents [EXT-VERIFY]; doc 10/12 own runbooks. |
| Cross-border transfer | Data in ap-south-1 by default; Meta processes WhatsApp data globally (merchant's choice of WhatsApp implies this) — disclose in notice and sub-processor list. |
| Consent Managers | P3: may integrate with registered Consent Managers if adoption grows. |

---

## 11. Erasure and pseudonymisation hashing

Binding (doc 00 §6.2): **HMAC-SHA256 with a per-workspace key derived from KMS** (not plain SHA-256 + salt).

### 11.1 Key derivation

```mermaid
flowchart LR
  K[AWS KMS CMK ap-south-1] -->|GenerateDataKey once per workspace| DK[workspace data key\nstored encrypted in workspaces/keys table]
  DK -->|decrypt at use, cache in memory <= 5 min| HK[HKDF-SHA256\ninfo = 'pii-hmac-v1' + workspace_id]
  HK --> HMAC[HMAC-SHA256 key v1]
  HMAC --> H[identity_hmac = HMAC key, normalise identity]
```

- Normalisation before hashing: phone → E.164 (`+919876543210`); email → trim + lowercase (no Gmail dot-stripping — DEFAULT, to avoid merging distinct accounts); Shopify customer id → `shopify:{store_id}:{id}`.
- Stored with `hmac_key_version` so rotation is possible. Rotation cannot re-hash erased identities (raw values gone) → old key versions are kept (encrypted) for lookup only; new rows use the new version; lookup checks all active versions (normally 1–2).
- Per-workspace keys mean the same phone number has different hashes in different workspaces → no cross-tenant linkage, matching the per-workspace opt-out rule (§4.2).

### 11.2 Erasure flow (messaging parts)

On an `erasure_requests` row being approved (doc 10 owns workflow and deadlines):
1. Cancel all active `journey_enrollments` for the contact (doc 08).
2. Write `consent_events` `withdraw` for all purposes/channels, `source=erasure`.
3. Insert `suppression_list` rows (`identity_hmac` only, `identity_plain = null`, reason `erasure`, scope `all`) for each phone/email — so a re-imported list or a later webhook does not re-message them without new consent. **OPEN (counsel):** keeping a hash to honour "do not contact" vs. full erasure; DEFAULT keep, as it serves the principal's interest.
4. Pseudonymise `contact_identities`: replace value with HMAC, keep type.
5. Redact message bodies/variables in `messages`, `inbound_messages`, `inbound_events` raw payloads for that contact (replace with `{"redacted":true}`), keep ids, timestamps, statuses and `message_charges` (financial records) — aggregates in `daily_metrics` untouched (no PII).
6. Request deletion from providers where supported (e.g. Meta media; SES suppression stays) [EXT-VERIFY].
7. `audit_logs` entry (no PII).

New contact re-appears later (e.g. places a new order): contact is new; derived transactional consent may apply to the new order; marketing stays suppressed by the erasure suppression row until the person opts in again via a clear action (opt-in event removes the `erasure` suppression for `marketing` scope — DEFAULT, counsel OPEN).

---

## 12. The pre-send gate (single function for every outbound message)

Every send — campaign, journey, API, agent (P2) — goes through `canSend()` at **dispatch time** (not at scheduling time), because consent and caps change between scheduling and sending.

```mermaid
flowchart TD
  S[send request: workspace, contact, channel,\ntemplate_version or session body, context] --> A{workspace + channel_account\nhealthy & not paused?}
  A -- no --> X1[skip: channel_unavailable]
  A -- yes --> B[resolve required purpose\nfrom template category or session]
  B --> C{consent allowed?\n§8.3}
  C -- no --> X2[skip: no_consent]
  C -- yes --> D{suppression_list hit?}
  D -- yes --> X3[skip: suppressed]
  D -- no --> E{session msg and window closed?}
  E -- yes --> X4[fallback template or skip: window_closed]
  E -- no --> F{template_version approved\nand not paused?}
  F -- no --> X5[hold/skip: template_unavailable]
  F -- yes --> G{quiet hours?}
  G -- yes --> X6[defer until window opens]
  G -- no --> H{frequency cap ok?\nmarketing only}
  H -- no --> X7[skip: freq_cap]
  H -- yes --> I{messaging limit headroom\n+ wallet if platform_wallet}
  I -- no --> X8[defer: limit / skip: wallet_low]
  I -- yes --> J{test mode?}
  J -- yes --> X9[route to test numbers only]
  J -- no --> K[insert messages row status=queued\nestimate message_charges\nsend via adapter]
```

Outcome codes are stored on `messages.skip_reason` (or `journey_step_runs.outcome` for journeys) and roll up into `daily_metrics` (doc 14) so merchants can see "1,240 cart reminders skipped: no marketing consent". This transparency is a deliberate differentiator given billing opacity complaints across competitors [DIGEST §15.2][CONFIRMED].

---

## 13. Template variables, links and PII in messages

- Variables resolved at dispatch from contact/order/checkout snapshot stored on the enrollment (doc 08). Missing variable → use step default (e.g. "there" for first name); if no default → skip with `missing_variable`.
- Links: always our short-link domain (doc 14) → redirect to store URL with UTM params; short codes are random (≥ 8 chars base62), not guessable, no PII in path.
- Never put full address, payment details or OTP-like codes into marketing templates.
- Payment links (COD-to-prepaid) are generated through the merchant's payment gateway integration (Razorpay/Cashfree/Shopify draft order invoice — doc 03/04) and wrapped in our short link for tracking. Link expiry ≥ order COD confirmation window.

---

## 14. Monitoring and SLOs (messaging)

| Metric | Target (DEFAULT) | Alert |
|---|---|---|
| Webhook ingress ack latency p99 | < 1 s | > 2 s for 5 min |
| Inbound event → processed p99 | < 30 s | > 2 min |
| STOP → consent withdrawn p99 | < 60 s | > 5 min (Sev2) |
| Send API error rate (non-user errors) | < 1% | > 5% for 10 min |
| WhatsApp delivered/sent (transactional) | > 95% | < 85% daily per workspace |
| Email hard bounce rate per workspace | < 2% | > 5% → auto-pause marketing |
| Email complaint rate per workspace | < 0.1% | > 0.2% → auto-pause marketing |
| Quality rating changes | — | any Yellow/Red → notify |

Doc 12 owns the alert routing and runbooks; these are inputs.

---

## 15. Failure modes and risks (channels)

| # | Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|---|
| R1 | Tech Provider approval delayed / denied | Medium | High (no WhatsApp at launch) | Start now (§3.2); BSP adapter as plan B (§3.11) |
| R2 | Meta INR billing deadline real and missed | Unknown | High | §0 URGENT verification |
| R3 | Merchant WABA without payment method | High | Medium | Blocking banner; health check |
| R4 | Utility templates recategorised as marketing → cost + consent impact | High | Medium | Lint, category webhook handling, auto purpose switch (§3.7.1) |
| R5 | One merchant's bad email list damages SES account | Medium | High | Warm-up, auto-pause, per-workspace thresholds (§5.6) |
| R6 | STOP misdetection (false negatives) | Medium | High (compliance) | Default keyword list incl. Hindi; `possible_optout` review; tests (doc 11) |
| R7 | Derived transactional consent rejected by counsel | Medium | High (COD/order flows blocked without explicit opt-in) | Checkout notice copy now; explicit opt-in capture paths; OPEN item |
| R8 | Quality drop to Red from aggressive cart reminders | Medium | High | Caps, quiet hours, opt-out button, auto-pause broadcasts |
| R9 | DLT template mismatch causing SMS rejections | High (P2) | Medium | Exact-text generator, test sends |
| R10 | Webhook duplicates / ordering bugs inflate metrics | Medium | Medium | Dedupe key, monotonic status (§3.12) |
| R11 | Number already on WhatsApp app; merchant loses chat history | Medium | Medium | Coexistence if available; clear warning |
| R12 | Meta pricing model changes again | High | Medium | `rate_card_version`; use webhook `pricing` object as truth |

---

## 16. Open questions and contradictions

| # | Question | For | Default until answered |
|---|---|---|---|
| Q1 | **URGENT:** Is the 31 Dec 2026 INR billing deadline real? | Owner → Meta | Neutral copy, capture `billing_currency` |
| Q2 | Is order-derived transactional consent valid for WhatsApp/email under DPDP §7 and Meta policy? Must checkout notice name the channel? | Counsel | Derive ON with warning when notice unconfirmed |
| Q3 | Can Shopify SMS marketing consent be reused as WhatsApp marketing consent? | Counsel | No, unless label names WhatsApp |
| Q4 | Keep HMAC of erased identities in `suppression_list`? | Counsel | Keep |
| Q5 | Retention period for consent evidence after withdrawal | Counsel / doc 10 | 7 years |
| Q6 | Is COD-to-prepaid payment link without incentive UTILITY at Meta? | Test with Meta | Submit both variants |
| Q7 | Must PLATFORM register as a DLT telemarketer/intermediary? | Aggregator / counsel | Use aggregator as TM |
| Q8 | Platform-wide shared bounce/spam-trap suppression across workspaces — allowed? | Doc 10 / counsel | Off |
| Q9 | Shared PLATFORM fallback domain for transactional email before merchant DNS is set? | Doc 10 / doc 12 | Off |
| Q10 | Review requests: marketing or transactional? | Product / counsel | Marketing |
| Q11 | Legal entity for Meta Tech Provider application | Owner (doc 00 §8) | Blocking |

### Challenges to doc 00
- None that change a binding decision. Note: doc 00 §9 lists `message_events` types as sent/delivered/read/failed/clicked. Email needs `bounced`, `complained`, `opened`, `deferred`, `unsubscribed`; WhatsApp needs `queued`, `skipped`. We request the enum be extended (not a new table) — see §17.

---

## 17. New tables requested (and column additions)

| Table | Purpose | Columns |
|---|---|---|
| `channel_account_status_events` | History of WABA/number/domain health changes | `workspace_id uuid NOT NULL`, `id uuid`, `channel_account_id uuid` (composite FK), `kind text` (`quality`, `limit_tier`, `display_name`, `account_status`, `dns_check`, `auto_pause`), `old_value text`, `new_value text`, `raw jsonb`, `occurred_at timestamptz`, `recorded_at timestamptz` |
| `consent_notices` | Versioned notice texts per workspace (backs `notice_version`) | `workspace_id`, `id`, `version int`, `language text`, `channel_scope text[]`, `purposes text[]`, `body_md text`, `url text`, `published_at`, `retired_at`, `created_by` |
| `inbound_keyword_rules` | Per-workspace extra opt-out / opt-in keywords and button payload mapping | `workspace_id`, `id`, `channel`, `match_type` (`exact|prefix`), `pattern text`, `action` (`optout_marketing|optout_all|optin_marketing`), `is_default bool`, `created_by`, `created_at` |
| `messaging_policies` | Per-workspace quiet hours, caps, warm-up, auto-pause thresholds | `workspace_id` (PK), `quiet_hours jsonb` (per purpose/channel), `freq_caps jsonb`, `derive_transactional bool`, `email_warmup jsonb`, `auto_pause_thresholds jsonb`, `updated_by`, `updated_at` |

Column additions requested (doc 05 to decide placement):
- `contact_identities`: `wa_last_inbound_at timestamptz`, `wa_unreachable_at timestamptz`, `identity_hmac bytea`, `hmac_key_version int`.
- `suppression_list`: `identity_hmac`, `hmac_key_version`, `scope`, `expires_at` (if not already).
- `template_versions`: `requested_category`, `category`, `provider_template_ref`, `dlt_template_id`, `status`, `rejection_reason`, `language`.
- `messages`: `skip_reason text`, `purpose` enum, `pricing_category`.
- `message_events.type` enum extension: `queued`, `skipped`, `deferred`, `bounced`, `complained`, `opened`, `unsubscribed`.
- `channel_accounts`: columns in §3.4.

---

## 18. [EXT-VERIFY] checklist (to verify before build / publish)

1. Meta Tech Provider program steps, required permissions, app review requirements.
2. Embedded Signup configuration, coexistence availability for Indian numbers.
3. Current messaging limit tiers and whether limits are per number or per business portfolio.
4. Per-user marketing limit error codes and billing of such failures.
5. Per-message pricing details, free utility-in-window rule, volume tiers, India rate card values, currency, `pricing` object in webhooks.
6. INR billing requirement and deadline (URGENT).
7. Template component limits, edit rules for approved templates, name reuse rules, marketing opt-out button availability.
8. Webhook field names and payload shapes.
9. Gmail/Yahoo/Microsoft bulk sender requirements (thresholds, one-click unsubscribe, complaint rates).
10. SES sandbox, reputation thresholds, event types; Resend webhook events.
11. TRAI TCCCPR amendments: categories, header suffixes, URL whitelisting, promotional time window, scrubbing, consent templates.
12. DPDP Act 2023 / DPDP Rules notice contents, commencement dates, legitimate-use scope, children's data, breach timelines.
13. Shopify customer consent fields and checkout customisation options for consent text.
