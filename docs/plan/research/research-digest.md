# Research Digest — competitor facts (source of truth for all docs)

Compiled 15 Dec 2026 from the prior research session (7 deep-research agents + 6 live-crawl agents; ~843-row feature CSV). Raw transcript: `research/prior-chat-transcript.txt`. Many pages were stored copies from Oct–Dec 2026 and fetch tools return summaries, so figures are "as reported". Cite as `[DIGEST §x]` plus the tag.

Tags: [CONFIRMED] first-party page; [VENDOR-CLAIM] marketing/self-reported metric; [THIRD-PARTY] review site/competitor page; [INFERRED].

## §1 GoKwik KwikEngage (reference product)
- Origin: grew out of Tellephant/KwikChat acquired 2022–23. [CONFIRMED]
- Channels claimed: WhatsApp, Email, SMS, Instagram, Facebook, RCS; no web push seen. [CONFIRMED] UK FAQ says only WhatsApp fully supported, FB/IG on roadmap — conflicts with product page. [CONFIRMED-conflict]
- Pricing: Shopify app Growth (India) $42/mo, Pro (UK/EU/RoW) $325/mo, 14-day trial; channel charges on usage, per-message rates not public. UK page "Pro" £200/mo (cut from £400) incl. RFM, A/B testing, Smart Retry, dedicated CSM. /pricing page covers only Kwik Checkout. [CONFIRMED]
- Flows (from case studies): welcome, abandoned cart 1/2/3, browse abandonment, COD confirmation, prepaid nudge; cart-abandon delay shown as 30 min. RTO flows. [CONFIRMED]
- Dashboard (third-party guides): Template Builder with Meta approval; flow builder = order trigger → message block. [THIRD-PARTY]
- Unique moat: GoKwik Network cross-merchant shopper data + RTO scoring — not replicable. [CONFIRMED]
- ~60 integration tiles (Meta Ads/CAPI, Klaviyo, MoEngage, Shiprocket, Razorpay…), not clear which are Engage. [CONFIRMED]
- Reviews: Shopify App Store 4.8 (308), mostly support praise; G2 GoKwik 3.7 (10), no Engage mention. [CONFIRMED]
- Compliance badges: PCI DSS, ISO 27001. docs.gokwik.co robots-blocked; playbooks behind lead form. Hero counters/FAQ placeholders. Sales via demo.

## §2 Retner
- D2C Shopify/WooCommerce; focus cart recovery, COD confirmation, COD-to-prepaid, repeat purchase. [CONFIRMED]
- Channels: WhatsApp, RCS, DLT SMS, email, Instagram DM, web push, AI voice calls (7/7). [CONFIRMED]
- Pricing (INR, quarterly billing, +GST): WhatsApp ₹3,500/mo; WhatsApp+AI Calling ₹5,000/mo (recommended); Full Suite ₹10,000/mo (email, SMS, RCS, IG, push, shared inbox); Enterprise custom. Meta pass-through "0% markup". AI chatbot ₹5 (or $0.10) per resolved chat; Retner Pass ₹1,999/$29 per mo. 14-day trial (one compare page says 30 — conflict); no free plan; prepaid wallet charged even during trial. [CONFIRMED]
- Integrations: Shopify, WooCommerce, Magento, GoKwik, Shopflo, FlexyPe, Fastrr, Razorpay, Cashfree, Shiprocket, Clickpost, Judge.me, Loox, Flits, Google Sheets. [CONFIRMED]
- MCP connector: app.retner.ai/mcp, OAuth 2.1; sending tools have dry-run returning audience size + cost; new assistants created inactive. [CONFIRMED] — good pattern.
- 13 named segments; journey template names not published. Partner program 15/20/30% rev share. [CONFIRMED]
- AI support agent handles order tracking, exchanges, payment links with approval limits. [CONFIRMED]
- Weaknesses: no SLA or separate DPA in terms; no sub-processor list; Public API marked Y earlier but no docs/auth/limits found (row 130). Dashboard figures labelled sample data; ROI 8x–20X / 65X ROAS self-reported [VENDOR-CLAIM]; G2 0 reviews while showing badges. Compare pages carry "Ask AI" prompts biased to Retner. Tech: Next.js, GTM, Meta Pixel. ISO + SOC 2 badges.

