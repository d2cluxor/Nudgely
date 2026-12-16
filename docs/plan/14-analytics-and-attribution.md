# 14 — Analytics and Attribution

Owner team: Messaging (Data Engineer lead; Channel Engineer; Journey Engineer)
Status: planning document, 15 Dec 2026. **Nothing here is built.** All behaviour is planned.
Binding inputs: doc 00 (Postgres first, ClickHouse only after ~1k merchants; canonical tables `attribution_touches`, `conversions`, `daily_metrics`, `messages`, `message_events`, `message_charges`, `contact_identities`; P1 includes "attribution analytics (last-click within window)"), digest. Depends on doc 07 (message categories, purposes, skip reasons, costs), doc 08 (journeys, goals, node ids), doc 05 (SQL), doc 10 (retention, erasure), doc 13 (wallet/charges).

Tags: `[DIGEST §x][TAG]` competitor facts; `[EXT-VERIFY]` external platform behaviour (Shopify, Meta, email clients); `DEFAULT`; `ESTIMATE`; `HYPOTHESIS`; `OPEN`.

---

## 1. Principles

1. **One order, one credit.** A conversion is attributed to at most one message touch across all channels, campaigns and journeys. Revenue is never double counted.
2. **Clicks, not impressions, earn revenue by default.** A WhatsApp "read" or an email "open" alone does not earn attributed revenue in the headline number.
3. **Transactional messages never earn revenue.** Order confirmations, COD confirmations and shipping updates are excluded from attribution (the order already existed).
4. **Show the method next to the number.** Every revenue figure shows the model and window ("last click, 1 day") and the unattributed remainder.
5. **Booked vs realised.** Indian D2C has high COD return-to-origin (RTO); revenue is shown as booked at order time and realised after delivery / net of cancellations and refunds.
6. **Cost is always shown with revenue.** ROI = attributed revenue / message spend, with spend from `message_charges`.
7. **Postgres first.** Everything in P1 runs on Supabase Postgres with rollups; warehouse later (§13).

---

## 2. Event taxonomy

### 2.1 Naming and envelope

- Names: `object_action`, snake_case, past tense where it is a fact (`order_created`, `message_delivered`).
- Every normalised event (internal bus, outbound webhooks in doc 06, future warehouse) uses one envelope:

```json
{
  "event_id": "evt_01JF...",            
  "event_name": "message_clicked",
  "schema_version": 1,
  "workspace_id": "uuid",
  "occurred_at": "2026-12-15T10:21:33.120Z",
  "received_at": "2026-12-15T10:21:33.900Z",
  "source": "shortlink|meta|ses|shopify|web_pixel|platform",
  "contact_id": "uuid|null",
  "subject": { "type": "message", "id": "uuid" },
  "context": { "channel": "whatsapp", "campaign_id": null, "journey_id": "uuid", "journey_version_id": "uuid", "node_id": "n_cart1", "template_version_id": "uuid" },
  "properties": { }
}
```

- `event_id` is a ULID; idempotent on `(workspace_id, source, source_dedupe_key)`.
- Times stored in UTC; reporting day boundary = **workspace timezone** (DEFAULT `Asia/Kolkata`).

### 2.2 Event catalogue

| Domain | Event | Source → storage | Key properties | Used for |
|---|---|---|---|---|
| Commerce | `checkout_created`, `checkout_updated` | Shopify webhook → `inbound_events` → `checkouts` | checkout token, phone/email, line items, total, recovery URL | cart trigger, identity |
| Commerce | `checkout_abandoned` (derived) | sweeper (doc 08 §8.1) | abandon_after | cart journeys, recovery rate denominator |
| Commerce | `checkout_completed` | Shopify (order with checkout token) | checkout token, order id | goal, recovery |
| Commerce | `order_created` | Shopify `orders/create` → `orders`, `order_items` | order id, customer id, phone, email, total, currency, gateway, discount codes, landing site, note/cart attributes, source name | conversions |
| Commerce | `order_paid`, `order_cancelled`, `order_refunded` | Shopify `orders/paid`, `orders/cancelled`, `refunds/create` | amounts | realised revenue |
| Commerce | `fulfillment_created`, `fulfillment_status_changed` | Shopify fulfilments / fulfilment events → `fulfillments` | shipment status (in_transit, out_for_delivery, delivered, failure) [EXT-VERIFY] | shipping journeys, RTO |
| Commerce | `order_rto` (derived) | fulfilment `failure` + return / cancel after ship (heuristic, merchant-confirmable) | — | realised revenue (COD) |
| Commerce | `payment_link_paid` | gateway webhook (Razorpay/Cashfree) → `inbound_events` | order id, amount | COD→prepaid |
| Storefront | `page_viewed`, `product_viewed`, `cart_updated`, `checkout_started` | Shopify Web Pixel extension (customer events) [EXT-VERIFY] → ingress | browser id (`_pt_bid`), click token, product id | browse journey, identity stitching |
| Messaging | `message_queued`, `message_skipped` (reason), `message_sent`, `message_delivered`, `message_read`, `message_failed` (reason) | our dispatcher + Meta / SES webhooks → `messages`, `message_events` | provider ids, category, pricing | delivery metrics |
| Messaging | `message_clicked` | short-link redirect → `message_events` + `attribution_touches` | link id, bot score | CTR, attribution |
| Messaging | `email_opened` | SES/Resend open pixel → `message_events` | MPP flag | shown, never attributed |
| Messaging | `email_bounced`, `email_complained`, `email_unsubscribed` | SES/Resend | type | deliverability |
| Messaging | `message_replied`, `button_replied` | Meta inbound → `inbound_messages` | payload | COD metrics |
| Consent | `consent_granted`, `consent_withdrawn` | `consent_events` | purpose, channel, source | opt-in/out rates |
| Journey | `journey_enrolled`, `journey_step_completed` (outcome), `journey_goal_reached`, `journey_exited` | engine → `journey_enrollments`, `journey_step_runs` | node id, outcome | funnels |
| Campaign | `campaign_run_started`, `campaign_run_completed` | `campaign_runs` | audience size | campaign reports |
| Cost | `message_charge_recorded` | `message_charges` | estimated/actual amount, billed_by | ROI |
| Conversion | `conversion_attributed`, `conversion_reversed` | `conversions` | model, window, touch id, revenue | dashboards, outbound webhook |

