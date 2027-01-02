# Fact check of the code (2 January 2027)

Every place in the code marked "check this against the official source" was checked by four agents,
using official sources only (Meta developer docs, shopify.dev, TRAI, CERT-In, MeitY/PIB, GST
Council, Google RBM, MSG91, Sarvam). Confirmed places now say `(checked 2 Jan 2027: <source>)`.
Detailed tables: [WhatsApp core](whatsapp-core.md), [ads, groups and Instagram](ads-groups-instagram.md),
[Shopify](shopify.md), [India rules and vendors](india-rules-vendors.md).

| Area                            | Places | Confirmed | Fixed | Still open |
| ------------------------------- | -----: | --------: | ----: | ---------: |
| WhatsApp core                   |     32 |        25 |     5 |          3 |
| Ads, WhatsApp groups, Instagram |     36 |        26 |     5 |          5 |
| Shopify                         |     20 |        15 |     1 |          4 |
| India rules and vendors         |     23 |        15 |     4 |          4 |

Some lines that matched the search were not claims (the `META_WEBHOOK_VERIFY_TOKEN` variable and
the sign-up `VERIFY_FIRST` message), so the totals are smaller than the raw count.

## Fixes that changed behaviour

1. **WhatsApp signup (Embedded Signup v5) failed every time**: Meta's v5 finish message sends
   `messaging_account_ids`, not `waba_id`. Now read in that order.
2. **India utility and authentication prices were too high** (₹0.145 → ₹0.115 per message, Meta's
   rate card from 1 Oct 2026, unchanged 1 Jan 2027). Estimates, markup and group costs follow.
3. **Instagram DM limit is 1,000 bytes, not letters**: Hindi messages are checked by bytes now.
4. **Shopify install/admin links with special characters were refused**: the query signature now
   URL-encodes values like Shopify's own library (it failed closed, so it was never a hole).
5. **Voice agent call-recording language**: only languages Meta lists are sent; others use English.
6. **WhatsApp Forms dropdown labels** are limited to 20 characters (Meta's limit, was 30).
7. **Click ids from Meta ads**: `fbclid` is read first.
8. **WhatsApp group errors** are shown in plain words.
9. **RCS Unsubscribe button** now withdraws SMS/RCS offers consent, like replying STOP.
10. **Shopify overlap credit** counts renewals from Shopify's real renewal date (migration 116).
11. RCS expiry events read `phoneNumber`; a Shopify message no longer says a fixed fee is required.

## Still open (need a live account, the provider's support, or a CA)

- **Meta:** minimum daily ad budget in ₹, audience size before delivery, whether a CTWA video
  ad needs a link, the WhatsApp Status identity id, group create reply and picture field, the ₹
  service rate after the free tier, sticker size, some template text limits, error codes 138039
  and 139000–139004. Meta's invite template takes a `group_id` parameter we don't send yet.
  Ad insights and the group free tier use the account's time zone (we assume IST).
- **Shopify:** whether App Pricing apps can add a usage charge; GST on Shopify-collected charges;
  the 1 MB webhook body cap is ours (consider 5 MB); deprecated fields to move off before the next
  API version; COD gateway names on real Indian orders; optional usage-only outcome plans.
- **India:** MSG91 `PE_ID` and report codes; 6-digit vs 6-letter promotional headers; GST SAC
  998314 and place of supply (CA); Pipecat + Sarvam together needs a live call; TRAI's Third
  Amendment (Sep 2026) asks that automated calls be declared to the operator.
- **Good to know:** our 7-day erasure target is stricter than the DPDP Rules (up to 90 days, from
  about May 2027); CERT-In's 6-hour incident report is confirmed.
