# Nudgely: what is left to build

Written on 2026-12-21, updated 2026-12-30. Every planned code step below is built. What is left is
real-account testing, the owner's account set-up and the open decisions (see the end of this file). Each step ships as its own commit, with tests, on the development branch.

## Where things stand

Built and tested, running on the sandbox WhatsApp number and the test store:

- Sign-up and login, workspaces, team and roles, audit log, notifications, search
- Contacts, consent, CSV import, erasure and data export, segments, RFM
- Templates (drafts and a pretend approval), campaigns, link clicks, attribution, replies inbox
- The journey engine and the playbooks: abandoned cart, COD confirmation, COD-to-prepaid, welcome,
  browse abandonment, order status, plus playbook updates
- The Shopify order and customer normaliser, the Shopify webhook endpoint, outbound webhooks
- The background worker, analytics and the health page
- Real WhatsApp on the Meta Cloud API (step 2), with Embedded Signup and the WhatsApp Business app
  on the same number (coexistence, A9)
- The Shopify app: OAuth install, webhook set-up, 12-month import, 15-minute check, COD order
  tags, mark-as-paid, and the storefront web pixel (steps 3 and 4)
- WhatsApp-style inbox with team replies; a library of 45 ready-made templates (Hindi and Hinglish
  included)
- AI assistant: auto-replies from a knowledge base, customer memory, order lookups, human handover
- Five more playbooks: review request, NPS, cross-sell, replenishment, win-back
- Campaign follow-ups (did not read, did not tap, did not buy) and a messaging-limit warning
- Blue tick guide (Settings → Channels) and a gap analysis: `docs/research/gap-analysis-2026-12.md`
- Razorpay payment links for COD-to-prepaid (step 5)
- Deploy kit (step 1): `docs/DEPLOY.md`, PM2 and Nginx files, backups with a restore check;
  error alerts, email verification gate and legal pages (part of step 12)
- Full audit of what is left: `docs/research/audit-2026-12-22.md`
- Competitor research and prioritised gap list (32 items): `docs/research/competitor-gaps-2026-12-22.md`

## Plan after the competitor research (24 December 2026)

Every gap from the audit (`docs/research/audit-2026-12-22.md`) and the competitor research
(`docs/research/competitor-gaps-2026-12-22.md`), in one order. Effort: S = up to a week,
M = 2–4 weeks, L = more than a month. Work that needs no outside account comes first in each phase,
so nothing waits on paperwork.

### Phase A: before the first paying brand (now to February 2027)

| #   | Gap                                                                                                                                                                                                            | Effort | Needs an account                       | Status  |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | -------------------------------------- | ------- |
| A1  | **Meta 2026 rules**: rupee-billing check per WhatsApp account (stops 1 Jan 2027), reply costs from status webhooks with 1,000 free service messages per number, contacts that arrive with a BSUID and no phone | S      | No                                     | ✅ Done |
| A2  | **Two-step sign-in** (authenticator app) for the platform console, offered to brand owners                                                                                                                     | S      | No                                     | ✅ Done |
| A3  | **Tap-to-choose messages and chatbot menu**: reply buttons, lists, link buttons in the inbox, AI replies and journeys                                                                                          | M      | No                                     | ✅ Done |
| A4  | **Photos, PDFs and voice notes in the inbox**, received and sent                                                                                                                                               | M      | No                                     | ✅ Done |
| A5  | **Opt-in tools**: wa.me link and QR code generator, website chat widget, pop-up                                                                                                                                | S–M    | No                                     | ✅ Done |
| A6  | **Onboarding wizard**: store → WhatsApp number → first playbook, with live Meta status                                                                                                                         | M      | No                                     | ✅ Done |
| A7  | **Marketing email** (build step 6)                                                                                                                                                                             | L      | Resend + domain                        | ✅ Done |
| A8  | **Billing and wallet** (build step 8), with Meta's fee, our fee and GST shown on separate lines                                                                                                                | L      | Razorpay; Shopify Partner              | ✅ Done |
| A9  | **Embedded Signup v4 and coexistence** (WhatsApp Business app and API on the same number)                                                                                                                      | M      | Meta Tech Provider (owner applies now) | ✅ Done |

### Phase B: January to March 2027

