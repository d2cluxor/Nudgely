# Nudgely: what is left to build

Written on 2026-12-21. It lists everything still missing for a P1 launch (doc 16) and the order it
will be built in. Each step ships as its own commit, with tests, on the development branch.

## Where things stand

Built and tested, running on the sandbox WhatsApp number and the test store:

- Sign-up and login, workspaces, team and roles, audit log, notifications, search
- Contacts, consent, CSV import, erasure and data export, segments, RFM
- Templates (drafts and a pretend approval), campaigns, link clicks, attribution, replies inbox
- The journey engine and the playbooks: abandoned cart, COD confirmation, COD-to-prepaid, welcome,
  browse abandonment, order status, plus playbook updates
- The Shopify order and customer normaliser, the Shopify webhook endpoint, outbound webhooks
- The background worker, analytics and the health page
- Real WhatsApp on the Meta Cloud API (step 2)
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

| #   | Step                                  | What it delivers                                                                                                                                                                                                         | Needs an account           |
| --- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------- |
| 1   | ✅ **Local setup and deploy kit**     | `pnpm setup:local` (one command, works on Windows: database, tables, logins, settings files); `pnpm db:migrate`; worker reads its settings file; VPS deploy guide (Ubuntu, Nginx, SSL, PM2, backups)                     | No                         |
| 2   | ✅ **Real WhatsApp (Meta Cloud API)** | Send adapter, delivery-status and reply webhooks on ingress with signature check, connect a number with a token (Embedded Signup when Meta approves the app), template submit and status sync, quality and tier tracking | Meta app + WhatsApp number |
| 3   | ✅ **Shopify app**                    | OAuth install, webhook registration, 365-day backfill, 15-minute reconciliation, privacy webhooks, uninstall, order tagging and marking COD orders paid                                                                  | Shopify Partner app        |
| 4   | ✅ **Shopify web pixel**              | Product views and add-to-cart from the live store for browse abandonment                                                                                                                                                 | Shopify Partner app        |
| 5   | ✅ **Payment links (Razorpay)**       | Real COD-to-prepaid links, payment webhook, refunds left to the merchant                                                                                                                                                 | Razorpay account           |
| 6   | **Email channel**                     | Resend adapter for system and marketing email, domain verification (SPF, DKIM, DMARC), email templates, unsubscribe link, bounces and complaints to suppression, email steps in journeys and campaigns                   | Resend account + domain    |
| 7   | **Public REST API**                   | API keys with scopes (already in crypto and core), rate limits, contacts, events, orders and messages endpoints, OpenAPI docs page                                                                                       | No                         |
| 8   | **Billing and wallet**                | Plans and trial limits, Razorpay subscriptions, Shopify Billing, wallet ledger and holds, message charges, GST invoices, dunning, pricing page                                                                           | Razorpay; Shopify Partner  |
| 9   | **Visual journey editor**             | Canvas to view and edit journeys (React Flow), validation on the canvas, publish as a new version                                                                                                                        | No                         |
| 10  | **Onboarding wizard**                 | First-run steps: store, WhatsApp number, first playbook                                                                                                                                                                  | No                         |
| 11  | **Admin console**                     | Staff login, workspace search, trial extension, credits, feature flags, audited impersonation                                                                                                                            | No                         |
| 12  | **Hardening**                         | Rate limits, error tracking, uptime checks, backups and a restore drill, load test, security review fixes                                                                                                                | No                         |

## Found by the December 2026 research (after the steps above)

| #   | Step                             | What it delivers                                                                                   | Needs an account    |
| --- | -------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------- |
| 13  | **Catalog and product messages** | Meta catalog sync from Shopify; single and multi-product messages; carousel and coupon templates   | Meta app            |
| 14  | **Opt-in tools**                 | Website chat widget, QR codes, wa.me links, pop-up; Click-to-WhatsApp ad entry tracking            | No                  |
| 15  | **More campaign types**          | A/B tests, recurring and drip campaigns, sending to a CSV list                                     | No                  |
| 16  | **WhatsApp Flows and menus**     | In-chat forms (leads, address, booking) and tap-to-choose menus (track order, returns, talk to us) | Meta app            |
| 17  | **Inbox for teams**              | Assignment rules, canned replies, notes, SLA timers, agent reports                                 | No                  |
| 18  | **More journeys**                | Birthday, back-in-stock, price drop (new triggers)                                                 | Shopify Partner app |

## Things only the owner can do (start now, they take weeks)

- Meta Business Verification and a Meta app with WhatsApp; App Review for Embedded Signup
- Shopify Partner account and an app; app listing review later
- Razorpay account with KYC; enable Payment Links and Subscriptions
- Resend account and a sending domain
- A VPS (Ubuntu, about 8 GB RAM) and a domain such as `app.yourdomain.com` plus `go.yourdomain.com`
  for the link and webhook address
- Legal: privacy policy, terms, refund policy pages (Razorpay and Meta ask for them)
