# 03 — P1 Feature Specifications

**Owner team:** Product (PM lead, Business Analyst, Product Strategist)
**Status:** Planning draft, 15 Dec 2026. Nothing is built. All behaviour is planned.
**Inputs:** doc 00 (binding), doc 01 (strategy), doc 02 (PRD v2 requirement IDs), research digest.

## 0. Conventions

| Item | Convention |
|---|---|
| Spec ID | F-01 … F-16, with playbooks F-11A … F-11F (20 specs total) |
| Requirement links | FR-/NFR-/CR- IDs from doc 02 |
| Data touched | Canonical table names from doc 00 §9 only. Tables requested in doc 02 §12 are marked *(requested)*. R = read, W = write, A = append-only |
| Defaults | Labelled **DEFAULT** (merchant can change) or **HYPOTHESIS** (number not validated) |
| Acceptance criteria | Given / When / Then, ≥ 5 per spec, numbered AC-<spec>-NN |
| Evidence | [DIGEST §x][TAG]; external rules [EXT-VERIFY]; estimates ESTIMATE |
| Phase | Every spec here is **P1** per doc 00 §4. Items mentioned as P2/P3 are boundaries only. |

## 0.1 Spec index

| Spec | Name | Doc 00 §4 P1 item | Primary roles |
|---|---|---|---|
| F-01 | Auth, workspaces and RBAC | Auth + workspaces + RBAC | all |
| F-02 | Onboarding wizard, trial, M1/M2 | 14-day self-serve trial; auth + workspaces | owner |
| F-03 | Shopify connect and sync | Shopify connect | owner, admin |
| F-04 | Contacts, consent ledger, suppression, erasure | Contacts + consent ledger | admin, support_agent |
| F-05 | WhatsApp connect and templates | WhatsApp templates | admin, marketer |
| F-06 | Email channel | Email channel | admin, marketer |
| F-07 | Minimal inbound processing | Minimal inbound | system, support_agent |
| F-08 | Segments incl. RFM | Segments | marketer |
| F-09 | Broadcast campaigns | Broadcast campaigns | marketer |
| F-10 | Visual journey builder and engine | Visual journey builder | marketer |
| F-11A | Playbook: abandoned cart 1/2/3 | Prebuilt journeys | marketer |
| F-11B | Playbook: COD confirmation | Prebuilt journeys | marketer, support_agent |
| F-11C | Playbook: COD-to-prepaid nudge | Prebuilt journeys | marketer |
| F-11D | Playbook: welcome | Prebuilt journeys | marketer |
| F-11E | Playbook: browse abandonment | Prebuilt journeys | marketer |
| F-11F | Playbook: order status / shipping | Prebuilt journeys | marketer, support_agent |
| F-12 | Attribution analytics | Attribution analytics | analyst, owner |
| F-13 | Public REST API and API keys | Public REST API + API keys | developer |
| F-14 | Outbound webhooks (retries, DLQ, replay) | Outbound webhooks | developer |
| F-15 | Billing, wallet, trial conversion, public pricing page | Billing; trial; pricing page | owner, billing |
| F-16 | Admin console and audit logs | Admin console; audit logs | super-admin, owner |

## 0.2 Shared business rules (apply to every sending feature)

