# 01 — Product Strategy and Positioning

**Owner team:** Product (Product Strategist, Product Manager, Business Analyst)
**Status:** Planning draft, 15 Dec 2026. Nothing described here is built. Every capability is "planned" or "will".
**Binding inputs:** `docs/00-assumptions-and-decisions.md` (doc 00) and `research/research-digest.md` (the digest). Where this doc disagrees with doc 00, it says so in §15 "Challenges to doc 00" and does not silently diverge.
**Working name:** PLATFORM (placeholder, per doc 00 §1). Naming criteria and candidates are in §13.

## Evidence and labelling rules used in this doc

| Label | Meaning |
|---|---|
| [DIGEST §x][CONFIRMED] | Competitor fact from a first-party page, as reported in the digest |
| [DIGEST §x][VENDOR-CLAIM] | Marketing or self-reported metric, not independently checked |
| [DIGEST §x][THIRD-PARTY] | From a review site or a competitor's comparison page |
| [DIGEST §x][INFERRED] | Our reading of the digest, not stated directly in a source |
| HYPOTHESIS | A price, plan limit or commercial number we have not tested |
| ESTIMATE | A number we calculated or guessed (effort, market size, conversion) |
| [EXT-VERIFY] | An external rule (Meta, Shopify, TRAI/DLT, DPDP Act 2023, CERT-In, GST, trademark law) not in the digest; must be checked against the primary source before we rely on it |

No competitor fact in this doc comes from anywhere other than the digest. Where the digest itself records a conflict (for example two different trial lengths), we keep the conflict visible instead of picking one.

---

## 1. Executive summary

PLATFORM will be a multi-channel customer-engagement and marketing-automation SaaS for Indian D2C brands that sell on Shopify (WooCommerce later, P2). In P1 it will send WhatsApp and Email messages through prebuilt and custom journeys, broadcasts and segments, and will measure the revenue those messages drive (last-click within a window).

The category is crowded. The digest lists thirteen named competitors plus a long tail [DIGEST §1–§14]. The busiest feature areas are COD flows, cart recovery and journey builders [DIGEST §15 item 8][INFERRED]. So we will not win by having "more flows". We will win on the things the market does badly and that a small team can actually do well:

1. **Trust in the commercial model.** Public INR pricing, a 14-day trial with no card, plans that differ by volume and not by locking features, and a plain statement about WhatsApp costs: "you pay Meta directly, we add nothing" (doc 00 §3). Most competitors hide pricing or gate key features [DIGEST §15 items 1, 9][INFERRED].
2. **Developer-grade reliability at the entry tier.** Public REST API, scoped API keys, signed outbound webhooks with retries, exponential backoff, a dead-letter queue and replay, and full RBAC on every plan. The digest names webhook retries and entry-tier API as the least-contested area [DIGEST §15 item 8], and records concrete weaknesses: Interakt auto-disables webhooks after 5 failures in 10 minutes with no retries [DIGEST §3][CONFIRMED], Zoko webhooks are unsigned [DIGEST §10][CONFIRMED], Bik uses Basic auth [DIGEST §8][CONFIRMED].
3. **Support quality as a product feature.** Support quality and billing opacity are the top complaints across the category [DIGEST §15 item 2][INFERRED]. We will publish a support SLA per plan (owned by doc 13; see §7.6) and treat response time as a tracked product metric.
4. **Prebuilt Indian D2C playbooks that are ready in minutes.** Abandoned cart 1/2/3 (default first delay 30 minutes), COD confirmation, COD-to-prepaid nudge, welcome, browse abandonment and order/shipping status, running on WhatsApp and Email in one journey canvas (doc 00 §4).

What we cannot copy: GoKwik's cross-merchant shopper network and RTO scoring [DIGEST §1][CONFIRMED]. Our substitute is a per-store "COD history" signal built from the merchant's own order history (§9). It is weaker than a network score and we will say so honestly in sales material.

The target customer is an Indian Shopify D2C brand with annual GMV between ₹50 lakh and ₹50 crore, split into three tiers (§3). The north-star metric is **monthly attributed revenue from automated journeys per active workspace** (§12).

---

## 2. Market context

### 2.1 Category definition

The category combines four jobs that used to be separate tools:

| Job | Typical tools today | Where PLATFORM sits in P1 |
|---|---|---|
| WhatsApp business messaging (templates, broadcasts) | AiSensy, Interakt, Wati, Gallabox, DoubleTick, Zoko | In scope (P1) |
| Lifecycle / flow automation for e-commerce | Klaviyo, Omnisend, KwikEngage, Retner, BiteSpeed, Bik, Spur | In scope (P1), WhatsApp + Email |
| COD / RTO reduction | KwikEngage (with network data), Retner, QuickReply, Interakt Premier | In scope (P1) with own-store signals only |
| Conversational support (shared inbox, AI agents) | LimeChat, Wati, DoubleTick, Bik, Gallabox, Retner | **Not** in P1. Shared inbox, AI support bot, inbox copilot are P2 (doc 00 §4) |

### 2.2 Cross-market patterns that shape our strategy

All items below are from [DIGEST §15]; tags as recorded there.

| # | Pattern (digest) | What it means for us |
|---|---|---|
| P-1 | Most gate API, webhooks, branching and RBAC behind higher plans; exceptions are Bik's API in docs and Zoko (not gated) | Ungated entry tier is a real but not unique wedge. Zoko already does it [DIGEST §10][CONFIRMED]. We must pair it with reliability, not just availability. |
| P-2 | Top complaints are support quality and billing opacity | Publish SLA; publish prices; show per-message cost lines in the product (`message_charges`). |
| P-3 | Webhook reliability is weak (Interakt auto-disable/no retry; Zoko unsigned; Bik Basic auth) | Signed webhooks with retries, DLQ and replay are a credible, demonstrable difference. |
| P-4 | AI credit pricing unclear (Wati, AiSensy); Retner's ₹5/resolved chat is plain | AI is P2 for us. When it ships, price it per outcome, in plain INR. |
| P-5 | MCP/Claude connector is now baseline (Retner, Wati, AiSensy, Bik, Gallabox, DoubleTick, Spur) | Our MCP server is P2 per doc 00. This is a parity gap at launch; see §15. |
| P-6 | Unified Email+SMS+RCS+WhatsApp in one journey builder: only Kwik, Retner, BiteSpeed | We will have WhatsApp + Email in one canvas in P1; SMS P2; RCS P3. We are not "most channels". |
| P-7 | Gap: nobody seen at $30–60/mo with 6–7 channels | We will not fill this gap in P1 (two channels). Our price point sits in that band, but our claim is depth and reliability, not breadth. |
| P-8 | Highest competition: COD flows, cart recovery, journey builder. Lowest: webhook retries, entry-tier API | Playbooks are table stakes; developer reliability is the open lane. |
| P-9 | Most hide pricing; public pricing + self-serve trial is a differentiator | Public INR pricing page and self-serve trial in P1. |

### 2.3 Entry-price landscape

From [DIGEST §16] (approx USD at ₹85 = $1, as reported):

| Vendor | Entry paid plan (approx USD/mo) | Source note |
|---|---|---|
| AiSensy | ~17.6 (₹1,500 "from") | [DIGEST §5][CONFIRMED], older table |
| Spur | 31.2 (yearly billing) | [DIGEST §12][CONFIRMED] |
| Gallabox | ~35.3 | [DIGEST §9][CONFIRMED], quarterly |
| Retner | ~41.2 | [DIGEST §2][CONFIRMED], quarterly + GST |
| KwikEngage | 42 (Shopify app, India) | [DIGEST §1][CONFIRMED] |
| Zoko | 49.99 | [DIGEST §10][CONFIRMED] |
| Interakt | 55 | [DIGEST §3][CONFIRMED] |
| Wati | 64 | [DIGEST §4][CONFIRMED], conflicting sources |
| DoubleTick | 170 | [DIGEST §11][CONFIRMED], conflicting with ~₹4,200 compare page |
| Bik | 350 | [DIGEST §8][CONFIRMED] |
| BiteSpeed, LimeChat, QuickReply | not published as entry figure in §16 | [DIGEST §16] |
| **PLATFORM Starter** | **~29.4 (₹2,499) — HYPOTHESIS** | doc 00 §5 |

Our Starter HYPOTHESIS sits below KwikEngage, Retner, Zoko and Interakt and above AiSensy and Spur's yearly-billed USD. Price is therefore not our main weapon; it should be "fair and visible", not "cheapest".

---

## 3. Ideal customer profile (ICP)

### 3.1 Firmographic definition