| #   | Gap                                                                                                                       | Effort | Needs an account    |
| --- | ------------------------------------------------------------------------------------------------------------------------- | ------ | ------------------- |
| B1  | **Marketing Messages API** send path (required for new accounts from 13 April 2027) — ✅ done                             | M      | Meta app            |
| B2  | **Click-to-WhatsApp ads**: store the ad click, send purchases back to Meta (Conversions API), ad revenue report — ✅ done | M      | Meta app + dataset  |
| B3  | **Team inbox**: auto-assignment, saved replies, internal notes, SLA timers, agent report — ✅ done                        | M      | No                  |
| B4  | **Catalog and product messages**; carousel, limited-time-offer and coupon templates — ✅ done                             | M–L    | Meta app            |
| B5  | **Public REST API** with key management and OpenAPI docs (build step 7) — ✅ Done                                         | M      | No                  |
| B6  | **New journeys**: back in stock, price drop, birthday, custom API event — ✅ Done                                         | M      | Shopify Partner app |
| B7  | **Campaigns**: A/B tests, recurring and drip, send to a CSV — ✅ Done                                                     | M      | No                  |
| B8  | **WhatsApp Flows** (in-chat forms): static first, then dynamic with an encrypted endpoint per brand — ✅ Done             | M / L  | Meta app            |
| B9  | **Pay inside WhatsApp**: payment-link templates, then "review and pay" order messages with Razorpay or UPI — ✅ Done      | S → M  | Razorpay; Meta      |
| B10 | **Phone-friendly inbox** (installable web app with notifications) — ✅ Done                                               | M      | No                  |
| B11 | **Visual journey editor** (build step 9) — ✅ Done                                                                        | L      | No                  |

### Phase C: April 2027 onward

| #   | Gap                                                                                                         | Effort |
| --- | ----------------------------------------------------------------------------------------------------------- | ------ |
| C1  | Instagram DMs and comment-to-DM — ✅ Done                                                                   | L      |
| C2  | SMS fallback with DLT templates, and RCS cards with SMS fallback — ✅ Done                                  | M + M  |
| C3  | Agency and partner program: many brands per agency, commissions, white label — ✅ Done (own markup not yet) | M–L    |
| C4  | Loyalty: Nector integration first — ✅ Done                                                                 | S      |
| C5  | Integrations: Shiprocket delivery issues, GoKwik/Shopflo, Judge.me, Gorgias/Freshdesk — ✅ Done             | S each |
| C6  | Predicted lifetime value, churn risk and next order date — ✅ Done                                          | M      |
| C7  | Address check and RTO risk score for COD orders — ✅ Done                                                   | M      |
| C8  | WhatsApp calling in the inbox — ✅ Done                                                                     | L      |
| C9  | AI marketing agent that drafts campaigns and journeys — ✅ Done                                             | M      |
| C10 | Native phone app (Expo, iPhone + Android): pairing, home, inbox, chat, push — ✅ Done                       | L      |
| C11 | ISO 27001 / SOC 2 programme: policies, SoA, console evidence — ✅ Done (audit: owner)                       | L      |

### Phase D: launch readiness

| #   | Gap                                                                                                            | Effort |
| --- | -------------------------------------------------------------------------------------------------------------- | ------ |
| D1  | Hardening: CI security scans, rate limits, CSP and headers, error tracking, health checks, load test — ✅ Done | M      |
| D2  | Required two-step sign-in for brand owners/admins, re-auth before risky actions, security alerts — **Next**    | M      |
| D3  | Data deletion: whole-brand deletion and `shop/redact`, brand data retention, erasure replay after restore      | M      |
| D4  | Backups to minutes (WAL archiving), master key in AWS KMS India, staging server, status page                   | M      |

### Phase E: owner-approved additions (27 Dec 2026)

| #   | Item                                                                                                                | Status  |
| --- | ------------------------------------------------------------------------------------------------------------------- | ------- |
| E1  | More payment gateways (Cashfree, PayU) for brands' links; Cashfree for Nudgely billing; refunds through the gateway | ✅ Done |
| E2  | Shopify app embedded in the Shopify admin (App Bridge, session tokens) + Shopify Billing                            | ✅ Done |
| E3  | Approval step before a campaign is sent                                                                             | ✅ Done |
| E4  | More API endpoints: create templates, campaigns, segments, journeys; analytics                                      | ✅ Done |
| E5  | Inbox: send videos and stickers. Journeys: send media and buttons                                                   | ✅ Done |
| E6  | Agencies set their own markup on prices                                                                             | ✅ Done |
| E7  | Custom short links and printable QR posters with the brand logo                                                     | ✅ Done |
| E8  | Segment export; import of an existing WhatsApp account's contacts and history                                       | ✅ Done |
| E9  | Release notes in the console, with a notice to brands                                                               | ✅ Done |
| E10 | Findings list for audits in the console                                                                             | ✅ Done |

