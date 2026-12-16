# 17 — Risks, Open Decisions and Decision Log

Owner team: Billing & Delivery (Engineering Manager lead)
Status: planning document, 15 Dec 2026. **Nothing is built.** Prices are HYPOTHESIS, estimates ESTIMATE, external rules [EXT-VERIFY]. Competitor facts only from `research/research-digest.md` as [DIGEST §x][TAG].

How to use this doc:
- **§1 Risk register** — reviewed weekly in the delivery risk review (doc 16 §7). Each risk has an owner role and a **trigger**: the observable signal that the risk is happening and the mitigation/contingency must start.
- **§2 Open owner decisions** — things only the owner can decide. Each has options, our recommendation, a deadline, and what it blocks.
- **§3 Decision log** — decisions already made (mostly in doc 00). Changing one needs a new log row, not a silent edit.

Scales: Likelihood (L) and Impact (I) are 1–5. Score = L × I. ≥ 15 = red, 8–14 = amber, ≤ 7 = green.

Owner roles: **FO** Founder/Owner, **EM** Engineering Manager, **TL** Tech Lead, **BE** Billing Engineer, **PA** Pricing Analyst, **SEC** Security Engineer, **SRE** SRE/DevOps, **MSG** Messaging Engineer, **PM** Product Manager, **CS** Support/CSM lead, **LEG** external counsel (engaged by FO), **CA** chartered accountant (engaged by FO).

---

## 0. Top 10 to act on now

| # | Item | Why now |
|---|---|---|
| 1 | **OD-10 Confirm Meta INR-billing deadline (31 Dec 2026)** | Relayed from a third-party source, unverified, 16 days away (doc 00 §6.7). |
| 2 | **OD-03 Legal entity** | Blocks Meta Business Verification, Razorpay KYC, GST, Shopify Partner terms. Owner's agency is a sole proprietorship — flagged. |
| 3 | **OD-02 Team size and budget** | Every date in doc 16 depends on it. |
| 4 | **OD-04 Direct Tech Provider vs BSP** | Decides the P0 critical path (Meta App Review vs BSP contract). |
| 5 | **OD-09 Shopify listing + billing confirmation** | Decides whether Shopify Billing work (E13) is needed for launch. |
| 6 | R-01 Meta Tech Provider approval delay | Critical-path item for closed alpha (doc 16 M-B). |
| 7 | R-12 Gateway fees eroding margin | Drives OD-05 (wallet for WhatsApp). |
| 8 | OD-08 DPDP counsel | Consent design (3 purposes) needs counsel before GA. |
| 9 | OD-12 Transactional consent derivation | Without it, COD/order-status messages may be blocked. |
| 10 | OD-14 GST/SAC with CA | Needed before the first paid invoice. |

---

## 1. Risk register (50 risks)

### 1.1 External platforms and approvals

| ID | Risk | L | I | Score | Owner | Mitigation | Trigger |
|---|---|---|---|---|---|---|---|
| R-01 | Meta Tech Provider onboarding / App Review for advanced WhatsApp permissions is delayed or rejected, so real merchants cannot onboard via Embedded Signup [EXT-VERIFY lead times]. | 4 | 5 | 20 | FO + TL | Submit in P0 week 1 with a clean screencast from SP-1; keep the `WhatsAppProvider` adapter BSP-ready; pre-negotiate a fallback BSP (e.g. Gupshup/360dialog per doc 00 §3) for design partners. | No approval by end of Sprint 4; or a rejection notice. |
| R-02 | Meta Business Verification fails because legal documents don't match the business name (sole proprietorship vs new entity mismatch). | 3 | 5 | 15 | FO | Decide OD-03 first; ensure name/address identical across GST, bank, website, Meta. | Verification "more info needed" or rejected. |
| R-03 | Meta INR-billing change (deadline 31 Dec 2026, unverified) changes how merchants pay Meta and breaks our estimates/onboarding copy. | 3 | 4 | 12 | FO | Confirm with Meta now (OD-10); keep currency per `channel_rate_cards` row; merchant guidance article. | Meta confirms a change or merchant reports billing errors. |
| R-04 | Meta changes pricing model / rates (category definitions, free windows) after we publish estimates. | 4 | 3 | 12 | MSG + PA | Rate card table with effective dates; estimate disclaimers (doc 13 §10.3); weekly check of Meta pricing page. | Meta announcement; estimate-vs-actual gap > 10%. |
| R-05 | Shopify app review takes longer than planned or requires changes (billing, privacy webhooks, UX), delaying App Store listing [EXT-VERIFY]. | 4 | 3 | 12 | TL + PM | Submit by Sprint 6; follow Shopify requirements checklist from SP-2; GA on direct channel first. | Review > 4 weeks or change requests > 2 rounds. |
| R-06 | Shopify requires Shopify Billing for merchants who signed up on our site but use the listed app; our Razorpay channel is then non-compliant for them. | 3 | 4 | 12 | FO + BE | Confirm with Shopify Partner Support (OD-09); design supports both channels (doc 13 §6). | Shopify reply or review feedback says so. |
| R-07 | Shopify revenue-share or Billing API terms change, hurting USD-channel margin [EXT-VERIFY]. | 2 | 3 | 6 | PA | Price USD plans with headroom (doc 13 §3.1); monitor Partner terms. | Shopify partner terms update email. |
| R-08 | Razorpay KYC/Subscriptions activation delayed (entity/GST not ready). | 3 | 3 | 9 | FO + BE | Start after OD-03; publish terms/refund pages early (needed for KYC) [EXT-VERIFY]. | Not active by end of Sprint 4. |
| R-09 | Holding merchant money in a wallet for third-party spend (BSP WhatsApp in P3) triggers payment-aggregator / prepaid-instrument regulation [EXT-VERIFY]. | 2 | 5 | 10 | LEG + FO | Keep `merchant_direct_meta` default; wallet spend only on our own services until counsel confirms (doc 13 §7.1). | Decision to launch `platform_wallet`; counsel opinion. |
| R-10 | Meta number quality rating drops / messaging tier limits block merchant sends (spammy broadcasts). | 4 | 3 | 12 | MSG | Quality monitoring, frequency caps, consent checks, warnings before large broadcasts (doc 07). | Quality rating "medium/low" on any merchant number. |
| R-11 | Template rejections slow onboarding (M2 delayed), hurting trial conversion. | 4 | 3 | 12 | PM + MSG | Pre-approved-style template library with guidance; show expected approval time; M1 "armed" milestone (doc 16 §8.4). | Template rejection rate > 30% in beta. |