| Attribute | ICP definition |
|---|---|
| Geography | India-registered business selling mainly to Indian consumers |
| Platform | Shopify (P1). WooCommerce is P2 (doc 00 §4) |
| Business model | D2C brand (own brand, own store), not a marketplace-only seller |
| Annual GMV | ₹50 lakh to ₹50 crore (three tiers below) |
| Payment mix | Meaningful COD share (we will qualify "meaningful" as ≥20% of orders — ESTIMATE threshold for sales qualification, to be tuned in beta) |
| Categories | Fashion, beauty/personal care, home, food & beverage, health & wellness, accessories, stationery/gifting (ESTIMATE list; validate with beta cohort) |
| Channels in use | Already sends or wants to send WhatsApp; usually has Meta ads running |
| Team | Founder-led or small growth team; often uses an agency for performance marketing |

**Who is not our ICP in P1:** marketplace-only sellers; brands needing a shared support inbox as the primary job (P2); brands that require SMS today (P2); brands that need RCS, Instagram DM, voice, web push (P3); enterprises demanding a 24×7 Sev1 SLA before we have the roster for it (doc 00 §6.3).

### 3.2 GMV tiers

GMV-to-order conversions below use an assumed average order value (AOV) of ₹1,000 (ESTIMATE; Indian D2C AOV varies widely by category).

| Tier | Annual GMV | Approx orders/month at ₹1,000 AOV (ESTIMATE) | Typical team | Primary pain | Likely plan (HYPOTHESIS) |
|---|---|---|---|---|---|
| T1 "Early" | ₹50 L – ₹3 Cr | ~400 – 2,500 | Founder + 1 marketer, maybe freelancer | COD cancellations and RTO eating margin; no time to build flows | Starter |
| T2 "Scaling" | ₹3 Cr – ₹15 Cr | ~2,500 – 12,500 | Growth lead + 2–4 people, agency for ads | Recovering carts at scale, campaign calendar, proving ROI of WhatsApp spend | Growth |
| T3 "Established" | ₹15 Cr – ₹50 Cr | ~12,500 – 42,000 | Growth/CRM team of 5+, in-house dev or dev agency | Reliability, data flowing into their own stack (API/webhooks), role control, auditability | Scale / Enterprise |

### 3.3 Qualification signals (for sales and self-serve scoring)

| Signal | How we detect it | Weight (ESTIMATE) |
|---|---|---|
| Shopify store with ≥300 orders/month | Shopify connect (order count from sync) | High |
| COD share ≥20% | Order payment gateway field from sync | High |
| Has a WhatsApp Business number or is ready to register one | Onboarding question + Embedded Signup start | High |
| Has a domain they can verify for email | DNS check during onboarding | Medium |
| Uses an agency | Onboarding question; partner referral code | Medium (channel signal) |
| Has developers or a data warehouse | Onboarding question; API key created in trial | Medium (T3 signal) |
| Currently on a competitor | Onboarding question ("What are you using today?") | Medium (migration support needed) |

---

## 4. Personas

Each persona maps to one or more roles in doc 02 (owner, admin, marketer, support agent, analyst, developer, billing).

### 4.1 Persona A — "Ritika", Founder of a T1 beauty brand (maps to: owner)

| Field | Detail |
|---|---|
| Context | Runs a ₹1.5 Cr/yr skincare brand on Shopify. ~40% orders COD. Does ads herself with a freelancer. |
| Goals | Cut COD cancellations and RTO; recover abandoned carts; spend less than an hour a week on "tools". |
| Frustrations | Tools that need a demo call to see prices; surprise charges on wallet; support replies that take days. |
| What she needs from PLATFORM | Connect store, connect WhatsApp, switch on cart + COD playbooks in one sitting; see "₹ recovered this week" on the home screen. |
| Success in 30 days | COD confirmation and cart 1/2/3 live; can see attributed revenue; knows what she paid Meta and what she paid us. |
| Decision criteria | Price visible before signup; trial without card; Hindi/Hinglish-friendly copy in templates (copy only; UI localisation via next-intl is a later decision). |

### 4.2 Persona B — "Arjun", Growth Lead at a T2 fashion brand (maps to: admin, marketer)

| Field | Detail |
|---|---|
| Context | ₹8 Cr/yr. Team of 3. Runs weekly drops and sale campaigns. Uses an agency for Meta ads. |
| Goals | Segment by RFM and send drop campaigns; run browse and cart journeys with WhatsApp first and email fallback; prove channel ROI to the founder. |
| Frustrations | Reports limited to short windows; one-flow-per-event limits; flows that silently stop. |
| Needs | Visual journey builder with branching on every plan; RFM segments; campaign and journey attribution with a clear window; per-message cost visibility. |
| Success in 30 days | Two broadcast campaigns sent to RFM segments; cart and browse journeys live; weekly report exported. |

### 4.3 Persona C — "Neha", CX / Ops Manager at a T2–T3 brand (maps to: support agent)

| Field | Detail |
|---|---|
| Context | Handles order issues, COD confirmations and address problems. Uses a separate helpdesk today. |
| Goals | Know which COD orders are confirmed, cancelled or unconfirmed before dispatch; handle "change address" requests fast. |
| Needs in P1 | A COD status view (filterable list of orders by confirmation state), contact timeline (read-only including inbound button replies), ability to resend a COD confirmation, ability to mark a contact as opted-out on request. |
| Not in P1 | Shared inbox to reply to customers (P2). We must be clear about this during sales. |

### 4.4 Persona D — "Vikram", Developer at a T3 brand or dev agency (maps to: developer)

| Field | Detail |
|---|---|
| Context | Maintains the brand's custom backend, warehouse and BI. |
| Goals | Push events and contacts in, pull message and conversion data out, receive reliable webhooks for delivery and replies. |
| Frustrations | Undocumented APIs; Basic auth; webhooks that disable themselves; no replay. |
| Needs | Scoped API keys (only hash + prefix stored), HMAC-signed webhooks, retries with exponential backoff, DLQ, replay, delivery logs; clear rate limits per plan. |
| Success | Webhook endpoint registered and verified in under 15 minutes (ESTIMATE target); zero silent data loss. |

### 4.5 Persona E — "Pooja", Finance / Accounts (maps to: billing)

| Field | Detail |
|---|---|
| Context | Pays SaaS invoices, needs GST invoices [EXT-VERIFY: GST invoice requirements], reconciles wallet top-ups. |
| Needs | Plan, invoices, wallet ledger with per-message charge lines (`message_charges`, `wallet_ledger`), no access to customer data. |

### 4.6 Persona F — "Sameer", Analyst (maps to: analyst)

Read-only access to dashboards, segments, campaign and journey reports, export of aggregates. No sending, no settings.

### 4.7 Persona G — "Karan", Agency Partner (not a workspace role in P1)

| Field | Detail |
|---|---|
| Context | Runs performance marketing for 10–40 D2C brands. |
| Goals | Add retention as a service line; earn rev-share; manage several client workspaces. |
| P1 reality | Agency workspaces (multi-client management) are **P2** (doc 00 §4). In P1 an agency person is invited into each client workspace as admin or marketer, and attribution of the account to the agency is tracked by partner code (§11.3). |

### 4.8 Persona H — Platform Super-Admin (internal; maps to: platform super-admin via `admin_users`)

Our own support/ops staff. Needs: look up workspace, view health (store sync, WABA status, webhook DLQ size), impersonate with consent and audit, extend trials, manage `feature_flags`. Every action written to `audit_logs`.

---

## 5. Jobs-to-be-done (JTBD)

Format: *When [situation], I want to [motivation], so I can [outcome].* Each job is linked to P1 features (doc 03 numbering) and to the persona.

