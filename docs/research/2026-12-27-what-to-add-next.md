# What to add next: combined research (27 Dec 2026)

Three research passes on 27 Dec 2026, each with sources and unverified items marked:

- [Indian WhatsApp rivals and merchant complaints](notes/2026-12-27-india-whatsapp-rivals.md)
- [Global retention and marketing tools](notes/2026-12-27-global-retention-tools.md)
- [Meta, Shopify and India rule changes 2026–27](notes/2026-12-27-platform-changes.md)

Everything already built, or approved in Phases D and E, is left out.

## What the research says

- **New free rivals.**
  - Shopify Messaging can send WhatsApp marketing (29 Jul 2026) and cart/browse automations (28 Oct 2026), with no platform fee. Whether this works for Indian merchants is unverified.
  - Meta's Business AI agent (India, Jul 2026) works only in the WhatsApp Business app, not the API.
  - Nudgely wins on the inbox, COD, journeys, AI handover and attribution.
- **Merchants complain about trust more than features.** 65 low-star Shopify reviews of Indian WhatsApp apps:
  - about 47 are about support;
  - about 40 are about billing traps;
  - about 22 are about messages that silently stopped.
- **Global tools:** the gap is retention basics (holdout groups, unique codes, reorder reminders, recommendations), not more AI.
- **Dated must-dos:**
  - Meta's Cloud API stops carrying marketing for new accounts on 13 Apr 2027 and for all accounts on 13 Oct 2027.
  - From Mar 2027, code 131066 replaces 131049.
  - Meta Graph v21 and v22 are removed in 2027; our code pins v23.0.
  - Shopify API 2025-07 is out of support.
  - DPDP core duties start around May 2027.
  - The TRAI consent amendment was notified 18 Sep 2026.

## Ranked list

Effort: S is up to a week, M is 2–4 weeks, L is more.

### Must do (dates or broken trust)

| #   | What                                                                                                                                                                                                    | Why                                                                        | Effort |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ------ |
| F1  | Platform upkeep: send all marketing through the Marketing Messages API; map codes 131063/131065/131066; move to Graph v26+ and a supported Shopify API version; read portfolio-level sending limits     | Meta and Shopify dates in 2027                                             | S–M    |
| F2  | **Smart retries:** resend 131049/131066 failures 24–72 h later, a "resend to failed" button, an SMS/RCS/email fallback for campaigns, and a retry button on failed inbox messages                       | Answers the retry gap; failures today are explained but not resent         | S–M    |
| F3  | **Health alerts** to the owner by WhatsApp and email when sends drop to zero, failures spike, a token breaks or quality falls; plus the **safety brake** that pauses a campaign mid-send on bad signals | About 22 reviews complain of silent stops; brake is designed but not built | S      |
| F4  | **Fair billing and visible support:** price lock, card-free trial, refundable wallet, published policy, in-app tickets with a reply clock, status page                                                  | The top two complaint groups                                               | S–M    |
| F5  | **DPDP and TRAI pack:** data processing agreement, breach notices, proof of erasure, consent from registered Consent Managers, consent register with purpose, channel and expiry                        | Rules in 2026–27                                                           | M      |
| F6  | Shopify App Pricing for plans (keep the Billing API for usage charges)                                                                                                                                  | Shopify's current rule for public apps                                     | S–M    |

### Grow revenue (retention basics)

| #   | What                                                                                            | Effort |
| --- | ----------------------------------------------------------------------------------------------- | ------ |
| G1  | Holdout groups and a lift report, per journey and for the account (proves the revenue is extra) | M      |
| G2  | A unique Shopify discount code for each customer, in messages                                   | S      |
| G3  | Replenishment reminders timed per product, with a one-tap reorder                               | S–M    |
| G4  | Product recommendations in messages (bought together, browsed, top in category)                 | M      |
| G5  | Send-time optimisation per contact, from WhatsApp read times                                    | S–M    |
| G6  | Leave out contacts likely to block, to protect quality rating                                   | S      |
| G7  | Sign-up pop-ups: spin-to-win, exit intent, back in stock, with A/B tests                        | M      |
| G8  | Reviews collected in WhatsApp, with photos, sent to Judge.me                                    | M      |
| G9  | Product-finder quiz in WhatsApp (built on Forms)                                                | S–M    |
| G10 | Subscriptions on WhatsApp with Indian UPI Autopay apps: skip, swap, pause                       | M      |
| G11 | Brand's price cap per marketing message (Meta "max price" beta)                                 | M      |
| G12 | Pay in chat through Meta's India Payments API with Cashfree, Razorpay or PayU                   | M      |

### AI and integrations

| #   | What                                                                                      | Effort |
| --- | ----------------------------------------------------------------------------------------- | ------ |
| A1  | Inbox AI copilot: draft, summarise, translate                                             | S–M    |
| A2  | Conversation analytics: AI answered vs handed over, topics, sentiment                     | M      |
| A3  | MCP server (ChatGPT/Claude connector) on the API, with sending behind the approval step   | S–M    |
| A4  | Pre-send campaign score and AI template pre-check (part of the E3 approval step)          | S      |
| A5  | Shopify Flow actions, a thank-you-page opt-in block, and an order action in Shopify admin | M      |
| A6  | Link-open tracking from Meta's `landing_page_view` webhook                                | S      |

Later: launch Status and click-to-WhatsApp ads from a winning message (L), a voice AI agent (L),
WhatsApp Groups, BigQuery/S3 export, Indian benchmarks, outcome-based pricing.