### 1.2 Commercial and pricing

| ID | Risk | L | I | Score | Owner | Mitigation | Trigger |
|---|---|---|---|---|---|---|---|
| R-12 | Gateway fees on large wallet top-ups erode margin (2% assumption: Growth ₹38,696 top-up ≈ ₹774 fee vs ₹5,999 plan; Scale contribution ~56% → ~29–31%) [DIGEST §17][ESTIMATE]. | 3 | 4 | 12 | PA + BE | `merchant_direct_meta` default; UPI/bank transfer first; convenience fee only if legal (OD-15); transparent platform fee in P3 (doc 13 §13.5). | Blended fee on top-ups > 1.2% or `platform_wallet` launched. |
| R-13 | Price points (₹2,499 / ₹5,999 / ₹14,999 HYPOTHESIS) are wrong: too high vs AiSensy ₹1,500 [DIGEST §5][CONFIRMED] or too low to fund support. | 3 | 4 | 12 | PA | Validate with 10 design partners + 20 prospect interviews; keep "plans by volume" structure so price changes are simple. | Trial→paid < 8% or > 30% with price as top objection/non-issue. |
| R-14 | Volume-only plans (all features on Starter) mean large merchants stay on cheap plans by keeping contacts low (cleaning lists). | 3 | 3 | 9 | PA | MMH limit as second axis; seats; monitor plan fit; Enterprise for SLAs. | > 20% of merchants above ₹75 lakh GMV on Starter. |
| R-15 | Merchants compare our ₹ price to competitor "0% markup" wallets and assume we are more expensive, since we cannot claim 0% markup (doc 13 §10.4). | 3 | 3 | 9 | PM | Clear copy: "billed by Meta directly, we add nothing"; show estimate transparency as a strength. | Sales objections logged ≥ 5 times. |
| R-16 | Meta rates higher than planning figure (₹0.9926 vs ₹0.8631) raise merchants' total cost by ~11–13%, hurting perceived ROI and churn (doc 13 §13.4). | 3 | 3 | 9 | PA | Lead with "recovered revenue per ₹ of Meta spend"; utility-first playbooks (cheaper category). | Merchant cost complaints; churn reasons. |
| R-17 | Unit-economics assumptions (support cost, infra, churn) are wrong; contribution lower than modelled (doc 13 §14). | 3 | 3 | 9 | PA | Track real cost per merchant monthly from beta; re-run model at GA + 60 days. | Contribution per plan < 80% of model. |
| R-18 | AI support at ₹5/resolved chat is loss-making (−17% gross margin in prior model) [DIGEST §17][ESTIMATE]. | 4 | 3 | 12 | PA + AI lead | Pilot before publishing (doc 00 §5); price after pilot; cap usage. | Pilot cost per resolution > ₹4. |
| R-19 | Low trial→paid conversion because no card is required (low commitment). | 3 | 3 | 9 | PM | Strong activation (M1/M2), day 10/13 nudges, sales touch for high-GMV trials. | Conversion < 10% for 2 months. |
| R-20 | Enterprise deals sold with 24×7 Sev1 SLA before a ≥4-person roster exists; SLA breaches and reputational damage (doc 13 §15.4). | 2 | 4 | 8 | FO + CS | Hard gate in launch checklist; contracts template without 24×7 until roster exists. | Any Enterprise deal in pipeline asking 24×7. |
| R-21 | Card e-mandate limits on recurring debits above a threshold (cited ₹15,000) cause failed Scale renewals (₹17,699 incl. GST) [EXT-VERIFY]. | 3 | 2 | 6 | BE | Prefer UPI Autopay / e-NACH / annual for Scale; dunning handles "awaiting authentication" (doc 13 §6.2). | Scale renewal failure rate > 10%. |

### 1.3 Delivery and team

| ID | Risk | L | I | Score | Owner | Mitigation | Trigger |
|---|---|---|---|---|---|---|---|
| R-22 | Team smaller than 6 builders → P1 slips to 17–20 weeks (5/4 builders) or 36–60 weeks (solo) [DIGEST §17][ESTIMATE]. | 4 | 4 | 16 | FO + EM | Decide OD-02; adopt cut-down scope (doc 16 §6.3) if < 6. | Hiring not complete by P0 end. |
| R-23 | The 81 eng-week estimate is low-confidence; real effort 20–50% higher. | 4 | 4 | 16 | EM | +20% contingency; re-plan at end of every sprint with actuals; cut scope not quality. | Any epic > 130% of estimate; cumulative > 115% by S3. |
| R-24 | Scope creep (e.g. AI drafting into P1, inbox pulled forward) breaks the plan. | 3 | 4 | 12 | FO + PM | Doc 00 change process; OD-06 decided before S1. | New P1 items without a removed item of equal size. |
| R-25 | Key-person dependency on Tech Lead (journey engine + architecture). | 3 | 4 | 12 | EM | Pairing on E9; ADRs; second engineer owns Trigger.dev ops. | TL out > 1 week. |
| R-26 | Hiring engineers with WhatsApp/Shopify experience takes longer than P0. | 3 | 3 | 9 | FO | Start hiring now; contractors for E3/E5; spikes de-risk learning. | Roles unfilled by Sprint 1. |
| R-27 | Founder decision latency (owner runs an agency too) blocks sprints. | 3 | 3 | 9 | FO + EM | 48-hour decision SLA; weekly decision meeting; this doc's deadlines. | Any OD past its deadline. |
| R-28 | Design partners not recruited in time or disengage, so beta exit criteria (doc 16 §8.4) cannot be met. | 3 | 3 | 9 | FO | Recruit 15 to land 10; clear benefits (doc 16 §8.2). | < 6 signed partners by Sprint 4. |
| R-29 | Cut-down P1 (no visual builder, no email) is not competitive enough; COD/cart/journey builder is the highest-competition area [DIGEST §15.8][INFERRED]. | 3 | 3 | 9 | PM | Use cut-down only if forced; ship builder in P1.5 quickly; lead with webhooks/API/transparency. | Lost deals citing missing builder. |