| ID | Job statement | Persona | P1 feature(s) | Phase |
|---|---|---|---|---|
| JTBD-01 | When a COD order comes in, I want the customer to confirm it on WhatsApp before I ship, so I can avoid paying for returns of fake or impulsive orders. | Ritika, Neha | F-11B COD confirmation | P1 |
| JTBD-02 | When a customer places a COD order, I want to offer a simple way to pay online (optionally with a small discount I choose), so I can reduce COD share and RTO risk. | Ritika, Arjun | F-11C COD-to-prepaid | P1 |
| JTBD-03 | When a shopper leaves at checkout, I want a timed sequence of reminders on WhatsApp and Email, so I can recover revenue without spamming. | Ritika, Arjun | F-11A Cart 1/2/3 | P1 |
| JTBD-04 | When a known shopper views products but does not add to cart, I want a gentle nudge, so I can bring them back while intent is fresh. | Arjun | F-11E Browse abandonment | P1 |
| JTBD-05 | When a new subscriber or first-time customer joins, I want a welcome sequence, so I can set expectations and drive a second visit. | Arjun | F-11D Welcome | P1 |
| JTBD-06 | When an order is shipped or its status changes, I want customers to be told automatically, so I can cut "where is my order" queries. | Neha | F-11F Order/shipping status | P1 |
| JTBD-07 | When I launch a drop or sale, I want to send a WhatsApp/Email campaign to the right segment, so I can drive spikes in revenue. | Arjun | F-08 Segments, F-09 Campaigns | P1 |
| JTBD-08 | When I review the month, I want to see revenue attributed to each campaign and journey, and what I spent, so I can justify the channel. | Ritika, Arjun, Sameer | F-12 Attribution | P1 |
| JTBD-09 | When our systems need engagement data, I want a stable API and reliable webhooks, so I can sync without building retries myself. | Vikram | F-13 API, F-14 Webhooks | P1 |
| JTBD-10 | When a customer asks us to stop or delete their data, I want to honour it quickly and prove it, so I can stay compliant. | Neha, owner | F-04 Contacts/consent/erasure | P1 |
| JTBD-11 | When I add a teammate or agency, I want to give only the access they need, so I can protect customer data and spend. | Ritika | F-01 RBAC | P1 |
| JTBD-12 | When I evaluate tools, I want to see the price and try it without a sales call, so I can decide quickly. | Ritika | F-02 Onboarding/trial, F-15 Billing/pricing | P1 |
| JTBD-13 | When something breaks, I want a fast, competent human reply, so I don't lose a sale day. | All | Support SLA (doc 13), F-16 Admin console | P1 |
| JTBD-14 | When customers reply in chat, I want my team to answer from one shared inbox | Neha | Shared inbox | **P2** |
| JTBD-15 | When I write templates, I want AI help with copy | Arjun | AI copy/template assistant | **P2** |
| JTBD-16 | When my AI assistant (Claude/ChatGPT) works on my marketing, I want it to read and act on PLATFORM safely | Arjun, Vikram | MCP server | **P2** |

### 5.1 Job importance vs. satisfaction (opportunity scoring)

Scores are ESTIMATES from the prior research synthesis, to be replaced with survey data from the beta cohort (target n ≥ 30 merchants). Opportunity = Importance + max(Importance − Satisfaction, 0), on 1–10 scales (Ulwick-style).

| Job | Importance (ESTIMATE) | Current satisfaction with market tools (ESTIMATE) | Opportunity | Read |
|---|---|---|---|---|
| JTBD-01 COD confirm | 9 | 6 | 12 | Contested; table stakes |
| JTBD-02 COD-to-prepaid | 8 | 5 | 11 | Contested; quality of payment link flow matters |
| JTBD-03 Cart recovery | 9 | 7 | 11 | Most contested |
| JTBD-09 API/webhooks | 7 (T3) / 3 (T1) | 3 | 11 (T3) | Under-served for T3 |
| JTBD-12 Self-serve eval | 8 | 4 | 12 | Under-served; most hide pricing |
| JTBD-13 Support | 9 | 4 | 14 | Most under-served |
| JTBD-08 Attribution | 8 | 5 | 11 | Medium |

---

## 6. Competitive positioning

### 6.1 Positioning statement

> For Indian Shopify D2C brands doing ₹50 lakh to ₹50 crore a year, PLATFORM is the WhatsApp + Email automation platform that you can price, try and trust without a sales call: prebuilt COD and cart playbooks go live the same day, every plan includes API, webhooks and team roles, and you pay Meta directly with nothing added by us. Unlike tools that hide prices, gate developer features or let webhooks fail silently, PLATFORM publishes its prices, its support response times and its delivery guarantees.

Claims in this statement that must be validated before external use:
- "go live the same day" → must be phrased as M1 "armed" (journey active, awaiting template approval) vs. M2 "first message delivered", because Meta template approval is outside our control [DIGEST §17]. We will not publish "live in 30 minutes" until beta data supports it (onboarding p50 ≈ 26 min is an ESTIMATE from the prior session [DIGEST §17]).
- "you pay Meta directly, we add nothing" → correct only while `whatsapp_billing_mode = merchant_direct_meta` (doc 00 §3). Do NOT say "0% markup on Meta rates".

### 6.2 Competitor-by-competitor positioning table

| Competitor | What they are strong at (digest) | Where they are exposed (digest) | Our positioning line against them | Evidence |
|---|---|---|---|---|
| **GoKwik KwikEngage** | Broad channel claim (WA, Email, SMS, IG, FB, RCS); prebuilt flows incl. welcome, cart 1/2/3, browse, COD confirm, prepaid nudge; cart delay 30 min; RTO flows; network shopper data + RTO scoring; ~60 integration tiles; Shopify 4.8 (308) mostly support praise; PCI DSS, ISO 27001 | Channel support conflicts (UK FAQ says only WhatsApp fully supported); per-message rates not public; /pricing covers only checkout; docs robots-blocked; playbooks behind lead form; sales via demo | "Same core playbooks, fully self-serve, with public prices and open developer docs." We do not claim network-level RTO intelligence. | [DIGEST §1][CONFIRMED]; G2 3.7 (10) [DIGEST §1][CONFIRMED] |
| **Retner** | Same D2C focus (cart, COD confirm, COD-to-prepaid, repeat purchase); 7 channels incl. AI voice; public INR pricing (₹3,500 / ₹5,000 / ₹10,000 per mo, quarterly + GST); 14-day trial; India integrations list; MCP with dry-run and inactive-by-default assistants; partner program 15/20/30% | No SLA or separate DPA in terms; no sub-processor list; public API docs/auth/limits not found; dashboard figures labelled sample data; G2 0 reviews while showing badges; trial length conflict (14 vs 30); wallet charged during trial | "Published SLA, DPA and sub-processor list; documented API and reliable webhooks; trial without wallet charges for platform fees." | [DIGEST §2][CONFIRMED]; ROI claims [DIGEST §2][VENDOR-CLAIM] |
| **Interakt** | WhatsApp-first, broad verticals; Shopify catalog sync; shared inbox; IG DM; CRM; Haptik-powered AI agents; 14-day trial no card; published per-message rates | Webhooks: auto-disable after 5 failures in 10 min, no retries; webhook node only Advanced/Enterprise; public API from Growth; reports limited to 31 days; one ongoing campaign per Shopify event; abandoned checkout fires after 15 min; complaints: slow support, integration reliability, billing complexity; "Lorem ipsum" FAQ on pricing page; COD double-confirm gated to Shopify-billed Premier plan | "Webhooks that retry and never silently switch off; branching and webhooks on every plan; multiple journeys per event; reports beyond 31 days." | [DIGEST §3][CONFIRMED]; reviews [DIGEST §3][CONFIRMED] |
| **Wati** | Multi-channel conversational (WA, IG, Messenger, TikTok, web chat, calling); API V3; MCP connection | Pricing conflicts across sources ($64/$135/$315); trial 7 vs 14 days; webhook availability conflict; COD-to-prepaid partial; RCS/SMS only as fallback; AI credit cost unclear | "D2C-first playbooks (COD, cart) with one clear price list; webhooks on every plan." | [DIGEST §4][CONFIRMED] |
| **AiSensy** | Low entry price (₹1,500 from); Free Forever plan; Click-to-WhatsApp and Google Ads; published Meta rates; MCP server; 14-day trial; large scale claim | API thin; rate sheet is an empty Google Sheet; AI Agent price conflict; email/SMS/RCS/IG/push/voice not stated | "When you outgrow broadcast-only, PLATFORM adds Shopify-native journeys, email and a real API." Do not compete on lowest price. | [DIGEST §5][CONFIRMED]; scale claim [DIGEST §5][VENDOR-CLAIM] |
| **BiteSpeed** | E-commerce AI agents; 7 channels incl. AI voice; Shopify 4.6 (408); COD confirmation via voice agent | No public pricing (Request Demo); 1-year lock-in, 90-day renewal notice; help centre unreachable; complaints about post-onboarding support, billing, AI call numbers flagged as spam; COD-to-prepaid not described | "Monthly plans, no lock-in, prices on the website." | [DIGEST §6][CONFIRMED]; pricing [DIGEST §6][THIRD-PARTY]; ROI [DIGEST §6][VENDOR-CLAIM] |
| **LimeChat** | Enterprise AI agents across BFSI, D2C, auto; strong India integrations (Razorpay, Cashfree, GoKwik, PayU, Delhivery, ClickPost, Shiprocket, MoEngage, WooCommerce); 42–44 case studies | India pricing not public; no public API docs; email/SMS add-on only; "no trial" (third-party only) | "Self-serve for brands that are not yet enterprise; email included." We do not compete with their AI agent depth in P1. | [DIGEST §7][CONFIRMED]; trial [DIGEST §7][THIRD-PARTY] |
| **Bik** | Help centre with 108 journey articles; 11 RFM segments; API docs incl. webhooks; MCP with 39 read-only tools; voice agent | Entry price $350/mo; RBAC only on Scale+; min wallet recharge ₹10,000; Basic auth on API; trial conflicting | "RBAC and API on every plan, ₹1,000 minimum wallet top-up (HYPOTHESIS), scoped API keys instead of Basic auth." | [DIGEST §8][CONFIRMED]; "100+ agents" [DIGEST §8][VENDOR-CLAIM]; rating [DIGEST §8][THIRD-PARTY] |
| **Gallabox** | Public INR pricing (₹2,999 / ₹6,999 / ₹16,999 quarterly); AI agents; ~70 case studies; G2 4.6 (169); MCP server; compare/alternatives pages | 7-day trial; flow limits 5/20/100; broadcast limits conflict across sources; API docs JS-rendered; complaints: support inconsistency, thin reporting | "14-day trial; no hard caps on number of journeys at entry tier (volume-based plans); attribution reporting built in." | [DIGEST §9][CONFIRMED] |
| **Zoko** | Plans differ by volume, not features; API/RBAC not gated; Shopify 4.9 (~491) | WhatsApp only; premium flows $5.99/mo each, AI $24.99/mo + usage (add-on creep); webhooks unsigned; calling cost conflict; email-only support (via third-party review); 7-day trial | "Same 'no feature gates' principle, plus email channel, signed webhooks, prebuilt playbooks included (no per-flow add-ons), and chat support from Growth." | [DIGEST §10][CONFIRMED]; complaints [DIGEST §10][THIRD-PARTY] |
| **DoubleTick** | Team inbox + broadcasts; Bot Studio documented; MCP server; outbound webhooks; G2 4.6 (144) | WhatsApp only; $170/mo entry (conflict with ~₹4,200); solution pages gated behind work email; complaints support, price | "Commerce automation first, lower entry price, no gated content." We are weaker on inbox in P1. | [DIGEST §11][CONFIRMED]; Trustpilot [DIGEST §11][THIRD-PARTY] |
| **Spur** | Closest India D2C rival; USD tiers from $31.20 (yearly); INR list ₹3,499/₹12,999/₹39,999; 14-day trial; MCP server; strong content engine (~310 blog, 100 changelog, 58 agency pages) | (Digest records no specific weakness) | "Monthly INR from ₹2,499 (HYPOTHESIS) with developer-grade webhooks and published SLA." Expect Spur to match quickly; our moat must be reliability + support, not a feature list. | [DIGEST §12][CONFIRMED] |
| **QuickReply** | INR list ₹2,999/₹7,499/₹14,999; COD confirmation + COD-to-prepaid exist | Plan for COD flows unknown; no MCP; case-study figures contradict (600% vs 821%) | "COD playbooks included on every plan; honest, measured attribution numbers." | [DIGEST §13][CONFIRMED] |
| **Others** (Gupshup, WebEngage, MoEngage, CleverTap, Klaviyo, Omnisend, respond.io, Engati) | CleverTap Core from ₹2,000/mo, MAU-priced; Klaviyo and Omnisend have free plans | Klaviyo/Omnisend: no WhatsApp/COD seen | Against Klaviyo/Omnisend: "WhatsApp + COD native for India." Against enterprise CDPs: "built for ₹50L–₹50Cr brands, live in a day." | [DIGEST §14][CONFIRMED] (light research only) |

