# Global and Indian retention platforms: what Nudgely still lacks (27 Dec 2026)

Scope: Klaviyo, Attentive, Postscript, Omnisend, Braze, CleverTap, MoEngage, WebEngage, Netcore,
Insider, Yotpo, Okendo, Smile.io, Recharge, Gorgias, Manychat, Tidio. Also Meta's own Business AI.
Checked against README.md, docs/BUILD-PLAN.md (Phases A–E) and the two earlier research files, so
nothing below is already built or planned. Claims marked **UNVERIFIED** come only from third-party
or competitor blogs, or from search summaries whose page we could not open.

## Summary

- **The big platforms moved to AI agents and decisioning in 2026.** Klaviyo now has Composer, MCP,
  SQL in its data platform and per-profile personalisation models
  ([K:BOS, Sept 2026](https://www.klaviyo.com/newsroom/kbos-2026-headless)). Attentive, MoEngage,
  Netcore and Braze all ship "agents". Nudgely already has an AI campaign planner and an AI reply
  assistant, so agents are not the gap.
- **The real gaps are the retention basics these tools treat as standard.** Nudgely does not yet
  offer:
  - holdout groups to prove incrementality
  - a unique discount code for each customer
  - product recommendations inside messages
  - replenishment timed per product
  - send-time optimisation for each customer
  - full sign-up forms and quizzes
  - collecting reviews inside the chat
  - subscription management over WhatsApp
- **Pain points favour Nudgely's model.** The top complaints about these tools are:
  - cost at scale: about 39% of Klaviyo complaints
  - inflated attribution: about 13%
  - lock-in contracts: Attentive
  - complexity: CleverTap and WebEngage
  - weak India fit: USD billing, Klaviyo SMS not available in India, WhatsApp sold as a paid add-on

  Nudgely already bills in INR, uses click-only last-click attribution and has no contracts.
  Holdout groups would turn "honest attribution" into a selling point that can be proved.

- **New threat: Meta's own Business AI on WhatsApp.** It launched in India in July 2026. It answers
  questions and recommends products from the brand's catalog, and Meta plans to sell it inside
  WhatsApp Business Premium tiers
  ([Meta newsroom](https://about.fb.com/news/2026/05/introducing-business-ai-on-whatsapp-for-small-businesses-in-india/);
  [TechCrunch](https://techcrunch.com/2026/06/03/metas-ai-agent-for-whatsapp-business-is-now-available-globally/)).
  Nudgely's AI assistant should stand out on what Meta's agent cannot do: orders, COD, Shopify
  actions, journeys and attribution.

## Features Nudgely lacks

| Tool                                                      | Feature                                                                                                                                                                           | Why it matters for Indian D2C                                                                                                                                                                        | Source                                                                                                                                                                                                                                 |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Klaviyo                                                   | **Global holdout groups**: hold back a share of profiles from all marketing and report the lift. Needs 400k+ profiles; one holdout at a time                                      | Proves WhatsApp/email revenue is incremental rather than "would have bought anyway". Klaviyo's 400k gate leaves small and mid-size Indian brands out. Nudgely could offer it per journey at any size | [Klaviyo help](https://help.klaviyo.com/hc/en-us/articles/18138290642971), [Klaviyo blog](https://www.klaviyo.com/blog/global-holdout-groups)                                                                                          |
| WebEngage / MoEngage / CleverTap                          | Universal control group in reports (e.g. Metro Brands "250% delta vs universal control group")                                                                                    | Indian enterprise D2C buyers already expect a control-group number                                                                                                                                   | [WebEngage releases](https://webengage.com/product-updates) (case cited in search summary, **UNVERIFIED** figure)                                                                                                                      |
| Klaviyo                                                   | **Unique coupon codes for Shopify**: one code per profile from a pool, generated automatically in flows                                                                           | A static code (Nudgely's BDAY15, the welcome code) leaks to coupon sites and WhatsApp groups. Unique codes protect margin and measure redemption properly                                            | [Klaviyo help: unique coupons](https://help.klaviyo.com/hc/en-us/articles/115006155388)                                                                                                                                                |
| Klaviyo                                                   | **Personalized Send Time** (GA Q1 2026): each person gets the message at their best hour                                                                                          | WhatsApp read receipts give a strong per-person signal. Better reads also help Meta's quality rating                                                                                                 | [Klaviyo Q1 2026 updates](https://community.klaviyo.com/product-updates-and-announcements-51/klaviyo-q1-2026-product-updates-composer-launch-key-feature-releases-19146)                                                               |
| Klaviyo                                                   | **Audience Optimization**: leave out, in one click, profiles likely to unsubscribe                                                                                                | On WhatsApp the cost is blocks and reports, which drop quality rating and messaging limits. A "block-risk" filter matters more here than on email                                                    | same as above                                                                                                                                                                                                                          |
| Klaviyo                                                   | **Next Best Product** blocks in SMS/push; product feeds in email                                                                                                                  | Nudgely's cross-sell, win-back and carousel templates use fixed products. A per-customer pick lifts repeat orders                                                                                    | same as above                                                                                                                                                                                                                          |
| Attentive                                                 | **Product Affinity** (GA Sept 2026) inside AI Pro; RFM and CLV in beta                                                                                                            | Same need: pick the product for each person. Nudgely already has RFM and CLV                                                                                                                         | [Business Wire](https://secure.businesswire.com/news/home/20260921028706/en/Attentive-Releases-New-AI-Pro-and-AI-Reporting-Functionality-Helping-Brands-Turn-Customer-Signals-Into-Higher-Value-Engagement)                            |
| Postscript                                                | **Landing pages and pop-ups**: spin-to-win, quizzes, scratch-off, QR codes, short links, scroll-depth triggers, back-in-stock pop-up with A/B tests, first-page-visited targeting | Nudgely has one "Get offers on WhatsApp" pop-up. Gamified opt-in is how Indian brands grow WhatsApp lists cheaply                                                                                    | [Postscript April 2026](https://postscript.io/blog/whats-new-in-postscript-april-2026-product-updates)                                                                                                                                 |
| Omnisend                                                  | Fullscreen forms (Aug 2026), forms A/B tests, Forms API                                                                                                                           | Same as above                                                                                                                                                                                        | [Omnisend Sept 2026](https://www.omnisend.com/blog/whats-new-omnisends-september-2026-updates/), [Omnisend support](https://support.omnisend.com/en/articles/16095649-what-s-new-august-2026)                                          |
| Okendo / Gorgias                                          | **Product quizzes** (zero-party data) with API and Shopify Flow triggers; Gorgias quizzes in chat                                                                                 | Beauty, skincare and supplement brands (a large share of Indian D2C) use "find your routine" quizzes. Nudgely's WhatsApp Flows could run them in the chat                                            | [Okendo Q1 2026](https://okendo.io/releases/q1-2026-product-releases/), [Gorgias updates](https://updates.gorgias.com/labels/ai-agent,new-feature)                                                                                     |
| Reviewbit, ReWa, Commentier (Shopify apps), Okendo, Yotpo | **Reviews collected inside WhatsApp**, with photos and videos, posted to the store; incentives for photo reviews; AI review replies (Okendo)                                      | Nudgely's review playbook sends a link, and Judge.me only feeds events in. Collecting the stars and photo in the chat raises response rates, and Reviewbit charges $1.49 per photo or video review   | [Reviewbit](https://apps.shopify.com/whatsapp-reviews), [ReWa](https://apps.shopify.com/coco-whatsapp-product-reviews), [Okendo releases](https://okendo.io/product-releases/)                                                         |
| Recharge                                                  | **Concierge SMS and AI SMS agents** (May 2026): skip, swap, add to the next order and manage the subscription by text                                                             | Indian subscriptions run on UPI Autopay through apps such as Easy Subscriptions (Razorpay, Cashfree, PayU). A WhatsApp version of Concierge SMS is unclaimed ground                                  | [Recharge AI agents](https://getrecharge.com/blog/meet-the-ai-agents-powering-the-next-generation-of-subscriptions/), [Easy Subscriptions India](https://easysubscription.io/easy-subscriptions-india/) (**UNVERIFIED** vendor claims) |
| Kanal (third party for Recharge)                          | WhatsApp reminders for upcoming subscription orders                                                                                                                               | Shows demand: Recharge has no native WhatsApp                                                                                                                                                        | [Kanal](https://getkanal.com/whatsapp-integration/recharge)                                                                                                                                                                            |
| Klaviyo                                                   | **Peer and industry benchmarks** (25th/50th/75th percentile, about 100 peers)                                                                                                     | Brands ask "is a 40% cart recovery read rate good?" No Indian WhatsApp benchmark exists                                                                                                              | [Klaviyo help: benchmarks](https://help.klaviyo.com/hc/en-us/articles/360050110072)                                                                                                                                                    |
| Klaviyo                                                   | **Data warehouse import and export** (Snowflake, BigQuery, Redshift, Databricks, S3)                                                                                              | Larger Indian D2C brands keep data in BigQuery, so this is a must-have for the Scale plan                                                                                                            | [Klaviyo help](https://help.klaviyo.com/hc/en-us/articles/40939206649627), [reverse ETL blog](https://www.klaviyo.com/blog/introducing-reverse-etl)                                                                                    |
| Klaviyo / Omnisend / MoEngage                             | **MCP server and headless APIs** (Klaviyo 260+ MCP tools; Omnisend MCP for automations and forms; MoEngage MCP)                                                                   | Agencies and founders now run reports from Claude or ChatGPT. Phase E4 adds write APIs; an MCP wrapper would be cheap after that                                                                     | [Klaviyo K:BOS](https://www.klaviyo.com/newsroom/kbos-2026-headless), [Omnisend July 2026](https://support.omnisend.com/en/articles/15700809-what-s-new-july-2026)                                                                     |
| Klaviyo / Omnisend / MoEngage                             | **Ask-your-data assistant** (Klaviyo SQL in KDP, Omnisend Reports AI, MoEngage Analytics Agent)                                                                                   | Owners ask "which journey made most money in Diwali week?"                                                                                                                                           | same, plus [MoEngage Aug 2026 notes](https://www.moengage.com/docs/release-notes/product/2026/august-2026.md)                                                                                                                          |
| Braze                                                     | **Agentic Standards**: automated checks before launch against brand rules                                                                                                         | Fits the Phase E3 approval step: checks for links, offer expiry, Hindi typos and audience size before an approver signs off                                                                          | [Braze](https://www.braze.com/resources/articles/brazeai-decisioning-studio-go-product-spotlight) (**UNVERIFIED** detail)                                                                                                              |
| Postscript                                                | **Shopper AI guardrails**: urgency-tactic switches, offers the AI may use, message details showing why the AI sent it                                                             | Useful if Nudgely's AI ever sends selling messages, not only replies                                                                                                                                 | [Postscript Q3 2026](https://help.postscript.io/en/articles/15787414-q3-2026-what-s-new)                                                                                                                                               |
| Gorgias                                                   | AI Shopping Assistant that offers Shopify discount codes, uses review summaries and shows similar products in one tap; **not supported on WhatsApp**                              | Nudgely's assistant could offer an allowed code and use reviews on WhatsApp, which Gorgias cannot                                                                                                    | [Gorgias updates](https://updates.gorgias.com/labels/ai-agent)                                                                                                                                                                         |
| Klaviyo                                                   | Multi-email profiles; Customer Hub (onsite order tracking and personalised banners); Shopify Markets locale handling                                                              | Multi-store / Markets is already noted as "not yet" in the README. Listed here for completeness                                                                                                      | [Klaviyo Q1 2026](https://community.klaviyo.com/product-updates-and-announcements-51/klaviyo-q1-2026-product-updates-composer-launch-key-feature-releases-19146)                                                                       |
| Netcore.ai                                                | **Outcome-based pricing** tied to client KPIs (rebrand, July 2026)                                                                                                                | A pricing idea: "pay a % of recovered COD or carts" suits cash-strapped Indian brands                                                                                                                | [PR Newswire](https://www.prnewswire.com/apac/news-releases/netcore-is-now-netcoreai-becoming-the-first-agentic-marketing-platform-to-share-accountability-for-customer-growth-302837860.html) (no fees disclosed)                     |
| Smile.io / Okendo                                         | Paid VIP memberships; loyalty flows for redemptions, referrals and birthdays                                                                                                      | Nector covers points. Paid membership (like Nykaa Prive) is a later idea                                                                                                                             | [Okendo releases](https://okendo.io/product-releases/), [Smile news](https://news.smile.io/)                                                                                                                                           |

Not repeated here because they are already built: carousels, catalog, Flows, back in stock, price
drop, birthday, predictions (CLV, churn, next order), AI planner, Instagram comment-to-DM, RCS, SMS,
quiet hours, frequency caps, email warm-up, A/B tests, agencies, Nector, Judge.me intake.

## Pain points, ranked

1. **Cost at scale and pricing that changes under you.**
   - Klaviyo bills on active profiles (enforced from Feb 2025). Pricing is about 39% of 300 sampled
     complaints: "Klaviyo charges by the number of active profiles, not just the emails you send."
     One reviewer went from $100 to $860 a month
     ([Omnisend analysis, competitor source](https://www.omnisend.com/blog/klaviyo-reviews-research);
     [Shopify community thread](https://community.shopify.com/t/anyone-else-getting-screwed-by-klaviyos-pricing/561275)).
   - India: MoEngage Growth is estimated at about ₹4–7 lakh a year, and CleverTap at ₹7–12 lakh before
     WhatsApp charges, with WhatsApp an extra ₹1–2 lakh
     ([CampaignHQ, competitor, **UNVERIFIED**](https://blog.campaignhq.co/?p=4049)).
   - Tidio: three billing meters can push a $29 plan past $200 a month
     ([MyAskAI, **UNVERIFIED**](https://myaskai.com/blog/tidio-ai-complete-guide-2026)).
   - CleverTap reviews on G2 flag "pricing to be expensive, particularly challenging for smaller
     businesses" ([G2 compare](https://www.g2.com/compare/clevertap-vs-moengage)).
2. **Inflated attribution.**
   - About 13% of Klaviyo complaints: "the revenue is often massively inflated compared to
     GA4/Shopify attribution" ([Omnisend](https://www.omnisend.com/blog/klaviyo-reviews-research)).
   - The cause is a 5-day window that counts opens, which Apple's privacy opens inflate
     ([WeltPixel](https://weltpixel.com/blogs/news/how-to-reconcile-klaviyo-attributed-revenue-with-ga4-and-shopify)).
   - Subscription renewals get credited to emails
     ([Klaviyo community](https://community.klaviyo.com/marketing-30/revenue-attribution-is-skewed-when-using-recharge-4207)).
   - Klaviyo's own blog defends the default and offers only "Attribution Compare", not lift
     ([Klaviyo blog](https://www.klaviyo.com/blog/measure-true-marketing-impact)).
3. **Contracts and trust in billing.**
   - Attentive reviewers report 3-year terms they cannot exit, and say the contract was "extremely
     restrictive" ([Trustpilot](https://ca.trustpilot.com/review/attentive.com);
     [Shopify reviews](https://apps.shopify.com/reviews/2028104)).
   - Quarterly minimums shut out smaller brands (**UNVERIFIED**, [Toolradar](https://toolradar.com/tools/attentive)).
   - Klaviyo: about 11% of complaints are about suspensions and downgrades
     ([Omnisend](https://www.omnisend.com/blog/klaviyo-reviews-research)).
4. **Support.**
   - About 19% of Klaviyo complaints: "The chat is a bot and can't handle specific questions, and
     email support can take hours or days" ([Omnisend](https://www.omnisend.com/blog/klaviyo-reviews-research)).
   - WebEngage: "time-consuming onboarding process and support follow-ups" (24 G2 mentions)
     ([G2](https://www.g2.com/compare/moengage-vs-webengage)).
5. **Complexity.**
   - CleverTap: "steep learning curve" (29 G2 reviews) ([G2](https://www.g2.com/compare/clevertap-vs-moengage)).
   - MoEngage: initial integration was a "bit challenging"
     ([G2 reviews](https://g2.com/products/moengage/reviews?page=2)).
   - Klaviyo: about 10% of complaints.
6. **Poor India fit, with WhatsApp bolted on.**
   - Klaviyo bills in USD, and "Klaviyo SMS is not available in India"
     ([Wix listing](https://www.wix.com/app-market/klaviyo)).
   - Klaviyo needs a prepaid mobile plan for WhatsApp, and Meta enforcement cannot be appealed
     through Klaviyo ([Klaviyo help](https://help.klaviyo.com/hc/en-us/articles/40116474536347)).
   - Gorgias Shopping Assistant does not run on WhatsApp.
   - Recharge has no native WhatsApp.
   - MoEngage sells WhatsApp as an add-on.
7. **AI bots promise more than they deliver.**
   - Tidio claims 67–75% resolution; stores typically see 40–60%. A visitor who returns after a quiet
     spell starts a new thread, which uses another quota allocation
     ([MyAskAI](https://myaskai.com/blog/tidio-ai-complete-guide-2026),
     [Zipchat](https://www.zipchat.ai/blog/tidio-review); both competitors, **UNVERIFIED**).
8. **Yotpo's direction is unclear.**
   - A competitor says Yotpo sunset Subscriptions (May 2025) and SMS/email (Dec 2025). Yotpo's own
     pages still promote SMS ([Rivo, **UNVERIFIED**](https://www.rivo.io/blog/yotpo-loyalty)).
   - Merchants who used Yotpo for reviews plus SMS may be looking for a replacement.

Reddit threads did not come up in search, so the quotes above are from G2, Capterra, Trustpilot,
Shopify reviews and forums.

## Top 10 suggestions

| #   | Suggestion                                                                                                                                                                                                                                                | Effort | Why                                                                                                                                                        |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **Holdout groups and lift report**: a per-journey or campaign holdout (e.g. 5–10%) and a global holdout, showing orders and revenue for messaged vs held-out customers with a confidence range. Shown beside the existing last-click numbers              | M      | Answers pain point #2 with proof. Klaviyo gates holdouts at 400k profiles; Nudgely can offer them at any size, which fits small Indian brands              |
| 2   | **Unique Shopify discount codes per customer**: a code pool created through the Shopify Admin API, bound to `{{coupon}}` in WhatsApp coupon templates, email and journeys, with redemption tracked back to the message                                    | S      | Stops leaks of static codes (BDAY15, welcome code) to coupon sites (**UNVERIFIED** how big the leak is in India), and gives exact offer ROI                |
| 3   | **Product recommendations in messages**: "bought together", "next best product" and "similar items" for each customer from order history, filling the cross-sell, win-back and back-in-stock carousel and product-message slots                           | M      | Klaviyo Next Best Product and Attentive Product Affinity. The current cross-sell playbook uses fixed products                                              |
| 4   | **Per-product replenishment**: learn each product's typical reorder gap from orders (a 30-day face wash vs a 90-day supplement) and add a one-tap reorder or "review and pay" button                                                                      | S–M    | The replenishment playbook uses a fixed 30 days. Nudgely already has the data and in-chat pay                                                              |
| 5   | **Send-time optimisation for each contact**: pick the hour from past reads and clicks, within quiet hours; the campaign option "send at each person's best time in the next 24 h"                                                                         | S–M    | Klaviyo Personalized Send Time (GA 2026). WhatsApp read receipts are a better signal than email opens                                                      |
| 6   | **Block-risk audience filter**: score contacts likely to block or report (no reads in N sends, recent opt-out signals, high frequency) and suggest leaving them out before a big send                                                                     | S      | Matches Klaviyo Audience Optimization, but protects Meta quality rating and messaging limits, which matters more on WhatsApp                               |
| 7   | **Sign-up forms and landing pages**: spin-to-win and scratch-off, exit intent and scroll triggers, back-in-stock "notify me on WhatsApp" pop-up, a hosted landing page with QR code, A/B tests, consent text built in                                     | M      | Postscript and Omnisend ship all of this. Nudgely has one pop-up. Opt-in growth decides list size                                                          |
| 8   | **Quizzes inside WhatsApp**: product-finder and skin/hair-type quizzes built on the existing Flows, saving answers as contact fields and ending with recommended products and a code                                                                      | S–M    | Zero-party data for Okendo- and Gorgias-style quizzes, but in the channel Indian shoppers open. Uses parts already built                                   |
| 9   | **Reviews collected inside the chat**: star rating buttons, then a photo or video reply, written to Judge.me (or Shopify product reviews), with an optional reward code for photo reviews                                                                 | M      | Replaces the separate pay-per-review apps (Reviewbit $1.49 per photo review). Feeds the existing Judge.me thank-you and follow-up journeys                 |
| 10  | **Subscriptions over WhatsApp**: connect Indian subscription apps that use UPI Autopay (Easy Subscriptions, Appstle; check APIs). Send an upcoming-order reminder with skip, swap, pause and add-a-product buttons, and a failed-mandate recovery journey | M      | Recharge's Concierge SMS and AI SMS agents for India. Recharge has no WhatsApp and is US-card-centric. **UNVERIFIED**: which Indian apps expose write APIs |

Also worth tracking (not top 10):

- **Indian WhatsApp benchmarks** (anonymised read, click, cart-recovery and COD-confirm rates by
  vertical) once there are enough brands; publish a yearly report first. Effort M.
- **Warehouse export** to BigQuery or S3 for the Scale plan. Effort M.
- **MCP server** over the Phase E4 APIs. Effort S once E4 ships.
- **Automatic checks before launch** inside the E3 approval step (Braze Agentic Standards). Effort S.
- **Outcome-based pricing trial**: a % of recovered COD or carts (Netcore idea).
- **A plan against Meta Business AI**: coexist with it, and stand out on order actions and
  attribution.