Decisions (27 Dec 2026): 6 brand roles (no separate billing role); email stays on Resend (SES later
at volume); brands' money always goes to their own gateway account, never through Nudgely; ad
sales to Meta stay off by default with a one-click switch.

The older tables below stay for history: steps 6–10 and 13–18 are now inside phases A and B, and
step 11 (admin console) is mostly done as the platform console at `/admin`.

## Phase F — must-do items from the Dec 2026 research

| #   | Item                                                                                                                      | Status  |
| --- | ------------------------------------------------------------------------------------------------------------------------- | ------- |
| F1  | Meta/Shopify upkeep: Graph v27, Admin API 2026-10, MM API only, codes 131063/131065/131066, portfolio limits              | ✅ Done |
| F2  | Smart retries: auto-resend after marketing limit, resend to failed, SMS/email backup, inbox retry (090)                   | ✅ Done |
| F3  | Health alerts and campaign safety brake (091)                                                                             | ✅ Done |
| F4  | Fair billing (price lock, no-card trial, refundable wallet, policy) and support (tickets, SLA, status page) (092)         | ✅ Done |
| F5  | DPDP/TRAI pack: DPA, consent register with expiry, Consent Managers, rights requests, breach notices, erasure proof (093) | ✅ Done |
| F6  | Shopify App Pricing (managed pricing mode)                                                                                | ✅ Done |

## Defaults chosen for the open questions

These keep the work moving. Each one can be changed later, and the code keeps every choice in one
place.

| Question                              | Default used                                                     | How hard to change later          |
| ------------------------------------- | ---------------------------------------------------------------- | --------------------------------- |
| Roles: 6 or 7?                        | Keep the 6 database roles; billing actions go to owner and admin | Small: one role-matrix row        |
| System email: Resend or SES?          | Resend (already wired)                                           | Small: the mailer is one file     |
| Payment-link provider                 | Razorpay Payment Links (doc 13 already uses Razorpay)            | Medium: one adapter behind a port |
| Extra playbooks (win-back and others) | Built: review, NPS, cross-sell, replenishment, win-back          | n/a                               |

## Build order

Steps marked **needs an account** can be fully coded and tested against recorded API responses
here. They only go live once the account's keys are added in settings.

| #   | Step                                          | What it delivers                                                                                                                                                                                                         | Needs an account           |
| --- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------- |
| 1   | ✅ **Local setup and deploy kit**             | `pnpm setup:local` (one command, works on Windows: database, tables, logins, settings files); `pnpm db:migrate`; worker reads its settings file; VPS deploy guide (Ubuntu, Nginx, SSL, PM2, backups)                     | No                         |
| 2   | ✅ **Real WhatsApp (Meta Cloud API)**         | Send adapter, delivery-status and reply webhooks on ingress with signature check, connect a number with a token (Embedded Signup when Meta approves the app), template submit and status sync, quality and tier tracking | Meta app + WhatsApp number |
| 3   | ✅ **Shopify app**                            | OAuth install, webhook registration, 365-day backfill, 15-minute reconciliation, privacy webhooks, uninstall, order tagging and marking COD orders paid                                                                  | Shopify Partner app        |
| 4   | ✅ **Shopify web pixel**                      | Product views and add-to-cart from the live store for browse abandonment                                                                                                                                                 | Shopify Partner app        |
| 5   | ✅ **Payment links (Razorpay)**               | Real COD-to-prepaid links, payment webhook, refunds left to the merchant                                                                                                                                                 | Razorpay account           |
| 6   | ✅ **Email channel** (A7)                     | Resend adapter for system and marketing email, domain verification (SPF, DKIM, DMARC), email templates, unsubscribe link, bounces and complaints to suppression, email steps in journeys and campaigns                   | Resend account + domain    |
| 7   | ✅ **Public REST API** (B5, E4)               | API keys with scopes (already in crypto and core), rate limits, contacts, events, orders and messages endpoints, OpenAPI docs page                                                                                       | No                         |
| 8   | ✅ **Billing and wallet** (A8, E1, F5)        | Plans and trial limits, Razorpay subscriptions, Shopify Billing, wallet ledger and holds, message charges, GST invoices, dunning, pricing page                                                                           | Razorpay; Shopify Partner  |
| 9   | ✅ **Visual journey editor**                  | Canvas to view and edit journeys (React Flow), validation on the canvas, publish as a new version                                                                                                                        | No                         |
| 10  | ✅ **Onboarding wizard** (guided setup page)  | First-run steps: store, WhatsApp number, first playbook                                                                                                                                                                  | No                         |
| 11  | ✅ **Admin console** (console, view as brand) | Staff login, workspace search, trial extension, credits, feature flags, audited impersonation                                                                                                                            | No                         |
| 12  | ✅ **Hardening** (D1, C11)                    | Rate limits, error tracking, uptime checks, backups and a restore drill, load test, security review fixes                                                                                                                | No                         |