### 6.3 Positioning map

```mermaid
quadrantChart
    title Positioning (INFERRED from digest; not to scale)
    x-axis "Sales-led, hidden pricing" --> "Self-serve, public pricing"
    y-axis "Messaging-first" --> "Commerce automation + developer depth"
    quadrant-1 "Our target zone"
    quadrant-2 "Enterprise automation"
    quadrant-3 "Sales-led messaging"
    quadrant-4 "Self-serve messaging"
    "KwikEngage": [0.35, 0.75]
    "BiteSpeed": [0.15, 0.7]
    "LimeChat": [0.1, 0.6]
    "Bik": [0.45, 0.7]
    "Retner": [0.7, 0.65]
    "Spur": [0.8, 0.6]
    "Zoko": [0.75, 0.45]
    "Interakt": [0.7, 0.4]
    "AiSensy": [0.85, 0.2]
    "Gallabox": [0.75, 0.35]
    "DoubleTick": [0.3, 0.3]
    "PLATFORM (planned)": [0.85, 0.8]
```

Placement is our judgment [INFERRED] from the digest entries, not a measured score. It is for internal alignment only and must not be published.

### 6.4 Feature-parity snapshot (P1 plan vs. digest facts)

"Y" = digest records it; "–" = digest does not record it (not the same as "absent"); "Conflict" = digest records conflicting sources. PLATFORM column is planned scope with phase tag.

| Capability | KwikEngage | Retner | Interakt | Zoko | Bik | Gallabox | Spur | PLATFORM |
|---|---|---|---|---|---|---|---|---|
| Public pricing | Shopify app only | Y (INR) | Y | Y | Y | Y (INR) | Y | Planned P1 (INR) |
| Trial | 14 d | 14 d / 30 d conflict | 14 d no card | 7 d | Conflict | 7 d no card | 14 d | Planned P1: 14 d no card |
| Cart 1/2/3 prebuilt | Y (30 min) | Y | Abandoned checkout (15 min) | – (flows exist) | – (journey articles) | – | – | Planned P1 (30 min default) |
| COD confirmation | Y | Y | Premier plan only | – | – | – | – | Planned P1, all plans |
| COD-to-prepaid | Prepaid nudge | Y | – | – | – | – | – | Planned P1, all plans |
| Email in same journey builder | Y (claimed) | Y | – | WhatsApp only | – | – | – | Planned P1 |
| SMS | Y (claimed) | Y (DLT) | – | No | – | – | – | P2 |
| Public API on entry tier | – | Docs not found | From Growth | Not gated | Docs exist (Basic auth) | JS-rendered docs | – | Planned P1, all plans |
| Webhook retries / DLQ / replay | – | – | No retries, auto-disable | Unsigned | Present | – | – | Planned P1 |
| RBAC on entry tier | – | – | Team creation "coming soon" | Not gated | Scale+ only | – | – | Planned P1, all plans |
| MCP server | – | Y | – | – | Y | Y | Y | P2 (gap at launch) |
| Shared inbox | – | Full Suite | Y | – | Helpdesk users | – | – | P2 |
| Published SLA | – | No SLA in terms | – | – | – | – | – | Planned P1 (doc 13) |

Sources: [DIGEST §1, §2, §3, §8, §9, §10, §12, §15][CONFIRMED]; dashes reflect digest silence only.

---

## 7. Strategic wedge

The wedge is the narrow set of promises that gets a merchant to switch or to choose us first. Each wedge element has a "proof" (how a prospect can verify it in the trial) and a "risk" (what could make it hollow).

### 7.1 Wedge element W-1: Public INR pricing

| Aspect | Detail |
|---|---|
| Promise | Every plan price, volume limit and overage rule visible on a public page in INR, GST shown separately [EXT-VERIFY: GST display rules]. |
| Why it matters | Most competitors hide pricing [DIGEST §15 item 9]; billing opacity is a top complaint [DIGEST §15 item 2]. |
| Proof in trial | Pricing page = in-app plan page = invoice. In-app cost preview before every broadcast (estimated messages × planning rate, labelled "estimate; Meta bills you directly"). |
| Risk | Shopify App Store installs must use Shopify Billing in USD (doc 00 §3), so the "INR price" shown on our site will differ from what a Shopify-billed merchant sees. Mitigation: show both on the pricing page ("Pay on our site in INR, or via Shopify in USD"). See §15 C-3. |

### 7.2 W-2: 14-day self-serve trial, no card

| Aspect | Detail |
|---|---|
| Promise | Full product for 14 days, no card, no platform fee. Meta charges for WhatsApp conversations go directly from Meta to the merchant (merchant_direct_meta), so our trial does not need a wallet for WhatsApp. |
| Contrast | Retner charges the prepaid wallet even during trial [DIGEST §2][CONFIRMED]. |
| Risk | Abuse (spam broadcasts from throwaway trials). Mitigation: trial send caps (HYPOTHESIS: 1,000 marketing messages per trial workspace), WABA quality checks, and super-admin review queue for spikes (doc 02 FR-BILL, FR-ADM). |