`message_events` type enum needs the extensions requested in doc 07 §17 (`queued`, `skipped`, `deferred`, `bounced`, `complained`, `opened`, `unsubscribed`).

---

## 3. Identity resolution (contacts)

### 3.1 Identity keys

`contact_identities` rows per contact: `(workspace_id, contact_id, type, value_normalised, identity_hmac, is_primary, verified_at, source, first_seen_at, last_seen_at)`.

| Type | Normalisation | Strength | Notes |
|---|---|---|---|
| `shopify_customer_id` | `shopify:{store_id}:{id}` | Strong | One per store |
| `phone` | E.164 (`+91XXXXXXXXXX`); strip spaces, leading 0, add +91 for 10-digit Indian mobiles starting 6–9 (DEFAULT) | Strong (WhatsApp delivery proves it) | Families share phones — see conflicts |
| `email` | trim + lowercase | Strong | No Gmail dot/plus collapsing (DEFAULT) |
| `browser_id` | first-party id set by our theme app embed / pixel | Weak (device-level) | Linked to a contact only via click token or login |
| `click_token` | not an identity row; resolves to a message → contact | Deterministic link | See §4 |
| `wa_id` | WhatsApp id from Meta (usually phone digits) [EXT-VERIFY] | Strong | Map to phone |

### 3.2 Resolution order for an incoming order / checkout

```mermaid
flowchart TD
  O[order or checkout] --> A{shopify_customer_id\nmatches identity?}
  A -- yes --> C1[contact found]
  A -- no --> B{phone E.164 matches?}
  B -- yes, single --> C1
  B -- yes, multiple contacts --> M[pick most recently active,\nflag conflict]
  B -- no --> D{email matches?}
  D -- yes --> C1
  D -- no --> E{click token / browser_id\nlinked to contact?}
  E -- yes --> C1
  E -- no --> N[create new contact\n+ identities]
  C1 --> U[upsert missing identities onto contact\n- unless conflict rule blocks]
```

### 3.3 Merge rules

| Situation | Rule (DEFAULT) |
|---|---|
| Order has phone P (contact A) and email E (contact B), no Shopify id conflict | **Merge** B into A if neither has a different `shopify_customer_id`; survivor = older contact; history (messages, consents, enrollments) re-pointed; `audit_logs` `contact.merged` |
| Both have different `shopify_customer_id`s | **Do not merge**; link order to the contact matching Shopify id; record `identity_conflict` for review |
| Same phone used by two Shopify customers (family) | Do not merge; phone identity stays on the first contact; second contact gets the phone as `is_primary=false, shared=true`; WhatsApp consent is **per phone** in practice — sends dedupe per phone per journey (doc 08) |
| COD order with a different phone than the customer profile | Add phone as secondary identity, not primary; transactional messages for that order go to the **order phone** |
| Erased contact (doc 07 §11) | Identities are HMAC only → cannot be matched by value; new data creates a new contact |

Consent never merges "upwards" silently: on merge, per channel × purpose, the **more restrictive** state wins if both exist with conflict (withdrawn beats granted), and the merge itself is recorded in `consent_events` with `source=merge` (OPEN: counsel may prefer keeping latest explicit action — DEFAULT restrictive).

---

## 4. Click tracking and UTMs

### 4.1 Short links

- Domain: a PLATFORM-owned short domain (e.g. `pt.link` placeholder) and, P2, merchant custom subdomain (`go.brand.in`) for trust and DLT URL whitelisting (doc 07 §6.1).
- Each URL in a message (template URL button suffix, email links, SMS links) becomes a short link per **message × destination**: `https://{domain}/{code}` with `code` = 8–10 chars base62 random (not sequential, no PII).
- WhatsApp templates: base URL is fixed in the template (`https://{domain}/`), the code is the dynamic suffix variable [EXT-VERIFY template URL variable rules] (doc 07 §3.7.2).

### 4.2 Redirect flow

```mermaid
sequenceDiagram
  autonumber
  actor C as Customer
  participant R as Redirect edge function (Vercel, separate route in ingress)
  participant Q as queue / Trigger.dev
  participant DB as Postgres
  participant S as Shopify storefront
  C->>R: GET https://pt.link/Ab3kZ9qW
  R->>R: lookup short_links (edge cache, Redis)
  R->>Q: enqueue click {code, ts, ua, ip /24 truncated, referer}
  R-->>C: 302 to destination + UTMs + pt_ct={click_token}
  C->>S: landing page
  S->>S: theme app embed / web pixel reads pt_ct,\nstores in first-party cookie + cart attributes
  Q->>DB: message_events(clicked) + attribution_touches(click)\nbot filter applied
  Note over S,DB: at checkout, cart attribute pt_ct flows to order note_attributes [EXT-VERIFY]
```

