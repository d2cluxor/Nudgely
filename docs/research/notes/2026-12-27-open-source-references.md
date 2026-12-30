# Open-source references for the next batch (27 Dec 2026)

Covers items G1–G12 and A1–A6 from `docs/research/2026-12-27-what-to-add-next.md`.

**Rule:** we learn from these designs but do not copy their code. Many repos are copyleft (AGPL/GPL) or open-core (an `ee/` or `enterprise/` folder under a separate licence). Read any file in those folders only to understand the design. Never paste from them.

**Method and limits:** I used web search and fetched GitHub READMEs and docs pages. The GitHub API was blocked in this session, so star counts are approximate, taken from the repo page in Dec 2026. Exact last-commit dates were often not visible. Where a date is known, it is given. "Active" means the page showed recent work and nothing said it was archived or unmaintained. Check each repo's activity again before relying on it.

## G1 Holdout groups and lift measurement

| Repo                                                                                                                                | Stars      | Licence                                                                          | Status                                                           |
| ----------------------------------------------------------------------------------------------------------------------------------- | ---------- | -------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| [growthbook/growthbook](https://github.com/growthbook/growthbook)                                                                   | ~8.8k      | MIT core plus GrowthBook Enterprise folders. Holdouts are an Enterprise feature. | Active                                                           |
| [PostHog/posthog](https://github.com/PostHog/posthog) (experiments, [holdouts docs](https://posthog.com/docs/experiments/holdouts)) | very large | MIT plus an `ee/` folder                                                         | Active                                                           |
| [dittofeed/dittofeed](https://github.com/dittofeed/dittofeed)                                                                       | ~3.1k      | MIT                                                                              | Active. Journeys, segments and WhatsApp; no holdouts mentioned.  |
| [laudspeaker/laudspeaker](https://github.com/laudspeaker/laudspeaker)                                                               | ~2.6k      | AGPL-3.0                                                                         | **Unmaintained.** The README says so. Do not use as a reference. |

**What to borrow:**

- **Holdout as a prerequisite (GrowthBook).** The holdout check runs before every feature rule or experiment. A held-out user gets the default experience everywhere in the project. New experiments inherit the project holdout by default.
  - For Nudgely: check `holdout` before any journey step or campaign send. Use one account-level holdout plus an optional holdout per journey.
- **Lock once launched (PostHog).** A holdout locks when any experiment that uses it starts, so the population can't drift. Copy this: changing the holdout percentage after launch would invalidate the lift report.
- **Assignment.** Hash a stable contact key plus a salt (`hash(contact_id || salt) mod 10000 < pct*100`). This is deterministic, needs no stored row to read, and is easy to explain in an audit. Still store an `assignments` row with `(contact_id, holdout_id, group, assigned_at)`, so the report knows who was eligible and when.
- **Metrics (GrowthBook).**
  - Use no conversion window. Measure long-range revenue per eligible contact over a lookback.
  - Run an SRM check: flag when an expected 90/10 split comes out as, say, 88/12.
  - Apply a minimum-data threshold before showing lift.
  - Use CUPED, with pre-period revenue as the covariate, to tighten intervals for small D2C lists.
  - [GrowthBook stats overview](https://docs.growthbook.io/statistics/overview)

**Pitfalls:**

- Count revenue for **all eligible** contacts in each arm (intent-to-treat), not only those who were actually messaged.
- Never let a held-out contact leak into a manual campaign. Make the holdout a global send-path guard, not a segment filter.
- Cap or winsorise order values so one bulk order doesn't decide the result.
- Small brands need months of data. Show "not enough data yet" rather than a noisy lift number.

## G2 A unique Shopify discount code per customer

- **[Shopify/function-examples](https://github.com/Shopify/function-examples).** ~240 stars, MIT, active. These are discount Functions in JS, TS and Rust. Only needed if we want custom discount logic. Plain unique codes don't need Functions.
- **[Shopify/shopify-app-template-react-router](https://github.com/Shopify/shopify-app-template-react-router).** MIT. This replaces the Remix template, which is deprecated for new apps.
- **Design** (from the Shopify docs and a Shopify staff answer in the [community thread](https://community.shopify.com/t/bulk-discount-creation/331509/1)):
  1. Create **one** price rule per campaign or journey with `discountCodeBasicCreate`. Set `appliesOncePerCustomer: true`, `usageLimit: 1` per code, and optionally `customerSelection`.
  2. Add codes in batches of 100 with `discountRedeemCodeBulkAdd`. This runs asynchronously: 30 calls instead of 3,000. Needs the `write_discounts` scope.
  3. Pre-generate a **pool** of codes per rule, stored in a `discount_codes(rule_id, code, contact_id NULL, assigned_at, redeemed_order_id)` table. Claim a code at send time with `UPDATE … WHERE contact_id IS NULL … FOR UPDATE SKIP LOCKED LIMIT 1`.
  4. Refill the pool when it drops below a threshold. Mark a code as redeemed from the `orders/create` webhook (`discount_codes[]`). This also gives exact attribution for G1 and for reporting.
- **Pitfalls:**
  - Check the current limit on codes per discount (from memory about 20 million; not verified). The bulk-add jobs are asynchronous. Poll `discountRedeemCodeBulkCreation` for failures, such as duplicate codes.
  - Codes shared on coupon sites: a single-use code and `appliesOncePerCustomer` limit the damage.
  - Set an expiry on the rule, or clean up old rules, to keep the admin tidy.

## G3 Replenishment reminders and G4 product recommendations

**G3: we already have most of the model.** `packages/core/src/predictions.ts` has BG/NBD, P(alive) and next order date.

- Reference for checking the maths: [pymc-labs/pymc-marketing](https://github.com/pymc-labs/pymc-marketing). ~1.3k stars, Apache-2.0, active. It has BG/NBD, Pareto/NBD, Modified BG/NBD, Shifted-BG and Gamma-Gamma (CLV module).
- Use it **offline**, to validate our TypeScript fits against a Python reference on exported sample data. Do not run it in production.
- For replenishment **per product**, the simpler design wins. For each variant, take the median gap between repeat purchases of the same variant by the same customer, needing at least N repeat pairs. Fall back to the product type, then to a merchant-set "days of supply" field. Send at `last_order + gap × qty − lead_days`.
- One-tap reorder: a Shopify cart permalink, `/cart/{variant_id}:{qty}?discount=CODE`, combined with the G2 code.

**G4: recommendations.**

| Repo                                                                                                    | Stars | Licence    | Notes                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------------- | ----- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [gorse-io/gorse](https://github.com/gorse-io/gorse)                                                     | ~10k  | Apache-2.0 | A Go recommender service. Supports Postgres storage, item-to-item, user-to-user and collaborative filtering, and LLM rankers. Too heavy to run for each brand at our size, but worth reading for its pipeline: candidate recall, then ranking, then filtering of items already bought or out of stock. |
| [RSC-Labs/medusa-products-bought-together](https://github.com/RSC-Labs/medusa-products-bought-together) | ~30   | MIT        | **Archived in May 2026.** Still a useful minimal design: on each order, upsert every product pair as `(product_id, together_id, frequency++)`.                                                                                                                                                         |
| [recommenders-team/recommenders](https://github.com/recommenders-team/recommenders) (Microsoft)         | ~20k  | MIT        | The "SAR" (Simple Algorithm for Recommendation) notebook is an item co-occurrence algorithm with Jaccard or lift similarity and time decay. It ports directly to SQL.                                                                                                                                  |

- **Design for Postgres:**
  - A nightly job builds `product_pairs(shop_id, a, b, co_orders, lift)` from a self-join on `order_lines` over 180 days.
  - Score each pair with **lift**, `P(a,b) / (P(a)·P(b))`, or Jaccard, not with raw counts. Raw counts make bestsellers dominate; see the [RisingWave write-up](https://risingwave.com/blog/frequently-bought-together-real-time-sql).
  - Require `co_orders ≥ 3`.
  - Fallbacks: top products in the same collection, then store bestsellers.
  - Filter out items already bought, out of stock or unpublished.
  - Add pgvector embeddings of product titles only later, for "similar items" on small catalogues. [pgvector](https://github.com/pgvector/pgvector) uses the PostgreSQL licence.
- **Pitfalls:**
  - Small D2C catalogues (20–200 SKUs) make collaborative filtering noisy. Co-occurrence plus a fallback is enough.
  - Remove gift-with-purchase and free-sample lines, or they pair with everything.

## G5 Send-time optimisation per contact

- **Best open reference:** Mautic PR [#13569](https://github.com/mautic/mautic/pull/13569), "contact's optimal time". Merged on 28 Nov 2024 into Mautic 5.2. GPL-3.0, so read for design only. How it works:
  - Signals: email reads, page hits and form submits. Each type counts at most once per hour.
  - Needs at least **5 interactions**; otherwise it uses the default.
  - Reads only the **last 60 days**, up to 50 records per type. The result is cached for one month.
  - 24-hour mode picks the best hour window. 7-day mode also picks 1–3 best weekdays.
  - Default fallback: 9:00–12:00, Tuesday to Thursday, in the contact's timezone.
  - Runs in under 0.1 s per contact on a large database.
  - A regression was reported afterwards (#14325). Test DST and timezone edges.
- [ThirdSetMauticTimingBundle](https://github.com/thirdset/thirdsetmautictimingbundle): a cron-style "only send in these hours, in the contact's timezone" setting on any action. This is the simpler companion feature, "quiet hours".
- **For Nudgely:**
  - Use WhatsApp `read` status timestamps, inbound message times and link clicks.
  - Build a histogram of hour-of-week per contact, decayed over 60–90 days.
  - Smooth it with the brand-wide histogram as a prior: a Bayesian average, so 5 events don't overfit.
  - Pick the best hour within the campaign's allowed window (for example a 24 h spread).
  - Hold back a random 10% of the campaign at the normal send time, so lift can be measured. This reuses G1.
- **Pitfalls:**
  - A read time is not a best send time. WhatsApp notifications are read soon after delivery, so read times cluster around past send times. Correct for this by using read minus delivered lag, or only reads more than 30 min after delivery, or inbound messages.
  - Salesforce found that sending at a person's usual open time does not always maximise engagement.
  - Spreading sends across 24 h interacts with Meta's per-user marketing limits and with campaign deadlines (sales ending). Allow "send by" cut-offs.

## G6 Predicting blocks and unsubscribes

- No good open-source "block predictor" exists. Treat this as simple scoring on our own data.
- References for the shape of the model:
  - pymc-marketing's Shifted-BG model, for survival of a subscription to messages.
  - Our own BG/NBD P(alive).
- **Features worth using:**
  - Marketing messages received in the last 7 and 30 days, versus reads.
  - Days since the last read or reply.
  - Past "stop" or opt-out keywords.
  - Delivered-not-read streak.
  - Whether they ever bought.
  - Meta errors 131049 and 131050: per-user marketing limit, and the user stopped marketing.
  - The `user_marketing_preferences` webhook, if available.
- Start with **rules plus a logistic regression** trained per platform (pooled across brands, with brand-level features). Stored as coefficients in TypeScript, it needs no ML infrastructure.
- Show it as "N contacts left out to protect your quality rating", with an override.
- **Pitfall:** the labels are rare and delayed, because blocks are only inferred from failures. Validate on a time split. Always keep this exclusion out of holdout comparisons, or apply it equally to both arms.

## G7 Sign-up pop-ups (spin-to-win, exit intent, back in stock)

- [formbricks/formbricks](https://github.com/formbricks/formbricks). ~13.5k stars, AGPL-3.0 core plus a separate `ee/` licence. Website and in-app survey widget with targeting by user attributes and action triggers. **AGPL:** design reference only. Borrow:
  - a small JS SDK that fetches the active survey config;
  - "actions", such as page view, exit intent, scroll %, time on page or a custom code event, kept separate from "survey targeting";
  - display limits per user ("show once", "recontact after N days").
- Mautic **Focus Items** ([docs](https://docs.mautic.org/en/7.0/channels/focus_items.html)): pop-up, bar or full-screen, with exit intent. The Leuchtfeuer team noted that Mautic lacks A/B testing for focus items and suggested a **"void" variant** (show nothing) to measure whether the pop-up itself adds sign-ups. Do this in ours.
- Spin wheels: the only open-source ones are WordPress plugins, such as [wowdevs-public/ultimate-spin-wheel](https://github.com/wowdevs-public/ultimate-spin-wheel) (HTML5 Canvas, no jQuery; licence unclear). Write our own. A wheel is about 150 lines of canvas or SVG.
- **Design for Nudgely:**
  - Use a Shopify **theme app extension** (app embed block), not ScriptTag.
  - Decide the prize **on the server** with weighted odds and a G2 unique code. Never decide it client-side.
  - Collect the WhatsApp number plus explicit opt-in text, and store the consent proof.
  - Use variants with a holdout ("void").
- **Pitfalls:**
  - Core Web Vitals: lazy-load after interaction or idle.
  - Mobile has no mouse, so exit intent needs scroll-up or back-button heuristics.
  - Google penalises intrusive interstitials on mobile.

## G8 Reviews in WhatsApp sent to Judge.me

- Judge.me has no open-source SDK. Use the API docs: [Creating reviews via API](https://help.judge.me/en/articles/8409195-creating-new-reviews-via-api-endpoint) and [using the Judge.me API](https://judge.me/help/en/articles/8409180-using-judge-me-api).
- Key facts:
  - `POST /api/v1/reviews` with `shop_domain` and `platform=shopify`.
  - Reviews created through the API **cannot be marked verified** and **cannot be deleted** through the API.
  - There is no idempotency key, so deduplicate on our side with `(order_id, product_id)`.
  - Photo upload through the API is not confirmed. Look for `picture_urls` in the OpenAPI spec. Otherwise fall back to a link to Judge.me's own review form.
- **Design:**
  1. Trigger on fulfilled + N days.
  2. Send a WhatsApp Flow with stars, text and a photo upload. The Flows media upload arrives as encrypted media; decrypt it and host it ourselves.
  3. Low ratings (1–3) go to the inbox as a support ticket instead of being published. This is common practice, but **check Judge.me's terms and the CCPA/FTC "review gating" rules**. Gating is not allowed in the US. In India, the 2022 consumer-review standard (IS 19000) also says not to suppress negative reviews. Safer: publish all reviews, and _also_ open a ticket for low ones.
- **Pitfall:** "unverified" badges lower trust. Consider a deep link to Judge.me's own form, which counts as verified, as the default, and in-chat capture as an option.

## G9 Product-finder quiz in WhatsApp

- [baptisteArno/typebot.io](https://github.com/baptisteArno/typebot.io). ~10.8k stars. Licence: the README says Functional Source License, while the badge says AGPL. Treat it as non-reusable. **In maintenance mode** (no new blocks).
  - Borrow: variables, conditional branching, a "set variable" block with a formula for score sums, A/B split blocks, and result mapping. It also has a WhatsApp deploy mode.
- Formbricks (above) has logic jumps and hidden fields.
- **Design:**
  - Build on our Forms: answers add weights to product tags or collections.
  - The highest score maps to 1–3 products, sent as a WhatsApp multi-product message (catalogue) or a carousel template.
  - Write the answers to contact attributes, for later segmentation (skin type, and so on).
- **Pitfall:** WhatsApp lists allow at most 10 rows and buttons at most 3. Keep quizzes to 3–5 questions.

## G10 Subscriptions with UPI Autopay

- [Shopify/subscriptions-reference-app](https://github.com/Shopify/subscriptions-reference-app). ~160 stars. Has a LICENSE.md, so check its terms. Remix, Prisma and TypeScript. Not accepting contributions. It is the reference for selling plan groups, subscription contracts, billing attempts and dunning on Shopify's own rails.
- **The conflict for India:** Shopify subscription contracts bill through Shopify Payments or supported gateways, and **UPI Autopay is not one of them for most Indian stores**. So the realistic design is one of:
  - (a) Partner with an Indian subscription app (Appstle, Recharge, Seal, or local ones) and only add WhatsApp skip, swap and pause on top of their APIs; or
  - (b) Run a Razorpay or Cashfree subscription ourselves and create a Shopify order for each successful charge, using `orderCreate` with the transaction marked as paid externally.
- Razorpay facts ([Subscriptions FAQ](https://razorpay.com/docs/payments/subscriptions/faqs.md)):
  - Pause and resume work through the API, but **a subscription the customer paused in their UPI app can only be resumed by the customer**.
  - Plan or amount updates work only for card-authorised subscriptions, **not UPI or eMandate**. So "swap to a pricier product" means cancelling and creating a new mandate.
  - NPCI caps apply: ₹15,000 without a second-factor authentication (AFA) for most categories.
- **Pitfalls:**
  - Build a two-way state machine, because the mandate can change outside our system (customer paused or cancelled in their UPI app; we get a webhook).
  - NPCI requires a pre-debit notification 24 h before each charge. WhatsApp is a good channel for it, but the gateway also sends its own.

## G11 Meta "max price" for marketing messages

- No open-source SDK supports this yet. Use Meta's docs: [Set a max price (BETA)](https://developers.facebook.com/documentation/business-messaging/whatsapp/marketing-messages/pricing) and the [MM API changelog](https://developers.facebook.com/documentation/business-messaging/whatsapp/marketing-messages/changelog).
- Facts:
  - The **Marketing Messages API** only, not the plain Cloud API. A template with a cap sent through the Cloud API returns an error.
  - The bid is per 1,000 deliveries: `optimization_spec` (renamed from `bid_spec`) with `bid_strategy=LOWEST_COST_WITH_BID_CAP` and `bid_amount`.
  - `per_message_bid_multiplier < 1` lowers the cap for individual messages.
  - There is a new pricing SKU and pricing webhook identifiers.
  - Cannot be used with BSUID recipients (error 131062).
  - GA is tentatively Q2 2027. One third-party source says plain Cloud API marketing sends stop on 13 Oct 2027. **Verify that date; it matters for our roadmap.**
- **Design:**
  - A per-campaign "max ₹ per delivered message" field, with a preview of expected reach at that price.
  - Use `per_message_bid_multiplier` with our G6 or value scores: bid more for likely buyers, less for low-value contacts.
  - Show "not delivered due to price cap" as its own status, separate from failures.

## G12 Pay in chat (WhatsApp Payments India)

- No maintained open-source Node SDK covers `order_details`. Best general wrappers:
  - [Secreto31126/whatsapp-api-js](https://github.com/Secreto31126/whatsapp-api-js). ~360 stars, MIT, active (v6). Fully typed, with emitters for webhooks. We could study how it types messages. We already have our own client.
  - [david-lev/pywa](https://github.com/david-lev/pywa). ~600 stars, MIT, Python. Good design for Flows, listeners and template management.
- Use the Meta docs: [Payments API India: payment gateway](https://developers.facebook.com/documentation/business-messaging/whatsapp/payments/payments-in/pg) and the [order details template](https://developers.facebook.com/documentation/business-messaging/whatsapp/payments/payments-in/orderdetailstemplate).
  - Interactive `order_details` with `payment_settings[{type:"payment_gateway", payment_gateway:{type:"razorpay"|"payu"|"billdesk"|"zaakpay", configuration_name, …}}]`. Razorpay `notes` and `receipt` pass through.
  - The order object can be left out (total only).
  - Use the **order details template** (CTA "open order details") outside the 24 h window, for COD-to-prepaid and abandoned-cart.
  - Payment status arrives by webhook. Also reconcile with the gateway.
  - Other modes: UPI Intent (dynamic VPA), and **Enhanced Payment Links**, which needs no backend changes.
- **Cashfree is not on Meta's native gateway list** in the docs we found, which list BillDesk, Razorpay, PayU and Zaakpay. For Cashfree, use payment links.
- **Design:** the "COD to prepaid" journey sends `order_details` with a small discount. On the paid webhook, call Shopify `orderMarkAsPaid` or add the transaction, and tag the order.
  - Pitfall: payment configurations are set up per WABA in WhatsApp Manager. Brands must link their own gateway account. Build an onboarding checklist.

## A1 Inbox AI copilot

- [chatwoot/chatwoot](https://github.com/chatwoot/chatwoot). ~42k stars. MIT outside `enterprise/`. **Captain, the AI, lives in `enterprise/` under a separate licence.** Read the design only, from the docs: [Captain Copilot](https://chatwoot.com/hc/user-guide/articles/1738110272-how-to-use-captain-copilot) and [Captain in the reply editor](https://www.chatwoot.com/blog/captain-inside-the-reply-editor). UX worth copying:
  - **Editor actions** on the draft: suggest reply, improve, change tone, fix grammar, summarise for an internal note. Each is a single click, shown as a preview the agent can edit before inserting.
  - **Copilot side panel:** "ask about this conversation", look up orders, and find similar conversations. **Changes need agent approval.**
  - **Auto-translate:** show the customer's message in the agent's language, and send the reply in the customer's language, with the original kept visible. This is big for India: Hinglish, Hindi, Tamil and others.
  - Suggestions are grounded only in approved FAQs. Answers ignore docs that aren't approved, which is a safety pattern.
  - One credit per action. This is a pricing model we could copy for AI add-ons.
- [Tiledesk/tiledesk](https://github.com/Tiledesk/tiledesk). ~330 stars, MIT. Chatbot to human handoff across channels including WhatsApp.
- Papercups: archived, so skip it.
- **For Nudgely:** add order context (Shopify order, shipment status, COD flag) to the prompt. Add an internal-note summary on handoff. Add "translate reply" with a script toggle (Devanagari or Latin).

## A2 Conversation analytics (AI answered vs handed over, topics, sentiment)

- There is no strong open-source reference. Chatwoot's reports cover first response time, resolution time and CSAT, without AI topics.
- **Design:**
  - Run a nightly batch LLM classification over closed conversations, using a **fixed, brand-editable taxonomy**: where is my order (WISMO), returns, COD, sizing, product question, complaint, other. Free-form topics drift and can't be charted.
  - Store `conversation_labels(conversation_id, topic, sentiment, resolved_by: ai|human|none, model, version)`.
  - Show trend charts plus "top 5 questions the AI handed over". That list is the to-do list for adding FAQs.
- **Pitfalls:** cost, so sample long conversations and send only the first and last N messages. Strip personal data before sending to the LLM.

## A3 MCP server on our REST API

- [modelcontextprotocol/typescript-sdk](https://github.com/modelcontextprotocol/typescript-sdk). ~14k stars. MIT, with Apache-2.0 for new contributions.
  - **v2 is now stable on main**, implementing the 2026-07-28 spec. It is split into `@modelcontextprotocol/server` and `@modelcontextprotocol/client`, with Standard Schema (Zod v4 and others) and middleware packages for Express, Hono, Fastify and Node HTTP.
  - Supports Streamable HTTP and stdio, and includes server auth plus client OAuth helpers.
  - The `examples/` folder has runnable, self-checking pairs of client and server.
- [harsha-iiiv/openapi-mcp-generator](https://github.com/harsha-iiiv/openapi-mcp-generator). MIT. Generates an MCP server from OpenAPI 3; v5 targets SDK v2. Useful to bootstrap from our OpenAPI spec, though **hand-curated tools beat 1:1 endpoint mirroring**.
- [matiasbattocchia/open-bsp-api](https://github.com/matiasbattocchia/open-bsp-api). ~690 stars, Unlicense, so even copying is legally fine. A WhatsApp platform on Deno, Supabase and Postgres with a **built-in MCP server**: Streamable HTTP, OAuth **or** API key, and tools named `inbox`, `reply`, `publish`, `metrics`, `query`, `change`. This is a good model for a small, task-shaped tool set.
- **Design:**
  - Host remotely at `/mcp` with OAuth 2.1, scoped to one brand.
  - Read tools (segments, campaigns, analytics) run freely.
  - `create_campaign` creates a **draft** that goes through the E3 approval step. There is no "send now" tool.
  - Mark tools with read-only or destructive annotations.
  - Rate-limit each token.

## A4 Pre-send campaign score

- No open-source reference. Combine:
  - rule checks (link present, opt-out text, variables filled, image size, send window, audience overlap with sends in the last 72 h, frequency cap);
  - our G6 risk share of the audience;
  - an LLM check of the template against Meta's template guidelines.
- Show a 0–100 score with fix-it items, and block below a threshold unless an approver overrides it. Store the score on the approval record for the audit trail.

## A5 Shopify Flow, thank-you page opt-in and admin order action

- **Flow:** Shopify's docs have no official sample repo ([actions](https://shopify.dev/docs/apps/build/flow/actions/create), [triggers](https://shopify.dev/docs/apps/build/flow/triggers/create)).
  - Extensions of type `flow_action` with a `runtime_url` (HMAC-verified POST), and `flow_trigger` with fields in `[settings]`, fired with the `flowTriggerReceive` mutation.
  - Good first set:
    - actions: "Send WhatsApp template", "Add to Nudgely segment", "Start journey";
    - triggers: "Customer replied", "Opted out", "Clicked link", "Paid in chat".
- **Thank-you page:** the `purchase.thank-you.block.render` target. Shopify's survey tutorial and repo, [Shopify/example-checkout--order-status--preact](https://github.com/Shopify/example-checkout--order-status--preact), says it can be adapted into a sign-up form. Components available include Checkbox, Switch and Email/Phone field.
  - Pitfall: the API version matters. The target and its components differ across 2026-xx versions.
  - Pitfall: checkout extensibility features are Plus-only on some surfaces. The thank-you and order-status blocks are available to all plans.
- **Admin order action:** `admin.order-details.action.render` (admin UI extension), for "Send WhatsApp update" or "Convert COD to prepaid".

## A6 Link-open tracking from `landing_page_view`

- Meta docs: [Tracking landing page view events](https://developers.facebook.com/documentation/business-messaging/whatsapp/marketing-messages/track-landing-page-views), added on 7 Oct 2026.
  - Arrives on the `messages` field with `action_type: "landing_page_view"` inside `marketing_messages_link_click_data`. This is the same object as clicks, but with no `click_component` or `product_id`.
  - Match it to the click by `tracking_token`, falling back to `click_id`.
  - **Arrival order is not guaranteed.** A view can arrive with no click at all.
  - Only for tracking links created in the last 7 days. Marketing Messages API only. Limited availability.
- **Design:**
  - Store all events in one `link_events(type: click|view, tracking_token, click_id, message_id, ts)` table, and dedupe on upsert.
  - Funnel: delivered, read, clicked, page viewed, ordered.
  - Click minus view drop-off shows slow landing pages. Surface it as a page-speed warning.

## Whole open-source WhatsApp, CRM and automation platforms: patterns we lack

| Project                                                                           | Stars / licence                               | Patterns worth borrowing                                                                                                                                                                                      |
| --------------------------------------------------------------------------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [chatwoot/chatwoot](https://github.com/chatwoot/chatwoot)                         | ~42k, MIT plus enterprise                     | Macros (one click runs several actions), canned responses with `/` shortcuts, SLA policies, CSAT survey after resolution, auto-assignment by capacity, a help-centre portal that the AI grounds on.           |
| [matiasbattocchia/open-bsp-api](https://github.com/matiasbattocchia/open-bsp-api) | ~690, Unlicense                               | Campaign messages tagged so they **don't reorder the inbox list**. Campaign sender pauses itself within plan and messaging limits. MCP server and CLI as first-class surfaces. A Claude Code plugin.          |
| [dittofeed/dittofeed](https://github.com/dittofeed/dittofeed)                     | ~3.1k, MIT                                    | Journeys and segments as code, with Git-backed versioning of templates and journeys. Embeddable journey and segment UI components for whitelabel (relevant to agencies).                                      |
| [baptisteArno/typebot.io](https://github.com/baptisteArno/typebot.io)             | ~10.8k, FSL/AGPL, maintenance mode            | Block-based flow editor UX, A/B split block, results table per bot.                                                                                                                                           |
| [formbricks/formbricks](https://github.com/formbricks/formbricks)                 | ~13.5k, AGPL plus ee                          | Action and trigger model for on-site widgets, recontact limits, targeting by attributes.                                                                                                                      |
| [n8n-io/n8n](https://github.com/n8n-io/n8n)                                       | very large, Sustainable Use License (not OSI) | A WhatsApp node and trigger. An **n8n community node for Nudgely** would be a cheap integration surface.                                                                                                      |
| ZeroMsg, wacrm, WapiKit                                                           | small, MIT or unknown                         | Simple Cloud API broadcast and inbox apps. Nothing beyond what we have. WapiKit looks stale (last synced 2024).                                                                                               |
| OpenWA, MultiWA, Evolution API, Baileys                                           | –                                             | **Unofficial WhatsApp Web clients, with ban risk.** Do not use or recommend them. Brands may ask for them, so the "import existing account" item should steer to the official coexistence onboarding instead. |

## New feature ideas from this research

1. **"Void" variant for pop-ups and journeys.** A built-in no-show or no-send arm, so every widget and journey can report true lift (Mautic and Leuchtfeuer, GrowthBook).
2. **Quiet hours per contact timezone, and a "send by" cut-off,** as the base layer under G5 (ThirdSet bundle).
3. **Auto-translate in the inbox,** with the original text shown and a choice of script. Chatwoot's pattern, and high value for India.
4. **Macros and SLA timers in the inbox** (Chatwoot).
5. **A coupon pool table shared by G2, G7 spin prizes and recovery journeys,** with redemption tracked from order webhooks. This makes attribution exact.
6. **Bid by value with `per_message_bid_multiplier`.** Combine G6 and P(alive) scores with Meta's max price, so the budget goes to likely buyers.
7. **An n8n community node and Shopify Flow connector** as low-cost integration surfaces next to MCP.
8. **A landing-page speed warning** from the gap between clicks and `landing_page_view` events.
9. **Publish all reviews and route low ratings to support.** Avoids review-gating law (FTC in the US, India IS 19000) while still catching unhappy customers.
10. **Watch for a Cloud API marketing cut-off (13 Oct 2027, unverified).** If confirmed, the move to the Marketing Messages API becomes a must-do with a fixed date.