## §3 Interakt
- WhatsApp-first, ~13 industry verticals. Shopify catalog sync, abandoned cart, shared inbox, IG DM automation, RCS fallback (Enterprise only), sales CRM. AI agents powered by Haptik. [CONFIRMED]
- Pricing USD/mo: Instagram Starter $12, Growth $55, Advanced $69, Enterprise custom; 8% off quarterly, 20% yearly. Sales CRM ₹2,499/mo (5 agents, +₹499/agent). AI Agents add-on $74.99 (another page: ₹2,499/mo for 100 AI messages then $0.011/msg). SOLO ₹1,694 or ₹4,999 per 28 days. MyCallGenie Pro $15/mo. INR: old Shopify page ₹799/1,999/2,799 (2023 metadata, stale); current articles Starter ₹3,499/quarter, Growth ₹2,799/mo, Advanced ₹3,799/mo. RCS credit packs ₹10k/₹50k/₹1L. Shopify-billed "Premier" plan gates popups and COD double-confirm. [CONFIRMED]
- Message rates India (Starter/Growth/Advanced): marketing ₹0.970/0.958/0.949; utility ₹0.160/0.150/0.140. [CONFIRMED]
- Trial 14 days, no card, all features; pre-Meta-verification limit 10 chats + 2 notifications/day. [CONFIRMED]
- Workflow builder 13 node types; webhook node only Advanced/Enterprise; message 1,024 chars, 3 buttons, 10 list items. Campaigns: One-time, Ongoing, API; reports limited to 31 days. [CONFIRMED]
- API: Basic auth; rate limit 300/min Growth, 600/min Advanced; webhooks 9 event types, HMAC-SHA256, 3-second response requirement, **auto-disable after 5 failures in 10 min, no retries**. Public API/analytics from Growth; branching flows + advanced webhooks Advanced only. Team creation "coming soon". [CONFIRMED]
- Shopify: 5 events; abandoned checkout fires after 15 min; one ongoing campaign per event. [CONFIRMED]
- Reviews: Shopify 4.3 (235), Capterra 4.2 (13); complaints slow support, integration reliability, billing complexity. "Lorem ipsum" FAQ left on pricing page; Elementor site. Scale claim 100,000+ [VENDOR-CLAIM].

## §4 Wati
- Sales/support/marketing messaging; channels WhatsApp, Instagram, Messenger, TikTok, web chat, calling. [CONFIRMED]
- Pricing $64/$135/$315 (conflicts across live page, G2, legacy article). Trial 7 vs 14 days (conflict). Webhooks "all plans" vs matrix says not on Growth (conflict); API V3. "Wati MCP connection". COD-to-prepaid partial; RCS/SMS only as fallback in Shopify automations. AI credit cost unclear. docs.wati.io ~440 URLs unread. [CONFIRMED]

## §5 AiSensy
- WhatsApp marketing for Indian brands; Click-to-WhatsApp ads, Google Ads. Free Forever plan; plans Basic ₹1,500, Pro ₹3,200, Premium ₹9,100, Unlimited ₹45,000 (older table). Published Meta rates: ₹1.09 marketing, ₹0.145 utility. 14-day trial. MCP server. API thin. AI Agent annual price conflict ($89.1 vs $92). Rate sheet = empty Google Sheet. Scale claim 2.5 lakh+ [VENDOR-CLAIM]. Email/SMS/RCS/IG/push/voice not stated. [CONFIRMED]

## §6 BiteSpeed
- E-commerce AI marketing agents; channels AI voice, WhatsApp, Email, SMS/RCS, Push, Instagram (7/7). No public pricing ("Request Demo"); third-party $250–500/mo + $100/mo AI add-ons (conflicting) [THIRD-PARTY]. Terms: 1-year lock-in, 90-day renewal notice [CONFIRMED]. Help center unreachable. Shopify 4.6 (408); complaints post-onboarding support, billing, AI call numbers flagged as spam. ROI 17x–25x [VENDOR-CLAIM]. COD confirmation via voice agent confirmed; COD-to-prepaid not described.

## §7 LimeChat
- Enterprise AI agents (BFSI, D2C, automotive); WhatsApp, chat, voice AI, Instagram. Growth + Support suites, AI agent tiers 2–4. UK pricing: Pro Support £499/mo + £0.10/automated ticket, Pro Marketing £249/mo, Business £600/mo; India pricing not public; no public API docs. Strong India integrations: Razorpay, Cashfree, GoKwik, PayU, Delhivery, ClickPost, Shiprocket, MoEngage, WooCommerce. 42–44 case studies. Email/SMS add-on only. "No trial" only third-party. [CONFIRMED unless noted]

## §8 Bik
- Pricing Growth $350/mo, Scale $499/mo, both up to 10,000 contacts; Growth 10 helpdesk users, 2,000 AI credits, 20 automations; Scale 25 users, 5,000 credits, 50 automations; RBAC only Scale+. Min wallet recharge ₹10,000. [CONFIRMED]
- Help center 108 journey articles, 11 RFM segments, 10 MB upload limit. Voice agent enabled by support only; 200-second calls, 5 concurrent, Hinglish. API docs (docs.bik.ai): messages, events, flows, customers, products, webhooks; Basic auth (row 517). MCP server for ChatGPT/Claude exposing 39 read-only tools. "100+ pre-built agents" [VENDOR-CLAIM]. Rating 4.8 (141) via Spur page [THIRD-PARTY]. Trial conflicting.

