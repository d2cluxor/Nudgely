# 13 — Billing, Pricing and Wallet

Owner team: Billing & Delivery (Billing Engineer, Pricing Analyst, Engineering Manager)
Status: planning document, 15 Dec 2026. **Nothing in this document is built.** Every price is a HYPOTHESIS, every cost or volume model is an ESTIMATE, every external rule not found in the research digest is tagged [EXT-VERIFY]. Competitor facts come only from `research/research-digest.md` and are cited as [DIGEST §x][TAG].

This document is also the **single owner of the support SLA table** (doc 00 §6.3). Every other doc must link to §15 here and must not restate different numbers.

---

## 0. Summary for the owner (read this first)

1. **Four plans, priced in INR, same features on every plan.** Starter ₹2,499, Growth ₹5,999, Scale ₹14,999 per month, Enterprise custom (all HYPOTHESIS, all + GST). Plans differ only by volume: contacts, monthly messages handled, and seats. Public REST API, outbound webhooks (with retries and replay) and RBAC are on every plan — this is deliberately unlike most of the market, which gates API, webhooks and RBAC behind higher plans [DIGEST §15.1][CONFIRMED], and copies Zoko's volume-only model [DIGEST §10][CONFIRMED].
2. **Two billing channels, decided in doc 00:** `direct` (Razorpay subscriptions in INR, our own GST invoices) and `shopify` (Shopify Billing API in USD, for merchants who install from the Shopify App Store). A workspace is on exactly one channel at a time.
3. **The wallet only holds money for channels we actually bill.** At launch WhatsApp runs in `whatsapp_billing_mode = merchant_direct_meta`: Meta bills the merchant directly and we only show estimates. So in P1 the wallet mostly covers email overage and message-handling overage. SMS (P2), AI (P2) and BSP-route WhatsApp (`platform_wallet`, P3) come later.
4. **Do not publish "0% markup on Meta rates".** We cannot honestly make that claim while Meta bills the merchant directly. Use: *"You pay Meta directly. We add nothing on top."* (§10).
5. **Gateway fees are the hidden margin risk.** At an assumed 2% fee, a Growth merchant's ₹38,696 WhatsApp top-up costs us ≈ ₹774 in fees against a ₹5,999 plan. For a Scale merchant routing all WhatsApp spend through our wallet, contribution falls from ~56% to ~29–31%. This only bites once WhatsApp spend runs through our wallet (P3). Mitigations: steer to UPI / bank transfer, consider a card convenience fee (legality [EXT-VERIFY]), and keep `merchant_direct_meta` as the default (§13).
6. **Support SLA (binding, single table):** Starter 1 business day; Growth 8 business hours; Scale 4 business hours + named CSM; Enterprise 1-hour Sev1 response 24×7, **only once a ≥4-person on-call roster exists** (§15).

---

## 1. Scope and non-goals

In scope:
- Plan catalogue, limits, trial rules, upgrade / downgrade / proration, dunning, refunds.
- Two billing channels (Razorpay direct, Shopify Billing).
- Wallet (prepaid balance) for usage we bill, including holds before campaign sends, low-balance alerts and auto-recharge.
- `message_charges` lifecycle for every outbound message (including Meta-billed WhatsApp, as estimates only).
- GST invoicing, GSTIN capture, credit notes.
- Margin and unit-economics model, including gateway-fee impact and Meta rate sensitivity.
- The single support SLA table.

Not in scope:
- Database DDL (Architecture owns SQL; we list columns and requested tables in §17).
- Channel sending logic (doc 07), journey engine (doc 08), analytics (doc 14).
- AI pricing decisions (doc 15 owns the AI pilot; we only reserve wallet support for AI usage).

---

## 2. Pricing principles

| # | Principle | Why |
|---|---|---|
| P-1 | **Public INR pricing on the website** | Most competitors hide pricing or sell via demo; public pricing with self-serve trial is a market gap [DIGEST §15.9][INFERRED]. Kwik sells via demo [DIGEST §1][CONFIRMED]; BiteSpeed has no public pricing [DIGEST §6][CONFIRMED]. |
| P-2 | **Same features on every plan; plans differ by volume** | API/webhooks/RBAC gating is the market norm [DIGEST §15.1][INFERRED]. Bik gates RBAC to Scale+ [DIGEST §8][CONFIRMED]; Interakt gates the webhook node and branching to Advanced [DIGEST §3][CONFIRMED]. Zoko proves volume-only plans are viable [DIGEST §10][CONFIRMED]. |
| P-3 | **No surprise add-ons** | Add-on creep is a recurring complaint (Zoko) [DIGEST §10][THIRD-PARTY]; billing opacity is a top-two complaint market-wide [DIGEST §15.2][INFERRED]. |
| P-4 | **Pass-through costs shown plainly; our fee is the plan** | Meta cost is 75–93% of the merchant's total bill in our model [DIGEST §17][ESTIMATE] — any hidden markup there destroys trust. |
| P-5 | **Never claim what we cannot prove** | No "0% markup", no "live in 30 minutes" until beta data proves it [DIGEST §17][ESTIMATE]. |
| P-6 | **Billing must be auditable** | Append-only `wallet_ledger`, every money movement reconcilable to a gateway transaction or Shopify charge. |

---

## 3. Plan catalogue (HYPOTHESIS)

### 3.1 Prices

| Plan | Monthly (INR, + GST) | Annual (INR / month equivalent, + GST) | Shopify channel (USD / month) | Who it is for |
|---|---|---|---|---|
| Starter | ₹2,499 | ₹2,083 (₹24,990 / yr, "2 months free") | $29 | New D2C brands, < ~₹10 lakh GMV/month |
| Growth | ₹5,999 | ₹4,999 (₹59,990 / yr) | $69 | Growing brands, ₹10–75 lakh GMV/month |
| Scale | ₹14,999 | ₹12,499 (₹1,49,990 / yr) | $179 | Established brands, ₹75 lakh+ GMV/month |
| Enterprise | Custom (floor ₹40,000 / month suggested) | Custom, annual only | Not sold via Shopify Billing | Large brands, aggregators, custom SLAs |

All prices HYPOTHESIS. USD prices are rounded near INR parity at ₹85 = $1 (₹2,499 ≈ $29.4, ₹5,999 ≈ $70.6, ₹14,999 ≈ $176.5) — see §6 for why Shopify-channel prices may need to be higher (revenue share, FX, tax treatment [EXT-VERIFY]).

### 3.2 Volume limits (what differs between plans)

| Limit | Starter | Growth | Scale | Enterprise |
|---|---|---|---|---|
| Contacts (stored, de-duplicated, not suppressed) | 5,000 | 25,000 | 1,00,000 | Custom |
| Monthly messages handled (MMH) — all channels we send through | 15,000 | 75,000 | 3,00,000 | Custom |
| Seats (workspace members) | 3 | 8 | 20 | Custom |
| Included email sends (inside MMH, no wallet charge) | up to MMH | up to MMH | up to MMH | Custom |
| Workspaces per account | 1 | 1 | 3 (multi-brand) | Custom |
| Data retention of message events | 12 months | 12 months | 24 months | Custom |

**Definition of "messages handled" (MMH):** every outbound message our platform dispatches on any channel (WhatsApp template or session message, email, and later SMS/RCS), counted once at the moment the provider accepts it. Inbound messages, button replies, failed-before-dispatch messages and test sends to the workspace's own verified numbers are **not** counted. Counter lives in `usage_counters` (`metric = 'messages_handled'`, per billing period).

> **Challenge to doc 00:** doc 00 §5 says plans differ by "contacts, MTU, seats". "MTU" is ambiguous (monthly tracked users vs monthly messages). This doc implements it as **monthly messages handled (MMH)** because it maps to our real cost driver (queue, provider calls, webhook volume). If the owner meant monthly active users, the change is a single counter swap; please confirm (doc 17, OD-21).

### 3.3 Features on every plan (no gating)

| Capability | Every plan |
|---|---|
| Shopify connect (orders, checkouts, customers, products, fulfilments) | Yes |
| WhatsApp templates (create / submit / sync), broadcasts, segments incl. RFM | Yes |
| Visual journey builder + all prebuilt journeys (abandoned cart 1/2/3, COD confirmation, COD-to-prepaid, welcome, browse abandonment, order status) | Yes |
| Email channel | Yes |
| Attribution analytics | Yes |
| **Public REST API + scoped API keys** | **Yes** |
| **Outbound webhooks with retries, exponential backoff, dead-letter queue, replay** | **Yes** |
| **RBAC (roles incl. developer role)** | **Yes** |
| Audit logs | Yes (retention per plan as above) |
| API rate limit | Scales with plan: Starter 120 req/min, Growth 300, Scale 600, Enterprise custom (HYPOTHESIS; doc 06 owns final numbers) |

Rate limits and retention scale with volume because they are capacity, not features. That is consistent with principle P-2.

### 3.4 Overage rules (soft limits, never silent data loss)