- Redirect p99 latency target < 150 ms; DB write is async (enqueue) so redirects never wait on Postgres.
- If the queue is down, redirect still works (fail open) and click is lost — acceptable.

### 4.3 UTM convention (DEFAULT; merchant can override per journey/campaign)

| Param | Value |
|---|---|
| `utm_source` | `whatsapp` / `email` / `sms` |
| `utm_medium` | `platform_journey` / `platform_campaign` / `platform_api` |
| `utm_campaign` | journey or campaign slug (`cart-recovery`, `diwali-sale-2026`) |
| `utm_content` | node id or template key (`n_cart2`) |
| `utm_id` | journey version id or campaign run id (short) |
| `pt_ct` | click token (= short link code + random 6 chars, single-use semantics not enforced) |

Existing UTMs on the destination are preserved unless the merchant chooses override. UTMs make our traffic visible in the merchant's GA4/Shopify analytics too, so they can cross-check our numbers — part of honest reporting.

### 4.4 Bot and prefetch filtering

| Pattern | Rule | Effect |
|---|---|---|
| Email security scanners (Microsoft Defender Safe Links, Proofpoint, Mimecast etc.) clicking every link within seconds of delivery [EXT-VERIFY patterns] | Click < 10 s after `delivered` AND known scanner UA/ASN, or all links in the message clicked within 2 s | `bot_suspected = true`, excluded from CTR and attribution |
| Link preview fetchers (WhatsApp/Facebook crawler UA when a link is pasted in a body) [EXT-VERIFY UA] | UA match | excluded |
| HEAD requests | method | excluded |
| Repeated clicks same message within 30 s | dedupe | unique click counted once |

Raw clicks keep `bot_score` so rules can be re-run.

### 4.5 Click token propagation to orders