### 1.4 Technology, data and security

| ID | Risk | L | I | Score | Owner | Mitigation | Trigger |
|---|---|---|---|---|---|---|---|
| R-30 | Cross-tenant data leak due to RLS/composite-FK mistakes (prior 001_init.sql had RLS only on contacts and single-column FKs) [DIGEST §17][CONFIRMED]. | 2 | 5 | 10 | SEC + TL | Doc 00 §6.6 rules; pgTAP isolation suite in CI; forced RLS; review every migration. | Any failing isolation test; any bug report showing other tenant data. |
| R-31 | Wallet ledger bugs (double-posting, races) cause wrong balances and lost trust. | 2 | 5 | 10 | BE | Append-only double-entry, idempotency keys, row locks, property tests, nightly reconciliation and freeze-on-drift (doc 13 §8). | Any reconciliation drift > ₹0. |
| R-32 | Webhook ingress overload (Shopify order bursts on sale days) drops or delays events → cart/COD flows late. | 3 | 4 | 12 | SRE | Separate `ingress` project (insert-only); queue-based processing; load test (doc 16 S7-1). | Ingress p95 > 2 s or backlog > 10 min. |
| R-33 | Trigger.dev limits/cost at high journey volume (10k+ concurrent enrollments) [EXT-VERIFY]. | 3 | 3 | 9 | TL | SP-3 spike; batching; fallback to own queue workers if needed. | Spike shows throughput < 2× target. |
| R-34 | Postgres performance at scale with RLS on large tables (`messages`, `message_events`). | 3 | 3 | 9 | TL | SP-5; partitioning plan; rollups in `daily_metrics`; ClickHouse after ~1k merchants (doc 00 §2). | p95 query > 500 ms on dashboards. |
| R-35 | Provider tokens leaked (WABA tokens, Shopify tokens). | 2 | 5 | 10 | SEC | KMS envelope encryption per workspace (doc 00 §2); least-privilege; rotation runbook. | Secret-scanning alert; anomalous token use. |
| R-36 | Shopify abandoned-checkout signal timing differs from our 30-min default (Interakt fires after 15 min [DIGEST §3][CONFIRMED]); recovery rates lower than competitors. | 3 | 2 | 6 | MSG | SP-2 measures actual timing; configurable delay. | Beta recovery rate below merchant's previous tool. |
| R-37 | Infra costs exceed estimates (USD 820–1,870/month at 1k merchants) [DIGEST §17][ESTIMATE]. | 2 | 3 | 6 | SRE | Cost dashboards per tenant; alerts on spend. | Monthly infra > 1.3× estimate per merchant. |
| R-38 | Outage of a single provider (Meta Cloud API, SES, Supabase, Vercel) stops sends. | 3 | 4 | 12 | SRE | Adapters; retries with backoff; status page; runbooks (doc 12). | Provider incident > 30 min. |

### 1.5 Legal, compliance and privacy

| ID | Risk | L | I | Score | Owner | Mitigation | Trigger |
|---|---|---|---|---|---|---|---|
| R-39 | DPDP Act 2023 / Rules interpretation differs from our consent model (3 purposes, notice versions) [EXT-VERIFY]. | 3 | 4 | 12 | LEG + FO | Engage DPDP counsel (OD-08) before GA; consent ledger is flexible by design. | Counsel opinion requires changes; regulator guidance. |
| R-40 | Transactional consent derived from order placement (doc 00 §6.1, OPEN) is not accepted by counsel/Meta, blocking COD/order-status messages. | 3 | 5 | 15 | LEG + PM | OD-12; fallback: explicit checkout checkbox/notice via Shopify; consent capture at COD confirmation. | Counsel says derivation insufficient. |
| R-41 | Contracting entity is a sole proprietorship → unlimited personal liability, harder enterprise sales, possible mismatch with Meta/Shopify/Razorpay expectations. | 3 | 4 | 12 | FO + CA | OD-03: form Pvt Ltd/LLP before contracts, or accept risk knowingly. | Before first Meta/Razorpay application. |
| R-42 | Misleading-claims exposure from marketing copy ("0% markup", ROI numbers, "live in 30 minutes") [EXT-VERIFY consumer-protection / advertising codes]. | 2 | 4 | 8 | PM + LEG | Doc 13 §10.4 approved copy; beta-validated claims only; competitor ROI claims are [VENDOR-CLAIM] and must not be copied. | Any draft copy containing banned claims. |
| R-43 | Card convenience fee implemented in a way that breaks card-network/RBI/gateway rules [EXT-VERIFY]. | 2 | 3 | 6 | LEG + BE | Do not launch without counsel + Razorpay confirmation (OD-15). | Decision to enable convenience fee. |
| R-44 | GST errors (wrong SAC, place of supply, wallet treatment, Shopify-billed revenue) → penalties and invoice re-issue. | 3 | 3 | 9 | CA + BE | CA sign-off before first invoice (OD-14); credit-note flow; e-invoicing-ready design (doc 13 §12). | CA review findings; GST notice. |
| R-45 | SMS DLT and telecom/DND rules (P2) and AI voice calls (P3) breach TRAI rules if launched without counsel [EXT-VERIFY]. | 2 | 4 | 8 | LEG + MSG | OD-11 counsel before P3 voice; merchant's own DLT entity (doc 00 §2). | P2 SMS start; P3 voice planning. |
| R-46 | Shopify mandatory privacy webhooks or data-retention obligations mishandled → app delisting [EXT-VERIFY]. | 2 | 4 | 8 | SEC | Implemented in Sprint 2 (S2-3); tested in QA. | Shopify compliance notice. |

### 1.6 Market and customer