| Limit | At 80% | At 100% | Above 100% |
|---|---|---|---|
| Contacts | In-app + email notice | Banner, upgrade prompt | Grace up to 110% for 14 days. After that, **new** contacts are still stored (we never drop order data) but marketing sends to contacts beyond the limit are blocked until upgrade. Transactional journeys keep running. |
| MMH | Notice | Notice + offer to upgrade | Overage charged from wallet at ₹60 per 1,000 messages (HYPOTHESIS). If wallet is empty: marketing sends pause, **transactional sends (COD confirmation, order status) continue** up to 120% so end customers are not harmed; above 120% everything pauses and the owner is alerted. |
| Seats | — | Cannot invite more | Add-on seat ₹499 / seat / month (HYPOTHESIS) or upgrade |

Rationale for protecting transactional sends: a COD confirmation that is not sent causes real RTO loss for the merchant and a bad experience for the shopper. We would rather absorb a small overage than block it.

### 3.5 Enterprise

Custom contract: volume, data-residency confirmation, DPA (doc 10), custom SLA (§15), invoicing on NEFT/RTGS with 15–30 day terms, annual commitment. Enterprise with a 24×7 Sev1 SLA **must not be sold** until the 24×7 on-call roster of at least 4 trained people exists (see §15.4).

### 3.6 Discounts and partner pricing (HYPOTHESIS)

- Annual prepay: "2 months free" (~16.7%).
- Design-partner beta merchants: free during beta, then 50% off list for 6 months (doc 16 §8).
- Agency/partner revenue share: deferred to P2 (agency workspaces are P2). Benchmark: Retner partner program pays 15/20/30% revenue share [DIGEST §2][CONFIRMED].
- No lifetime deals, no unlimited plans (AiSensy lists an "Unlimited" ₹45,000 plan [DIGEST §5][CONFIRMED]; we avoid it because Meta costs make "unlimited" either a lie or a loss).

---

## 4. Competitor price benchmark

All figures "as reported" in the digest. Conversion ₹85 = $1 (digest §16 convention). INR figures are before GST unless the digest says otherwise. "n/p" = not public.

### 4.1 Entry / mid / top plans

| Vendor | Entry plan | ≈ INR | ≈ USD | Mid plan | Top self-serve plan | Billing notes | Source |
|---|---|---|---|---|---|---|---|
| **PLATFORM (us)** | Starter ₹2,499 | ₹2,499 | $29.4 | Growth ₹5,999 ($70.6) | Scale ₹14,999 ($176.5) | Monthly or annual, INR direct or USD via Shopify | HYPOTHESIS |
| Spur | $31.20 (billed yearly); INR monthly list ₹3,499 | ₹2,652 (yearly) / ₹3,499 (monthly) | $31.2 / $41.2 | $127.20 yearly / ₹12,999 monthly | $399.20 yearly / ₹39,999 monthly | 14-day trial | [DIGEST §12][CONFIRMED] |
| GoKwik KwikEngage | Growth (India) $42 | ₹3,570 | $42 | — | Pro (UK/EU/RoW) $325; UK Pro £200 | Shopify app; channel usage extra, rates not public; 14-day trial | [DIGEST §1][CONFIRMED] |
| Retner | WhatsApp ₹3,500 | ₹3,500 | $41.2 | WhatsApp + AI Calling ₹5,000 ($58.8) | Full Suite ₹10,000 ($117.6) | Quarterly billing, + GST; wallet charged even in trial | [DIGEST §2][CONFIRMED] |
| Zoko | Starter $49.99 | ₹4,249 | $49.99 | Plus $79.99 (₹6,799) | Elite $139.99 (₹11,899) | Volume-only differences; premium flows $5.99 each | [DIGEST §10][CONFIRMED] |
| Interakt | Growth $55 (digest §16 entry) | ₹4,675 | $55 | Advanced $69 (₹5,865) | Enterprise custom | INR article prices: Growth ₹2,799, Advanced ₹3,799; old ₹799/1,999/2,799 stale | [DIGEST §3][CONFIRMED] |
| Wati | $64 | ₹5,440 | $64 | $135 (₹11,475) | $315 (₹26,775) | Prices conflict across sources | [DIGEST §4][CONFIRMED-conflict] |
| AiSensy | Basic ₹1,500 ("from") | ₹1,500 | $17.6 | Pro ₹3,200 ($37.6); Premium ₹9,100 ($107) | Unlimited ₹45,000 ($529) | Free Forever plan; older table | [DIGEST §5][CONFIRMED] |
| Gallabox | Basic ₹2,999 | ₹2,999 | $35.3 | Essential ₹6,999 ($82.3) | Advanced ₹16,999 ($200) | Quarterly; ~20% off annual; 7-day trial | [DIGEST §9][CONFIRMED] |
| QuickReply | ₹2,999 | ₹2,999 | $35.3 | ₹7,499 ($88.2) | ₹14,999 ($176.5) | Monthly list | [DIGEST §13][CONFIRMED] |
| DoubleTick | Starter $170 | ₹14,450 | $170 | Pro with AI $308 (₹26,180) | Enterprise | Compare pages ~₹4,200/mo (conflict) | [DIGEST §11][CONFIRMED-conflict] |
| Bik | Growth $350 | ₹29,750 | $350 | Scale $499 (₹42,415) | — | Both up to 10,000 contacts; min wallet recharge ₹10,000 | [DIGEST §8][CONFIRMED] |
| BiteSpeed | n/p ("Request Demo") | — | third-party $250–500 | — | — | 1-year lock-in, 90-day renewal notice | [DIGEST §6][CONFIRMED / THIRD-PARTY for prices] |
| LimeChat | India n/p | — | UK Pro Marketing £249, Pro Support £499 + £0.10/ticket, Business £600 | — | — | No public API docs | [DIGEST §7][CONFIRMED] |
| CleverTap | Core from ₹2,000 | ₹2,000 | $23.5 | MAU-priced | — | MAU-based | [DIGEST §14][CONFIRMED] |

### 4.2 What the benchmark tells us

1. **Our ₹2,499 Starter sits in the dense cluster** (₹2,500–₹4,700 / $29–55) with Spur, Kwik, Retner, Gallabox, QuickReply, Zoko and Interakt [DIGEST §16][INFERRED]. It is below Retner's ₹3,500 and Gallabox/QuickReply ₹2,999 but above AiSensy's ₹1,500.
2. **Our Scale ₹14,999 matches QuickReply's top plan exactly (₹14,999)** [DIGEST §13][CONFIRMED] and is below Gallabox Advanced ₹16,999 [DIGEST §9][CONFIRMED]. It is far below Bik ($350–499) [DIGEST §8][CONFIRMED].
3. **Our real differentiation is not the price point; it is "everything on every plan"** — API + webhooks with retries + RBAC from Starter — and multi-channel journeys. The digest notes nobody was seen at $30–60/mo with 6–7 channels [DIGEST §15.7][INFERRED]; we will not have 6–7 channels in P1 (WhatsApp + email only), so we must not market that gap until P2/P3.
4. **Wallet minimum:** Bik requires ₹10,000 minimum recharge [DIGEST §8][CONFIRMED]. Our ₹1,000 (HYPOTHESIS) is deliberately low for small brands, but see §13 — small top-ups by card are the most expensive to process per rupee of margin only if there is a fixed fee component [EXT-VERIFY].
5. **Meta message rates published by competitors differ** — these are what vendors show merchants, possibly including markup:

| Source | Marketing (₹/msg) | Utility (₹/msg) | Tag |
|---|---|---|---|
| Retner's list (doc 00 planning figure) | 0.8631 | — | doc 00 §5 (UNVERIFIED) |
| Gallabox docs | 0.9926 | — | [DIGEST §9][CONFIRMED] |
| Interakt Starter / Growth / Advanced | 0.970 / 0.958 / 0.949 | 0.160 / 0.150 / 0.140 | [DIGEST §3][CONFIRMED] |
| AiSensy published | 1.09 | 0.145 | [DIGEST §5][CONFIRMED] |

The spread (₹0.86–₹1.09 marketing) is itself evidence that some vendors add a margin on top of Meta. We do not know Meta's true current India rate card from the digest; it must be checked on Meta's own rate card before anything is published [EXT-VERIFY].

---

## 5. Trial rules

### 5.1 Rules