### 7.3 W-3: Entry-tier API, webhooks and RBAC

| Aspect | Detail |
|---|---|
| Promise | All plans include public REST API, scoped API keys, outbound webhooks and all workspace roles. Plans differ only by volume: contacts, monthly transacting/messaged users (MTU), seats, API rate limits and webhook endpoints count (doc 00 §5). |
| Contrast | Interakt: API from Growth, webhook node Advanced+ [DIGEST §3]; Bik: RBAC Scale+ [DIGEST §8]. Zoko already ungated [DIGEST §10] — so this alone is not unique. |
| Risk | Starter merchants with heavy API use cost more to serve. Mitigation: per-plan rate limits (volume dimension), not feature gates. |

### 7.4 W-4: Reliable webhooks

| Aspect | Detail |
|---|---|
| Promise | HMAC-SHA256 signed payloads with timestamp; at-least-once delivery; exponential backoff retries over a published schedule (doc 06 owns exact schedule; planning default: up to 24 hours, ESTIMATE); dead-letter queue (`webhook_dead_letters`); one-click and API replay; delivery log (`webhook_deliveries`). Endpoints are never auto-disabled without email warning to the developer and owner. |
| Contrast | Interakt auto-disables after 5 failures in 10 min, no retries [DIGEST §3]; Zoko unsigned [DIGEST §10]. |
| Proof | Trial "Send test event" and "Simulate failure" buttons; DLQ visible in UI. |

### 7.5 W-5: Unified WhatsApp + Email journeys

| Aspect | Detail |
|---|---|
| Promise | One journey canvas where a step can be WhatsApp or Email, with fallback (e.g. "if WhatsApp not delivered in 2h or contact has no WA marketing consent, send Email"). SMS joins in P2. |
| Contrast | Only Kwik, Retner and BiteSpeed have unified multi-channel builders [DIGEST §15 item 6]. WhatsApp-only tools (Zoko, DoubleTick) cannot do this [DIGEST §10, §11]. |
| Risk | Email deliverability (domain setup friction). Mitigation: guided DNS setup and verification checks in onboarding. |

### 7.6 W-6: Support SLA as a feature

| Aspect | Detail |
|---|---|
| Promise | A published first-response SLA per plan. The single source of truth is doc 13. As recorded in doc 00 §6.3: Starter 1 business day first response (email); Growth 8 business hours (email + chat); Scale 4 business hours + named CSM; Enterprise 1h Sev1 24×7, which requires a ≥4-person on-call roster before we sell it. This doc does not set different numbers. |
| Product hooks | In-app "Help" shows the plan's SLA and live ticket status; SLA attainment is an internal KPI (§12.3); status page for uptime. |
| Risk | Promising and missing is worse than not promising. Enterprise 24×7 is not sellable until roster exists. |

### 7.7 W-7: COD and cart prebuilt playbooks

| Aspect | Detail |
|---|---|
| Promise | Six prebuilt journeys (doc 00 §4), installable in one click with sensible defaults: cart 1/2/3 (default delays 30 min / 24 h / 72 h — defaults, editable), COD confirmation (buttons: Confirm / Cancel / Change address; timeout marks order "unconfirmed"; optional auto-cancel OFF by default), COD-to-prepaid (payment link, optional merchant-set discount), welcome, browse abandonment, order/shipping status. |
| Contrast | Interakt gates COD double-confirm behind the Shopify-billed Premier plan [DIGEST §3]; Zoko sells premium flows as add-ons [DIGEST §10]. |
| Risk | Highest-competition area [DIGEST §15 item 8]. Prebuilt flows are necessary but not differentiating on their own. Differentiation comes from reliability, analytics and pricing. |

### 7.8 Wedge summary

```mermaid
flowchart LR
    A[Discover via Shopify App Store / agency / content] --> B[See public INR price]
    B --> C[Start 14-day trial, no card]
    C --> D[Connect Shopify + WhatsApp + Email]
    D --> E[Install COD + cart playbooks: M1 armed]
    E --> F[Template approved, first message delivered: M2]
    F --> G[Attributed revenue visible on home]
    G --> H{Day 10-14}
    H -->|Value seen| I[Convert to paid plan]
    H -->|Developer needs| J[API keys + webhooks tested]
    J --> I
    H -->|Stuck| K[Support within SLA, CSM nudge]
    K --> I
```

---

## 8. What we cannot copy

| Competitor asset | Why we cannot copy it | Evidence | Our response |
|---|---|---|---|
| GoKwik Network cross-merchant shopper data | It is built from checkout traffic across many merchants using GoKwik's checkout product. We do not run checkout and will not pool merchant data across tenants (tenant isolation, doc 00 §6.6; DPDP purpose limitation [EXT-VERIFY]). | [DIGEST §1][CONFIRMED] | Own-store COD history signal (§9). |
| GoKwik RTO scoring | Depends on the network data above plus logistics outcomes at scale. | [DIGEST §1][CONFIRMED] | Rule-based, explainable per-store score; no claim of predictive parity. |
| Integration breadth (~60 tiles at Kwik; long India list at Retner/LimeChat) | Years of partnership work. | [DIGEST §1, §2, §7][CONFIRMED] | P1: Shopify + Meta + email provider only; public API and webhooks so merchants/agencies can connect the rest. Integration roadmap driven by beta demand. |
| Case-study libraries (Gallabox ~70, LimeChat 42–44, DoubleTick 33) | Time and customers. | [DIGEST §7, §9, §11][CONFIRMED] | Design partner program (§11.4) with measured, honest results; no inflated ROI multiples. |
| Content engine (Spur ~310 blogs, 58 agency pages) | Time. | [DIGEST §12][CONFIRMED] | Focused content: COD/RTO playbooks for India, developer docs as marketing. |
| Voice AI / 7-channel breadth (Retner, BiteSpeed) | Out of our P1 scope by decision. | [DIGEST §2, §6][CONFIRMED] | Phase plan: SMS P2; RCS, IG DM, web push, voice P3 (doc 00 §4). |

### 8.1 Honest messaging rule

Sales and marketing material must never imply network-level fraud/RTO intelligence. Allowed phrasing: "COD signals from your own store's history". Disallowed: "AI RTO prediction", "network risk score", "shopper reputation".

---

## 9. Our substitute: own-store COD history signal

### 9.1 Concept

For each contact in a workspace, PLATFORM will compute a **COD history signal** from that store's own orders only. It answers one question for the merchant: "Based on what this customer has done in *my* store before, how careful should I be with this COD order?"

### 9.2 Inputs (all from the merchant's own Shopify data synced in P1)

