# Nudgely

WhatsApp + email engagement and marketing automation for Indian D2C brands (Shopify first).

**Status: P0 (setup).** The build plan lives in [`docs/plan/`](docs/plan/README.md). Start with
[doc 00 — assumptions and decisions](docs/plan/00-assumptions-and-decisions.md) and
[doc 16 — roadmap](docs/plan/16-roadmap-and-sprints.md).

## Layout

```text
apps/
  web/        Next.js App Router: sign-up/login (Better Auth), workspaces, team management,
              audit log, system email (Resend), app shell
  ingress/    Separate Next.js/Vercel project for provider webhooks and click redirects
              (app_ingress DB role); POST /webhooks/shopify and GET /l/<code> are live
  worker/     Background worker: runs @nudgely/jobs schedules and tasks (segment refresh,
              nightly RFM, campaign start/send, clicks, attribution, Shopify sync, abandoned
              checkouts, journeys) with the local runner; /health
packages/
  core/       Domain constants, role permission matrix, provider ports. No framework imports.
  adapters/   Provider implementations behind the core ports. Today: a sandbox WhatsApp
              provider (sends nothing) for development and demos
  crypto/     KMS envelope encryption (AES-256-GCM), erasure HMAC, API keys, webhook signatures
  db/         withWorkspace()/withUser()/withRole() for RLS, credential vault, workspaces,
              invitations, member roles/removal, audit log, contacts, imports, templates,
              segments, RFM, channels, campaigns, clicks + attribution, replies, Shopify
              normaliser + store settings, journeys (install, enroll, runner), job sweeps
  jobs/       Runtime-agnostic task + schedule definitions, cron, in-process LocalRunner
db/
  migrations/ 001–032 SQL (forced RLS on every tenant table; 013 = auth tables + app_auth role,
              014 = audit actor email, 015 imports, 016 template drafts, 017 segment names,
              018 job sweeps + RFM snapshots, 019 campaigns, 020 links/attribution, 021 Shopify sync,
              022 journey runner, 023 keyword confirmation replies, 024 marketing-granted event,
              025 outbound webhooks, 026 order status page + order_cancelled trigger,
              027 parcel line items, 028 welcome code, 029 attribution recompute,
              030 message first-click backfill, 031 consent notice guards, 032 erasure sweep)
  seed/       Plans, playbooks, roles, feature flags
  tests/      run_validation.sh + rls_isolation_test.sql
docs/plan/    Planning pack (docs 00–17, research)
```

Not here yet, by design: `apps/admin`, a Trigger.dev adapter for `packages/jobs`, the real Meta adapter,
`packages/api-contract`. The journey engine lives in `core/journeys.ts` (pure) and `db/journeys.ts`
(runner) rather than its own package. They arrive with the sprints that need them (doc 16).

## Getting started

Requires Node 22, pnpm 10 and PostgreSQL 16. Works on Windows, macOS and Linux.

```bash
pnpm install
pnpm setup:local    # database, tables, logins and the three .env.local files (see below)
pnpm dev            # web on :3000, ingress on :3001, worker (health on :3002)
```

`pnpm setup:local` connects as `postgres@localhost:5432` with the password in `PGPASSWORD`, or
takes a full address: `pnpm setup:local -- postgres://postgres:PASSWORD@localhost:5432/postgres`.
It creates the `nudgely` database (or `NUDGELY_DB`), applies every migration and the seed, creates
the `nudgely_app`, `nudgely_auth` and `nudgely_ingress` logins with random passwords, and writes
`apps/web/.env.local`, `apps/ingress/.env.local` and `apps/worker/.env.local` with fresh secrets and
the sandbox WhatsApp number and test store switched on. Re-running it is safe; existing settings
files are kept unless you add `-- --force`. After pulling new code, run `pnpm db:migrate` (same
address rules). Verification and invite emails print in the terminal until Resend is set up.

The worker reads `apps/worker/.env.local` itself; variables already set in the environment win.

```bash
pnpm lint && pnpm typecheck && pnpm test
```

What is still to be built, and in which order: [docs/BUILD-PLAN.md](docs/BUILD-PLAN.md).

### Database checks (local Postgres 16)

`db/tests/run_validation.sh` recreates a `platform_test` database, applies every migration and the
seed twice (idempotency), and runs the RLS isolation suite. It reads `PGHOST`, `PGPORT`, `PGUSER`
and `PGBIN` (folder holding `psql`).

```bash
PGHOST=localhost PGPORT=5432 PGUSER=postgres PGBIN=/usr/bin pnpm db:validate
```

Then run the integration tests (db + ingress) against that database:

```bash
DATABASE_URL_TEST=postgres://postgres@localhost:5432/platform_test pnpm test
```

## Rules that the code enforces

- Only `packages/db` may import a Postgres client (ESLint `no-restricted-imports`). Every query runs
  inside `withWorkspace()`, which sets `app.workspace_id` with `set_config(..., true)`, never a session `SET`.
- `packages/core` stays framework-free.
- TypeScript enums and API scopes are tested against the SQL so they cannot drift.
- Provider tokens are encrypted per field with AAD `workspace_id|credential_id|key_version|field`;
  data keys are cached in memory for at most 5 minutes.
- Every permission check goes through `can()` / `assertCan()` in `@nudgely/core` (PRD §2.2 matrix).
  A user cannot create an API key with scopes beyond their own role.
- Ingress verifies the provider signature on the raw body first; a bad signature gets 401 and is
  never stored.

## Open decisions found while building

| #   | Question                                                  | Where it conflicts                                                                                                                                                                       | What the code does now                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| --- | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Which roles exist?                                        | PRD §2.1 has 7 (incl. `billing`, `support_agent`); the `workspace_role` enum has 6 (`support`, no `billing`); doc 16 S1-3 mentions `viewer`                                              | The 6 enum roles, permissions from the PRD matrix                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 2   | API key format                                            | doc 10 §10 `plt_live_…`; SQL + doc 06 `pk_live_<8>.<secret>`                                                                                                                             | Follows the SQL                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 3   | Store payloads with bad signatures?                       | `app.ingest_inbound_event` parks them in `inbound_events_unrouted`; doc 06 §7 says "payload not stored"                                                                                  | Rejects with 401 before the DB call                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 4   | Can a developer create keys with `contacts:read`?         | PRD gives developers masked contact reads only                                                                                                                                           | No: `contacts:read` needs unmasked access (owner/admin/marketer/support)                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 5   | `roles.permissions` in the seed                           | Seed strings differ from the PRD matrix                                                                                                                                                  | TypeScript matrix is the source; seed column not used yet                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 6   | What a hand-recorded opt-in stores                        | doc 07 §8.5 wants the notice text the customer saw; a member recording consent has none                                                                                                  | `notice_version = 'manual'`, source `manual_by_member`, note of 10+ chars as evidence                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 7   | Who may record consent by hand                            | PRD §2.2: support may opt people out but not in                                                                                                                                          | Opt-in: owner/admin/marketer. Opt-out: those plus support                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 8   | Consent source name for imports                           | PRD FR-CNS-004 `csv_import_declared`; doc 07 §8.5 `import_attested`                                                                                                                      | `csv_import_declared`; method, wording, date and attester in `evidence`                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 9   | Import size and where it runs                             | PRD says up to 1,00,000 rows (hypothesis); doc 04 plans an async job + Storage                                                                                                           | Runs in the request, up to 25,000 rows (~35 s locally); file not kept                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 10  | Template drafts before WhatsApp is connected              | 004 makes `templates.channel_account_id` required; onboarding writes templates before Embedded Signup ends                                                                               | Migration 016 allows drafts without an account; submission requires one (DB check)                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 11  | "Each edit creates a version" (FR-TPL-002)                | A row per keystroke-save would bury the history                                                                                                                                          | Unsubmitted drafts save in place; editing a submitted version starts a new one                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 12  | When dynamic segments refresh (FR-SEG-001)                | Doc 06 wants refresh on change or every 15 min; there is no job runner yet                                                                                                               | Recomputed on save and with "Refresh now"; the live count is always computed fresh                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 13  | "Last N days" and the workspace timezone                  | Rolling windows could count calendar days in IST or exact hours back from now                                                                                                            | Exact rolling window from now (stated under the builder)                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 14  | Segment names and case                                    | 003's unique constraint is case-sensitive, so "VIP" and "vip" could sit side by side in a campaign picker                                                                                | Migration 017: unique per workspace ignoring case                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 15  | Job runtime (doc 04 §7: Trigger.dev)                      | Trigger.dev needs an account and the India-residency decision (doc 12 §80) is open                                                                                                       | Tasks are plain functions in `packages/jobs`; a local runner runs them now, Trigger.dev wraps them later                                                                                                                                                                                                                                                                                                                                                                                                        |
| 16  | RFM scoring details (FR-SEG-004)                          | Quintiles split identical values arbitrarily; a 5×5×5 grid is hard to name                                                                                                               | Percent-rank scores (ties share a score); F and M averaged; 5×5 grid in `RFM_GRID` (HYPOTHESIS)                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 17  | What `total_orders` / `total_spent` count                 | Shopify's own count includes cancelled orders                                                                                                                                            | Cancelled orders excluded; the nightly run repairs drift                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 18  | "Suppressed" vs "skipped" (SBR-1)                         | Docs say a gated message is "suppressed"; `messages.status` has `skipped` + `skip_reason`                                                                                                | `skipped` with a reason; "suppressed" is one reason (opted out / blocked)                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 19  | Consent purpose for broadcasts                            | A utility template sent to a segment is still a broadcast                                                                                                                                | Every campaign needs WhatsApp **marketing** consent, whatever the template category                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 20  | Campaigns before a WhatsApp number exists                 | 004 makes `campaigns.channel_account_id` required                                                                                                                                        | Migration 019: drafts need none; scheduling requires one (DB check)                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 21  | Approval step (FR-CMP-007)                                | Optional per workspace; not in the P1 slice of doc 16                                                                                                                                    | Not built: anyone with `campaigns.send` sends                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 22  | What the frequency cap counts                             | "2 marketing messages / 24 h" could count attempts or deliveries                                                                                                                         | Messages handed to WhatsApp (sent, delivered, read) in the last 24 h; failed ones don't count                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 23  | `partially_sent` campaign status                          | Mentioned in doc 06, not in the `campaign_status` enum                                                                                                                                   | Not used: a run with some failures is `completed`, failures shown per reason                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 24  | Attribution window and multiple orders                    | Doc 14 §5.1/§6: 1-day click, both orders after one click count; 011's `attribution_settings` defaults `count_multiple_orders = false`                                                    | Without a settings row: doc 14 defaults (24 h, both count). A row, once saved, is honoured as stored                                                                                                                                                                                                                                                                                                                                                                                                            |
| 25  | Match methods in P1                                       | Doc 14 §5.5 lists click token, checkout token, landing UTM, identity window                                                                                                              | Click token (from the order's landing URL) and identity window; checkout token arrives with cart journeys                                                                                                                                                                                                                                                                                                                                                                                                       |
| 26  | Where clicks are written                                  | Doc 14 §4.2: redirect enqueues, worker writes; no queue exists yet                                                                                                                       | Redirect appends one `link_clicks` row via a definer function; the worker turns it into touches                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 27  | STOP confirmation reply (FR-INB-003)                      | Needs a session message through the real provider                                                                                                                                        | Not sent yet; consent changes immediately. Arrives with the Meta adapter                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 28  | Opt-outs from unknown numbers                             | A number not in contacts can't have consent withdrawn                                                                                                                                    | Stored as a reply with no contact; no suppression entry yet (needs the identity hasher in the worker)                                                                                                                                                                                                                                                                                                                                                                                                           |
| 29  | Shopify SMS consent → WhatsApp                            | Doc 07 §8.2: OPEN (counsel); DEFAULT no unless the checkout label names WhatsApp                                                                                                         | Never written to the WhatsApp ledger; only email marketing is taken from Shopify                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 30  | Abandonment delay                                         | Doc 08 §8.1: 30 min, configurable per journey (15 min–6 h)                                                                                                                               | One workspace-wide 30 min until journeys exist; measured from Shopify's `updated_at`, swept every minute                                                                                                                                                                                                                                                                                                                                                                                                        |
| 31  | Uninstall "stop all sends" (FR-SHOP-012)                  | WhatsApp sending doesn't depend on Shopify, but the requirement says stop                                                                                                                | Running campaigns pause, scheduled ones go back to draft, owners/admins notified; owner email pending                                                                                                                                                                                                                                                                                                                                                                                                           |
| 32  | Shopify redact status                                     | FR-ERA-002 says auto-approved; `erasure_requests.status` has no `approved`                                                                                                               | Created as `received` with an `auto_approved` step; due in 30 days [EXT-VERIFY]; the executor is not built                                                                                                                                                                                                                                                                                                                                                                                                      |
| 33  | `orders.raw`                                              | Doc 05 keeps the raw payload                                                                                                                                                             | Left empty: the webhook body stays in `inbound_events` (30-day retention) so erasure has one less copy                                                                                                                                                                                                                                                                                                                                                                                                          |
| 34  | Test orders                                               | Doc 03 F-03: flagged and excluded from attribution and COD flows                                                                                                                         | New `orders.is_test`; excluded from totals, RFM, segments, attribution, COD state and domain events                                                                                                                                                                                                                                                                                                                                                                                                             |
| 35  | Journey runner                                            | Doc 08 assumes Trigger.dev waitpoints                                                                                                                                                    | Database-driven: `journey_enrollments.next_run_at` + minute sweep; one node per transaction; wait tokens are rows (`local:` ids)                                                                                                                                                                                                                                                                                                                                                                                |
| 36  | Which template variables a journey send uses              | Playbook nodes carry their own `variables` map; templates carry bindings too                                                                                                             | The template's own bindings (one place to edit); order/cart bindings now filled at send; the node map is ignored                                                                                                                                                                                                                                                                                                                                                                                                |
| 37  | Consent for order updates (utility templates)             | Doc 07 §8.4: transactional consent, derivation OPEN with counsel                                                                                                                         | Transactional consent granted, or WhatsApp marketing consent; a transactional withdrawal always blocks                                                                                                                                                                                                                                                                                                                                                                                                          |
| 38  | Steps that can't run yet (webhook, email, SMS)            | COD playbook has a `webhook_call`; cart playbook has email fallback                                                                                                                      | Recorded as skipped ("not available yet") and the journey continues; the journey page says so                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 39  | Who can overturn a COD decision by hand                   | PRD lists confirm/cancel actions for support, not what happens on a stale page                                                                                                           | Only open orders (waiting or no reply, or needing action) can be confirmed or cancelled; a decided order is changed in Shopify                                                                                                                                                                                                                                                                                                                                                                                  |
| 40  | Which journeys an opt-out ends                            | Doc 07 §4: STOP cancels active marketing journey enrollments                                                                                                                             | STOP ends journeys from cart-recovery and lifecycle playbooks; STOP ALL ends every journey for that contact; reason `opted_out`                                                                                                                                                                                                                                                                                                                                                                                 |
| 41  | When to send the opt-out confirmation                     | AC-07-02: “a confirmation message is sent once”                                                                                                                                          | Only when the keyword changed consent, so a repeated STOP gets no second reply; text editable, can be turned off                                                                                                                                                                                                                                                                                                                                                                                                |
| 42  | When “Shipped” is sent                                    | Doc 08 playbook triggers on shipment status `in_transit`; F-11F rule 2 says fulfilment created = shipped                                                                                 | A new successful fulfilment with no shipment status yet counts as `in_transit` (event marked `assumed`); later courier updates send their own message                                                                                                                                                                                                                                                                                                                                                           |
| 43  | Trigger event after enrolment                             | Doc 08 conditions read `event.*` (order status branches on `event.shipment_status`)                                                                                                      | The trigger event is stored with the enrollment (`context.trigger_event`) and every later step can read `event.*`                                                                                                                                                                                                                                                                                                                                                                                               |
| 44  | Stale order updates                                       | AC-11F-05 / SBR-8: old status messages are not sent late                                                                                                                                 | An event older than the journey's `max_enrollment_age` (1 day for order status) enrolls nobody                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 45  | Where “subscribed to marketing” comes from                | F-11D rule 1: Shopify signup/checkout opt-in, API, CSV with declared consent                                                                                                             | The consent projection trigger writes `consent.marketing_granted` whenever marketing consent on a channel becomes granted, whatever the source; the journey filters sources                                                                                                                                                                                                                                                                                                                                     |
| 46  | Welcome for imported contacts                             | F-11D rule 5: CSV imports do not trigger welcome by default; toggle exists                                                                                                               | An install checkbox (off) adds a trigger filter `event.source not_in [csv_import_declared]`                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 47  | Which events webhooks carry                               | Doc 06 §6 lists COD, consent, checkout and reply events; the COD playbook's cancel notice needs one                                                                                      | 11 event types: cart abandoned/recovered, COD confirmed/cancel requested/no reply, any COD change, consent granted/withdrawn, button reply, text reply, keyword opt-out                                                                                                                                                                                                                                                                                                                                         |
| 48  | Personal data in webhook payloads                         | Doc 10 data minimisation; receivers often only need ids                                                                                                                                  | Off by default (contact ids only); a per-endpoint switch adds phone, email and message text                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 49  | Webhook health rules                                      | Doc 06 §6.4–6.6: 12 attempts over ~36 h, auto-pause after sustained failure, 30-day dead-letter list                                                                                     | 410 disables the endpoint; 3 days of failure with 50+ failed attempts pauses it; owners/admins/developers get an in-app notice; paused endpoints keep collecting events                                                                                                                                                                                                                                                                                                                                         |
| 50  | What support sees on a contact                            | Doc 09 §5.4 asks for a message timeline on the contact page; doc 10 limits who sees personal data                                                                                        | Activity lists sent messages (rendered text, buttons, delivery/read/click or why not sent), replies, journey starts/exits, orders and team COD decisions; typed replies need `contacts.read_pii`                                                                                                                                                                                                                                                                                                                |
| 51  | How order confirmed / cancelled messages are packaged     | F-11F lists per-event toggles in one playbook; doc 08 §8 describes the confirmation as its own journey (`order_created`, `order:{id}`)                                                   | Two small playbooks, _Order confirmation_ (prepaid only: COD orders get the COD confirmation, AC-11F-03) and _Order cancelled_, each turned on or off separately; 48 h validity                                                                                                                                                                                                                                                                                                                                 |
| 52  | Split shipments and the delivery window                   | F-11F: one message per parcel naming its items; _out for delivery_ only 07:00–21:00                                                                                                      | Fulfilments keep their Shopify line items (027). A parcel is part of a split order when the order has more than one parcel with items, or more items than have shipped; it then gets `order_shipped_partial` with the new `fulfillment.items` binding. Steps can carry a `send_window` (India time, any purpose): outside it the step waits for the window, up to `max_delay`, and `skip_if_delivered` drops it if the parcel arrives first                                                                     |
| 53  | Welcome series shape                                      | F-11D: 3 messages (now, day 2, day 5) by default, optional merchant code, exit on order or continue; doc 08 §8.6 has one WhatsApp message and a day-3 email                              | Three WhatsApp messages by default (one on request); the code lives in `workspace_settings.welcome_code` and is quoted by separate templates (`welcome_code_offer`, `welcome_reminder_code`) chosen at setup, since a WhatsApp template cannot drop a sentence. Setup picks the variant once; the code can be changed later but not removed while quoted                                                                                                                                                        |
| 54  | Attribution settings and recompute                        | Doc 14 §5.1/§6: window 1/3/7 days, message age 1–14 days, revenue `net` or `gross`, each change audited and backfilled over 90 days; doc 09 puts it in workspace settings (owner, admin) | Settings → Attribution (`workspace.settings.edit` to change, everyone with `workspace.settings.read` sees it). Revenue is order total or Shopify's `subtotal_price` (after discounts, without tax and shipping); refund-adjusted revenue, view-through and POS are not offered yet. A save that changes something bumps `settings_version`; the order queue then returns every non-cancelled, non-test order of the last 90 days computed before the change, newest first, and the page shows how many are left |
| 55  | Analytics before rollups                                  | Doc 09 §12.2 N2 and doc 14 §10 build reports on `daily_metrics`; raw drill-downs are limited to 90 days                                                                                  | The first Analytics page reads `messages` and `conversions` directly, for the last 7, 30 or 90 days, until rollups exist. Marketing messages only (others never get credit). Messages count by send time, orders by order time. Spend and ROI wait for message charges                                                                                                                                                                                                                                          |
| 56  | One list of skip and failure reasons                      | Doc 09 §12.2 N3 asks for failure reasons with a suggested fix                                                                                                                            | `@nudgely/core` `skipInfo` / `failureInfo` hold every reason: our own skip reasons and error kinds, internal codes (interrupted send, missing details) and the common WhatsApp delivery-receipt codes [EXT-VERIFY against Meta's list]. Unknown codes still show readably. Journey skips are read from step runs, because no message exists for them                                                                                                                                                            |
| 57  | Sending-rule guardrails                                   | Doc 07 §9: quiet hours can be narrowed but not below 8 h; caps 2 per 24 h and 5 per 7 days, configurable                                                                                 | Quiet hours must last 8–16 hours, so they cannot be switched off from the page (a journey can still opt out of them, and an admin can override for one campaign). Daily limit 1–5, weekly 1–20 and at least the daily one. Stored in `messaging_policies` without touching its other keys; the table's audit trigger records each change, and saving the same values writes nothing                                                                                                                             |
| 58  | Consent notices in fixed versions                         | Doc 09 S8: notice version editor, immutable once published; doc 07 §3 consent evidence quotes the notice                                                                                 | One draft and one live version per channel, purpose and language (English only for now), 20–1,000 characters with an optional https policy link. Migration 031 blocks any change to a published version except retiring it. Imports record the version number only when the declared text matches the live notice exactly; otherwise `import` with the text, as before. Manual consent changes still record a note, not a version                                                                               |
| 59  | Erasure without losing evidence                           | Doc 07 §11, doc 10 §18, FR-ERA-001–006: erasure requests, approval, certificate                                                                                                          | The contact row stays as an empty tombstone so consent events and orders keep their link; identities and segment memberships are deleted; phone and email go on the suppression list as keyed hashes only. Requests from the team need owner or admin approval, Shopify redacts run without it. Shopify `shop/redact` (whole store) is not built yet and cannot be approved here. Migration 032 adds the approved status, `requested_by` and the worker sweep                                                   |
| 60  | Data access export, without message wording               | FR-ERA-008, AC-04-07, CR-012                                                                                                                                                             | Owners and admins only (`contacts.export_pii`), produced on the spot so the 7-day window is met at once; no request record is kept beyond the audit entry. Rendered message values are left out: the customer already has them and they can carry other people’s data. Test orders are excluded. Each list is capped (5,000 messages, 2,000 orders) to keep one file bounded                                                                                                                                    |
| 61  | Notifications read in core, polled by the bell            | Doc 03 F-16, doc 09 §4.1                                                                                                                                                                 | Rows stay as type + payload; `describeNotification` in core turns them into title, text and a link, and only ever builds a link from a valid id. The bell is a client component that reads the workspace from the URL, so the 39 pages using the top bar are unchanged. Polling once a minute instead of a live connection; no email or push copies yet                                                                                                                                                         |
| 62  | Status pill lists only what stops sending                 | Doc 09 §4.1                                                                                                                                                                              | One query of counts per check, refreshed with the bell (page change and once a minute). Deliberate states are not issues (manual webhook pause, a template submitted less than 24 hours ago). A brand-new workspace shows one amber issue, "No WhatsApp number connected", which doubles as a setup prompt. Template wait uses the latest version’s `submitted_at`, not `updated_at`                                                                                                                            |
| 63  | Command palette without a new dependency                  | Doc 09 §4.2                                                                                                                                                                              | A native `<dialog>` with an ARIA combobox and listbox instead of cmdk: the dialog keeps focus inside and the page inert. The page list mirrors each page’s own permission check, so nobody is offered a page that answers "not found". Contacts reuse `listContacts`, so search and masking match the Audience page                                                                                                                                                                                             |
| 64  | Home milestones from live data                            | Doc 09 H1, §7.1 M1/M2                                                                                                                                                                    | No onboarding state table: each step is derived from what exists (store, number, notice, journey, templates, a delivered message), so it can never disagree with the product. The wizard (A6) is not built; the checklist links to each settings page instead. Cart recovery = checkouts marked recovered over checkouts abandoned in the last 7 days                                                                                                                                                           |
| 65  | COD-to-prepaid with test payment links                    | FR-PBK-003, F-11C; spike S-5 (payment link mechanism) still open                                                                                                                         | Journeys create links through a built-in **test** provider (a page on the link domain that settles without money moving), behind the same `payment_links` rows a real gateway will fill; timing at setup: right after the customer confirms in the COD confirmation journey (the default when that journey exists) or 15 min after the order; discount at install (none = utility template, flat ₹ or % with cap = marketing template)                                                                          |
| 66  | Browse abandonment for recognised shoppers only           | FR-PBK-005, doc 06 storefront events; Shopify web pixel extension not built                                                                                                              | Product views are used only for shoppers we can name (logged in with a Shopify customer id we already hold, or arrived from one of our tracked links in the last 7 days) and only when the store says they allowed tracking; product name and link come from synced products, never from pixel text; the test store simulates views until the pixel extension exists                                                                                                                                            |
| 67  | Playbook updates are offered, never applied by themselves | FR-PBK-008                                                                                                                                                                               | The seed raises a playbook's version only when its definition or trigger changes; a journey remembers the version it came from; the journey page lists in plain words what the newer version would change (built from the same setup answers) and applies it only on request, as a new journey version; people already in the journey finish on their version                                                                                                                                                   |

## Contacts and consent notes

- Contacts match on Shopify customer ID, then mobile (E.164, India by default), then email, using an
  HMAC with the workspace's erasure key, so the same number in two workspaces never links. An
  identity that already belongs to another contact is reported, never moved.
- Consent lives only in the append-only `consent_events` ledger; `consents` is a projection. No
  record means "unknown", which never allows marketing. `checkSendable()` is the send-time gate:
  address, then suppression list, then consent.
- Analysts and developers see masked mobiles and emails and cannot export.
- CSV import (Audience → Import CSV): column matching (Shopify export headers recognised), a dry
  run with row problems, then import in batches of 500. Marketing consent is recorded only for a
  channel the uploader declares (method, wording shown, date, proof attestation); an import never
  overrides an opt-out or re-grants. The row report holds row numbers and reasons, no customer data.
- Not built yet: segments, bulk opt-out, Shopify customer sync, async imports above 25,000 rows,
  per-row consent columns in a CSV, and the welcome-journey toggle for imports (journeys come later).

## Template notes

- Templates → write WhatsApp templates from scratch or from three starters (COD confirmation, cart
  reminder, order shipped), with a live chat preview, character counters, the doc 09 §9.5 checks
  and variable samples + "filled from" mapping. Stored as Meta-format components, so submission can
  send them as they are. Limits live in `WA_LIMITS` (`packages/core/src/templates.ts`), all
  [EXT-VERIFY] against Meta's docs before submission ships.
- Fixed in migration 016: 004's template name check used `{1,512}`, which Postgres rejects (regex
  repeat limit 255), so no template could ever be inserted.
- Submission and status sync, email templates and the template library were built later. WABA
  import is not built.

## Rich templates (images, offers, carousels)

- Templates → Format: **Standard message**, **Limited-time offer** (offer line, optional
  countdown, copy-code button, website button) or **Carousel** (2–10 cards, each with its own image
  or video, short text and 1–2 buttons). Offers and carousels are Marketing only; the checks follow
  Meta's limits (offer line 16 characters, offer body 600, card text 160, the same buttons on every
  card, no footer).
