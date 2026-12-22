# Meta / WhatsApp platform capabilities for Indian businesses (2025–2026) and competitor support

Research date: 2026-12-22. Baseline: Nudgely already has Cloud API template send, webhooks, template sync, text replies in the inbox, and Razorpay payment links.
Labels: "[Meta doc]" means a primary source. "[3P]" means a third-party blog or vendor doc. "UNVERIFIED" means it comes from background knowledge or vendor marketing with no primary citation found in this pass. Budget limit: about 15 tool calls, so several Meta pages were seen only as search snippets. Those are marked.

## 1. WhatsApp Flows (Flow JSON, data exchange endpoint, encryption, use cases)

### Takeaway

Flows are native multi-screen forms inside WhatsApp, defined in Flow JSON. Static flows need no backend. Dynamic flows call a business "data endpoint" that must do RSA-OAEP plus AES-GCM encryption, answer health pings and validate signatures. Nudgely has none of this, and it is the base for lead forms, appointment booking and address or preference capture.

### Cited Findings

- The endpoint receives `encrypted_flow_data`, `encrypted_aes_key` and `initial_vector`. You decrypt the AES key with RSA/ECB/OAEPWithSHA-256AndMGF1Padding to get a 128-bit AES key, then decrypt the payload with AES-GCM; the 16-byte tag is appended to the ciphertext. For the response, flip every byte of the IV (XOR 0xFF), encrypt with the same key, and return Base64 plain text — [Meta doc: Implementing your Flow endpoint](https://developers.facebook.com/documentation/business-messaging/whatsapp/flows/guides/implementingyourflowendpoint)
- You generate a key pair and upload the public key, which Meta signs. Re-upload after re-registering a number or on `public-key-missing` / `public-key-signature-verification` alerts. **Solution Partners should "use a dedicated endpoint and an encryption key pair for each Messaging account"**, which matters for a multi-brand SaaS — [Meta doc](https://developers.facebook.com/documentation/business-messaging/whatsapp/flows/guides/implementingyourflowendpoint)
- Actions are `INIT` (flow opened), `data_exchange` (screen submitted or on-select-action), `BACK` (with `refresh_on_back`) and `ping` (health check; reply `data.status: "active"`). To complete, return `screen: "SUCCESS"` with `extension_message_response.params.flow_token`. Return HTTP 421 when decryption fails. Send an optional `error_message` for bad input — [Meta doc](https://developers.facebook.com/documentation/business-messaging/whatsapp/flows/guides/implementingyourflowendpoint)
- Requests carry `X-Hub-Signature-256` (HMAC-SHA256 with the app secret). `flow_token_signature` is an HS256 JWT and needs Flow version ≥ 7.3 and `data_api_version` ≥ 4.0. Meta requires reliability and performance and points to the Flows Health and Monitoring guide; no numeric latency figure was on the page — [Meta doc](https://developers.facebook.com/documentation/business-messaging/whatsapp/flows/guides/implementingyourflowendpoint)
- Meta recommends skipping the endpoint (`navigate`) when the data is already known, to cut latency — [Meta doc](https://developers.facebook.com/documentation/business-messaging/whatsapp/flows/guides/implementingyourflowendpoint)
- Gallabox lists WhatsApp Flows support — [3P: jogi.ai comparison](https://www.jogi.ai/blog/whatsapp-api-platforms-compared.html)

### Inferences

- Simplest MVP: static Flows (lead form, feedback, appointment-request) sent as a flow-type interactive message or a template button, with the completed response (`nfm_reply` in the webhook) parsed into contact fields. Dynamic slot-booking needs the encrypted endpoint, with one key pair per brand WABA.
- Flows can stand in for typed address capture (COD to prepaid, delivery address confirmation) in Nudgely's Shopify flows.

### Gaps

- Not verified in this pass: the current Flow JSON version number, the full component list, the Flow builder or Flows API endpoints (`/flows`, publish, preview), whether Flows templates carry an extra charge, and Meta's p90 endpoint-latency target.
- Competitor Flows support was not confirmed beyond Gallabox. UNVERIFIED: Interakt, WATI, AiSensy, Gupshup and DoubleTick market "WhatsApp Forms/Flows".

## 2. Payments in India, catalogs, MPM/SPM, cart (order) messages

### Takeaway

Meta's Payments API for India lets a business send `order_details` ("review and pay") messages, paid through a linked gateway (Razorpay, PayU, Billdesk, Zaakpay) or UPI intent. There is also a newer "Enhanced Payment Links" mode that puts Razorpay, PayU or Cashfree links inside templates. Nudgely's plain Razorpay links are the weakest form of this. In-chat order_details, payment-status webhooks and catalog/cart messages are the gaps.

### Cited Findings

- Deep-integration (in-chat checkout) mode is "currently supported for Razorpay, PayU, Billdesk, and Zaakpay only". Older Cloud API pages listed only Razorpay and PayU — [Meta doc: Payments API India overview](https://developers.facebook.com/documentation/business-messaging/whatsapp/payments/payments-in/overview) (search snippet)
- In Enhanced Payment Links (EPL) mode, Razorpay, PayU or Cashfree links go into a message template. Razorpay needs no allowlisting; PayU and Cashfree do — [Meta doc overview](https://developers.facebook.com/documentation/business-messaging/whatsapp/payments/payments-in/overview) (snippet); [Meta doc: payment links](https://developers.facebook.com/documentation/business-messaging/whatsapp/payments/payments-in/payment-links/)
- The `order_details` interactive message uses `configuration_name` to match the linked gateway account. Razorpay `notes` / `receipt` and PayU UDF fields can be passed through. Payment configurations are created with a POST to the WABA `payment_configuration` endpoint, where `provider_name` is one of `upi_vpa`, `razorpay`, `payu` or `zaakpay` — [Meta doc: payment gateway](https://developers.facebook.com/documentation/business-messaging/whatsapp/payments/payments-in/pg) (snippet)
- UPI intent with dynamic VPA is supported — [Meta doc: UPI intent dynamic VPA](https://developers.facebook.com/documentation/business-messaging/whatsapp/payments/payments-in/upi-intent/dynamic-vpa/)
- Merchants reconcile gateway transactions to orders via `reference_id` — [3P: Razorpay blog](https://razorpay.com/blog/?p=27067)
- Product carousel interactive messages exist for catalogs — [Meta doc: interactive product carousel](https://developers.facebook.com/documentation/business-messaging/whatsapp/catalogs/interactive-product-carousel-messages/)
- One comparison says AiSensy supports payments via UPI and card inside WhatsApp — [3P: AiSensy-related comparison](https://m.aisensy.com/blog/best-whatsapp-marketing-softwares/). DoubleTick pairs Shopify with its QuickSell catalogue — [3P](https://chatmitra.com/doubletick-alternative/)

### Inferences

- Upgrade path for Nudgely: (a) EPL payment-link templates with Razorpay (no allowlist) are a quick win; (b) full `order_details` plus the `payment` status webhook for COD-to-prepaid; (c) catalog sync (Shopify to Meta Commerce catalog), then single-product and multi-product messages and handling of inbound `order` (cart) messages.

### Gaps

- The full order_details JSON schema, the payment status webhook fields and the onboarding steps (Payment configuration in WhatsApp Manager) were not fetched. Meta's SPM/MPM and catalog docs were not fetched in this pass. UNVERIFIED from background knowledge: MPM allows up to 30 products in up to 10 sections; SPM shows one product; the customer's cart arrives as an `order` webhook message.
- Competitor support for native WhatsApp Pay, beyond the AiSensy claim, is unverified. UNVERIFIED: Interakt and Gupshup advertise WhatsApp Pay and catalog checkout; Bik advertises in-WhatsApp checkout for Shopify.

## 3. Click-to-WhatsApp ads, Conversions API for Business Messaging, Marketing Messages API (MM API)

### Takeaway

CTWA ads open a free entry point window; Meta's page now says it lasts up to 7 days (72 hours was the older figure). Inbound messages from ads carry a `referral` object with `ctwa_clid`, which can be sent back to Meta as Purchase or Lead events through the Conversions API for Business Messaging. Separately, Meta's MM API for WhatsApp, GA since 19 Nov 2025, is becoming the **mandatory** route for marketing templates: Cloud API marketing stops for new accounts on 13 Apr 2027 and for everyone on 13 Oct 2027. This is the most urgent platform change for Nudgely.

### Cited Findings

- Free entry point: "The FEP window may remain open for up to 7 days", for CTWA ad conversations on Android or iOS — [Meta doc: Pricing](https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing/)
- `ctwa_clid` is required for Conversions API business-messaging events. It is omitted for messages from ads in WhatsApp Status — [Meta doc: CAPI for Business Messaging](https://developers.facebook.com/documentation/ads-commerce/conversions-api/business-messaging) (snippet)
- Payload: `action_source: business_messaging`, `messaging_channel: whatsapp`, `user_data.ctwa_clid`, with currency and value in `custom_data`. Events must belong to a dataset. The token needs `whatsapp_business_management` and `whatsapp_business_manage_events`. Meta does not deduplicate. Supported events per Meta's FAQ: lead submitted and purchase — [Meta doc](https://developers.facebook.com/documentation/ads-commerce/conversions-api/business-messaging) (snippet); a third party lists also QualifiedLead and AddToCart — [3P: Zernio](https://docs.zernio.com/whatsapp/send-whatsapp-conversion) (conflict)
- An Automatic Events API / `automatic_events` webhook reports detected purchase and lead events with `ctwa_clid` — [Meta doc: Automatic Events API](https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/automatic-events-api); [webhook ref](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/automatic_events)
- MM API: "an API for sending marketing messages on WhatsApp that optimizes delivery to reach more of the people most likely to find your messages relevant". Benefits: optimized delivery (more reads and clicks in testing), performance benchmarks against similar businesses, tailored recommendations, automatic creative optimizations (testing), GIFs, and message TTL. It uses the same billing model as Cloud API and reuses existing numbers and templates — [Meta doc: MM API overview](https://developers.facebook.com/documentation/business-messaging/whatsapp/marketing-messages/overview)
- Timeline: GA 19 Nov 2025; sunset announced 13 Oct 2026; new accounts can't send marketing on Cloud API from 13 Apr 2027; "After [13 Oct 2027], sending marketing messages on Cloud API will produce an error". Utility, auth, service and Calling stay on Cloud API. Integration typically takes about 2 weeks — [Meta doc](https://developers.facebook.com/documentation/business-messaging/whatsapp/marketing-messages/overview)
- India evidence: Meta's A/B test on about 12M marketing messages from Indian advertisers (Jan 2025) found more high-engagement messages delivered (third parties quote up to 9%) — [Meta doc footnote](https://developers.facebook.com/documentation/business-messaging/whatsapp/marketing-messages/overview); [3P](https://www.watsberry.com/resources/whatsapp-marketing-messages-api-max-price)
- India is not on the optimisation exclusion list (EEA, UK, JP, KR, NG, ZA, TH) — [3P developer guide](https://startmessaging.com/blog/marketing-messages-api-whatsapp-developer-guide) (Meta's geo page not fetched)
- Related: from 6 Apr 2026 businesses could switch off marketing on Cloud API (error 131063). A max price per marketing message entered limited beta on 15 May 2026. Portfolio pacing for large batches arrived 8 Dec 2025 — [3P: Manifest changelog digest](https://blog.getmanifest.ai/whatsapp-business-api-updates-2026/)
- Meta's conversion measurement for MM API — [Meta doc: measure conversion](https://developers.facebook.com/documentation/business-messaging/whatsapp/marketing-messages/measure-conversion/)
- Competitors: AiSensy lets users create and run FB/IG CTWA ads in-platform and from its mobile app — [AiSensy help](https://wiki.aisensy.com/en/articles/11502543-how-to-set-up-click-to-whatsapp-ads-in-aisensy). Interakt is described as having an ad launcher that sends conversion data back to Meta, and Gallabox as having CAPI ad attribution from its Essential plan — [3P comparisons](https://codingclave.com/blog/wati-vs-interakt-vs-aisensy-2026) (unverified vendor claims)

### Inferences

- Nudgely must (1) build a `/marketing_messages` send path and an MM API terms/onboarding flow per brand before April 2027; (2) store `referral` and `ctwa_clid` on contacts from webhooks; (3) send Shopify or Razorpay purchases back via CAPI as revenue attribution for CTWA ads, which competitors already market.

### Gaps

- Exact MM API endpoint path and payload differences (e.g. `optimization_spec`, `marketing_lite` billing label) were not confirmed on Meta pages; third-party sources mention them ([3P](https://richautomate.in/blog/whatsapp-marketing-messages-api-optimization-spec-india-2026)). The partner onboarding API for MM Lite exists — [Meta reference](https://developers.facebook.com/documentation/business-messaging/whatsapp/reference/business/whatsapp-business-partner-onboarding-to-mm-lite-api) — but was not read.
- Which competitors already route through MM API is unknown.

## 4. Embedded Signup, coexistence, multi-solution conversations, Tech Provider path

### Takeaway

A public self-serve multi-brand panel needs Embedded Signup (now v4; v2 deprecated 15 Oct 2026) and Tech Provider status. Coexistence (launched Feb 2025) lets SMBs keep the WhatsApp Business app on the same number, which matters a lot for Indian SMB acquisition.

### Cited Findings

- Tech Provider onboarding is a dashboard checklist starting with business verification; App Review is part of it — [Meta doc: Become a Tech Provider](https://developers.facebook.com/documentation/business-messaging/whatsapp/solution-providers/get-started-for-tech-providers) (snippet); [Twilio guide](https://www.twilio.com/docs/whatsapp/isv/tech-provider-program/integration-guide)
- After Embedded Signup the provider exchanges the returned code for a business token. Billing must be set up before customers can send — [Meta doc: onboarding as a Tech Provider](https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-customers-as-a-tech-provider) (snippet)
- Hosted Embedded Signup (no custom JS) requires Solution Partner or Tech Provider status. Coexistence uses `signup_type: coexistence` or the coexistence config. The customer needs the latest WhatsApp Business app version and the number must not be linked to a Facebook Page. Number registration is skipped in coexistence — [Meta doc: Hosted ES](https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/hosted-es.md); [Meta doc: Business app login](https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/whatsapp-business-app-login/) (snippets)
- Dates: coexistence launched 11 Feb 2025, expanded 23 Oct 2025, fixed throughput of 20 mps, some app features (broadcast lists) disabled. Multi-solution conversations went to open beta 1 Jul 2025. Embedded Signup v4 arrived 8 Oct 2025. ES v2 is deprecated 15 Oct 2026. Messaging limits moved to the portfolio level 7 Oct 2025 (new portfolios get 250 unique users per 24h) — [3P: Manifest digest](https://blog.getmanifest.ai/whatsapp-business-api-updates-2026/)
- Multi-partner solutions docs — [Meta doc](https://developers.facebook.com/documentation/business-messaging/whatsapp/solution-providers/multi-partner-solutions/)
- INR billing applies to Solution Providers and directly integrated businesses whose Sold-To is India (from 1 Jan 2026). They must migrate to INR by 31 Dec 2026, and non-INR accounts stop delivering from 1 Jan 2027 — [Meta doc: Pricing](https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing/)

### Inferences

- **Urgent (dated 1 Jan 2027):** if Nudgely or its brands pay Meta directly, the WABA credit lines must be in INR or messages stop.
- Tech Providers have customers pay Meta directly (card on WABA). Taking a credit line and reselling needs Solution Partner status or a partner arrangement (UNVERIFIED from background; check the Meta solution-providers overview).

### Gaps

- Tech Provider checklist items (app review permissions `whatsapp_business_management` and `whatsapp_business_messaging`, access verification, 200-customer/10-number limits before review) are UNVERIFIED; the Meta page was not fully fetched.
- Competitors: all seven are BSPs or Tech Providers offering Embedded Signup (UNVERIFIED). Coexistence support is advertised by WATI and others (UNVERIFIED).

## 5. Interactive messages and template types

### Takeaway

Beyond text and templates, the Cloud API supports list messages, reply buttons, CTA-URL, location request, media and product carousels, flows, and (India) address messages. Templates now include carousel, limited-time offer (LTO), coupon code, and authentication with one-tap/zero-tap autofill. Nudgely's pending task #21 (interactive chatbot menu) covers only part of this.

### Cited Findings

- Interactive media carousel: 2–10 cards, body text required, each card has a URL button or a quick-reply button, `type: interactive` with carousel — [Meta doc: interactive media carousel](https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/interactive-media-carousel-messages/) (snippet)
- LTO templates: expiration and countdown timer for offer codes; MARKETING category only; no footer; WhatsApp Web and desktop users see an unsupported notice; offer text max 16 chars — [Meta doc: LTO templates](https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/marketing-templates/limited-time-offer-templates/) (snippet)
- Coupon code templates are listed as a marketing template type (copy-code button) — [Meta doc: marketing templates](https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/marketing-templates/); [3P: 360dialog](https://docs.360dialog.com/docs/resources/templates/limited-time-offer-templates)
- Since 9 Apr 2025, utility templates Meta judges to be marketing are approved as marketing — [3P digest](https://blog.getmanifest.ai/whatsapp-business-api-updates-2026/)

### Inferences

- Priority order for Nudgely: reply buttons and list (chatbot menu), CTA-URL, carousel and LTO/coupon templates in the template builder, auth OTP templates (copy code / one-tap) for brands' login, then address messages for COD flows.

### Gaps

- Address message: only a nav link "Address" in Meta docs was seen. UNVERIFIED (background knowledge): `interactive.type: address_message` is available only for India (and Singapore) numbers and returns a structured address in `nfm_reply`.
- Authentication one-tap and zero-tap autofill (Android only, needs app package and signature hash) is UNVERIFIED in this pass.
- Location request message (`location_request_message`) is UNVERIFIED in this pass.

## 6. Calling API, typing indicators, Groups API, usernames and BSUID

### Takeaway

Business Calling (GA 15 Jul 2025) allows free user-initiated calls and paid business-initiated calls (India not excluded). BSUIDs appear in webhooks from about April 2026, and usernames were reservable 29 Jun 2026. A webhook parser that assumes `from` is always a phone number will break. India's government reportedly asked Meta to hold usernames.

### Cited Findings

- Calling: user-initiated calls work wherever Cloud API is available, and "Meta doesn't charge for these calls". Business-initiated calls are billed separately and need a user permission request (1 per day / 2 per week; revoked after 4 unanswered calls). They are available wherever Cloud API is, except the US, Canada, Egypt, Vietnam and Nigeria. The number must be on Cloud API (not the app) with a messaging limit ≥ 2,000. Signaling is via Graph API plus `calls` webhook with WebRTC media, or SIP. The codec is OPUS (PCMA/PCMU also) — [Meta doc: Calling](https://developers.facebook.com/documentation/business-messaging/whatsapp/calling/)
- Calling GA 15 Jul 2025. Feedback-based calling restrictions began 27 Jan 2026. Calling rate cards took effect 1 Apr 2026. Groups API launched 6 Oct 2025 — [3P digest](https://blog.getmanifest.ai/whatsapp-business-api-updates-2026/)
- BSUID: Meta documents business-scoped user IDs. Where a request accepts both phone and BSUID, the phone number takes precedence. Calling payloads include `user_id`, `from_user_id` and `to_user_id` — [Meta doc: BSUIDs](https://developers.facebook.com/documentation/business-messaging/whatsapp/business-scoped-user-ids/) (snippet)
- When a user adopts a username, their phone number may no longer appear in webhooks; the BSUID field is required from June 2026 — [Twilio changelog](https://www.twilio.com/en-us/changelog/whatsapp-usernames--new-business-scoped-user-id--bsuid--field-re)
- India: the government reportedly asked Meta on 1 Jul 2026 not to launch usernames pending consultation — [3P](https://chatmitra.com/blog/whatsapp-username/) (UNVERIFIED single source)
- WATI lists calling as a channel and has a usernames guide — [3P](https://blueticks.co/blog/whatsapp-business-api-alternatives); [WATI blog](https://www.wati.io/en/blog/whatsapp-business-usernames/)

### Inferences

- Nudgely should add a `bsuid` column to contacts now and key webhook identity on it with phone as fallback. Calling (a click-to-call button and a WebRTC softphone in the inbox) is a differentiator few Indian SMB tools have shipped.

### Gaps

- Typing indicators: no source fetched. UNVERIFIED (background): since about 2025, the mark-as-read call accepts `typing_indicator: {type: "text"}`, shown for up to 25s.
- India calling price per minute: not fetched.
- Groups API details (size limits, eligibility) not fetched.

## 7. Instagram DM / Messenger, RCS in India, DLT SMS

### Takeaway

Competitors (WATI, Interakt, Gallabox, Bik) bundle Instagram DM automation. RCS in India is commercially live through Jio (now including iPhones) and Airtel with Google. These are optional channel expansions for Nudgely, not urgent.

### Cited Findings

- WATI, Interakt and Gallabox list Instagram alongside WhatsApp; AiSensy and DoubleTick are WhatsApp-only — [3P](https://blueticks.co/blog/whatsapp-business-api-alternatives)
- Jio RCS pricing from 1 Sep 2026: marketing ₹0.27–0.30, transactional ₹0.25, OTP ₹0.11–0.16 per message, replacing a ₹0.08–0.10 flat rate. Operators set prices. Covers iPhones with Apple — [Inc42](https://inc42.com/buzz/jio-introduces-new-rcs-business-messaging-rates-for-iphone-users-in-india/); [MEF](https://mobileecosystemforum.com/2026/09/14/jio-bring-rcs-business-messaging-to-iphones-in-india/)
- Airtel RCS on Google's platform at about ₹0.11 per message with an 80:20 revenue share — [Angel One](https://www.angelone.in/news/market-updates/airtel-and-google-partner-to-bring-rcs-messaging-to-india)
- India RCS adoption up 108% per Infobip — [Infobip](https://www.infobip.com/news/indias-rcs-adoption-surges-108-percent)
- SMS requires DLT registration in India — [3P provider guide](https://dmsv2.nxccontrols.in/blog/top-10-rcs-api-providers-in-india-for-business-messaging-2026)

### Inferences

- An SMS (DLT) fallback for OTP or COD confirmations, through a provider like MSG91 or Gupshup, is a cheaper add-on than RCS.

### Gaps

- Instagram Messaging API (Private Replies for comment-to-DM, the 24h window, `instagram_manage_messages` / Instagram Login permissions) was not fetched; UNVERIFIED. Whether RCS needs DLT template registration in India is unclear (sources conflict or say nothing).

## 8. Pricing changes 2025–2026 (India)

### Takeaway

Pricing moved to per message on 1 Jul 2025. Utility inside the service window became free on 1 Jul 2025 but is **charged again from 1 Oct 2026**. Service messages are charged beyond 1,000 free per number per month from 1 Oct 2026. India's marketing rate rose on 1 Jan 2026. INR billing must be in place by 31 Dec 2026.

### Cited Findings

- "Effective July 1, 2025 – Meta charges on a per-message basis". Service messages were free from 1 Nov 2024; from 1 Oct 2026 every number gets "a free tier of 1,000 service messages per month". Utility in the customer service window was free from 1 Jul 2025, and from 1 Oct 2026 the status webhook pricing type changed from `free_customer_service` to `regular`. Volume tiers for utility and auth were introduced 1 Jul 2025, with tier webhooks from 1 Oct 2025. India marketing rate went "Higher" on 1 Jan 2026. On 1 Jan 2027 the USD card decreases India rates while the INR card is unchanged. FEP window is up to 7 days — [Meta doc: Pricing](https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing/)
- Service messages beyond the free 1,000 are charged at the recipient country's utility rate — [3P digest](https://blog.getmanifest.ai/whatsapp-business-api-updates-2026/)
- India rates cited by a December 2026 tracker: marketing ₹0.8631 and utility ₹0.1150 per delivered message (pre-GST) — [3P](https://productgrowth.in/tools/engagement/whatsapp-business-platform/)
- Failed messages are not charged; utility and auth tiers aggregate across the portfolio — [3P digest](https://blog.getmanifest.ai/whatsapp-business-api-updates-2026/)
- Competitor markups (conflicting): Interakt about 12% or ₹0.958 per marketing message, AiSensy ₹1.09, DoubleTick ₹0.99, WATI about 20% — [3P](https://www.jogi.ai/blog/whatsapp-api-platforms-compared.html); [3P](https://dmly.io/interakt-alternatives/)

### Inferences

- Nudgely's cost estimator and wallet logic must charge service and utility replies after the 1,000 free per number. It should read `pricing.category` and `pricing.type` from status webhooks rather than hardcoding rules.

### Gaps

- India authentication and auth-international rates in INR were not captured.

## Competitor support matrix (evidence level)

| Capability                           | Interakt           | WATI         | AiSensy             | Gallabox          | Bik        | Gupshup                     | DoubleTick               |
| ------------------------------------ | ------------------ | ------------ | ------------------- | ----------------- | ---------- | --------------------------- | ------------------------ |
| CTWA ads manager / CAPI              | Claimed (3P)       | UNVERIFIED   | Yes (own help docs) | Claimed CAPI (3P) | UNVERIFIED | UNVERIFIED                  | UNVERIFIED               |
| WhatsApp Flows                       | UNVERIFIED         | UNVERIFIED   | UNVERIFIED          | Yes (3P)          | UNVERIFIED | UNVERIFIED                  | UNVERIFIED               |
| In-chat payments (order_details/UPI) | UNVERIFIED         | UNVERIFIED   | Claimed (3P)        | UNVERIFIED        | UNVERIFIED | UNVERIFIED                  | UNVERIFIED               |
| Catalog / commerce                   | Shopify focus (3P) | Shopify (3P) | Shopify (3P)        | Shopify (3P)      | UNVERIFIED | UNVERIFIED                  | QuickSell catalogue (3P) |
| Calling                              | Not found          | Yes (3P)     | Not found           | Not found         | Not found  | UNVERIFIED                  | Not found                |
| Instagram DM                         | Yes (3P)           | Yes (3P)     | No (3P)             | Yes (3P)          | UNVERIFIED | UNVERIFIED                  | No (3P)                  |
| RCS                                  | Not found          | Listed (3P)  | Not found           | Not found         | Not found  | Yes, sells RCS (3P pricing) | Not found                |

Sources for matrix: [blueticks](https://blueticks.co/blog/whatsapp-business-api-alternatives), [jogi.ai](https://www.jogi.ai/blog/whatsapp-api-platforms-compared.html), [AiSensy help](https://wiki.aisensy.com/en/articles/11502543-how-to-set-up-click-to-whatsapp-ads-in-aisensy), [codingclave](https://codingclave.com/blog/wati-vs-interakt-vs-aisensy-2026), [chatmitra](https://chatmitra.com/doubletick-alternative/). Bik and Gupshup were not researched directly in this pass.
