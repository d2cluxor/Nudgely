# 16 — Roadmap, Phases and Sprint Plan

Owner team: Billing & Delivery (Engineering Manager lead, with Billing Engineer and Pricing Analyst)
Status: planning document, 15 Dec 2026. **Nothing is built.** All effort numbers are ESTIMATE (low confidence); all external lead times are ESTIMATE and [EXT-VERIFY]; prices are HYPOTHESIS (see doc 13). Competitor facts only from `research/research-digest.md` as [DIGEST §x][TAG].

---

## 0. Summary for the owner

- **Effort for P1 ≈ 81 engineer-weeks (ESTIMATE, low confidence)** [DIGEST §17][ESTIMATE]. This is pure build effort for the doc 00 §4 P1 scope, including in-epic testing and ~3 weeks of hardening; it does **not** include P0 setup (≈4 engineer-weeks), product/design time, or waiting on Meta/Shopify.
- **Timeline scenarios (P1 build only, after P0):**

| Team | P1 calendar time | Notes |
|---|---|---|
| 6 builders | **12–14 weeks** (7 two-week sprints planned) | Baseline plan in this doc |
| 5 builders | **~17 weeks** | 81 / 5 = 16.2 + coordination |
| 4 builders | **~20 weeks** | 81 / 4 = 20.25 |
| Solo founder + AI tools | **~36 weeks for a cut-down P1** (§6.3); **45–60 weeks for full P1** | Assumes 1.35–1.8 "standard engineer-weeks" of output per calendar week — very uncertain |

- **The critical path is external, not code:** legal entity → Meta Business Verification → Meta Tech Provider/App Review (advanced permissions) → first live sends; and Shopify app review → App Store listing. Start these in **week 1 of P0**, before any code. Owner decision OD-03 (legal entity) blocks all of it.
- **Beta:** 10 design-partner merchants, starting in Sprint 6 (≈ week 11 of P1), running 6 weeks into general availability.
- **Biggest unknown:** team size and budget (OD-02). Every date in this doc moves with it.

---

## 1. Planning assumptions

| # | Assumption | Source / status |
|---|---|---|
| A-1 | P1 scope = doc 00 §4 exactly | Binding (doc 00) |
| A-2 | 1 engineer-week = 1 builder, 1 week, ~80% focused build time (rest: meetings, reviews, on-call) | ESTIMATE |
| A-3 | The 81 engineer-weeks figure includes unit/integration tests written inside each epic and a 3-week hardening epic | ESTIMATE [DIGEST §17] |
| A-4 | No contingency is included in 81. We recommend planning +20% (≈ 16 eng-weeks) for unknowns; scenario tables show both | ESTIMATE |
| A-5 | Builders are full-stack-capable TypeScript engineers; at least one has done Postgres RLS and one has done WhatsApp Cloud API or similar messaging work | Hiring assumption |
| A-6 | Founder acts as product owner + design reviewer; a part-time designer (≈0.5 FTE) is available from P0 | Assumption |
| A-7 | Stack per doc 00 §2 (Next.js, Supabase, Better Auth, Trigger.dev, Vercel, Upstash, KMS) | Binding |
| A-8 | P0 runs **2 weeks** before Sprint 1 and overlaps with external applications | Plan |
| A-9 | External approvals are not under our control; plan assumes the median, risks track the tail | [EXT-VERIFY] |

---

## 2. Phase overview

| Phase | Goal | Duration (6 builders) | Exit criteria |
|---|---|---|---|
| **P0 — Setup & spikes** | Remove technical and external unknowns; start all approvals | 2 weeks | Repos, CI, envs live; spikes answered; Meta BV + Tech Provider applications submitted; Shopify Partner app created; Razorpay account in KYC; legal entity decision made |
| **P1 — Launch** | Self-serve product for Shopify D2C brands: WhatsApp + email, journeys, campaigns, API/webhooks, billing | 14 weeks (12 best case) | Launch checklist §9 complete; 10 design partners live; GA on direct channel; Shopify listing submitted or live |
| **P2 — Expand** | Shared inbox, SMS (DLT), AI assistant + support bot, inbox copilot, MCP server, pop-ups/lead capture, WooCommerce, A/B tests, agency workspaces | ~5–6 months (ESTIMATE, not sized in detail) | Per-feature specs (doc 02/03 P2 sections) |
| **P3 — Differentiate** | RCS, Instagram DM, web push, AI voice (adapter), catalog + in-chat payments, BSP `platform_wallet` | ~6 months (ESTIMATE) | Per doc 00 §4 |

P2/P3 sizing is indicative only; re-estimate at the end of P1 with real velocity.

### 2.1 Why this order

- P1 covers the highest-competition but table-stakes flows (COD, cart recovery, journey builder) [DIGEST §15.8][INFERRED] — we cannot sell without them.
- P1 also includes the lowest-competition differentiators: webhook retries/DLQ/replay and entry-tier API [DIGEST §15.8][INFERRED], because competitor webhooks are weak (Interakt auto-disables after 5 failures with no retries [DIGEST §3][CONFIRMED]; Zoko webhooks unsigned [DIGEST §10][CONFIRMED]).
- MCP is now baseline across competitors [DIGEST §15.5][INFERRED] but it is P2 per doc 00; we keep the public API P1 so the MCP server in P2 is a thin layer over it.
- Multi-channel journeys (email+SMS+RCS+WhatsApp) are offered only by Kwik, Retner and BiteSpeed [DIGEST §15.6][INFERRED]; P1 gets WhatsApp+email, P2 adds SMS, P3 adds RCS.

---

## 3. P0 — Setup and spikes (2 weeks)

### 3.1 Workstreams