- Image, video and PDF headers are uploaded in the builder (`uploadTemplateMediaAction`, checked by
  their bytes) and stored in `media_files` with `purpose = 'template'`, so chat-file retention
  never clears them. Analysts can see them; chat files still need customer-data access.
- **Submission:** Meta reviews a sample of every header file. The Meta adapter uploads each one
  with the Resumable Upload API (`POST /{app-id}/uploads`, then `POST /upload:…` with
  `Authorization: OAuth`) and sends the handle as `example.header_handle`. This needs
  `META_APP_ID`. Stored components keep `nudgely_media_file_id`, which never reaches Meta.
- **Sending:** send components carry a `nudgely-media:<file id>` placeholder. The worker uploads the
  file to the number (`/{phone}/media`) once and reuses the media id for 25 days
  (`template_media_uploads`, migration 056). Coupon codes are sent as `coupon_code`; the offer
  countdown ends `hours` after each message is sent (`expiration_time_ms`, an absolute time:
  [EXT-VERIFY] with a live test, as Meta's example reads like a duration).
- Templates with an image header saved before this change have no file: they show "Upload the
  image" and cannot be sent until one is added. Meta would have refused them anyway.

## Catalog and product messages

Connect a Meta catalog (Commerce Manager, or Shopify's Facebook & Instagram channel) to a
WhatsApp number in **Settings → Channels → Product catalog**. "Find my catalogs" lists the ones
already on the WhatsApp Business Account. Pick one or type its id; Nudgely connects it if
needed, sets the cart and profile options, and copies the approved products. The worker
refreshes every linked catalog every 6 hours (`catalog-sync-sweep`), and "Sync now" runs it at
once.

In the inbox, the shopping-bag button opens **Send products**. Search by name or SKU and pick
products: one sends a product card, 2–30 send a product list with a heading, and "Send whole
catalog" sends the catalog button. These are session messages, so they only go inside the
24-hour window, like any reply.

When a customer sends a cart, the chat shows each item, its quantity and price, the total and
their note. Outbound webhooks get an `inbound.order` event with the items and total. The AI
assistant does not answer carts; your team or a flow does.

Your Meta app needs the `catalog_management` permission (plus `whatsapp_business_management`),
and the catalog must belong to the same business.

## REST API

Brands connect their own systems at `/v1` (docs at `/developers`, OpenAPI 3.1 at
`/v1/openapi.json`). An owner or admin creates keys in **Settings → Developer**: a name, live or
test, an optional expiry and the permissions (never more than their own role). The key is shown
once; only an HMAC-SHA256 of it with `API_KEY_PEPPER_BASE64` is stored. Revoking takes effect on
the next request.

- Endpoints: workspace; contacts (list, upsert, get, update); consent history and opt-in/out with
  evidence; send an approved WhatsApp template; messages (list, get); templates; custom events;
  orders, products, campaigns, segments and journeys (read only).
- `POST /v1/messages` runs the journey checks (consent for the template's purpose, suppression,
  frequency caps and quiet hours for marketing, paused sending) and stores a skipped message with
  the reason instead of sending. Queued sends go out through the worker's `journeys-advance` task.
- Limits per brand per minute come from the plan's `api_rpm` (60 by default), counted in Postgres
  and reported in `RateLimit-*` headers. `Idempotency-Key` (required for messages and events)
  replays the first answer for 24 hours.
- Test keys (`pk_test_`) validate everything but store and send nothing.
- Not built yet: write endpoints for templates, campaigns, segments and journeys; analytics;
  managing webhooks through the API; a journey started by a custom event (with B6).

## Segment notes

- Audience → Segments → rules on consent, tags, source, city, phone/email present, signup date,
  order count/value/dates, prepaid vs COD history and RFM cohort, with AND/OR and one level of
  nested groups (30 rules max). Rules are whitelisted in `parseSegmentDefinition`
  (`packages/core/src/segments.ts`) and compiled to parameterised SQL in
  `packages/db/src/segments.ts`; no user text reaches SQL.
- The reach panel shows the total and, per channel, who can be messaged, with the reasons the rest
  cannot (not opted in, no address, suppressed), as FR-SEG-003 asks. It is computed on every edit
  (400 ms debounce) and on the saved page. On 200,000 local contacts the full count took ~0.5 s.
- Dynamic segments store members and recompute on save or "Refresh now"; static segments are
  snapshots whose rules are locked. Deleting is blocked while a draft, scheduled, running or paused
  campaign uses the segment; deleted segments are archived and renamed, so the name is free again.
- Not built yet: segment export (FR-SEG-006), engagement/checkout/product rules (need message
  and Shopify data), event-driven refresh (needs the domain-event dispatcher).

## Campaign notes

- Campaigns → New: name and segment, then pick an approved WhatsApp template, send now or at an
  India time, and (owner/admin only) allow sending during quiet hours. The review panel shows
  who is excluded and why (no phone, no consent, opted out, frequency cap), an estimated
  WhatsApp cost ("Estimate. Meta bills you directly."), and anything blocking the send. Above
  10,000 people the count must be typed back to confirm (FR-CMP-008).
- Quiet hours (default 21:00–09:00 IST) and the cap (default 2 marketing messages / 24 h) come
  from `messaging_policies`. A send that lands in quiet hours is deferred to when they end.
- `campaigns-due-sweep` (every minute) starts due campaigns and keeps active runs going.
  `campaign-start` freezes the audience into `messages` (queued, or skipped with a reason).
  `campaign-send` sends batches of 50 for up to 50 s, paced to the number's throughput, then the
  next sweep continues. Every message is checked again just before sending: contact still live
  with the same number, not suppressed, consent still granted, cap not reached, number active,
  template still approved, outside quiet hours.
- A message claimed but never recorded (the worker died mid-call) is marked failed with
  `outcome_unknown` after 10 minutes rather than retried, so nobody gets it twice.
- Pause, resume and cancel work while sending; cancel stops every message not yet handed over.
  Receipts only move forward (queued → sending → sent → delivered → read; failed is final).
- No real WhatsApp connection yet. With `ENABLE_SANDBOX_CHANNEL=1`, Settings → Channels offers a
  **test number**: templates submitted to it are approved at once, sends return fake ids,
  numbers ending in 0000 fail as invalid, and simulated delivered/read receipts are applied.

## Campaign follow-up notes

- A sent campaign's page offers three follow-ups: delivered but not read, read but no tap, tapped
  but no order (no order placed since the tap). Each creates a static (snapshot) segment and a
  draft campaign with the same template; change the message before sending.
- Review warns when the sendable audience is larger than the number's Meta messaging limit
  (TIER_250, TIER_2K, …, from the account status webhook), so a big send can be split over days.
- Not built yet: A/B tests, recurring campaigns, and sending to a CSV without importing contacts.

## Campaign approval

Settings → Sending rules → "Campaigns need approval" (owners/admins). Optionally only for campaigns to more than N people. A marketer's Send now / Schedule (or an API key's schedule call) puts the campaign in "Waiting for approval"; owners and admins get a notification and see it on the Campaigns page. Approve re-checks everything (template approved, number connected, plan paid) and sends or schedules as asked; Reject returns it to draft with your note. Editing a waiting campaign returns it to draft. Owners and admins send their own campaigns without approval. Every step is in the audit log.

## Public API v1: more endpoints

New scopes: `campaigns:send` (schedule/cancel) and `journeys:publish` (activate/pause).

- `POST /v1/templates`, `POST /v1/templates/{id}/submit` (templates:write)
- `GET /v1/campaigns/{id}` (campaigns:read); `POST /v1/campaigns` (campaigns:write); `POST /v1/campaigns/{id}/schedule`, `POST /v1/campaigns/{id}/cancel` (campaigns:send). Schedule returns `status: "pending_approval"` when the brand requires approval.
- `POST /v1/segments` (segments:write), `GET /v1/segments/{id}/count` (segments:read)
- `POST /v1/journeys` from `playbook` + `templates` or the editor's `definition` (journeys:write); `POST /v1/journeys/{id}/activate|pause` (journeys:publish)
- `GET /v1/analytics/summary?from=&to=`, `GET /v1/analytics/campaigns/{id}` (analytics:read)

Test keys run every check and store nothing (`"simulated": true`). Full reference: `/v1/openapi.json`.

## Clicks, attribution and replies notes

- Tracked links: a template's website button can be filled with **Tracked link** (URL
  `https://<link domain>/l/{{1}}`). The campaign says which page it opens; each message gets its
  own 10-character code. The redirect (`apps/ingress`, `GET /l/<code>`) adds UTMs
  (`utm_source=whatsapp`, `utm_medium=nudgely_campaign`, `utm_campaign=<campaign slug>`) and the
  click token `ndg_ct`, and stores only the code, the time and a bot flag (no IP, no user agent).
  Link previews, scanners and HEAD requests are kept as bots and never counted; repeat clicks on
  one message within 30 s count once.
- Attribution (doc 14 §5): each order goes to the latest click on a marketing message within the
  click window (24 h unless changed) before it (and at most 7 days after that message was sent). A click token in the order's
  landing URL finds the click even when the buyer isn't a known contact. Cancelled orders lose
  their credit. The worker checks orders new or changed in the last 2 days every 5 minutes, and
  again 15 minutes after each order for late clicks.
- **Analytics** (sidebar) shows the last 7, 30 or 90 days: attributed revenue and orders, the
  share of store revenue not credited to any message, marketing messages sent and clicked, and a
  table by campaign or journey, template, or channel (sent, delivered, clicked, orders, revenue,
  revenue per message). Every revenue figure is labelled with the rule behind it ("Attributed ·
  last click · 1-day window · order total"), and the page warns while a rule change is still
  being recalculated. A row with orders opens the credited orders: buyer (phone masked without
  `contacts.read_pii`), the message and template clicked, how long before the order, and whether
  the click code was in the order's landing page or it was the buyer's last click. It reads live
  tables (no daily rollups yet); spend, ROI and COD reports come later.
- **Analytics → Delivery and failures** covers every message type: sent, delivered, read and
  clicked (as shares of sent and delivered) by template, campaign or journey, channel or message
  type; then why messages failed and why others were never sent, each in plain English with what
  to do about it and where it happened most. Skips include journey steps that stopped before a
  message was made (no consent, message limit, quiet hours, missing details). The same labels
  are used on campaign pages and contact timelines.
- Fixed on the way: a message's `first_clicked_at` is now set when its first click is processed
  (030 fills it in for past clicks), so the contact timeline shows clicks too.
- **Settings → Compliance** (owners and admins edit; others read): the consent notices for
  WhatsApp and email, offers and order updates. Each is drafted, then published as a numbered
  version that can never be edited again (the database refuses); publishing a new version
  retires the old one, and earlier versions stay readable. The CSV import fills in the live
  offers notice as "What were they told?", and when it is kept word for word the consent
  records quote that version instead of just the text. The page also has the switch for
  order-derived consent to order updates (FR-CNS-005, counsel OPEN; it needs a live
  order-updates notice), a summary of opt-out keywords and confirmation replies, and the
  sending rules.
- **Erasing a customer's data** (FR-ERA-001–006): owners, admins and support record a request on
  the contact page, with a note on how the customer was checked (not their phone or email).
  Owners and admins approve or reject it under Settings → Compliance, with a 7-day due date.
  Approval erases at once: the phone, email and name, store IDs, reply text, message addresses
  and content, order and checkout contact fields, and personal fields in stored webhook
  payloads. Consent history, order totals and message counts stay, tied to an empty contact.
  Keyed hashes of the phone and email go on the suppression list so a later import or store
  sync cannot message them again. Shopify `customers/redact` requests run automatically in the
  worker every 10 minutes. Each finished request has a printable certificate, and webhooks get a
  `contact.erased` event.
- **A copy of a customer's data** (FR-ERA-008, AC-04-07): owners and admins download it from the
  contact page, as a readable page to send or print, or as JSON. It covers their details and
  identifiers, current consent and its full history quoting the notice they were shown,
  messages sent (what, when and what happened, not the wording), their replies, orders,
  checkouts, journeys and lists, and where the data came from and who handles it. Each download
  is in the audit log with counts only. Erased contacts have nothing left to export.
- **Notifications** (doc 03 F-16): the bell in the top bar shows an unread count and the latest
  ten; opening one marks it read and goes to the page that needs action, and "See all" lists the
  latest 50 with "Mark all as read". Each member sees only their own. Today they cover erasure
  requests (owners and admins, not the person who asked), Shopify customer data requests and
  uninstalls (owners and admins) and webhook trouble (owners, admins and developers). The bell
  checks again on each page change and once a minute while the tab is visible.
- **Status pill** (doc 09 §4.1): the chip next to the bell is green ("All systems normal") only
  when nothing is stopping messages; otherwise it turns amber or red with a count and lists each
  issue with a "Fix" link (or says an owner or admin can fix it). It checks for no WhatsApp
  number, a restricted or disconnected one, Meta quality rated yellow or red, templates waiting
  over 24 hours for approval, a Shopify store uninstalled or in error, webhook endpoints paused
  after failures or turned off by the receiver, and a suspended or overdue workspace. A webhook
  a team member paused on purpose is not an issue. Wallet balance is not checked yet.
- **Search and go to** (doc 09 §4.2): ⌘K / Ctrl+K or the Search button opens a palette. Typing
  filters the pages this role can open and the "Create" actions (new campaign, journey from a
  playbook, template, segment, CSV import, invite), and from two characters also finds contacts
  (name, email or phone, masked for roles without PII access, same matching as Audience),
  campaigns, journeys, templates and segments, up to five each. Arrow keys move, Enter opens,
  Escape closes. Recent items and help articles are not built.
- **Home** (doc 09 H1, §7): the setup checklist now reads real progress: store connected,
  WhatsApp number, live consent notice, an active journey, templates submitted (M1, "armed"),
  then the first delivered message (M2), with "Invite your team" as optional. Once armed, Home
  adds today's numbers (revenue credited to messages, messages sent and delivered, carts
  recovered in the last 7 days, active journeys), a "Needs attention" list (the status-pill
  issues plus erasure requests to approve, COD orders to confirm, rejected templates and paused
  campaigns, each only for roles that act on it) and the latest changes from the audit log.
  The checklist disappears after the first delivery. "Today" is the India calendar day.
- **Settings → Sending rules** sets marketing quiet hours (half-hour steps, India time, 8 to 16
  hours long) and how many marketing messages one customer can get in 24 hours (1–5) and in 7
  days (1–20, never below the daily limit). Owners and admins can change them; everyone else
  sees them. Campaigns and journeys both apply the weekly limit now (default 5, doc 07 §9.2),
  not only the daily one. The page also counts what the rules held back in the last 7 days.
- **Settings → Attribution** changes the click window (1, 3 or 7 days), the message age limit
  (1–14 days), whether several orders after one click all count, and the revenue counted (order
  total, or products after discounts without tax and shipping). Owners and admins can change it;
  each change is in the audit log and recalculates the last 90 days of orders in the background
  (the page shows how many are left). Campaign results quote the current window. Before the
  first save the workspace uses the recommended rules (1 day, 7 days, every order, order total).
  Fixed on the way: the "subtotal" measure no longer subtracts discounts a second time. Reports say "Last-click attribution; does
  not prove causation." Orders come from the Shopify sync (below); the store page's
  "From campaign" column and the contact profile show which campaign an order followed.
- Replies (Replies in the sidebar): every inbound WhatsApp message is stored and linked to the
  contact and the message it answers. Built-in keywords (doc 07 §4, English and Hindi/Hinglish)
  plus the workspace's own opt the contact out of promotions, out of everything, or back in
  (START works only for someone who opted in before). Single words must be the whole message;
  "don't stop my delivery" is just a message. Owners and admins can add keywords.
- With a test number, Replies → "Try it with the test number" feeds a pretend reply through the
  same code path real webhooks will use.

## Shopify sync notes

- Webhooks: `apps/ingress` verifies the HMAC, routes by shop domain, de-duplicates by webhook id and
  stores the event (`inbound_events`). Every minute the worker's `shopify-events-sweep` hands each
  workspace with waiting events to `shopify-events-process`, which handles them oldest first, one
  transaction per event. Topics: orders (create/updated/paid/cancelled/fulfilled), checkouts,
  customers, products (incl. delete), fulfilments, `app/uninstalled` and the three privacy topics.
- Out of order and duplicates: each upsert compares Shopify's `updated_at` and ignores older
  versions. A fulfilment that arrives before its order is retried (up to 5 attempts, pausing
  1/4/9/16 min). Payloads that can't be read are marked failed at once and shown under
  "Could not sync" with the reason; the payload itself is never shown.
- Contacts: matched by Shopify customer id, then phone, then email (FR-CON-002); blanks are filled,
  existing details never overwritten. Totals ignore cancelled and test orders.
- Consent: Shopify's email marketing state (customer `email_marketing_consent`, or the checkout
  checkbox) goes to the email/marketing ledger, only on a real change and never over a newer
  state of ours. WhatsApp consent is never taken from Shopify (decision 29). Transactional consent
  from orders (FR-CNS-005) needs `derive_transactional_consent` on and a published notice; it is off
  by default.
- COD: the payment method names in Settings → Store (defaults from 011) mark an order cash on
  delivery and start it at "waiting for confirmation". Later Shopify updates never reset that state.
- Checkouts quiet for 30 minutes become abandoned, or completed if the same contact has ordered
  since. An order carrying the checkout's token marks it recovered.
- Business events (`domain_events`, ids only): `order.created`, `order.cod_created`, `order.paid`,
  `order.cancelled`, `checkout.abandoned`, `checkout.recovered`, `fulfillment.created`,
  `fulfillment.status_changed`, `customer.created`, `consent.marketing_granted`. The journeys
  sweep dispatches them (see below).
- Not built yet: Shopify OAuth install and webhook registration (needs the Shopify app), the
  365-day backfill and the 15-minute reconciliation poll (both need the Shopify API), order tagging,
  and the Resync button.
- Test store (Settings → Store, when `ENABLE_SANDBOX_CHANNEL=1`): connects a pretend shop and sends
  Shopify-shaped orders, COD orders, checkouts, customers or an uninstall through the same path.
  Paste a tracked link into "Came from a campaign link" to see an order credited to a campaign.

## Journey notes

- Journeys → Set up a playbook (abandoned cart 1/2/3, browse abandonment, COD confirmation, COD to prepaid). Setup can create the
  playbook's WhatsApp templates from starter text and submit them; each message step is then mapped
  to one of the workspace's templates. A journey can only be turned on when every template is
  approved, quick-reply buttons match the reply step, and a WhatsApp number is connected.
- Every minute `journeys-sweep` finds workspaces with undispatched domain events or due
  enrollments; `journeys-advance` first ends enrollments whose goal the event reached (an order goal
  only counts for the order/cart the enrollment is about), then enrolls into active journeys
  (trigger filters, reachable channel, de-duplicated by the entry key), then runs due enrollments.
  Shopify processing and the abandonment sweep also wake it straight away.
- The runner executes one node per transaction. Sends are gated again (contact live, opt-outs,
  consent, frequency cap and quiet hours for marketing; quiet hours defer, past `max_delay` skip)
  and the provider is called between transactions with the message row as a lease: an outcome
  never recorded within 10 minutes is marked failed, never re-sent. Failed or skipped sends do not
  stop the journey.
- Replies: journey quick replies carry `j1.<enrollment>.<node>.<choice>.<mac>`; the mac is a hash
  with the enrollment's secret id, and the enrollment must belong to the sender. Typed answers
  ("haan", "nahi") count when they match exactly one choice of one waiting enrollment. Opt-out
  keywords are handled first and never route to a journey. Replies show the journey and answer.
- COD: answers tag the order locally (`orders.tags`) and update `cod_status` / `cod_confirmations`.
  Thank-you replies are free-form chat messages, sent only within 24 hours of the customer's
  message. Pausing a journey stops new entries and holds people where they are until it is on again.
- Not built yet: email fallback, the cancel webhook, tags written to Shopify, the visual editor,
  custom journeys and the other four playbooks.

## Playbook update notes

- Each journey set up from a playbook records the playbook version it came from (`journeys.playbook_version`). The seed raises `playbooks.version` only when a playbook's steps or trigger change, so re-running it offers nothing; `run_validation.sh` checks that.
- When a newer version would change a journey, the journeys list shows **Playbook update available** and the journey page lists the changes in plain words (““Wait” waits 1 hour instead of 2 hours”, “Adds a step: …”). The new version is built from the journey's own setup answers (templates, messages written for chat replies, welcome code, number of welcome messages, imported-list choice, prepaid discount), so only the playbook's changes show.
- Nothing changes until someone with permission to edit journeys clicks **Apply update**. A message step the update adds needs a template first. For a journey that is on, applying also needs permission to turn journeys on, asks for confirmation, and must pass the same checks as turning it on; the update then goes live at once. People already in the journey finish on the version they started on.
- Each update is recorded in the audit log with the old and new versions and the changes.
- Not yet: release notes written by the platform team, and notifying the workspace when an update appears.

## COD orders notes

- **Store → COD orders** (`/w/<slug>/cod`) lists the last 30 days of COD orders (test orders left out) in five views: _Needs action_ (the customer asked to cancel or change the address), _Waiting for reply_, _No reply_ (the journey timed out), _Confirmed_ and _Cancelled_. Each row shows the customer's latest message since the order; the message text and phone need `contacts.read_pii`.
- Support (`cod.act`) can **Confirm** or **Mark cancelled** an open order. Either one sets the order's COD status, adds the `cod_confirmed` / `cod_cancelled` tag, records the decision as made by a member, ends the order's running COD journey (`handled_manually`) and writes an audit entry.
- An order that is already confirmed or cancelled can't be changed here, so a page that is out of date can't overturn a decision. Cancelling a confirmed order happens in Shopify, and the order sync records it. Tags are kept in Nudgely until order tags are written to Shopify.

## Welcome series notes

- The **Welcome series** playbook greets a contact when their marketing consent becomes granted (Shopify signup or checkout box, a member recording an opt-in, START after an earlier opt-in). By default it sends three marketing templates, each with a tracked **Shop now** / **See bestsellers** button to the store: `welcome_offer` right away, `welcome_bestsellers` after 2 days and `welcome_reminder` after 5 days; then it tags the contact `welcomed`. Setup can choose a single message instead.
- **Welcome code** (optional): a discount code the merchant created in Shopify. With one, the first and last messages use `welcome_code_offer` and `welcome_reminder_code`, which quote it through the `shop.welcome_code` binding (journeys only; broadcasts cannot use it). The journey page lets the team change the code later; it cannot be emptied while the messages quote it. Nudgely does not create or check the code in Shopify.
- An order within 14 days ends the series (goal), unless setup ticks “Keep sending after their first order” (for welcoming new customers).
- Contacts whose consent came from a CSV import are not welcomed unless the merchant ticks “Also welcome contacts I import from a file” when setting it up.
- Each contact is welcomed at most once, even if they opt out and back in. Quiet hours and the marketing message limit apply to every message.
- Starter templates: “Create starter templates” makes all five welcome templates (with and without the code); only the ones the chosen setup uses need approval.
- Not yet: the email fallback (skipped until email exists) and the large-import confirmation from F-11D's edge cases.

## Order status notes