| Rule | Value (HYPOTHESIS) | Notes |
|---|---|---|
| Length | 14 days from workspace creation | Same as Kwik, Retner, Interakt, AiSensy, Spur [DIGEST §1, §2, §3, §5, §12][CONFIRMED]. Gallabox and Zoko use 7 days [DIGEST §9, §10][CONFIRMED]. |
| Card required | **No** | Interakt: 14 days, no card, all features [DIGEST §3][CONFIRMED]. |
| Features | All features (all plans have the same features anyway) | |
| Trial volume caps | 2,000 contacts, 2,000 messages handled, 3 seats | Prevents trial abuse for bulk free sends of email |
| Pre-verification limits | Until the merchant's Meta business verification and display-name approval are complete, Meta's own limits apply to the merchant's number [EXT-VERIFY]. On top, our trial limits: **max 50 WhatsApp business-initiated sends/day, max 200 emails/day, broadcasts only to segments ≤ 500 contacts**. Journeys can be built and "armed" (M1). | Interakt's pre-verification limit is 10 chats + 2 notifications/day [DIGEST §3][CONFIRMED]. Ours is more generous because Meta's own tier limits already protect quality. |
| WhatsApp cost during trial | Merchant pays Meta directly (`merchant_direct_meta`). We show estimates. | Retner charges its prepaid wallet even during trial [DIGEST §2][CONFIRMED]; we do not. |
| Wallet during trial | Not required. Top-ups possible but optional. | |
| Extensions | One 7-day extension per workspace, by support or by a sales rep; auditable in `audit_logs`. | |
| Abuse controls | One trial per Shopify store domain, per GSTIN and per verified phone; disposable-email block list; admin can revoke. | |

### 5.2 Trial end

| Day | Event |
|---|---|
| Day 10 | Email + in-app: "4 days left", usage summary, recommended plan based on contacts and MMH. |
| Day 13 | Email + WhatsApp to owner (from our own number, utility template, with consent captured at signup). |
| Day 14 (end) | Workspace becomes **paused**: marketing broadcasts and marketing journeys stop. Transactional journeys (COD confirmation, order status) **continue for 3 more days** with a banner, so the merchant's shoppers are not hurt mid-order. |
| Day 17 | All sends paused. Read-only access to data. |
| Day 44 | Data retained for 30 days after pause, then deletion per doc 10 retention policy (owner may export first). |

### 5.3 Trial → paid conversion path

- **Direct channel:** choose plan → Razorpay subscription checkout (UPI Autopay / card / e-mandate) → GST details (optional for B2C, required for B2B invoice) → active.
- **Shopify channel:** choose plan → Shopify Billing approval screen (merchant approves charge in Shopify admin) → webhook `APP_SUBSCRIPTIONS_UPDATE` → active [EXT-VERIFY].

---

## 6. Two billing channels

Each workspace has `subscriptions.billing_channel ∈ {'direct','shopify'}`. Exactly one active subscription per workspace.

### 6.1 How the channel is chosen

| How the merchant arrived | Channel | Notes |
|---|---|---|
| Installed from the Shopify App Store listing | `shopify` (mandatory) | Shopify App Store listed apps must charge through Shopify Billing — doc 00 §3, verified in prior session against Shopify requirements; exact current wording [EXT-VERIFY]. |
| Signed up on our website, then connected Shopify via our own install link | **Open question** — see OD-09 in doc 17. Shopify may treat any app distributed through the App Store listing as requiring Shopify Billing regardless of signup path [EXT-VERIFY]. Recommended: confirm with Shopify Partner Support before launch. | |
| WooCommerce (P2) or no store | `direct` | |
| Enterprise | `direct` (contract + invoice) | Unless Shopify confirms otherwise for App-Store-installed enterprises [EXT-VERIFY]. |

Switching channels: allowed only at period end, by support, with an audit log. We never double charge: the new subscription starts the day after the old one ends.

### 6.2 Direct channel — Razorpay (INR)

Planned flow (Razorpay product behaviour [EXT-VERIFY] throughout):

1. `plans` rows map to Razorpay Plan IDs (one per plan × interval). Stored in `plans.provider_refs jsonb`.
2. On checkout we create a Razorpay Subscription, the merchant authorises a mandate (UPI Autopay, card e-mandate, or NACH/e-NACH for Enterprise).
3. Razorpay webhooks (`subscription.activated`, `subscription.charged`, `subscription.halted`, `subscription.cancelled`, `payment.failed`, `refund.processed` etc.) land in the separate `ingress` project → `inbound_events` (doc 00 §6.5). A Trigger.dev job verifies the HMAC signature, de-duplicates by event id, and applies the change.
4. Every successful charge creates a `payment_transactions` row and an `invoices` row (our GST invoice — §11). Razorpay's own invoices feature can be used or we generate our own PDFs; recommendation: **generate our own** so invoice numbering is under our control and matches GST series rules [EXT-VERIFY].
5. Wallet top-ups use Razorpay one-time Orders / Payment Links (not the subscription).

**Card e-mandate limits:** RBI rules on recurring card mandates require additional authentication for debits above a threshold (commonly cited as ₹15,000) [EXT-VERIFY]. Scale at ₹14,999 + 18% GST = ₹17,699 would cross that threshold, so each monthly Scale debit on a card mandate may need the merchant to approve it. Plan: for Scale and Enterprise, **prefer UPI Autopay (if its limit covers the amount [EXT-VERIFY]), e-NACH, or annual prepay**; dunning (§9) must handle "awaiting customer authentication" as a normal state, not a failure.

### 6.3 Shopify channel — Shopify Billing API (USD)

Planned flow (Shopify behaviour [EXT-VERIFY] throughout):

1. Recurring plan via `appSubscriptionCreate` (GraphQL Admin API) with a recurring line item at the USD plan price, `trialDays` for remaining trial days, and a **usage line item with a capped amount** for overage/usage we bill.
2. Merchant approves on Shopify's confirmation URL. We listen to `APP_SUBSCRIPTIONS_UPDATE` and `APP_SUBSCRIPTIONS_APPROACHING_CAPPED_AMOUNT` webhooks.
3. Usage charges (MMH overage, email overage, later SMS/AI) via `appUsageRecordCreate` against the capped usage line, with an idempotency key. If the cap would be exceeded, we ask the merchant to raise the cap in Shopify admin; until then usage beyond cap behaves like an empty wallet.
4. Prepaid top-ups (if needed for larger pass-through spend, e.g. future BSP WhatsApp) via `appPurchaseOneTimeCreate` [EXT-VERIFY that pass-through messaging spend is allowed to be charged this way].
5. Shopify collects from the merchant and pays us out (in USD) minus Shopify's revenue share. Revenue share terms change from time to time (commonly cited: 0% on the first $1M lifetime revenue after registering, then 15%) [EXT-VERIFY]. **We do not issue an Indian GST invoice to the merchant for Shopify-billed charges in the same way** — the tax treatment (whether our supply is to Shopify or to the merchant, export of services, place of supply) must be confirmed by a CA [EXT-VERIFY]. See §11.4.
6. Proration on plan changes is handled by Shopify when replacing a subscription [EXT-VERIFY].

**Implication for the wallet on the Shopify channel:** the "wallet" for Shopify-billed workspaces is a **virtual wallet backed by the usage cap** (post-paid within the cap) rather than a prepaid balance, unless prepaid one-time purchases are confirmed acceptable. The ledger design in §8 handles both, because both are just accounts with entries.

### 6.4 Channel comparison

| Topic | `direct` (Razorpay) | `shopify` (Shopify Billing) |
|---|---|---|
| Currency | INR | USD |
| Who invoices merchant | Us (GST invoice) | Shopify (merchant sees charge on Shopify bill) [EXT-VERIFY] |
| Payment methods | UPI Autopay, cards, e-NACH, bank transfer for top-ups | Merchant's Shopify billing method |
| Our fee cost | Gateway fee (assume 2% [unverified], lower for UPI [EXT-VERIFY]) | Shopify revenue share [EXT-VERIFY] |
| Usage billing | Prepaid wallet | Capped usage charges (post-paid within cap) |
| Proration | We compute (§9.3) | Shopify computes [EXT-VERIFY] |
| Dunning | Ours (§9) | Shopify freezes/cancels app charge; we react to webhooks [EXT-VERIFY] |
| Refunds | Razorpay refund API | Shopify app credits / refund via Partner Dashboard [EXT-VERIFY] |

### 6.5 Provider abstraction

A `BillingProvider` interface (mirrors `WhatsAppProvider` adapter pattern from doc 00 §3):

```
interface BillingProvider {
  createSubscription(workspaceId, planCode, interval): CheckoutSession
  changePlan(subscriptionId, newPlanCode, effective: 'now'|'period_end'): Change
  cancel(subscriptionId, effective): void
  createTopUp(workspaceId, amountMinor, currency, method_hint): CheckoutSession   // direct only, or Shopify one-time
  recordUsage(subscriptionId, metric, quantity, amountMinor, idempotencyKey): UsageRecord // shopify only
  refund(paymentTransactionId, amountMinor, reason): Refund
  verifyWebhook(headers, rawBody): boolean
  normaliseEvent(rawEvent): BillingEvent
}
```

Implementations: `RazorpayBillingProvider`, `ShopifyBillingProvider`, and a `ManualInvoiceProvider` for Enterprise NEFT/RTGS.

---

## 7. What the wallet is for (and what it is not)

### 7.1 Channels and who bills them