| # | Item | Owner (role) | Effort (eng-wk) | Output |
|---|---|---|---|---|
| P0-1 | Monorepo, TypeScript config, lint, CI (typecheck, tests, migrations dry-run), preview deploys on Vercel; separate `ingress` Vercel project (doc 00 §6.5) | Tech Lead (TL) | 0.8 | Green pipeline |
| P0-2 | Supabase projects: dev / staging / prod (ap-south-1 region if available [EXT-VERIFY]); migration tooling; pgTAP harness | TL + Backend-1 (BE1) | 0.6 | RLS test harness running |
| P0-3 | AWS account, KMS key in ap-south-1, envelope-encryption library skeleton | BE1 | 0.4 | Encrypt/decrypt round trip test |
| P0-4 | Observability baseline (error tracking, logs, uptime checks) per doc 12 | Full-stack/DevOps (FS) | 0.4 | Dashboards exist |
| P0-5 | Design system starter (Tailwind + shadcn/ui tokens from doc 09), app shell | Frontend-1 (FE1) + designer | 0.6 | Shell with nav, auth pages |
| **Spikes** | | | | |
| SP-1 | WhatsApp Embedded Signup end-to-end with a test WABA; template create/submit/status webhooks; send + status webhooks via Cloud API | Backend-2 (BE2) | (in P0-total below) | Working demo + notes on permissions needed for App Review |
| SP-2 | Shopify OAuth + webhooks (orders/create, checkouts/update, fulfillments) + mandatory privacy webhooks; checkout-abandonment signal timing | BE1 | | Demo + list of required access scopes for app review |
| SP-3 | Trigger.dev: durable journey with 30-min delay, cancellation on order placed, 10k concurrent enrollments load test | TL | | Throughput numbers |
| SP-4 | Razorpay Subscriptions + UPI Autopay test mode; Shopify Billing `appSubscriptionCreate` in a dev store | Billing Engineer (= FS or BE1) | | Both flows reach "active" in test mode |
| SP-5 | RLS performance: composite FKs + forced RLS on `messages` at 5M rows | BE1 | | Query plans, index list |
| SP-6 | React Flow journey canvas prototype (10 node types, validation) | FE2 | | Clickable prototype |
| SP-7 | Email adapter: SES vs Resend (deliverability setup, domain verification UX) | FS | | Choice recommendation (OD-18) |
| | **P0 total** | | **≈ 4 eng-weeks** of setup + spikes time-boxed to the 2 weeks of the people involved | |

Doc 03 lists its own spikes S-1…S-7; the integrator should map SP-1…SP-7 to them. Where they differ, the union is in scope for P0.

### 3.2 External applications started in P0 week 1 (critical path)

| # | Application | Depends on | Typical lead time (ESTIMATE, [EXT-VERIFY]) | Owner |
|---|---|---|---|---|
| X-1 | Legal entity decision (and formation if new Pvt Ltd/LLP) | Owner decision OD-03 | Decision: days. Formation: ~2–4 weeks | Founder |
| X-2 | GST registration for the contracting entity (if not already) | X-1 | ~1–3 weeks | Founder + CA |
| X-3 | Meta Business Manager + **Business Verification** for our own business | X-1 (legal name, documents must match) | ~1–4 weeks; can be rejected for document mismatches | Founder |
| X-4 | Meta app + **Tech Provider** onboarding; **App Review** for advanced access to WhatsApp business management/messaging permissions; screencast of Embedded Signup | X-3, SP-1 demo | ~2–6 weeks incl. possible resubmission | TL + Founder |
| X-5 | Our own WhatsApp number + display name approval (for notifications to merchants) | X-3 | ~1–7 days | Founder |
| X-6 | Shopify Partner account, app created, privacy/GDPR webhooks, listing draft | X-1 | Account: same day. **App review for listing: ~2–6+ weeks**, often with change requests | Product + TL |
| X-7 | Razorpay account activation (KYC) + Subscriptions / UPI Autopay enablement | X-1, X-2, website with pricing/terms/refund policy pages | ~1–3 weeks | Founder + Billing Eng |
| X-8 | Amazon SES production access (sending limits increase) | AWS account | ~1–3 days | FS |
| X-9 | Counsel engagements: DPDP (OD-08), payments/wallet + convenience fee (OD-15), Meta/Shopify terms review | Budget (OD-02) | ~2–4 weeks to first opinion | Founder |
| X-10 | CA: GST/SAC, invoice format, Shopify-billed revenue treatment (OD-14) | X-1 | ~1–2 weeks | Founder |
| X-11 | Meta INR-billing deadline (31 Dec 2026, UNVERIFIED) — confirm with Meta | X-3 not required to ask | **URGENT — this week** | Founder |
| X-12 | DLT entity registration guidance for merchants (P2 SMS) — not on P1 path | — | Per merchant ~3–10 days [EXT-VERIFY] | P2 |

**If Meta Tech Provider approval is late**, P1 can still ship to beta using the merchant's own test numbers in development mode, but **no real merchant can onboard via Embedded Signup** until approval. Fallback: onboard design partners through a BSP (doc 00 §3 adapter) temporarily — see R-01 in doc 17.

---

## 4. P1 epics and effort (ESTIMATE)

### 4.1 Epic list