## Found by the December 2026 research (after the steps above)

| #   | Step                                     | What it delivers                                                                                   | Needs an account    |
| --- | ---------------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------- |
| 13  | ✅ **Catalog and product messages** (B4) | Meta catalog sync from Shopify; single and multi-product messages; carousel and coupon templates   | Meta app            |
| 14  | ✅ **Opt-in tools** (A5, G7)             | Website chat widget, QR codes, wa.me links, pop-up; Click-to-WhatsApp ad entry tracking            | No                  |
| 15  | ✅ **More campaign types** (B7)          | A/B tests, recurring and drip campaigns, sending to a CSV list                                     | No                  |
| 16  | ✅ **WhatsApp Flows and menus** (A3, B8) | In-chat forms (leads, address, booking) and tap-to-choose menus (track order, returns, talk to us) | Meta app            |
| 17  | ✅ **Inbox for teams** (B3)              | Assignment rules, canned replies, notes, SLA timers, agent reports                                 | No                  |
| 18  | ✅ **More journeys** (B6)                | Birthday, back-in-stock, price drop (new triggers)                                                 | Shopify Partner app |

## Things only the owner can do (start now, they take weeks)

- Meta Business Verification and a Meta app with WhatsApp; App Review for Embedded Signup
- Shopify Partner account and an app; app listing review later
- Razorpay account with KYC; enable Payment Links and Subscriptions
- Resend account and a sending domain
- A VPS (Ubuntu, about 8 GB RAM) and a domain such as `app.yourdomain.com` plus `go.yourdomain.com`
  for the link and webhook address
- Legal: privacy policy, terms, refund policy pages (Razorpay and Meta ask for them)

## Phase G — growth, AI and integrations (Dec 2026 research)

| #   | Item                                                                | Status                          |
| --- | ------------------------------------------------------------------- | ------------------------------- |
| G1  | Holdout groups and lift report (094)                                | ✅ Done                         |
| G2  | Unique Shopify discount codes per customer (095)                    | ✅ Done                         |
| G3  | Replenishment reminders with one-tap reorder (095)                  | ✅ Done                         |
| G4  | Product recommendations in messages (095)                           | ✅ Done                         |
| G5  | Send-time optimisation per contact (094)                            | ✅ Done                         |
| G6  | Leave out contacts likely to block (094)                            | ✅ Done                         |
| G7  | Sign-up pop-ups: spin-to-win, exit intent, back in stock, A/B (096) | ✅ Done                         |
| G8  | Reviews in WhatsApp sent to Judge.me (097)                          | ✅ Done                         |
| G9  | Product-finder quiz in WhatsApp (096)                               | ✅ Done                         |
| G10 | Subscriptions with UPI Autopay: skip, swap, pause (097)             | ✅ Done                         |
| G11 | Max price per marketing message (098)                               | ✅ Done (Meta fields to verify) |
| G12 | Pay in chat via Meta India Payments (098)                           | ✅ Done                         |
| A1  | Inbox AI copilot: draft, summarise, translate (099)                 | ✅ Done                         |
| A2  | Conversation analytics (099)                                        | ✅ Done                         |
| A3  | MCP server with human approval for campaigns (100)                  | ✅ Done (OAuth next)            |
| A4  | Pre-send campaign score and AI template check (099)                 | ✅ Done                         |
| A5  | Shopify Flow, thank-you opt-in block, order admin action (100)      | ✅ Done (deploy pending)        |
| A6  | Link-open tracking from landing_page_view (098)                     | ✅ Done                         |