| ID | Rule |
|---|---|
| SBR-1 | **Send-time gate:** immediately before handing a message to a provider, the system re-checks (a) consent for the message's purpose and channel = `granted`, (b) identity not in `suppression_list`, (c) workspace not paused/suspended, (d) channel account healthy, (e) quiet hours (marketing only), (f) frequency cap (marketing only). Failing any → message state `suppressed` with reason; no provider call. |
| SBR-2 | **Purpose tagging:** every `messages` row carries `purpose` ∈ {marketing, transactional, service}. Marketing templates cannot be used in transactional journeys. |
| SBR-3 | **Idempotency:** one message per (journey enrollment, step, channel) or (campaign run, contact, channel). |
| SBR-4 | **Cost line:** every provider-accepted message writes a `message_charges` row (estimated for WhatsApp under `merchant_direct_meta`; actual for email we bill). |
| SBR-5 | **Audit:** every human-initiated configuration change writes `audit_logs`. |
| SBR-6 | **Quiet hours DEFAULT** 21:00–09:00 workspace time for marketing (HYPOTHESIS); deferred, not dropped (except when deferral exceeds the message's expiry). |
| SBR-7 | **Frequency cap DEFAULT** 2 marketing messages per contact per rolling 24 h across campaigns + journeys (HYPOTHESIS). Transactional excluded. |
| SBR-8 | **Expiry:** each message type has a validity window after which an unsent message is cancelled (cart reminder 1: 6 h; COD confirmation: 24 h; order status: 48 h — HYPOTHESIS). |

---

## F-01 Auth, workspaces and RBAC

**Goal:** Let users sign up, belong to multiple workspaces, and act only within their role, on every plan (FR-AUTH-*, FR-WS-002, FR-RBAC-*).

**User stories**
- As an owner, I want to invite my agency as `marketer` so they can run campaigns without seeing billing.
- As a developer, I want a role that manages API keys and webhooks without being able to send campaigns.
- As a billing user, I want to pay invoices without seeing customer data.
- As an owner, I want to transfer ownership safely if I sell the brand.

**UI notes**
- Settings → Team: table (name, email, role, last active, MFA status, partner seat flag), "Invite" drawer with role descriptions inline.
- Role chooser shows a short "can / cannot" list per role (from doc 02 §2.2).
- Workspace switcher in top-left; shows role badge.
- Ownership transfer is a two-step modal with re-auth and email acceptance.

**Data touched:** `workspaces` (R/W), `workspace_members` (R/W), `invitations` (R/W), `roles` (R), `audit_logs` (A), `admin_users` (R, super-admin login only).

**Business rules**
1. Exactly one `owner`; owner cannot be removed or demoted except by transfer.
2. Admins can invite, remove and change the role of other members, including other admins, but never the owner (DEFAULT).
3. Invitation expires in 7 days; accepting with a different email than invited is not allowed.
4. Billing role seats do not count to seat limit (HYPOTHESIS, doc 13).
5. Permission checks run server-side for UI and API (FR-RBAC-001); RLS adds a second layer for tenant isolation.
6. Sensitive actions require re-auth within 10 minutes (FR-AUTH-005).

**Edge cases**
- User invited to a workspace already a member of → show "already a member", no duplicate row.
- Seat limit reached → invitation blocked with upgrade prompt; billing role still allowed.
- Owner account deleted at identity level → blocked until ownership transferred.
- User removed while having an open session → sessions for that workspace revoked within 60 s.
- Google account email differs in case → emails compared lowercase.

**Acceptance criteria**
- AC-01-01 Given a new user signs up with email, When they verify the email, Then a workspace is created with them as `owner` and a 14-day trial starts.
- AC-01-02 Given a `marketer`, When they call the API-key creation endpoint via the UI session, Then the server returns 403 and no `api_keys` row is created.
- AC-01-03 Given a `billing` user, When they open a contact profile URL directly, Then they receive 403 and the attempt is logged.
- AC-01-04 Given an `analyst`, When they view contacts, Then phone numbers show only the last 4 digits and emails are masked (FR-RBAC-005).
- AC-01-05 Given an owner initiates transfer to an admin, When the admin accepts within 7 days, Then roles swap atomically, both receive emails, and `audit_logs` has one entry with before/after.
- AC-01-06 Given an admin removes a member, When the removed member makes any request within 60 s after, Then the request is rejected.
- AC-01-07 Given a Starter workspace (HYPOTHESIS 3 seats) with 3 seats used, When the owner invites a `developer`, Then the UI blocks with an upgrade prompt, and inviting a `billing` user still succeeds.

**Metrics:** invitations sent/accepted per workspace; % workspaces with ≥2 members by day 14; MFA adoption among owners/admins; 403 rate by role (detects confusing UI).

---

## F-02 Onboarding wizard, trial, M1/M2

**Goal:** Take a new merchant from signup to M1 "armed" in one session and to M2 "first message delivered" quickly (FR-WS-003..008; [DIGEST §17]).

**User stories**
- As a founder, I want a checklist that tells me exactly what is left before my COD confirmations start.
- As a founder, I want to see a real message on my own phone even if no order comes today.
- As a founder, I want to know how many trial days I have and what happens at the end.

**UI notes**
- Six-step wizard (doc 02 FR-WS-003) with a persistent right rail showing M1 and M2 status.
- Each step shows estimated time (ESTIMATE: Shopify 2 min, WhatsApp 8–12 min, Email DNS 5 min + propagation, consent 2 min, playbooks 3 min, team 1 min).
- After step 5, a "You're armed" screen lists each journey with status: Active / Waiting for template approval / Needs attention.
- "Send test to my WhatsApp" button once any template is approved.
- Header trial chip: "11 days left in trial".

**Data touched:** `workspaces` (R/W), `stores` (R), `channel_accounts` (R), `templates` (R), `journeys` (R/W), `journey_versions` (R/W), `playbooks` (R), `messages` (R), `message_events` (R), `subscriptions` (R/W trial), `feature_flags` (R), `audit_logs` (A).

**Business rules**
1. **M1 armed** = ≥1 `journeys` row with an active `journey_versions` row, regardless of template approval status.
2. **M2 delivered** = first `message_events` row of type `delivered` for any message sent by a journey or campaign of this workspace. A test send to a member's own number counts as **M2-test**, tracked separately and shown as "Test delivered".
3. Wizard progress stored per workspace; any member with admin+ can continue.
4. Trial: 14 days from workspace creation; no card; marketing sends capped at 1,000 (HYPOTHESIS); transactional sends not capped but rate-limited.
5. On trial expiry without plan: read-only paused state (FR-WS-007); journeys stop; banner with "Choose plan".
6. Recommended playbooks preselected: COD confirmation (if COD share > 0 in backfill), cart 1/2/3, order status/shipping.

**Edge cases**
- Merchant has no COD orders → COD playbooks shown but not preselected.
- Phone number already registered on WhatsApp consumer/Business app → show migration guidance [EXT-VERIFY Meta number migration rules].
- Template rejected → M1 still true; journey shows "Needs attention"; suggested edit.
- Merchant closes wizard mid-Embedded-Signup → resume at that step; reminder email after 2 h.
- Shopify app install by staff account without owner permissions on Shopify → OAuth fails gracefully with guidance [EXT-VERIFY].

**Acceptance criteria**
- AC-02-01 Given a new workspace, When the owner completes Shopify connect, WhatsApp connect and installs the COD confirmation playbook, Then M1 shows "Armed" even if the template status is `pending`.
- AC-02-02 Given M1 is reached and the COD template becomes `approved`, When the next COD order arrives and the message is delivered, Then M2 is marked with timestamp and the owner receives an in-app and email notice.
- AC-02-03 Given an approved template exists, When the owner uses "Send test to my WhatsApp", Then a message is delivered to the owner's verified number and M2-test (not M2) is recorded.
- AC-02-04 Given the owner leaves at step 3, When they return 2 days later, Then the wizard opens at step 3 with earlier steps marked done.
- AC-02-05 Given a trial workspace on day 14 23:59 IST with no plan, When the clock passes the trial end, Then all journeys and scheduled campaigns stop sending, data remains readable, and a "Choose plan" banner appears.
- AC-02-06 Given a trial workspace has sent 1,000 marketing messages, When a campaign tries to send more, Then the excess messages are `suppressed` with reason `trial_cap` and the owner is notified; transactional COD messages continue.

**Metrics:** time to M1 (p50/p90), time to M2 (p50/p90), M1 rate within 24 h, M2 rate within 72 h, step drop-off funnel, trial-to-paid conversion by M2 achieved vs not.

---

## F-03 Shopify connect and sync

**Goal:** Reliable, near-real-time sync of orders, checkouts, customers, products and fulfilments, with no silent gaps (FR-SHOP-*).

**User stories**
- As an owner, I want to connect my store in two clicks.
- As a marketer, I want cart and COD journeys to fire within a minute of the event.
- As an admin, I want to see if sync is healthy and resync if needed.

**UI notes**
- Settings → Store: connection card (shop domain, scopes, connected by, connected at), sync health (last event received, last reconciliation, backlog, errors in 24 h), "Resync last 7 days" button, COD gateway mapping list editor.
- Backfill progress bar in onboarding and in Store settings.

**Data touched:** `stores` (R/W), `inbound_events` (W by `app_ingress`; R by processor), `products` (W), `orders` (W), `order_items` (W), `checkouts` (W), `fulfillments` (W), `contacts` (W), `contact_identities` (W), `consents`/`consent_events` (W for Shopify marketing opt-in and derived transactional), `erasure_requests` (W from privacy webhooks), `audit_logs` (A).

**Business rules**
1. Ingress verifies Shopify HMAC; invalid → 401, not stored.
2. Idempotency key = Shopify webhook ID; duplicates acknowledged and ignored.
3. Event processing order is not guaranteed; processors use `updated_at` from payload and ignore stale updates.
4. Reconciliation every 15 min (HYPOTHESIS) for checkouts and orders updated in last 2 h; missed records upserted and counted as `reconciled_missed` metric.
5. COD detection by gateway name list (DEFAULT list + merchant edits).
6. `orders` write triggers consent: Shopify `accepts_marketing`-style fields → `marketing` consent per channel [EXT-VERIFY field names]; order with phone + current notice version → derived `transactional` consent if flag ON (OPEN, CR-004).
7. Uninstall → stop sends within 60 s; keep data per retention; reinstall within retention reconnects.
8. One store per workspace.

**Edge cases**
- Checkout without phone or email → stored, not enrollable.
- Order edited after creation (address change) → `orders` updated; COD confirmation state retained.
- Shopify rate limit on backfill → backoff; progress continues.
- Webhook burst on sale day → ingress scales; processing lag alert if > 2 min (HYPOTHESIS).
- Store currency not INR → amounts stored in store currency; analytics show currency code.
- Test orders → flagged and excluded from attribution and COD flows (DEFAULT).

**Acceptance criteria**
- AC-03-01 Given a valid Shopify `orders/create` webhook, When it reaches ingress, Then a row is inserted into `inbound_events` by role `app_ingress` and acknowledged within 500 ms p99.
- AC-03-02 Given the same webhook ID is delivered twice, When processed, Then exactly one `orders` row exists and no duplicate journey enrollment occurs.
- AC-03-03 Given a webhook with an invalid HMAC, When it reaches ingress, Then it is rejected with 401 and nothing is written.
- AC-03-04 Given a checkout update webhook is lost, When the reconciliation job runs, Then the checkout is upserted and the `reconciled_missed` counter increments.
- AC-03-05 Given an order whose gateway matches the COD mapping list, When synced, Then `orders.payment_method` (or equivalent field, doc 05) is `cod` and the COD confirmation trigger fires.
- AC-03-06 Given the merchant uninstalls the app, When `app/uninstalled` is received, Then all scheduled sends for that workspace are cancelled within 60 s and the owner is emailed.
- AC-03-07 Given a Shopify `customers/redact` privacy webhook, When received, Then an `erasure_requests` row is created in `approved` state and executed per F-04.

**Metrics:** webhook-to-processed latency p95; reconciliation misses per 1,000 events; backfill duration p50; sync error rate; uninstall rate.

---

## F-04 Contacts, consent ledger, suppression and erasure

**Goal:** One trustworthy contact record per person per workspace with an auditable consent history across three purposes, and a provable erasure path (FR-CON-*, FR-CNS-*, FR-SUP-*, FR-ERA-*; CR-001..016).

**User stories**
- As a marketer, I want to know exactly who I can message for marketing on WhatsApp.
- As a support agent, I want to opt someone out when they ask by phone.
- As an owner, I want to prove when and how a customer consented.
- As an owner, I want to delete a customer's data on request and get a certificate.

**UI notes**
- Contacts list: TanStack Table with columns name, masked/unmasked phone (by role), email, WA marketing, WA transactional, email marketing (chips: granted / withdrawn / unknown), last order, COD history summary.
- Contact profile tabs: Overview, Consent (history timeline from `consent_events`), Messages (timeline incl. inbound, read-only), Orders, Journeys, Segments.
- Consent change modal requires source and note; opt-in by member requires evidence text.
- Erasure request button on profile; Erasure queue page for owner/admin.
- CSV import wizard with mandatory consent declaration step.

**Data touched:** `contacts` (R/W), `contact_identities` (R/W), `consents` (R/W), `consent_events` (A), `suppression_list` (R/W), `erasure_requests` (R/W), `messages` (R/W on erasure), `inbound_messages` (R/W on erasure), `journey_enrollments` (W exit on erasure), `orders` (W pseudonymise per rules), `segment_members` (W remove), `contact_cod_stats` *(requested)* (R), `consent_notices` *(requested)* (R), `audit_logs` (A).

**Business rules**
1. Three purposes exactly: marketing, transactional, service (doc 00 §6.1).
2. `consents` holds current state per (contact, channel, purpose); every change appends to `consent_events` with `notice_version`, `source`, `actor`, `captured_at`, `withdrawn_at`.
3. Withdrawal always wins over later automated grants from the same source within 24 h (prevents a Shopify sync re-granting after STOP) — the conflict is logged.
4. Transactional derivation per FR-CNS-005 behind flag `derive_transactional_consent` (OPEN).
5. CSV import without declared marketing consent → `unknown`.
6. Erasure pseudonymises with HMAC-SHA256 using per-workspace KMS-derived key (doc 00 §6.2); no plain hashes.
7. Erased identity HMAC → `suppression_list` reason `erasure`.
8. Support agent may set marketing/transactional to withdrawn; cannot grant.

**Edge cases**
- Same phone appears on two Shopify customers → merged per FR-CON-002; consent = most restrictive per purpose until reviewed.
- Contact re-subscribes after erasure with fresh evidence → new contact; suppression entry for that HMAC removed only with recorded evidence by owner/admin.
- Erasure requested while a COD confirmation is pending → enrollment exited; order tag `cod-unconfirmed` not written (data gone); merchant notified.
- CSV with 10% invalid phones → imported rows flagged; summary report downloadable.
- Consent event arrives out of order (older timestamp) → applied to history, current state recomputed by latest `captured_at`.

**Acceptance criteria**
- AC-04-01 Given a contact with WhatsApp marketing consent `granted`, When they send "STOP", Then `consents` shows `withdrawn` for whatsapp × marketing within 60 s and a `consent_events` row records source `inbound_opt_out_keyword`.
- AC-04-02 Given a contact withdrew marketing consent 2 h ago, When a Shopify customer update arrives with marketing opt-in true, Then the state stays `withdrawn` and a conflict entry is logged for review.
- AC-04-03 Given a CSV import where the uploader declares no consent source, When imported, Then all new contacts have marketing consent `unknown` and appear as not sendable in segment counts.
- AC-04-04 Given an approved erasure request, When executed, Then `contacts` and `contact_identities` PII fields contain HMAC values or nulls, message bodies are deleted, the identity HMAC exists in `suppression_list`, and an `audit_logs` entry exists without PII.
- AC-04-05 Given an erased phone number is re-imported by CSV, When a campaign targets it, Then the send-time gate suppresses it with reason `suppressed:erasure`.
- AC-04-06 Given a support agent, When they try to set marketing consent to `granted`, Then the action is not available in UI and the API returns 403.
- AC-04-07 Given a data access request, When an admin exports the contact's data, Then a file containing profile, consent history and message metadata is generated and the export is audited.

**Metrics:** % contacts with known consent per purpose; opt-out processing latency p95; erasure completion time p50/p95; consent conflicts per 1,000 contacts.

---

## F-05 WhatsApp connect and templates

**Goal:** Connect a WABA via Embedded Signup as Tech Provider and manage templates end to end (FR-WA-*, FR-TPL-*).

**User stories**
- As an owner, I want to connect WhatsApp without talking to a BSP.
- As a marketer, I want to create a template, map variables to Shopify fields and know when Meta approves it.
- As an admin, I want to see if our number's quality is dropping before sends get blocked.

**UI notes**
- Channels → WhatsApp: connection card (display name, number, WABA ID, quality rating chip, messaging limit, billing mode "Meta bills you directly").
- Copy on card: "You pay Meta directly for WhatsApp messages. We add nothing." (doc 00 §3) — never "0% markup".
- Templates list: name, category, language, status chip, last synced, used-in (journeys/campaigns).
- Template editor: left form, right phone preview; variable mapper with fallback; character counters per Meta limits [EXT-VERIFY].

**Data touched:** `channel_accounts` (R/W), `provider_credentials` (W encrypted), `templates` (R/W), `template_versions` (R/W), `inbound_events` (R status webhooks), `message_charges` (R for cost estimates), `audit_logs` (A).

**Business rules**
1. All calls via `WhatsAppProvider` adapter; Meta Cloud API direct in P1.
2. Tokens envelope-encrypted (KMS ap-south-1, AES-256-GCM); never shown.
3. `whatsapp_billing_mode` = `merchant_direct_meta` for all P1 accounts.
4. Submitted template versions immutable; edits create a new version and resubmission.
5. Template status sync: webhook + poll every 30 min (HYPOTHESIS).
6. Playbook templates auto-submitted on playbook install in chosen languages (English, Hindi DEFAULT).
7. Marketing-category templates blocked from transactional journeys (SBR-2).

**Edge cases**
- Meta reclassifies a utility template as marketing [EXT-VERIFY] → template flagged; transactional journeys using it pause that step and alert.
- WABA quality drops to low → marketing sends throttled (CR-021) and admin alerted.
- Token revoked by merchant in Meta Business Manager → channel status `disconnected`; all sends pause; reconnect flow.
- Same template name exists in WABA (imported) → import links rather than duplicates.
- Payment method missing at Meta → Meta errors on send; surfaced as "Add payment method in Meta" with link [EXT-VERIFY].

**Acceptance criteria**
- AC-05-01 Given an owner completes Embedded Signup, When Meta returns WABA and phone IDs, Then a `channel_accounts` row is created with `whatsapp_billing_mode = merchant_direct_meta` and the token is stored only in encrypted form in `provider_credentials`.
- AC-05-02 Given a marketer submits a template, When Meta approves it, Then the `templates` status becomes `approved` within 5 min of the webhook (or next poll) and the marketer is notified.
- AC-05-03 Given a template is `rejected`, When the marketer opens it, Then the rejection reason is shown and editing creates a new `template_versions` row.
- AC-05-04 Given a marketing-category template, When a marketer adds it to a journey marked transactional, Then validation blocks publish with a clear message.
- AC-05-05 Given WABA quality changes to low, When the status webhook is processed, Then marketing sends for that number are throttled per rule and admins receive an alert; transactional sends continue.
- AC-05-06 Given any UI or API response, When inspected, Then no provider token value is present.

**Metrics:** Embedded Signup completion rate and duration; template approval rate and time-to-approval p50; quality rating distribution; reconnect events.

---

## F-06 Email channel

**Goal:** Send marketing and transactional email from the merchant's verified domain, in the same journeys as WhatsApp (FR-EML-*).

**User stories**
- As a marketer, I want email as a fallback when a customer has no WhatsApp consent.
- As an admin, I want guided DNS setup so emails land in inbox.

**UI notes**
- Channels → Email: domain card with SPF/DKIM/DMARC rows (status chips, copy buttons, "Check now").
- Email editor: blocks (text, image, button, product, divider, footer), mobile/desktop preview, test send, HTML mode for admins.
- Sender settings: from-name, from-address (on verified domain), reply-to.

**Data touched:** `channel_accounts` (R/W), `provider_credentials` (W if provider keys per workspace), `messages` (W), `message_events` (W), `message_charges` (W), `suppression_list` (R/W), `consents` (R/W unsubscribe), `consent_events` (A), `products` (R product blocks), `attribution_touches` (W clicks).

**Business rules**
1. Provider via adapter (SES ap-south-1 or Resend).
2. Marketing emails include unsubscribe link + List-Unsubscribe headers [EXT-VERIFY]; transactional include preference link only.
3. Hard bounce / complaint → `suppression_list`.
4. Unverified domain → shared subdomain, 200/day cap (HYPOTHESIS), trial only.
5. Included sends per plan; overage billed via wallet (`message_charges` → `wallet_ledger`).
6. Open events labelled "unreliable" in reports; clicks used for attribution.

**Edge cases**
- DMARC `p=reject` on merchant domain without alignment → block sending until fixed.
- Wallet at zero and over included volume → email sends paused; WhatsApp unaffected.
- Product block references a deleted product → block hidden at render, warning in editor.
- Very large image → compressed/limited (HYPOTHESIS 1 MB).

**Acceptance criteria**
- AC-06-01 Given DNS records are correctly published, When the admin clicks "Check now", Then SPF, DKIM and DMARC show "Verified" and the domain becomes sendable.
- AC-06-02 Given a marketing email is delivered, When the recipient clicks unsubscribe, Then email × marketing consent becomes `withdrawn` within 60 s and future marketing emails are suppressed.
- AC-06-03 Given an email hard-bounces, When the bounce event is processed, Then the address is added to `suppression_list` with reason `hard_bounce`.
- AC-06-04 Given a journey step "Send WhatsApp, else Email", When the contact has no WhatsApp marketing consent but has email marketing consent, Then an email is sent and the step run records the fallback reason.
- AC-06-05 Given a workspace exceeds its included email volume and the wallet balance is insufficient, When an email send is attempted, Then it is `suppressed` with reason `insufficient_balance` and owner/billing are alerted.
- AC-06-06 Given an email link click, When processed, Then an `attribution_touches` row is written with the contact, message and timestamp.

**Metrics:** domain verification completion rate; delivery rate; bounce and complaint rates; click-through rate; fallback sends share.

---

## F-07 Minimal inbound processing

**Goal:** Turn WhatsApp button replies, quick replies and opt-out keywords into journey events and consent changes, without a shared inbox UI (FR-INB-*; doc 00 §4).

**User stories**
- As a merchant, I want a customer's "Confirm" tap to tag the Shopify order automatically.
- As a customer, I want "STOP" to work immediately.
- As a support agent, I want to see what a customer typed so I can follow up by phone or email.

**UI notes**
- No inbox. Inbound messages appear on the contact's Messages timeline (read-only, bubble style).
- Settings → Inbound: opt-out keyword list (editable), opt-in keyword list, auto-acknowledgement text, notification digest toggle for free-text replies.

**Data touched:** `inbound_events` (W by `app_ingress`, R), `inbound_messages` (W), `messages` (R context lookup), `journey_enrollments` (R/W), `journey_step_runs` (W), `consents` (W), `consent_events` (A), `suppression_list` (R), `webhook_deliveries` (W via event emit), `cod_confirmations` *(requested)* (W).

**Business rules**
1. Button/quick reply matched by context message ID → originating `messages` row → enrollment + step. Unmatched replies stored as free text.
2. Opt-out keyword match: case-insensitive, trimmed, exact match against list (DEFAULT: STOP, UNSUBSCRIBE, STOP ALL, plus HYPOTHESIS Hindi list). STOP → marketing withdrawn; STOP ALL → marketing + transactional withdrawn.
3. Confirmation reply after opt-out sent as service message (within service window [EXT-VERIFY]).
4. Late button replies (after timeout) still recorded; state change applies only if the business rule allows (e.g. COD Confirm after unconfirmed → becomes confirmed late, tagged `cod-confirmed-late`).
5. Customer-initiated message creates `service` consent for the window.
6. Every inbound emits `message.inbound` outbound webhook.

**Edge cases**
- Customer taps the same button twice → second tap idempotent.
- Customer taps Confirm then Cancel → latest wins, both recorded; support notified on reversal.
- Reply to a message older than the enrollment's retention → stored as free text only.
- Media inbound (image/voice) → stored metadata + media reference (retention per doc 10); not processed.
- Keyword inside a sentence ("please stop calling") → not auto-processed (exact match rule); flagged for support digest.

**Acceptance criteria**
- AC-07-01 Given a COD confirmation message with buttons, When the customer taps "Confirm", Then an `inbound_messages` row is linked to the originating message and the enrollment branches to the Confirm path within 30 s p95.
- AC-07-02 Given any contact, When they send "stop" (lowercase, with trailing space), Then WhatsApp marketing consent is withdrawn and a confirmation message is sent once.
- AC-07-03 Given a contact sends "STOP ALL", When processed, Then marketing and transactional consents for WhatsApp are withdrawn and subsequent COD/order-status WhatsApp messages are suppressed.
- AC-07-04 Given a free-text reply "my address is wrong", When received, Then it appears read-only on the contact timeline, no reply composer is shown, and the support digest includes it if enabled.
- AC-07-05 Given the same button reply webhook is delivered twice, When processed, Then only one branch transition occurs.
- AC-07-06 Given an inbound message, When processed, Then a `message.inbound` event is queued to subscribed webhook endpoints.

**Metrics:** inbound processing latency p95; % button replies matched; opt-out keyword volume; unmatched free-text volume (signal for P2 inbox demand).

---

## F-08 Segments incl. RFM

**Goal:** Let marketers define audiences with rules and use prebuilt RFM cohorts (FR-SEG-*).

**User stories**
- As a marketer, I want "Champions who bought skincare in last 90 days and have WA marketing consent".
- As a marketer, I want to see how many I can actually message before I build a campaign.
- As an owner, I want segments using COD history (e.g. customers with 2+ cancelled COD orders).

**UI notes**
- Segment builder: nested AND/OR groups; field picker grouped (Profile, Consent, Orders, Checkouts, Engagement, COD history, Custom).
- Live count panel: total / sendable WA marketing / sendable email marketing / suppressed.
- RFM page: grid of named cohorts with counts and revenue share; "Create campaign" from a cohort.

**Data touched:** `segments` (R/W), `segment_members` (R/W), `contacts` (R), `consents` (R), `orders` (R), `order_items` (R), `checkouts` (R), `message_events` (R), `suppression_list` (R), `contact_cod_stats` *(requested)* (R), `daily_metrics` (R).

**Business rules**
1. Dynamic segments refresh on relevant events (for journey entry) + nightly full refresh; static segments snapshot at creation.
2. RFM: quintiles per workspace over trailing 365 days (DEFAULT); recomputed nightly; cohort names fixed list (HYPOTHESIS).
3. Workspaces with < 200 customers with orders (HYPOTHESIS) see a notice that RFM is low-confidence.
4. Segment in use cannot be deleted.
5. Counts exclude erased contacts.

**Edge cases**
- Segment rule references a deleted custom attribute → segment flagged invalid; dependent campaign blocked.
- Very broad segment (all contacts) used in campaign → large-send guard (F-09).
- Contact enters and exits a dynamic segment rapidly → journey entry respects re-entry policy.
- Timezone boundary for "last 7 days" → workspace timezone.

**Acceptance criteria**
- AC-08-01 Given a segment "orders_count ≥ 2 AND WA marketing granted", When saved, Then the count panel shows total and sendable counts within 3 s p95 for 2 lakh contacts.
- AC-08-02 Given the nightly RFM job, When it completes, Then each contact with orders belongs to exactly one RFM cohort segment.
- AC-08-03 Given a dynamic segment used as a journey trigger, When a contact's order makes them match, Then they enter the segment within 5 min and the journey enrollment respects the re-entry policy.
- AC-08-04 Given a segment used by an active campaign, When a marketer tries to delete it, Then deletion is blocked and the dependent campaign is listed.
- AC-08-05 Given an analyst, When they export a segment, Then only aggregate data is exported (no phone/email).
- AC-08-06 Given a workspace with 150 ordering customers, When the RFM page loads, Then a low-confidence notice is shown.

**Metrics:** segments created per workspace; % campaigns using RFM cohorts; segment refresh latency; count-preview latency.

---

## F-09 Broadcast campaigns

**Goal:** One-off or scheduled WhatsApp or Email sends to segments, with honest pre-send numbers and controls (FR-CMP-*).

**User stories**
- As a marketer, I want to schedule a drop announcement to my RFM "Loyal" cohort for Friday 11 am.
- As an owner, I want to see estimated Meta cost before sending, knowing Meta bills me directly.
- As an admin, I want marketers' campaigns to need my approval (optional).

**UI notes**
- Campaign wizard: Audience → Content → Schedule → Review. Review screen shows audience, exclusions breakdown (no consent, suppressed, frequency cap, quiet hours deferral), estimated cost ("Estimate. Meta bills you directly."), send window.
- Live progress view: sent / delivered / read / failed counters; Pause / Resume / Cancel.
- Report page with attributed orders and revenue (F-12).

**Data touched:** `campaigns` (R/W), `campaign_runs` (W), `segments` (R), `segment_members` (R), `templates` (R), `messages` (W), `message_events` (R), `message_charges` (W), `consents` (R), `suppression_list` (R), `attribution_touches` (R), `conversions` (R), `audit_logs` (A).

**Business rules**
1. Audience resolved at send time (dynamic) — snapshot stored in `campaign_runs` for reporting.
2. SBR-1 send-time gate per message.
3. Throttle per channel account (Meta tier [EXT-VERIFY]; email provider rate).
4. Large-send guard > 10,000 recipients (HYPOTHESIS): typed confirmation.
5. Approval toggle: if on, marketer can schedule only after admin/owner approval.
6. Cancel stops messages not yet handed to provider; handed-off messages cannot be recalled.
7. Dry-run endpoint returns the same review numbers (FR-API-007).
8. Trial cap applies (F-02).

**Edge cases**
- Template becomes paused/disabled by Meta mid-send → remaining messages `failed` with reason; campaign status `partially_sent`; alert.
- Segment empty at send time → campaign skipped with notice.
- Workspace runs out of trial cap mid-send → remaining `suppressed: trial_cap`.
- Scheduled time falls in quiet hours → warning at schedule; deferred to 09:00 unless admin overrides.
- Duplicate contacts across two selected segments → deduplicated.

**Acceptance criteria**
- AC-09-01 Given a segment of 5,000 contacts of whom 3,200 have WA marketing consent and 50 are suppressed, When the marketer opens Review, Then sendable = 3,150 (excluding frequency-capped) and each exclusion reason count is shown.
- AC-09-02 Given a scheduled campaign, When the schedule time arrives, Then a `campaign_runs` row is created and messages start within 60 s.
- AC-09-03 Given a running campaign, When the marketer clicks Cancel, Then no further messages are handed to the provider and the run ends `cancelled` with counts.
- AC-09-04 Given a contact withdrew consent after scheduling but before their message is sent, When their turn comes, Then the message is `suppressed` with reason `no_consent`.
- AC-09-05 Given the approval toggle is on, When a marketer tries to schedule, Then the campaign moves to `awaiting_approval` and admins are notified; only after approval can it send.
- AC-09-06 Given a campaign with 12,000 recipients, When the marketer clicks Send, Then a typed-confirmation dialog is required.
- AC-09-07 Given the Review screen, When cost is shown for WhatsApp, Then it is labelled "Estimate" with text that Meta bills the merchant directly, and no "markup" wording appears.

**Metrics:** campaigns per workspace per month; delivery/read/click rates; opt-out rate per campaign (guardrail ≤ 0.5%); attributed revenue per 1,000 messages.

---

## F-10 Visual journey builder and engine

**Goal:** A canvas to build multi-step, branching WhatsApp + Email automations on durable execution, available on all plans (FR-JRN-*).

**User stories**
- As a marketer, I want to drag a delay, a condition and a WhatsApp send and publish in minutes.
- As a marketer, I want WhatsApp first and Email fallback in one flow.
- As a developer, I want a webhook node to call our system at a step.
- As an owner, I want to see how many people are at each step and the revenue made.

**UI notes**
- React Flow canvas; left node palette; right inspector; top bar: version selector, Validate, Test, Publish, Pause.
- Node badges show live counts (in step, passed, exited) and template status.
- Validation panel lists errors (block publish) and warnings (allow publish).
- Mobile: view + pause only.

**Data touched:** `journeys` (R/W), `journey_versions` (R/W), `journey_enrollments` (R/W), `journey_step_runs` (W), `playbooks` (R), `templates` (R), `messages` (W), `message_events` (R), `segments` (R), `orders`/`checkouts`/`fulfillments` (R), `contacts` (R/W attribute updates), `webhook_endpoints` (R for webhook node), `conversions` (R), `audit_logs` (A).

**Business rules**
1. Node types per FR-JRN-001; triggers per FR-JRN-002.
2. Each journey has `purpose` (marketing/transactional); sends check purpose consent (SBR-2).
3. Publish creates immutable `journey_versions`; enrollments bound to their version.
4. Re-entry policy DEFAULT: once per 30 days (HYPOTHESIS) for marketing; per order for transactional.
5. Multiple journeys per trigger allowed; mutual-exclusion groups prevent double messaging (e.g. cart journey A vs B).
6. Goal/exit conditions evaluated on every relevant event, not only at steps.
7. Durable delays via Trigger.dev; delays survive deploys; step runs retried on transient failure (max 3, HYPOTHESIS).
8. Webhook node: signed with endpoint secret; timeout 10 s; failure path configurable (continue / exit).
9. "Update order" node limited to tags/notes and, where enabled, cancel (COD only).

**Edge cases**
- Template not yet approved at publish → allowed (armed); at send time if still not approved → step waits up to expiry then fails with reason.
- Edit and republish while 10,000 enrollments in delay → old enrollments continue on old version.
- Contact erased mid-journey → enrollment exited.
- Circular path → validation error.
- Trigger.dev outage → delays resume after recovery; messages past expiry are cancelled not sent late.

**Acceptance criteria**
- AC-10-01 Given a draft journey with an unreachable node, When Validate runs, Then publish is blocked and the node is highlighted.
- AC-10-02 Given a published journey with a 30-minute delay, When a deploy happens during the delay, Then the enrollment continues and the send occurs within 60 s p95 after delay expiry.
- AC-10-03 Given a contact enrolled in v1, When v2 is published, Then the contact completes on v1 and new entrants use v2.
- AC-10-04 Given a goal "order placed", When the contact places an order while waiting in a delay, Then the enrollment exits immediately and no further messages are sent.
- AC-10-05 Given a marketing-purpose journey, When the contact has only transactional consent, Then the send step is suppressed with reason `no_consent` and the fallback path (if any) is taken.
- AC-10-06 Given two journeys on the same trigger in one mutual-exclusion group, When a contact qualifies for both, Then they are enrolled only in the higher-priority journey.
- AC-10-07 Given a webhook node pointing to an endpoint that returns 500, When the node runs with failure path "continue", Then the step is recorded failed and the enrollment proceeds.

**Metrics:** journeys published per workspace; active enrollments; step failure rate; median time from delay expiry to send; revenue per journey.

---

## Prebuilt playbooks (F-11A … F-11F) — common rules

| Rule | Detail |
|---|---|
| PB-1 | Each playbook is a global `playbooks` definition. Install creates `journeys` + `journey_versions` in the workspace; merchant can edit everything. |
| PB-2 | Install wizard: channels (WhatsApp, Email, both), language(s), defaults review, template auto-submit, publish (M1). |
| PB-3 | All timing numbers below are **DEFAULTS** (editable). Numbers we have not validated are also marked HYPOTHESIS. |
| PB-4 | Platform updates to a playbook are offered as "Update available", never auto-applied (FR-PBK-008). |
| PB-5 | Competitive reference: Kwik case studies show welcome, cart 1/2/3, browse, COD confirmation and prepaid nudge flows with cart delay 30 min [DIGEST §1][CONFIRMED]; Interakt's abandoned checkout fires after 15 min [DIGEST §3][CONFIRMED]. |

---

## F-11A Playbook: abandoned cart 1/2/3

**Goal:** Recover abandoned checkouts with up to three timed reminders across WhatsApp and Email (FR-PBK-001).

**User stories**
- As a founder, I want reminders to stop the moment the customer buys.
- As a marketer, I want a discount only on the last reminder, using my own code.
- As a marketer, I want email used when WhatsApp isn't allowed.

**UI notes**
- Install screen shows timeline: Reminder 1 at **30 min (DEFAULT)**, Reminder 2 at **24 h (DEFAULT)**, Reminder 3 at **72 h (DEFAULT)** after abandonment.
- Each reminder card: channel order (WA → Email fallback), template preview with cart items + recovery link, optional discount code field (Reminder 3 only by DEFAULT).
- Report: enrolled, reminded (1/2/3), recovered, recovered revenue, recovery rate by step.

**Data touched:** `checkouts` (R), `orders` (R goal), `contacts` (R), `consents` (R), `journeys`/`journey_versions`/`journey_enrollments`/`journey_step_runs` (R/W), `templates` (R), `messages` (W), `message_events` (R), `message_charges` (W), `attribution_touches` (W), `conversions` (R/W), `playbooks` (R).

**Business rules**
1. Trigger: checkout created/updated with phone or email, no completed order for that checkout token, abandonment age ≥ first delay.
2. Purpose = marketing (cart reminders treated as marketing; requires marketing consent per channel) — [EXT-VERIFY: Meta template category for cart reminders is typically marketing].
3. Delays measured from last checkout activity (`checkouts.updated_at`).
4. Exit on: order by same checkout token or same contact within window; contact opt-out; erasure.
5. One active cart enrollment per contact; newer checkout replaces older enrollment (older exits with reason `superseded`).
6. Recovery link uses Shopify checkout recovery URL [EXT-VERIFY] wrapped by click tracker.
7. Discount code is merchant-provided (P1 does not create Shopify discounts automatically — Could later).
8. Quiet hours: reminders deferred; Reminder 1 expires if deferred beyond 6 h (SBR-8) and the flow proceeds to Reminder 2 schedule.
9. Minimum cart value filter (DEFAULT ₹0, editable).

**Edge cases**
- Customer completes order via a different checkout (new token) → contact-level exit rule catches it.
- Checkout with only email and no email consent → not enrolled; counted as `not_eligible_consent`.
- Product in cart goes out of stock → reminder still sent (DEFAULT) with option "skip if any item out of stock".
- COD order placed after Reminder 1 → exit; attribution touch recorded (last-click if clicked).
- Multiple checkouts within minutes (cart edits) → treated as one abandonment (latest).

**Acceptance criteria**
- AC-11A-01 Given a checkout with phone and WA marketing consent abandoned at 10:00, When 10:30 arrives with no order, Then Reminder 1 is sent via WhatsApp within 60 s p95.
- AC-11A-02 Given Reminder 1 was sent, When the contact places an order at 11:00, Then the enrollment exits with reason `goal_reached` and Reminders 2 and 3 are never sent.
- AC-11A-03 Given a contact with no WA marketing consent but email marketing consent, When Reminder 1 is due, Then an email is sent instead and the step run records `fallback:no_wa_consent`.
- AC-11A-04 Given abandonment at 20:45 and quiet hours 21:00–09:00, When Reminder 1 falls due at 21:15, Then it is deferred; since 09:00 is beyond the 6 h expiry, Reminder 1 is cancelled with reason `expired_quiet_hours` and Reminder 2 remains scheduled at 24 h.
- AC-11A-05 Given the merchant set a discount code on Reminder 3 only, When Reminders 1 and 2 are rendered, Then no discount appears; Reminder 3 includes the code.
- AC-11A-06 Given a contact with an active cart enrollment creates a new checkout, When processed, Then the old enrollment exits `superseded` and a new one starts with fresh delays.
- AC-11A-07 Given the merchant changes Reminder 1 delay to 15 min and republishes, When new abandonments occur, Then they use 15 min; in-flight enrollments keep 30 min.

**Metrics:** recovery rate (recovered/enrolled); recovered revenue; revenue per reminder step; opt-outs per 1,000 reminders; % enrolled via email fallback.

---

## F-11B Playbook: COD confirmation

**Goal:** Get explicit customer confirmation for COD orders before dispatch, and give the merchant clear states (FR-PBK-002; UJ-03).

**User stories**
- As a founder, I want every COD order confirmed on WhatsApp before I ship.
- As an ops manager, I want a list of unconfirmed and cancel-requested COD orders each morning.
- As an ops manager, I want "Change address" requests to reach me quickly.
- As a founder, I do not want orders auto-cancelled unless I choose so.

**UI notes**
- Install screen: template preview with three buttons **Confirm / Cancel / Change address**; settings: reminder after **4 h (DEFAULT, HYPOTHESIS)**, timeout **24 h (DEFAULT, HYPOTHESIS)**, "On Cancel: also cancel order in Shopify" **OFF (DEFAULT)**, "On timeout: auto-cancel order in Shopify" **OFF (DEFAULT)**, Shopify tags (editable names), email fallback toggle.
- **COD orders view** (support agent): filters by state (pending, sent, reminded, confirmed, cancel requested, address change requested, unconfirmed, failed), order age, value; actions: Resend, Mark confirmed (requires note), Open in Shopify. Bulk export CSV.
- Shows COD history attributes on each row (counts from `contact_cod_stats` *(requested)*).

**Data touched:** `orders` (R/W tags/notes/cancel), `contacts` (R), `consents` (R), `templates` (R), `messages` (W), `message_events` (R), `inbound_messages` (R), `journey_enrollments`/`journey_step_runs` (R/W), `cod_confirmations` *(requested)* (W), `contact_cod_stats` *(requested)* (W), `message_charges` (W), `webhook_deliveries` (W via events), `audit_logs` (A for manual actions and Shopify cancels).

**Business rules**
1. Trigger: order created with payment method `cod` (F-03 mapping), not a test order, phone present.
2. Purpose = transactional; requires transactional consent (derived per FR-CNS-005, OPEN). Template category utility [EXT-VERIFY].
3. Send immediately (DEFAULT 0 min; optional delay to batch e.g. 2 min).
4. **Confirm** → state `confirmed`; Shopify tag `cod-confirmed`; optional thanks message; emit `cod.confirmed`.
5. **Cancel** → state `cancel_requested`; tag `cod-cancel-requested`; acknowledgement message; if "also cancel in Shopify" ON → cancel order via API with reason "customer" [EXT-VERIFY API behaviour, refunds N/A for COD]; emit `cod.cancel_requested`.
6. **Change address** → state `address_change_requested`; tag `cod-address-change`; acknowledgement asking customer to reply with the full new address (free text stored, F-07); support digest/notification; emit `cod.address_change_requested`. After support updates the address in Shopify, they may click Resend to restart confirmation.
7. No reply by reminder time → one reminder (same buttons).
8. No reply by timeout → state `unconfirmed`; tag `cod-unconfirmed`; emit `cod.unconfirmed`; if "auto-cancel on timeout" ON → cancel order in Shopify; else nothing else.
9. Message failed / not on WhatsApp → email fallback if enabled and transactional email consent; else state `failed` → treated as `unconfirmed` at timeout.
10. Order fulfilled or cancelled by merchant before reply → enrollment exits; state frozen.
11. Late reply after `unconfirmed`: Confirm → `confirmed` with tag `cod-confirmed-late` (unless order already cancelled); Cancel → `cancel_requested`.
12. Shopify cancellation actions always written to `audit_logs` with actor `system` and setting reference.

**Edge cases**
- Customer taps Confirm then Cancel → final state cancel_requested; support notified of reversal.
- Order edited (items/value) after confirmation → no re-confirmation (DEFAULT); option "reconfirm if value increases by > X%" (Could).
- Multiple COD orders from same contact in 10 min → separate confirmations, messages reference order numbers.
- Template paused by Meta → fallback email; alert admin.
- Merchant uses a third-party COD app that changes gateway naming → mapping list editable; unmatched gateways shown in Store settings as "unknown gateways seen".
- STOP ALL received → transactional withdrawn; subsequent COD orders `failed:no_consent`, visible in COD view.

**Acceptance criteria**
- AC-11B-01 Given a COD order with phone and transactional consent, When the order is created, Then the confirmation template with Confirm / Cancel / Change address buttons is sent within 60 s p95 and state = `sent`.
- AC-11B-02 Given state `sent`, When the customer taps Confirm, Then within 30 s p95 the Shopify order has tag `cod-confirmed`, state = `confirmed`, and a `cod.confirmed` webhook event is queued.
- AC-11B-03 Given default settings (Shopify cancel OFF), When the customer taps Cancel, Then the order is tagged `cod-cancel-requested` and is **not** cancelled in Shopify.
- AC-11B-04 Given "also cancel in Shopify" is ON, When the customer taps Cancel, Then the order is cancelled via Shopify API, the action is in `audit_logs`, and the customer receives an acknowledgement.
- AC-11B-05 Given no reply, When 4 h pass, Then exactly one reminder is sent; When 24 h pass with no reply, Then state = `unconfirmed`, tag `cod-unconfirmed` is added, and with default settings the order is not cancelled.
- AC-11B-06 Given "auto-cancel on timeout" is ON, When the timeout passes, Then the order is cancelled in Shopify and `audit_logs` records actor `system` with the setting reference.
- AC-11B-07 Given the customer taps Change address, When processed, Then the order is tagged `cod-address-change`, an acknowledgement asking for the new address is sent, and support agents see the request in the COD view and notification digest.
- AC-11B-08 Given the merchant fulfils the order before any reply, When the fulfilment event arrives, Then the enrollment exits and no reminder is sent.
- AC-11B-09 Given a support agent clicks "Mark confirmed" with a note, When saved, Then state = `manually_confirmed`, tag `cod-confirmed` is written, and an audit entry records the agent.

**Metrics:** response rate (any button); confirm/cancel/address-change shares; unconfirmed rate; time-to-response p50; cancel-before-dispatch count; downstream: RTO-tagged rate for confirmed vs unconfirmed (where merchant tags RTO).

---

## F-11C Playbook: COD-to-prepaid nudge

**Goal:** Offer COD customers a simple payment link to switch to prepaid, with an optional merchant-set discount (FR-PBK-003).

**User stories**
- As a founder, I want to reduce COD share by offering a one-tap payment link.
- As a founder, I want to decide whether to give ₹X or Y% off for paying now — or nothing.
- As an ops manager, I want paid orders clearly marked so we don't collect cash at the door.

**UI notes**
- Install screen: timing options — **with COD confirmation** (as a follow-up message after Confirm, DEFAULT) or standalone at **15 min after order (DEFAULT, HYPOTHESIS)**; discount: None (DEFAULT) / flat ₹ / % with max cap; link expiry **24 h (DEFAULT, HYPOTHESIS)**; payment link provider (per spike S-5 outcome).
- Report: nudges sent, link clicks, payments, conversion rate, discount cost, prepaid revenue.

**Data touched:** `orders` (R/W tags/notes/financial status per S-5), `contacts` (R), `consents` (R), `templates` (R), `messages` (W), `message_events` (R), `payment_links` *(requested)* (W), `journey_enrollments`/`journey_step_runs` (R/W), `attribution_touches` (W), `conversions` (W `cod_to_prepaid` type), `message_charges` (W), `audit_logs` (A).

**Business rules**
1. Trigger: COD order created (standalone) or COD confirmation Confirm branch (combined).
2. **Purpose classification (CR-005, OPEN):** no discount → transactional/utility; with discount → marketing purpose and marketing template; requires marketing consent. Install wizard switches template and shows this rule.
3. Payment link amount = order total − discount (if any); currency INR.
4. Payment link created via mechanism chosen in spike S-5 (options: Shopify-native order payment/invoice link; merchant's own payment gateway account link; never PLATFORM's own merchant account — we do not collect merchant's customer money) [EXT-VERIFY each].
5. On payment success webhook: mark order paid per S-5 mechanism, tag `cod-converted-prepaid`, send thanks, emit `cod.converted_to_prepaid`.
6. Link expiry → link invalid; order stays COD; no further nudges (DEFAULT max 1 nudge, optional 1 reminder).
7. Discount applied only at payment (not by editing order beforehand); discount amount recorded on `payment_links` *(requested)*.
8. If COD confirmation state is `cancel_requested` or order cancelled → nudge not sent / link cancelled.

**Edge cases**
- Customer pays and also taps Cancel → payment wins; support alerted to manual review (refund path is merchant-handled).
- Payment succeeds after link expiry (gateway delay) → accepted if gateway confirms; flagged.
- Partial payment not supported → link is full amount only.
- Order edited after link creation → link cancelled and recreated (Could) or flagged for support (DEFAULT).
- Merchant has no supported gateway → playbook install blocked with explanation.

**Acceptance criteria**
- AC-11C-01 Given combined mode and the customer taps Confirm on COD confirmation, When processed, Then a payment link nudge is sent within 60 s p95 with the order total.
- AC-11C-02 Given the merchant set a 5% discount capped at ₹100 on a ₹1,500 order, When the link is created, Then the amount is ₹1,425 and the template used is in the marketing category.
- AC-11C-03 Given discount = None, When the nudge is sent, Then it uses a utility template and requires transactional consent only (subject to CR-005 outcome).
- AC-11C-04 Given the customer pays via the link, When the payment success event arrives, Then the order is marked per S-5 mechanism, tagged `cod-converted-prepaid`, and a `cod.converted_to_prepaid` event is emitted.
- AC-11C-05 Given the link expires unpaid, When 24 h pass, Then the link status = `expired`, the order remains COD, and no further nudges are sent under default settings.
- AC-11C-06 Given the order was cancelled before the nudge time, When the nudge falls due, Then it is not sent and the enrollment exits `order_cancelled`.

**Metrics:** COD-to-prepaid conversion rate; discount cost per converted order; prepaid revenue; time-to-pay p50; impact on COD confirmation response rate in combined mode.

---

## F-11D Playbook: welcome

**Goal:** Greet new subscribers/customers and drive a first or second purchase (FR-PBK-004).

**User stories**
- As a marketer, I want new customers with marketing consent to get a brand intro and a reason to come back.
- As a marketer, I want the series to stop if they buy.

**UI notes**
- Install: 3 messages at **immediate, day 2, day 5 (DEFAULT, HYPOTHESIS)**; channel WA → Email fallback; optional welcome code (merchant-provided).
- Report: enrolled, delivered per step, first-order conversion, revenue.

**Data touched:** `contacts` (R), `consents` (R), `orders` (R goal), `templates` (R), `messages` (W), `journey_*` (R/W), `attribution_touches` (W), `conversions` (R).

**Business rules**
1. Trigger: Shopify customer created with marketing consent on at least one channel, or marketing consent newly granted (P1 sources: Shopify signup/checkout opt-in, API, CSV with declared consent). Pop-ups/lead capture are P2.
2. Purpose = marketing.
3. Exit on order (for "first purchase" variant) or continue (for "post-first-order" variant — merchant chooses at install).
4. Re-entry: never (DEFAULT).
5. CSV-imported contacts do not trigger welcome by DEFAULT (avoid blasting old lists); toggle exists.

**Edge cases**
- Customer created via a COD order (no marketing consent) → no welcome; transactional messages unaffected.
- Consent withdrawn after message 1 → messages 2–3 suppressed.
- Bulk import of 50,000 contacts with toggle ON → large-send guard-style confirmation.

**Acceptance criteria**
- AC-11D-01 Given a Shopify customer created with WA marketing consent, When processed, Then message 1 is sent within 2 min (subject to quiet hours).
- AC-11D-02 Given the contact places an order on day 1 in "first purchase" variant, When processed, Then the enrollment exits and messages 2–3 are not sent.
- AC-11D-03 Given CSV import with welcome toggle OFF (default), When contacts are imported, Then none are enrolled.
- AC-11D-04 Given a contact already completed welcome, When consent is re-granted later, Then they are not re-enrolled (re-entry never).
- AC-11D-05 Given a contact without any marketing consent, When created via a COD order, Then no welcome enrollment exists and the skip reason is counted.

**Metrics:** first-order conversion within 14 days; welcome revenue; opt-out rate within series.

---

## F-11E Playbook: browse abandonment

**Goal:** Nudge identified shoppers who viewed products but did not add to cart or check out (FR-PBK-005; doc 01 §15 C-5).

**User stories**
- As a marketer, I want to remind a known customer about a product they looked at yesterday.
- As an owner, I want this to respect privacy and not be creepy or frequent.

**UI notes**
- Install: requires enabling storefront tracking (app embed/pixel per spike S-3) — a checklist item; trigger after **60 min of no cart/checkout (DEFAULT, HYPOTHESIS)**; frequency **max once per 7 days per contact (DEFAULT)**; minimum views (DEFAULT 1 product view).
- Badge "Beta" if S-3 fallback is used.
- Report: identified viewers, enrolled, messaged, clicks, orders.

**Data touched:** `inbound_events` (W storefront events via ingress), `contacts`/`contact_identities` (R identity resolution), `products` (R), `checkouts`/`orders` (R exit), `consents` (R), `templates` (R), `messages` (W), `journey_*` (R/W), `attribution_touches` (W).

**Business rules**
1. Only **identified** contacts: logged-in Shopify customer, or a visitor whose browser carries a PLATFORM click token from a prior message (signed, expiring) [EXT-VERIFY storefront cookie/consent rules]. No fingerprinting.
2. Purpose = marketing; requires marketing consent.
3. Exit if add-to-cart/checkout/order within the wait, or cart journey takes over (mutual-exclusion group with F-11A; cart has priority).
4. Message shows last viewed product (image, name, link).
5. Storefront tracking respects the store's cookie/consent banner signals where available [EXT-VERIFY Shopify Customer Privacy API].

**Edge cases**
- Anonymous visitor → no enrollment (counted as `unidentified`).
- Viewed product deleted/out of stock → skip (DEFAULT).
- Shared device (identity token from another person) → token expiry short (7 days HYPOTHESIS) reduces risk; message shows generic product nudge, no personal details beyond product.
- High-traffic stores → event sampling not allowed for identified users; ingress throughput per NFR-THR-004.

**Acceptance criteria**
- AC-11E-01 Given a logged-in customer with WA marketing consent views product P and does nothing else for 60 min, When the wait ends, Then a browse message featuring P is sent.
- AC-11E-02 Given the same customer adds P to cart within 60 min, When the wait ends, Then no browse message is sent and the enrollment exits `cart_started`.
- AC-11E-03 Given a browse message was sent 3 days ago, When the customer browses again, Then no new enrollment is created (7-day cap).
- AC-11E-04 Given an anonymous visitor without click token, When they view products, Then no contact is created and no enrollment occurs.
- AC-11E-05 Given the store's consent banner signals the visitor declined analytics/marketing tracking, When product views occur, Then no browse events are stored for that visitor [EXT-VERIFY signal availability].
- AC-11E-06 Given a contact qualifies for both cart and browse journeys, When both triggers fire, Then only the cart journey enrolls.

**Metrics:** identified-viewer share; browse enrollments; click rate; conversion; opt-out rate (guardrail — browse nudges are most likely to feel intrusive).

---

## F-11F Playbook: order status / shipping

**Goal:** Automatically inform customers about order confirmation, shipment and delivery events to cut "where is my order" queries (FR-PBK-006).

**User stories**
- As an ops manager, I want customers to get a tracking link as soon as we fulfil.
- As a founder, I want prepaid and COD customers to get order confirmation on WhatsApp.

**UI notes**
- Install: toggles per event — Order confirmed (prepaid orders by DEFAULT; COD orders use F-11B instead), Shipped (with tracking link), Out for delivery, Delivered, Cancelled. Events not available from Shopify for a store are shown as "Not available — depends on your shipping app updating Shopify" [EXT-VERIFY].
- Report: messages per event type, delivery rate, click on tracking.

**Data touched:** `orders` (R), `fulfillments` (R), `contacts` (R), `consents` (R), `templates` (R), `messages` (W), `message_events` (R), `journey_*` (R/W), `message_charges` (W).

**Business rules**
1. Purpose = transactional; requires transactional consent (OPEN derivation).
2. Triggers: order paid/created (prepaid), fulfilment created (shipped), fulfilment event/shipment status updates (out for delivery, delivered) [EXT-VERIFY availability via Shopify], order cancelled.
3. Each event sent at most once per order per event type (multiple fulfilments → one message per fulfilment).
4. No marketing content in these templates (SBR-2; Meta utility rules [EXT-VERIFY]).
5. Quiet hours do not apply to transactional, but a softer window applies for out-for-delivery (DEFAULT 07:00–21:00, HYPOTHESIS).
6. Expiry 48 h (SBR-8): stale status messages are not sent late.

**Edge cases**
- Partial fulfilment → "Part of your order has shipped" variant.
- Tracking URL missing → message without link + support contact.
- Order cancelled after shipping message → cancellation message sent.
- COD order: order-confirmed message suppressed when F-11B active (avoid double messages).

**Acceptance criteria**
- AC-11F-01 Given a fulfilment with tracking URL is created, When processed, Then a "Shipped" message with the tracked link is sent within 60 s p95.
- AC-11F-02 Given an order with two fulfilments, When both are created, Then two shipped messages are sent, each referencing its items.
- AC-11F-03 Given a COD order and F-11B active, When the order is created, Then no separate order-confirmed message is sent by F-11F.
- AC-11F-04 Given transactional consent withdrawn (STOP ALL), When a shipping event occurs, Then the message is suppressed with reason `no_consent`.
- AC-11F-05 Given the platform was down for 3 days, When it recovers, Then shipping messages older than 48 h are cancelled with reason `expired` and not sent.
- AC-11F-06 Given a store whose shipping app does not update delivery status in Shopify, When the merchant opens the playbook, Then "Delivered" shows "Not available" and cannot be enabled.

**Metrics:** messages per order; delivery rate; tracking link click rate; merchant-reported WISMO ticket reduction (survey).

---

## F-12 Attribution analytics

**Goal:** Show revenue driven by PLATFORM messages using last-click within a window, with honest labels (FR-ANL-*).

**User stories**
- As a founder, I want one number: revenue from automated journeys this month.
- As an analyst, I want campaign and journey revenue with the window stated.
- As a COD-heavy brand, I want booked vs realised revenue.

**UI notes**
- Home: north-star tile "Journey revenue (attributed, last-click, 3d WA / 5d email)", campaign revenue tile, messages delivered, CTR, estimated Meta spend (estimate label), email spend, COD outcomes, cart recovery rate.
- Reports: by campaign, by journey (per node), by channel; date range up to plan history; export CSV.
- Every revenue figure has an info icon: "Last-click attribution within window. Not proof of causation."

**Data touched:** `attribution_touches` (R/W), `conversions` (R/W), `orders` (R), `messages` (R), `message_events` (R), `message_charges` (R), `daily_metrics` (R/W), `campaigns`/`journeys` (R).

**Business rules**
1. Touch = tracked click on a PLATFORM link (signed token → contact, message, campaign/journey).
2. Conversion = order by the same contact (identity match) after the touch and within window; credited to the latest touch (last-click). One order → at most one touch.
3. Windows DEFAULT WA 3 days, email 5 days (HYPOTHESIS; doc 14 owns).
4. COD orders: booked at creation; realised excludes cancelled and RTO-tagged.
5. Test orders excluded.
6. `daily_metrics` rollup hourly for today, nightly final for yesterday.
7. Window change applies prospectively; historical data not recomputed (DEFAULT) — banner notes the change date.

**Edge cases**
- Click on a forwarded message by another person → identity mismatch → touch not credited unless order identity matches contact.
- Order placed via a different phone/email than contact → not attributed (conservative).
- Discount-code-only conversions (no click) → shown separately as "code-matched" (not in last-click total) pending doc 14.
- Refunds after attribution → realised revenue adjusts.

**Acceptance criteria**
- AC-12-01 Given a contact clicked a cart reminder link at 10:00 on day 1, When they order at 09:00 on day 3, Then the order is attributed to that reminder (within 3-day WA window).
- AC-12-02 Given clicks on a campaign (day 1) and a journey (day 2), When the contact orders on day 2, Then the journey gets the credit (last click).
- AC-12-03 Given a click 4 days before an order on WhatsApp, When attribution runs, Then the order is not attributed (outside window).
- AC-12-04 Given an attributed COD order later cancelled, When the report is viewed, Then it counts in booked but not in realised revenue.
- AC-12-05 Given a Starter workspace, When an analyst selects a 12-month range, Then data loads (not limited to 31 days) within 2 s p95.
- AC-12-06 Given any revenue figure, When displayed, Then the attribution method and window are visible.

**Metrics:** north star (doc 01 §12); dashboard load p95; % orders with a touch; booked-to-realised ratio for COD.

---

## F-13 Public REST API and API keys

**Goal:** A documented, scoped, rate-limited API on every plan (FR-API-*).

**User stories**
- As a developer, I want to push custom events to trigger journeys.
- As a developer, I want a read-only key for our BI tool.
- As a developer, I want to dry-run a send to see audience and cost.

**UI notes**
- Settings → Developers → API keys: list (name, prefix, scopes, created by, last used, expiry), "Create key" with scope checklist and "test mode" toggle; key shown once with copy button.
- Public docs site generated from OpenAPI; code samples (curl, Node, Python).

**Data touched:** `api_keys` (R/W), all resource tables per scope (R/W), `audit_logs` (A), Upstash Redis for rate limits (not a table).

**Business rules**
1. Bearer keys; stored hash + prefix only; `scopes text[]`.
2. Key creator cannot grant scopes beyond their role (FR-RBAC-007).
3. Rate limit per workspace per plan (HYPOTHESIS: 60/300/1,000 per min); 429 with `Retry-After`.
4. Idempotency-Key on POST, 24 h retention.
5. `dry_run=true` on send/campaign endpoints returns audience, sendable, exclusions, estimated cost.
6. Test-mode keys use a simulated provider; messages marked `test`.
7. Writes audited with actor = key prefix.

**Edge cases**
- Key leaked → revoke takes effect within 60 s; last-used IP visible.
- Expired key → 401 with `key_expired`.
- Plan downgrade lowers rate limit → applied at next minute window.
- Same Idempotency-Key with different body → 422.

**Acceptance criteria**
- AC-13-01 Given a developer creates a key, When the creation completes, Then the full key is shown once and only its hash and prefix are stored.
- AC-13-02 Given a key with `contacts:read` only, When it calls POST /v1/contacts, Then 403 `insufficient_scope` is returned.
- AC-13-03 Given a Starter workspace (HYPOTHESIS 60/min), When the 61st request arrives within a minute, Then 429 with `Retry-After` is returned.
- AC-13-04 Given a POST with Idempotency-Key K succeeded, When the same request is retried with K, Then the original response is returned and no duplicate resource is created.
- AC-13-05 Given POST /v1/campaigns/{id}/send?dry_run=true, When called, Then no messages are created and the response includes audience size, sendable count, exclusion counts and estimated cost.
- AC-13-06 Given a key is revoked, When it is used 60 s later, Then 401 is returned.
- AC-13-07 Given a `marketer` creating a key via UI, When attempted, Then it is blocked (role lacks API key permission).

**Metrics:** workspaces with ≥1 API key; API calls/day; 4xx/5xx rates; p95 latency; docs page → key creation conversion.

---

## F-14 Outbound webhooks (retries, backoff, DLQ, replay)

**Goal:** Reliable, signed, replayable event delivery to merchant systems, never silently disabled (FR-WHK-*; contrast [DIGEST §3][CONFIRMED], [DIGEST §10][CONFIRMED]).

**User stories**
- As a developer, I want to receive `cod.confirmed` in our OMS reliably.
- As a developer, I want to replay events after an outage on our side.
- As a developer, I want to verify signatures easily.

**UI notes**
- Developers → Webhooks: endpoints list (URL, events, status healthy / failing / paused_failing, success rate 24 h, DLQ count); endpoint detail with delivery log (filter by status/event/time), payload viewer, "Send test", "Simulate failure", "Replay" (single/selected/filter/all DLQ), secret rotate.
- Signature verification snippet shown in UI and docs.

**Data touched:** `webhook_endpoints` (R/W), `webhook_deliveries` (W/R), `webhook_dead_letters` (W/R), `audit_logs` (A), event sources (all modules emit).

**Business rules**
1. HTTPS only; SSRF protections (private ranges blocked).
2. Signature: HMAC-SHA256 over `timestamp + "." + body`; headers: event ID, timestamp, signature, attempt, replay flag.
3. Success = 2xx within 10 s (HYPOTHESIS).
4. Retry schedule ESTIMATE: 1m, 5m, 15m, 1h, 3h, 6h, 12h, 24h with jitter (doc 06 owns final).
5. After final failure → `webhook_dead_letters`; alerts to developers + owner (max hourly digest).
6. Never auto-disable silently: `paused_failing` only after 72 h > 95% failure and two warnings; events still captured to DLQ (retention 14 days HYPOTHESIS).
7. Replay keeps original event ID; replays are audited.
8. Secret rotation: old + new valid for 24 h.
9. Erasure: payloads for erased contacts in DLQ are pseudonymised; replay sends pseudonymised data.

**Edge cases**
- Endpoint returns 410 Gone → treat as permanent failure for that event, notify (do not retry).
- Endpoint slow (9.9 s) → success; > 10 s → retry; duplicate possible → consumers dedupe by event ID (documented).
- Burst of 50,000 events (sale day) → per-endpoint concurrency limit (HYPOTHESIS 10) and queueing.
- Endpoint deleted with DLQ items → DLQ kept 14 days for export.

**Acceptance criteria**
- AC-14-01 Given an endpoint subscribed to `cod.confirmed`, When a COD order is confirmed, Then a signed POST is attempted within 10 s p95 and logged in `webhook_deliveries`.
- AC-14-02 Given the endpoint returns 503 three times then 200, When retries proceed, Then the event is delivered on attempt 4 with the same event ID and attempts are logged.
- AC-14-03 Given the endpoint fails all attempts, When the schedule ends, Then the event is in `webhook_dead_letters` and the developer receives an alert.
- AC-14-04 Given DLQ contains 120 events, When the developer replays with filter `event=cod.*`, Then matching events are re-sent with `replay=true` and original IDs, and the replay is audited.
- AC-14-05 Given an endpoint failing for 10 minutes with 5+ failures, When evaluated, Then it is **not** disabled (contrast Interakt behaviour) and keeps retrying.
- AC-14-06 Given a secret rotation, When events are sent in the following 24 h, Then signatures verify with either the old or new secret (documented dual-signature header).
- AC-14-07 Given an endpoint URL resolving to 10.0.0.5, When registered, Then registration is rejected.

**Metrics:** delivery success after retries (≥ 99.9% target); first-attempt success; DLQ size; replay success; time-to-first-delivery p95.

---

## F-15 Billing, wallet, trial conversion and public pricing page

**Goal:** Transparent plans, two billing channels, a narrow wallet, and a public INR pricing page (FR-BILL-*; doc 13 owns mechanics).

**User stories**
- As a founder, I want to see the price before signing up and pay in INR.
- As a Shopify-installed merchant, I want to pay via my Shopify bill.
- As a billing user, I want GST invoices and a ledger of email overage charges.

**UI notes**
- Public pricing page: plan cards with INR prices (HYPOTHESIS ₹2,499 / ₹5,999 / ₹14,999 / Custom), volume limits, "Everything included on every plan" list (API, webhooks, RBAC, all playbooks), WhatsApp cost explainer ("You pay Meta directly. We add nothing."), Shopify USD equivalents, SLA table link (doc 13), FAQ (no placeholder text).
- In-app Billing: current plan, usage meters, invoices, wallet balance + ledger, top-up (UPI/bank transfer suggested first), billing channel indicator.

**Data touched:** `plans` (R), `subscriptions` (R/W), `invoices` (R/W), `wallets` (R/W), `wallet_ledger` (A), `message_charges` (R), `usage_counters` (R/W), `payment_transactions` (W), `workspaces` (R/W status), `audit_logs` (A).

**Business rules**
1. Billing channel fixed per subscription: `direct` (Razorpay INR) or `shopify` (Shopify Billing USD) (doc 00 §3).
2. Plans differ only by volume (doc 00 §5).
3. Upgrade immediate prorated; downgrade end of period; downgrade blocked if usage exceeds lower plan limits (must reduce first) — DEFAULT.
4. Wallet minimum top-up ₹1,000 (HYPOTHESIS); used only for channels we bill (P1: email overage).
5. Every wallet debit references `message_charges` lines; `wallet_ledger` append-only.
6. Dunning (direct): 7 days then read-only pause; transactional journeys continue 7 more days grace (HYPOTHESIS).
7. No "0% markup" claim anywhere.

**Edge cases**
- Shopify-billed merchant wants INR invoice → not possible via Shopify [EXT-VERIFY]; offer switch to direct (requires Shopify charge cancellation).
- Wallet top-up payment pending (bank transfer) → balance updated on confirmation only.
- Plan limit exceeded mid-month → 10% grace (HYPOTHESIS) then marketing sends to new contacts blocked with upgrade prompt.
- GST number added after invoices issued → future invoices only [EXT-VERIFY].

**Acceptance criteria**
- AC-15-01 Given a visitor on the pricing page, When it loads, Then INR prices, volume limits, included features, the WhatsApp cost explainer and Shopify USD equivalents are visible without login, and no placeholder text is present.
- AC-15-02 Given a trial merchant installed via Shopify, When they choose Growth, Then a Shopify Billing charge is created and `subscriptions.billing_channel = shopify`.
- AC-15-03 Given a direct merchant, When they upgrade Starter → Growth mid-cycle, Then a prorated Razorpay charge and GST invoice are created and limits update immediately.
- AC-15-04 Given email overage of 5,000 sends, When charged, Then `message_charges` lines exist and `wallet_ledger` shows a single debit referencing them.
- AC-15-05 Given a direct merchant's payment fails for 7 days, When dunning ends, Then marketing sends stop, transactional journeys continue for the grace period, and the owner and billing users are emailed.
- AC-15-06 Given the wallet balance is below the low-balance threshold, When crossed, Then billing users are notified once per 24 h.

**Metrics:** trial-to-paid; billing channel mix; ARPA; dunning recovery rate; wallet top-up frequency; pricing page → signup conversion.

---

## F-16 Admin console and audit logs

**Goal:** Let PLATFORM staff support merchants safely, and let merchants see who did what (FR-ADM-*, FR-AUD-*, FR-NTF-*).

**User stories**
- As a support engineer, I want a workspace health view to answer tickets within SLA.
- As an ops admin, I want to catch abusive trials early.
- As an owner, I want to see if PLATFORM staff accessed my workspace.

**UI notes**
- Admin app (separate route, MFA): search, workspace 360 (plan, trial, store sync, WABA health, email domain, journeys, volumes, DLQ, tickets), actions panel with reason field, abuse queue, playbook definitions editor, feature flags, partners.
- Merchant-side: Settings → Audit log (filters: actor, action, date; CSV export); impersonation banner during staff sessions.

**Data touched:** `admin_users` (R), `workspaces` (R/W), `feature_flags` (R/W), `playbooks` (R/W), `plans` (R/W owner tier), `subscriptions` (R/W), `audit_logs` (A/R), `partners` *(requested)* (R/W), health reads across tenant tables (through audited service role).

**Business rules**
1. Admin tiers per doc 02 §2.3; MFA mandatory.
2. Every admin action requires a reason and writes `audit_logs` (visible to workspace owner for workspace-scoped actions).
3. PII masked by default; unmask requires ops tier + ticket reference; time-boxed 60 min (HYPOTHESIS).
4. `audit_logs` append-only: no UPDATE/DELETE grants; trigger blocks changes (doc 00 §6.6).
5. Abuse signals: trial send spike, opt-out rate > 2% (HYPOTHESIS), failure rate > 20%, quality drop.
6. Suspension stops all sends within 60 s; owner notified with reason.

**Edge cases**
- Admin attempts to edit an audit entry via SQL console → blocked by trigger; attempt itself logged by DB audit (doc 10).
- Impersonation session left open → auto-expire 30 min.
- Feature flag rollout by percentage → deterministic per workspace.

**Acceptance criteria**
- AC-16-01 Given a support-tier admin, When viewing a workspace, Then contact phone/email are masked and no unmask action is available.
- AC-16-02 Given an ops-tier admin impersonates with reason and ticket ID, When the session starts, Then the merchant UI shows a banner and the owner's audit log shows the entry.
- AC-16-03 Given any role, When an UPDATE or DELETE is attempted on `audit_logs`, Then it fails.
- AC-16-04 Given a trial workspace sends 900 marketing messages within 1 hour of signup, When abuse rules run, Then it appears in the abuse queue.
- AC-16-05 Given an admin suspends a workspace, When saved, Then all sends stop within 60 s and the owner receives an email with the reason.
- AC-16-06 Given an owner opens Audit log, When filtering by "API key", Then entries show key prefix as actor and no full key values.

**Metrics:** support first-response SLA attainment (doc 13); tickets per 100 workspaces; abuse detections and false positives; impersonation sessions per month.

---

## 17. Engineering spikes

Spikes are time-boxed investigations to remove risk before or early in the build. Durations are ESTIMATES.

| ID | Spike | Question to answer | Why it matters | Time-box (ESTIMATE) | Blocks |
|---|---|---|---|---|---|
| S-1 | Meta Tech Provider + Embedded Signup | Can we complete Tech Provider onboarding, Embedded Signup, token exchange and webhook subscription end-to-end in test; what are business verification prerequisites for our legal entity? [EXT-VERIFY] | WhatsApp is the core channel; entity question open (doc 00 §8) | 5 days | F-02, F-05, all WA playbooks |
| S-2 | Shopify webhook reliability + reconciliation | Real-world webhook delivery gaps for checkouts/orders; best reconciliation queries and rate limits; protected customer data approval steps [EXT-VERIFY] | Cart and COD depend on timely events | 4 days | F-03, F-11A, F-11B |
| S-3 | Storefront tracking for browse abandonment | Web Pixel vs app embed; identity resolution (logged-in, click token); Shopify Customer Privacy consent signals; performance impact [EXT-VERIFY all] | Highest-risk playbook (doc 01 §15 C-5) | 5 days | F-11E |
| S-4 | Trigger.dev durable delays at scale | Cost and reliability of ~10 M concurrent delayed runs; cancellation on goal events; behaviour during deploys/outages | Journey engine foundation | 5 days | F-10, all playbooks |
| S-5 | COD-to-prepaid payment link mechanism | Options: Shopify-native payment request/invoice for an existing order vs merchant's own gateway (Razorpay/Cashfree) link + marking order paid via API; discount application; reconciliation [EXT-VERIFY each] | Defines F-11C feasibility and data model (`payment_links` requested) | 5 days | F-11C |
| S-6 | COD gateway detection + order actions | How COD apps name gateways; tag/note/cancel APIs and side effects (inventory restock, notifications) [EXT-VERIFY] | F-11B correctness; auto-cancel safety | 3 days | F-03, F-11B |
| S-7 | Meta button replies + template categories | Button reply payload/context mapping; utility vs marketing classification for COD confirm, COD-to-prepaid (with/without discount), cart reminders [EXT-VERIFY] | Consent purpose and cost; CR-005 | 3 days | F-07, F-11B, F-11C |
| S-8 | Data residency of vendors | Which of Supabase, Vercel functions, Trigger.dev, Upstash, Resend/SES can keep PII processing in India; backup locations [EXT-VERIFY] | NFR-SEC-001 claim | 3 days | Marketing claims, DPA |
| S-9 | Shopify Billing for India | Currency options, trial handling, usage charges for email overage via Shopify [EXT-VERIFY] | Two-channel billing; pricing page | 2 days | F-15 |
| S-10 | Attribution click tracking | Link wrapper domain per workspace vs shared; signed token design; WhatsApp link preview effects on click counts [EXT-VERIFY] | F-12 accuracy | 3 days | F-12 |

---

## 18. Challenges to doc 00 (from specs)

| ID | Doc 00 ref | Challenge | Proposal | Status |
|---|---|---|---|---|
| SPEC-C1 | §4 minimal inbound, no inbox | F-11B "Change address" cannot be completed without a way to reply to the customer; Cloud API numbers cannot be used from the WhatsApp Business app at the same time [EXT-VERIFY]. | P1: acknowledgement + free-text capture + support digest + "Resend confirmation". Owner to decide whether a minimal "send template to this contact" action is allowed in P1 (not an inbox). | OPEN |
| SPEC-C2 | §6.1 transactional consent | If counsel rejects derived transactional consent, F-11B, F-11C (no discount) and F-11F cannot send on WhatsApp for most customers (Shopify checkout often captures only marketing opt-in). | Plan B: explicit WhatsApp updates opt-in at checkout via app block [EXT-VERIFY]; email fallback; flag `derive_transactional_consent`. | OPEN — counsel |
| SPEC-C3 | §4 browse abandonment P1 | Depends on S-3. | Keep P1; "Beta" fallback. | OPEN |
| SPEC-C4 | §4 COD-to-prepaid P1 | Mechanism unknown until S-5; may require merchant's gateway credentials (new `provider_credentials` type). | Run S-5 in sprint 1. | OPEN |
| SPEC-C5 | §4 MCP in P2 | See doc 01 C-1. Dry-run API in F-13 makes P2 MCP cheap. | No change. | OPEN |

---

## 19. New tables requested (consolidated with doc 02 §12)

| Table | Used by | Status |
|---|---|---|
| `cod_confirmations` | F-07, F-11B, F-12, F-14 | Requested (Architecture may derive from `journey_step_runs` instead) |
| `payment_links` | F-11C | Requested; final columns after S-5 |
| `contact_cod_stats` | F-04, F-08, F-11B | Requested (doc 01 §17) |
| `consent_notices` | F-02, F-04 | Requested |
| `notifications` | F-16, F-07 digests | Requested |
| `partners` (+ `workspaces.partner_id`) | F-16 | Requested (doc 01 §17) |
| Workspace settings (columns or table) | F-02, F-03, F-07, F-12 | Requested |

---

## 20. Definition of Ready for each spec (Product checklist)

| # | Item |
|---|---|
| 1 | All linked FR IDs present in doc 02 |
| 2 | Data touched uses canonical names only (or listed as requested) |
| 3 | ≥ 5 Given/When/Then criteria, each testable |
| 4 | Defaults labelled DEFAULT/HYPOTHESIS |
| 5 | External rules labelled [EXT-VERIFY] with spike or owner |
| 6 | Blocking spikes completed or explicitly accepted as risk |
| 7 | Metrics instrumented in the event plan (doc 14) |