| Epic | Scope (doc 00 §4) | Eng-weeks | Primary owner | Key dependencies |
|---|---|---|---|---|
| **E1 Foundations** | Better Auth (email + Google), workspaces, invitations, members, RBAC on all plans (incl. developer role), audit logs (append-only), feature flags, settings | 7 | TL + FE1 | P0 |
| **E2 Tenancy, DB, secrets** | `workspace_id NOT NULL` everywhere, composite FKs, forced RLS, pgTAP isolation tests, KMS envelope encryption, `provider_credentials`, HMAC erasure keys | 4 | BE1 | P0, SP-5 |
| **E3 Shopify connect** | OAuth install, webhooks via `ingress` → `inbound_events`, backfill (orders, checkouts, customers, products, fulfilments), mandatory privacy webhooks, uninstall handling | 7 | BE1 | E2, SP-2, X-6 |
| **E4 Contacts & consent** | `contacts`, `contact_identities`, `consents` + `consent_events` (3 purposes), `suppression_list`, CSV import, erasure requests, contact UI | 6 | BE1 + FE2 | E2, E3 |
| **E5 WhatsApp channel** | Embedded Signup, `channel_accounts`, templates create/submit/sync + versions, send adapter (`WhatsAppProvider`), status webhooks → `message_events`, **minimal inbound** (buttons, quick replies, STOP/opt-out), quality/tier tracking | 9 | BE2 | E2, E4, X-4 |
| **E6 Email channel** | Provider adapter (SES/Resend), domain verification (SPF/DKIM/DMARC), simple template editor, unsubscribe + bounces/complaints → suppression | 4 | FS | E4, X-8 |
| **E7 Segments** | Segment rule builder, RFM scoring, `segments` + `segment_members` with `workspace_id`, refresh jobs | 4 | BE2 + FE2 | E3, E4 |
| **E8 Campaigns** | Broadcasts, scheduling, throttling, pre-send cost estimate (Meta estimate + wallet hold), `campaigns`, `campaign_runs`, `messages` | 5 | BE2 + FE1 | E5, E6, E7, E13 (holds) |
| **E9 Journey engine + builder** | `journeys`, `journey_versions`, enrollments, step runs on Trigger.dev, React Flow canvas, validation, versioning, pause/resume | 9 | TL + FE2 | E5, E6, SP-3, SP-6 |
| **E10 Prebuilt journeys** | `playbooks`: abandoned cart 1/2/3 (first delay 30 min), COD confirmation, COD-to-prepaid nudge, welcome, browse abandonment, order status/shipping; default templates | 4 | BE2 + FE1 | E9, E5 |
| **E11 Attribution analytics** | `attribution_touches`, `conversions`, last-click within window (OD-13), `daily_metrics`, dashboards | 4 | FS + FE1 | E3, E8, E9 |
| **E12 Public API + webhooks** | REST API, `api_keys` with scopes (hash + prefix), rate limits, docs; outbound webhooks with HMAC signatures, retries, exponential backoff, `webhook_dead_letters`, replay UI | 6 | BE1 + FS | E1, E4, E8 |
| **E13 Billing** | `plans`, `subscriptions` (Razorpay + Shopify Billing), trial logic, `usage_counters`, `wallets` + `wallet_ledger` + holds, `message_charges`, invoices + GSTIN, dunning, pricing page | 7 | Billing Eng (FS) + FE1 | E1, SP-4, X-7, X-10 |
| **E14 Admin console** | Staff login (`admin_users`), workspace search, impersonation with audit, trial extension, credits/refunds (two-person), feature flags | 2 | FE2 | E1, E13 |
| **E15 Hardening** | Load tests, security review fixes (doc 10), pen-test fixes, observability gaps (doc 12), DR drill, docs | 3 | All | All |
| **Total** | | **81** | | |

### 4.2 Effort by role (6-builder baseline)

| Role | Main epics | ≈ Eng-weeks |
|---|---|---|
| Tech Lead (TL) | E1, E9, reviews, SP-3 | 13.5 |
| Backend-1 (BE1) — data & integrations | E2, E3, E4, E12 | 14 |
| Backend-2 (BE2) — messaging | E5, E7, E8, E10 | 14 |
| Frontend-1 (FE1) | E1, E8, E10, E11, E13 UI | 13.5 |
| Frontend-2 (FE2) | E4, E7, E9 canvas, E14 | 13 |
| Full-stack / DevOps / Billing (FS) | E6, E11, E12, E13 | 13 |
| **Total** | | **81** |

(13–14 eng-weeks each ≈ 13.5 weeks of a 14-week P1 at the A-2 focus level — leaving almost no slack; see contingency in §6.)

---

## 5. P1 sprint plan (6 builders, 7 sprints × 2 weeks)

Sprint goal format: **what a design partner could see at the end of the sprint**.

### Sprint 1 (weeks 1–2) — "A merchant can sign up, create a workspace and connect Shopify"

| Story | Epic | Owner | Points of note |
|---|---|---|---|
| S1-1 Sign up / log in with email + Google; email verification | E1 | TL | Better Auth org plugin |
| S1-2 Create workspace; invite member; accept invitation | E1 | TL + FE1 | `invitations` |
| S1-3 Roles (owner, admin, marketer, support, developer, viewer) enforced server-side | E1 | TL | RBAC on all plans |
| S1-4 Audit log writer + append-only trigger; audit view | E1 | FE1 | doc 00 §6.6.5 |
| S1-5 Tenant tables with composite FKs + forced RLS; pgTAP isolation tests in CI | E2 | BE1 | blocks everything else touching data |
| S1-6 KMS envelope encryption for `provider_credentials` | E2 | BE1 | |
| S1-7 `ingress` project: verify Shopify HMAC, insert `inbound_events` only (`app_ingress` role) | E3 | FS | |
| S1-8 Shopify OAuth install + store record + uninstall | E3 | BE1 | |
| S1-9 WhatsApp Embedded Signup (dev mode) → `channel_accounts` | E5 | BE2 | real merchants need X-4 approval |
| S1-10 App shell, navigation, empty states | E1 | FE2 | doc 09 |
| S1-11 Plans seed + trial start on workspace creation | E13 | FS | |

Dependencies: P0 complete; SP-1, SP-2, SP-5 answered.

### Sprint 2 (weeks 3–4) — "Store data flows in; contacts and consent exist; templates can be submitted"

| Story | Epic | Owner |
|---|---|---|
| S2-1 Backfill orders, checkouts, customers, products, fulfilments (paged, resumable) | E3 | BE1 |
| S2-2 Live webhook processing from `inbound_events` → domain tables, idempotent | E3 | BE1 |
| S2-3 Mandatory Shopify privacy webhooks (customer data request / redact, shop redact) | E3 | FS |
| S2-4 Contacts + identities merge rules (phone normalisation E.164, email lower-case) | E4 | BE1 |
| S2-5 Consent ledger: 3 purposes, `consent_events` append-only, source/notice_version/actor | E4 | BE1 |
| S2-6 Contacts list + profile UI (TanStack Table) | E4 | FE2 |
| S2-7 Template builder: create, submit to Meta, status sync webhook, versions | E5 | BE2 + FE1 |
| S2-8 Send adapter: send template message; status webhooks → `message_events` | E5 | BE2 |
| S2-9 Email adapter + domain verification flow | E6 | FS |
| S2-10 Usage counters (contacts, MMH, seats) in Redis + Postgres flush | E13 | FS |

### Sprint 3 (weeks 5–6) — "A merchant can send a broadcast to a segment, on WhatsApp or email"