- The **Order and shipping status** playbook (`order_status_updates`) sends one WhatsApp message per parcel and status: _Shipped_ (courier name and a tracked **Track my order** button that leads to the courier's page), _Out for delivery_ and _Delivered_. Starter templates: `order_shipped`, `out_for_delivery`, `order_delivered` (utility).
- Order updates need transactional consent or a WhatsApp marketing opt-in; STOP ALL stops them (`no_consent`). They ignore quiet hours and frequency caps. A status more than a day old is not sent.
- _Shipped_ goes out when an order is fulfilled in Shopify. _Out for delivery_ and _Delivered_ only arrive if a shipping app updates the shipment status in Shopify; the journey page says so. Without a tracking link the button opens the store.
- Test it with Store → Send a test event → “Their latest order ships or is delivered”: it updates one fulfilment per order, so Shipped, Out for delivery and Delivered can be sent in turn.
- **Order confirmation** (`order_confirmation`) sends `order_confirmed` (name, order number, total, **View order** button) when a prepaid order is placed. Cash-on-delivery orders are left out: the COD confirmation playbook asks those customers instead. The button opens Shopify's order status page (`orders.status_url`, from the webhook's `order_status_url`), or the store if there is none.
- **Order cancelled** (`order_cancellation`) sends `order_cancelled` when an order is cancelled in Shopify, COD orders included. A cancel request in the COD journey does not send it; cancelling the order in Shopify does.
- Each sends at most once per order, needs transactional consent or a WhatsApp marketing opt-in, ignores quiet hours, and drops an event older than 48 hours.
- Test them with Store → Send a test event: “Customer places a paid order” and “Their latest order is cancelled” (cancels the customer's latest open test order).
- **Split orders**: when an order ships in more than one parcel, each parcel's _Shipped_ message uses `order_shipped_partial` (“a parcel from your order … has shipped with … It has Cotton kurta ×1, … ”, at most three items then “and N more”) and its own tracking link. This needs the parcel's line items from Shopify; without them the parcel counts as the whole order and gets the normal message.
- **Out for delivery** is only sent 07:00–21:00 India time. An update outside the window waits until 07:00 (up to 14 hours), and is skipped (“Already delivered”) if the parcel is delivered first. _Delivered_ and _Shipped_ have no window.
- Test split orders with “Customer places a paid order” + **Two items**, then “Their latest order ships…” with **First parcel of a split order** ticked (the first item) and again unticked (the rest).

## COD-to-prepaid notes

- **COD to prepaid nudge** (`cod_to_prepaid`) waits 15 minutes after a cash-on-delivery order of ₹299 or more, then sends a payment link for the order total less the merchant's discount. The order must still be open: cancelled, already paid or “asked to cancel” orders end the journey (“Order no longer open”).
- **When to offer** is chosen at setup. **Right after they confirm** (the default when a COD confirmation journey exists) starts the journey on `order.cod_confirmed`: the customer tapping or replying Confirm, or the team confirming on the COD orders page. There's no wait, and the offer follows the “confirmed” chat reply. It can only be turned on while the COD confirmation journey is on. **15 minutes after the order** starts on the COD order itself. Playbook updates keep the timing chosen. Confirming by hand no longer ends a running payment offer: it only stops the confirmation journey.
- After its steps run, `journeys-advance` dispatches the events those steps raised and advances again, up to three rounds in the same run. So a confirmation starts the payment offer in the same pass rather than at the next minute's sweep. What remains is the wait for that sweep after the reply arrives (up to a minute); the real WhatsApp webhook can start a pass at once when it is built.
- Setup asks for the discount: none (default, `cod_to_prepaid_link`, utility), a fixed amount or a percentage up to 50% with an optional ₹ cap (`cod_to_prepaid_link_offer`, marketing, so only opted-in customers get it). The amount can be changed on the journey page; switching between no discount and a discount means setting the journey up again, because the template changes.
- Payment links are **test links** until a payment gateway is chosen (spike S-5): `https://<link domain>/pay/<24-character token>` shows the shop, order number, amount and saving, clearly marked as a test, and a **Pay (test)** button. Paying marks the link paid (`app.pay_test_payment_link`) and records `payment_link.paid`; the worker then marks the order paid (`cod_status = converted_to_prepaid`), moves the journey on, tags the order `converted_to_prepaid`, sends the thank-you `cod_to_prepaid_paid` (utility: the amount received, the order number and that nothing is due on delivery; skipped if it would go out more than 2 hours late) and ends it as “Paid online”. Journeys set up before the thank-you existed are offered it as a playbook update. Links expire after 24 hours (`workspace_settings.payment_link_hours`); the journey then ends as “Stayed cash on delivery”.
- The template's button is a tracked short link to the payment page. The worker needs `LINK_BASE_URL` (the link domain) to build payment URLs.
- The journey page reports the last 7 days, the last 30 days and all time: offers sent, offers whose link was tapped (suspected bots and link previews left out), payments, the share of offers paid, the amount collected online, the discounts given, and how many of the period's cash-on-delivery orders were paid online instead. Offers, taps and payments count from when the offer or link was created; COD orders from when they were placed; test orders are left out. Webhook subscribers can receive `payment_link.paid`.
- **Paid and asked to cancel** (doc 03 F-11C edge case): the payment wins, but the order goes to COD orders → Needs action marked “Paid online, then asked to cancel”, and everyone who can act on COD orders gets a notification. That happens whichever came second: paying the link after asking to cancel, or asking to cancel after paying while the confirmation was still open. The “ships as usual” thank-you is held back (skipped as “Order needs a review”). **Keep** leaves the order paid online; **Mark cancelled** cancels it, and the confirmation reminds the team to refund through their payment gateway.
- The offer's button always opens the payment page. The payment URL is built from the configured link domain, so it may be plain http in local runs; other link destinations come from store data and must be https.
- **Payment gateway** (Settings → Payments): the brand connects ONE gateway, **Razorpay**, **Cashfree** or **PayU**, with its own keys. One API call checks them, then the secret goes into the credential vault. The money always goes straight to the brand's own gateway account; Nudgely never holds it. Test keys are shown as test mode and no money moves: `rzp_test_` for Razorpay, a Cashfree App ID starting `TEST` (sandbox), or "Test keys" ticked for PayU, whose keys don't say. Connecting another gateway replaces the first.
- The message carries our `/pay/<token>` URL, so it goes out at once. `payment-links-work` then creates the link at the gateway, using our link id as the reference: Razorpay `reference_id`, Cashfree `link_id`, PayU `txnid`. A retry finds the first link instead of making a second, and the pay page redirects to it. The gateway's own SMS and email are off.
- Payment is confirmed by **polling**: every minute for 30 minutes, then every 5, 15 and 30 minutes. When the customer comes back, an early check runs. A paid link raises `payment_link.paid`. If the keys are refused, the gateway shows "Needs attention".
- **Refunds**: on the Payments list, an owner or admin can refund a paid link in full or in part, never more than was paid minus earlier refunds. Our refund id goes to the gateway as its idempotency key, so a retry never refunds twice. Refunds show as pending, refunded or failed; the worker checks pending ones until the gateway answers. Each refund is in the audit log.
- **Plans** are paid on Nudgely's own Cashfree account (`NUDGELY_CASHFREE_APP_ID`/`_SECRET_KEY`, `NUDGELY_CASHFREE_ENV=sandbox|production`) when set, else Razorpay (`NUDGELY_RAZORPAY_KEY_ID`/`_SECRET`), else the test page.
- Not verified against live docs: PayU response shapes (built to the key+salt `postservice` commands); Cashfree plan payments send a placeholder phone. A refund does not update Shopify.

## Browse abandonment notes

- **Browse abandonment** (`browse_abandonment`) starts when a recognised shopper views a product (`storefront.product_viewed`). One hour later it sends `browse_reminder` (marketing: “Hi {{1}}, still thinking about {{2}}?” with a **See it again** button that is a tracked link to `https://<shop domain>/products/<handle>`). Each person gets at most one browse reminder a week; a second view while the journey waits swaps in the newer product.
- It stops when they add to cart or start a checkout (exit “They add to cart or start checkout”), when an abandoned-cart journey is already running for them (“Cart journey took over”), when they order within 2 days, or when the product is archived or deleted before the send (“Product no longer for sale”).
- Events arrive at the ingress endpoint `POST /storefront/<workspace id>/events` (shown on Settings → Store). It accepts up to 25 events of `product_viewed`, `product_added_to_cart` and `checkout_started` in one 32 KB body, keeps only a fixed set of fields, drops events where the visitor declined tracking or cannot be identified, and queues the rest as `storefront_pixel` inbound events for the worker. Anything the browser sends is untrusted: product name, price and link are read from our synced products, and a view of a product we have not synced is ignored.
- A visitor is identified by a Shopify customer id we already hold for a live contact, or by a click token from one of our tracked links in the last 7 days. Anonymous visitors are not stored.
- The test store's **Logged-in customer views a product** and **They add it to their cart** events simulate the pixel (`app.ingest_test_storefront_event`) for a customer the store already knows.
- Not yet: the Shopify web pixel extension that posts these events from real stores, per-store signing of storefront requests, and collection or search views.

## Opt-out confirmation notes

- When STOP, STOP ALL, START (or the “Stop promotions” button) changes someone’s consent, a free-form confirmation reply is queued as a `service` message (`idempotency_key = auto:<inbound id>`). The journey worker sends it within a minute: the customer just wrote, so the 24-hour window is open. A reply not sent within a day is failed, not sent late.
- Replies → **Confirmation replies** turns them on or off and edits the three texts (`messaging_policies.auto_replies`; `{brand}` = workspace name). Defaults are doc 07’s text. The quick-reply “Resubscribe” button from doc 07 waits for interactive session messages in the adapter (the sandbox sends text only).
- An opt-out also ends the contact’s running marketing journeys (STOP) or all journeys (STOP ALL); queued sends were already re-checked by the send gate.

## Contact activity notes

- The contact page (Audience → a contact) has an **Activity** section: everything that happened with that person, newest first, grouped by day (IST), 40 items per page with “Older activity”.
- Sent messages show the template (or “Sent a reply” for free-form and confirmation replies), the campaign or journey it came from, the text with this person's values filled in, the buttons, and how far it got (sent, delivered, read, link opened) or why it was not sent or delivered.
- Replies show the button tapped, the keyword, or the message text, and which journey they answered. What a customer typed is hidden without `contacts.read_pii`.
- Also listed: journey starts and exits (with the reason), orders (`stores.read`) and COD orders confirmed or cancelled by the team.
- Paging uses a time cursor; items in the same millisecond as the page boundary move to the next page, so none are skipped.

## WhatsApp (Meta Cloud API) notes

- **Connect** (Settings → Channels, owner/admin): phone number ID, WhatsApp Business Account ID and a
  permanent system-user token. The token is checked with Meta (number details), stored encrypted in
  the credential vault (`meta_cloud` / `system_user_token`), and the app is subscribed to the WABA's
  webhooks. A phone number ID can be live in one workspace only. **Disconnect** stops sending and
  revokes the token; history stays. With Embedded Signup set up, the manual form moves under a
  "Connect by hand" link (see the next section).
- **Sending**: campaigns, journeys and replies go through `MetaCloudWhatsAppProvider`
  (`packages/adapters`). The worker reads each number's token from the vault once per run and keeps
  it in memory for five minutes. Meta error codes map to our error kinds (`metaErrorKind`):
  rate limits and outages retry, the rest fail the message with the code.
- **Webhooks**: `GET/POST /webhooks/whatsapp` on ingress. POST verifies `X-Hub-Signature-256` with
  `META_APP_SECRET` (and `_PREVIOUS`), then splits each batch into one `inbound_events` row per
  message, status or update (routed by phone number ID, or by WABA ID for template and quality
  updates, migration 037; deduped per message id + status). The worker's `whatsapp-events-process`
  (minute sweep) applies delivery receipts (forward only), turns customer messages into replies
  (keywords, journey buttons, opt-outs), updates template statuses and rejection reasons in plain
  words, and tracks quality rating, messaging limit and restrictions. Journey buttons carry signed
  payloads, so a reply only answers the journey that sent it.
- **Health**: `whatsapp-account-check` runs hourly per number (quality, limit, template statuses) and
  on **Check now**. A refused token marks the number "Needs attention".
- **Lag**: webhooks are applied by the minute sweep, so delivered/read/replies show within about a
  minute. Not yet: per-number pacing
  beyond the 80/s default, pricing from status webhooks into message charges (billing).

## Embedded Signup and the WhatsApp Business app (coexistence)

- **Connect with Facebook** (Settings → Channels and the setup wizard) opens Meta's Embedded Signup
  popup when `META_APP_ID`, `META_APP_SECRET` and `META_ES_CONFIG_ID` are set (v5 by default,
  `META_ES_VERSION=v4` to fall back). The brand picks "my WhatsApp Business app number" (default) or
  "a new number". The popup posts the WABA and phone ids (only `facebook.com` origins are read,
  `parseSignupMessage`) and `FB.login` returns a code that lives about five minutes.
- **Server side** (`completeEmbeddedSignup`): swap the code for the business token, find the number
  when Meta sends only the WABA id, subscribe our app to the WABA, then for a **new number** register
  it with a random 6-digit two-step PIN (stored encrypted, `two_step_pin`). A number kept on the app
  is **not** registered (it already is). Saved with `onboarding_method`; any Meta failure leaves
  nothing behind and shows a plain message. Cancel and errors in the popup go to the audit log.
- **Coexistence** (migration 051): 20 messages a second, and within 24 hours we ask Meta once each
  for the app's contacts and up to 6 months of chats (`smb_app_data`; right after connecting, then
  the `whatsapp-app-sync` minute sweep until it works or the window closes). The webhooks
  `smb_app_state_sync`, `history` and `smb_message_echoes` are imported by `applyCoexistenceSlice`:
  contacts are created with source `whatsapp_business_app` and tag `whatsapp-app` and **no
  consent**; history lands in the inbox without unread badges, opt-out keywords, journeys or AI
  replies; replies typed in the app show as "Business app" and keep the AI assistant quiet in that
  chat for 2 hours. None of it counts towards plan usage. The Channels card shows the import
  progress and what stops working in the app (groups, broadcast lists, calls, labels, quick and
  away replies; Windows and Wear OS companions are unlinked).
- **Not confirmed yet**: that Meta allows coexistence for Indian numbers, and the exact webhook
  payloads of `history`, `smb_app_state_sync` and `smb_message_echoes` (our parser follows the
  published examples; check with a real number before launch).

## Marketing Messages API (marketing templates)

Meta's Marketing Messages API (GA November 2025) delivers marketing templates with Meta's own
timing and targeting. WhatsApp accounts created from **13 April 2027** can only send marketing
through it, and from **13 October 2027** marketing sent on the plain Cloud API fails. Service,
utility and login templates are not affected.

- **Sending**: every marketing template (campaigns and journeys) goes to
  `POST /<phone>/marketing_messages` with the same body as `/messages`. Until the brand has
  accepted Meta's terms, Meta sends it on the Cloud API for us (`product_policy`
  `CLOUD_API_FALLBACK`, the default). If Meta answers 131055, 134100, 134101 or 134102 we send the
  same message once on `/messages`. `messages.send_route` records the route, and the status
  webhook corrects it: pricing category `marketing_lite` means it went through the API (billing
  still counts it as `marketing`). Migration 053.
- **Turning it on** (Settings → Channels, "Marketing Messages API"): the status comes from
  `GET /<waba>?fields=marketing_messages_onboarding_status` (hourly check and "Check now") and the
  `account_update` webhook event `MM_LITE_TERMS_SIGNED`. "Turn on" sends Meta's Tech Provider
  request (`POST /<business>/onboard_partners_to_mm_lite`) when we know the business portfolio
  (Embedded Signup gives it); the brand then accepts the terms in WhatsApp Manager → Overview →
  Alerts. Owners and admins can switch a number to the plain Cloud API until Meta's cut-off.
- **Delivery window**: a marketing template can stop delivering after 12 hours to 7 days (Meta
  allows up to 30), sent as `message_send_ttl_seconds` with the next submission. Meta applies it on
  the API route only.
- **Re-categorised templates**: the `template_category_update` webhook and the hourly template list
  keep `templates.category` in step with Meta, so a utility template Meta moves to marketing is
  sent through the API.