| ID | Risk | L | I | Score | Owner | Mitigation | Trigger |
|---|---|---|---|---|---|---|---|
| R-47 | Incumbents with unique moats (GoKwik Network cross-merchant data + RTO scoring [DIGEST §1][CONFIRMED]) bundle engagement cheaply with checkout, making it hard for us to win COD-heavy brands. | 3 | 4 | 12 | FO + PM | Position on openness (API/webhooks every plan), transparency, support quality; integrate with checkouts (GoKwik, Shopflo are integrations at Retner [DIGEST §2][CONFIRMED]). | Lost-deal reasons cite bundle pricing. |
| R-48 | Our support quality fails at scale — the market's top complaint [DIGEST §15.2][INFERRED] — eroding our key differentiator. | 3 | 4 | 12 | CS | SLA table (doc 13 §15) measured monthly; hire support before GA; help centre. | SLA attainment < 85% for a month. |
| R-49 | Competitors add "API/webhooks on every plan" quickly, reducing differentiation. | 3 | 2 | 6 | PM | Compete on reliability (retries, DLQ, replay), docs quality and MCP (P2). | Competitor announcement. |
| R-50 | Multi-channel promise (Email+SMS+RCS+WhatsApp) delayed to P2/P3 while competitors (Kwik, Retner, BiteSpeed) already claim it [DIGEST §15.6][INFERRED]. | 3 | 3 | 9 | PM | Honest positioning in P1 (WhatsApp + email); P2 SMS early. | Lost deals citing channels. |

Total: 50 risks. Red (≥15): R-01, R-02, R-22, R-23, R-40.

### 1.7 Heat map (count of risks by likelihood × impact)

| L \ I | 1 | 2 | 3 | 4 | 5 |
|---|---|---|---|---|---|
| **5** | — | — | — | — | — |
| **4** | — | — | R-04, R-05, R-10, R-11, R-18 | R-22, R-23 | R-01 |
| **3** | — | R-21, R-36, R-49 | R-08, R-14, R-15, R-16, R-17, R-19, R-26, R-27, R-28, R-29, R-33, R-34, R-44, R-50 | R-03, R-06, R-12, R-13, R-24, R-25, R-32, R-38, R-39, R-41, R-47, R-48 | R-02, R-40 |
| **2** | — | — | R-07, R-37, R-43 | R-20, R-42, R-45, R-46 | R-09, R-30, R-31, R-35 |
| **1** | — | — | — | — | — |

Pattern: the highest risks are **external (Meta, entity) and delivery (team size, estimate confidence)**, not technical. The technical risks with impact 5 (R-30 tenancy leak, R-31 ledger bugs, R-35 token leak) are kept at likelihood 2 only if the controls in docs 10, 11 and 13 are actually built and tested — they must not be cut from scope.

### 1.8 Contingency playbooks for red risks

**R-01 Meta Tech Provider approval delayed**
1. Week 0 (trigger: no approval by end of S4): founder contacts Meta partner support; TL reviews rejection reasons, fixes screencast/permissions use-case text, resubmits within 3 working days.
2. In parallel: sign the pre-agreed BSP fallback (OD-04 option c); BE2 implements the BSP adapter variant of `WhatsAppProvider` (≈1–1.5 eng-weeks ESTIMATE, taken from E15 hardening buffer or by moving E14 admin to post-GA).
3. Design partners onboard via BSP for closed alpha; `whatsapp_billing_mode` stays `merchant_direct_meta` if the BSP supports merchant-direct billing [EXT-VERIFY], otherwise those partners are flagged and billed per BSP terms (no wallet until counsel, R-09).
4. Migrate partners to direct Tech Provider route after approval (re-onboarding needed [EXT-VERIFY]).

**R-02 Meta Business Verification fails**
1. Check exact legal name, address, phone and website match across GST certificate, bank letter, website footer and Meta profile.
2. Resubmit with the document type Meta asks for; if the entity is being formed, wait for the certificate of incorporation rather than submitting the proprietorship.
3. Escalate via partner/BSP contacts if stuck > 3 weeks.

**R-22 Team smaller than 6 builders**
1. Founder decides OD-02 and OD-22 together.
2. Adopt the cut-down scope (doc 16 §6.3) or the 4-builder variant (direct-only billing first).
3. Re-communicate GA dates to design partners; keep beta start tied to Meta approval rather than to the full scope.

**R-23 Estimate too low**
1. Re-baseline at end of S3 (doc 16 §17).
2. Cut in this order: E14 admin polish → Shopify Billing channel (if OD-09 allows direct-first) → wallet top-up UI (keep ledger) → welcome/browse playbooks → segment rule builder (keep presets) → journey canvas polish (keep engine).
3. Never cut: RLS/isolation tests, consent ledger, STOP handling, webhook retries, ledger integrity, hardening epic.

**R-40 Transactional consent derivation rejected**
1. Ship explicit consent capture: Shopify checkout notice + checkbox for order updates on WhatsApp [EXT-VERIFY Shopify checkout extensibility options per plan].
2. COD confirmation sent only where the explicit purpose exists; otherwise fall back to email/SMS (P2) or merchant's manual process.
3. Measure impact on COD playbook coverage in beta; update pricing page claims accordingly.

### 1.9 Risks accepted (no further mitigation planned)

| ID | Why accepted |
|---|---|
| R-07 | Shopify terms are outside our control; pricing headroom is enough. |
| R-37 | Infra costs are small relative to support cost at our scale (doc 13 §14). |
| R-49 | Differentiation through reliability and docs, not feature gating, is hard to copy quickly. |

---

## 1A. Questions to send to external parties this week

### To Meta (partner support / via Business Help)
1. Is there a deadline (we heard 31 Dec 2026) after which WhatsApp Business Platform charges for Indian businesses are billed in INR? What do existing WABAs paying in another currency need to do? (OD-10)
2. For a Tech Provider using Embedded Signup, confirm the merchant is billed directly by Meta and that Tech Providers have no credit line (doc 00 §3).
3. Current India rate card for marketing, utility, authentication and service categories, and which messages are free within the customer service window. (DL-17)
4. Expected App Review timeline for the WhatsApp business management and messaging permissions; what the screencast must show. (R-01)

### To Shopify (Partner Support)
1. Must a listed app bill every Shopify merchant through Shopify Billing, including merchants who sign up on our website first? (OD-09)
2. Can message usage that is a pass-through of third-party costs be charged via usage charges or one-time purchases? (doc 13 §6.3)
3. Is INR pricing possible for Indian merchants via the Billing API, or USD only? (OD-24)
4. Current revenue-share terms for our app. (R-07)
5. Can an unlisted/custom distribution be used during beta with off-Shopify billing? (OD-22)