| Story | Epic | Owner |
|---|---|---|
| S3-1 Segment builder (rules on orders, spend, tags, consent) + `segment_members` refresh | E7 | BE2 + FE2 |
| S3-2 RFM scoring job + prebuilt RFM segments | E7 | BE2 |
| S3-3 Campaign create → schedule → send with throttling and per-number tier limits | E8 | BE2 |
| S3-4 Pre-send panel: audience size, consent filter, **Meta cost estimate (merchant-paid)**, wallet hold (for wallet channels) | E8 + E13 | FE1 + FS |
| S3-5 `message_charges` rows for every message (estimate / informational) | E13 | FS |
| S3-6 Minimal inbound: button replies, quick replies, STOP / opt-out keywords → consent withdrawal | E5 | BE2 |
| S3-7 Email send + bounces/complaints → `suppression_list`; unsubscribe link | E6 | FS |
| S3-8 CSV contact import with consent source mapping | E4 | FE2 + BE1 |
| S3-9 Journey engine core on Trigger.dev: enroll, delay, send step, exit on event | E9 | TL |

**Milestone M-A (end of Sprint 3): internal alpha** — team's own test store sends real WhatsApp + email broadcasts.

### Sprint 4 (weeks 7–8) — "A merchant can build a journey visually"

| Story | Epic | Owner |
|---|---|---|
| S4-1 React Flow canvas: trigger, delay, condition, split, send WhatsApp, send email, wait-for-reply, tag, webhook, exit nodes | E9 | FE2 |
| S4-2 Journey validation + versioning (`journey_versions` with `workspace_id`), publish / pause | E9 | TL |
| S4-3 Enrollment rules: re-entry, frequency caps, quiet hours, consent check per purpose | E9 | TL |
| S4-4 Public REST API v1: contacts, consents, events, messages (send template), campaigns (read) | E12 | BE1 |
| S4-5 API keys with scopes (hash + prefix), rate limit by plan | E12 | BE1 |
| S4-6 Razorpay subscription checkout + webhook handling + `payment_transactions` | E13 | FS |
| S4-7 Billing UI: plan, usage meters | E13 | FE1 |

### Sprint 5 (weeks 9–10) — "Prebuilt journeys work out of the box; webhooks are reliable"

| Story | Epic | Owner |
|---|---|---|
| S5-1 Playbooks: abandoned cart 1/2/3 (first delay 30 min, cancel on order) | E10 | BE2 |
| S5-2 Playbooks: COD confirmation (buttons confirm/cancel → order tag via Shopify), COD-to-prepaid nudge | E10 | BE2 + BE1 |
| S5-3 Playbooks: welcome, browse abandonment, order status/shipping | E10 | BE2 + FE1 |
| S5-4 Outbound webhooks: endpoints, HMAC signatures, retries with exponential backoff, DLQ, replay UI | E12 | FS + BE1 |
| S5-5 Wallet: top-up (UPI first), ledger, holds, settlement, low-balance alerts | E13 | FS |
| S5-6 Shopify Billing channel: `appSubscriptionCreate`, capped usage, webhooks | E13 | BE1 |
| S5-7 Attribution: touches, conversions, last-click window | E11 | FS |

**Milestone M-B (end of Sprint 5): closed alpha with 2–3 friendly stores** (real orders, real sends). Requires X-4 (Meta Tech Provider approval). If not approved: run alpha via BSP fallback or dev-mode numbers.

### Sprint 6 (weeks 11–12) — "Design partners onboard themselves"

| Story | Epic | Owner |
|---|---|---|
| S6-1 Onboarding wizard: connect Shopify → connect WhatsApp → pick playbooks → M1 "armed" → M2 "first message delivered" | E1/E10 | FE1 + FE2 |
| S6-2 Analytics dashboards (revenue attributed, recovery rate, per-journey) + `daily_metrics` | E11 | FE1 |
| S6-3 Invoices with GST + GSTIN capture + credit notes | E13 | FS |
| S6-4 Dunning flow (D0–D45), trial end flow | E13 | FS |
| S6-5 Admin console: search, impersonate (audited), trial extend, credit (two-person) | E14 | FE2 |
| S6-6 API docs portal (OpenAPI), webhook event catalogue | E12 | BE1 |
| S6-7 Template library for prebuilt journeys (English + Hindi/Hinglish starter copy) | E10 | BE2 |
| S6-8 Begin beta with design partners 1–5 | — | Founder + TL |

### Sprint 7 (weeks 13–14) — "Hardened and ready to sell"

| Story | Epic | Owner |
|---|---|---|
| S7-1 Load test: 50k-recipient broadcast, 10k concurrent journey enrollments, webhook burst | E15 | TL + BE2 |
| S7-2 Security review fixes; external pen test (if budget) | E15 | BE1 |
| S7-3 Backup restore drill; runbooks; alert tuning (doc 12) | E15 | FS |
| S7-4 Pricing page (INR, from doc 13), terms, privacy, refund policy, DPA template | E13 | FE1 + Founder |
| S7-5 Fix beta feedback (time-boxed 40% of sprint) | All | All |
| S7-6 Design partners 6–10 onboarded | — | Founder |
| S7-7 Shopify App Store listing submission (if not already) | E3 | TL |

**Milestone M-C (end of Sprint 7): GA on direct channel.** Shopify App Store listing goes live when Shopify approves (may lag GA by weeks).

### 5.1 Gantt (6-builder baseline)

```mermaid
gantt
    title P0 + P1 plan (6 builders) — ESTIMATE, start date illustrative
    dateFormat  YYYY-MM-DD
    axisFormat  %d %b

    section External (critical path)
    Legal entity decision (OD-03)        :crit, x1, 2027-01-04, 5d
    Entity formation if new (2-4 wk)     :x1b, after x1, 21d
    GST registration                      :x2, after x1b, 14d
    Meta Business Verification            :crit, x3, after x1, 21d
    Meta Tech Provider + App Review       :crit, x4, after x3, 28d
    Shopify Partner app + review          :x6, 2027-03-15, 35d
    Razorpay KYC + Subscriptions          :x7, after x2, 14d
    Confirm Meta INR deadline (URGENT)    :crit, x11, 2026-12-16, 7d

    section P0
    Setup (repo, CI, envs, KMS)           :p0a, 2027-01-04, 14d
    Spikes SP-1..SP-7                     :p0b, 2027-01-04, 14d

    section P1 sprints
    S1 Auth, tenancy, Shopify connect     :s1, 2027-01-18, 14d
    S2 Data in, consent, templates        :s2, after s1, 14d
    S3 Segments, campaigns, inbound       :s3, after s2, 14d
    S4 Journey builder, API, Razorpay     :s4, after s3, 14d
    S5 Playbooks, webhooks, wallet        :s5, after s4, 14d
    S6 Onboarding, analytics, invoices    :s6, after s5, 14d
    S7 Hardening, pricing page, GA        :s7, after s6, 14d

    section Milestones
    M-A internal alpha                    :milestone, ma, after s3, 0d
    M-B closed alpha (needs Meta approval):milestone, mb, after s5, 0d
    M-C GA (direct channel)               :milestone, mc, after s7, 0d

    section Beta
    Design partners 1-5                   :b1, after s5, 14d
    Design partners 6-10                  :b2, after s6, 14d
    Beta continues post-GA                :b3, after s7, 28d
```