| Channel / usage | Phase | Who bills the merchant | Goes through our wallet? |
|---|---|---|---|
| WhatsApp, `merchant_direct_meta` (default) | P1 | **Meta, directly** (merchant's payment method in WhatsApp Manager) | **No.** We record estimates in `message_charges` only. |
| WhatsApp, `platform_wallet` (BSP / Solution Partner route) | P3 | Us (we are billed by the BSP) | Yes |
| Email (within MMH) | P1 | Included in plan | No |
| Email / any message beyond MMH | P1 | Us | Yes (overage) |
| SMS (DLT) | P2 | Us (aggregator bills us) — or merchant's own aggregator account if they bring one | Yes, if via our aggregator account |
| AI support bot (per resolved chat) | P2 | Us | Yes (pilot first; ₹5 is a planning figure only — doc 00 §5) |
| AI copy/template assistant | P2 | Included up to a fair-use quota, then wallet | Yes |
| RCS, voice | P3 | Us | Yes |
| Extra seats | P1 | Us | No — added to the subscription |

**Rule:** the wallet never holds money for anything a third party bills directly to the merchant. That keeps us out of acting as a payment aggregator for third-party charges (regulatory position of holding customer funds for third-party spend [EXT-VERIFY with counsel; RBI payment aggregator / prepaid instrument rules]).

> **Note for the owner:** a prepaid wallet that can only be spent on our own services is generally treated differently from a wallet that can pay third parties — but this must be confirmed by counsel before P3, when BSP-route WhatsApp spend would flow through us [EXT-VERIFY]. Logged as OD-05 / R-09 in doc 17.

### 7.2 Wallet parameters (HYPOTHESIS)

| Parameter | Value |
|---|---|
| Minimum recharge | ₹1,000 (+ GST) — doc 00 §5 |
| Maximum single top-up (card) | ₹2,00,000; above that, bank transfer (virtual account) only |
| Recharge methods | UPI (default, shown first), net banking, bank transfer to a virtual account, cards (shown last, with fee notice if a convenience fee is adopted) |
| Currency | INR for `direct`; USD-denominated usage cap for `shopify` |
| Expiry | None for paid balance (simpler and fairer); promotional credits expire in 90 days |
| Refundability | Paid balance refundable on account closure (§9.5); promo credits never refundable |
| Negative balance | Not allowed except a small **transactional overdraft** of ₹500 (HYPOTHESIS) so a COD confirmation is never blocked by a few rupees |
| Low-balance threshold | Default: the larger of ₹500 or 3 days of trailing average spend; merchant-configurable |
| Auto-recharge | Optional; requires a saved mandate (UPI Autopay / card); default amount ₹2,000, triggered when balance < threshold; max 3 auto-recharges per 24h |

---

## 8. Wallet ledger design

### 8.1 Design goals

1. **Append-only.** `wallet_ledger` rows are never updated or deleted (DB grants + trigger, same pattern as `audit_logs` in doc 00 §6.6). Corrections are new reversing entries.
2. **Double-entry style.** Every money movement is a **journal** of two or more lines whose signed amounts sum to zero. This lets us prove at any time that "money in = balance + spend + refunds + holds".
3. **Idempotent.** Every journal has an `idempotency_key` with a unique constraint `(workspace_id, idempotency_key)`. Webhook replays and job retries cannot double-post.
4. **Integer minor units.** Amounts in paise (`bigint`), never floats. Meta's per-message rates like ₹0.8631 need sub-paise precision, so `message_charges` stores `unit_cost_micros` (millionths of a rupee) and the ledger posts rounded totals per batch (§8.6).
5. **Balance is derived, cached, and checked.** `wallets.available_minor` and `wallets.held_minor` are cached projections updated in the same transaction as the ledger insert (row lock on `wallets`), and a nightly job recomputes from the ledger and alerts on any drift.
6. **Tenant isolation.** `workspace_id NOT NULL`, composite FKs, RLS forced (doc 00 §6.6). Merchants can read their own ledger; only the service role can insert.

### 8.2 Accounts

Each journal line posts to an `account` (enum). Per-workspace accounts:

| Account | Meaning | Normal sign |
|---|---|---|
| `merchant_available` | Spendable balance | credit balance (liability to merchant) |
| `merchant_held` | Reserved for an in-flight campaign/journey batch | credit balance |
| `merchant_promo` | Promotional credits (non-refundable) | credit balance |
| `merchant_overdraft` | Transactional overdraft used | debit balance |

Platform-side (contra) accounts, also recorded per workspace for traceability:

| Account | Meaning |
|---|---|
| `gateway_clearing` | Money received from Razorpay / Shopify, before it is assigned |
| `revenue_usage` | Our earned usage revenue (overage, SMS, AI) |
| `passthrough_payable` | Amount owed to a third party (e.g. BSP for `platform_wallet` WhatsApp, SMS aggregator) |
| `gst_output` | GST collected on top-ups / usage (§11) |
| `refund_payable` | Refund approved, not yet paid out |
| `promo_expense` | Cost of promotional credit we gave |
| `adjustment` | Manual adjustment by admin (requires two-person approval) |

Sign convention: positive = credit to the account, negative = debit. Each journal's lines sum to zero.

### 8.3 Journals (examples)

**(a) Top-up of ₹1,180 (₹1,000 + 18% GST) via UPI**

| Line | Account | Amount (paise) |
|---|---|---|
| 1 | `gateway_clearing` | −118000 |
| 2 | `merchant_available` | +100000 |
| 3 | `gst_output` | +18000 |

(Whether GST is charged at top-up time or at consumption time is a tax decision [EXT-VERIFY] — see §11.3. The design supports both: if GST is due at consumption, line 3 moves to the consumption journal.)

**(b) Hold before a campaign send (estimated ₹4,200)**

| Line | Account | Amount |
|---|---|---|
| 1 | `merchant_available` | −420000 |
| 2 | `merchant_held` | +420000 |

Plus a `wallet_holds` row (§8.4) with status `active`.

**(c) Capture of actual cost ₹3,950 and release of the remainder**

| Line | Account | Amount |
|---|---|---|
| 1 | `merchant_held` | −420000 |
| 2 | `revenue_usage` (our services) or `passthrough_payable` (third-party cost) | +395000 |
| 3 | `merchant_available` | +25000 |

**(d) Refund of failed messages (₹120)** — reversal journal pointing to the original via `reverses_journal_id`.

**(e) Promo credit of ₹500** — `promo_expense −50000`, `merchant_promo +50000`. Spend order: promo first, then available.

### 8.4 Holds / reservations

Purpose: never start a broadcast the wallet cannot pay for, and never let two concurrent campaigns both spend the same rupees.

Flow:

1. **Estimate.** Campaign scheduler computes `estimated_cost = Σ(recipients by channel × unit price)` for wallet-billed channels only, plus a safety margin of 5% (HYPOTHESIS) for retries and late-joining segment members. For `merchant_direct_meta` WhatsApp, the estimate is shown to the merchant ("Meta will bill you approximately ₹X") but **no hold is placed**.
2. **Reserve.** In one DB transaction: lock `wallets` row; check `available_minor + promo_minor ≥ estimate`; insert journal (b) and a `wallet_holds` row (`status='active'`, `expires_at = scheduled_at + 48h`).
3. **Insufficient balance.** Campaign stays `blocked_insufficient_funds`; owner is notified with a one-click top-up link; if auto-recharge is on, trigger it and retry the reservation once it settles.
4. **Send in batches.** Each batch of up to 1,000 messages draws down the hold (charges logged in `message_charges` with `hold_id`).
5. **Settle.** When the campaign run completes (or the hold expires), a settlement job posts journal (c): captures the actual sum, releases the rest.
6. **Journeys** (continuous, unpredictable volume) do not use a single big hold. They use a **rolling micro-hold**: at most N minutes of expected volume held at once (default: 1 hour of trailing average), topped up automatically. Transactional journey steps may use the overdraft (§7.2).
7. **Expired holds** are released by a sweeper job every 15 minutes; release is a normal journal, so it is auditable.

Hold states: `active → partially_captured → settled` or `active → released` or `active → expired_released`.

### 8.5 Low-balance alerts and auto-recharge

| Trigger | Action | Channel |
|---|---|---|
| available < low-balance threshold | Alert once per 24h | In-app banner, email to billing contacts, WhatsApp utility to owner (opt-in) |
| available < 25% of threshold | Second alert + campaign scheduling warning | Same |
| available = 0, transactional overdraft in use | Urgent alert | Same + admin console flag |
| Overdraft exhausted | Wallet-billed sends pause; transactional email still uses MMH quota if any remains | Same |
| Auto-recharge enabled and threshold crossed | Create payment against saved mandate; on success journal (a); on failure alert + disable auto-recharge after 2 consecutive failures | Email + in-app |

Guardrails for auto-recharge: max 3 per 24 hours, max ₹50,000 per 24 hours unless the merchant raises it (HYPOTHESIS), every auto-recharge written to `audit_logs`.

### 8.6 Reconciliation

| Job | Frequency | Checks |
|---|---|---|
| Ledger integrity | Every journal insert (DB constraint via deferred trigger) | Lines of a journal sum to zero |
| Cache vs ledger | Nightly | `wallets.available_minor` = Σ ledger lines for `merchant_available`; any drift → Sev2 alert, wallet frozen for writes until fixed |
| Gateway reconciliation | Daily | Each Razorpay settlement / payment id ↔ exactly one `payment_transactions` row ↔ one top-up journal |
| Shopify reconciliation | Daily | Usage records created vs `message_charges` billed vs Partner payout reports [EXT-VERIFY report availability] |
| Charges vs ledger | Daily | Σ `message_charges.billed_minor` for wallet channels (status `final`) per workspace per day = Σ capture lines |
| Meta estimate accuracy | Weekly (P1) | `message_charges.estimated_minor` vs Meta's billed amounts where available (merchant-shared invoice or pricing info in webhooks [EXT-VERIFY]) |

Sub-paise rounding: per-message costs are stored in micros; captures are rounded **once per settlement** (half-up to paise), with the rounding difference posted explicitly to `adjustment` so the books close exactly.

---

## 9. Subscription lifecycle: proration, dunning, cancellation, refunds

### 9.1 States

`trialing → active → past_due → restricted → suspended → cancelled`, plus `paused_trial_ended`. Stored on `subscriptions.status`; every transition written to `audit_logs`.

### 9.2 Upgrades and downgrades (direct channel)

| Change | When effective | Charge |
|---|---|---|
| Upgrade (e.g. Starter → Growth) | Immediately | Prorated difference for remaining days of the period, charged now (one-time charge on the mandate, or a payment link if the mandate cannot be used for ad-hoc charges [EXT-VERIFY]). New limits apply immediately. |
| Downgrade | At period end | No refund. If current usage exceeds the lower plan's limits, merchant sees what will be restricted before confirming. |
| Monthly → annual | Immediately | Credit unused monthly days, charge annual price |
| Annual → monthly | At annual period end | — |
| Seat add-on | Immediately | Prorated |

Proration formula (direct):

```
credit  = old_price × (days_remaining / days_in_period)
charge  = new_price × (days_remaining / days_in_period)
due_now = max(0, charge − credit)   (+ GST)
```

Example (HYPOTHESIS prices): Starter → Growth on day 10 of a 30-day month: credit = 2,499 × 20/30 = ₹1,666; charge = 5,999 × 20/30 = ₹3,999.33; due now = ₹2,333.33 + GST ₹420 = ₹2,753.33.

Shopify channel: plan change creates a new `appSubscriptionCreate` replacing the old one; Shopify handles proration/credits [EXT-VERIFY].

### 9.3 Dunning (direct channel)

| Day (after failed renewal) | System action | Merchant experience |
|---|---|---|
| D0 | Status `past_due`. Razorpay retry schedule starts (automatic retries per Razorpay config [EXT-VERIFY]); we also queue our own reminders. | Email + in-app banner + WhatsApp utility to owner: "Payment failed — update payment method". |
| D1, D3, D5 | Retries; reminders | Reminder emails; banner stays. |
| D7 | Status `restricted`. Marketing broadcasts and marketing journeys pause. **Transactional journeys (COD confirmation, order status) continue.** API read-only for marketing endpoints. | Clear banner explaining what is paused and why. |
| D14 | Status `suspended`. All sends pause. Dashboard read-only, data export available. | Email to all owners/admins. |
| D45 | Subscription `cancelled`. Data retained 30 more days, then deletion per doc 10. | Final notice at D38 and D44. |

Rules:
- "Awaiting authentication" (card mandate above threshold, §6.2) is treated as a soft state: reminders but no restriction until D7.
- Payment received at any point → immediate reactivation; no reactivation fee.
- Wallet balance is **not** used to pay subscription fees automatically (it is a separate purpose) unless the merchant opts in. Recommended default: opt-in prompt at D0.
- Shopify channel: Shopify handles failed app charges (frozen store / declined charges) [EXT-VERIFY]; we map Shopify subscription statuses (`ACTIVE`, `FROZEN`, `CANCELLED`, `DECLINED`, `EXPIRED`) to our states.

### 9.4 Cancellation

- Self-serve cancel at any time; effective at period end (no partial refund for monthly).
- Annual plans: cancellation effective at end of term; refund within first 14 days of an annual purchase, pro-rata minus one month (HYPOTHESIS — mirrors a fair-use norm; check consumer law applicability for B2B [EXT-VERIFY]).
- Exit survey (required, 1 question + optional free text).
- Shopify uninstall → Shopify cancels the subscription automatically [EXT-VERIFY]; we receive `app/uninstalled` and must also process mandatory privacy webhooks (doc 10).

### 9.5 Refunds

| Case | Refund? | How |
|---|---|---|
| Monthly subscription after charge | No (except billing error) | — |
| Billing error (double charge, wrong plan) | Yes, full | Original payment method; credit note (§11) |
| First paid month within 7 days, merchant never sent a message | Yes, goodwill (HYPOTHESIS) | Original method |
| Wallet paid balance on account closure | Yes | Original method if within gateway refund window [EXT-VERIFY], else bank transfer; GST handled via credit note |
| Wallet promo credit | Never | — |
| Messages failed at provider (not delivered due to our or provider error) | Auto-credited back to wallet | Reversal journal |
| Messages delivered but merchant unhappy with results | No | — |
| Meta charges (merchant_direct_meta) | Not ours to refund | Merchant disputes with Meta directly |

Gateway fees on refunded payments are usually not returned by the gateway [EXT-VERIFY] — so refunds of large card top-ups cost us the fee twice in effect. That is another reason to steer top-ups to UPI / bank transfer.

---

## 10. Meta charges under `merchant_direct_meta`, and the "0% markup" question

### 10.1 What happens at launch

- The merchant onboards their WhatsApp Business Account through our Embedded Signup as a Tech Provider (doc 00 §3).
- **Meta bills the merchant directly** — the merchant adds a payment method in their WhatsApp/Meta business settings. Tech Providers have no credit line with Meta (verified in prior session against Meta docs, doc 00 §3; current wording [EXT-VERIFY]).
- We never collect, hold or pass through money for Meta charges.

### 10.2 What we still record

For every WhatsApp message we create a `message_charges` row with:
- `billing_mode = 'merchant_direct_meta'`, `payer = 'merchant_meta'`
- `pricing_category` (marketing / utility / authentication / service) as reported by Meta's status webhooks [EXT-VERIFY field names]
- `estimated_minor` / `unit_cost_micros` from our **rate table** (`channel_rate_cards`, requested in §17) — country × category × effective date
- `billable` flag (Meta does not charge some messages, e.g. service conversations / utility inside a customer service window under current pricing [EXT-VERIFY])
- `billed_minor = NULL` — we do not know the final amount Meta charged.

### 10.3 What we show the merchant

- Campaign pre-send: "Estimated Meta charges: ₹X (billed to you by Meta, not by us). Our charge for this campaign: ₹0 within your plan."
- Dashboard: "Estimated Meta spend this month" with a link to the methodology and a disclaimer: *Estimate based on Meta's published India rates as of [date]. Your actual Meta invoice may differ.*
- Attribution (doc 14) can show "estimated cost per recovered order" using the estimates.

### 10.4 Why "0% markup on Meta rates" is NOT publishable yet

1. **There is nothing to mark up.** Under `merchant_direct_meta` we never sell Meta messages. "0% markup" implies we resell at cost; we do not resell at all. It is technically meaningless and could be read as misleading [EXT-VERIFY advertising standards — ASCI code / Consumer Protection Act on misleading claims].
2. **When we do resell (BSP / Solution Partner route, P3), the BSP may charge us a markup or fee.** If we then pass Meta's rate at "0% markup", we absorb the BSP fee plus gateway fees (§13) — a loss on every message. Retner says "0% markup" [DIGEST §2][CONFIRMED], but we do not know its BSP cost structure.
3. **We have not verified Meta's current India rate card.** Our planning figure ₹0.8631 comes from Retner's list, while Gallabox docs show ₹0.9926 [DIGEST §9][CONFIRMED], Interakt shows ₹0.949–0.970 [DIGEST §3][CONFIRMED] and AiSensy ₹1.09 [DIGEST §5][CONFIRMED]. Until we read Meta's own rate card, any "at cost" claim is unverifiable.
4. **Currency and tax.** Meta's INR billing transition (deadline 31 Dec 2026 relayed from a third-party source — UNVERIFIED, URGENT, doc 00 §6.7) and GST treatment can change the merchant's effective rate. A "0% markup" promise made in one currency regime may break in another.

**Approved copy (P1):** *"WhatsApp messages are billed to you directly by Meta at Meta's rates. We add nothing on top."* — with a link to Meta's pricing page.

**When the claim could become publishable:** only after (a) the BSP/Solution-Partner contract is signed with known fees, (b) Meta rate card is verified, (c) the unit-economics model shows positive contribution with gateway fees included, and (d) counsel signs off the wording.

### 10.5 `platform_wallet` mode (P3, design only)

- Workspace setting `whatsapp_billing_mode = 'platform_wallet'` possible only when its WABA is onboarded via our BSP / Solution Partner route.
- Every WhatsApp message then follows the same hold → capture lifecycle as SMS, with `passthrough_payable` as the counter-account.
- Pricing options for that mode (to decide in P3): (i) pass-through + transparent platform fee per message (e.g. ₹0.02, HYPOTHESIS), (ii) pass-through + card convenience fee only, (iii) small fixed % markup disclosed openly. Never call any of them "0% markup" unless the economics truly support it.

---

## 11. `message_charges` lifecycle

### 11.1 Purpose

One row per outbound message per cost line. It is the single source for: (a) wallet captures, (b) merchant spend reports, (c) Meta estimates, (d) Shopify usage records, (e) margin analytics.

### 11.2 Columns (logical; Architecture owns DDL)

| Column | Type | Notes |
|---|---|---|
| `workspace_id` | uuid NOT NULL | Composite FK with `message_id` |
| `id` | uuid | |
| `message_id` | uuid | FK `(workspace_id, message_id)` → `messages` |
| `channel` | enum | whatsapp, email, sms, rcs, ai, voice |
| `billing_mode` | enum | `merchant_direct_meta`, `platform_wallet`, `plan_included`, `wallet_overage`, `merchant_own_provider` |
| `payer` | enum | `merchant_meta`, `platform` (wallet), `plan` |
| `pricing_category` | text | e.g. marketing / utility / authentication / service / email / sms_promotional / sms_transactional / ai_resolution |
| `rate_card_id` | uuid null | Which rate row was used for the estimate |
| `unit_cost_micros` | bigint | Our cost estimate per unit in micro-rupees |
| `unit_price_micros` | bigint | What we charge per unit (0 for `merchant_direct_meta` and `plan_included`) |
| `quantity` | int | Usually 1; SMS segments may be >1 |
| `estimated_minor` | bigint | Estimate at reservation time (paise) |
| `billed_minor` | bigint null | Final amount charged to wallet / usage record |
| `currency` | char(3) | INR or USD |
| `hold_id` | uuid null | `wallet_holds` row |
| `journal_id` | uuid null | The capture journal in `wallet_ledger` |
| `shopify_usage_record_id` | text null | For Shopify channel |
| `status` | enum | see 11.3 |
| `provider_billable` | boolean null | From provider status webhook where available |
| `created_at`, `finalised_at` | timestamptz | |

### 11.3 States

```mermaid
stateDiagram-v2
    [*] --> estimated: message created (campaign/journey step)
    estimated --> reserved: hold placed (wallet channels only)
    estimated --> informational: merchant_direct_meta or plan_included
    reserved --> committed: provider accepted send
    reserved --> released: send cancelled / not dispatched
    committed --> final: delivered OR billing event confirmed OR 24h passed
    committed --> refunded: provider failure we do not pay for
    final --> refunded: later correction (reversal journal)
    informational --> informational_final: Meta pricing category received / 7 days elapsed
    released --> [*]
    final --> [*]
    refunded --> [*]
    informational_final --> [*]
```

| Transition | Trigger | Ledger effect |
|---|---|---|
| estimated → reserved | Hold placed for the batch | Journal (b) at hold level (not per message) |
| reserved → committed | Provider returned message id | None yet |
| committed → final | Delivery status, or provider charge confirmation, or 24h timeout | Included in next settlement capture (journal c) |
| committed → refunded | Provider failed with a non-billable error | Included in settlement as released amount; if already captured, a reversal journal |
| estimated → informational | WhatsApp `merchant_direct_meta`, or included email | None, ever |

Settlement batches charges per `(workspace_id, hold_id)` and posts one capture journal, linking each charge's `journal_id`.

### 11.4 Billable-vs-free rules (to be verified)

- WhatsApp service messages within the 24-hour customer service window, utility templates sent within an open customer service window, and free-entry-point conversations may not be charged by Meta under current pricing [EXT-VERIFY]. Our estimate engine must model this from the rate card + window state, otherwise estimates will be too high and scare merchants.
- Email: within MMH → `plan_included`; beyond → `wallet_overage` at ₹60 / 1,000 (HYPOTHESIS).
- SMS (P2): per 160-char GSM segment / 70-char Unicode segment [EXT-VERIFY], DLT scrubbing fees if the aggregator passes them on [EXT-VERIFY].

---

## 12. GST and invoicing

All tax points below are [EXT-VERIFY] — to be confirmed by a Chartered Accountant before the first paid invoice.

### 12.1 Basics

| Item | Planned approach |
|---|---|
| GST rate on SaaS | 18% [EXT-VERIFY] |
| SAC code | Candidate **998314** (IT design and development services) or **998315** (hosting and IT infrastructure provisioning services) or **997331** (licensing services for the right to use computer software) — CA to choose one and keep it consistent [EXT-VERIFY]. |
| Supplier GSTIN | The legal entity that contracts (open decision OD-03: the owner's agency is a sole proprietorship — flagged). GST registration needed before the first invoice. |
| Place of supply | B2B: location of recipient (GSTIN state). B2C: address on record [EXT-VERIFY]. |
| Tax split | Same state as supplier → CGST 9% + SGST 9%; other state → IGST 18% [EXT-VERIFY]. |
| E-invoicing (IRN) | Mandatory above an aggregate turnover threshold (₹5 crore currently cited) [EXT-VERIFY]; design so we can add IRN generation via a GSP later without changing invoice numbering. |
| Invoice series | Unique, sequential per financial year (e.g. `PLT/2627/000123`), max 16 characters [EXT-VERIFY]. Separate series for credit notes. |
| Credit notes | For refunds and downward corrections, referencing the original invoice. |
| TDS | Some business customers may deduct TDS (e.g. under section 194J/194C) [EXT-VERIFY]; support recording TDS certificates against invoices (P2). |

### 12.2 GSTIN capture

- At checkout and in Billing settings: legal name, GSTIN (optional), billing address, state, PIN, billing email(s).
- GSTIN format validation (15 chars, state code prefix, checksum) on input; optional online verification through a GST API provider (P2) [EXT-VERIFY provider].
- If GSTIN is given, the invoice is B2B and the merchant can claim input tax credit; the state in the GSTIN drives place of supply.
- GSTIN changes apply from the next invoice; past invoices are never edited (issue credit note + new invoice if a correction is needed within the allowed period [EXT-VERIFY]).
- Stored in a `billing_profiles` table (requested, §17), one current row per workspace with history.

### 12.3 Wallet top-ups and GST

Two possible treatments [EXT-VERIFY with CA]:
- **(A) GST at top-up:** treat the top-up as an advance for services; issue a tax invoice (or receipt voucher) at top-up with 18% GST. Simple for merchants ("I paid ₹1,180, I have ₹1,000 balance").
- **(B) GST at consumption:** issue a receipt voucher at top-up, and a tax invoice monthly for actual consumption.

Recommendation: **(A)**, because it is simpler for small merchants and for our ledger; confirm with CA. The ledger supports both (§8.3a).

### 12.4 Shopify-billed revenue

For the `shopify` channel, the merchant pays Shopify; Shopify pays us. Open questions for CA and Shopify Partner Support [EXT-VERIFY]:
- Is our supply to Shopify (foreign entity) → possibly export of services (zero-rated with LUT), or to the Indian merchant?
- Does Shopify collect and remit Indian GST on app charges to Indian merchants?
- What documents does an Indian merchant need for input tax credit on Shopify-billed app charges?

Until answered, Shopify-billed workspaces see a "Billed by Shopify" notice in Billing settings and we do not issue our own tax invoice for those charges.

### 12.5 Invoice contents (direct)

Supplier legal name, address, GSTIN; invoice number and date; recipient name, address, GSTIN (if any); place of supply (state); SAC; description (e.g. "PLATFORM Growth plan, 01–31 Jan 2027"); taxable value; CGST/SGST or IGST rate and amount; total; amount in words; reverse-charge flag ("No"); signature / digital signature [EXT-VERIFY]. PDF stored in Supabase Storage, `invoices.pdf_path`; merchants download from Billing → Invoices.

---

## 13. Gateway-fee margin analysis

### 13.1 Assumptions

- Gateway fee: **2% of the charged amount (including GST)** on all methods — doc 00 §5, unverified. In reality UPI fees may be lower and some cards higher; there may also be 18% GST on the fee itself (input credit may be claimable) [EXT-VERIFY].
- Meta marketing ₹0.8631 (base) / ₹0.9926 (sensitivity); utility ₹0.145 [DIGEST §5][CONFIRMED as AiSensy-published], all UNVERIFIED against Meta (doc 00 §5).
- GST 18% on top-ups [EXT-VERIFY].

### 13.2 The headline example (Growth)

A Growth merchant sends about **38,000 marketing WhatsApp messages** in a month.

- Meta cost: 38,000 × ₹0.8631 = ₹32,798
- Top-up incl. 18% GST ≈ **₹38,696** (prior-session figure; our recomputation gives ₹38,701 — rounding)
- Gateway fee at 2% ≈ **₹774**
- Our plan revenue: **₹5,999**
- → the fee on the pass-through top-up equals **~12.9% of the plan price**, and we earn nothing on that ₹38,696.

**This only matters if WhatsApp spend runs through our wallet** (`platform_wallet`, P3). Under the launch default `merchant_direct_meta`, the merchant pays Meta directly and this fee never hits us. That is the single biggest financial argument for keeping `merchant_direct_meta` as the default (doc 17, OD-05).

### 13.3 Contribution impact per plan (ESTIMATE)

Contribution = plan revenue − direct costs (infra, support, tools, gateway fee on the plan itself), shown as % of plan revenue. Wallet pass-through is not counted as revenue (0 markup).

| Line (₹ / month) | Starter | Growth | Scale |
|---|---|---|---|
| Plan revenue (ex-GST) | 2,499 | 5,999 | 14,999 |
| Infra (doc 12 range; share by volume) ESTIMATE | 150 | 450 | 1,500 |
| Support / CSM ESTIMATE | 350 | 1,100 | 4,500 |
| Tools, monitoring, email base cost ESTIMATE | 150 | 250 | 300 |
| Gateway fee on plan (2% of price incl. GST) | 59 | 142 | 354 |
| **Contribution (merchant_direct_meta)** | **1,790 (71.6%)** | **4,057 (67.6%)** | **8,345 (55.6%)** |
| Typical WhatsApp volume (ESTIMATE) | 8,000 mkt + 4,000 utl | 38,000 mkt + 15,000 utl | 1,84,000 mkt + 60,000 utl |
| If WhatsApp ran through our wallet: top-up incl. GST @ ₹0.8631 | 8,832 | 41,268 | 1,97,662 |
| Gateway fee on that top-up (2%) | 177 | 825 | 3,953 |
| **Contribution (platform_wallet, card/2%)** | **1,613 (64.6%)** | **3,232 (53.9%)** | **4,392 (29.3%)** |

The Scale result (55.6% → 29.3%; ~30.6% if only marketing spend is routed through the wallet) reproduces the prior session's "~56% → ~31%" finding [DIGEST §17][ESTIMATE].

> **Challenge to doc 00 / prior session wording:** the prior session paired the ₹38,696 example with ₹5,999 (Growth) but quoted the 56%→31% figure for Scale [DIGEST §17]. Both are true in this model; they refer to different plans. Docs should not combine them as one example.

### 13.4 Meta rate sensitivity: ₹0.8631 vs ₹0.9926

| Plan | Merchant's Meta bill @0.8631 | @0.9926 | Total merchant monthly cost (plan + Meta) @0.8631 → @0.9926 | Meta share of total bill | Our contribution, merchant_direct_meta | Our contribution, platform_wallet (2% fee) @0.8631 → @0.9926 |
|---|---|---|---|---|---|---|
| Starter | ₹7,485 | ₹8,521 | ₹9,984 → ₹11,020 | 75.0% → 77.3% | 71.6% (unchanged) | 64.6% → 63.6% |
| Growth | ₹34,973 | ₹39,894 | ₹40,972 → ₹45,893 | 85.4% → 86.9% | 67.6% (unchanged) | 53.9% → 51.9% |
| Scale | ₹1,67,510 | ₹1,91,338 | ₹1,82,509 → ₹2,06,337 | 91.8% → 92.7% | 55.6% (unchanged) | 29.3% → 25.5% |

Meta share 75–93% matches the digest finding [DIGEST §17][ESTIMATE].

Reading the table:
- Under `merchant_direct_meta`, a higher Meta rate **does not change our margin**, but it raises the merchant's total cost by ~11–13%, which hurts perceived ROI and could raise churn. Our plan fee is only 7–25% of what the merchant spends in total, so **merchants will judge us by recovered revenue per rupee of Meta spend** — attribution (doc 14) matters commercially.
- Under `platform_wallet`, a higher Meta rate makes the gateway fee bigger, so Scale contribution falls to ~25.5%.

### 13.5 Mitigations

| # | Mitigation | Effect | Status |
|---|---|---|---|
| M-1 | Keep `merchant_direct_meta` as default; `platform_wallet` opt-in only | Removes the biggest fee exposure entirely | Decided (doc 00 §3) |
| M-2 | Show UPI and bank transfer first; cards last | UPI MDR may be lower or zero for some merchant categories [EXT-VERIFY current UPI MDR rules and Razorpay pricing] | Planned |
| M-3 | Bank transfer to virtual account (NEFT/RTGS/IMPS) for top-ups ≥ ₹25,000 | Flat or low fee [EXT-VERIFY] | Planned |
| M-4 | Card convenience fee (e.g. pass on 2% for card top-ups) | Neutralises card fee | **[EXT-VERIFY legality]** — RBI / card network rules on surcharging and Razorpay "convenience fee" feature terms; must be disclosed before payment. Do not launch until counsel confirms. |
| M-5 | Minimum top-up ₹1,000, encourage larger, less frequent top-ups for platform_wallet | Reduces fixed-fee components (if any) | HYPOTHESIS |
| M-6 | Price `platform_wallet` with a transparent per-message platform fee (§10.5) | Restores margin | P3 decision |
| M-7 | Negotiate gateway pricing at volume | Lower % | When TPV justifies |
| M-8 | Annual prepay for subscriptions | Fewer transactions; also avoids monthly card-mandate re-authentication for Scale | Planned |

With M-2/M-3 achieving, say, a blended 0.8% fee on platform_wallet top-ups (ESTIMATE), Scale contribution would be ~45% instead of ~29%.

---

## 14. Unit economics per plan (ESTIMATE)

### 14.1 Monthly view (merchant_direct_meta, base Meta rate)

| Metric | Starter | Growth | Scale |
|---|---|---|---|
| List price (ex-GST) | ₹2,499 | ₹5,999 | ₹14,999 |
| Effective price after mix of annual (assume 30% annual at "2 months free") | ₹2,374 | ₹5,699 | ₹14,249 |
| Direct costs (table 13.3) | ₹709 | ₹1,942 | ₹6,654 |
| Contribution | ₹1,665 (70%) | ₹3,757 (66%) | ₹7,595 (53%) |
| Assumed monthly logo churn | 5% | 3.5% | 2% |
| Expected lifetime (months) = 1 / churn | 20 | 28.6 | 50 |
| Contribution LTV | ₹33,300 | ₹1,07,400 | ₹3,79,750 |
| Target CAC ceiling (LTV:CAC ≥ 3) | ₹11,100 | ₹35,800 | ₹1,26,600 |
| Payback at ceiling (months) | 6.7 | 9.5 | 16.7 |

All ESTIMATE. The direct costs are placeholders built from doc 12 infra ranges (1k merchants ≈ USD 820–1,870/month total [DIGEST §17][ESTIMATE]) and a support-time model below.

### 14.2 Support cost model (ESTIMATE)

| Plan | Tickets / month | Minutes / ticket | Support cost/min (loaded ₹50,000/month agent, ~8,000 productive min) | Onboarding amortised | CSM share | Total |
|---|---|---|---|---|---|---|
| Starter | 2 | 20 | ₹6.25 | ₹100 | — | ≈ ₹350 |
| Growth | 5 | 25 | ₹6.25 | ₹300 | — | ≈ ₹1,100 |
| Scale | 10 | 30 | ₹6.25 | ₹500 | ₹2,100 (CSM ₹1.05 lakh/month across 50 accounts) | ≈ ₹4,500 |

### 14.3 Break-even view (ESTIMATE)

Fixed monthly costs during the first year after launch (6 builders, 2 support, 1 sales/CSM, tools): roughly ₹12–16 lakh/month (ESTIMATE; depends on OD-02 team size/budget). With a mix of 60% Starter / 30% Growth / 10% Scale, blended contribution ≈ ₹2,886 / merchant / month → **break-even at ~420–555 paying merchants**. With a solo founder, fixed costs fall to roughly ₹1.5–3 lakh/month → ~50–105 paying merchants.

### 14.4 Usage revenue upside (P2+, ESTIMATE)

| Stream | Price (HYPOTHESIS) | Our cost (ESTIMATE) | Gross margin before gateway fee |
|---|---|---|---|
| Email overage | ₹60 / 1,000 | ₹10–20 / 1,000 (SES/Resend [EXT-VERIFY]) | 67–83% |
| SMS (P2) | ₹0.22 / SMS | ₹0.13–0.18 [EXT-VERIFY aggregator quotes] | 18–41% |
| AI resolved chat (P2) | ₹5 (planning only) | Unknown; prior session model shows −17% gross margin at 40% resolution with placeholder token prices [DIGEST §17][ESTIMATE] | Pilot first |
| Extra seats | ₹499 / seat | ~₹0 | ~100% |

---

## 15. Support SLA — the single table (binding for all docs)

### 15.1 The table

| Plan | First-response target | Channels | Coverage hours | Extras |
|---|---|---|---|---|
| **Starter** | **1 business day** | Email, help centre | Business hours | — |
| **Growth** | **8 business hours** | Email + in-app chat | Business hours | — |
| **Scale** | **4 business hours** | Email + in-app chat | Business hours | **Named CSM**, quarterly review |
| **Enterprise** | **1 hour for Sev1, 24×7** (other severities per contract) | Email, chat, phone/bridge for Sev1 | 24×7 for Sev1; business hours otherwise | Named CSM, custom terms. **Requires a ≥4-person on-call roster before this SLA can be sold.** |

Definitions:
- **Business hours:** Monday–Saturday, 10:00–19:00 IST, excluding national public holidays (HYPOTHESIS; owner to confirm working days).
- **Business day:** one such day; a ticket received after 19:00 counts from 10:00 next business day.
- **First response:** a human reply that acknowledges the issue and states next steps (auto-replies do not count).
- **Targets, not credits:** for Starter, Growth and Scale these are targets we report on, not contractual service credits. Only Enterprise contracts may carry service credits.

### 15.2 Severity levels (all plans; affects internal priority)

| Severity | Definition | Examples |
|---|---|---|
| Sev1 | Platform down or a core send path broken for the customer, no workaround | All WhatsApp sends failing; COD confirmations not going out; login impossible |
| Sev2 | Major feature degraded, workaround exists | Journey delays > 30 min; webhooks delayed; analytics stale |
| Sev3 | Minor issue / question | UI bug; how-to |
| Sev4 | Feature request | — |

Platform-wide Sev1 incidents are worked 24×7 by on-call **regardless of plan** (doc 12 owns on-call and incident process); the per-plan SLA governs how fast we **respond to the individual customer's ticket**.

### 15.3 Measurement

- Ticketing tool timestamps (first public agent reply − ticket created, in business time).
- Monthly report: % tickets meeting target per plan. Internal goal ≥ 90% (HYPOTHESIS).
- Shown in admin console; Scale/Enterprise customers get it in the quarterly review.

### 15.4 Why Enterprise 24×7 needs ≥4 people

A 24×7 one-hour response needs someone awake and reachable every hour of the week (168 h). A sustainable on-call rotation is roughly one week in four per person, with a secondary; with fewer than 4 trained people, the rotation burns people out and the SLA will be missed. Until the roster exists, Enterprise is sold with business-hours SLAs only. This is a hard gate in the launch checklist (doc 16 §9).

### 15.5 Other docs

Docs 02, 03, 10, 12 and the pricing page must **link to this section** and not restate SLA numbers. Pricing page copy will be generated from this table.

---

## 16. Billing UX surfaces (P1)

| Screen | Contents |
|---|---|
| Billing → Plan | Current plan, usage meters (contacts, MMH, seats), renew date, change plan, cancel |
| Billing → Wallet | Balance (available, held, promo), top-up button (UPI first), auto-recharge settings, low-balance threshold, ledger statement (filterable, CSV export) |
| Billing → Invoices | Invoices + credit notes, PDF download; "Billed by Shopify" notice for shopify channel |
| Billing → Billing details | Legal name, GSTIN, address, billing emails |
| Billing → Spend | WhatsApp estimated Meta spend (clearly labelled estimate), wallet spend by channel, per campaign |
| Campaign pre-send panel | Audience size, estimated Meta charges (merchant-paid), estimated wallet charges, hold amount, balance after hold |
| Admin console | Search workspace; view subscription and ledger; issue credit (two-person approval); extend trial; refund; freeze wallet; reconcile status |

Pricing page: plan table from §3, SLA table from §15, FAQ that answers "Who bills WhatsApp messages?" with the approved copy from §10.4.

---

## 17. Data model notes for Architecture

Canonical tables used (doc 00 §9): `plans`, `subscriptions`, `invoices`, `wallets`, `wallet_ledger`, `usage_counters`, `payment_transactions`, `message_charges`, `audit_logs`, `inbound_events`.

Key columns we need (Architecture to finalise):

- `plans`: `code`, `name`, `interval`, `price_minor_inr`, `price_minor_usd`, `limits jsonb` (contacts, mmh, seats, workspaces, retention_days, api_rpm), `provider_refs jsonb`, `is_public`, `version`, `active_from`.
- `subscriptions`: `workspace_id`, `plan_code`, `plan_version`, `billing_channel`, `status`, `current_period_start/end`, `trial_ends_at`, `cancel_at_period_end`, `provider_subscription_id`, `mandate_status`, `dunning_stage`, `seat_addons`.
- `wallets`: `workspace_id`, `currency`, `available_minor`, `held_minor`, `promo_minor`, `overdraft_limit_minor`, `low_balance_threshold_minor`, `auto_recharge_enabled`, `auto_recharge_amount_minor`, `auto_recharge_mandate_id`, `frozen`, `version` (optimistic lock).
- `wallet_ledger`: `workspace_id`, `id`, `journal_id`, `line_no`, `account`, `amount_minor` (signed), `currency`, `entry_type` (topup, hold, capture, release, refund, promo, adjustment, reversal, overdraft), `reference_type`, `reference_id`, `reverses_journal_id`, `idempotency_key`, `created_by`, `created_at`. Append-only, no UPDATE/DELETE grants.
- `usage_counters`: `workspace_id`, `metric`, `period_start`, `value`, `updated_at` (Redis for hot path, flushed to Postgres).
- `payment_transactions`: `workspace_id`, `provider`, `provider_payment_id`, `purpose` (subscription, topup, addon), `amount_minor`, `fee_minor`, `tax_on_fee_minor`, `method` (upi, card, netbanking, bank_transfer, shopify), `status`, `raw_event_id`.
- `invoices`: `workspace_id`, `number`, `fy`, `type` (tax_invoice, receipt_voucher, credit_note), `billing_profile_snapshot jsonb`, `place_of_supply_state`, `sac`, `taxable_minor`, `cgst_minor`, `sgst_minor`, `igst_minor`, `total_minor`, `pdf_path`, `irn` (null until e-invoicing), `original_invoice_id` (for credit notes).

### New tables requested

| Table | Columns | Why |
|---|---|---|
| `wallet_holds` | `workspace_id`, `id`, `wallet_id`, `source_type` (campaign_run, journey_rolling), `source_id`, `amount_minor`, `captured_minor`, `released_minor`, `status`, `expires_at`, `created_at`, `settled_at` | Reservations before sends (§8.4) |
| `billing_profiles` | `workspace_id`, `id`, `legal_name`, `gstin`, `address_line1/2`, `city`, `state_code`, `pincode`, `billing_emails text[]`, `valid_from`, `valid_to` | GSTIN capture with history (§12.2) |
| `invoice_lines` | `workspace_id`, `invoice_id`, `line_no`, `description`, `sac`, `quantity`, `unit_price_minor`, `taxable_minor`, `tax_rate_bp` | Multi-line invoices (plan + seats + overage) |
| `channel_rate_cards` (global, not tenant) | `id`, `country`, `category`, `currency`, `rate_micros`, `effective_from`, `effective_to`, `source_url`, `verified_by`, `verified_at` | Estimates under merchant_direct_meta (§10.2) |
| `billing_events` (optional; else reuse `inbound_events` with `source='razorpay'/'shopify_billing'`) | — | Recommendation: **reuse `inbound_events`**; no new table unless Architecture objects |

---

## 18. Testing and controls (summary; doc 11 owns full test plan)

- Property tests: any random sequence of top-up / hold / capture / release / refund keeps every journal summing to zero and the cached balance equal to the ledger sum.
- Concurrency tests: 2 campaigns reserving at the same time cannot overdraw.
- Idempotency: replay every Razorpay/Shopify webhook 3× — no duplicate journals.
- Proration and GST calculation golden tests (intra-state vs inter-state, B2B vs B2C).
- Dunning simulation with a fake clock (D0 → D45).
- Two-person approval for manual adjustments and refunds above ₹10,000 (HYPOTHESIS).
- Monthly finance close checklist: ledger vs gateway settlements vs bank.

---

## 19. Open items owned elsewhere (see doc 17)

OD-03 legal entity; OD-04 direct Tech Provider vs BSP; OD-05 wallet for WhatsApp spend; OD-09 Shopify listing and billing confirmation; OD-10 Meta INR-billing deadline (URGENT); OD-14 GST/SAC with CA; OD-15 card convenience fee legality; OD-16 final prices; OD-21 MTU vs MMH definition.

## 20. Challenges to doc 00 (recorded, not silently applied)

1. **"MTU" → "monthly messages handled (MMH)"** (§3.2). Needs owner confirmation.
2. **Wallet in P1 has very little to bill** under `merchant_direct_meta` (only email/MMH overage). We keep the wallet in P1 per doc 00 §4 because it is the foundation for P2 SMS/AI, but if the team is smaller than 6 builders, the wallet top-up flow is the first billing item to defer (doc 16 cut-down scope).
3. **56%→31% vs ₹5,999 example**: different plans (§13.3). Docs must not merge them.