### To the CA
1. SAC code for our SaaS; GST at wallet top-up vs consumption; Shopify-billed revenue treatment; LUT need; e-invoicing threshold; invoice series format. (OD-14)

### To counsel
1. DPDP: three consent purposes, notice versions, derivation of transactional consent from orders. (OD-08, OD-12)
2. Payments: wallet restricted to our own services — any prepaid-instrument/payment-aggregator issue? Card convenience fee legality and disclosure. (OD-05, OD-15, R-09, R-43)
3. Marketing claims: approve the "billed directly by Meta, we add nothing" wording. (R-42)

---

## 2. Open owner decisions (37)

Format: options, recommendation, deadline (relative to P0 start, illustrative P0 start = 4 Jan 2027), what it blocks.

### OD-01 — Final product name
- **Options:** (a) pick a name now and register domain + trademark search; (b) keep "PLATFORM" placeholder until beta.
- **Recommendation:** (a). Meta Business Verification, Shopify listing, app review screencasts and Razorpay KYC all show the name; changing later costs re-submissions. Avoid "Kwik"/competitor brands (doc 00 §1).
- **Deadline:** before Meta App Review submission (P0 week 2).
- **Blocks:** X-4 Meta App Review, X-6 Shopify listing, domain, brand assets.

### OD-02 — Team size and budget
- **Options:** (a) 6 builders (12–14 wk P1); (b) 5 (~17 wk); (c) 4 (~20 wk); (d) solo founder + AI (~36 wk cut-down / 45–60 wk full) [DIGEST §17][ESTIMATE].
- **Recommendation:** (a) if budget allows ~₹12–16 lakh/month fixed (ESTIMATE, doc 13 §14.3); otherwise (c) with cut-down scope and a fast P1.5. Solo only as a validation path.
- **Deadline:** before P0 starts.
- **Blocks:** every date in doc 16; hiring; cut-down decision OD-22.

### OD-03 — Legal entity contracting with Meta, Shopify, Razorpay (FLAGGED)
- **Context:** the owner's agency is a **sole proprietorship**. That entity would carry unlimited personal liability, mixes agency and SaaS finances, and may complicate enterprise contracts, investment and Meta/Razorpay verification.
- **Options:** (a) form a Private Limited company now; (b) LLP; (c) use the sole proprietorship for beta, migrate later (re-verification of Meta, Razorpay, Shopify, GST likely needed [EXT-VERIFY]).
- **Recommendation:** (a) Pvt Ltd before any external application. Migration later (c) means repeating every verification on the critical path.
- **Deadline:** **immediately** (P0 week 1 at latest).
- **Blocks:** Meta BV (X-3), GST (X-2), Razorpay (X-7), Shopify Partner agreement, invoices, contracts with design partners.

### OD-04 — Direct Meta Tech Provider vs BSP
- **Options:** (a) direct Cloud API as Tech Provider (doc 00 default); (b) BSP/Solution Partner from day 1; (c) direct, with a BSP fallback contract ready.
- **Recommendation:** (c). Direct keeps costs and control; a pre-agreed BSP fallback protects the critical path if App Review stalls (R-01).
- **Deadline:** P0 week 1.
- **Blocks:** X-4, E5 adapter priorities, OD-05.