Dates are illustrative (start 4 Jan 2027). Replace once OD-02 (team) is decided.

### 5.2 Dependency summary

```mermaid
flowchart LR
  P0 --> E1 & E2
  E2 --> E3 --> E4
  E4 --> E5 & E6 & E7
  E5 --> E8
  E6 --> E8
  E7 --> E8
  E5 --> E9 --> E10
  E6 --> E9
  E13 --> E8
  E8 --> E11
  E9 --> E11
  E1 --> E12
  E4 --> E12
  E1 --> E13 --> E14
  X3[Meta BV] --> X4[Tech Provider + App Review] --> MB[Closed alpha]
  E10 --> MB
  X6[Shopify review] --> LIST[App Store listing]
  X7[Razorpay KYC] --> E13
```

---

## 6. Timeline scenarios

### 6.1 Team-size scenarios (full P1 scope = 81 eng-weeks)

| Scenario | Builders | Raw weeks (81 / n) | Plan (incl. coordination) | With +20% contingency | Sprints |
|---|---|---|---|---|---|
| A | 6 | 13.5 | **12–14 weeks** | ~16 weeks | 7 |
| B | 5 | 16.2 | **~17 weeks** | ~20 weeks | 8–9 |
| C | 4 | 20.25 | **~20 weeks** | ~24 weeks | 10 |
| D | Solo founder + AI | — | **~36 weeks (cut-down P1)** / **45–60 weeks (full P1)** | — | — |

Notes:
- Adding builders beyond 6 does not help much in P1: epics E3→E4→E5→E8 form a serial chain, and onboarding new people costs time.
- With 4–5 builders, drop the Shopify Billing channel and wallet top-ups to a "P1.5" release first (they carry little P1 revenue — doc 13 §20) and launch direct-only.
- None of these include P0 (2 weeks) or external delays.

### 6.2 Solo founder + AI: how the numbers work (ESTIMATE, very low confidence)

- A solo founder also does sales, support, ops and design: assume ~70% of the week is build time.
- AI coding tools speed up CRUD, UI and test scaffolding a lot, but not integration debugging (Meta/Shopify edge cases), RLS design, or billing correctness.
- Combined assumption: **1.35–1.8 standard engineer-weeks of output per calendar week.**
  - Full P1: 81 / 1.8 ≈ 45 weeks; 81 / 1.35 ≈ 60 weeks → **45–60 weeks**.
  - Cut-down P1 (48 eng-weeks, §6.3): 48 / 1.35 ≈ 36 weeks (conservative end) → **~36 weeks**; could be ~27 weeks at the optimistic end.

### 6.3 Cut-down P1 scope (for solo founder, or for 4 builders who want a faster first launch)

Principle: keep what makes the product sellable and safe (Shopify connect, WhatsApp, COD + cart playbooks, consent, RLS, webhooks with retries, RBAC, billing via Razorpay); cut breadth and polish. **This is a deviation from doc 00 §4 and needs owner approval (OD-22).**

| Epic | Full (eng-wk) | Cut-down (eng-wk) | What is cut / simplified |
|---|---|---|---|
| E1 Foundations | 7 | 4.5 | Email + Google auth kept; 4 fixed roles (owner, admin, marketer, developer) instead of 6; RBAC still on every plan; feature flags via env/config |
| E2 Tenancy, DB, secrets | 4 | 3 | Same rules, fewer tables (no tables for cut features) — **RLS is never cut** |
| E3 Shopify connect | 7 | 5.5 | Backfill only last 12 months; no products sync beyond what playbooks need |
| E4 Contacts & consent | 6 | 4.5 | CSV import with fixed column template (no mapping UI); erasure via admin action |
| E5 WhatsApp | 9 | 8 | Template builder supports text + buttons only (no media headers) |
| E6 Email | 4 | **0** | **Email channel deferred** to P1.5 (WhatsApp-only launch) |
| E7 Segments | 4 | 2 | Fixed segment presets + RFM buckets; no free-form rule builder |
| E8 Campaigns | 5 | 3.5 | No A/B, simple scheduling, cost estimate kept |
| E9 Journeys | 9 | 3 | **No visual canvas.** Engine + config-form editing of playbooks (delays, copy, on/off) |
| E10 Prebuilt journeys | 4 | 2.5 | Abandoned cart 1/2/3, COD confirmation, COD-to-prepaid, order status (6 flows); welcome and browse abandonment deferred |
| E11 Attribution | 4 | 1.5 | Last-click attribution per playbook; one dashboard |
| E12 API + webhooks | 6 | 3.5 | Fewer endpoints (contacts, events, send template); **webhook retries/backoff/DLQ/replay kept** (differentiator) |
| E13 Billing | 7 | 3 | **Razorpay direct only**; no Shopify Billing (so no App Store listing at launch — install via direct link [EXT-VERIFY whether allowed for unlisted apps]); no wallet (no billable usage channels; MMH overage → upgrade prompt); invoices via a simple template |
| E14 Admin | 2 | 0.5 | Supabase dashboard + 3 scripted admin actions (extend trial, credit, impersonate with audit) |
| E15 Hardening | 3 | 3 | **Never cut** |
| **Total** | **81** | **48** | |

Consequences of the cut-down: no Shopify App Store listing at launch (distribution via own website, agencies and design partners); WhatsApp-only positioning (we cannot claim multi-channel until email returns); no visual builder (weaker vs competitors whose journey builders are a main selling point [DIGEST §15.8][INFERRED]).

### 6.4 What can make P1 faster or slower