| Input | Source table | Notes |
|---|---|---|
| Count of past COD orders | `orders` | Payment gateway/method identifies COD [EXT-VERIFY: how Shopify exposes COD gateway name; varies by merchant's COD app] |
| Count of past COD orders cancelled before fulfilment | `orders` | Shopify cancel reason/state |
| Count of past COD confirmations: confirmed / cancelled / unconfirmed | `journey_step_runs`, `inbound_messages` | Only after PLATFORM COD confirmation has run |
| Count of prepaid orders | `orders` | Positive signal |
| Count of fulfilled + delivered orders | `fulfillments` | Delivered status depends on carrier status reaching Shopify [EXT-VERIFY] |
| Returned-to-origin indications | `fulfillments` / order tags | **Weak in P1.** Shopify does not reliably carry RTO; true RTO needs logistics integrations (Shiprocket, ClickPost) which are not in P1. Merchant can map an order tag (e.g. "RTO") to RTO in settings. |
| Address/phone change requests | `inbound_messages` (Change address button) | Neutral-to-negative signal |
| Order value vs. contact's past average | `orders` | High-value first COD orders are a risk factor |

### 9.3 Output

- A band: `new` (no history), `low`, `medium`, `high` — plus the reasons ("2 of last 3 COD orders cancelled").
- Exposed as contact attributes usable in segments and journey conditions (e.g. "if COD band = high → send COD-to-prepaid nudge immediately and require confirmation").
- Never shared across workspaces. Never sold. Explainable rules, no black-box model in P1.

### 9.4 Phase placement

Doc 00 §4 does not list a COD risk score in any phase. What doc 00 P1 does include is segments, the consent ledger, Shopify order sync and COD journeys. Therefore:
- **P1 (in scope by composition):** the raw contact-level COD history *attributes* (counts above) as segment fields and journey condition fields. This is part of "segments (incl. RFM)" and "prebuilt journeys: COD confirmation" in doc 00 §4.
- **Banded score with reasons:** we propose it as P1-stretch, but because doc 00 does not list it we tag it **P2** and raise it in §15 C-4 for owner decision.

### 9.5 Limitations to state clearly

| Limitation | Effect |
|---|---|
| First-time buyers have no history | Most COD risk is on first orders; our signal is "new" for them. Network data (Kwik) helps here; we cannot. |
| RTO data quality | Without logistics integrations, RTO is inferred from tags/cancellations only. |
| Small stores | T1 stores have few repeat customers; signal is sparse. |

---

## 10. Pricing hypothesis

All prices are **HYPOTHESIS** (doc 00 §5). Billing mechanics (wallet, invoices, two billing channels) are owned by doc 13. The volume limits below are Product's proposal for doc 13 to validate; they are also HYPOTHESIS.

### 10.1 Plan table

| Dimension | Starter | Growth | Scale | Enterprise |
|---|---|---|---|---|
| Price (direct, INR/mo, excl. GST) | ₹2,499 HYPOTHESIS | ₹5,999 HYPOTHESIS | ₹14,999 HYPOTHESIS | Custom |
| Shopify Billing (USD/mo) | ~$29 HYPOTHESIS (₹85=$1) | ~$71 HYPOTHESIS | ~$176 HYPOTHESIS | Custom |
| Contacts stored | 10,000 HYPOTHESIS | 50,000 HYPOTHESIS | 2,00,000 HYPOTHESIS | Custom |
| Monthly messaged users (MTU) | 5,000 HYPOTHESIS | 25,000 HYPOTHESIS | 1,00,000 HYPOTHESIS | Custom |
| Seats | 3 HYPOTHESIS | 8 HYPOTHESIS | 20 HYPOTHESIS | Custom |
| API rate limit | 60 req/min HYPOTHESIS | 300 req/min HYPOTHESIS | 1,000 req/min HYPOTHESIS | Custom |
| Webhook endpoints | 2 HYPOTHESIS | 5 HYPOTHESIS | 20 HYPOTHESIS | Custom |
| All roles (RBAC) | Yes | Yes | Yes | Yes + SSO (later; [EXT-VERIFY] need) |
| API + webhooks + DLQ/replay | Yes | Yes | Yes | Yes |
| All 6 prebuilt playbooks + custom journeys | Yes | Yes | Yes | Yes |
| Journeys (active) | Unlimited (fair use) HYPOTHESIS | Unlimited | Unlimited | Unlimited |
| Email sends included | 20,000/mo HYPOTHESIS | 1,00,000/mo HYPOTHESIS | 5,00,000/mo HYPOTHESIS | Custom |
| Report history | 13 months | 13 months | 25 months | Custom |
| Support SLA | Per doc 13 | Per doc 13 | Per doc 13 + named CSM | Per doc 13 (needs roster) |
| Overage | Next plan prompt; soft cap 10% grace HYPOTHESIS | Same | Same | Contract |

Rules:
- Plans differ by **volume only**, never by locking API, webhooks, RBAC, branching or prebuilt playbooks (doc 00 §5).
- WhatsApp conversation charges: in P1 default `merchant_direct_meta` — Meta bills the merchant; we add nothing; we show estimated costs in-app using planning rates (marketing ₹0.8631/msg with sensitivity at ₹0.9926; utility ~₹0.145), all UNVERIFIED (doc 00 §5) and labelled "estimate".
- Wallet (₹1,000 minimum recharge HYPOTHESIS) applies only to channels we bill (doc 00 §5). In P1 that is email overage beyond included volume. See §15 C-2.
- Annual prepay discount: 15–20% HYPOTHESIS (Interakt 20% yearly [DIGEST §3]; Gallabox ~20% annual [DIGEST §9]).
- GST at applicable rate shown separately [EXT-VERIFY].

### 10.2 Why these levels (rationale)

| Plan | Anchor in market (digest) | Rationale |
|---|---|---|
| Starter ₹2,499 | Retner ₹3,500 [§2]; Gallabox ₹2,999 [§9]; QuickReply ₹2,999 [§13]; Spur ₹3,499 INR monthly [§12]; Kwik $42 [§1] | Slightly under the India D2C cluster so T1 founders try without a call. Includes COD flows others gate. |
| Growth ₹5,999 | Retner ₹5,000–10,000 [§2]; Gallabox ₹6,999 [§9]; QuickReply ₹7,499 [§13] | Mid-cluster; for T2 brands with 25k MTU. |
| Scale ₹14,999 | QuickReply ₹14,999 [§13]; Gallabox ₹16,999 [§9]; Spur ₹12,999 [§12] | Matches the cluster; adds named CSM per SLA. |
| Enterprise | Bik $350–499 [§8]; DoubleTick $170–308 [§11] | Only after 24×7 roster exists (doc 00 §6.3). |

### 10.3 Sensitivity questions to test in beta (Van Westendorp + conjoint-lite)

| Q | Test |
|---|---|
| Is ₹2,499 "too cheap to trust" for T2? | Van Westendorp with 30+ beta merchants |
| Contacts vs. MTU — which limit do merchants understand? | A/B pricing page copy (A/B tests as a product feature are P2; marketing-site test is fine) |
| Does "no feature gates" convert better than "Pro features" ladders? | Funnel conversion by cohort |
| What fraction of revenue comes via Shopify Billing vs direct? | Track billing channel in `subscriptions` |

### 10.4 Unit-economics notes (from digest §17)

- Meta cost is 75–93% of a customer's total bill in the prior model [DIGEST §17] — under `merchant_direct_meta` this money never passes through us, which improves our margin optics but removes wallet float.
- A 2% gateway fee on wallet top-ups (unverified) cut Scale contribution from ~56% to ~31% in the prior model [DIGEST §17]; that model assumed WhatsApp spend through the wallet. Under `merchant_direct_meta` this risk is much smaller in P1.
- AI at ₹5/resolution showed −17% gross margin in a placeholder model [DIGEST §17]; AI is P2 and must be piloted before pricing.

---

## 11. Go-to-market (GTM)

### 11.1 Channel mix (ESTIMATE shares of new paid workspaces in first 12 months post-launch)

| Channel | Share (ESTIMATE) | Why | Key P1 dependency |
|---|---|---|---|
| Shopify App Store | 45% | Where Indian Shopify merchants look; competitors have strong reviews there (Zoko 4.9, Kwik 4.8, BiteSpeed 4.6, Interakt 4.3) [DIGEST §1, §3, §6, §10] | Shopify Billing (USD) channel; app review compliance [EXT-VERIFY: Shopify App Store requirements] |
| Agencies / partners | 30% | Agencies already serve our ICP; Retner runs 15/20/30% partner rev-share [DIGEST §2]; Spur has 58 agency pages [DIGEST §12] | Partner codes, rev-share tracking (manual in P1), multi-workspace access by invitation |
| Direct (website, content, SEO, comparison pages) | 20% | Public pricing + trial converts self-serve | Public INR pricing page, Razorpay direct billing |
| Outbound / founder-led sales | 5% | T3 brands, design partners | Demo workspace, security pack (DPA, sub-processor list) |

### 11.2 Shopify App Store plan

| Item | Plan |
|---|---|
| Listing | Category: Marketing / Customer engagement [EXT-VERIFY category names]. Screens: playbooks, journey canvas, attribution home. |
| Pricing on listing | USD plan equivalents via Shopify Billing API (doc 00 §3). Trial 14 days. |
| Reviews strategy | Ask for review after M2 + first attributed order, never before; in-app prompt max once per 30 days. |
| Install flow | OAuth install → workspace auto-created → onboarding wizard. |
| Compliance | Mandatory privacy webhooks (customer data request, customer redact, shop redact) [EXT-VERIFY] wired to `erasure_requests`. |
| Risk | Listing approval timeline unknown [EXT-VERIFY]; plan launch with direct channel ready in parallel. |

### 11.3 Agency and partner program

| Element | Proposal (HYPOTHESIS) |
|---|---|
| Tiers | Registered (1+ client), Silver (5+ active paying clients), Gold (15+) |
| Rev-share | 15% / 20% / 25% of subscription revenue for 12 months, paid quarterly (Retner reference: 15/20/30% [DIGEST §2]) |
| Attribution | Partner code entered at signup or applied by super-admin; stored on `workspaces` (see "New tables requested" §17) |
| Agency tooling | P1: agency staff invited into each client workspace via `invitations`; seat does not count against client's seat limit if flagged as partner seat (HYPOTHESIS; billing doc 13 to confirm). P2: agency workspaces (doc 00 §4). |
| Enablement | Partner playbook PDF, certification quiz, co-branded case studies, sandbox workspace |
| Payout mechanics | Manual in P1 (spreadsheet from `invoices`), automated later |

### 11.4 Design-partner beta

| Item | Plan |
|---|---|
| Size | 15–25 merchants across T1/T2/T3 (ESTIMATE) |
| Duration | 6–8 weeks before public launch |
| Give | Free plan during beta + 3 months 50% off (HYPOTHESIS) |
| Get | Weekly feedback, anonymised metrics for case studies, willingness-to-pay survey, permission to publish results |
| Exit criteria for public launch | M1 p50 ≤ 30 min, M2 p50 ≤ 24 h (ESTIMATE targets), zero cross-tenant incidents, webhook delivery success ≥ 99.5% after retries, at least 10 merchants with measured attributed revenue |

### 11.5 Messaging pillars

| Pillar | Headline (draft) | Proof point |
|---|---|---|
| Transparent | "See the price. Try it free. Pay Meta directly." | Public pricing page; cost preview; no "0% markup" claim |
| Ready | "COD and cart playbooks, switched on today." | M1 within one session |
| Reliable | "Webhooks that retry. Support that answers." | DLQ/replay demo; SLA table from doc 13 |
| Yours | "Your data, your store, your rules." | India data residency target (doc 02 NFR); DPA; sub-processor list; no cross-merchant pooling |

### 11.6 Launch sequencing

```mermaid
gantt
    title GTM sequencing (ESTIMATE; dates depend on doc 16 roadmap)
    dateFormat  X
    axisFormat  W%s
    section Build (doc 16)
    P1 build                 :a1, 0, 14
    section Beta
    Design partners onboard  :b1, 10, 6
    section Launch
    Direct site + pricing    :c1, 15, 1
    Shopify App Store submit :c2, 13, 3
    Partner program launch   :c3, 16, 2
```

Weeks are relative to P1 build start and are ESTIMATES (12–14 weeks with ~6 builders [DIGEST §17]).

---

## 12. North-star metric and KPIs

### 12.1 North-star metric

**Monthly attributed revenue from automated journeys per active workspace (INR).**

- *Attributed* = orders linked by last-click within the attribution window (doc 02 FR-ANL; default window HYPOTHESIS 3 days for WhatsApp click, 5 days for email click — doc 14 owns final).
- *Automated journeys* = prebuilt + custom journeys (not one-off broadcasts), because automation is the recurring value and the stickiest behaviour.
- *Active workspace* = paid or trial workspace with ≥1 message delivered in the month.

Why this metric: it captures merchant value (revenue), product depth (journeys running), and retention (it only grows if the merchant stays connected). Broadcast revenue is tracked separately as a supporting metric to avoid rewarding spammy behaviour.

Guardrails on the north star: opt-out rate, WABA quality rating, complaint rate. A rise in north star with a rise in opt-outs beyond threshold is not a win.

### 12.2 Metric tree

```mermaid
flowchart TD
    NS[North star: Monthly attributed journey revenue per active workspace]
    NS --> A[Active workspaces]
    NS --> B[Journeys live per workspace]
    NS --> C[Messages delivered per journey]
    NS --> D[Click-through rate]
    NS --> E[Click-to-order conversion]
    NS --> F[AOV of attributed orders]
    A --> A1[Trial starts]
    A --> A2[M1 armed rate]
    A --> A3[M2 delivered rate]
    A --> A4[Trial-to-paid conversion]
    A --> A5[Logo retention]
    C --> C1[Template approval rate]
    C --> C2[Delivery rate]
    C --> C3[Consent coverage]
```

### 12.3 KPI table

| KPI | Definition | Target (ESTIMATE, first 6 months post-launch) | Owner |
|---|---|---|---|
| Trial starts / week | New workspaces with Shopify connected | Set after beta | Growth |
| M1 armed rate | % of trial workspaces with ≥1 journey active within 24 h of signup | ≥ 60% | PM onboarding |
| Time to M1 (p50) | Signup → first journey active (awaiting template) | ≤ 30 min | PM onboarding |
| M2 delivered rate | % of trials with ≥1 message delivered within 72 h | ≥ 45% | PM onboarding |
| Time to M2 (p50) | Signup → first delivered message | ≤ 24 h | PM onboarding |
| Trial-to-paid | % of trials converting within 30 days | ≥ 20% | Growth |
| Logo churn (monthly) | Paid workspaces cancelling / paid at start | ≤ 3% | CS |
| Net revenue retention | 12-month cohort | ≥ 100% | CS |
| Journeys live per active workspace | Count of active journey versions | ≥ 3 median | PM automation |
| COD confirmation response rate | Confirm + Cancel + Change address replies / COD confirmations delivered | Baseline in beta | PM COD |
| COD-to-prepaid conversion | Prepaid payments / nudges delivered | Baseline in beta | PM COD |
| Cart recovery rate | Recovered checkouts / abandoned checkouts enrolled | Baseline in beta | PM automation |
| Webhook delivery success (after retries) | Delivered / attempted events | ≥ 99.9% | Eng |
| DLQ replay success | Replayed events delivered | ≥ 99% | Eng |
| Platform uptime | Monthly, app + API + ingress | 99.9% target (doc 02 NFR) | SRE |
| Support first-response SLA attainment | Tickets meeting doc 13 SLA / all tickets | ≥ 95% | Support |
| Opt-out rate per campaign | STOP + unsubscribes / delivered | ≤ 0.5% guardrail | PM messaging |
| Shopify App Store rating | Rolling | ≥ 4.7 | Growth |
| Gross margin (subscription) | After infra + email costs | ≥ 70% | Finance |

---

## 13. Naming

### 13.1 Naming criteria

| # | Criterion | Why |
|---|---|---|
| N-1 | Must **not** contain "Kwik", "GoKwik" or any competitor brand or obvious derivative (Retner, Interakt, Wati, AiSensy, BiteSpeed, LimeChat, Bik, Gallabox, Zoko, DoubleTick, Spur, QuickReply, Gupshup, WebEngage, MoEngage, CleverTap, Klaviyo, Omnisend, Engati, respond.io, Haptik, Zepic, Flexype, Yellow, Trengo, Superchat, Ycloud, Kapture, Shopflo, Fastrr) | Doc 00 §1; avoids confusion and legal risk |
| N-2 | Easy to say in English and Hindi; no awkward meaning in major Indian languages | Owner and ICP are Indian; founders say it on calls |
| N-3 | ≤ 3 syllables, ≤ 10 letters preferred | Memorable on WhatsApp and app listing |
| N-4 | Suggests messaging, nudging, return, or commerce — without being generic | Category cue |
| N-5 | .com or .in or .app domain obtainable at reasonable cost [EXT-VERIFY] | Brand + email deliverability |
| N-6 | Clear trademark path in India (classes 9, 35, 38, 42 likely) [EXT-VERIFY with IP India search and counsel] | Avoid forced rebrand |
| N-7 | Shopify App Store name not taken [EXT-VERIFY] | Listing |
| N-8 | Works as a sender/brand name in WhatsApp Business display context is irrelevant (merchant's name is shown), but works in email "via" lines and docs | Minor |
| N-9 | Not tied to WhatsApp or Meta trademarks (no "Whats", "WA", "Meta") [EXT-VERIFY Meta brand guidelines] | Meta brand rules |

### 13.2 Ten candidate names

**Every name below needs trademark, domain and App Store availability checks before use. None has been checked.**

| # | Name | Meaning / cue | Pros | Cons / risks |
|---|---|---|---|---|
| 1 | **Pukaar** | Hindi "call out" | Indian, warm, messaging cue | Spelling variants (Pukar); may exist as a brand |
| 2 | **Sandesa** | Sanskrit/Hindi "message" | Clear meaning, elegant | Common word; trademark crowding likely |
| 3 | **Nudgeloop** | Nudge + loop (journeys) | Describes product | Long; "nudge" names are crowded globally |
| 4 | **Dakbox** | "Dak" (post) + box | Indian + global readability | Could be read as "dark box" |
| 5 | **Relaywise** | Relay (messages/webhooks) + wise | Speaks to reliability wedge | Generic-sounding |
| 6 | **Tarang** | Hindi "wave" | Short, positive | Very common word/brand in India |
| 7 | **Chitthi** | Hindi "letter" | Friendly, memorable | Hard to spell for non-Hindi speakers |
| 8 | **Revisto** | Revisit + store | Cart/browse return cue | Sounds like a generic SaaS name |
| 9 | **Hookline** | Webhooks + hook + line (message) | Developer + marketing double meaning | Fishing connotation; may exist |
| 10 | **Saathi Cart** | "Companion" + cart | Approachable, commerce cue | Two words; "Saathi" heavily used |

### 13.3 Naming process (proposal)

1. Owner shortlists 3–4 names.
2. Counsel runs IP India public search + class analysis [EXT-VERIFY].
3. Check domain + social handles + Shopify App Store.
4. Quick preference test with 10 beta merchants (no leading).
5. Owner decides (doc 00 §8 open decision "Final product name").

---

## 14. Strategic risks

| ID | Risk | Likelihood (ESTIMATE) | Impact | Mitigation |
|---|---|---|---|---|
| SR-01 | Spur or another rival copies "no gates + public pricing" quickly | High | Medium | Compete on reliability, support, honest attribution — harder to copy than a pricing table |
| SR-02 | Meta template approval times make M2 slow and trials expire before value | Medium | High | Pre-approved-style template library (submitted at onboarding), Email fallback so M2 can happen via email; M1/M2 split |
| SR-03 | MCP parity gap at launch (P2) | High | Medium | Strong public API docs at launch; MCP early in P2; see §15 C-1 |
| SR-04 | Shopify Billing in USD conflicts with "public INR pricing" message | High | Medium | Dual display; see §15 C-3 |
| SR-05 | Transactional consent derivation rejected by counsel | Medium | High | Fallback: capture explicit WhatsApp utility opt-in at checkout via theme/app block [EXT-VERIFY]; COD confirmation may then fall to Email/manual |
| SR-06 | Meta INR billing deadline (31 Dec 2026) — unverified | Unknown | High | Owner to confirm with Meta urgently (doc 00 §6.7) |
| SR-07 | Support SLA promise outpaces team capacity | Medium | High | Sell Enterprise only after roster; publish SLA attainment |
| SR-08 | Browse abandonment requires storefront tracking that may need theme/app embed and consent banner | Medium | Medium | Spike S-3 (doc 03); ship as "beta" playbook if blocked |
| SR-09 | Legal entity question (owner's agency is a sole proprietorship) delays Meta Tech Provider / Shopify Partner / Razorpay onboarding | Medium | High | Decide entity before Meta verification (doc 00 §8) |
| SR-10 | WABA quality drops due to merchants' aggressive broadcasts → platform reputation | Medium | Medium | Frequency caps, opt-out guardrails, quality monitoring in admin console |

---

## 15. Challenges to doc 00

These are disagreements or gaps. We do **not** diverge in the plan; we follow doc 00 and ask the owner to decide.

| ID | Doc 00 reference | Challenge | Proposal | Status |
|---|---|---|---|---|
| C-1 | §4 places MCP server in P2 | Digest says MCP/Claude connector is now baseline across 7 competitors [DIGEST §15 item 5]. Launching without it is a visible parity gap, especially with T3 and agency buyers. | Keep P2 per doc 00, but schedule MCP as the first P2 item and make P1 API design MCP-ready (dry-run endpoints for sends returning audience size + cost, following Retner's pattern [DIGEST §2]). Owner may pull a read-only MCP into P1 if capacity allows. | OPEN — owner |
| C-2 | §5 "Wallet minimum recharge ₹1,000 (only for channels we bill)" + §3 default `merchant_direct_meta` | In P1 the only channel we might bill is email overage (SMS is P2; WhatsApp is billed by Meta directly). A wallet in P1 therefore carries little value and adds build + compliance cost [EXT-VERIFY: RBI prepaid instrument rules for stored value]. | Keep wallet in P1 as doc 00 says (P1 includes "billing (plans + wallet)"), but scope P1 wallet narrowly: email overage + future channels; no WhatsApp spend. Doc 13 to confirm. | OPEN — owner/doc 13 |
| C-3 | §3 two billing channels (`direct` INR, `shopify` USD) + §4 "public INR pricing page" | Merchants installing from Shopify will be billed in USD, so "INR pricing" is only literally true for direct billing. Risk of perceived bait-and-switch. | Pricing page shows INR (direct) and USD (Shopify) side by side, with a one-line explanation. Confirm with Shopify partner support whether INR display/charging is possible [EXT-VERIFY]. | OPEN — owner |
| C-4 | §4 does not list a COD risk score | The brief for this doc asks for a COD risk score from store history as our network-data substitute. Doc 00 has no phase for it. | P1: raw COD history attributes inside segments/journey conditions (fits doc 00 P1 scope). Banded score with reasons: P2 unless owner pulls into P1. | OPEN — owner |
| C-5 | §4 P1 "browse abandonment" | Shopify does not send a product-view webhook; browse tracking needs a storefront pixel/app embed [EXT-VERIFY: Shopify Web Pixels API] and a known identity. It may also need a consent banner [EXT-VERIFY: DPDP]. This is riskier than the other playbooks. | Keep P1 per doc 00; run spike S-3 in week 1–2; if blocked, launch as "beta" playbook with limited identity matching. | OPEN — eng spike |
| C-6 | §4 P1 "A/B tests" are P2 | Cart 1/2/3 delay defaults (30 min/24 h/72 h) and COD-to-prepaid discount are best tuned with experiments. | Keep A/B as P2; in P1 provide holdout group (% of enrollments not messaged) for attribution honesty only if doc 14 agrees — otherwise P2. Flag as open. | OPEN — doc 14 |
| C-7 | §6.3 support SLA | Growth "email + chat" requires a chat support tool and staffing during business hours from launch; Scale "named CSM" requires at least one CSM per ~30–50 Scale accounts (ESTIMATE). | No change to numbers. Doc 13/16 to confirm staffing plan. | OPEN — doc 13/16 |

---

## 16. Open questions

| ID | Question | Owner | Needed by |
|---|---|---|---|
| OQ-01 | Final product name (§13) | Owner | Before Shopify listing + Meta app review |
| OQ-02 | Legal entity contracting with Meta/Shopify/Razorpay | Owner | Before Meta business verification |
| OQ-03 | Is transactional consent derivable from order + checkout notice? | Counsel | Before beta |
| OQ-04 | Meta INR billing deadline 31 Dec 2026 — true? | Owner | Immediately (URGENT) |
| OQ-05 | Shopify Billing currency options for India | Owner via Shopify partner support | Before pricing page |
| OQ-06 | Partner rev-share percentages and payout mechanism | Owner + Finance | Before partner launch |
| OQ-07 | Default attribution windows | Doc 14 | Before analytics build |
| OQ-08 | Volume limits per plan (§10.1) | Doc 13 + beta data | Before public launch |
| OQ-09 | COD risk band in P1 or P2 (C-4) | Owner | Sprint planning |
| OQ-10 | Trial send cap value | Doc 13 + Trust & Safety | Before beta |

---

## 17. New tables requested

Product requests the following additions. Architecture/integrator will decide whether these are new tables or columns on existing canonical tables.

| Proposed name | Columns (proposal) | Reason |
|---|---|---|
| `partners` (global) | `id`, `name`, `code` (unique), `tier` (enum registered/silver/gold), `revshare_pct` numeric, `contact_email`, `status`, `created_at` | Agency/partner program attribution (§11.3) |
| Column on `workspaces` | `partner_id` (nullable FK to `partners`), `partner_attached_at`, `acquisition_channel` enum (`shopify_app_store`, `direct`, `partner`, `outbound`) | GTM attribution of accounts |
| `contact_cod_stats` (tenant) | `workspace_id` NOT NULL, `contact_id` (composite FK `(workspace_id, contact_id)`), `cod_orders_count`, `cod_cancelled_count`, `cod_confirmed_count`, `cod_unconfirmed_count`, `cod_cancel_replies_count`, `prepaid_orders_count`, `rto_tagged_count`, `address_change_requests_count`, `last_cod_order_at`, `risk_band` (nullable; P2), `risk_reasons` jsonb (nullable; P2), `computed_at` | Own-store COD history signal (§9); RLS + forced per doc 00 §6.6 |

---

## 18. Glossary

| Term | Meaning |
|---|---|
| M1 "armed" | Journey active, awaiting Meta template approval (doc 00 / [DIGEST §17]) |
| M2 "first message delivered" | First message from a PLATFORM journey or campaign reaches `delivered` status |
| MTU | Monthly messaged users: unique contacts sent ≥1 message in a billing month |
| COD | Cash on delivery |
| RTO | Return to origin (undelivered shipment returned to merchant) |
| WABA | WhatsApp Business Account |
| DLQ | Dead-letter queue (`webhook_dead_letters`) |
| T1/T2/T3 | ICP GMV tiers (§3.2) |
| Playbook | Prebuilt journey definition stored globally in `playbooks` and instantiated per workspace as a `journeys` row |