- **Not confirmed yet**: Meta's full list of onboarding status values (we read ELIGIBLE and
  ONBOARDED), and delivery to Indian numbers in practice (India is not on Meta's restricted list).

## Click-to-WhatsApp ads

- **Ad clicks** (migration 054): a message from a Click-to-WhatsApp ad carries Meta's `referral`
  (ad id, headline, image, click id `ctwa_clid`; Status ads have no click id). It is kept in
  `ad_clicks`; a new customer becomes a contact with source `whatsapp_ad` and tag `whatsapp-ad`,
  **without consent** (writing from an ad is not a marketing opt-in). The chat shows "Started from
  your ad …".
- **Report** (Analytics → WhatsApp ads): chats, new contacts, opt-ins, orders and revenue per ad.
  An order (not cancelled) or WhatsApp marketing opt-in counts for the latest ad chat in the 7 days
  before it (`AD_ATTRIBUTION_DAYS`).
- **Sending to Meta** (off until an owner or admin turns it on per number, on the same page): the
  `ad-conversions` task (sweep every 5 minutes, `app.ad_conversions_due`) queues a `Purchase` for
  prepaid orders and for COD orders once confirmed, and a `LeadSubmitted` for opt-ins, one per
  order or opt-in, then sends them to Meta's Conversions API for business messaging:
  `POST /<waba>/dataset` once (the dataset id is stored), then `POST /<dataset>/events` with
  `action_source: business_messaging`, `messaging_channel: whatsapp`, the WABA id, the click id and
  the order value. No name, phone or email is sent. Events older than 7 days are skipped; a refusal
  is retried up to 5 times and its reason is shown on the page. Erasing a contact removes their
  click ids.
- **Needs**: the Meta app's `whatsapp_business_manage_events` permission (Advanced Access) in the
  Embedded Signup configuration, and Marketing API access. Not confirmed yet: whether Meta wants
  `partner_agent` (we send `nudgely`) and any limit on how old a click id may be.

## Team inbox

- **Owners and closing** (migration 055, `conversation_states`): anyone who can reply can give a
  chat to a teammate (header menu) or close it. A closed chat reopens when the customer writes
  again. The list shows who owns each chat and how long the customer has waited (amber, or red
  past the reply target). Filters: Mine, Unassigned, Waiting, Overdue, Closed.
- **Auto-assignment** (Inbox → Team inbox, owners/admins, off by default): each new chat goes to
  the available teammate who got a chat longest ago (round-robin). The next message goes back to
  the same owner while they are available. People set themselves "Away" in the chat list
  (`inbox_agents`); an opt-out keyword alone assigns nobody.
- **Internal notes** (`conversation_notes`): the composer's "Internal note" tab, also when the
  24-hour window is closed. Only the team sees them; the author or an owner/admin can delete one.
- **Saved replies** (`saved_replies`): `/shortcut` in the message box, or the button next to it.
  `{{first_name}}` is filled in; uses are counted.
- **Report** (Analytics → Team inbox): waiting, overdue and unassigned now; per teammate open
  chats, replies, chats answered, closed, typical (median) first reply and share within the target
  (default 15 minutes). AI and journey replies are not counted.

## Shopify app notes

- **Set-up** (once per server): create an app in the Shopify Partner Dashboard, then set
  `SHOPIFY_API_KEY` (client id) and `SHOPIFY_API_SECRET` (client secret) for web, ingress and the
  worker. In the app settings use App URL `https://<web>/shopify` and redirect URL
  `https://<web>/api/shopify/callback`. `shopify/shopify.app.toml` holds the same values for the
  Shopify CLI: replace the placeholders, then `cd shopify && npx shopify app deploy` to push the
  config, the privacy webhooks and the web pixel extension. The `shopify/` folder is not part of the
  pnpm workspace.
- **Connect** (Store page, owner/admin): type the shop name → Shopify asks the merchant to approve →
  `/api/shopify/callback` checks Shopify's HMAC and our signed state cookie, swaps the code for an
  offline token (stored in the credential vault, `shopify` / `offline_access_token`), saves the
  store, subscribes the 15 webhook topics to `<INGRESS_PUBLIC_URL>/webhooks/shopify` and turns on
  the web pixel. Installs from the Shopify App Store or admin land on `/shopify`, where the merchant
  picks a workspace. A real store replaces the test store. One shop can be live in one workspace.
- **Import and check** (`shopify-store-sync`, minute sweep `shopify-stores-sweep`): products, then
  customers, then orders changed in the last 365 days, page by page through the Admin GraphQL API,
  saved after every page so a restart carries on. Then every 15 minutes it reads everything changed
  since the last pass (5-minute overlap) to catch missed webhooks. Records are converted to the
  webhook shape and go through `inbound_events` and the same normaliser as webhooks (keyed by id +
  updated time, so repeats are skipped). Imported records older than a day are applied quietly: no
  journeys or other automations start for old orders. The Store page shows progress and refreshes
  itself during the import; **Sync now** runs a check at the next sweep.
- **Write-back**: COD outcomes become order tags in Shopify (`nudgely-cod-confirmed`,
  `nudgely-cod-cancel-requested`, `nudgely-cod-unconfirmed`, `nudgely-address-change`), and a paid
  payment link marks the COD order paid (real payment providers only). Both can be turned off per
  workspace (`workspace_settings.shopify_order_tags`, `shopify_mark_paid`). Changes older than three
  days are not written back; an order Shopify refuses is logged in the audit log and skipped.
- **Access lost**: a 401/402/403 from Shopify marks the store "Needs attention" with a Reconnect
  button. **Disconnect** revokes the token; uninstalling in Shopify sends `app/uninstalled` as before.
- **Web pixel** (`shopify/extensions/nudgely-pixel`): sends product views, add-to-cart and checkout
  starts to `<ingress>/storefront/<workspace id>/events`, only for logged-in customers or visitors
  who came from one of our messages (the `ndg_ct` click token), and only with tracking consent.
- Not yet: an embedded admin app (App Bridge), Shopify Billing, GDPR data-request export to the
  merchant (requests are logged), multi-store workspaces.
- **Embedded app** (Shopify admin → Apps → Nudgely, `/shopify/app`): App Bridge loads from Shopify's CDN. Every page load checks Shopify's session token (`id_token`: HS256 with the client secret, our client id as audience, the shop, the expiry). The page shows the linked brand, whether the connection works, the last 30 days (messages sent, revenue from messages, COD orders confirmed) and the plan. Buttons open Nudgely in a new tab. A shop with no brand gets "Connect to a Nudgely brand": sign in, pick or create a brand, then the normal OAuth connect. Only this page may be framed, and only by `admin.shopify.com` and the shop. Set App URL `https://<web>/shopify/app` with Embedded on.
- **Shopify Billing** (Billing → Pay through Shopify; owner, store connected): monthly plans are charged on the brand's Shopify bill every 30 days at ₹2,499 / ₹5,999 / ₹14,999 (`appSubscriptionCreate`). The merchant approves on Shopify, then returns to `/settings/billing/shopify-return`. Only Shopify's API (`activeSubscriptions`) turns the plan on, also after the `app_subscriptions/update` webhook and every 10 minutes (`shopify-billing-sweep`). The subscription then shows billing channel Shopify; limits and meters are unchanged. Cancelling uses `appSubscriptionCancel`, and the plan works until the paid period ends. Charges are test-only outside production, or with `SHOPIFY_BILLING_TEST=1`. Shopify sends the invoice. Webhook topics are now 16.
- Owner: Partner Dashboard App URL `https://<web>/shopify/app`, Embedded on, `npx shopify app deploy`; `SHOPIFY_APP_HANDLE` if not `nudgely`; `SHOPIFY_BILLING_TEST=1` on staging. Open: INR acceptance for app charges and GST unverified; Razorpay period not credited on switch.

## Inbox notes

- **Inbox** (sidebar) is a shared WhatsApp-style inbox: chats on the left (search, filters for unread, opt-outs, button replies and typed messages), the conversation on the right with journeys and orders shown as notes between bubbles.
- Your team can reply in the chat while WhatsApp's 24-hour reply window is open (it opens each time the customer messages you). Replies are customer-care (service) messages: free up to 1,000 a month per number since Meta's 1 October 2026 change, then charged at the utility rate (Settings → Channels shows the count). They are queued as session messages and sent by the worker within about a minute. When the window has closed, or the customer opted out of order updates, the reply box is locked and says why.
- Replying needs the new `inbox.reply` permission: owners, admins, marketers and support have it; analysts can read but not reply. Each reply is written to the audit log.
- A contact's page shows the same chat under Activity (switch to Timeline for the plain list). Template previews show a phone with your brand name.
- Keyword replies, automatic replies and the reply simulator are at the bottom of the Inbox page.

## Guided setup (first-run wizard)

A new workspace opens at **`/w/<slug>/setup`** (also: Home → _Start guided setup_, or ⌘K → _Guided setup_). Six steps, each done on the page, with live status:

1. **Store:** connect Shopify (the install comes back to this step), or use a test store.
2. **WhatsApp number:** paste the Meta IDs and token, or use a test number. Shows Meta's quality rating, daily limit and last check.
3. **Consent notice:** the standard WhatsApp marketing notice with the brand name filled in, editable, published in one click.
4. **First journey:** COD confirmation, abandoned cart, order confirmation or the welcome series (the only one without a store). One click writes the templates, submits them to Meta, installs the journey and **arms** it (`journeys.auto_activate`).
5. **Meta approval:** each template's status, refreshed every 10 s. When Meta approves the last one (webhook or the template sync), the journey switches on by itself, writes `journey.activated` to the audit log and notifies owners, admins and marketers.
6. **First message:** waits for the first delivered message. With a test store it offers a test order. If nobody has agreed to order updates yet, it explains this and offers to count an order as agreement to order updates (publishes an order-updates notice and turns on Settings → Compliance → _derived consent_; still open with legal counsel, doc 07 §8.4).

Steps can be skipped and done in any order; progress is worked out from the data, so nothing extra is stored.

## Email (campaigns and journeys)

Brands send email from their own domain through Resend (one platform key; each brand verifies its domain).

- **Settings → Channels → Email:** add a domain (a subdomain like `mail.brand.in` is suggested; Gmail/Yahoo addresses are refused). The page lists the DKIM and SPF records Resend asks for, plus a DMARC record (`p=none` to start), each with copy buttons and a found/not-found mark. The worker checks pending domains every 15 minutes (active ones daily; _Check now_ any time). A domain is **ready** once DKIM and SPF are verified and a DMARC record exists; if a record later disappears it becomes _needs attention_ and owners/admins are notified. Sender name, address and reply-to are editable. The **footer** takes the business address and privacy link shown in every email. With `ENABLE_SANDBOX_CHANNEL=1`, a **test sender** delivers nothing and simulates receipts: addresses whose local part ends in `bounce`, `softbounce` or `complaint` produce those events.
- **Templates → Email:** a block editor (heading, text, button, image, line, space) with a live desktop/phone preview of exactly what is sent, placeholders such as `{{first_name}}`, `{{shop_name}}`, `{{order_name}}`, four starters (welcome, new launch, cart reminder, order confirmation) and a test send.
- **Campaigns:** choose _Email_ when creating one. Review counts people without an email address, without email marketing consent, and suppressed; the email gate runs again for every message at send time. Every button and linked image becomes a tracked short link with UTM tags. Marketing email carries a footer unsubscribe link and `List-Unsubscribe` / `List-Unsubscribe-Post` headers (one-click, RFC 8058), as Gmail and Yahoo require.
- **Journeys:** a `send_email` step (`config.email_template_id`) sends marketing or order email with the same gate (consent by the email's purpose, suppression, caps, quiet hours for marketing) and order details filled in.
- **Protection:** a new domain **warms up**: 500 marketing emails on the first day, doubling daily for two weeks; the rest of a campaign waits for the next day (India time). If more than 0.2% of the last 7 days' delivered emails were marked as spam (from 500 delivered), marketing email pauses.
- **Events:** `POST https://<link domain>/webhooks/email/resend` (Svix signature, `RESEND_WEBHOOK_SECRET`). Delivered, opened (shown as _Opened_, unreliable), clicked, failed; a hard bounce suppresses the address, three soft bounces in 30 days suppress it for 30 days, a spam complaint suppresses it and withdraws email marketing consent.
- **Unsubscribe:** `https://<link domain>/u/<token>` shows a page with one button (link scanners only fetch it, so they never unsubscribe anyone); a `POST` with `List-Unsubscribe=One-Click` from a mail app unsubscribes at once. It takes effect immediately for sending and is written as a consent withdrawal (`source = email_unsubscribe`) within a minute.

## Getting WhatsApp subscribers (links, QR codes, website button)

Settings → **Get subscribers** (also linked from Audience).

- **Links and QR codes:** each one is a `wa.me` link with a message ready to send, ending in a short reference such as `(ref: INSBIO)`. Download the QR code as PNG (1200 px) or SVG (print). Use them in the Instagram bio, ads, order inserts and packaging.
- **What happens when the customer sends it:** the reference tells Nudgely where the chat came from. A new number becomes a contact (named from their WhatsApp profile, source `whatsapp_entry_point`), and gets the link's tag. If the link **subscribes**, a WhatsApp marketing opt-in is recorded (`consent_events.source = optin_entry_point`). The customer's own message is kept as evidence, and a confirmation reply goes out.
- **Consent rules:** a subscribing link's message must say what people sign up for ("send me offers and updates"). The opt-in is only recorded if the message the customer actually sends still asks for it (they can edit it before sending), and never if it says "don't" or "stop". Nobody can be subscribed by someone else: the message comes from the customer's own WhatsApp.
- **Counts:** chats started, new contacts and subscribed, per link.
- **Codes never change** (they may be printed). Archiving a link stops it from tagging and subscribing, and switches off a website button that uses it.
- **Website chat button and pop-up:** a corner button that opens the chat, plus an optional pop-up ("Get offers on WhatsApp") shown once per visitor. Paste one line before `</body>` (Shopify: theme.liquid): `<script src="https://go.example.com/widget/<token>.js" async></script>`. The script has no dependencies, sets no cookies, collects nothing on the site, and lives in a shadow root so the site's CSS cannot clash with it. Changes show within about 5 minutes (cached). A switched-off or unknown button returns an empty script, so it never breaks the page. The pop-up needs a link that subscribes.
- Database: migration 046 (`entry_points`, `website_widgets`, `app.widget_config(token)`, which returns only public settings to the ingress role).
- Not built yet: custom short links (go.example.com/ig), designed QR posters with the brand logo, and Shopify app-embed installation of the button (today it is a pasted snippet).

## Photos, PDFs and voice notes in the inbox

- **Received:** when a customer sends a photo, video, voice note, sticker or document, the chat shows it (photos inline, voice notes and videos with a player, documents as a download card). The worker downloads each file right after the webhook (Meta's download links expire within minutes) and retries a failed download up to 5 times. Files over 16 MB are not kept; the chat says so (the customer's phone still has it).
- **Who can see files:** only workspace members who may see customer details (owner, admin, marketer, support). Analysts see "hidden". Files are served from `/w/<brand>/media/<id>` with a strict sandbox CSP; only images, audio and video open in the browser, everything else downloads.
- **Storage and privacy:** files are stored in Postgres under the brand's row-level security (migration 045). Bytes are cleared after 180 days by default (`messaging_policies.media_retention_days`); the chat keeps a "removed" note. Erasing a customer deletes their files. Every file counts towards database size and backups.
- **Test number:** the "Try it with the test number" box can attach a photo or PDF as if the customer sent it.
- **Sent:** the paperclip sends a JPG/PNG photo (up to 5 MB), an MP4/3GP video (up to 16 MB, H.264 video with AAC sound), a WebP sticker (512×512, up to 100 KB, or 500 KB if animated) or a PDF (up to 16 MB), with an optional caption (none on stickers), inside the 24-hour window. The sticker button offers five built-in stickers. Types, sizes, sticker dimensions and video codecs are checked from the file's bytes.
- Not built yet: sending voice notes from the inbox, and media in the AI assistant.

## Media and buttons in journeys

- **Reply with buttons:** a chat message with up to 3 buttons (20 characters each) or a list of up to 10 options (24 characters each), an optional heading, small print and (buttons only) a photo, video or PDF above it. Each answer gets its own path on the canvas, and typing an answer's words counts too. If nobody answers in time, the journey takes "No reply".
- **Send media:** a photo, video, PDF or sticker, with an optional caption.
- **Template headers:** a template with a photo, video or PDF header can send a different file per step.
- **Files** come from your files (upload them in the editor; they are kept until deleted and uploaded to WhatsApp once per number), from the product picture, or from an https address.
- **24-hour rule:** these are chat messages, so they only reach people who messaged you in the last 24 hours. Anyone else skips the step ("No recent reply") and buttons go down "No reply". The editor warns about steps people can reach without having just replied.
- Database: migration 083 (the two new step types).

## Chat menu and interactive messages

- **Settings → Chat menu**: a WhatsApp list the customer opens by sending one of your trigger words (default `hi`, `hello`, `hey`, `menu`, `help`, `hii`, `namaste`; the whole message must match, and STOP/START are never triggers). Up to 10 options, each with a title, small text and what happens when chosen:
  - **Track my order**: their latest order's status and tracking link from your store (or a "no order found" text).
  - **Returns**: your returns text.
  - **Talk to a person**: a short reply, the AI assistant pauses in that chat, the chat moves to "Needs a person" and owners, admins and support get a notification.
  - **Fixed reply**: any text you write (a link to bestsellers, store timings, ...).
- The page has a live preview of what the customer sees. The inbox has **Send menu** for an open chat. The test-number simulator understands menu choices when "tapped a button" is ticked.
- Order of handling for a customer message: STOP/START keywords, then the chat menu, then journeys waiting for a reply, then the AI assistant.
- Menu messages and answers are customer-care replies inside the 24-hour window (free up to 1,000 a month per number).
- Under the hood: `@nudgely/core` `interactive.ts` builds reply-button, list and link-button messages with WhatsApp's length limits; a queued service message with `rendered.interactive` is sent as an interactive message by the worker. Journeys and the AI assistant still send plain text; buttons there come later.

## A/B tests, repeating campaigns, follow-ups and uploaded lists

Open a draft campaign (Campaigns → a draft). Pick one of these; a campaign can repeat, run an A/B test **or** have follow-ups, one at a time.

- **A/B test (WhatsApp).** Under _Extras_ pick _A/B test two templates_, choose version B, how many people are in the test (10–50%, or everyone split evenly), what wins (more reads, more taps on the link, or more orders) and how long to wait (1–48 hours). The test group is a random share of the people who can be messaged, half A and half B. After the wait the worker picks the winner and sends it to everyone else in the segment; nobody gets both. On the campaign page you can see both versions' numbers and send either one to everyone else straight away. A tie goes to the better read rate, then to version A. Small tests can be won by chance.
- **Repeat on a schedule (WhatsApp and email).** Under _When_ pick _Repeat on a schedule_: every day, chosen weekdays or one day of the month (1–28), at a time in the store's time zone, until an optional end date. Each send goes to the segment as it is at that time, with the usual consent, opt-out, quiet-hour and message-limit checks. Tick _Send each person only once_ to send only to people this campaign has not reached yet (useful for "welcome to the VIP list"). The page shows the next send and every send so far; _Unschedule_ stops it.
- **Follow-up messages (WhatsApp).** Under _Extras_ pick _Follow-up messages_ and add up to three steps: how many days after the first message (1–30, increasing), which template, and who gets it (everyone who got it, or only those who did not read it, did not tap the link, or have not ordered since). When a step is due the worker makes it a campaign of its own (named "… · follow-up 1") with a snapshot list of those people, and sends it through the same checks.
- **Send to a CSV.** In the campaign editor click _upload a list (CSV)_ under the segment. The import page opens with a list name filled in from the file; after the import (with the usual consent declaration) the list is that campaign's audience and _Back to the campaign_ takes you back. On the normal import page you can also fill _Save as a list_ to keep the file's contacts as a list for later.

The minute campaign sweep in the worker also picks A/B winners and starts due follow-ups. Migration `060_campaign_plans.sql` adds the columns and two worker lookups (`app.campaigns_awaiting_ab_winner`, `app.due_drip_steps`).

## WhatsApp forms (Flows)

Templates → **Forms**. A form opens inside WhatsApp, so customers sign up, rate an order, ask for a callback, pick a product, request a return or update an address without leaving the chat.

- **Build.** Start from one of six ready-made forms or a blank one. Up to 5 pages and 8 questions a page: short and long answers, email, phone, number, date, dropdown, pick one, pick any and an opt-in tick box. The phone preview on the right shows the message and each page as WhatsApp draws it. Each answer can be saved to the contact (first or last name, email, birthday, a custom field), people who submit can get a tag, and an opt-in tick box records WhatsApp marketing consent (source `optin_form`, with the form id as evidence). Names and email only fill in blanks; an email another contact already owns is not moved.
- **Publish.** _Publish on WhatsApp_ creates the Flow on the number's WhatsApp Business account and publishes it. Meta keeps a published Flow fixed, so _Publish changes_ creates a new Flow and retires the old one; messages already sent keep opening the old version and their answers still arrive. Meta's validation problems are shown on the form page. Flow status webhooks (blocked, throttled) update the form; subscribe the app to the `flows` field.
- **Send.** In the inbox, the form button next to the message box sends a published form in an open chat (24-hour window). For campaigns and journeys, add an _Open a form_ button to a WhatsApp template.
- **Answers.** Each submission appears in the chat as a summary, fires the `inbound.form_submitted` webhook, and is listed under _Responses_ (with a CSV download for people who may export personal data) and on the contact page. An optional thank-you reply is sent automatically. Erasing a contact clears their answers.
- **Test number.** With the sandbox number, _Try it with the test number_ in the inbox lets you fill in the last form sent to the open chat as the customer would.

**Live forms** (B8.4). Tick _Fill in the name we already know_, or set a first-page dropdown to _List in-stock products from the number's WhatsApp catalog_, and the form becomes live: when it opens, WhatsApp asks `POST {INGRESS_PUBLIC_URL}/flows/<number id>` for the first page. Publishing makes an RSA key pair for the number once and uploads the public key to Meta; the private key is stored sealed (AES-256-GCM, bound to the number) in `wa_flow_keys`. Ingress checks Meta's signature (`META_APP_SECRET`), decrypts the request, and answers the health check, INIT (the customer's name when the form was sent from the inbox, and up to 200 in-stock catalog products) and error reports. Set `FLOW_KEYS_SECRET` (32 bytes, `openssl rand -base64 32`) to the same value on web and ingress, and an `https` `INGRESS_PUBLIC_URL`; changing the secret means publishing live forms again. Ingress reads only through `app.flow_endpoint_key` and `app.flow_endpoint_init`.

Migrations `061_forms.sql` (forms, retired Flows, responses) and `062_live_forms.sql` (keys, inbox form tokens, the two ingress functions).

## Pay inside WhatsApp (Settings → Payments)

Agents send an order card with a **Review and pay** button from any chat. The customer pays by UPI, card or netbanking without leaving WhatsApp, into the brand's own gateway (Meta Payments API, India). The code is in migration 063, `packages/core/src/wa-payments.ts` and `packages/db/src/wa-payments.ts`.

- **Setup (once per brand)**: in WhatsApp Manager → Payment configurations (India), link Razorpay, PayU, BillDesk or Zaakpay, or a UPI ID. Copy the configuration name into Settings → Payments and switch it on. You can also choose physical or digital goods, how long a request stays open (1 hour to 7 days), and whether "Payment received" shows on the order card on its own.
- **Requesting**: Inbox → open a chat → **Payments in WhatsApp**. Type the items or fill them in from one of the customer's orders, then add shipping, a discount and a note. Inside the 24-hour window it goes out as an `order_details` interactive message. After the window closes it uses the brand's approved **Review and Pay** template: a Utility template whose only button is "Review and Pay" (Templates → Library → "Review and pay (in WhatsApp)"). Campaigns and journeys cannot send that template, because they have no order to show.
- **Confirming**: a payment counts only when the lookup `GET /{phone-number-id}/payments/{configuration}/{reference}` says _captured_, with one successful transaction for exactly the amount asked. Payment webhooks (`statuses[].type = "payment"`) record failed attempts ("Wrong UPI PIN") and make the worker look at once. The `wa-payments-sweep` checks every minute: often at first, then less often, until the request expires. A different amount is flagged and never marked paid.
- **After payment**: the order card moves to _Processing_. Agents mark it partly shipped, shipped (with a tracking note), completed, or cancel it before payment; Meta's order-status rules apply. A paid order must be refunded at the gateway. Each paid request raises `whatsapp_payment.paid` for outbound webhooks. Settings → Payments lists the requests with money collected in 30 days and what is still waiting.
- **Test number**: "Simulate: customer pays / payment fails" stands in for Meta, so the whole flow can be tried without a gateway.
- **Before go-live** [EXT-VERIFY]: check field names against a live account, in particular the import fields for items not in a catalog, and `partially_shipped` vs `partially-shipped`. The payment configuration must be approved in WhatsApp Manager.

## Visual journey editor (Journeys → a journey → Edit on canvas)

Every journey can be seen and changed on a canvas built with React Flow (`@xyflow/react`). The model is in `packages/core/src/journey-editor.ts`, storage and publishing in `packages/db/src/journey-editor.ts` (migration 065), and the screen in `apps/web/src/components/journey-canvas.tsx` and `journey-inspector.tsx`.

- **Build your own** (Journeys page): give a name, choose what starts the journey, and the canvas opens with a Start and a Finish step. Ready-made playbooks open on the same canvas.
- **Steps**: Send WhatsApp (a template, or a chat reply inside 24 hours), Send email, Wait, Wait for reply (answers by button or typed words, plus "No reply"), Check (yes / no on contact or order details), Update contact (tags, details), Tag order, Finish. Connect steps by dragging from the dots on the right of a step; select a path or step and press Delete to remove it. "Tidy up" lays the steps out left to right. Steps a playbook added that the palette does not offer (such as the payment link) keep their settings and can be moved, renamed and reconnected.
- **Checks on the canvas**: missing paths, steps that can never be reached, loops and empty settings show as a red step and in the "to fix" list, live as you edit. Missing or unapproved templates and a missing WhatsApp number are listed too: they do not stop a journey that is off from being published, but they stop it from being turned on.
- **Drafts and versions**: changes save on their own as a draft; nothing changes for customers until you press Publish, which makes the next version (with an optional "what changed" note). A journey that is on goes live with the new version at once, so it must be ready to send. People already in the journey finish on the version they started on. Older versions can be opened read-only and brought back as a draft. Moving boxes never makes a new version. If a teammate publishes while you are editing, your save is refused with a message to reload.
- **Live counts**: each step shows how many people are waiting there now, how many passed or were sent the message, and failures.
- **Phones** show the canvas to look at; editing needs a computer (doc 03 F-10).

## Instagram (sidebar → Instagram)

Instagram DMs come into the same inbox as WhatsApp, and a comment with a keyword on a post or reel gets an automatic DM. Parsing and rules are in `packages/core/src/instagram.ts`, the Instagram API calls in `packages/adapters/src/meta-instagram.ts`, storage in `packages/db/src/instagram.ts` (migration 066), the webhook at `apps/ingress/src/app/webhooks/instagram/route.ts` and the worker tasks in `packages/jobs/src/tasks/instagram.ts`.

- **Connect**: paste an Instagram user access token for a business or creator account (Instagram API with Instagram login). We check it with `GET /me`, keep it encrypted, and subscribe the account to messages and comments. The Meta app needs `instagram_business_basic`, `instagram_business_manage_messages` and `instagram_business_manage_comments`. Webhook: `https://<ingress>/webhooks/instagram`, verify token `META_IG_WEBHOOK_VERIFY_TOKEN` (falls back to `META_WEBHOOK_VERIFY_TOKEN`), signed with `META_IG_APP_SECRET` (falls back to `META_APP_SECRET`; `META_IG_APP_SECRET_PREVIOUS` during a rotation).
- **Inbox**: Instagram chats have an Instagram badge and their own filter. Replies are text only (up to 1,000 characters). Instagram allows replies for 24 hours after the customer writes; after that a person on the team can still reply for up to 7 days (sent with the `HUMAN_AGENT` tag). Products, forms, payments, media, the chat menu and the AI assistant stay WhatsApp-only for now.
- **Comment-to-DM rules**: match one of a few keywords (whole words, any case; emoji work too) or every comment, on all posts or only some. The DM can have a link button. Instagram allows one private reply per comment within 7 days, so each comment gets at most one DM, and one person gets a rule's DM at most once a day. Optional public replies under the comment take turns from a list. Replies to comments (threads) are skipped.
- **Test account**: with `ENABLE_SANDBOX_CHANNEL=1`, "Add a test account" makes a pretend account, and "Play the customer" posts a comment or sends a DM as a made-up customer, so the whole flow can be tried without Meta.

## SMS with DLT (Settings → Channels → SMS, Templates → SMS)

SMS reaches customers who are not on WhatsApp, and is the backup when a WhatsApp message cannot be delivered. India requires DLT registration, so every SMS uses a header and a template registered on a DLT portal. Rules and text helpers are in `packages/core/src/sms.ts`, the MSG91 adapter in `packages/adapters/src/msg91-sms.ts`, storage and sending in `packages/db/src/sms.ts` (migration 067), the delivery-report webhook at `apps/ingress/src/app/webhooks/sms/[provider]/[key]/route.ts` and the worker tasks in `packages/jobs/src/tasks/sms.ts`.

- **Connect**: paste the MSG91 auth key (checked with a balance call, then stored encrypted), the DLT Principal Entity ID, a 6-letter header for order updates and, for promotions, a 6-digit promotional header. Set the delivery report URL shown on the card in MSG91. MSG91 does not sign webhooks, so each sender has its own long random key in that URL; an unknown key gets the same answer and is parked. `MSG91_BASE_URL` overrides the API host.
- **Templates**: write the text with fields (first name, brand, order number, order total, tracking / checkout / payment links). The page shows the exact text to register on DLT (`{#var#}` for fields, `{#url#}` for links), how it reads with sample values, and how many SMS parts it takes (160 characters, or 70 with Hindi or emoji). Promotions must say how to opt out. Nothing is sent until the DLT template id is filled in; "Send test" checks the header, id and text together and marks the template as tested. Editing the text clears that mark.
- **Journeys**: a **Send SMS** step, and on every WhatsApp step **If WhatsApp fails, send SMS**. The backup goes once: when WhatsApp cannot be tried (no WhatsApp consent, not on WhatsApp, template not approved, number paused) or when the message fails later.
- **Who gets SMS**: Indian mobiles only. Order updates go to people with an order or transactional consent who have not opted out of SMS. Promotions need SMS marketing consent (Shopify's "SMS marketing" checkbox counts) and wait for 10 am–9 pm India time. A DND delivery report blocks promotions to that number for 30 days; order updates still go.
- **Test sender**: with `ENABLE_SANDBOX_CHANNEL=1`, "Add test SMS sender" sends nothing and reports delivery at once (numbers ending 1111 act as DND, 0000 as invalid).
- **RCS cards**: see the next section. A template with an RCS card goes to RCS phones as a card first; the SMS goes only when the card cannot be delivered.

## RCS cards (Settings → Channels → RCS, Templates → SMS → RCS card)

RCS shows an SMS as a branded card (verified name and logo, a picture, up to 4 buttons) in the phone's own messages app. It runs on Google's RCS Business Messaging (RBM) API, which Jio, Airtel and Vi build on; the brand gets a verified, launched agent through an RCS partner. Card rules and the RBM message format are in `packages/core/src/rcs.ts`, the RBM adapter in `packages/adapters/src/google-rbm.ts`, storage and sending in `packages/db/src/rcs.ts` (migration 068), the webhook at `apps/ingress/src/app/webhooks/rcs/[provider]/[key]/route.ts`, and the worker steps in `packages/jobs/src/tasks/sms.ts`.

- **Connect**: the agent id (`…@rbm.goog`), the agent's service-account key file and the webhook client token. We get a Google token with the key file before saving it (stored encrypted). Set the webhook URL shown on the card on the agent. `RBM_BASE_URL` sets the regional API host.
- **Card on an SMS template**: title, text (same fields as the SMS), an optional picture link, up to 4 buttons ("Open link" with a link or a link field such as `{{tracking_url}}`, or "Reply"), and how long to wait for the card (1–60 minutes, default 5). The page shows the card with sample values as you type. "Send test card" sends one with sample values; no SMS follows a test card.
- **How a send works**: anything that sends the template (a journey's Send SMS step, the SMS backup of a WhatsApp step) checks the SMS rules first (consent, DND, 10 am–9 pm for promotions: TRAI treats RCS like SMS). If the brand has an agent and the template has a card, the worker checks the phone can show cards (RBM capability check; 404 = no RCS) and sends it with an expiry. No RCS, a send error, or no delivery within the wait (the card is revoked first, and Google's `TTL_EXPIRATION_REVOKED` does the same) → the template's SMS goes. Customers never get both.
- **Webhook**: Google's verification request is answered with its secret. Events are stored with their `X-Goog-Signature`, and the worker checks it (HMAC-SHA512 with the client token, which only the worker can decrypt) before using them. DELIVERED / READ update the card, button taps and replies count as clicks, and a STOP reply withdraws SMS marketing consent. RCS replies do not appear in the inbox yet.
- **Test agent**: with `ENABLE_SANDBOX_CHANNEL=1`, "Add test RCS agent" sends nothing: numbers ending 2222 have no RCS, 3333 never open the card (so the SMS follows after the wait), and the rest get it at once.
- Not yet confirmed against a live agent [EXT-VERIFY]: the event field names (`eventType`, `senderPhoneNumber`, `suggestionResponse.postbackData`) and that revoking a delivered card answers 404.

## Agencies and partners (`/agency`, Settings → Agency, console → Agencies)

An agency gets its own login area for all its client brands. Rules (tiers, shares, access levels, codes) are in `packages/core/src/partners.ts`; storage and checks in migration 069 and `packages/db/src/partners.ts`; the screens in `apps/web/src/app/(agency)/agency`, `apps/web/src/app/(dashboard)/w/[slug]/settings/agency` and `apps/web/src/app/(admin)/admin/partners`.

- **Start:** from the workspaces page, "Run an agency? Start an agency account" (`/new-agency`). The agency picks a partner code (4–20 letters or numbers). One agency per person; the owner adds teammates by email.
- **Linking brands:** three ways. The agency sets up a brand itself (it owns it, full access). A brand signs up from the invite link `/join/<CODE>` (linked with no access until the brand chooses). A brand already on Nudgely enters the code in Settings → Agency.
- **Access:** the brand chooses No access, Reports only, Run campaigns or Full admin, and can change it or remove the agency at any time. Agency people open the brand from their dashboard and join as agency seats with that role. Agency seats never count against the brand's plan seats, are marked "Agency" on the Team page, and cannot change their own access. Removing the agency, or removing a person from the agency, takes their seats away.
- **Commission (proposal, not signed-off terms):** 15% of each paid plan invoice before GST (Silver 20% from 5 paying brands, Gold 25% from 15) for the first 12 months after the brand first linked. Top-ups and WhatsApp charges do not count; unlinking and relinking does not restart the 12 months. The worker adds commission nightly (`partner-commissions-sweep`, 03:20 IST); the console page also refreshes it when opened. Nudgely staff can set a custom share (0–50%) or pause an agency, and record a bank payout with its reference; the agency sees each invoice, its share and the payout under Earnings. Money moves outside the app.
- **White label:** the agency owner can switch on "Show my agency to client brands": client brands see the agency name and colour at the top of their sidebar, with "Powered by Nudgely".
- **Not built yet:** the agency's own markup on the brand's price (the agency billing the brand itself), a custom domain or logo upload for white label, agency-level reports across brands, and automatic payouts.

## Customer predictions (Audience → Predictions)

Every night (03:15 India time, after RFM) and on demand, Nudgely predicts for each customer with an order: how likely they are to still be a customer, their churn risk, how many orders they will place, their value over the next 12 months and the date of their next order. Maths in `packages/core/src/predictions.ts`; the run in migration 073 and `packages/db/src/predictions.ts`; the worker task in `packages/jobs/src/tasks/predictions.ts`.

- **Model:** BG/NBD (buying rhythm and drop-off) with Gamma-Gamma (order value), fitted per store. Stores with too few customers or repeat customers (`PREDICTION_MIN`) get a simple estimate from the customer's own gap between orders, or the store's for one-time buyers; the page says which was used.
- **Churn risk:** low, medium or high from the chance the customer is still active (`CHURN_THRESHOLDS`).
- **Accuracy check:** each run hides the last 90 days, predicts them and compares with what happened (orders predicted vs actual, how many orders the top 10% made, rank correlation). The page shows it in plain words.
- **Where it shows:** the Predictions page (totals, risk bands, accuracy, valuable customers at risk, customers due to order soon, most valuable next year), a Predictions card on each contact, and three segment fields: churn risk, predicted value and "next order predicted in the next N days". Segments using them refresh after each run.
- **Next order date:** last order + their usual gap. It stays put until they order again, so a past date shows as "overdue"; more than a whole cycle late means lapsed, and the date is dropped. Segments and the "due soon" list count overdue customers as due.
- **Journeys:** "Win back customers at churn risk" starts when a customer moves from low/medium into high risk. It does not start on the first run (which would flag the backlog at once), on a run where the model changed (simple ↔ full), or within 14 days of their last order, and messages each customer at most once every 90 days. "Reorder reminder on the predicted date" starts when the predicted date arrives (within the last 7 days, not for high-risk customers) with the last product bought, once per buying cycle: not again until they order. Both stop when the customer orders.
- **If order values won't fit** (e.g. one price point), the full model still predicts orders and churn, and order value uses the customer's average pulled toward the store's.
- **Privacy:** only aggregates are kept per run; per-customer values are cleared on erasure.

## COD address check and RTO risk (COD → Risk, Settings → COD risk)

Every new cash-on-delivery order from Shopify gets an address check and an RTO risk score from 0 to 100. The score uses only signals from **your own store's history**; it is rule-based and every point is explained. It is a guide, not a guarantee. Rules in `packages/core/src/cod-risk.ts`; storing, outcomes and the report in migration 074 and `packages/db/src/cod-risk.ts`; the hook in Shopify order sync (`packages/db/src/shopify-sync.ts`).

- **Address check:** missing or dummy address, not in India, missing or invalid pincode, pincode that does not match the state (pincode prefix table), too short, no house or flat number, repeated text, missing city or phone. Result: good, needs a check, or poor. Only the pincode, city and state are kept on the order (not the address lines). Orders with no shipping address (store pickup) are skipped.
- **Score signals:** the address check; this customer's earlier COD returns, cancellations, delivered and prepaid orders; first order in the store; more orders from the same phone in the last 24 hours; an order much bigger than your usual COD order (90-day median, needs 20 orders); pincodes where parcels often come back (needs 8 known outcomes and twice your store rate); late-night orders; missing phone or email. Bands: low, medium from 30, high from 60 (Settings → COD risk). The full point table is on COD → Risk.
- **Outcomes:** an order counts as returned when Shiprocket reports RTO (kept on the order in `returned_at`, so later Shopify updates cannot erase it) or it carries one of your RTO tags (default `RTO`) in Shopify, and as delivered when a shipment is delivered. Shopify's own fulfilment "failure" is not used: it also means a bad tracking number. COD → Risk compares bands and address quality with what happened, lists pincodes where parcels come back and the commonest address problems. Store-wide numbers (RTO rate, usual COD order value) are cached for an hour per brand.
- **Where it shows:** a risk badge, reasons and address problems on each order in the COD queue, with a risk filter; the order events (`order.cod_created` carries `rto_risk`, `address_quality`), so journeys can filter on `order.rto_risk`.
- **Journeys:** "COD: ask for a complete address" (WhatsApp, the `order.address_ask` binding says what is missing) and "High-risk COD: offer to pay online" (the COD-to-prepaid flow, only for high-risk orders).
- **Shopify:** high-risk orders get the tag `nudgely-high-rto-risk` (turn off in Settings → COD risk), so your warehouse or courier app can hold them.
- **Limits:** scored once, when the order is created; a later address fix in Shopify updates the address check but not the score. Backfilled history only gets the address check. Stores connected before this release have no pincodes on old orders, so pincode signals start with new orders. Small stores see few pincode or median signals until they have enough orders. Turn the whole feature off in Settings → COD risk (this also stops the Shopify risk tag).
- **Privacy:** pincode, city, state and the score reasons are cleared on erasure; order events do not carry the pincode.

## WhatsApp calling (Inbox → Calls, Settings → Channels → WhatsApp calling)

Customers can call the brand's WhatsApp number and an agent answers in the browser; agents can call customers who allowed it. Audio goes straight between the browser and Meta (WebRTC); Nudgely keeps the calls, relays the call setup (SDP), sends the settings to Meta and turns Meta's `calls` webhooks into call records. Rules in `packages/core/src/calling.ts`; Meta calls in `packages/adapters/src/meta-whatsapp.ts`; storage and flows in migration 075 and `packages/db/src/calls.ts`; screens in `apps/web/src/components/call-bar.tsx`, `call-controls.tsx`, `calling-settings.tsx`.

- **Turn on:** Settings → Channels → WhatsApp calling: on/off, call button on your WhatsApp profile (India only or everywhere), calling hours and holidays, and "customers who call can be called back for 7 days". In Meta, subscribe the app's webhook to the `calls` field.
- **Incoming calls:** a call bar rings on every inbox page (it checks every 2 s) for everyone with inbox access, with a phone notification for those who turned them on. The first agent to answer gets the call; others see "Someone else answered". Mute, hang up and open the chat from the bar. A call nobody answers in about a minute, or that the team declines, is a missed call.
- **Calling a customer:** the customer must allow it. In the chat, **Ask to call** (within 24 hours of their last message; Meta allows 1 request a day and 2 a week) sends a WhatsApp message with an Allow button; permission lasts 7 days, or always if they choose. Then **Call** rings their WhatsApp.
- **Missed calls:** playbook "Missed call: message them back" (Journeys → Playbooks) sends a WhatsApp template right away, at most once a day per customer.
- **History and cost:** each chat shows its calls; Inbox → Calls lists every call with filters and totals. Incoming calls are free. Outgoing calls show an estimate at Meta's India rate card (₹0.3885 a minute in 6-second steps for the first 50,000 minutes a month, before GST); your Meta invoice is final, and the wallet is not charged.
- **Try it without Meta:** with a test number, Settings → Channels → WhatsApp calling → Test phone acts as the customer's phone in another tab (real audio between the two tabs).
- **Limits:** not available on numbers that also use the WhatsApp Business app (coexistence), and Meta needs a messaging limit of at least 2,000 customers a day. No call recording or transfer in this release. Behind strict office networks, set `CALL_TURN_URL`, `CALL_TURN_USERNAME` and `CALL_TURN_CREDENTIAL` for a TURN server. Phone notifications for calls can arrive up to a minute late when no inbox tab is open. Browsers may block the ring sound until you have clicked on the page; the bar and tab title still show the call.

## AI marketing agent (Campaigns → Plan with AI)

Describe a goal in plain words ("Diwali sale, 20% off for repeat buyers", "win back people who stopped ordering", "cart recovery with a 10% code") and the agent drafts a **campaign** or a **journey** from your brand's own numbers. Rules and checks in `packages/core/src/marketing-plan.ts`; the Claude planner and the demo planner in `packages/adapters/src/anthropic-planner.ts` and `demo-planner.ts`; storage, checks and apply in migration 076 and `packages/db/src/ai-plans.ts`; the page in `apps/web/src/app/(dashboard)/w/[slug]/campaigns/ai`.

- **What it reads:** totals only (shown to the AI as data, not instructions): contacts and opt-ins, RFM groups, churn risk, upcoming reorders, top cities, cash-on-delivery share, usual order value, active products, your recent campaigns' read, click and order numbers, your template names, live journeys and quiet hours. No customer names, phones or emails are sent to the AI.
- **What it drafts:** for a campaign, the audience (segment rules), one WhatsApp template (two for an A/B test) and a send time with reasons; for a journey, the trigger, waits and messages, and whether it stops when the customer orders. Plus a few tips.
- **Checks:** every draft is checked: audience rules must be valid and reach at least one opted-in customer, templates must pass the same checks as the template editor, the send time must be in the future, outside quiet hours and within 90 days, and journeys must use a known trigger, and button links must be ones you gave (or your store's own). When something is wrong, the agent gets one chance to fix it; anything left is shown in amber and Apply is refused until a change fixes it.
- **Changes:** ask for changes in plain words ("shorter", "in Hinglish", "only Mumbai", "send Friday evening"); the agent sees the whole conversation.
- **Apply:** creates ordinary drafts: a dynamic segment, WhatsApp templates as drafts (not submitted to Meta), and a campaign draft (not scheduled) or a journey that is switched off. **Nothing is sent, submitted or switched on** until someone on the team reviews it and does so. The send time is checked again at Apply (a plan applied after its date must get a new time). Applying twice is refused; names that are taken get a number added; if creating the drafts fails half-way, pressing Apply again finishes them.
- **Cost and limits:** 40 AI drafts per brand per day (first drafts, automatic fixes and changes all count). The campaign card shows an estimated Meta cost for the audience. Needs `ANTHROPIC_API_KEY` (optional `AI_PLANNER_MODEL`); without a key a simple built-in demo planner drafts from keywords so the flow can be tried.

## Phone app (apps/mobile, Settings → Phone app)

A native app for iPhone and Android (Expo / React Native) with the team inbox: chats by Mine /
Unassigned / Waiting / All / Closed, WhatsApp-style chat with replies, saved replies, assign,
close, notes, a Home summary for today, the "taking chats" switch and notifications.

- **Linking a phone:** Settings → Phone app shows a QR code and an 8-character code, valid
  5 minutes and once. The phone scans it (or types the server address and code) and gets its own
  sign-in token. The user already passed the password and two-step check on the web, so the app
  needs no password. Only hashes of codes and tokens are stored (same pepper as API keys).
- **Staying signed in:** a phone stays linked while used at least every 30 days, for at most
  90 days, and at most 10 phones per person. "Sign out this phone" on the same page, or in the
  app, ends it at once and removes its notifications. Resetting or changing the password and
  "sign out everywhere" sign out every phone too. Wrong codes are limited to 10 per address per
  10 minutes and 300 per minute in all (kept in the database). The address is `X-Real-IP` (set
  by our nginx), else the last `X-Forwarded-For` entry; behind another proxy set
  `CLIENT_IP_HEADER` (for example `cf-connecting-ip`; `MOBILE_CLIENT_IP_HEADER` still works).
- **Linking safely:** after scanning, the app shows the server it is about to link to and warns
  when it is not the one used before. If someone else signs in on the same phone, the earlier
  person's notifications stop.
- **What it can do:** exactly what the person's role allows on the web, brand by brand (the app
  switches between the person's brands). Replying needs a verified email, as on the web.
- **Notifications:** the app registers an Expo push token per brand; the same rules as browser
  notifications decide who is told (Settings → Notifications preferences apply). Tapping opens the
  chat. Turn on Expo's push security and set `EXPO_ACCESS_TOKEN` on the worker and web server
  in production. Apps that Expo reports as uninstalled when sending are removed; Expo's later
  delivery receipts are not read yet, so a few dead tokens may stay until they fail 5 times.
- **API:** `/api/mobile/*` on the web server (routes listed in `packages/core/src/mobile.ts`).
  For the browser preview of the app in development, list its origin in `MOBILE_DEV_ORIGINS`.
  `MOBILE_SERVER_URL` sets the address put in the QR code (default `BETTER_AUTH_URL`; set one of
  them in production, as the request's host is only a last resort).
- **Building:** see `apps/mobile/README.md` (Expo Go for testing, EAS Build for store apps).
  Publishing to Play Store and App Store needs the brand's developer accounts and an EAS project.

## Agency pricing (markup)

- In the agency dashboard → **Pricing**, the agency owner sets a default for all its brands and can give any brand its own price: a percentage on Nudgely's plan price (0–300%), a percentage on WhatsApp message charges (0–300%), and a fixed fee per brand per month (₹0–50,000; twelve months on a yearly plan). A preview shows what each brand pays, e.g. "Pays ₹4,123.75 for Starter (monthly), ₹1.04 per marketing message". Amounts are before GST.
- Brands only ever see final prices: billing page, plan quotes, Shopify Billing and campaign cost estimates. They never see Nudgely's price or the markup, and cannot read markup data.
- A brand pays Nudgely the marked-up plan price as usual and gets Nudgely's GST invoice for what it paid. Nudgely records the agency's part of each payment; it shows on the agency's **Earnings** page per brand per month as waiting or paid. Staff see each agency's prices, what was collected and what is owed on the console Agencies page, and mark it paid with the bank reference after paying. No automatic payouts.
- Meta bills WhatsApp message fees to the brand directly, so the message markup only changes the estimates the brand sees; Earnings shows an estimate for the agency to bill the brand itself.
- Partner commission is worked out on Nudgely's own price, not the markup. (Fixed along the way: plan invoices now count towards commission.) Every price change is logged. Migration 085.
- Open: GST treatment of resold plans needs a CA; brands can still compare with the public pricing page.

## Short links and QR posters

- **Where:** Settings → Get subscribers → Short links and QR posters (also listed in Settings).
- **Short links:** make your own short link on the link domain, like go.nudgely.app/diwali. It can open a web page (https only), a WhatsApp chat with one of your connected numbers with a message ready to send, or one of your opt-in links (so opt-ins and tags still work). Choose your own ending (3–40 lowercase letters, digits and hyphens) or leave it empty for a random one. Words like pay, api, admin, login, support and whatsapp are reserved. The ending can't be changed later, because it may already be printed.
- **UTM tracking:** add utm_source, utm_medium, utm_campaign, utm_term and utm_content and they are added to the web address for you; UTMs already in the address are kept.
- **Expiry, pause, edit, delete:** a link can stop working after a date you pick (at most 5 years away). Pause, resume, or change its name, destination, UTMs or expiry. Deleting stops it at once, and its ending is never given to another brand, so a printed poster can't open someone else's page.
- **Clicks:** total, unique visitors (once per visitor per day), clicks per day for 30 days and clicks by source. Link previews, scanners and bots are recorded but not counted. No IP address or browser details are stored, only a daily code that can't be traced back to a person.
- **Safety:** a short link only ever opens the address saved with it; nothing in the visited URL can change where it goes, it can't point at another short link, and WhatsApp links only open your own numbers.
- **QR posters:** for any short link, download a printable A4 poster, A5 flyer, A6 table card or 80 mm sticker with your headline, a short line ("Scan to chat with us on WhatsApp"), brand colour, the QR code with your logo in the middle and the short address under it. Print-ready PDF (vector QR), PNG, or the QR code alone as PNG or SVG. Scans open the link with ?src=poster (or your own label such as counter or packaging), so they show as their own line in the stats.
- **Poster look:** brand colour, default headline and text, and a logo (PNG, JPG or WebP up to 5 MB, type checked from the file, saved as a small PNG). Poster text is English letters and common punctuation for now.
- **Who:** owners, admins and marketers create and change links and the poster look; analysts and others can view. Changes are in the audit log.
- **Setup:** set `LINK_VISITOR_SECRET` (16+ random characters) on ingress so unique-visitor counts match across servers. Migration 086.
- **Not built yet:** short links on your own domain (go.yourbrand.com), posters in Hindi or other Indian languages.

## Exporting a segment

- Open a segment and use **Export** to download its members as a CSV. Choose the columns: name, mobile (+91 format), email, city, tags, consent per channel and purpose (marketing, order updates), orders, total spent, first and last order date, RFM group, churn risk, birthday and more.
- Owners and admins get full mobile numbers and emails. Marketers, analysts and developers get the same file with numbers and emails masked, as on screen. Support cannot export.
- Up to 5,000 people download straight away; bigger lists are prepared in the background and appear under **Exports** on the segment page. Only the person who asked can download it, for 24 hours; the file is deleted after 7 days. Every export and download is in the audit log with the row count (never the data). Limits: 10 exports per person per hour, 50 per workspace per day. Cells a spreadsheet would run as a formula are made safe. Migration 087.

## Moving from another WhatsApp provider

**Audience → Move in** is a checklist for brands coming from WATI, Interakt, AiSensy, Gallabox, Gupshup or the WhatsApp Business app.

- **Contacts:** upload the old provider's contact CSV. Nudgely recognises the usual columns (name, phone, country code, email, tags, opted in, created date), shows its guess and lets you change it; other columns can be kept as contact details. Matched by mobile number (no duplicates); skipped rows are in a downloadable report. Big files run in the background with progress.
- **Consent:** imported contacts get marketing consent only if you tick "we asked these customers and they agreed" and say how, when, what they were told and where the proof is. Even then only rows marked yes in an opted-in column get consent; rows marked no are saved as opted out. Everyone else arrives without marketing consent (order updates yes, offers no). Nudgely never invents consent.
- **Approved templates:** once the number is connected, **Import approved templates** brings in approved templates you don't have yet, with no new review. Templates with an image, video or document header must be re-created.
- **Moving the number:** Nudgely explains the steps and links to Meta's guide; Meta and the old provider do the move.
- **Old chats:** in the WhatsApp app, open a chat → More → Export chat, and upload the .txt or .zip (up to 20 at a time). Choose which name is the business and enter the customer's number. Messages appear on the customer's page under "Imported chat history": history only, never sent, not billed, not in reports; re-importing adds nothing. Group chats are not imported. Numbers that keep the WhatsApp Business app bring up to 6 months of chats automatically.
- Not verified: the providers' exact column names (mapping is always editable). Not built: the API export endpoint.

## Release notes and "What's new"

- Nudgely staff write release notes in Console → Release notes: title, date, category (New, Improved, Fixed, Action needed), short summary, optional details with simple formatting (headings, lists, bold, links; rendered safely) and an optional docs link. A note goes to all brands or only brands on chosen plans; notes for all brands can also appear on the public changelog at `/changelog` (only if ticked).
- Owners and developers write and publish; sales and support can read. Draft → preview → publish now or at a set time (India time). Published notes can still be edited (every version is kept) or taken down. Every action is in the console audit log.
- Brands see published notes on a "What's new" page, newest first, with an unread count in the sidebar; opening the page marks them read. "Action needed" notes also show a banner at the top of the dashboard until that person clicks "Got it".
- On publish, staff choose how to tell brands: in-app only (default), plus an email to owners and admins (one per note per person, never twice, opted-out people skipped, unsubscribe link in every email), plus a push to owners and admins who turned on notifications. The worker sends these in the background, paced for the email provider. The console shows sent, waiting, skipped, failed and read counts.
- The worker needs `RESEND_API_KEY`, `MAIL_FROM` and `APP_BASE_URL` (or `BETTER_AUTH_URL`) for the emails, and VAPID keys for push. Migration 088.
- Not built yet: audience by feature or channel; the What's new link on the phone layout (phones reach it through the banner, email or push).

## Platform upkeep (Meta and Shopify, 2027 deadlines)

- **API versions:** Meta Graph API v27.0 and Shopify Admin API 2026-10 by default, each set in one place. Override with `META_GRAPH_VERSION` / `SHOPIFY_API_VERSION`. Meta v23.0 stops on 8 Oct 2027; Shopify 2026-10 works until 16 Oct 2027, so move to the next version before then.
- **Marketing goes through the Marketing Messages API only** (no Cloud API fallback). A template Meta says isn't marketing goes out as a normal message. "Use the plain Cloud API instead" is still allowed for numbers added before 13 Apr 2027, refused for newer numbers, and ignored for everyone from 13 Oct 2027. Settings → Channels warns when a number isn't ready for the Marketing Messages API.
- **New WhatsApp failure reasons:** 131063 (marketing switched off on the Cloud API), 131065 (max price not offered in that country), 131066 (held back for template quality or price; replaces 131049 for that case from March 2027). 131049 stays as the per-person marketing limit.
- **Messaging limits are per business portfolio:** all numbers in a portfolio share Meta's daily limit. Nudgely reads the new field (falls back to the old one) and shows it in Settings → Channels.
- **Landing page views:** Meta's `landing_page_view` events are accepted safely but not stored yet; click data comes from Nudgely's short links.

## Shopify App Pricing

- `SHOPIFY_PRICING_MODE=billing_api` (default) keeps the old behaviour: Nudgely creates the Shopify charge.
- With `managed`, plans and prices are set in the Partner Dashboard (Shopify App Pricing). "Pay through Shopify" opens Shopify's plan page; Nudgely picks up the plan from the `app_subscriptions/update` webhook and Shopify's API (on "Check my Shopify plan", when the app opens in Shopify admin, and every 10 minutes in the worker). Map Shopify plan names with `SHOPIFY_PLAN_MAP`, e.g. `Starter=starter,Growth=growth,Scale=scale`; set `SHOPIFY_APP_HANDLE` if the handle isn't `nudgely`. Plan changes and cancelling then happen on Shopify's page.
- Partner Dashboard steps: App distribution → your app → Shopify App Store listing → Pricing content → Manage → Settings → Shopify App Pricing, monthly; create plans (USD, up to 8), trial length, a $0 private test plan for review, and the welcome link to the app home.

## Smart retries

- **Resend after WhatsApp's marketing limit (131049):** WhatsApp caps how many marketing messages one person gets from all brands and holds back the rest. Nudgely can send each held-back campaign message once more, 24, 48 or 72 hours later (default 48; Settings → Sending rules, changeable per campaign). It only goes if the customer still allows marketing, the campaign wasn't cancelled, the offer hasn't ended (template validity, the offer countdown, or the campaign's "Offer ends" time) and it's inside sending hours. Never resent twice. Results show "Resent after Meta's limit: N, delivered M". Messages Meta held back for template quality or price (131066) are not resent automatically.
- **Resend to failed:** on a sent campaign, see how many failed and why, then create a draft campaign for people whose failure may clear with time (marketing limit, temporary problems, not reachable then). Wrong numbers, people not on WhatsApp, opt-outs and blocks are left out.
- **SMS or email backup:** a WhatsApp campaign can send an SMS (approved promotional DLT template) and/or an email to people WhatsApp didn't reach, once per person, only with consent on that channel. SMS rules (DND, 10 am–9 pm) still apply. Results show backup counts.
- **Retry in the inbox:** an undelivered message shows why; where it can help, Retry sends it again as a new message (replies within 24 hours of the customer's last message, and templates). Every retry is in the audit log. Migration 090.

## Health alerts and the safety brake

- Nudgely watches sending and tells owners and admins when something goes wrong, so messages never stop quietly. Every 5 minutes (and within a minute of an update from Meta) it checks: messages stopped going out; many failed in the last hour; WhatsApp token, email domain, SMS sender, Shopify store or payment gateway stopped working; WhatsApp quality yellow or red, number restricted, daily limit lowered; a template used by a live journey or campaign paused or rejected; Meta stopped sending updates.
- Each problem shows in the bell and goes by email and push (optionally by WhatsApp to your own phone, using one of your approved utility templates). At most one reminder a day; "I'm on it" stops reminders; a "back to normal" note when it clears. Channels and limits in Settings → Alerts and safety brake; every alert is in the alert history.
- **Safety brake:** while a campaign sends, if too many fail (default over 30% of the last 200), customers block (over 3%) or opt out (over 2%), Meta refuses messages as spam, or quality turns red or the number is restricted, the campaign pauses with the reason and numbers. It never restarts by itself: an owner or admin resumes after confirming, or cancels. Journeys are covered by the alerts, not the brake.
- Nudgely support sees brands with open alerts in Console → Alerts. Migration 091. Default thresholds are starting guesses to tune in beta.

## Fair billing and support

- **Price lock:** the price you sign up at stays the same for at least 12 months. Any later rise comes with 30 days' notice by email and in the app, never before the lock ends. Billing shows "Your price is locked until <date>". (Agency markup is on top of the locked base price; Shopify charges keep Shopify's own fixed price.)
- **Free trial, no card:** reminders 3 days and 1 day before it ends. When it ends, marketing stops until you pick a plan; order updates keep going and nothing is deleted.
- **No surprises at renewal:** emails 7 days and 1 day before every paid renewal; one-click cancel from Billing (reason optional); the plan works until the end of the paid period.
- **Refundable wallet:** ask for unused wallet balance back any time from Billing. A Nudgely owner approves it; the money goes back through the gateway you paid with (Razorpay or Cashfree, payments up to 180 days old), with GST and a credit note; older payments are paid by bank transfer.
- **Billing policy** at `/billing-policy` in plain words, including GST.
- **Help inside the app:** open a ticket from Help (optional screenshot), follow replies, get an email when we answer. First-reply target: 4 business hours on paid plans, 1 business day on trial (Mon–Sat 10:00–19:00 IST). `SUPPORT_WHATSAPP_NUMBER` shows a "WhatsApp us" button; `SUPPORT_HOLIDAYS` (YYYY-MM-DD, comma separated) adds days off — add festivals like Diwali each year.
- **Status page** at `/status`: website, WhatsApp sending, webhooks, email and SMS, from live checks plus incidents our team posts; an open incident shows a banner on every dashboard.
- **Nudgely team:** Console → Support lists every ticket (filters: status, plan, overdue, mine, unassigned); assign, reply, internal notes, status, approve wallet refunds (owners only), post status incidents. Every action is logged. Migration 092.

## Privacy and DPDP (India)

Under India's DPDP Act each brand is the data fiduciary and Nudgely is its data processor. Legal text is a starting draft, to be reviewed by a lawyer.

- **Data Processing Agreement** at `/legal/dpa`: the owner accepts it in Settings → Privacy (who, when, which version). A new version comes with 30 days' notice and must be accepted again.
- **Sub-processors** at `/legal/sub-processors`; owners get 30 days' notice of changes, in the app and by email.
- **Consent register:** every consent and withdrawal keeps its purpose, channel, source, the notice shown and an optional expiry. Brands can make marketing consent expire after a set number of days per channel (off by default, because TRAI's exact periods aren't confirmed). Expired or withdrawn consent stops marketing at the central send check. Download the register as CSV.
- **Consent Managers:** registered Consent Managers can send signed consents and withdrawals (HMAC or JWS) to a per-brand endpoint; withdrawals take effect at once. See `docs/compliance/consent-manager-framework.md`.
- **Customer requests:** find a customer, download their data (JSON/CSV), correct it, erase it, and track each request against a due date (default 30 days, 1–90). Customers can also use a no-login form confirmed by an email link; it shows the grievance officer.
- **Breach notices:** for an incident involving personal data, staff draft a notice per brand in the console and send it in the app and by email, recording when each brand was told (Nudgely promises 24 hours in the DPA; the brand's 72-hour report to the Board is the brand's duty). Brands get templates for customers and the Board.
- **Proof of erasure:** each completed erasure has a certificate (PDF or JSON with a SHA-256 hash) holding no personal data. Migration 093.

## Holdouts and lift, best send time, block risk

- **Proving what your messages add:** under Analytics → Lift (holdout), hold back up to 20% of customers from all marketing, or from one journey. Held-out customers get no marketing (order updates always go). Each person's group is fixed the first time they could get marketing; changing the percentage only affects new people. The lift report compares both groups over 7, 14 or 30 days, counting every Shopify order, and shows extra buyers, extra revenue with a 95% range, how likely the difference is luck, and a warning if group sizes look wrong ("not enough data yet" until there is). Off by default.
- **Best send time:** every night Nudgely learns when each customer usually reads, taps and replies (India time), correcting for reads that just follow delivery; little history falls back to the store's best hour. On a WhatsApp campaign choose "At each person's best time within the next 24 hours"; quiet hours, limits, template validity and offer end still apply.
- **Leave out people likely to block:** a nightly block-risk score from your own data (never read, unread streaks, STOP replies, opt-outs elsewhere, recent volume), explained on the contact page. Campaigns and journeys can leave out high-risk people; new campaigns do so by default only while WhatsApp quality is yellow or red. Segment filter "Block risk". Migration 094. Weights are starting guesses to refit with real data.

## Unique codes, reorder reminders, product picks

- **Unique discount codes** (Settings → Codes, reorders and recommendations): create a code pool — percent or rupees off, minimum order, all products or some collections, last day, one use per customer. Nudgely creates the discount in Shopify and keeps single-use codes ready (e.g. GLOW-7KX3P9QM), refilling when low. Pick the pool on a campaign or journey step; each person gets their own code (WhatsApp variable or copy-code button, `{{discount_code}}` in email), always the same one. Used codes are marked from orders; the pool page shows sent, used and revenue. Needs the `write_discounts` Shopify scope (installed stores must re-approve).
- **Reorder reminders:** Nudgely works out when each order runs out (your interval, one learned from repeat buyers, or a product-type default) and a few days before starts the "Time to reorder" journey (Journeys → Playbooks) with a one-tap checkout link for the same product and quantity, plus the person's code if you chose a pool. Once per order line; skipped if they reordered or it's out of stock.
- **Product recommendations:** nightly "bought together" pairs; WhatsApp or email steps can add products picked per person (bought with their purchase, viewed on your store, or top in category), leaving out out-of-stock and already-bought items. Use the "Recommended product" template variables, an email Products block, or catalog product messages. Each contact page previews their picks. Migration 095.

## Sign-up pop-ups and product-finder quizzes

- **Pop-ups** (Settings → Get subscribers → Pop-ups): collect WhatsApp numbers (and email if you want) with a classic sign-up, spin-to-win, exit intent, after some seconds or scrolling, or a "Notify me" button on sold-out products. Choose pages, devices, new or returning visitors, how often, and whether to hide from existing subscribers; set colours, text, image and phone layout with a live preview.
- Visitors become subscribers only if they tick the box; the exact words are saved as proof. With a confirmation template, WhatsApp consent starts only after they tap "Yes". Spin-to-win prizes are picked on the server, once per visitor and phone number: one shared code or a unique code from a code pool.
- Test up to three versions (each shopper always sees the same one); the report shows views, sign-ups, conversion and sales within 30 days. Shopify: Online Store → Themes → Customize → App embeds → "Nudgely pop-ups", paste your pop-up key; other sites: paste the one-line snippet. Ingress needs `POPUP_TICKET_SECRET` (16+ characters) and `INGRESS_PUBLIC_URL`; sites with a Content-Security-Policy must allow the ingress domain.
- **Product-finder quizzes** (Templates → Forms → Product-finder quizzes): up to five questions inside WhatsApp, then a message with the products that suit the customer. Templates: skincare routine, size finder, gift finder. Answers score product tags or types; answers are saved on the contact. Start with a keyword (link or QR), after a pop-up sign-up, or an "Open a form" button in a journey. Publish the quiz's form, then Go live. Migration 096.

## Reviews on WhatsApp and subscriptions with UPI Autopay

- **Reviews (Settings → Reviews):** N days after delivery, Nudgely asks on WhatsApp for a 1–5 star rating, then a few words and a photo. Reviews are saved with product, order and a verified-buyer mark. With a Judge.me API token (Settings → Integrations) every review goes to Judge.me — low ratings are never hidden or filtered (all or none). A 1–2 star review opens a follow-up in the inbox. Optional thank-you discount code (fixed or from a code pool). Reviews without an email can't go to Judge.me. Needs `MEDIA_LINK_SECRET` (32+ characters) on worker and ingress for photos.
- **Subscriptions (Settings → Subscriptions):** plans with a product, frequency, price and subscriber discount. Customers subscribe from the plan's WhatsApp link and approve UPI Autopay once; money goes to the brand's own Razorpay or Cashfree account. About two days before each charge they can skip, swap variant, pause 1–3 deliveries or cancel in WhatsApp. Each payment becomes a Shopify order tagged "nudgely-subscription" (needs the `write_orders` scope); failed payments are retried with a message. UPI limits: a pause made in the UPI app must be resumed there, and a pricier swap needs a new approval. Add the gateway webhook shown on the page. With no gateway connected it runs in test mode. Migration 097.

## Max price, pay in chat, page views

- **Max price for marketing messages:** in Settings → Sending rules, set the most you'll pay per delivered WhatsApp marketing message (e.g. ₹0.75), optionally higher for customers likely to order soon. Each campaign uses your default, its own cap, or no cap. The campaign page shows "Cost: up to ₹X" before sending and what WhatsApp charged after. Where max price isn't offered (131065), choose to send at the normal rate or skip. Marketing Messages API only, after Meta enrols your account. (Meta's exact request fields are not yet verified.)
- **Pay inside WhatsApp:** Razorpay, PayU, BillDesk, Zaakpay or your UPI ID. Cashfree isn't supported by Meta for this, so Cashfree brands get a payment link instead. Create a payment configuration in WhatsApp Manager and enter its name in Settings → Payments (per WhatsApp number if you like). Nightly reconciliation flags mismatches. Razorpay and PayU payments can be refunded from Nudgely when that gateway is connected; others from the gateway's dashboard.
- **Link clicks and page views:** campaign and template pages show clicks and page views (pages that finished loading); many clicks with few page loads suggests checking page speed. Migration 098.

## AI copilot, conversation analytics, campaign score

- **AI copilot in the inbox:** Draft reply, Summarise, Translate, Fix grammar and Shorten above the reply box. Draft reply uses the chat, your knowledge base and the customer's orders, in the tone and language you pick (English, Hindi, Hinglish, Tamil, Telugu, Marathi, Bengali, Gujarati, Kannada). The AI never sends anything: text lands in the box and you edit and send. Translate lets you write in English and send in the customer's language (Undo restores your text); each agent can have customer messages translated under the originals. Summarise fills the internal-note box. After 24 hours since the customer's last message, drafting is off (summaries still work). Each click counts towards the brand's daily copilot limit (default 300). Prompts carry only the first name; phones, emails, UPI IDs and card numbers are removed. Model: `AI_COPILOT_MODEL`, else `AI_MODEL`; without `ANTHROPIC_API_KEY` a demo copilot runs.
- **Conversation analytics** (AI assistant → Conversation analytics): each conversation is tagged on close and nightly — who handled it (AI only, handed over, team only, no reply), topic (fixed list plus up to 20 of your own), mood, resolved. Shows AI resolution rate, handover reasons, topics and mood by week, per-agent stats, and the top unanswered questions with one-click "Add to knowledge base". Daily tagging cap (default 300).
- **Pre-send campaign score:** before sending and in the approval step, a 0–100 score with plain reasons: audience vs messaging limit, consent coverage, frequency-cap skips, quality rating, marketing wording in utility templates, past opt-outs, time of day, links, opt-out wording, spammy words, cost. "Check with AI" reviews the template for likely Meta rejection reasons. Only real errors (e.g. a variable a broadcast can't fill) stop a send. The score at approval is kept in the audit trail. Migration 099.

## Use Nudgely from Claude or ChatGPT (MCP)

- Nudgely is a remote MCP server at `https://<your-app>/mcp`. Make an API key in Settings → Developer with only the permissions the assistant needs and send it as `Authorization: Bearer <key>`. Claude Code: `claude mcp add --transport http nudgely https://<your-app>/mcp --header "Authorization: Bearer $NUDGELY_KEY"`; Claude Desktop: `mcp-remote` with the same header.
- The assistant can find contacts, list segments, templates and journeys, read campaign results and analytics, see recent chats, make segments and draft campaigns. It can never send: a campaign it drafts waits for an owner or admin to approve it in Nudgely, even if approvals are off for the brand. Changes show in the activity log as "via MCP". Without the contacts permission, names and numbers in chats are hidden. 60 calls a minute per key. OAuth sign-in (needed by claude.ai and ChatGPT connectors) is planned. Details at /developers#mcp. Migration 100.

## Shopify Flow, thank-you page opt-in, order page sending

- **Flow triggers:** "Customer opted in", "WhatsApp message failed", "Chat handed to a person" (customers linked to Shopify, within about a minute).
- **Flow actions:** "Send WhatsApp template", "Add contact tag in Nudgely", "Start Nudgely journey" (journey with the Custom event start of the same name). Sends still go through consent, opt-outs, caps and quiet hours; each Flow run is handled once.
- **Thank-you / order status block "Get order updates on WhatsApp":** number plus a tick for order updates; offers are a separate optional box. Nudgely records exactly what was ticked and the words shown, with the order.
- **Order page "Send WhatsApp message":** staff pick an approved template, preview and send; consent is checked first.
- Owner steps: set `NUDGELY_APP_URL` in `shopify/extensions/nudgely-whatsapp-optin/src/config.js`, `npm install` in each new extension folder, `shopify app deploy`, approve network access for the checkout extension in the Partner Dashboard, keep `SHOPIFY_API_KEY`/`SHOPIFY_API_SECRET` set on the web app, then add the block in the checkout editor. Component names marked `[EXT-VERIFY]` need a check with `shopify app dev`.

### Connect Claude and ChatGPT by signing in (MCP OAuth)

Nudgely's MCP server at `https://<your app>/mcp` now accepts a sign-in as well as an API key. That means claude.ai and ChatGPT connectors work without anyone copying a key.

**Connecting (for brands)**

- **Claude:** go to Customize → Connectors → Add → Add custom connector, paste the `/mcp` address and select Connect. On Team and Enterprise plans, an Owner adds it once under Organization settings → Connectors, and each member then selects Connect.
- **ChatGPT:** go to Plugins → + → Add custom MCP server, choose Public endpoint, paste the address and pick OAuth.
- Claude or ChatGPT then sends you to Nudgely's **Connect an app** page (`/oauth/authorize`). If you are not signed in, you sign in first and come straight back.
- On that page you see:
  - the app's name and logo
  - where it says it is from, and where you will be sent back to
  - a warning for apps running on your own computer
  - what it will be able to do, in plain words
- You pick the workspace and press **Allow**, or **Cancel**.
- Owners and admins can give everything the app asks for. Other members can give only what their own role allows; the rest is crossed out.
- An assistant can never send anything. A campaign it drafts still waits for an owner or admin to approve it.

**Seeing and stopping connected apps**

- Settings → Developer → **Connected apps** lists each app that was connected by sign-in. For each one it shows who connected it, what it may do and when it was last used.
- **Disconnect** stops an app at once.
- Owners, admins and developers see and can disconnect every app in the workspace. Other members see and can disconnect their own.
- Every connect, change and disconnect is in the activity log.

**How it works (for developers)**

- `/mcp` accepts either an API key (`pk_live_…`) or an OAuth access token (`nma_…`). OAuth tokens must have been issued for this exact `/mcp` address.
- With no token, or a bad one, `/mcp` answers 401 with `WWW-Authenticate: Bearer resource_metadata="<app>/.well-known/oauth-protected-resource/mcp"`. Connectors use that to find the sign-in server. When a bad token was sent, the header also has `error="invalid_token"`.
- A signed-in connection that calls a tool beyond what was allowed gets 403 with `error="insufficient_scope"` and the scopes it needs, so the app can ask again. API keys keep the tool's own error.
- The consent form is protected against forgery. Allow and Cancel accept only a 10-minute ticket that the server signed for the signed-in person. The ticket holds every OAuth detail, so nothing can be swapped in the form. Next's own origin check also applies.
- After Allow or Cancel, the browser goes back to the app with `code` (or `error`), `state` and `iss`.
- Errors about an unknown app or an unregistered return address are shown on Nudgely's page and are never sent to that address.
- The developer docs at `/developers#mcp` now have steps for Claude, Claude Code and ChatGPT, plus the endpoints for other MCP clients.

**Settings:** `APP_BASE_URL` (or `BETTER_AUTH_URL`) must be the exact public https address, because the `/mcp` address people paste is built from it. `BETTER_AUTH_SECRET` also signs the consent tickets.

### How the sign-in works (authorization server)

People can now connect Nudgely to claude.ai (custom connectors) and ChatGPT (connectors / apps) by signing in. They no longer have to paste an API key. In Claude or ChatGPT they add the connector with the address `https://<your Nudgely address>/mcp`. The app sends them to Nudgely, where they sign in, pick a brand, see what the app is asking for in plain words, and approve or deny. API keys still work on `/mcp` as before.

**What Nudgely does behind the scenes** (this follows the MCP authorization spec, version 2026-07-28):

- **Discovery.** `/.well-known/oauth-protected-resource/mcp` (also served at `/.well-known/oauth-protected-resource`) tells apps that `/mcp` uses Nudgely's own sign-in. `/.well-known/oauth-authorization-server` lists the endpoints and what is supported: PKCE S256 only, `iss` in every authorization response, Client ID Metadata Documents, and dynamic registration.
- **How apps identify themselves.** An app can use a Client ID Metadata Document: its client id is an https web address, and Nudgely fetches that address safely (public internet addresses only, no redirects, 5 seconds, 5 KB) and caches the result for 5 minutes to 24 hours. Older apps can register themselves at `/oauth/register` instead. Nudgely accepts both. Redirect addresses must match exactly, apart from apps on your own computer (`localhost` / `127.0.0.1`), which may use any port.
- **Tokens.**
  - An access token lasts 1 hour. A refresh token lasts 30 days and is replaced every time it is used.
  - If an old refresh token is used again, someone may have copied it. The app is disconnected straight away, and the audit log says why.
  - Tokens only work on this server's `/mcp`.
  - Only hashes of tokens and codes are stored, and tokens are never written to logs.
- **Permissions.** Apps can ask for read access to contacts, orders, segments, templates, campaigns, analytics, journeys and messages. They can also ask to create segments and draft campaigns. They can never send anything: a campaign drafted through MCP still has to be approved in Nudgely by an owner or admin. Owners and admins can give everything an app asks for. Other members can give only what their own role allows. If someone's role later changes, their apps lose what the new role can't do. If someone is suspended or leaves the brand, their apps stop working.
- **Disconnecting.** Each member can see and disconnect their own apps under Settings → Developer → Connected apps. Owners and admins see every app connected to the brand. The app can also disconnect itself at `/oauth/revoke`. Connecting, changing and disconnecting an app all appear in the audit log.
- **Limits.**
  - Registration: 20 an hour per address and 1,000 an hour in total.
  - Token requests: 60 a minute per address and 120 a minute per app.
  - Fetching apps' metadata documents: 20 a minute per website.

**Owner set-up**

- Set `APP_BASE_URL` to the public https address of the web app, for example `https://app.nudgely.in`, with no trailing slash and no `/mcp`. If it isn't set, `BETTER_AUTH_URL` is used. This address becomes the OAuth issuer, and `<address>/mcp` is the server address people paste into Claude or ChatGPT. It must match exactly what people type.
- Run migration `101_mcp_oauth.sql`.
- The web servers must be able to make outgoing https requests to the internet, to fetch apps' metadata documents such as `https://chatgpt.com/oauth/client.json` and Claude Code's metadata document.
- The well-known addresses must reach the web app. Make sure nginx or your CDN does not block `/.well-known/*`.
- No new keys are needed. Tokens are random 256-bit values stored as sha-256 hashes, so no pepper is required.

### Holdout groups now cover resends and backups

People in your holdout group get no marketing from Nudgely, wherever it comes from. Before, that meant campaigns, journey steps and the API/MCP. Now it also covers:

- automatic resends after WhatsApp's marketing limit
- the SMS or email backup of a campaign
- promotional SMS and RCS, including the SMS fallback of a journey step
- marketing email at the moment it is sent
- inbox retries of a failed marketing template
- review requests that use a marketing template

When one of these is held back, it shows as "In the holdout group" (skip reason `held_out`). "Resend to failed" leaves these people out and counts them separately. Order updates, and pre-debit notices for subscriptions, are never held out.

### One "Time to reorder" playbook

The older "Replenishment reminder" playbook (a reminder 30 days after shipping, whatever the product) has been merged into **Time to reorder**. Time to reorder learns how long each product lasts from repeat purchases, or uses the interval you set for a product, a product type or the whole store. Its button opens checkout with the product already in the cart. The playbook gallery now lists only Time to reorder.

If you had already set up Replenishment reminder, it keeps running unchanged. It now appears under Time to reorder, and its journey page offers the update; choose the `product_reorder` template to apply it. People already in the journey finish on the old version. Your store-wide default is set to 30 days, so products with no interval of their own still get a reminder, as before. You can change this in Settings → Codes, reorders and recommendations. If you had set up both playbooks, nothing is changed: pause the one you no longer want.

### Approvals show which AI app asked

A campaign that Claude, ChatGPT or another MCP app sends for approval after signing in with OAuth now shows "Claude via MCP, connected by Meera" in the approvals list, on the campaign page and in the approval notification. Before, it showed no one. Requests made with an API key still show "API key pk_…".

### View as brand (audited support access)

Nudgely staff can open a brand's dashboard **as themselves** to help with a problem, without
joining the brand or borrowing a brand user's login.

**Starting a session.** In the console, open the brand (Brands › the brand) and use **View as
brand**. Write a reason (at least 8 characters), optionally a support ticket number (#1042), and
choose 15, 30 or 60 minutes (never more than 60). Owner, developer and support staff can view any
brand; sales staff only the brands assigned to them.

**Read only by default.** A session is read only unless the staff member picks **Make changes**.
That choice only works for owner and developer staff, and only while the brand's owner has turned
on **Allow Nudgely support to make changes** (Settings › Team › Access review). If the owner turns
it off during a session, the session becomes read only at once.

**Limits the database enforces** (migration `103_staff_view_as.sql`), not just the screen:

- One open session per staff member; sessions end by themselves when time is up.
- Read only: every write is refused by a trigger on every brand table.
- Make changes: billing and wallet, payment gateways and other credentials, API keys, OAuth
  grants, webhooks and phone-app pairings, team members, invitations and roles, the support switch
  itself, the data processing agreement, data exports, erasure and sending (messages, campaign
  sends, payment requests) are always refused. Campaigns can be edited as drafts but never
  scheduled or sent.
- Downloads and exports (route handlers) never work in a session, and the server actions for
  billing, payments, keys, webhooks, team, exports, erasure, privacy and campaigns refuse a
  session outright.
- Staff need the same fresh two-step code as the console.

**What the brand sees.** Owners and admins get a notification when a session starts. Their
**Audit log** shows "Nudgely support (name)" with the reason, every page opened, every change
made, and when the session ended. **Settings › Team › Access review** lists every past session
(who, why, ticket, how long, pages, changes) and has **End now** for an open one. While a session
is open, the staff member sees a banner across the brand app: "Viewing as <Brand> — read only —
ends in 24 min — End".

Everything is also in the console's platform audit log (`brand.view_as_start`, `_page`,
`_action`, `_write`, `_end`).

### Promote a winning message as a Meta ad (H1)

Turn a WhatsApp campaign that did well, or the winning version of an A/B test, into a paid Meta ad. You don't leave Nudgely to do it.

**Two kinds of ad**

- **Click-to-WhatsApp ad on Facebook and Instagram.** The ad's button opens a chat with your WhatsApp number. The shopper can send a welcome message you write in one tap.
- **WhatsApp Status ad.** The ad also shows between Status updates in the Updates tab. Meta only runs Status ads together with Instagram Stories, never on their own.

**How it works**

1. **Connect your Meta ad account.** An owner or admin does this once in **Settings → Ads**. There are three ways:
   - **Connect with Facebook.** Log in with a Facebook account that can advertise for your brand. Then pick the ad account and the Facebook Page the ads run from. The Page must have your WhatsApp number linked.
   - **Use your WhatsApp connection.** You can use your WhatsApp number's existing Meta connection, but only if that login also allowed ads.
   - **Test ad account.** Use this to try the feature. Nothing goes to Meta and nothing is spent.
2. **Pick a winner.** Open **Ads**, or the **Promote this message as a Meta ad** link on a campaign page. Each campaign shows how many people it was sent to, its read and click rates, and the orders and sales it brought in.
3. **Edit the ad.** Nudgely copies the message text and fills in its placeholders. Ads go to people who may not know you, so read the text through. You set:
   - a headline, an image and the welcome message
   - a daily budget in rupees, and start and end dates (India time)
   - who sees the ad: states, cities, age and gender
   - optionally, an audience of only your opted-in customers
4. **Estimate reach.** Meta can estimate how many people the targeting could reach.
5. **Ask for approval.** Marketers send the ad for approval. Owners and admins get a notification. Only an owner or admin can approve, and they must type the most the promotion can spend: the daily budget times the number of days. Nothing is created on Meta before that.
6. **Launch.** Once approved, Nudgely creates the campaign, ad set, creative and ad on Meta, all paused. If you chose "Start right away", it then switches them on, and Meta reviews the ad before it runs (usually within a day). Otherwise you turn it on yourself, here or in Ads Manager. If creating the ad fails halfway, approve it again: Nudgely carries on from where it stopped and doesn't make duplicates.

**Daily cap.** In **Settings → Ads** you set the most all your running ads together can spend in a day (₹2,000 unless you change it). Nudgely checks the cap when you ask for approval, at launch and when you turn a paused ad back on. On some days Meta spends up to 75% more than the daily budget, but never more than 7 times the daily budget in a week.

**Pausing.** Anyone who can send campaigns can pause an ad. Only an owner or admin can turn it back on.

**Report.** Nudgely checks each ad about once a day, and every few hours while Meta is reviewing it. The report shows:

- Meta's status for the ad (for example, in review or rejected)
- spend, impressions, clicks and chats started, day by day
- what reached Nudgely: chats that started from the ad, new contacts, and orders those shoppers placed within 7 days, with sales
- cost per chat, and sales per ₹1 spent

These numbers show what came after the ad. They don't prove the ad caused it.

**Privacy (DPDP).** A custom audience only uses contacts who agreed to WhatsApp marketing. It leaves out anyone suppressed or in a holdout group. Phone numbers are turned into SHA-256 codes on our server before anything is sent, so Meta never receives the numbers themselves. Nudgely deletes the audience from Meta when the promotion ends.

**For the operator**

- Env: `META_APP_ID` and `META_APP_SECRET` (the existing Meta app), plus `META_ADS_CONFIG_ID`. That is a Facebook Login for Business configuration asking for `ads_management`, `ads_read`, `business_management`, `pages_show_list`, `pages_read_engagement` and `pages_manage_ads`.
- `ADS_SANDBOX=1` forces test ad accounts. They are also used when the Meta app isn't set up.
- Worker task: `ad-promotions-sync`. The hourly schedule `ad-promotions-sweep` picks the ads that are due a check.
- Migration: `104_ad_promotions.sql`.

### AI voice agent on WhatsApp calls (H2, migration 105)

**Settings → Voice agent.** An AI assistant that talks to customers on WhatsApp calls in English, Hindi and Hinglish. Other Indian languages (Bengali, Tamil, Telugu, Marathi, Gujarati, Kannada, Malayalam, Punjabi, Odia) can be switched on: the model and the speech vendor speak them, and the fixed lines are in English. It builds on WhatsApp calling (Calls, migration 075).

**What it does**

- **Answers customer calls**: never, when nobody on the team picks up within N seconds (and at once when you are closed), only when closed, or always.
- **Places calls for set reasons only**: COD confirmation (when the WhatsApp confirmation got no reply after N hours), address check (when the order's address looks incomplete), delivery failed (after a courier NDR), and abandoned cart. Each one is off until you turn it on.
- **Uses what it knows**: answers from the AI assistant's knowledge base and the customer's recent orders and saved facts.
- **Acts, but only after a clear yes**: it confirms or cancels a COD order and takes a new address. It reads every change back and acts only on the customer's "yes"; it never acts on the model's word alone. It does not cancel an order that has shipped. An address is passed to the team as a note and a notification (Shopify is not edited). It can also ask for another delivery try.
- **Hands over** when the customer asks for a person, is upset, has a refund or complaint, can't be understood three times, or when something fails. Hand-over adds an inbox note, assigns the chat (auto-assign rules) and sends a "voice_handoff" notification. Meta has no API to transfer a live call, so the team calls or messages back.
- **Never takes payment details**: card numbers (Luhn check), CVV, OTP, UPI PIN and bank details are refused. Long numbers are removed from the stored transcript. A reply from the model that asks for them is replaced. Scripts that ask for them can't be saved.
- **Says it is an AI first, every time**: "This call is handled by an AI assistant", plus "and may be recorded" when recording is on. Recording is off by default. When the brand turns it on, Meta also plays its own recording notice.
- **Limits**: longest call (60–600 s, with a polite wrap-up at the end), calls per day, 1–2 tries per order (Meta revokes call permission after 4 unanswered calls), calling hours (never outside 09:00–21:00).

**Outbound rules, checked again just before each call**: the agent is on and the purpose is on; WhatsApp calling is on; billing standing is OK (a marketing pause stops cart calls only); the wallet has a balance; the customer has WhatsApp call permission and has not opted out of WhatsApp messages; the order still needs the call; no other call with the customer is going on; the daily cap and tries are not used up; it is within calling hours. Cart calls also need a "permanent" permission or one the customer gave themselves (not the 7-day callback grant from calling in), marketing consent, no marketing hold-out, and no quiet hours.

**Where results go**: the transcript, outcome and summary are stored on the call (`calls.handled_by = 'ai'`, `ai_outcome`, `ai_summary`, `transcript`) and in `voice_sessions`. A one-line summary appears in the contact timeline, the inbox chat and the phone app, and the Calls log shows "AI agent" with the summary.

**Billing**: per-minute usage in 6-second pulses at `VOICE_AGENT_INR_PER_MINUTE` (default ₹6/min, a placeholder) is debited from the wallet once per call (`wallet_ledger` adjustment, key `voice:<session>`). Meta's own calling charge for calls you place is shown in Calls, as before.

**Try a call**: on the settings page you play the customer, by voice (Chrome speech recognition) or by typing, against a made-up order. You can also play the sample scripts. Test calls change nothing and cost nothing. You hear Sarvam's voice when `SARVAM_API_KEY` is set, otherwise the browser's own voice.

**How it is built**

- `core/voice-agent.ts`: the pure rules (settings, pickup, outbound checks, language detection, intents, guardrails, fixed lines, prompt, turn decisions, outcome, summary, charge). `core/ports/voice.ts`: `VoicePipeline`, `VoiceBrain`, `SpeechProvider`.
- Adapters:
  - `AnthropicVoiceBrain`: Claude with structured JSON output, a cached system prompt, the per-turn context as a mid-conversation system message, low effort and an 8 s timeout. It uses server-side fallback.
  - `DemoVoiceBrain`: rule-based, used when there is no key.
  - `GatewayVoicePipeline`: the realtime media gateway.
  - `SandboxVoicePipeline` / `playScript`: for tests and sandbox numbers.
  - `SarvamSpeech` / `SandboxSpeech`: one-shot text-to-speech and speech-to-text.
- `db/voice-agent.ts` and jobs:
  - `voice-agent-sweep` (every 3 s): picks up, dials, relays the SDP, hangs up and closes calls.
  - `voice-agent-plan-sweep` (every 5 min): queues outbound calls.
- Routes: `POST /api/voice/turn` and `/api/voice/event`, for the gateway.

**Voice gateway contract** (ours; run it next to the app, e.g. Pipecat's WhatsApp/SmallWebRTC transport with Sarvam STT/TTS). Auth on every request is `Authorization: Bearer VOICE_GATEWAY_KEY`.

- `POST {VOICE_GATEWAY_URL}/sessions`: `{session_id, direction, sdp_offer?, language, voice, opening_line, turn_url, event_url, token, max_seconds, stt, tts}` returns `{external_id, sdp_answer | sdp_offer}`.
- `POST /sessions/{external_id}/answer`: `{sdp_answer}` (outbound: Meta's answer).
- `DELETE /sessions/{external_id}`.
- The gateway calls us:
  - `POST turn_url` with `{token, text}` returns `{say, language, end_call}`.
  - `POST event_url` with `{token, type: answered|ended|error, duration_seconds?, reason?}`.
- It speaks `opening_line` first, word for word, and hangs up after `end_call` or `max_seconds`.

**Environment**

- `ANTHROPIC_API_KEY`: Claude. Without it the demo brain answers.
- `AI_VOICE_MODEL`: optional. Falls back to `AI_COPILOT_MODEL`, then `AI_MODEL`.
- `VOICE_GATEWAY_URL`, `VOICE_GATEWAY_KEY`, `VOICE_GATEWAY_SECRET`: the media gateway and the per-session token secret. Without them only sandbox numbers and test calls work.
- `SARVAM_API_KEY`: optional; the voice preview on the settings page. `SARVAM_TTS_MODEL` / `SARVAM_STT_MODEL` are optional (defaults `bulbul:v3` / `saaras:v4`).
- `VOICE_AGENT_INR_PER_MINUTE`: the price per minute.
- `APP_BASE_URL`: used for the gateway's callback URLs.

### WhatsApp groups (H3, migration 106)

Brands can run small WhatsApp groups from Nudgely: a VIP or loyalty circle, a launch/drop group, or one group per workshop or course. This uses Meta's Cloud API Groups feature.

- **Who can use it:** only numbers with an Official Business Account (blue tick) on the Cloud API. Coexistence numbers (WhatsApp Business app plus API) cannot. Nudgely shows why a number can't be picked.
- **Meta's limits:** at most 8 people per group. People join only through the invite link; you cannot add anyone directly. Posts can be text, a photo, video, document or voice note, or an approved text/media template. Buttons, lists, catalogue, payment and login messages are not allowed. Posts can't be edited or deleted.
- **Create** at _WhatsApp groups_: name (up to 128 characters), description, purpose, and whether you approve each joiner. Upload a square JPG (192px or more, up to 5 MB) as the picture.
- **Invite link and QR:** copy the link, download the QR as PNG (for print) or SVG, or get a new link (the old one stops working). _Send the link on WhatsApp_ sends a template to a segment. Only contacts with WhatsApp marketing consent get it, and the send respects opt-outs, suppression, holdouts, quiet hours and frequency caps. Anyone invited in the last 7 days is skipped.
- **Consent:** joining by link is the customer's own choice. It goes in its own record (`wa_group_events`, consent kind `whatsapp_group_membership`, which you can add to but not change). It is **never** treated as marketing consent for 1:1 messages.
- **Chat:** group messages show on the group page in the same chat style as the inbox, with a _Group_ badge. Group chats are also listed at the top of the inbox. Free-form posts and replies are allowed for 24 hours after a member writes. Outside that window, use a template.
- **Moderation:** remove a member, and approve or decline join requests. Meta's API has no "only admins can post" setting.
- **Analytics:** members over time (IST days, with a table view), member messages, your posts with delivered/read counts, and link clicks. Links in posts become Nudgely short links when _Count link clicks_ is on.
- **Webhooks:** arrive on the existing `/webhooks/whatsapp` endpoint, which checks the same `X-Hub-Signature-256` signature. In the Meta app, subscribe to these fields: `group_lifecycle_update`, `group_participants_update`, `group_settings_update`, `group_status_update` (plus `messages`, which you already have).
- **Worker:** the `wa-groups-work` task, with a sweep every minute, makes the Meta API calls and retries up to 5 times.
- **Sandbox:** groups on the sandbox number are created at once. The group page can simulate a join, a message, a leave or a join request.
- **No new environment variables.**

### Data warehouse export (H4)

Brands can copy their own data to **BigQuery** or **Amazon S3** (also Cloudflare R2 and other S3-compatible storage) every day at about 02:00 IST, or every hour. Set it up in **Settings → Data export**. Owner, admin and developer can manage it. Staff viewing a brand cannot.

- **Tables:** contacts (with consent state), consents, consent_events, messages, message_events, campaigns, campaign_runs, journeys, journey_enrollments, orders, attribution, link_clicks, conversations, erasures.
- **Personal data is off by default.** Phone and email are sent as HMAC-SHA256 with a per-export hash key, which is shown once when the export is connected. Turning personal data on needs the owner or an admin (`contacts.export_pii`).
- **S3 / R2:** Parquet (default) or NDJSON files at `<folder>/<table>/dt=<IST date>/<watermark>.parquet`. The UI shows a bucket-scoped IAM policy that allows only `s3:PutObject` and `s3:AbortMultipartUpload` on the folder.
- **BigQuery:** one table per kind of data. Rows are loaded into `_nudgely_stage_<table>`, then MERGEd on the key, so nothing is duplicated. Grant a dedicated service account BigQuery Data Editor on that one dataset, plus Job User on the project.
- **Incremental:** each table keeps an `(updated_at, id)` watermark. The first run backfills everything. Rows changed in the last 5 minutes wait for the next run. Re-runs are idempotent: in S3 a file name depends on where its page starts, so a re-run overwrites the same file, and BigQuery uses MERGE. A run copies at most 500,000 rows, then continues a minute later.
- **Failures** retry after 5 min, 15 min, 45 min and so on, up to 6 h. Three failures in a row raise a "Data warehouse export" alert through the F3 health alerts. Run history (row counts per table, errors) is kept for 90 days.
- **Erasure:** an erased contact becomes an empty contacts row (`erased = true`, all personal fields null) and appears in the `erasures` table. In BigQuery the MERGE replaces the row. Old S3 files are not rewritten, so brands must delete the listed contacts from their own copies.
- **Data residency:** the UI marks India regions (S3 ap-south-1 Mumbai and ap-south-2 Hyderabad; BigQuery asia-south1 Mumbai and asia-south2 Delhi) and warns for any other region.
- **Local and tests:** set `WAREHOUSE_SANDBOX_DIR` to write to a local folder instead of the cloud: `s3/<bucket>/<key>` for S3, and merged `bigquery/<project>/<dataset>/<table>.ndjson` for BigQuery.
- **Jobs:**
  - `warehouse-export-run` (queue analytics)
  - `warehouse-exports-sweep` (every 5 min)

### Benchmarks: You vs similar brands (H4)

**Analytics → You vs similar brands** compares a brand's last 30 days with anonymous Indian brands on Nudgely on seven metrics: read rate, click rate, reply rate, opt-out/block rate, abandoned-cart recovery, COD to prepaid, and revenue per message.

- **Grouping:** by category (chosen in **Settings → Benchmarks**) and by size band (orders in 30 days: up to 300, up to 3,000, more). If a group is too small, the comparison falls back to category only, then size only, then all brands.
- **k-anonymity:** a group is published only when at least 10 brands contribute. The floor of 10 is enforced in SQL. Only the 25th, 50th and 75th percentiles are shown, rounded to a step per metric. A brand's own value counts only above a minimum volume (for example, 200 messages).
- **Plain-words tip** for each metric where the brand is below the median.
- **Opting out:** brands contribute by default and can opt out. Opting out deletes their numbers and hides benchmarks for them.
- **Staff:** **Console → Benchmarks** shows only the published groups.
- **Jobs:**
  - `benchmarks-nightly` (02:40 IST) queues `benchmarks-brand` for each contributing brand.
  - `benchmarks-publish` (05:10 IST) computes the groups.

### Outcome-based pricing (H5, migration 108)

Optional plan type, **off by default**. A platform owner turns it on per plan in the console
(**Console → Outcome pricing**) and sets a lower fixed monthly fee, a percentage of attributed
revenue (e.g. 2–5%, max 10%), a monthly cap and a monthly minimum, the click window (1–168 h),
which channels count, whether revenue is the order subtotal or the full total, and whether
"pay only for lift" is offered. Saving bumps the terms version; brands already enrolled keep the
snapshot they agreed to.

**Brand side** (`/w/[slug]/settings/billing/outcome`, linked from Billing): each offered plan shows
the rules in plain words and "You'd have paid ₹X on this plan last month" next to the flat price.
Only the owner (`subscription.manage`, real membership, not view-as) can opt in, and must tick
"I agree" to the rules. Opting in mid-month credits unused prepaid flat-plan days with a GST credit
note; the fixed fee, cap and minimum are prorated by active days (opt-in day counts, leave day does
not). Switching back ends the outcome plan today and sends the brand to the flat-plan checkout.
Flat plan checkout is refused while enrolled, so the two models never overlap.

**Counting rules** (shown to the brand, applied per order in `packages/core/src/outcome-pricing.ts`):
last-click attribution from `conversions`; click within the window; only chosen channels;
cancelled, test and RTO/returned orders excluded; COD counted only once delivered or paid;
refunds deducted proportionally (`orders.refunded_total`, now synced from Shopify refunds).

**Statements**: one per brand per IST calendar month, rebuilt daily while draft, final 15 days after
month end (so COD/refunds settle). Every attributed order is listed with its status. COD delivered
after a final statement appears as "counted late" on the next one; refunds/returns after a final
statement appear as a negative adjustment. Fee = clamp(fixed + rate × basis, minimum, cap).
Lift mode uses the account holdout (`liftNumbers`/`liftReport`): basis = counted × incremental
share when the holdout is ready; otherwise attributed revenue if the brand agreed to the fallback,
else zero (fixed fee/minimum only).

**Invoices and payment**: final statements produce a normal GST invoice (`invoices`, purpose
`outcome_fee`, SAC from supplier config, 18 %, CGST+SGST in-state else IGST, same numbering), due in
7 days, paid through the existing gateway (Cashfree/Razorpay or sandbox page). Outcome credit
notes are netted off the next payment. The plan's paid-through date is extended monthly unless an
outcome invoice is overdue, so the existing billing holds apply to unpaid statements.

**Disputes**: brands flag counted orders on a final statement within 60 days; owner-level staff
accept/reject in the console; accepted disputes get a GST credit note for the fee difference
(respecting cap and minimum) and an email/in-app notice.

**Wallet and per-message charges**: outcome pricing replaces the flat plan fee only. Meta bills
WhatsApp conversation fees to the brand's own Meta account; the prepaid wallet (SMS/RCS/etc.) is
untouched and outcome payments never debit it. No message is charged twice.

**Shopify**: adapter methods exist for `appSubscriptionCreate` with usage pricing (cappedAmount)
and `appUsageRecordCreate` (idempotency key per statement); the job charges usage records for
Shopify-channel enrolments. Opt-in for Shopify-billed brands is not offered yet (they must move to
direct billing). Shopify Managed App Pricing does not support usage caps, so this needs
`SHOPIFY_PRICING_MODE=billing_api`.

Jobs: `outcomeBilling` (per workspace) and `outcomeBillingSweep` (daily 00:47 UTC).

### Nudgely support access: inbox, no sending, quiet page views (migration 109)

- **Support can read the inbox, if the brand says so.** Settings › Team › Access review has a new owner-only switch, "Let support read the inbox" (off by default), with "Show customers' phone numbers and emails" under it (off by default, so numbers show as •••• 3210). With it on, a Nudgely support session can open the chat list and conversations, read only: no replies, notes, assignment or calls, in either session mode. Every chat list and conversation they open is counted and logged in the brand's audit log and in the Nudgely console log, and the access review lists the chats opened in each session.
- **"Make changes" never messages customers.** Staff can still edit drafts and settings, but cannot turn journeys or playbooks on (or "switch on when Meta approves"), schedule, approve, resume or A/B-finish campaigns, send tests, replies, product/form/menu messages, place or answer calls, launch ads, post or invite to groups, or turn on the voice agent's outbound calls. The page says "Staff can't start sending for a brand". The database refuses the same (error NV003) as a second wall.
- **Looking doesn't change anything.** While support views a brand, opening pages no longer marks notifications or release notes read, dismisses banners, saves campaign pre-send scores or creates default popup settings. These skip quietly, with no error. Group chats were already skipped. 1:1 chat unread counts come from the last reply, so opening a chat never changed them.
- **Staff invites work once a session is over.** A staff member can accept a real invitation to a brand as soon as their view-as session there has ended or expired. While a session is open, accepting is refused, with a message telling them to end the session first. The brand's audit log records that the staff member joined, next to their past sessions.

### One reorder slot, and honest inbox retry labels (I2, migration 110)

**Two reorder journeys, one reminder.** "Running low? (predicted)" (renamed from "Reorder reminder on the predicted date") goes out on the date we predict for each customer, worked out from how often _they_ buy. "Time to reorder" goes out a few days before a product runs out, based on each _product's_ usual reorder time. You can turn on both, but now they share one reorder slot: a customer gets only the one that triggers first. If the other journey is still running for them, or sent them a message in the last 21 days, the second one is skipped. The journey shows them as "Skipped: the other reorder journey already reminded them", and the reorder report in Settings → Codes, reorders and recommendations counts them too. A journey can make the window longer with `reentry.shared_slot_days`, and the longer of the two windows applies. The Journeys page, the playbook cards, each journey's notes and the Predictions page say this in plain words. Migration 110 updates the two playbook texts as a new playbook version. Their steps did not change, so installed journeys are not offered an update.

**Inbox retry and the holdout group.** A failed marketing template sent to a customer in your holdout group (the account holdout, or the holdout of the journey it came from) no longer shows a retry button. It shows "Not retried: customer is in the holdout group" instead. This uses the same holdout check as every send. Service and utility messages, and free-form replies, can still be retried.

### Outcome pricing for brands that pay through Shopify, and AI voice minutes on the wallet (migration 111)

**Outcome pricing through Shopify.** Brands whose Nudgely plan is paid on their Shopify bill can now switch to outcome pricing too (Billing → Outcome pricing → "Approve on Shopify").

- The owner ticks the rules and is sent to Shopify to approve one charge: the plan's fixed fee every 30 days plus a usage charge capped at the plan's monthly cap. Nothing changes until Shopify confirms the approval. Then outcome pricing starts that day, and the old flat Shopify plan charge is replaced and cancelled.
- If the owner declines, or doesn't approve within 2 days, the request is dropped and the brand stays on its flat plan. "Cancel this request" drops it straight away.
- Each month, once the statement is final (15 days after the month ends), Nudgely posts one Shopify usage charge. It is the statement's fee minus the fixed fee Shopify already billed, minus any dispute credit. It is never more than the cap; if the cap cuts it, the statement says so. Each statement has its own idempotency key, so it can never be charged twice. If Shopify's 30-day cycle has no room left under the cap, the charge waits for the next cycle.
- Shopify can't refund a usage charge. An order flagged and accepted after its month was charged comes off the next month's Shopify charge instead, and that statement shows the credit.
- Switching back to a flat plan: the Shopify charge stays open until the last month's usage charge is posted, then Nudgely cancels it. Until then the brand pays for the flat plan directly.
- If the Shopify app is uninstalled, or the merchant cancels the charge on Shopify, the outcome plan ends that day.
- If the app uses Shopify-managed pricing (`SHOPIFY_PRICING_MODE=managed`), the page says plainly that outcome pricing isn't available there. Shopify-managed pricing has no usage cap.
- Shopify bills these charges, so Nudgely issues no GST invoice for them, the same as Shopify plan charges (to be confirmed with our CA).

**AI voice agent minutes.** Voice agent calls now have their own wallet entry type (`voice_minutes`) instead of a generic "adjustment". Existing voice rows were re-typed by the migration; amounts are unchanged. They show as "AI voice agent minutes · 2.5 min" in the wallet history. Billing → "This month's spend" has its own line for them: minutes, calls, amount, and the 18% GST that was already invoiced when the wallet was topped up, so it isn't billed twice. They are never part of an outcome fee and are separate from WhatsApp message fees.

### Ads and exports: privacy follow-ups, video ads, export alerts, big-database indexes (migration 112)

- **Ad audiences stay up to date.** If a customer opts out of WhatsApp marketing, is blocked/suppressed, is erased, is deleted or changes number, Nudgely removes them from every live Meta custom audience within a day. It doesn't wait for the promotion to end. A database trigger works out the SHA-256 code Meta matches on, before erasure wipes the number. Only that code goes into a short-lived queue, never the number. An hourly worker job (`ad-audience-removals`) sends the removal to Meta and deletes the queue row once Meta accepts it. Failures are retried after 1, 2, 4 and then every 6 hours, and dropped after 7 days. The ads screens say: "Audience kept up to date: people who opt out or are deleted are removed within a day."
- **Video ads.** A promotion can use an MP4 from Media. The image becomes the cover picture, which Meta requires. Limits: H.264, up to 16 MB (the media limit), Status ads up to 60 seconds, other ads up to 4 minutes. Nudgely uploads the video to Meta and waits up to 90 seconds for Meta to finish processing it. If Meta is still working, approving again carries on without uploading a second time.
- **Data export alert setting.** Each warehouse export now has "Alert me after this many failed runs in a row" (1–10, default 3) on Settings → Data export. The health alert uses it.
- **Big databases.** Before updating a server with a lot of data that doesn't have migration 107 yet, run `db/ops/concurrent-indexes.sql`. It builds the large-table indexes without blocking writes, and the migration then skips them. See `db/ops/README-indexes.md` and the new step in `docs/DEPLOY.md`. New installs don't need this.

## Product decisions (Phase J)

The owner chose the recommended default for all 20 open decisions; each one, its reason and where it lives is in [docs/DECISIONS.md](docs/DECISIONS.md).

### View as brand: live journeys and sales staff (migration 113)

- **Live journeys stay with the brand.** In "make changes" mode, Nudgely staff can edit a journey and save their changes as a draft, but they cannot publish a new version onto a journey that is on, or apply a playbook update to it. Both would change what customers receive. Next to the publish button they see "Saved as a draft. The brand's team publishes it." If they try anyway, they get "Staff can't start sending for a brand." Paused and draft journeys work as before. Nobody receives a new version of those until the brand turns the journey on, and staff can't turn journeys on anyway. The database refuses the change as well (NV003).
- **Sales staff don't read brand chats.** When a brand lets support read its inbox, only owner, developer and support staff can open it. Sales staff see the inbox as hidden, with the reason "Sales staff can't open brand chats.", and nothing is counted or logged as an inbox view. The console's "View as brand" card tells each staff member whether they can read chats.

### Voice agent call cap and WhatsApp group costs (J2, migration 114)

**AI voice agent: the daily cap is only for calls it places.** The setting is now called "Calls the agent places per day". Calls from customers that the agent answers don't count toward it and are never blocked by it. Answering depends only on the agent being on, your team hours and the longest call length. The voice agent page shows the two counts separately: calls placed (30 days and today, against your cap) and customer calls answered.

**WhatsApp group posts now count toward your bill and limits, like other messages.** Meta charges a group message once for each member it is delivered to, at the normal 1:1 rates:

- Marketing templates are always charged.
- Utility templates are charged even when a member has written in the last 24 hours (since 1 Oct 2026).
- Free-form text and files are free within your number's 1,000 free service messages a month, which are shared with 1:1 chats.

- **Before you post**, the post form shows "About ₹X to send to N members" for the kind of post you picked. If you work with an agency, its message price is included.
- **Same rules as campaigns:**
  - Nothing goes out while sending is paused for billing.
  - Marketing posts wait while marketing is paused.
  - A marketing post counts against your frequency limits (Settings → Sending). It counts for the group, and for each member's own 1:1 marketing limit.
  - A group with no members can't be posted to.
- **After sending**, the charge follows the members Meta says it reached, or the member count at send time until Meta reports. If Meta's webhook marks a delivery as free, it costs nothing. Each post shows its cost in the group chat. **Settings → Billing → This month's spend** includes group posts in the Meta estimate. Group deliveries also count toward your monthly messages.
- **Meta bills group posts to you directly**, the same as all WhatsApp messages on your own number. Nudgely does not take them from your wallet, so you never pay twice.

### Outcome pricing through Shopify: invoice fallback and clearer disclosure (migration 115)

- **When Shopify can no longer charge a month.** Sometimes the Nudgely app is uninstalled, or the Shopify charge is cancelled (also after switching back), before a month's outcome fee was charged through Shopify. In that case Nudgely bills the part Shopify did not charge on its own GST invoice: SAC from the supplier settings, 18% GST, IGST or CGST+SGST depending on the billing profile's state. The fixed fee Shopify already billed is never charged again. The brand pays the invoice from the statement page, through the same payment gateway that direct-billed brands use. The statement records this as charge path `invoice_fallback`.
- **No billing details yet?** The statement waits as "Awaiting billing details". No GST invoice number is used until the details exist. Owners and admins get a bell notification and an email asking them to add the details. The invoice is issued as soon as they save them, or in the next daily run, and they are told again.
- **The console** (Outcome pricing) has a "Billed by Nudgely instead of Shopify" table: brand, month, why, state, invoice and payment status.
- **Plain words on the 30-day cycle.** The opt-in screen, the opt-in checkbox, the switch-back form and every Shopify-billed statement explain two things. First, Shopify bills the fixed fee every 30 days while the Nudgely statement runs by calendar month, so amounts can differ slightly from month to month. Second, after switching back, Shopify may bill one more fixed fee before the final month is settled.
- **That extra fixed fee is credited.** A 30-day renewal that Shopify bills after the brand switched back (and before the Shopify charge stops) is taken off the final month's charge. If that charge is too small to cover it, the statement says Nudgely support will refund the rest.

### Journeys: customers skipped by the shared reorder slot are not "Started"

Sometimes a customer is skipped because the other reorder journey ("Running low? (predicted)" or "Time to reorder") already reminded them. Those customers no longer count in a journey's "Started" total, in "Left early" or in the goal rate. They are shown as a separate "Skipped (other reorder journey)" count on the journey list and the journey page. The same split applies in the API: `GET /v1/journeys` now returns `started_enrollments` and `skipped_other_reorder_journey`, and the MCP `list_journeys` tool returns them too. A skipped customer's timeline shows only why they were skipped, not "Started".

## Fact check (Phase K)

Facts in the code (Meta, Shopify, TRAI/DLT, DPDP, CERT-In, GST, RCS, MSG91) were checked against
official sources on 2 January 2027. Results, fixes and what is still open:
[docs/fact-check/README.md](docs/fact-check/README.md).

## Security programme (ISO 27001 / SOC 2 — console → Compliance)

There is **no certificate yet**. This builds the evidence an auditor asks for, so it piles up as
the team works. The written programme (policies, risk register, Statement of Applicability for all
93 ISO 27001:2022 controls, SOC 2 criteria map, gap list) is in `docs/compliance/`.

- **Compliance tasks:** recurring jobs such as the quarterly access review and backup restore
  drill, the yearly pentest and policy review. Mark one done with notes and an optional https
  evidence link; the console shows what is overdue or due soon.
- **Access reviews:** the console owner reviews every staff member (two-step sign-in, last sign-in)
  and keeps, removes or changes each one. Changes apply at once and are logged. Each brand's owner
  or admin can review their own team under Settings → Team → Access review.
- **Incidents:** a register with severity, a CERT-In 6-hour clock, a personal-data (DPDP) flag,
  timeline notes, root cause and actions.
- **Data clean-up:** the worker's `security-retention` job (03:40 IST daily) deletes expired raw
  webhooks, finished webhook deliveries, expired sign-in sessions and codes, and phone sign-ins,
  and records each run. Messages, orders and contacts follow each brand's own settings.
- **Evidence export:** the console owner downloads CSVs (tasks, reviews, incidents, clean-up runs,
  staff list, console audit log); every download is logged.
- **Public page:** `/security` lists the controls we really have, and `/.well-known/security.txt`
  gives the address for reporting a security problem.
- **Audit findings** (Compliance → Findings, owner and developer staff): every finding from audits, pentests, access reviews, incidents, scans or a brand's report, with a ref (FND-2026-001), severity, owner, fix-by date (default 7 / 30 / 90 / 180 days for critical / high / medium / low), status (open, being fixed, fixed to be checked, checked and closed, risk accepted), fix, evidence link and history. "Fixed" needs the fix written; "Risk accepted" needs the reason and who agreed. The overview shows open and overdue findings; the findings CSV is in Evidence (owner only). Every change is in the console audit log. Migration 084.

## Hardening (launch readiness)

- **CI security scans** (`.github/workflows/security.yml`, details in `docs/SECURITY-SCANNING.md`):
  gitleaks over the full history, Semgrep (registry packs plus our own rules in `.semgrep/`),
  OSV-Scanner and `pnpm audit`, dependency review and CodeQL once GitHub Code Security is on.
  Weekly as well as on every pull request. Every GitHub Action is pinned by commit, and Dependabot
  proposes updates. The owner still has to switch on secret scanning, push protection and branch
  protection in GitHub (listed in that doc).
- **Rate limits:** one shared counter in Postgres (`app.rate_limit_hit`, migration 079), so all
  processes agree. It covers sign-in, sign-up, password reset and verification emails, two-step
  codes. Sign-in tries are counted before the password is checked: 5 per email from one network in
  15 minutes, and 30 per email from anywhere in an hour, so a stranger cannot lock the real owner
  out for long. It also covers the pay page,
  unsubscribe page (mail apps' one-click requests get a much larger allowance) and storefront pixel per
  address (IPv6 per /64), test sends, AI previews and personal-data
  downloads. Signed provider webhooks are never limited by address. A limiter error lets the
  request through. Every 429 says when to try again (`Retry-After`).
- **Headers:** a nonce-based Content-Security-Policy on every dashboard page (no inline scripts
  without the nonce, no `eval`), HSTS, frame blocking (the website chat button script stays
  embeddable), and COOP that still lets Meta's signup popup answer.
- **Error pages** show a reference code (the digest) and never the error text or stack.
- **Error tracking:** `SENTRY_DSN` sends scrubbed errors with stack traces to Sentry or a
  self-hosted GlitchTip. There is no SDK, and no request bodies, headers or cookies are sent.
- **Health:** `/api/health` (alive), `/api/health/ready` (database reachable),
  `/api/health/status` (needs `HEALTH_TOKEN`: worker ticking, webhook and message backlogs, data
  clean-up; counts only), and ingress `/healthz?ready=1`. `deploy/uptime-check.sh` is a local
  watchdog for cron that also checks disk, certificate expiry and backups. Setup: `docs/DEPLOY.md` §7.
- **Load test:** `node scripts/load-test.mjs webhook|links|api|health|page`; results and targets in
  `docs/LOAD-TEST.md`.

## App integrations (Settings → Integrations)

Brands connect Shiprocket, GoKwik, Shopflo, Judge.me, Gorgias and Freshdesk here so delivery problems, abandoned carts, new reviews and support tickets start WhatsApp journeys. Rules for reading each app's events are in `packages/core/src/integrations.ts`; storage and processing in migration 071 and `packages/db/src/integrations.ts`; the webhook in `apps/ingress/src/lib/app-webhooks.ts`; the screen in `apps/web/src/app/(dashboard)/w/[slug]/settings/integrations/page.tsx`.

- **Connect:** each app gets one address, `/webhooks/apps/<key>`, where the key is 40 hex characters. Hex is used because Shiprocket rejects addresses that contain "sr", "kr" or "shiprocket", and hex has none of those letters. Shiprocket also gets a token, shown once, that the brand pastes as the security token; Shiprocket sends it back in `x-api-key` and only a hash is kept. The other apps rely on the secret address alone: GoKwik and Shopflo document no signing, and Judge.me signs with the store's private API token, which Nudgely does not hold.
- **Shiprocket:** each update is matched to a parcel by AWB, or else to an order by its number, and the shipment status is kept. Out for delivery and delivered start the existing order status journey. A failed delivery attempt (NDR, status 21) starts the "Delivery: failed attempt (NDR)" journey, which asks the customer for a good time or a new address so the parcel is not returned. The test webhook Shiprocket sends when the address is saved (AWB 123456) is ignored. The same update delivered twice is used once. Shiprocket does not retry failed deliveries.
- **GoKwik and Shopflo:** abandoned carts go into the same checkouts table as Shopify's, with source = app, and the contact is created or matched. The usual 30-minute abandonment sweep and the cart recovery journey take over from there. This needs a connected Shopify store. GoKwik's payload is not published, so common field names are read; confirm with a real event. Marketing consent is not taken from these carts.
- **Judge.me:** `review/created` from a known contact (matched by email, then phone). 4–5 stars start the thank-you journey, 1–2 stars start the follow-up journey. Nudgely never creates contacts from reviews.
- **Template values:** why delivery failed, courier name, tracking (AWB) number, review stars and reviewed product (also available to custom templates under "Delivery" and "Reviews").
- **Where it shows:** each app's connection with its event count, and a Recent events list with what happened to each event.
- **Gorgias and Freshdesk (helpdesks):** connected with the helpdesk subdomain and an API key (Gorgias also needs the API user's email). The key is checked with one call, then kept encrypted in the credential vault; only the subdomain is stored in plain text. Code: `packages/core/src/helpdesk.ts` (webhook reading, the JSON bodies to paste), `packages/adapters/src/helpdesk.ts` (API clients; `HELPDESK_API_BASE_URL` points them at a stand-in server, `HELPDESK_SANDBOX=1` uses an in-memory one), migration 072 and `packages/db/src/helpdesk.ts`.
  - **Chat → ticket:** "Create ticket" in the inbox sends the last 30 messages, with the customer's name, email and phone, to the connected helpdesk. The ticket is linked to the contact, shown as a link in the chat, and noted in the chat's internal notes.
  - **Ticket updates:** the brand adds a Freshdesk automation ("Trigger webhook") or a Gorgias HTTP integration pointing at the same `/webhooks/apps/<key>` address, with our token in an `X-Nudgely-Secret` header and the JSON body shown on the page (one for "created", one for "resolved"). Helpdesks build that body from their placeholders, so its shape is ours. A new ticket for a known contact starts "Support: ticket opened on WhatsApp" (not for tickets made from the inbox, which are already in the chat). The first resolve or close starts "Support: ticket resolved + rating", which asks "How did we do?" with Great / Okay / Not happy buttons; answers land in the inbox. Contacts are matched by the linked ticket, then email, then phone, and are never created from tickets.
  - **Template values:** ticket number and subject (under "Support").
- **Not built yet:** writing the rating back to the helpdesk ticket, replying to tickets from the inbox, the Judge.me HMAC check, Shiprocket NDR actions (re-attempt or return) from the inbox, and reading Shiprocket status by API to catch missed webhooks.

## Loyalty with Nector (Settings → Loyalty)

Brands that run their loyalty program on Nector connect it here, and Nudgely messages customers on WhatsApp about it. Rules for reading Nector events are in `packages/core/src/loyalty.ts`; storage and processing in migration 070 and `packages/db/src/loyalty.ts`; the webhook at `apps/ingress/src/app/webhooks/loyalty/[provider]/[key]/route.ts`; the worker step in `packages/jobs/src/tasks/loyalty.ts`.

- **Connect:** "Connect Nector" makes a webhook address with a long random key and a secret for the `x-nudgely-secret` header, shown once (only a hash is kept). The brand pastes the address into Nector's webhook settings and adds the header with "Add Header". Nector's own webhook secret signing is not documented, so it is not relied on. "Make a new address and secret" replaces both; "Disconnect" stops taking events.
- **Events used:** points rewarded (earning only, not redeem/adjust/expiry), points expiry reminder, coupon created, VIP tier change, referrer reward, and customer created/updated (keeps the balance in step). Other Nector events are recorded as "Not used". A prefix set in Nector (`nector.walletreward_create`) is fine.
- **Matching:** by phone number, then email. Nudgely never creates contacts from Nector events. The same event delivered twice is used once (Nector sends no event id, so its own fields are compared).
- **Journeys:** five ready-made ones (points earned, points about to expire, coupon issued, moved up a tier, referral reward), each with a starter WhatsApp template. Tier journeys start only on a move up. Consent, quiet hours and message limits apply as for every journey; an opt-out ends them like other marketing journeys. Template values: points, balance, coupon code, expiry date, tier and referral link (also available to custom templates under "Loyalty").
- **Where it shows:** points, tier and referral link on the contact page; the last 30 events with what happened to each on the Loyalty page.
- **Not built yet:** reading balances from Nector's API (it is not publicly documented; balances come from webhooks), loyalty fields in segments, and other loyalty apps (Smile, Yotpo, Flits) — they fit the same tables.

## Nudgely on your phone (Settings → Phone and notifications)

The team inbox works as an installable web app with push notifications, with no app store involved. The code is in migration 064, `packages/crypto/src/web-push.ts`, `packages/core/src/push.ts`, `packages/db/src/push.ts` and `apps/web/public/sw.js`.

- **Install**: `app/manifest.ts`, icons in `public/icons`, and a service worker that only shows notifications and an offline page (it caches no app data). Android and desktop Chrome/Edge get an "Install the Nudgely app" button. iPhone gets the Safari → Share → Add to Home Screen steps: on iPhone, notifications only work in the installed app. Opened from the home screen with one brand, the app goes straight into it, and its Inbox shortcut opens the inbox.
- **Phone layout**: below the large breakpoint there is a bottom tab bar (Inbox, Home, Campaigns, Audience, More). An open chat fills the screen and hides the tabs. The message box keeps its tools behind a + button.
- **Setup**: run `pnpm vapid:keys` and put `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` and `VAPID_SUBJECT` on both the web app and the worker. Without them the page says notifications are not set up, and the worker clears the queue without sending anything.
- **Per member, per brand**: turn it on per device (at most 10), send a test, and remove devices. Choose which chats ping you: your own chats (on), chats nobody has yet (on), every message (off), only while "Taking chats" (on), and message text on the lock screen (off: only the customer's name shows).
- **How a push is sent**: the customer message and the push event are written in the same transaction, and only when someone in the brand has a device. The worker runs `push-notify` right after processing incoming messages, again 25 s later, and every minute. When the AI assistant may answer, the push waits for it, and is dropped if the assistant answered without handing over. It is also dropped if a teammate already replied. One push per chat per burst, then 30 s of quiet. Assigning a chat to someone pings them.
- **Security**: messages are encrypted for the device (RFC 8291 aes128gcm) and signed with VAPID (RFC 8292), using only `node:crypto`; the RFC 8291 test example is in the tests. The worker only posts to the push services browsers use (Google, Mozilla, Apple, Microsoft), never follows redirects, and drops devices the service says are gone (404/410) or that failed 8 times in a row.

## Back in stock, price drop, birthday and custom event journeys

- **Back in stock / Price drop.** When a Shopify product update shows a variant going from sold
  out (0 or less) to in stock, or its price falling by 5% or more, we look for interested
  customers: those who asked to be told (`POST /v1/product-alerts`, for a "Notify me" button),
  viewed the product (logged in) or left it in a cart in the last 30 days, and have not bought it
  since. Each gets one event (at most 2,000 per change) and the journey sends the message. The
  price drop playbook only messages for drops of 10% or more; templates can use
  `product.price` and `product.old_price`. Before sending we check again: if the product sold out,
  was archived or its price went back up, the message is skipped. Each product messages a
  customer at most once a week. Untracked stock and archived products never count.
- **Birthday.** Uses the contact field `birthday` (`1994-08-21`, or `--08-21` without the year),
  set on the contact page, by a "Birthday"/"Date of birth"/"DOB" column in file imports, or by
  the API. The `birthdays-sweep` job runs hourly and, from 9 am in the workspace time zone,
  raises today's birthdays once a year. 29 February birthdays are celebrated on 28 February in
  other years. The starter template has a static code (BDAY15): change it to your own.
- **Custom event (API).** Set up once per event name (for example `loyalty.tier_upgraded`). Each
  `POST /v1/events` with that name for a known contact starts a run; `variables`
  (`{"body.3": "Gold"}`) fill the template slots, falling back to the template's own values.
- Normal rules still apply: consent, quiet hours and the daily frequency cap (a birthday wish
  can be held back by the cap if the customer had other marketing messages that day).

## Repeat-purchase and feedback journey notes

- Five more playbooks (P2), each one wait and one template from the template library:
  review request (3 days after delivery), feedback survey / NPS (7 days after delivery),
  cross-sell (10 days after shipping), replenishment (30 days) and win-back (75 days).
- Setup's "Create the templates" uses the library draft when the playbook has no starter of its own.
- Cross-sell, replenishment and win-back stop when the customer orders again, prepaid or COD
  (`order.cod_created` now also counts as a goal event). `max_enrollment_age` is longer than each
  wait, because it also limits how long an enrollment may run.
- Not built yet: birthday, back-in-stock and price-drop journeys need new triggers (a birthday
  field and daily schedule, inventory and price webhooks).

## AI assistant notes

- Settings at `/w/<slug>/ai`: switch on, name, tone, extra instructions, handover message, daily caps,
  a knowledge base (FAQ / policy / info, with five starter entries to edit) and a "Try it" box that
  sends nothing. Needs `ai.manage` (owner, admin, marketer, support).
- Which messages it answers: free-text WhatsApp messages that no keyword, button or journey handled
  (`replies.ts` queues an `ai_tasks` row). Messages within 8 seconds of each other are answered
  once (the newest task wins, older ones become `merged`). The worker task `ai-replies` runs about
  9 seconds after the webhook; `ai-replies-sweep` catches anything left every minute.
- It stays quiet when the 24-hour window is closed, the chat is paused, a team member replied in
  the last 30 minutes, or the workspace or per-customer daily cap is reached.
- Context per reply: system prompt (brand, tone, rules, knowledge up to 60k characters, products),
  cached; the customer's first name, up to 30 memories, last 3 orders with shipping status, extra
  knowledge found by full-text search; the last 20 turns of the chat.
- Memory: the model returns up to 5 lasting facts per reply (`contact_memories`); facts that look
  like phone numbers, emails, addresses or card details are dropped. The team can add or forget
  facts from the inbox. Erasing a contact deletes them.
- Handover: asking for a person (English, Hindi, Hinglish) is caught by a rule without a model call;
  the model can also hand over (refunds, complaints, unsure). The chat is paused for 24 hours, a
  notification goes to owners, admins and support, and the inbox shows it under "Needs a person".
- Provider: `AnthropicResponder` (structured JSON output, prompt caching, low effort, server-side
  fallback on refusal). Errors are stored on the task as `failed` with the reason; nothing is sent.
  Without `ANTHROPIC_API_KEY` the `DemoResponder` answers order and FAQ questions by rule.

## Webhook notes

- **Settings → Webhooks** (owner, admin, developer): add an HTTPS endpoint (port 443/8443, public address), choose events, and copy the signing secret, which is shown once and stored encrypted in the credential vault. The endpoint page lists recent deliveries and offers **Send test event** (`ping`), **Rotate signing secret** (the old secret also signs for 24 hours), **Pause/Resume**, **Remove** and **Replay** for failed deliveries (one, or all).
- Every request is a POST of `{id, type, api_version, created_at, workspace_id, livemode, data: {object}}` with `Nudgely-Webhook-Id` (the event id, stable across retries and replays: dedupe on it), `Nudgely-Webhook-Timestamp` and `Nudgely-Signature: t=…,v1=…` (HMAC-SHA256 of `t.body`; reject if more than 5 minutes old). `livemode` is false while the workspace uses the test store or the sandbox number.
- Events come from `domain_events` (`webhooks_at` marks the fan-out). Migration 025 adds `consent.granted/withdrawn` to the consent trigger and the COD events to a trigger on `cod_confirmations`; replies emit `inbound.*`. An endpoint only gets events from after it was created.
- The worker's `webhooks-deliver` task (queue `webhooks`, minute sweep) sends due deliveries, at most `max_in_flight` (5) at a time per endpoint, with a 10 s timeout and no redirects. Retries: 30 s, 2 min, 5 min, 15 min, 30 min, 1 h, 2 h, 3 h, 4 h, 5 h, 8 h (±20%), Retry-After honoured up to an hour; after the 12th attempt the delivery goes to the dead-letter list for 30 days.
- SSRF guard: the URL check refuses private hosts, and the worker checks the DNS answer when it connects, so a name that resolves (or re-resolves) to a private address is refused. `WEBHOOKS_ALLOW_PRIVATE_NETWORK=1` lifts this for local development only (web and worker); with a self-signed receiver also set `NODE_EXTRA_CA_CERTS` for the worker.
- The audit log records endpoint settings changes and replays, not the health counters updated on every attempt.
- Not yet: owner email when an endpoint is paused (needs the system email provider), event types for orders in general and journeys, and an API to manage endpoints.

## Background jobs and RFM notes

- `packages/jobs` defines each task with the queue, concurrency key and retries from doc 04 §7,
  plus cron schedules. Payloads are ids only and re-validated on receipt. `apps/worker` runs them
  in-process (`LocalRunner`): per-queue limits, one run per key at a time, duplicate enqueues
  dropped, exponential-backoff retries. Queued work is in memory; every task today is a
  recompute that the next sweep finds again.
- Schedules: `segments-due-sweep` every 5 min (dynamic segments past `refresh_minutes`, default 60) and `rfm-nightly` at 02:30 IST. Each slot is claimed in `job_schedule_claims`, so several
  worker instances never double-run it, and a slot missed during downtime still runs once
  (within 10 min / 12 h).
- Cross-tenant discovery uses SECURITY DEFINER sweeps that return ids only
  (`app.due_segments`, `app.workspaces_with_orders`, migration 018); each task then works inside
  `withWorkspace()` as actor `system`.
- RFM (Audience → RFM): scores 1–5 over the last 365 days, ten named groups with counts and
  revenue share, a low-confidence notice under 200 customers, "Create segment" per group and a
  "Work it out now" button (once per 5 min). The same run reconciles each contact's order totals.
  On 200,000 contacts / 480,000 orders locally: ~14.6 s for the first run, ~3 s when little
  changed. Nested-loop joins are switched off for that transaction: with stale statistics right
  after bulk inserts, one plan took over 5 minutes.
- Run the worker locally:
  `DATABASE_URL_WORKER=postgres://nudgely_app:…@localhost:5432/nudgely WORKER_HEALTH_PORT=3002 pnpm --filter @nudgely/worker dev`

## Billing and wallet (Settings → Billing)

Brands pay Nudgely for plans and wallet top-ups (migration 050, `packages/db/src/billing.ts`). Prices and limits are hypotheses (doc 13 §3) and GST treatment needs a CA's sign-off.

- **Plans**: Starter ₹2,499, Growth ₹5,999, Scale ₹14,999 a month (yearly = 10 months) + 18% GST, with message (MMH), contact and seat limits shown as meters. Each period is paid up front through a **Razorpay payment link on Nudgely's own account** (`NUDGELY_RAZORPAY_KEY_ID`/`_SECRET`, not the stores' keys). A payment counts only when Razorpay's API says the link is paid: checked when the brand comes back and by the worker every 5 minutes, so no webhook is needed. Without keys, `ENABLE_SANDBOX_CHANNEL=1` shows a test payment page.
- **Changes**: upgrades charge only for the days left in the period (credit for the unused old plan); smaller plans and yearly→monthly start at the next renewal and can be undone; cancelling keeps the plan to the period end.
- **GST invoices**: billing details (legal name, address, optional GSTIN with checksum check; the GSTIN's state is the place of supply) are needed before paying. Every payment issues a numbered tax invoice (`NDG/2627/000001`, one series per financial year, `app.next_invoice_seq`) with CGST+SGST or IGST, SAC, amount in words, printable from the browser. Seller details come from `LEGAL_*` and `BILLING_*`.
- **Wallet**: top-ups from ₹1,000 + GST land in the append-only wallet ledger with their own invoice. Nothing debits the wallet yet (overage billing comes later).
- **Spend**: this month's Nudgely charges, GST on them, and an estimate of Meta's WhatsApp fees (paid messages × planning rates) on three separate lines; Meta bills the brand directly.
- **When nobody pays** (hourly worker job): reminders 7 days and 1 day before the trial or period ends. Trial ended: marketing pauses at once, everything after 3 days. Paid period ended: the plan shows as overdue, marketing pauses after 7 days and everything after 14. "Marketing pauses" means the worker refuses marketing WhatsApp and email messages and campaign review blocks scheduling, while order updates still go. Paying lifts the hold at once. A console suspension always wins.
- **Who**: only the owner pays or changes billing; admins see it read-only.
- **Later**: card/UPI autopay mandates, Shopify Billing for App Store installs, and debiting the wallet for usage beyond the plan.

## Platform console (`/admin`)

Nudgely is public: anyone signs up and creates a workspace per brand. The people who run Nudgely get a separate console at `/admin` (404 for everyone else). Four staff roles:

| Role      | Sees                             | Can do                                                                  |
| --------- | -------------------------------- | ----------------------------------------------------------------------- |
| Owner     | Every brand, revenue (MRR), team | Add/remove staff, assign brands to sales, suspend/reactivate, audit log |
| Developer | Every brand, system health       | Open any brand's dashboard to debug                                     |
| Sales     | Only brands assigned to them     | Open those brands' dashboards to help set up                            |
| Support   | Every brand                      | Read only                                                               |

- **First owner**: put your email in `PLATFORM_OWNER_EMAILS`, sign up normally, open `/admin`. It works only while no owner exists (checked in Postgres); after that owners add people on **Nudgely team** (they sign up first).
- **Opening a brand** needs a written reason. The staff member joins as an admin marked **Nudgely team** on the brand's Team page, the brand's own audit log records it as a `platform_admin` action, and the console shows a dark banner with a way back.
- **Setup progress**: every brand shows the six guided-setup steps (store, WhatsApp number, consent notice, first journey, Meta approval, first message) as dots with "3/6 · Next: …", worked out from the brand's data exactly as its wizard does (`app.staff_setup_facts`, migration 049). Filters **Setting up** and **Stuck in setup** (not finished three or more days after sign-up); the overview shows a banner when any brand is stuck. The brand page lists each step with notes (test store or test number, waiting for Meta, first delivery time) and **Open setup wizard**: with a reason, a developer, owner or the brand's sales person joins the brand as **Nudgely team** and lands on its wizard at the step it is on. Support sees the same, read only.
- **Suspending** stops every send at once (checked in the worker before each WhatsApp call; running campaigns pause), and the brand sees a notice. Reactivating returns it to paying or trial.
- **Security**: all console reads and writes go through `SECURITY DEFINER` functions owned by `app_staff`, a NOLOGIN role no login is a member of (migration 041). Each function checks the caller's level and, for sales, the assignment. Every write goes to the append-only `platform_audit_logs`.
- **Two-step sign-in is required for staff.** The first visit to `/admin` sends a staff member to **Two-step sign-in** (`/account/security`) to set up an authenticator app (QR code, 10 backup codes). After that the console asks for a code once per session, at most every 12 hours, however they signed in (password, Google or a trusted device). Five wrong codes sign the session out. Staff cannot turn it off. `PLATFORM_STAFF_2FA=off` skips this for local testing only (ignored in production unless `APP_ENV=test`).

## Going-live notes

- **Deploying**: `docs/DEPLOY.md` walks through one Ubuntu VPS: PostgreSQL, Node 22, PM2 (`deploy/ecosystem.config.cjs`), Nginx with HTTPS (`deploy/nginx/`), nightly backups with an off-server copy (`deploy/backup.sh`) and a monthly restore drill (`deploy/restore-check.sh`). `pnpm setup:local -- <admin url> --production --app-url=https://app.… --link-url=https://go.…` writes production settings files (mode 600) with placeholders for the keys to add. `deploy/update.sh` backs up, pulls, migrates, builds and reloads.
- **Error alerts**: set `ALERT_WEBHOOK_URL` (a Slack or Discord incoming webhook, https only). Server errors in web and ingress (`src/instrumentation.ts`, Next's `onRequestError`) and worker errors (a job that failed for good, a failed schedule, an unhandled rejection) post one line: source, route or task, error type and a short message. The same alert is sent at most once per 10 minutes and at most 30 an hour per process; sending never blocks or throws (`@nudgely/core/alerts`).
- **Email verification**: on in production (`AUTH_REQUIRE_EMAIL_VERIFICATION` overrides). Unverified users can sign in and look around. They cannot connect WhatsApp or Razorpay, schedule or resume a campaign, turn on a journey, or reply in the inbox: the action explains why. A banner offers **Send a new link** (at most once a minute). Google sign-ins arrive verified.
- **Legal pages**: `/privacy`, `/terms` and `/refund-policy` are public, linked from the login and sign-up pages, and filled in from `LEGAL_*` settings. They are a starting draft written for this product (DPDP Act 2023, the services we pass data to, retention, grievance officer); have a lawyer review them.

## Auth notes

- Sign-up/login: email + password (12–128 chars, breached-password check, scrypt) and Google when
  `GOOGLE_CLIENT_ID` is set. Better Auth rate-limits auth endpoints.
- Two-step sign-in (authenticator app codes, RFC 6238) for every user: **Two-step sign-in** in
  the sidebar or on the workspaces page. Sign-in then asks for a code (or a backup code), with
  "trust this device for 30 days". Secrets and backup codes are encrypted by Better Auth
  (`auth_two_factors`, migration 043). Google sign-ins skip the code at login; the console asks
  for one anyway.
- System email (verification, password reset, invitations) goes through Resend when
  `RESEND_API_KEY` and `MAIL_FROM` are set (SES vs Resend is still OD-18; the mailer is one file).
  Without them, development prints emails to the server log and production refuses to send.
- Invitations are single-use, expire in 7 days, store only a sha256 of the token, and must be
  accepted by the invited email. The link is also shown once to the inviter.
- Team: owners/admins change roles and remove members (never the owner); anyone else can leave.
  Removal takes effect on the member's next request. Every change lands in the audit log.
- Not yet: step-up re-authentication before role changes (doc 10 §5.2), ownership transfer.