| Faster | Slower |
|---|---|
| Builders who already know WhatsApp Cloud API and Shopify webhooks | Meta App Review rejection loops (X-4) |
| Founder makes decisions within 48 h | Undecided legal entity (OD-03) — blocks Meta/Razorpay/Shopify |
| Reusing shadcn/ui and React Flow examples | Changing scope mid-sprint (AI drafting in P1, OD-06) |
| Design partners test weekly | RLS performance issues at scale (SP-5) |
| | Billing/GST rework after CA advice (X-10) |

---

## 7. Team and ceremonies

| Role | Count (baseline) | Notes |
|---|---|---|
| Founder / product owner | 1 | Decisions, design partners, sales |
| Tech Lead | 1 | Architecture, journey engine, reviews |
| Backend engineers | 2 | Data/integrations; messaging |
| Frontend engineers | 2 | App UI; canvas + admin |
| Full-stack / DevOps / Billing | 1 | Billing, email, observability |
| Designer | 0.5 | From P0 |
| Support / CSM | 1 from Sprint 6 | Needed for beta + SLA (doc 13 §15) |

Ceremonies: 2-week sprints; planning (Mon wk1), demo to founder + 1–2 design partners (Fri wk2), retro; daily async stand-up; weekly risk review using doc 17 register; weekly external-approvals check (X-items).

Definition of Done: per doc 11 (15-item DoD), plus for billing stories: ledger property tests pass and reconciliation job green in staging.

---

## 8. Beta plan — 10 design-partner merchants

### 8.1 Selection criteria

| Criterion | Target mix |
|---|---|
| Platform | Shopify, India, live for ≥ 6 months |
| Size | 4 small (< ₹10 lakh GMV/month), 4 mid (₹10–75 lakh), 2 larger (₹75 lakh+) |
| COD share | ≥ 5 merchants with COD ≥ 40% of orders (tests COD playbooks) |
| Current tool | ≥ 5 currently using a competitor (Interakt/Wati/AiSensy/etc.) — tests migration |
| WhatsApp | Has or can get a verified Meta business; willing to pay Meta directly |
| Developer | ≥ 2 merchants (or their agencies) who will use API/webhooks |
| Commitment | Weekly 30-min feedback call; share anonymised metrics; case-study consent (optional) |

Source: owner's agency/client network and Shopify-brand communities. Recruit during P0–Sprint 3; sign a short design-partner agreement (data processing terms, no SLA beyond doc 13 Starter-level targets, beta disclaimer).

### 8.2 Terms (HYPOTHESIS)

- Free during beta (Meta charges paid by merchant directly, as always).
- After GA: 50% off list price for 6 months, then list.
- Direct line to founder; weekly release notes.

### 8.3 Beta phases

| Phase | When | Merchants | Focus |
|---|---|---|---|
| Closed alpha | End S5 (M-B) | 2–3 friendly stores | Real orders; COD + cart flows; daily monitoring |
| Beta wave 1 | S6 | Partners 1–5 | Self-onboarding with help; measure time to M1/M2 |
| Beta wave 2 | S7 | Partners 6–10 | Self-serve without help; API/webhooks partners |
| Post-GA beta | GA + 4 weeks | All 10 | Billing live (paid conversion at end), retention |

### 8.4 Beta exit criteria (all must be true for GA marketing push)

- ≥ 8 of 10 merchants reached M2 (first message delivered).
- Median time to M1 (armed) ≤ 30 min; record time to M2 (depends on Meta template approval). The prior session's onboarding p50 ≈ 26 min is an estimate to validate [DIGEST §17][ESTIMATE]. **Do not publish "live in 30 minutes" until this is measured** (doc 13 principle P-5).
- Zero cross-tenant data incidents; zero ledger drift.
- Webhook delivery success ≥ 99.5% after retries over 14 days.
- ≥ 6 of 10 say they would be "very disappointed" without the product (Sean Ellis-style survey) — HYPOTHESIS target.
- ≥ 5 agree to convert to paid at the beta discount.

---

## 9. Launch checklist (GA)

### 9.1 Product and engineering
- [ ] All P1 epics done per DoD (doc 11); no open Sev1/Sev2 bugs.
- [ ] RLS isolation test suite green (doc 11 ~60 tests); composite FK rules verified (doc 00 §6.6).
- [ ] Load tests passed (S7-1 targets).
- [ ] Backups + restore drill done; runbooks for top alerts (doc 12).
- [ ] Webhook retries/backoff/DLQ/replay verified with a chaos test.
- [ ] STOP/opt-out keywords tested on WhatsApp; email unsubscribe tested.
- [ ] Security review closed; secrets in KMS; admin access audited.

### 9.2 External approvals
- [ ] Meta Business Verification approved; Tech Provider + App Review approved; Embedded Signup live for real merchants.
- [ ] Meta INR-billing deadline confirmed with Meta (OD-10) and merchant guidance published.
- [ ] Razorpay live mode with Subscriptions + UPI Autopay.
- [ ] Shopify app review approved (or launch direct-only with listing pending, decision OD-09).
- [ ] SES production access.

### 9.3 Commercial and legal
- [ ] Legal entity + GSTIN in place (OD-03).
- [ ] CA sign-off on SAC, invoice format, wallet GST treatment (OD-14).
- [ ] Terms of Service, Privacy Policy, DPA, refund/cancellation policy published (doc 10).
- [ ] DPDP counsel review done (OD-08); consent notice text approved; transactional-consent derivation decision (OD-12).
- [ ] Pricing page shows HYPOTHESIS prices **approved by owner as final** (OD-16), SLA table from doc 13 §15, approved Meta copy ("billed directly by Meta, we add nothing").
- [ ] **No "0% markup" claim anywhere.** No "live in 30 minutes" claim unless beta data supports it.
- [ ] Competitor comparison content (if any) only uses digest facts with dates; no "Ask AI"-style biased prompts (Retner pattern noted in [DIGEST §2][CONFIRMED]).

### 9.4 Support and operations
- [ ] Help centre: ≥ 25 articles (onboarding, each playbook, billing, API).
- [ ] Ticketing tool configured with SLA timers per plan (doc 13 §15).
- [ ] On-call rotation for platform Sev1 (internal); **Enterprise 24×7 SLA not sold until ≥ 4-person roster** (doc 13 §15.4).
- [ ] Status page live.
- [ ] Billing reconciliation jobs green for 14 days in production (beta).