## What is left (30 December 2026)

All planned code is built. Before launch:

- **Test once with real accounts:** Meta (WhatsApp, MM API, max price, payments, CAPI), Shopify
  (app, extensions, Flow, discounts), Razorpay and Cashfree (links, subscriptions, UPI Autopay),
  MSG91 (DLT), Resend, Google RBM (RCS), Judge.me, and claude.ai / ChatGPT connectors over https.
- **Owner set-up:** see "Things only the owner can do" above, plus the environment variables in
  `docs/DEPLOY.md` and the README sections for each phase.
- **Before go-live:** load test on the real server (`docs/LOAD-TEST.md`), an outside penetration
  test, legal review of the privacy policy, terms and DPA.
- **Decisions (settled in Phase J, see DECISIONS.md):** strict MM API for brands without its terms; order updates after a trial
  ends; approver override for a low campaign score; order-derived consent and ad-sales sharing
  stay off by default.
- **Later ideas:** Status and click-to-WhatsApp ads from a winning message, a voice AI agent,
  WhatsApp Groups, BigQuery/S3 export, Indian benchmarks, outcome-based pricing.

## Phase H: later ideas (31 December 2026) ✅

| #   | Item                                                                                                                                                       | Migration | Status                                                         |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- | -------------------------------------------------------------- |
| H1  | Promote a winning message as a click-to-WhatsApp / WhatsApp Status ad (approval, spend cap, daily sync, report, consented custom audiences)                | 104       | ✅ built; needs Meta ads App Review + `META_ADS_CONFIG_ID`     |
| H2  | AI voice agent on WhatsApp calls (Hindi/English/Hinglish; COD confirm, address check, delivery failed, opted-in cart calls; hand-over; per-minute billing) | 105       | ✅ built; real calls need the voice gateway (Pipecat + Sarvam) |
| H3  | WhatsApp Groups (create, invite link/QR, consented invites, posts, group chat in inbox, moderation, analytics)                                             | 106       | ✅ built; needs blue tick + group webhooks                     |
| H4  | Data export to BigQuery / S3 / R2, and "You vs similar brands" benchmarks (k ≥ 10)                                                                         | 107       | ✅ built                                                       |
| H5  | Outcome-based pricing (share of attributed or lift revenue, caps, statements, disputes, GST invoices)                                                      | 108       | ✅ built; off until the owner sets terms                       |

## Phase I: code follow-ups (1 January 2027) ✅

| #   | Item                                                                                                                                                                           | Migration | Status |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------- | ------ |
| I1  | Support staff: brand-controlled inbox reading (numbers masked by default), no sending in "make changes" mode, quiet read-only page views, invites accepted once a session ends | 109       | ✅     |
| I2  | One shared reorder slot for "Running low? (predicted)" and "Time to reorder"; retry label for held-out contacts                                                                | 110       | ✅     |
| I3  | Outcome pricing for Shopify-billed brands (usage charges, capped); `voice_minutes` wallet entry                                                                                | 111       | ✅     |
| I4  | Ad audiences updated on opt-out/erasure within a day; video ads; per-export alert threshold; production-safe index script                                                      | 112       | ✅     |

## Phase J: decision defaults (1 January 2027) ✅

The owner chose the recommended default for every open decision; see [DECISIONS.md](DECISIONS.md).

| #   | Item                                                                                                                                                              | Migration | Status |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- | ------ |
| J1  | Staff can't publish to a journey that is on (edits stay a draft); only owner, developer and support staff can read brand chats, never sales                       | 113       | ✅     |
| J2  | Voice agent daily limit counts only calls it places; WhatsApp group posts count in spend, caps and limits with a cost estimate (Meta bills the brand directly)    | 114       | ✅     |
| J3  | Nudgely GST invoice when a Shopify outcome month can't be charged; 30-day cycle disclosure and overlap credit; skipped reorder enrollments not counted as Started | 115       | ✅     |

## Phase K: fact check against official sources (2 January 2027) ✅

All places in the code marked to check were checked against official sources: 81 confirmed, 15
fixed, 16 still need a live account, the provider's support or a CA. See
[fact-check/README.md](fact-check/README.md). Migration 116 stores Shopify's renewal date.