To match orders deterministically (strongest method), the click token must reach the order:
1. **Theme app embed / Web Pixel** reads `pt_ct` from the landing URL and stores it in a first-party cookie (`_pt_ct`, 7 days) and the browser id (`_pt_bid`) [EXT-VERIFY: Web Pixel sandbox cookie access; theme app embed availability on all themes].
2. On add-to-cart, the embed writes cart attribute `_pt_ct` via the Ajax Cart API; cart attributes become order `note_attributes` [EXT-VERIFY; checkout extensibility may restrict this — fallback below].
3. Fallback: order `landing_site` (contains UTMs and `pt_ct` if the session started on our link) [EXT-VERIFY availability/accuracy of `landing_site` and Shopify's customer journey summary].
4. Fallback 2: checkout token — cart recovery URL is unique per checkout; an order completing that checkout after a message linking it is a deterministic match.
5. Fallback 3: identity + time window (§5).

Merchants on headless storefronts get a small JS snippet (P2).

---

## 5. Attribution model

### 5.1 Decision

| Setting | DEFAULT | Configurable range | Shown in headline ROI? |
|---|---|---|---|
| Model | **Last touch (click)** | P2: first touch, linear (for comparison only) | yes |
| Click window | **1 day (24 h)** after the click | 1, 3, 7 days | yes |
| Max message age for a click to count | 7 days after send | 1–14 days | — |
| View-through ("influenced") | **Off** in headline; reported separately as "influenced revenue" using delivered/read within **1 day**, no click | 0 (off), 1 day | **never** |
| Transactional messages | Never attributed | not configurable | — |
| Test-mode messages | Never attributed | not configurable | — |
| Order types counted | All online orders matched to a contact; POS excluded (DEFAULT) | include POS | — |

### 5.2 Why 1-day click, and why no view-through in the headline

The task asked whether to use "1d click / 7d view". We choose **1-day click, view-through off** for the headline, for these reasons:

1. **Reads and opens are weak signals.** WhatsApp read receipts can be turned off by users and "read" does not mean the message caused a purchase [EXT-VERIFY]. Email opens are heavily inflated by Apple Mail Privacy Protection, which pre-loads images [EXT-VERIFY]. Counting them would credit messages for organic purchases.
2. **7-day view windows over-claim for repeat buyers.** A D2C brand that broadcasts weekly would get credit for nearly every repeat order of every subscriber, because almost every buyer "viewed" some message in the past 7 days. That is how vendor ROI numbers get very large (see §9).
3. **Cart recovery happens fast.** Most recovered carts that respond to a reminder do so within hours of the click (ESTIMATE; to be validated in beta with the click-to-order lag histogram, §8). 24 hours captures the bulk; merchants can widen to 3 or 7 days and the dashboard will show both side by side.
4. **Comparability with ad platforms.** Meta Ads' default attribution setting is 7-day click / 1-day view [EXT-VERIFY]. Merchants compare channels; we deliberately sit more conservative than ads platforms and say so.
5. **Overlap with ads.** Many of our clicks follow an ad click; a short window reduces double-claiming between Meta Ads and our messages (we cannot de-dup against Meta's reporting).

We present "influenced revenue (1-day view, no click)" as a separate, clearly labelled secondary number for merchants who want it, never in ROI.

OPEN: some merchants will compare our (smaller) number with a competitor's larger one and conclude we perform worse. Doc 01/02 should turn this into a positioning point ("numbers you can trust") and offer a "compare windows" toggle.

### 5.3 Touches

`attribution_touches` (canonical) — one row per eligible touch:

| Column | Notes |
|---|---|
| `workspace_id`, `id` | — |
| `contact_id` | composite FK |
| `touch_type` | `click` (eligible), `view` (delivered/read, for influenced only) |
| `channel` | whatsapp/email/sms |
| `message_id` | composite FK `messages` |
| `source_type`, `source_id` | `journey` (journey_version_id, node_id) / `campaign` (campaign_run_id) / `api` |
| `purpose` | marketing / transactional (transactional rows stored with `eligible = false`) |
| `click_token` | for deterministic match |
| `checkout_token` | if the message was about a specific checkout (cart journeys) |
| `occurred_at` | click time (or delivered/read time for views) |
| `bot_suspected` | bool |
| `eligible` | bool (false for transactional, test, bot) |

### 5.4 Conversions

`conversions` (canonical) — one row per order (whether attributed or not, so unattributed share is visible):

| Column | Notes |
|---|---|
| `workspace_id`, `id`, `order_id` (unique per workspace), `contact_id` | — |
| `occurred_at` | order created time |
| `currency`, `gross_amount_minor` | Shopify `total_price` (incl. tax + shipping) |
| `net_amount_minor` | subtotal after discounts, excl. tax and shipping (DEFAULT revenue measure for ROI — see §7) |
| `payment_type` | `prepaid` / `cod` / `cod_converted_prepaid` |
| `status` | `booked` → `realised` (delivered or paid & not refunded after 30 days) / `reversed` (cancelled, fully refunded, RTO) |
| `realised_amount_minor` | net minus refunds |
| `attributed_touch_id` | nullable FK `attribution_touches` |
| `match_method` | `click_token`, `checkout_token`, `landing_utm`, `identity_window`, `none` |
| `model`, `window_seconds`, `settings_version` | what rule produced the attribution |
| `influenced_touch_id` | nullable (view-through, secondary) |
| `goal_enrollment_id` | if a journey goal fired on this order (doc 08) |
| `attributed_at`, `recomputed_at` | — |

### 5.5 Order matching algorithm

```mermaid
flowchart TD
  O[order_created] --> R[resolve contact §3]
  R --> A{order note_attributes\nhas _pt_ct click token?}
  A -- yes, touch eligible & within window --> W[attribute: click_token]
  A -- no --> B{order checkout_token equals\ncheckout_token of an eligible click touch\nwithin window?}
  B -- yes --> W2[attribute: checkout_token]
  B -- no --> C{landing_site UTMs\ncontain pt_ct / platform utm_medium?}
  C -- yes, resolvable --> W3[attribute: landing_utm]
  C -- no --> D{last eligible CLICK touch for contact\nwithin click window before order?}
  D -- yes --> W4[attribute: identity_window]
  D -- no --> E[unattributed]
  E --> F{view-through enabled for influenced?\nlast delivered/read marketing msg within 1d}
  F -- yes --> I[set influenced_touch_id only]
  F -- no --> Z[done]
  W --> Z
  W2 --> Z
  W3 --> Z
  W4 --> Z
```

Precedence rule: deterministic methods (token) beat identity-window; among identity-window candidates, the **latest click before the order** wins (last touch). A click **after** the order never counts.

Timing: matching runs (a) at `order_created` (provisional), (b) again 10 minutes later to absorb late click events (queue lag), (c) on settings change (window/model) as a backfill job for the last 90 days, (d) on `order_cancelled/refunded/rto` to update `status`.

### 5.6 Revenue de-duplication across channels

| Case | Result |
|---|---|
| Customer clicked WhatsApp cart reminder at 10:00 and email cart reminder at 11:00, ordered 11:05 | Email gets credit (last click). WhatsApp shows the click but **no** revenue. Journey-level report (cart journey) gets the revenue once. |
| Clicked a broadcast campaign at 09:00 and a cart reminder at 12:00 | Cart journey node gets credit |
| Order carries click token from campaign A, but the identity window has a later click from journey B | DEFAULT: **the latest eligible click wins**, whichever method found it, as long as both are inside the window. This keeps the model consistently last-touch. The token method matters when identity resolution fails (unknown visitor), because then it is the only way to find the touch. |
| Two orders within window after one click | Both orders attributed to the click (DEFAULT, common in practice: split orders). Configurable: "first order only" |
| Same order arrives twice (webhook duplicate) | `conversions.order_id` unique — no duplicate |
| Order edited (amount change) | `orders/updated` updates `gross/net` amounts; attribution unchanged |
| Contact merge after attribution | conversions keep touch; contact_id re-pointed |

Rollups aggregate revenue from `conversions` (one row per order), never by summing per-message revenue columns, so de-dup holds by construction.

### 5.7 Journey goal vs attribution

Doc 08 goals (e.g. cart journey exits on `order_created`) are **operational** (stop sending). Attribution is **reporting**. A cart journey goal may fire without the journey earning revenue (customer ordered without clicking — shown as "goal reached, not attributed"). The cart dashboard shows both: "Recovered (attributed)" and "Purchased after reminder, no click (influenced)".

### 5.8 Special cases

| Case | Handling |
|---|---|
| COD→prepaid conversion | Not revenue. Separate metrics: `cod_to_prepaid_conversions`, `cod_value_converted` (doc 08 §8.3) |
| COD confirmation | Not revenue. Metrics: confirm / cancel / no-reply rates; RTO comparison P2 |
| Discount codes unique to a message (P2) | New match method `discount_code` with precedence like click token |
| Click-to-WhatsApp ads entering via WhatsApp | Revenue belongs to ads in Meta reporting; our messages within the 72h window still use click rules |
| Holdout groups (P2 `split_random.holdout`) | Incrementality report = (conversion rate treatment − holdout) × treated contacts × AOV; labelled ESTIMATE with confidence interval |

---

## 6. Settings

`attribution_settings` (new table, §16) per workspace: `click_window_seconds` (DEFAULT 86,400), `max_message_age_seconds` (604,800), `influenced_view_window_seconds` (0 or 86,400), `revenue_measure` (`net` DEFAULT / `gross`), `count_multiple_orders` (true), `include_pos` (false), `settings_version`, `updated_by`, `updated_at`. Each change increments `settings_version`, writes `audit_logs`, and triggers a 90-day backfill recompute (async, progress shown). Per-journey override (`settings.conversion_window`, doc 08) applies to that journey's touches only.

---

## 7. Metric definitions

All metrics are per workspace, per day (workspace timezone), sliceable by channel, source (campaign / journey / node / template version), and category. "Unique" means unique message unless stated.

| Metric | Definition | Notes |
|---|---|---|
| Eligible | Recipients/enrollment steps that reached a send decision | — |
| Skipped | Gate decided not to send; by reason (`no_consent`, `suppressed`, `freq_cap`, `quiet_hours_expired`, `window_closed`, `template_unavailable`, `test_mode_blocked`, `wallet_low`, `channel_unavailable`) | Transparency — doc 07 §12 |
| Sent | Accepted by provider (`messages.status ≥ sent`) | — |
| Failed | Provider rejected or failed after accept; by reason | — |
| **Delivery rate** | delivered / sent | WhatsApp via status webhooks; email = sent − bounced (provider "delivery" event) |
| **Read rate** | read / delivered (WhatsApp only) | Caveat shown: read receipts can be disabled → lower bound |
| Open rate (email) | unique opens / delivered | Shown greyed with "inflated by privacy features" note; never used for attribution |
| **CTR** | unique messages with ≥1 non-bot click / delivered | Also "clicks per click-message" |
| Reply rate | messages with a customer reply or button reply within 24h / delivered | WhatsApp |
| Opt-out rate | marketing withdrawals attributed to a message (STOP within 24h of it, or opt-out button) / delivered | Quality early warning |
| Bounce rate, complaint rate | per doc 07 §5.5–5.6 | email |
| Attributed orders | count of `conversions` with `attributed_touch_id` in the slice | — |
| **Attributed revenue** | Σ `net_amount_minor` (DEFAULT; `gross` if configured) of attributed conversions; booked | Label: "booked" |
| Realised attributed revenue | Σ `realised_amount_minor` where status = realised | Lags 7–30 days; shown with "pending" share |
| Conversion rate | attributed orders / delivered | — |
| Influenced revenue | Σ net of conversions with only `influenced_touch_id` | Separate panel, never in ROI |
| **Recovered revenue** | Attributed revenue where touch source = cart-abandonment journey (playbook or any journey with trigger `checkout_abandoned`) | Not "all orders after reminder" |
| Cart recovery rate | abandoned checkouts in enrolled cohort that converted with attribution / enrolled abandoned checkouts | Cohort by enrollment date |
| **Message spend** | Σ `message_charges.actual_amount_minor` (fallback `estimated_amount_minor`) for messages in slice + email cost (provider per-1k ESTIMATE allocated) + SMS | Includes Meta charges even when `billed_by = meta_direct` (merchant pays Meta, it is still their spend). Spend from failed/unbilled messages = 0 |
| **ROI** | attributed revenue / message spend | As specified. Displayed as "₹X revenue per ₹1 spent on messages". Shows "n/a" when spend < ₹100 in slice to avoid absurd ratios |
| ROI incl. subscription (secondary) | attributed revenue / (message spend + pro-rated PLATFORM subscription) | Honest total-cost view |
| Cost per attributed order | message spend / attributed orders | — |
| COD confirmation rate | confirmed / COD confirmation messages delivered; cancel rate; no-reply rate | doc 08 §8.2 |
| COD→prepaid conversion rate | payment_link_paid / nudges delivered; COD value converted | not revenue |
| Unattributed share | 1 − attributed revenue / total store revenue (online) | Always shown on overview |

Revenue measure choice: **net (after discounts, excl. tax and shipping)** is the DEFAULT because GST and shipping are not the merchant's earnings and inflate ROI. Many dashboards use gross order total; we show the toggle and label (HYPOTHESIS: competitors use gross; not confirmed in digest).

---

## 8. `daily_metrics` rollups

### 8.1 Grain

One row per `(workspace_id, metric_date, channel, source_type, source_id, node_id, template_version_id, purpose)`, where `source_type ∈ {campaign_run, journey_version, api, all}`. `node_id`/`template_version_id` nullable for higher-level rows. Workspace-level totals are rows with `source_type = 'all'`.

Columns (input to doc 05; all bigint counters, money in minor units INR):

`eligible, skipped_no_consent, skipped_suppressed, skipped_freq_cap, skipped_quiet_hours, skipped_window_closed, skipped_template, skipped_other, sent, delivered, read, failed, clicked_unique, clicks_total, replied, opted_out, bounced, complained, opened_unique, spend_estimated_minor, spend_actual_minor, attributed_orders, attributed_revenue_net_minor, attributed_revenue_gross_minor, realised_revenue_minor, reversed_revenue_minor, influenced_orders, influenced_revenue_net_minor, enrollments, goals_reached, cod_confirmed, cod_cancelled, cod_no_reply, c2p_converted, c2p_value_minor, computed_at, settings_version`.

Message-level metrics are attributed to the **send date**; conversion metrics to the **send date of the attributed touch** (cohort view) and also stored by **order date** in a second rowset (`date_basis = 'order'`) — both needed: "what did Monday's campaign earn" vs "how much revenue came in on Monday". Column `date_basis` (`send|order`) added to the grain.

### 8.2 Computation

```mermaid
flowchart LR
  subgraph OLTP[Supabase Postgres]
    M[(messages / message_events)]
    MC[(message_charges)]
    AT[(attribution_touches)]
    CV[(conversions)]
    JS[(journey_step_runs)]
  end
  J1[Trigger.dev cron every 15 min:\nrecompute today + yesterday\nper active workspace] --> DM[(daily_metrics)]
  J2[nightly 02:00 IST:\nrecompute D-2..D-30\nlate reads, refunds, RTO] --> DM
  J3[on attribution settings change:\nbackfill 90 days] --> DM
  M --> J1
  MC --> J1
  AT --> J1
  CV --> J1
  JS --> J1
  DM --> UI[Dashboards / API]
```

- Recompute = delete-and-insert per `(workspace_id, metric_date)` inside one transaction (idempotent), using `INSERT … SELECT … GROUP BY`. Simpler and safer than incremental counters at P1 scale.
- Live "today" counters for the campaign progress screen come from Redis counters (approximate) and are reconciled by the 15-min job.
- Example (simplified) for sends:

```sql
insert into daily_metrics (workspace_id, metric_date, date_basis, channel, source_type, source_id, node_id,
                           template_version_id, purpose, sent, delivered, read, failed, spend_actual_minor, computed_at)
select m.workspace_id,
       (m.sent_at at time zone w.timezone)::date,
       'send', m.channel, m.source_type, m.source_id, m.node_id, m.template_version_id, m.purpose,
       count(*) filter (where m.status in ('sent','delivered','read')),
       count(*) filter (where m.status in ('delivered','read')),
       count(*) filter (where m.status = 'read'),
       count(*) filter (where m.status = 'failed'),
       coalesce(sum(mc.actual_amount_minor), 0),
       now()
from messages m
join workspaces w on w.id = m.workspace_id
left join message_charges mc on mc.workspace_id = m.workspace_id and mc.message_id = m.id
where m.workspace_id = $1 and m.sent_at >= $2 and m.sent_at < $3 and not m.is_test
group by 1,2,3,4,5,6,7,8,9;
```

(Column names like `source_type`, `node_id`, `is_test` on `messages` are requests to doc 05.)

### 8.3 Partitioning and indexes (input to doc 05/12)

| Table | Partitioning | Key indexes |
|---|---|---|
| `messages` | monthly range on `created_at` | `(workspace_id, sent_at)`, `(workspace_id, contact_id, sent_at desc)`, `(provider_message_id)` |
| `message_events` | monthly range on `occurred_at` | `(workspace_id, message_id)`, `(workspace_id, type, occurred_at)` |
| `attribution_touches` | monthly | `(workspace_id, contact_id, occurred_at desc) where eligible`, `(workspace_id, click_token)`, `(workspace_id, checkout_token)` |
| `conversions` | none in P1 | `(workspace_id, occurred_at)`, unique `(workspace_id, order_id)` |
| `daily_metrics` | none in P1 (small) | unique grain index |

ESTIMATE volume at 1k merchants: ~3.5M journey enrollments/month (doc 08 §5.5) + broadcasts ≈ 15–25M messages/month → ~60–100M `message_events`/month. Postgres with monthly partitions handles this for P1/P2 with rollups; dashboards never scan raw events beyond 7 days.

---

## 9. Honest-reporting rules

### 9.1 Why competitor ROI numbers are not comparable

From the digest:
- Retner shows ROI 8x–20X and 65X ROAS — **self-reported**, and its dashboard figures are labelled sample data [DIGEST §2][VENDOR-CLAIM].
- BiteSpeed claims ROI 17x–25x [DIGEST §6][VENDOR-CLAIM].
- QuickReply's case study contradicts itself, 600% vs 821% [DIGEST §13][CONFIRMED].
- Interakt reports are limited to 31 days [DIGEST §3][CONFIRMED]; Gallabox reviews complain of thin reporting [DIGEST §9][CONFIRMED].
- Top market complaints are support quality and **billing opacity** [DIGEST §15.2][CONFIRMED].

None of these vendor numbers publish their attribution model, window, revenue measure (gross/net), treatment of COD/RTO, or whether view-through and transactional messages are counted — so they cannot be compared with ours or with each other. We will not quote them as benchmarks and will not publish a "Nx ROI" claim of our own until we have a cohort study with a written method (below).

### 9.2 Rules (product)

1. Every revenue number shows: model, window, revenue measure (net/gross), booked vs realised. Tooltip links to a methodology page.
2. Transactional messages never earn revenue.
3. One order → one attributed touch. Channel totals sum to the workspace total (checked by a nightly invariant job; alert on mismatch).
4. Unattributed revenue share is shown on the overview.
5. Cost shown next to revenue everywhere; ROI shows "n/a" for tiny spend.
6. **No sample/demo data on live dashboards.** Empty state says "No data yet". Demo workspaces are clearly marked "Demo data" in a banner (contrast: Retner sample-data dashboards [DIGEST §2][VENDOR-CLAIM]).
7. Influenced revenue is labelled "influenced (no click)" and never added to attributed.
8. COD orders show booked vs realised; RTO and cancellations reverse revenue.
9. Bot-suspected clicks excluded, with count shown.
10. Changes to attribution settings are audited and the dashboard shows "settings changed on DATE".
11. Data freshness indicator ("updated 7 min ago").

### 9.3 Rules (marketing claims on our website)

- Any public performance claim must come from an aggregate of consenting merchants (contract clause), with: number of merchants, period, model/window, revenue measure, median and interquartile range (not best case), and a link to the method. Label ESTIMATE until then.
- No "up to Nx" claims based on one merchant.
- Doc 01/02 own copy; this section is the rule set they must follow.

---

## 10. Dashboards (P1 unless marked)

| # | Dashboard | Main contents | Primary data |
|---|---|---|---|
| D1 | **Overview** | Attributed revenue (booked/realised), spend, ROI, unattributed share, orders, top journeys/campaigns, channel split, freshness | `daily_metrics` |
| D2 | **Cart recovery** | Abandoned checkouts, enrolled, reachable (consent), sent per step, CTR per step, recovered revenue, recovery rate, skip reasons, click-to-order lag histogram | `daily_metrics`, `conversions` |
| D3 | **COD** | COD orders, confirmation sent, confirm/cancel/no-reply rates, time to confirm, COD→prepaid conversions & value; P2: RTO rate confirmed vs unconfirmed | `daily_metrics`, `orders`, `fulfillments` |
| D4 | **Journey detail** | Canvas overlay with per-node counts (entered, sent, skipped by reason, clicked, goal), version comparison (same node ids) | `daily_metrics`, `journey_step_runs` |
| D5 | **Campaign detail** | Audience, sent/delivered/read/clicked funnel, failures by reason, spend, attributed revenue, opt-outs | `daily_metrics` |
| D6 | **Messaging health** | Quality rating history, messaging limit tier, template statuses, failure reasons, opt-out and block trends, email bounce/complaint rates | `channel_accounts`, `channel_account_status_events` (doc 07), `daily_metrics` |
| D7 | **Consent & audience** | Contacts by consent state per channel × purpose, opt-in sources, opt-out trend, suppression counts | `consents`, `consent_events`, `suppression_list` |
| D8 | **Spend** | Spend by channel/category/day, estimated vs actual, rate card version, billed_by (Meta direct vs wallet) | `message_charges`, `daily_metrics` |
| D9 | **Templates** | Per template version: sends, delivery, read, CTR, opt-out rate, revenue | `daily_metrics` |
| D10 | Contact timeline (in contact page) | Messages, clicks, orders, consents, journeys for one contact | raw tables |
| D11 | Admin console (internal) | Cross-tenant health: send volumes, error rates, stuck enrollments, worst quality accounts — **no PII** | aggregated |
| D12 (P2) | Incrementality | Holdout vs treatment | `daily_metrics` + experiments |
| D13 (P2) | Cohort / LTV | Repeat purchase by acquisition source | warehouse |

Date range: any range (no 31-day limit, unlike Interakt's 31-day report limit [DIGEST §3][CONFIRMED]), backed by `daily_metrics`. Raw-message drilldowns limited to 90 days in P1 for performance.

---

## 11. Export and API

| Export | Format | Phase | Notes |
|---|---|---|---|
| Dashboard tables | CSV | P1 | Generated async for > 10k rows; emailed link (signed, 24h expiry) |
| Messages log (per campaign/journey/date range) | CSV | P1 | Includes status, skip reason, cost, click flag; phone masked unless role ≥ admin |
| Conversions with attribution details | CSV | P1 | order, method, touch, window |
| Contacts with consent states | CSV | P1 | Audited export (`audit_logs`), role-gated |
| Public REST API analytics endpoints | JSON | P1 | `GET /v1/metrics/daily`, `GET /v1/conversions` (doc 06), scope `analytics:read` |
| Outbound webhooks `conversion.attributed`, `conversion.reversed` | JSON | P1 | doc 06 (retries, DLQ) |
| Scheduled export to merchant S3/GCS/BigQuery | Parquet/CSV | P2 | — |
| Warehouse share (ClickHouse / BI connector) | — | P3 | — |

Export jobs run on Trigger.dev and are tracked in `export_jobs` (new table). Exports respect erasure: erased contacts appear only as HMAC ids.

---

## 12. Data retention (inputs; doc 10 owns final table)

| Data | DEFAULT retention | After |
|---|---|---|
| `inbound_events` raw payloads | 30 days | delete (normalised data kept) |
| Message bodies / rendered variables in `messages` | 180 days | redact body/variables; keep metadata |
| `message_events` | 13 months | delete (rollups kept) |
| Raw click data (IP /24, UA) | 30 days for IP/UA | null IP/UA; keep click row |
| `attribution_touches` | 13 months | delete |
| `conversions` | 3 years (OPEN: GST/accounting needs are merchant's, not ours) | delete or anonymise |
| `daily_metrics` | life of workspace (no PII) | deleted on workspace deletion |
| `journey_step_runs` | 13 months | delete |
| `consent_events` | per doc 07 §10.2 (DEFAULT 7 years after withdrawal, counsel OPEN) | — |
| Export files | 7 days | delete |

Partition drops make deletion cheap (monthly partitions).

---

## 13. Warehouse path

**P1–P2:** Postgres only. Rollups in `daily_metrics`; raw tables partitioned; read replica for dashboards when primary CPU > 60% (doc 12).

**Move to ClickHouse when any trigger is hit** (doc 00 says "only after ~1k merchants"):
- ~1,000 active merchants, or
- `message_events` > ~500M rows retained, or
- dashboard p95 > 2 s on `daily_metrics`-backed views, or
- need for ad-hoc cohort/LTV queries over raw events (P2 D13).

**Plan:**

```mermaid
flowchart LR
  PG[(Supabase Postgres\nOLTP)] -- logical replication / CDC\n e.g. Sequin, Debezium, PeerDB [EXT-VERIFY] --> K[stream / batch loader]
  K --> CH[(ClickHouse\nevents_messages, events_clicks,\nconversions, orders)]
  CH --> API[analytics API]
  PG --> API
  API --> UI[Dashboards]
```

- ClickHouse tables are append-only `ReplacingMergeTree` keyed by `(workspace_id, event_date, id)`; tenant isolation enforced in the analytics API layer (row policies per workspace in ClickHouse as defence in depth [EXT-VERIFY]).
- `daily_metrics` stays in Postgres (dashboards keep working); ClickHouse powers raw drilldowns, cohorts, and long-range queries.
- Region: ap-south-1 (data residency consistent with doc 00 §2).
- Erasure: propagate pseudonymisation to ClickHouse via `ALTER … UPDATE` batches or by never storing raw PII there (preferred: only `contact_id` and HMAC identities in the warehouse).
- ESTIMATE effort: 4–6 engineer-weeks for CDC + core tables + API switch.

---

## 14. Failure modes

| # | Failure | Effect | Mitigation |
|---|---|---|---|
| A1 | Click token lost at checkout (theme/checkout restrictions) | Under-attribution | Fallbacks (checkout token, landing UTMs, identity window); measure `match_method` mix per store; alert if click_token share drops to 0 |
| A2 | Email scanners inflate clicks | Over-attribution | Bot filter §4.4; show bot count |
| A3 | Late status webhooks (reads days later) | Today's numbers change | Nightly D-30 recompute; freshness label |
| A4 | Shopify webhook missed | Missing conversions | Daily reconciliation pull of orders via Admin API for last 3 days [EXT-VERIFY rate limits] |
| A5 | Wrong identity merge | Revenue credited to wrong contact's messages | Conservative merge rules §3.3; merge audit; unmerge tool (P2) |
| A6 | Settings change → large backfill load | DB load | Run backfill per workspace off-peak; rate-limited |
| A7 | Rate card outdated | Wrong spend/ROI | Use provider `pricing` actuals; rate_card_version shown |
| A8 | Channel totals ≠ workspace total | Trust loss | Nightly invariant check |
| A9 | Test messages counted | Inflated metrics | `is_test` filter everywhere; invariant test in doc 11 |
| A10 | Cross-tenant leak in analytics API | Severe | RLS on all tables incl. `daily_metrics`; ClickHouse row policies; pgTAP tests (doc 11) |

---

## 15. Open questions

| # | Question | Default |
|---|---|---|
| AN-Q1 | Is 1-day click too conservative for merchants comparing vendors? | Keep 1d default; comparison toggle 1/3/7d |
| AN-Q2 | Net vs gross as default revenue measure | Net |
| AN-Q3 | Can cart attributes reliably carry the click token through Shopify checkout for all stores? | Spike in week 2 on 3 test stores [EXT-VERIFY] |
| AN-Q4 | RTO detection: rely on fulfilment `failure` + cancel, or courier integrations (P2)? | Heuristic + merchant-confirmable |
| AN-Q5 | Conversions retention (3 years?) | Counsel / doc 10 |
| AN-Q6 | Restrictive consent on merge vs latest action | Restrictive |
| AN-Q7 | Count POS orders? | No |

### Challenges to doc 00
- None to binding decisions. Doc 00 §4 says "last-click within window" — this doc fixes the default window at **1 day click, view-through excluded from headline**, and reports influenced revenue separately. Integrator should reflect this in docs 01/02/03 copy.

---

## 16. New tables requested

| Table | Purpose | Columns |
|---|---|---|
| `short_links` | Click tracking per message × destination | `workspace_id uuid NOT NULL`, `id uuid`, `code text UNIQUE` (global, case-sensitive), `message_id` (composite FK, nullable for campaign-level static links), `destination_url text`, `utm jsonb`, `source_type`, `source_id`, `node_id`, `created_at`, `expires_at` (DEFAULT 90 days), `click_count int` (approx) |
| `attribution_settings` | Per-workspace attribution configuration (§6) | `workspace_id` PK, `click_window_seconds int`, `max_message_age_seconds int`, `influenced_view_window_seconds int`, `revenue_measure text`, `count_multiple_orders bool`, `include_pos bool`, `settings_version int`, `updated_by`, `updated_at` |
| `export_jobs` | Async exports | `workspace_id`, `id`, `kind`, `params jsonb`, `status` (`queued|running|done|failed|expired`), `row_count`, `file_path`, `requested_by`, `requested_at`, `completed_at`, `expires_at` |

Column additions requested (doc 05):
- `messages`: `source_type`, `source_id`, `node_id`, `template_version_id`, `purpose`, `is_test`, `idempotency_key` (unique per workspace), `skip_reason` (doc 07).
- `attribution_touches`: columns in §5.3.
- `conversions`: columns in §5.4.
- `daily_metrics`: grain + counters in §8.1, including `date_basis`.
- `contact_identities`: `is_primary`, `shared`, `identity_hmac`, `hmac_key_version` (doc 07 §17).