### OD-05 — Should WhatsApp spend run through our wallet?
- **Options:** (a) No — `merchant_direct_meta` only (launch default); (b) optional `platform_wallet` via BSP in P3; (c) mandatory wallet (like competitors' prepaid wallets, e.g. Bik min ₹10,000 [DIGEST §8][CONFIRMED]).
- **Recommendation:** (a) for P1–P2; (b) in P3 only with counsel sign-off (R-09) and a transparent platform fee (doc 13 §10.5). Gateway fees make (c) margin-negative without a fee (doc 13 §13).
- **Deadline:** confirm (a) before S5 (wallet build); revisit (b) at P3 planning.
- **Blocks:** wallet scope in E13; pricing page copy; BSP contract.

### OD-06 — AI drafting (copy/template assistant) in P1 or P2
- **Options:** (a) P2 as per doc 00; (b) pull a small "suggest template copy" into P1 (~2–3 eng-weeks ESTIMATE).
- **Recommendation:** (a). P1 is already at zero contingency (doc 16 §12). Add AI-ready hooks only.
- **Deadline:** before Sprint 1 planning.
- **Blocks:** sprint plan; doc 15 scope.

### OD-07 — AI approval limits
- **Options:** (a) default ₹500 cap per action, no automatic refunds (doc 00 §8); (b) lower cap ₹200; (c) merchant-configurable from ₹0 with default ₹500.
- **Recommendation:** (c) with default ₹500 and refunds/discounts/credits blocked by default; owner role is the approver for small merchants.
- **Deadline:** before P2 AI support bot build.
- **Blocks:** `ai_policies` design (P2), doc 15.

### OD-08 — DPDP counsel engagement
- **Options:** (a) engage now; (b) engage after beta.
- **Recommendation:** (a). Consent purposes, notices, erasure (HMAC per-workspace) and DPA must be right before real shopper data flows in beta.
- **Deadline:** P0 week 2; opinion by Sprint 4.
- **Blocks:** GA checklist; consent notice text; OD-12.

### OD-09 — Shopify listing and billing path confirmation (with Shopify Partner Support)
- **Questions to ask Shopify:** (1) Must every merchant using the listed app be billed via Shopify Billing, even if they signed up on our website? (2) Can pass-through usage (messages) be billed via usage charges or one-time purchases? (3) Can we offer INR prices to Indian merchants via Shopify Billing, or USD only? (4) Can a non-listed (custom/unlisted) distribution be used for beta with Razorpay billing? [EXT-VERIFY all]
- **Options:** (a) both channels (doc 00 design); (b) Shopify-only billing for all Shopify merchants; (c) direct-only, delay listing.
- **Recommendation:** ask now; build (a); if Shopify says listed apps must bill all Shopify merchants via Shopify, switch to (b) for Shopify merchants and keep Razorpay for WooCommerce/Enterprise.
- **Deadline:** answer by end of Sprint 2.
- **Blocks:** E13 scope, S5-6, pricing page, App Store submission.

### OD-10 — Meta INR-billing deadline confirmation (URGENT)
- **Context:** "31 Dec 2026" was relayed from a third-party source and is unverified (doc 00 §6.7).
- **Options:** (a) confirm with Meta support / partner manager this week; (b) wait.
- **Recommendation:** (a) — this week. Update merchant onboarding guidance and `channel_rate_cards` currency accordingly.
- **Deadline:** **by 22 Dec 2026**.
- **Blocks:** Meta cost estimates, onboarding copy, R-03.

### OD-11 — Telecom/DND counsel
- **Options:** (a) engage before P2 SMS; (b) before P3 voice only.
- **Recommendation:** (a) a light review before P2 SMS (DLT is merchant-owned), full engagement before P3 voice.
- **Deadline:** start of P2 planning.
- **Blocks:** P2 SMS, P3 AI voice.

### OD-12 — Transactional consent derivation
- **Context:** doc 00 §6.1 marks this OPEN: can an order placed with a phone number + checkout notice count as transactional consent for COD/order-status messages?
- **Options:** (a) derive from order + notice (counsel to confirm); (b) require explicit checkbox at checkout; (c) derive for order-status only, explicit for COD-to-prepaid nudge (which has promotional character).
- **Recommendation:** (c) pending counsel; COD-to-prepaid nudge may be treated as marketing [EXT-VERIFY].
- **Deadline:** counsel opinion by Sprint 4 (before playbooks in S5).
- **Blocks:** E10 playbooks, consent engine rules, R-40.

### OD-13 — Attribution window
- **Options:** (a) 1-day last-click; (b) 3-day; (c) 7-day; (d) merchant-configurable 1–7 days with default.
- **Recommendation:** (d) with default 3 days for WhatsApp/email clicks and 1 day for message-read without click; always label "last-click within N days".
- **Deadline:** Sprint 4.
- **Blocks:** E11, dashboard copy, "recovered revenue" metric (doc 16 §10.2).

### OD-14 — GST treatment and CA engagement
- **Questions:** SAC code (998314 / 998315 / 997331 [EXT-VERIFY]); wallet GST at top-up vs consumption; Shopify-billed revenue (export of services? LUT?); invoice series; e-invoicing readiness.
- **Recommendation:** engage CA in P0; adopt doc 13 §12 defaults pending opinion.
- **Deadline:** before Sprint 6 (invoices).
- **Blocks:** S6-3 invoices, first paid invoice, R-44.

### OD-15 — Card convenience fee on wallet top-ups
- **Options:** (a) none; (b) pass card fee as disclosed convenience fee; (c) discount for UPI/bank transfer instead of fee on cards.
- **Recommendation:** (c) or (a) at launch — legal risk-free; (b) only after counsel + Razorpay confirm it is allowed [EXT-VERIFY].
- **Deadline:** before Sprint 5.
- **Blocks:** wallet top-up UX; margin (R-12).

### OD-16 — Final launch prices
- **Options:** keep HYPOTHESIS ₹2,499 / ₹5,999 / ₹14,999 + Enterprise; adjust after interviews.
- **Recommendation:** keep as working prices; run 20 prospect interviews + design-partner conversion test; lock 2 weeks before GA.
- **Deadline:** Sprint 6.
- **Blocks:** pricing page (S7-4), Razorpay plan IDs, Shopify USD prices.

### OD-17 — Support working hours / days
- **Options:** (a) Mon–Sat 10:00–19:00 IST (doc 13 default); (b) Mon–Fri 10:00–19:00; (c) Mon–Sun with weekend reduced hours.
- **Recommendation:** (a) — D2C merchants run sales on weekends; Saturday matters.
- **Deadline:** Sprint 5.
- **Blocks:** SLA timers, support hiring, pricing page.

### OD-18 — Email provider: Amazon SES vs Resend
- **Options:** (a) SES ap-south-1 (cheaper, data in India); (b) Resend (faster DX); (c) adapter with SES primary.
- **Recommendation:** (c) after SP-7.
- **Deadline:** end of P0.
- **Blocks:** E6.

### OD-19 — Overage policy
- **Options:** (a) soft limits with wallet overage + transactional protection (doc 13 §3.4); (b) hard stop at limit; (c) automatic upgrade.
- **Recommendation:** (a). Never block COD/order-status messages for a small overage.
- **Deadline:** Sprint 4.
- **Blocks:** E13 usage logic, pricing page FAQ.

### OD-20 — Design-partner terms
- **Options:** (a) free during beta + 50% off for 6 months (doc 16 §8.2); (b) free for 3 months after GA; (c) paid from day 1 at discount.
- **Recommendation:** (a).
- **Deadline:** before recruiting (P0).
- **Blocks:** design-partner agreement, beta recruitment.

### OD-21 — "MTU" definition: monthly messages handled vs monthly active users
- **Options:** (a) monthly messages handled (MMH, doc 13 §3.2); (b) monthly tracked/active users; (c) both.
- **Recommendation:** (a) — maps to our real cost; simpler for merchants.
- **Deadline:** Sprint 2 (usage counters S2-10).
- **Blocks:** `usage_counters`, pricing page.

### OD-22 — Cut-down P1 scope if team < 6
- **Options:** (a) full P1 regardless of time; (b) cut-down P1 (doc 16 §6.3: no email, no visual canvas, no Shopify Billing/wallet; 48 eng-weeks) then P1.5; (c) a custom cut.
- **Recommendation:** (b) if OD-02 ≠ 6 builders. It deviates from doc 00 §4, so it needs this explicit decision.
- **Deadline:** with OD-02.
- **Blocks:** sprint plan, App Store listing timing.

### OD-23 — Selling Enterprise before 24×7 roster exists
- **Options:** (a) do not sell Enterprise until ≥4-person roster; (b) sell Enterprise with business-hours SLA only.
- **Recommendation:** (b). Never promise 1h Sev1 24×7 without the roster (doc 13 §15.4).
- **Deadline:** before first Enterprise conversation.
- **Blocks:** Enterprise contract template.

### OD-24 — Shopify-channel USD prices
- **Options:** (a) parity ($29/$69/$179 HYPOTHESIS, doc 13 §3.1); (b) +15% to absorb revenue share/FX; (c) match Kwik India $42 entry [DIGEST §1][CONFIRMED].
- **Recommendation:** (a) at launch (revenue share may be 0% initially [EXT-VERIFY]); revisit after Shopify terms confirmed (OD-09).
- **Deadline:** before Shopify listing submission (Sprint 6).
- **Blocks:** listing, `plans.price_minor_usd`.

### OD-25 — Data residency statement
- **Options:** (a) promise "data stored in India" (Supabase/AWS ap-south-1 [EXT-VERIFY region availability for every sub-processor]); (b) say "primarily in India" with sub-processor list.
- **Recommendation:** (b) until every sub-processor (Vercel, Trigger.dev, Upstash, email) is confirmed.
- **Deadline:** before pricing/legal pages (Sprint 7).
- **Blocks:** privacy policy, Enterprise sales.

---


### Integrator additions (raised by other teams during cross-check, 15 Dec 2026)

| ID | Decision | Options | Recommendation | Raised in | Blocks |
|---|---|---|---|---|---|
| OD-26 | MCP server phase | P2 (doc 00) vs pull a read-only MCP into P1 | Keep P2 but ship read-only tools early in P2; 7 competitors already have one [DIGEST §15] | doc 01, doc 15 | Positioning copy |
| OD-27 | Pricing currency on public page | INR only vs INR + USD (Shopify-billed installs pay USD) | Show both, INR primary | doc 01, doc 13 | Pricing page |
| OD-28 | COD "Change address" button with no P1 inbox | Drop button in P1 / route to merchant email+notification / pull minimal inbox into P1 | Route to merchant notification + Shopify order note in P1 | doc 01, doc 03 | F-11B spec |
| OD-29 | COD-to-prepaid with discount: transactional or marketing? | Counsel decides | Treat as marketing (needs marketing consent) until counsel says otherwise | doc 03, doc 07 | F-11C |
| OD-30 | Shopify SMS marketing consent counts as WhatsApp consent? | Yes / No | No (default) until counsel confirms | doc 07 | Cart journey reach |
| OD-31 | Monthly backup retention | 12 months vs 3 months (erasure conflict) | 3 months + documented erasure re-apply on restore | doc 10, doc 12 | Backup config |
| OD-32 | Log + job-runner data residency (CERT-In) | Trigger.dev cloud vs self-hosted in ap-south-1; log vendor India region | Self-host Trigger.dev workers in ap-south-1 or confirm India region; India-region log store | doc 10, doc 12 | P0 infra |
| OD-33 | COD risk score phase | P1 raw counts (`contact_cod_stats`) vs scored model in P1 | Raw counts P1, score P2 | doc 01 | F-04/F-11B |
| OD-34 | 4th DB role `app_definer` (owns SECURITY DEFINER functions, no login) | Accept vs fold into owner role | Accept | doc 05 | None (already in SQL) |
| OD-35 | `commerce_action` journey node (tag/note order; cancel only with merchant opt-in) | Accept vs drop | Accept (already in SQL + playbook seed) | doc 08 | COD playbook |
| OD-36 | Public "setup time" claim | Publish after N beta merchants | After ≥30 beta merchants measured (doc 09) | doc 09 | Marketing copy |
| OD-37 | AI approver in one-person merchants | Owner only / owner + optional delegate | Owner by default; actions above cap queue for owner | doc 15 | P2 AI |

---

## 3. Decision log (decisions already made)

Changing any row requires a new row with date, reason and approver.

| # | Date | Decision | Source | Rationale | Reversible? |
|---|---|---|---|---|---|
| DL-01 | 15 Dec 2026 | Product category: multi-channel engagement + marketing automation SaaS for Indian D2C brands, Shopify first, WooCommerce later | doc 00 §1 | Market gap analysis [DIGEST §15] | Hard |
| DL-02 | 15 Dec 2026 | Working name "PLATFORM"; no competitor brand words (e.g. "Kwik") in name/copy/UI | doc 00 §1 | Avoid confusion/trademark risk | Name open (OD-01) |
| DL-03 | 15 Dec 2026 | Stack: Next.js on Vercel, Supabase Postgres 16 + RLS, Better Auth, Trigger.dev, Upstash Redis, Tailwind/shadcn/TanStack/React Flow/next-intl | doc 00 §2 | Owner's existing stack | Owner may change |
| DL-04 | 15 Dec 2026 | Provider secrets: AWS KMS (ap-south-1) per-workspace data key, AES-256-GCM envelope encryption | doc 00 §2 | Security baseline | Medium |
| DL-05 | 15 Dec 2026 | Email via SES or Resend behind an adapter; SMS via DLT aggregator adapter using merchant's own DLT entity | doc 00 §2 | Avoid lock-in | Easy |
| DL-06 | 15 Dec 2026 | Analytics in Postgres first; ClickHouse only after ~1k merchants | doc 00 §2 | Simplicity | Easy |
| DL-07 | 15 Dec 2026 | WhatsApp via direct Meta Cloud API as Tech Provider (Embedded Signup) behind `WhatsAppProvider` adapter (BSP swappable) | doc 00 §3 | Cost/control; fallback path | Medium (OD-04) |
| DL-08 | 15 Dec 2026 | `whatsapp_billing_mode` field: `merchant_direct_meta` (default at launch) or `platform_wallet` (BSP route only) | doc 00 §3 | Tech Providers have no credit line; Meta bills merchant directly | Medium (OD-05) |
| DL-09 | 15 Dec 2026 | Do **not** publish "0% markup on Meta rates"; use "you pay Meta directly, we add nothing" | doc 00 §3; doc 13 §10.4 | Claim not truthful under direct billing | Only with conditions in doc 13 §10.4 |
| DL-10 | 15 Dec 2026 | Two billing channels: `direct` (Razorpay, INR) and `shopify` (Shopify Billing API, USD) | doc 00 §3 | Shopify App Store requirement | Pending OD-09 confirmation |
| DL-11 | 15 Dec 2026 | P1 scope as listed in doc 00 §4 (incl. COD/cart/welcome/browse/order-status playbooks, minimal inbound, email, API, webhooks with retries/DLQ/replay, billing + wallet, trial, admin, audit logs) | doc 00 §4 | Resolves D7 | Via change process (OD-22 for cut-down) |
| DL-12 | 15 Dec 2026 | Abandoned-cart first delay default = 30 minutes | doc 00 §4 | Matches Kwik case studies [DIGEST §1][CONFIRMED] | Easy (configurable) |
| DL-13 | 15 Dec 2026 | Minimal inbound processing in P1 (button replies, quick replies, STOP/opt-out); shared inbox UI in P2 | doc 00 §4 | COD confirmation needs replies | Medium |
| DL-14 | 15 Dec 2026 | P2 / P3 scope split (inbox, SMS, AI, MCP, WooCommerce… in P2; RCS, IG DM, push, voice, payments, BSP wallet in P3) | doc 00 §4 | Focus | Via change process |
| DL-15 | 15 Dec 2026 | Plans differ by volume (contacts, MTU→MMH, seats), not by gating API/webhooks/RBAC | doc 00 §5 | Zoko model [DIGEST §10][CONFIRMED]; market gap [DIGEST §15.1] | Medium |
| DL-16 | 15 Dec 2026 | Price hypotheses ₹2,499 / ₹5,999 / ₹14,999 + Enterprise; 14-day trial, no card; ₹1,000 min wallet recharge | doc 00 §5 | HYPOTHESIS for validation | Yes (OD-16) |
| DL-17 | 15 Dec 2026 | Meta planning rates: marketing ₹0.8631 (sensitivity ₹0.9926), utility ~₹0.145; unverified | doc 00 §5 | From Retner list / Gallabox docs / AiSensy [DIGEST §5, §9] | Replace with Meta rate card |
| DL-18 | 15 Dec 2026 | AI support ₹5/resolved chat = planning figure only; pilot before publishing | doc 00 §5 | −17% margin risk [DIGEST §17] | Yes |
| DL-19 | 15 Dec 2026 | Gateway fee assumption 2% on wallet top-ups; steer to UPI/bank transfer | doc 00 §5 | Margin protection | Replace with actual pricing |
| DL-20 | 15 Dec 2026 | Three consent purposes: marketing, transactional, service; stored per contact × channel × purpose with notice_version, source, actor, captured_at, withdrawn_at; transactional derivation OPEN | doc 00 §6.1 | Resolves doc 02/07 mismatch | Purpose list: hard; derivation: OD-12 |
| DL-21 | 15 Dec 2026 | Erasure/pseudonymisation hashing = HMAC-SHA256 with per-workspace KMS-derived key | doc 00 §6.2 | Stronger than salted SHA-256 | Hard |
| DL-22 | 15 Dec 2026 | Single support SLA table owned by doc 13 (Starter 1 business day; Growth 8 business hours; Scale 4 business hours + CSM; Enterprise 1h Sev1 24×7 with ≥4-person roster) | doc 00 §6.3; doc 13 §15 | One source of truth | Via doc 13 only |
| DL-23 | 15 Dec 2026 | Canonical billing/charges tables: `message_charges` (per-message cost lines) + `wallet_ledger` (money movements) | doc 00 §6.4 | Naming conflict resolved | Hard |
| DL-24 | 15 Dec 2026 | Webhook ingress = separate Vercel project `ingress`, DB role `app_ingress` with insert-only on `inbound_events` | doc 00 §6.5 | Isolation, burst handling | Medium |
| DL-25 | 15 Dec 2026 | Tenant isolation rules D8 (workspace_id NOT NULL, child tables carry workspace_id, composite FKs, forced RLS, append-only audit_logs, scoped hashed API keys) | doc 00 §6.6 | Fixes 001_init.sql gaps [DIGEST §17] | Hard |
| DL-26 | 15 Dec 2026 | Meta INR billing deadline (31 Dec 2026) treated as UNVERIFIED and URGENT | doc 00 §6.7 | Third-party source only | Resolve via OD-10 |
| DL-27 | 15 Dec 2026 | Evidence rules: digest-only competitor facts with tags; [EXT-VERIFY] for external rules; ESTIMATE/HYPOTHESIS labels; nothing described as built | doc 00 §7 | Planning integrity | Hard |
| DL-28 | 15 Dec 2026 | Canonical table names list (identity, commerce, audience, messaging, automation, analytics, developer, billing, AI-reserved) | doc 00 §9 | Cross-team consistency | Via Architecture |
| DL-29 | 15 Dec 2026 | Wallet holds only money for channels we bill (email/SMS/AI/BSP-route WhatsApp), never Meta charges under `merchant_direct_meta` | doc 13 §7 (from doc 00 §3, §5) | Avoid third-party funds; gateway fees | Medium (OD-05) |
| DL-30 | 15 Dec 2026 | Enterprise 24×7 Sev1 SLA not sold until ≥4-person on-call roster exists | doc 00 §6.3; doc 13 §15.4 | Sustainability | Hard gate |
| DL-31 | 15 Dec 2026 | "MTU" in plan limits means monthly messages handled (MMH) | integrator; doc 13 §3.2 | Maps to real cost driver | Easy (counter swap) |
| DL-32 | 15 Dec 2026 | One global `channel_rate_cards` table replaces `meta_rate_cards`; estimates only | integrator; migration 012 | Single home for all channel rates | Easy |
| DL-33 | 15 Dec 2026 | Attribution default = last click within 1 day; read/open-only = "influenced revenue"; transactional messages never earn revenue | doc 14 | Honest reporting | Easy (setting) |
| DL-34 | 15 Dec 2026 | Ingress stays insert-only; workspace resolved via `app.resolve_workspace_for_ingress()`; unmatched payloads to `inbound_events_unrouted` | docs 05, 10; migration 011 | Least privilege | Medium |

---

## 4. Review cadence

| Item | Cadence | Forum |
|---|---|---|
| Risk register (scores, triggers) | Weekly | Delivery risk review (EM chairs) |
| Open decisions past deadline | Weekly | Founder decision meeting |
| Decision log | On every change | PR to this file |
| Full re-baseline | End of P0, end of Sprint 3, end of P1 | Founder + EM + TL |

## 5. Challenges to doc 00

1. Doc 00 §8 lists 9 open decisions; this doc expands to 25. The additions (OD-13 to OD-25) are needed for billing/delivery and do not override doc 00.
2. Risk R-41 / OD-03 recommends forming a separate company before any Meta/Razorpay/Shopify application; doc 00 leaves the entity open. Recommend making OD-03 the first decision.