## §9 Gallabox
- Lead capture + AI agents; WhatsApp, Instagram, AI voice, web chat. Pricing INR quarterly: Basic ₹2,999/mo (3 users, 500 AI credits), Essential ₹6,999 (6 users, 2,000), Advanced ₹16,999 (10 users, 8,000), Enterprise; ~20% off annual. 7-day trial no card. AI agents on WA/IG from Essential; voice from Advanced; flows limit 5/20/100. Broadcast limits conflict: docs 10k/500k/1M contacts per month vs "no limit" vs Wati's 300k. MCP server mcp.gallabox.com. ~70 case studies. G2 4.6 (169); complaints support inconsistency, thin reporting. Meta marketing rate in docs ₹0.9926. Has /compare and /alternatives pages. API docs JS-rendered. [CONFIRMED]

## §10 Zoko
- Shopify brands, WhatsApp only. Pricing USD Starter $49.99, Plus $79.99, Elite $139.99 — **plans differ by volume, not features**. Premium flows $5.99/mo each; AI agents $24.99/mo + usage. 7-day trial. Free flows count conflicts: 19 / 11 / "64+" playbooks (~20 names recovered; 25 flow articles at zoko.io/learning-topic/flows). Calling "free" vs help articles with per-minute markup. Webhooks unsigned (row 640). API/RBAC not gated (row 647). Shopify 4.9 (~491). Complaints (via respond.io review [THIRD-PARTY]): add-on cost creep, few channels, email-only support.

## §11 DoubleTick
- Team inbox + broadcasts, WhatsApp only. Pricing USD Starter $170/mo, Pro with AI $308/mo, Enterprise; compare pages ~₹4,200/mo (10 agents) — conflict. Bot Studio node types + triggers fully documented. MCP server (Claude-compatible). Per-country rates in embedded Google Sheet (not retrieved). 33 case studies, 4 detailed; solution sections gated behind work email. G2 4.6 (144), Capterra 4.1 (9); complaints support, price. Trustpilot 2.0 (11) via competitor page [THIRD-PARTY]. Outbound webhooks present.

## §12 Spur
- Closest India D2C rival. USD tiers $31.20/$127.20/$399.20 per month billed yearly; INR monthly list ₹3,499/₹12,999/₹39,999; 14-day trial. MCP server. ~310 blog, 100 changelog, 58 agency pages. [CONFIRMED]

## §13 QuickReply
- INR monthly list ₹2,999/₹7,499/₹14,999; COD Confirmation + COD To Prepaid exist (plan unknown). No MCP. Case study contradiction 600% vs 821%. [CONFIRMED]

## §14 Others identified (light research only)
Gupshup, WebEngage, MoEngage, CleverTap (Core from ₹2,000/mo, MAU-priced), Klaviyo and Omnisend (free plans, no WhatsApp/COD seen), respond.io, Engati. Not researched: Zepic, Flexype, Yellow.ai, Haptik, Twilio Engage, Trengo, Superchat, Ycloud, Kapture.

## §15 Cross-market patterns
1. Most gate API, webhooks, branching and RBAC behind higher plans (exceptions: Bik's API in docs, Zoko not gated).
2. Top complaints: support quality and billing opacity.
3. Webhook reliability weak (Interakt auto-disable/no retry; Zoko unsigned; Bik Basic auth).
4. AI credit pricing unclear (Wati, AiSensy); Retner's ₹5/resolved chat is plain.
5. MCP/Claude connector is now baseline (Retner, Wati, AiSensy, Bik, Gallabox, DoubleTick, Spur).
6. Unified Email+SMS+RCS+WhatsApp in one journey builder: only Kwik, Retner, BiteSpeed.
7. Gap: nobody seen at $30–60/mo with 6–7 channels.
8. Highest competition: COD flows, cart recovery, journey builder. Lowest: webhook retries, entry-tier API.
9. Most hide pricing; public pricing + self-serve trial is a differentiator.

## §16 Entry paid plan (approx USD, ₹85=$1)
Spur 31.2 · Kwik 42 · Zoko 49.99 · Interakt 55 · Wati 64 · AiSensy ~17.6 (₹1,500 "from") · Gallabox ~35.3 · Retner ~41.2 · DoubleTick 170 · Bik 350 · BiteSpeed/LimeChat/QuickReply n/p.

## §17 Prior-session engineering findings to carry forward
- Original 001_init.sql gaps: RLS only on contacts; journey_versions and segment_members lacked workspace_id; single-column FKs allowed cross-tenant refs (messages.contact_id); audit_logs editable; consents lacked purpose/notice_version/actor; api_keys lacked scopes.
- Estimate: P1 ≈ 81 engineer-weeks (low confidence) → 12–14 wks with ~6 builders, 17 wks with 5, 20 with 4; solo founder + AI ≈ 36 wks cut-down P1, 45–60 wks full.
- Infra cost ESTIMATES: 1k merchants USD 820–1,870/mo; 10k USD 6,395–13,290; 100k USD 51,500–127,500 (needs re-architecture).
- Onboarding p50 ≈ 26 min; split "live in 30 min" into M1 armed (journey active, awaiting template approval) and M2 first message delivered.
- AI margin: mid-tier model at 40% resolution → gross margin −17% at ₹5/resolution (placeholder token prices) → pilot first.
- 2% gateway fee on wallet top-ups cuts Scale contribution ~56% → ~31%; Meta cost is 75–93% of customer bill.