### 9.5 Go-to-market
- [ ] 3 case studies or quotes from design partners (with permission; metrics clearly labelled as merchant-reported).
- [ ] Launch email to waitlist; agency partner outreach.
- [ ] Analytics on funnel (signup → M1 → M2 → paid).

---

## 10. Success metrics

### 10.1 Delivery metrics (during P1)

| Metric | Target |
|---|---|
| Sprint goal hit rate | ≥ 70% of sprints meet their "a merchant can…" goal |
| Velocity vs estimate | Track actual eng-weeks per epic; re-plan if any epic > 130% of estimate |
| Escaped defects in beta | < 5 Sev2+ per sprint after S5 |
| External approvals | Meta App Review approved before end of S5 |

### 10.2 Product metrics (first 90 days after GA) — targets are HYPOTHESIS

| Metric | Definition | Target |
|---|---|---|
| Activation M1 | % of trials that arm ≥ 1 journey within 24 h | ≥ 60% |
| Activation M2 | % of trials with first message delivered within 3 days | ≥ 45% |
| Time to M2 (median) | Signup → first delivered message | ≤ 1 day |
| Trial → paid | % of trials converting by day 14 (+ extension) | ≥ 15% |
| Paying merchants | Count at GA + 90 days | 50 (6-builder plan) |
| Logo churn | Monthly | ≤ 5% Starter, ≤ 3.5% Growth, ≤ 2% Scale (doc 13 §14) |
| Recovered revenue | Attributed revenue from cart + COD-to-prepaid flows, per merchant per month (last-click, OD-13 window) | Report, then set baseline |
| Recovered revenue per ₹ of Meta spend | Attributed revenue / estimated Meta spend | Report; key sales proof point (doc 13 §13.4) |
| COD confirmation response rate | % of COD confirmation messages answered | Report baseline |
| Webhook delivery success (after retries) | | ≥ 99.5% |
| Support SLA attainment | % tickets within doc 13 §15 target | ≥ 90% |
| Billing accuracy | Ledger drift incidents; invoice corrections | 0 drift; < 1% invoices corrected |
| NPS / CSAT | | CSAT ≥ 4.5/5 (support quality is the market's top complaint [DIGEST §15.2][INFERRED]) |

---

## 11. P2 and P3 outline (indicative)

| Phase | Feature | Rough size (eng-wk, ESTIMATE) | Key external dependency |
|---|---|---|---|
| P2 | Shared inbox | 8–10 | — |
| P2 | SMS (DLT) | 5–7 | Merchant DLT entity/headers/templates; aggregator contract [EXT-VERIFY] |
| P2 | AI copy/template assistant | 3–4 | LLM provider; OD-06 |
| P2 | AI support bot + inbox copilot | 10–14 | Pilot economics (₹5/resolution is planning only; −17% margin risk [DIGEST §17]) |
| P2 | MCP server (dry-run, inactive-by-default assistants — pattern seen at Retner [DIGEST §2][CONFIRMED]) | 3–5 | API from P1 |
| P2 | Pop-ups / lead capture | 4–6 | Shopify theme app extension review [EXT-VERIFY] |
| P2 | WooCommerce | 5–7 | — |
| P2 | A/B tests | 3–4 | — |
| P2 | Agency workspaces | 4–6 | Partner program terms |
| P3 | RCS | 5–8 | RCS aggregator + brand verification [EXT-VERIFY] |
| P3 | Instagram DM | 5–7 | Meta app review for Instagram permissions [EXT-VERIFY] |
| P3 | Web push | 3–5 | — |
| P3 | AI voice (adapter) | 6–10 | Telecom/DND counsel (OD-11) |
| P3 | Catalog + in-chat payments | 6–8 | Meta/payment rules [EXT-VERIFY] |
| P3 | BSP `platform_wallet` | 4–6 | BSP contract; wallet counsel (OD-05); doc 13 §10.5 |

P2 total ≈ 45–63 eng-weeks; P3 ≈ 35–50 (ESTIMATE). Re-estimate after P1.

---

## 13. Sprint capacity and load check (6-builder baseline, ESTIMATE)

Capacity per sprint = 6 builders × 2 weeks = 12 eng-weeks raw; at A-2 focus the plan loads ~11.5 per sprint (81 / 7 ≈ 11.6). The table shows where each epic's effort lands, so the EM can see overloaded sprints early.

| Epic (total) | S1 | S2 | S3 | S4 | S5 | S6 | S7 | Total |
|---|---|---|---|---|---|---|---|---|
| E1 Foundations (7) | 4 | 1 | — | — | — | 2 (onboarding wizard) | — | 7 |
| E2 Tenancy/DB/secrets (4) | 3 | 1 | — | — | — | — | — | 4 |
| E3 Shopify connect (7) | 2 | 3.5 | — | — | — | — | 1.5 (listing fixes) | 7 |
| E4 Contacts & consent (6) | — | 3 | 2 | — | — | 1 (erasure UI) | — | 6 |
| E5 WhatsApp (9) | 1.5 | 3 | 2 | 1 (quality/tier) | 1.5 (inbound polish) | — | — | 9 |
| E6 Email (4) | — | 1.5 | 1.5 | 0.5 | 0.5 | — | — | 4 |
| E7 Segments (4) | — | — | 3 | 1 | — | — | — | 4 |
| E8 Campaigns (5) | — | — | 3 | 1 | 1 | — | — | 5 |
| E9 Journeys (9) | — | — | 1.5 | 5 | 1.5 | 1 | — | 9 |
| E10 Prebuilt journeys (4) | — | — | — | — | 3 | 1 | — | 4 |
| E11 Attribution (4) | — | — | — | — | 1.5 | 2.5 | — | 4 |
| E12 API + webhooks (6) | — | — | — | 2 | 3 | 1 | — | 6 |
| E13 Billing (7) | 0.5 | 0.5 | 0.5 | 1.5 | 2 | 1.5 | 0.5 | 7 |
| E14 Admin (2) | — | — | — | — | — | 2 | — | 2 |
| E15 Hardening (3) | — | — | — | — | — | — | 3 | 3 |
| Beta-feedback fixes (funded from the +20% contingency, A-4) | — | — | — | — | — | — | (+5) | (outside 81) |
| **Sprint load (planned epics)** | **11** | **13.5** | **13.5** | **12** | **14** | **12** | **5 (+5 fixes)** | **81** |

Reading the table:
- **Sprints 2, 3 and 5 are overloaded** (13.5, 13.5 and 14 eng-weeks against ~12). Plan: pull E6 email adapter work into P0 (SP-7 already builds most of it) and move S5-6 (Shopify Billing) to S6 if Sprint 4 velocity is below 90%.
- Sprint 7 is deliberately light on new work: ~5 eng-weeks are reserved for beta feedback fixes, funded from the recommended +20% contingency (A-4). Without contingency, the overload in S2/S3/S5 (≈5 eng-weeks) consumes this slack — this is why 14 weeks is the realistic end of the 12–14 range.
- If any sprint finishes below 80% of its planned load, the EM re-plans the remaining sprints immediately rather than "catching up later".

---

## 14. P0 day-by-day plan (2 weeks)

| Day | Engineering | External / founder |
|---|---|---|
| D1 (Mon wk1) | Kick-off; repo + CI skeleton; access to Supabase, Vercel, AWS, Trigger.dev, Upstash | **OD-03 legal entity decided**; OD-01 name shortlist; email Meta about INR deadline (OD-10) |
| D2 | Supabase dev/staging; first migration with `workspaces` + RLS template; pgTAP harness | Meta Business Manager set-up; start Business Verification (X-3) |
| D3 | SP-1 Embedded Signup with test WABA; SP-2 Shopify dev store + OAuth | Shopify Partner account + app record (X-6); Razorpay sign-up (X-7) |
| D4 | SP-3 Trigger.dev durable delay test; SP-6 canvas prototype starts | CA engaged (X-10); DPDP counsel shortlist (X-9) |
| D5 | Demo day 1: what we learned; list of unknowns remaining | Design-partner outreach list (20 names) |
| D6 (Mon wk2) | KMS envelope encryption library; SP-4 Razorpay + Shopify Billing test mode | Design-partner agreement draft (OD-20) |
| D7 | SP-5 RLS performance at 5M rows; SP-7 email adapter | Meta App Review screencast script |
| D8 | Observability baseline; app shell + tokens | Submit Meta Tech Provider/App Review if BV complete (else queue) |
| D9 | Spike write-ups (1 page each: answer, risk, recommendation) | Name decision (OD-01) |
| D10 (Fri wk2) | P0 exit review; Sprint 1 planning | Confirm hiring status (OD-02); decision meeting on OD-04, OD-06, OD-18, OD-20 |

P0 exit criteria (all must be true to start Sprint 1): CI green with RLS tests; all 7 spikes have a written answer; X-3 started; OD-03 decided; Sprint 1 backlog estimated.

---

## 15. RACI for key P1 deliverables

R = responsible, A = accountable, C = consulted, I = informed.

| Deliverable | Founder | EM | TL | Backend | Frontend | FS/Billing | Designer | Counsel/CA |
|---|---|---|---|---|---|---|---|---|
| Legal entity + external approvals | A/R | I | C | — | — | C | — | C |
| Architecture + RLS rules | I | C | A/R | R | C | C | — | — |
| WhatsApp channel (E5) | I | I | A | R | C | — | — | — |
| Shopify connect (E3) + app review | C | I | A | R | C | — | C | — |
| Journey builder (E9) | C | I | A/R | C | R | — | R | — |
| Prebuilt journeys (E10) copy | A | I | C | R | R | — | C | C (consent) |
| Billing, wallet, invoices (E13) | C | I | C | C | R | A/R | C | C (CA) |
| Pricing page + plans | A | I | — | — | R | R | R | C |
| Consent model + notices | A | I | R | R | C | — | — | C (DPDP) |
| Launch checklist | A | R | R | R | R | R | C | C |
| Beta programme | A/R | C | C | I | I | I | C | — |

---

## 16. Environments and release strategy

| Environment | Purpose | Data | Deploy |
|---|---|---|---|
| Local | Development | Seeded fake data | — |
| Preview (per PR) | Review UI and API changes | Seeded fake data, shared dev DB branch [EXT-VERIFY Supabase branching] | Automatic |
| Staging | Integration with Meta test WABA, Shopify dev stores, Razorpay test mode | Fake + test stores only | On merge to main |
| Production | Design partners and GA | Real merchant data | Manual promote from staging, at least daily during beta |

Release rules:
- Feature flags (`feature_flags` table) for every playbook and for billing channels, so beta merchants can be switched per workspace.
- Database migrations follow doc 12 migration-safety rules (expand → migrate → contract); no destructive migration during beta weeks without a restore point.
- Weekly release notes to design partners (Friday).
- Billing changes (E13) ship behind a flag and run in "shadow mode" for one week: ledger journals are written and reconciled, but no money is charged.

---

## 17. Velocity tracking and re-plan rules

| Signal | Rule |
|---|---|
| Actual eng-weeks per epic | Logged weekly against §4.1 estimate |
| Epic > 130% of estimate | EM proposes a scope cut inside that epic or from a later epic within 2 days |
| Cumulative actual > 115% of plan by end of S3 | Trigger re-baseline: either add a sprint (communicate new GA date) or adopt parts of the cut-down list (§6.3) — founder decides |
| Meta App Review not approved by end of S4 | Activate BSP fallback for closed alpha (R-01) |
| Fewer than 6 design partners signed by S4 | Founder spends ≥ 50% of time on recruitment until fixed (R-28) |
| Any isolation (RLS) test failure in main | Stop-the-line: fix before any other merge |

Re-estimation points: end of P0 (after spikes), end of S3 (after first real velocity), end of P1 (for P2 sizing).

---

## 18. Challenges to doc 00

1. Doc 00 §4 says P1 is "12–14 weeks with ~6 builders". This holds only with **zero contingency** (81 / 6 = 13.5). We recommend communicating **14–16 weeks** externally and keeping 12–14 as the internal target.
2. The cut-down P1 for a solo founder removes email and the visual journey builder, both in doc 00 §4 P1 scope — needs owner approval (OD-22).
3. Shopify App Store listing may not be ready at GA (review lead time). GA on the direct channel first is recommended.
