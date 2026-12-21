# Gap analysis: Nudgely against Indian WhatsApp marketing tools (December 2026)

Desk research on what Indian D2C brands expect from a WhatsApp and email engagement tool, compared
with what Nudgely has built. Competitors looked at: Interakt, WATI, AiSensy, Gallabox, DoubleTick,
Bik and similar tools. Pricing and policy facts come from Meta's pages where possible. Figures
marked _unverified_ could not be checked against Meta's own rate card.

## What changed on WhatsApp in 2025–2026

- **Per-message pricing** since 1 July 2025 (no more 24-hour conversation charges).
- **India rates**: marketing ₹0.8631 per message from 1 January 2026; utility and authentication
  about ₹0.115–0.145 (_unverified_; the code plans with ₹0.145).
- **Service messages** (replies within 24 hours of the customer's message) are free until
  30 September 2026. From 1 October 2026 each number gets 1,000 free a month, then they are charged.
  Utility templates sent inside the window are also charged from that date.
- **INR billing**: Indian accounts must move to rupee billing by 31 December 2026.
- **Messaging limits** apply per business portfolio since October 2025: 250 → 2,000 → 10,000 →
  100,000 → unlimited new people per rolling 24 hours.
- **Blue checkmark**: the Official Business Account badge is now a blue checkmark (it was the
  green tick).

Sources: [Meta pricing](https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing),
[Meta messaging limits](https://developers.facebook.com/documentation/business-messaging/whatsapp/messaging-limits),
[Meta official business accounts](https://developers.facebook.com/documentation/business-messaging/whatsapp/official-business-accounts/),
[Business Standard on the October 2026 change](https://www.business-standard.com/world-news/whatsapp-business-pricing-changes-from-today-what-indian-firms-should-know-126100100165_1.html).

## Blue tick (Official Business Account): facts used in the in-app guide

- Eligible: follows the Business Messaging Policy; at least 30 days on the platform; Business
  Verification done; two-step verification on; approved display name.
- Not eligible: employee or test numbers, and numbers on the WhatsApp Business app.
- Apply in WhatsApp Manager → Phone numbers → the number → Profile → Official business account →
  Submit request. There is no API to apply; status can be read with
  `GET /{phone-number-id}?fields=official_business_account` (`oba_status`).
- Notability: up to five links to organic press coverage. Paid PR does not count.
- Rejected requests can be resubmitted after 30 days. Common reasons: not enough organic press, paid
  PR, a display name that does not match the brand, missing verification or two-step verification,
  under 30 days on the platform.
- Meta Verified for business is a separate paid subscription with a badge (about ₹639 a month for
  WhatsApp in 2024; availability for API numbers _unverified_).

## Gaps, by priority

✅ = built in this round. The rest are listed in the build plan.

### P0: expected by most merchants

| Gap                                                                 | Status                                                                   |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Ready-made template library                                         | ✅ 45 templates, including Hindi and Hinglish                            |
| AI agent with memory and handover, Hindi and Hinglish               | ✅ AI assistant (knowledge base, memories, human handover)               |
| Premade flow library                                                | ✅ 13 playbooks (added review, NPS, cross-sell, replenishment, win-back) |
| Retargeting campaigns (not read, not clicked, not bought)           | ✅ Campaign follow-ups                                                   |
| Messaging limit and quality shown, big sends warned                 | ✅ Review warns above the tier limit; quality shown on Channels          |
| Visual flow builder                                                 | Build plan step 9                                                        |
| Catalog sync and product messages (single, multi-product, carousel) | Not built                                                                |
| Carousel, limited-time-offer and coupon-code templates              | Not built (the template builder has text, media and buttons)             |
| Per-message cost estimate at the new India rates                    | Shown on campaign review; INR billing in step 8                          |

### P1

- In-chat payments: India Payments API (`order_details` with Razorpay, PayU and others) or
  payment links (step 5 builds links).
- WhatsApp Flows (in-chat forms for leads, bookings, address capture).
- Sending to a CSV without importing contacts first; A/B tests; recurring and drip campaigns.
- Click-to-WhatsApp ads (messages in the free entry-point window are not charged, up to 7 days).
- Website opt-in tools: chat widget, QR code, wa.me links and pop-ups.
- Marketing Messages API (formerly MM Lite) for better delivery of marketing templates.

### P2

- Inbox: assignment rules, canned replies, notes, SLA timers, agent reports, mobile app or PWA.
- Integrations: WooCommerce, Shiprocket (NDR), Google Sheets, Zapier, CRMs, Instagram DMs, SMS
  fallback.
- Birthday, back-in-stock and price-drop journeys (need a birthday field, a daily schedule and
  inventory or price webhooks).
- A chatbot menu (track order, returns, FAQ, talk to a person) with interactive list messages. The
  AI assistant covers these questions today, but not with tap-to-choose menus.
- WhatsApp calling.

## Premade flows competitors ship

WISMO (where is my order), returns, exchanges and refunds, FAQ bot, lead qualification, booking,
NPS and CSAT, reviews, COD confirmation and address check, COD-to-prepaid, cart recovery,
back-in-stock, price drop, win-back, birthday, replenishment, cross-sell, product quiz, flash sale,
NDR rescheduling. Nudgely now covers 11 of these with playbooks or the AI assistant.
