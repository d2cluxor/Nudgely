# 09 — UI/UX and Design System

Owner team: UX Designer + Design-Systems Engineer + AI Engineer (UX & AI team).
Status: planning document, 15 Dec 2026. **Nothing in this document is built.** Every screen, component and token below is a plan. Words like "will" and "planned" are used on purpose.

Binding inputs: `docs/00-assumptions-and-decisions.md` (doc 00) and `research/research-digest.md` (the digest). Competitor facts are cited as `[DIGEST §x][TAG]`. External rules that are not in the digest (Meta, Shopify, TRAI/DLT, DPDP Act 2023, WCAG) are tagged `[EXT-VERIFY]`. Prices are `HYPOTHESIS`. Effort and time numbers are `ESTIMATE`.

Product working name: **PLATFORM** (placeholder; doc 00 §1). No competitor brand name appears in any UI string.

---

## Contents

1. Design principles
2. Roles and what they see
3. Information architecture and sitemap
4. Navigation model and global UI
5. Screen inventory — app (about 50 screens)
6. Screen inventory — admin console (15 screens)
7. Onboarding wizard (step by step, time budget, M1/M2)
8. Journey canvas UX
9. Template builder with WhatsApp preview and limits
10. Campaign builder with dry-run audience and cost
11. Contact profile and timeline
12. Analytics screens
13. Billing and wallet screens
14. Developer settings (API keys, webhooks, delivery log, replay)
15. Design tokens (colour with computed WCAG ratios, type, spacing, radius, shadow, motion)
16. Component library (shadcn/ui based)
17. Accessibility checklist
18. Internationalisation (English first, Hindi later)
19. Copy and tone guide
20. Competitor UX lessons (digest only)
21. New tables requested
22. Challenges to doc 00
23. Open questions for the owner

---

## 1. Design principles

These seven principles settle arguments during design reviews. When two principles conflict, the one higher in the list wins.

1. **Money and consent are never surprises.** Any action that sends messages, spends wallet money, or touches consent shows the audience size, the cost estimate, and who pays (Meta directly or our wallet) *before* the user confirms. The digest lists "billing opacity" as one of the top two complaints in the category [DIGEST §15][CONFIRMED]. We design against that complaint from day one.
2. **Show the real state, not a hopeful one.** If a template is waiting for Meta approval, the journey says "Armed — waiting for Meta approval", not "Live". If a figure is estimated, it says "estimate". If a report uses last-click attribution, the label says so on the chart itself.
3. **Prebuilt first, blank canvas second.** Most Indian D2C merchants want abandoned cart and COD flows working today. Every builder opens on a gallery of playbooks; the empty canvas is one click away but not the default.
4. **One screen, one job.** A screen has one primary action button. Secondary actions sit in a menu. This keeps the UI calm for small teams where one person does marketing, support and operations.
5. **Recoverable by default.** Destructive actions have undo (soft delete for 30 days) or a typed confirmation. Journeys and templates are versioned. Webhooks can be replayed.
6. **Same power on every plan.** Plans differ by volume, not by locking API, webhooks or RBAC (doc 00 §5). The UI must never show a padlock on API, webhooks, branching or roles. Volume limits show as meters, not padlocks.
7. **Accessible and bilingual-ready from the first commit.** WCAG 2.2 AA is a release gate, and every string goes through `next-intl` from day one even though only English ships in P1.

---

## 2. Roles and what they see

doc 00 says `roles` is enum-backed and RBAC is on all plans. Architecture owns the final enum. The UX team proposes the following role set so the screen inventory can mark visibility. If Architecture picks different names, only this table changes.

| Role (proposed enum value) | Who it is for | Can do | Cannot do |
|---|---|---|---|
| `owner` | Founder / brand owner. Exactly one per workspace; transferable. | Everything, including billing, delete workspace, transfer ownership, approve AI and MCP launches (P2). | — |
| `admin` | Senior marketer or ops lead | Everything except delete workspace, transfer ownership, change plan. | Billing plan changes |
| `marketer` | Campaign and journey builder | Contacts, segments, templates, campaigns, journeys, analytics. Send campaigns within the workspace's send-approval rule. | Team, billing, developer settings, consent overrides |
| `agent` (P2) | Support agent in shared inbox | Inbox, contact profile (masked by default), quick replies, AI copilot. | Campaigns, journeys, exports |
| `developer` | In-house or agency developer | API keys, webhooks, delivery log, replay, read access to templates and journeys. | Send campaigns, billing |
| `analyst` | Read-only viewer, investor, agency reporting | Read all reports and lists; phone/email masked. | Any write; exports of raw PII |
| `billing` | Finance person | Plan, wallet, invoices, usage. | Messaging, contacts |

Rules the UI will enforce (server also enforces; UI hiding is never the only control):

- Phone numbers and emails are **masked** (`+91 98•••••210`) for `analyst` and `agent` unless the workspace turns on "Agents can see full contact details". Unmasking is logged to `audit_logs`.
- A workspace setting **"Require approval for campaigns above N recipients"** (default off; suggested N = 10,000) makes a `marketer` campaign wait for `owner`/`admin` approval. This is useful for agencies.
- Screens a role cannot use are **removed from navigation**, not shown greyed. Deep links to them return a friendly "You don't have access — ask an owner or admin" page that names the workspace owner.

---

## 3. Information architecture and sitemap

### 3.1 Top-level IA

The app has nine top-level areas. Order follows how often a typical merchant uses them after setup.

1. **Home** — checklist while onboarding, then a daily summary.
2. **Journeys** — automated flows (abandoned cart, COD, welcome…).
3. **Campaigns** — one-time broadcasts.
4. **Audience** — contacts, segments, consent and suppression.
5. **Templates** — WhatsApp templates (and email templates).
6. **Inbox** — P1: a read-only "Replies" log of button replies and opt-outs; P2: full shared inbox.
7. **Analytics** — overview, attribution, delivery, costs.
8. **Settings** — workspace, channels, store, team, compliance, billing, developer.
9. **Help** — docs, status page, contact support (support SLA per doc 13; this doc does not restate it).

### 3.2 App sitemap (Mermaid)

```mermaid
flowchart LR
  ROOT((PLATFORM app)) --> AUTH[Auth]
  ROOT --> HOME[Home]
  ROOT --> JRN[Journeys]
  ROOT --> CMP[Campaigns]
  ROOT --> AUD[Audience]
  ROOT --> TPL[Templates]
  ROOT --> INB[Inbox]
  ROOT --> ANL[Analytics]
  ROOT --> SET[Settings]

  AUTH --> A1[Sign up] & A2[Sign in] & A3[Reset password / verify email] & A4[Accept invitation] & A5[Create workspace] & A6[Onboarding wizard] & A7[Shopify install landing]

  HOME --> H1[Home dashboard + setup checklist]
  HOME --> H2[Notifications]

  JRN --> J1[Journeys list]
  JRN --> J2[Playbook gallery]
  J1 --> J3[Journey canvas editor]
  J3 --> J4[Version history + diff]
  J3 --> J5[Journey monitor / enrollments]
  J5 --> J6[Enrollment detail]

  CMP --> K1[Campaigns list]
  K1 --> K2[Campaign builder + dry run]
  K1 --> K3[Campaign report]

  AUD --> C1[Contacts list]
  C1 --> C2[Contact profile + timeline]
  C1 --> C3[Import contacts]
  AUD --> C4[Segments list]
  C4 --> C5[Segment builder]
  AUD --> C6[Consent and suppression]
  AUD --> C7[Data requests / erasure]

  TPL --> T1[Templates list]
  T1 --> T2[Template builder + preview]
  T1 --> T3[Template detail + versions]
  TPL --> T4[Email templates P1]

  INB --> I1[Replies log P1]
  INB --> I2[Shared inbox P2]
  I2 --> I3[Conversation + AI copilot P2]
  INB --> I4[AI assistant setup P2]
  INB --> I5[AI approvals queue P2]
  INB --> I6[AI conversation review P2]

  ANL --> N1[Overview]
  ANL --> N2[Attribution]
  ANL --> N3[Delivery and failures]
  ANL --> N4[Costs]
  ANL --> N5[Exports]

  SET --> S1[Workspace general]
  SET --> S2[Channels overview]
  S2 --> S3[WhatsApp account]
  S2 --> S4[Email domain]
  S2 --> S5[SMS / DLT P2]
  SET --> S6[Store connection]
  SET --> S7[Team and roles]
  SET --> S8[Compliance and consent]
  SET --> S9[Audit log]
  SET --> S10[My profile and notifications]
  SET --> BIL[Billing]
  BIL --> B1[Plan and subscription]
  BIL --> B2[Wallet and ledger]
  BIL --> B3[Usage and charges]
  BIL --> B4[Invoices]
  BIL --> B5[Change plan / checkout]
  SET --> DEV[Developer]
  DEV --> D1[API keys]
  DEV --> D2[Webhook endpoints]
  D2 --> D3[Endpoint detail + delivery log]
  D3 --> D4[Delivery detail + replay]
  DEV --> D5[Dead-letter queue]
  DEV --> D6[Connected AI apps / MCP P2]
```

### 3.3 Admin console sitemap (Mermaid)

The admin console is a separate route group (`/admin`) on a separate subdomain, behind `admin_users` with SSO + mandatory 2FA. It never shares a session cookie with the merchant app.

```mermaid
flowchart LR
  ADM((Admin console)) --> AD1[Admin sign-in SSO+2FA]
  ADM --> AD2[Ops dashboard]
  ADM --> AD3[Workspaces]
  AD3 --> AD4[Workspace detail]
  AD4 --> AD5[Support view-as read-only]
  ADM --> AD6[Users search]
  ADM --> AD7[Plans and pricing config]
  ADM --> AD8[Billing ops: wallet adjustments, refunds]
  ADM --> AD9[Feature flags]
  ADM --> AD10[Provider health: Meta, email, SMS, queues]
  ADM --> AD11[Webhook and DLQ ops]
  ADM --> AD12[Compliance and abuse queue]
  ADM --> AD13[Data requests ops DPDP]
  ADM --> AD14[Playbook library editor]
  ADM --> AD15[Admin audit log]
```

### 3.4 URL conventions

- Workspace-scoped routes: `/w/[workspaceSlug]/journeys/[journeyId]`. The slug is in the URL so links shared in Slack/WhatsApp open the right workspace for agency users with many workspaces.
- Locale is **not** in the URL in P1 (cookie-based via `next-intl`), because the app is authenticated and not indexed. Marketing site uses `/en` and later `/hi`.
- Every list screen keeps filters in the query string (`?status=active&channel=whatsapp`) so a filtered view can be bookmarked and shared.

---

## 4. Navigation model and global UI

### 4.1 Layout shell

- **Left sidebar (desktop ≥1024px):** workspace switcher at top, nine areas, collapsible to icons (state saved per user). Bottom: Help, user menu.
- **Top bar:** page title + breadcrumb, global search / command palette trigger (`Ctrl/⌘ + K`), notifications bell, and a **health pill**.
- **Health pill:** one small status chip that summarises what can block sending: WhatsApp number quality, template approvals pending, wallet low (only if a wallet-billed channel is on), store sync paused, webhook endpoint failing. Green "All systems normal" or amber/red with a count. Clicking opens a popover with each issue and a "Fix" link. This exists because the most damaging failures in this category are silent (number quality drops, webhook disabled). Interakt's documented auto-disable after 5 webhook failures with no retries [DIGEST §3][CONFIRMED] is exactly the kind of silent failure we want to surface loudly.
- **Trial banner:** during the 14-day trial (doc 00 §4), a thin banner shows "Trial: 9 days left · Choose a plan". Never blocks work.
- **Tablet (768–1023px):** sidebar becomes a drawer. **Mobile (<768px):** bottom tab bar with Home, Journeys, Campaigns, Inbox (P2), More. Mobile is for monitoring and quick actions (pause, approve, read reports), not for building (see §8.9).

### 4.2 Command palette

Built on shadcn `Command` (cmdk). Groups: Navigate, Create (new campaign, new journey from playbook, new template), Search contacts (by phone, email, name — results masked per role), Recent items, Help articles. Keyboard first; also opens from the search icon on touch devices.

### 4.3 Notifications

In-app notification centre (H2) plus email; WhatsApp notification to the owner's own number is a P2 option. Events: template approved/rejected, campaign finished, journey paused by the system (e.g., template disabled by Meta), wallet low, webhook endpoint failing, export ready, AI action waiting for approval (P2), MCP client requested activation (P2). Each event type has per-user channel preferences on S10.

### 4.4 Global patterns

- **Page header:** title, one-line description, primary action at right, secondary actions in an overflow menu.
- **Lists:** TanStack Table with server-side pagination (cursor), column visibility, saved views (P2), bulk actions bar that appears on selection, and a count ("1,24,560 contacts" with Indian digit grouping in `en-IN`).
- **Detail pages:** header with status badge, tabs for sub-areas, right rail for metadata.
- **Side sheets:** for quick edit without losing context (edit contact attribute, view delivery detail).
- **Dialogs:** only for confirmations and short forms. Never stack dialogs.
- **Toasts:** for completed background actions, with "Undo" where possible (5–8 s). Errors never only appear in a toast; they also appear inline.

---

## 5. Screen inventory — app

Legend: **Roles** use the proposed enum (§2). "All" means every role that can see that area. **Phase** per doc 00 §4. Each screen lists Empty / Loading / Error states. "Skeleton" means a shadcn `Skeleton` shaped like the final layout; we do not use full-page spinners.

### 5.1 Auth and onboarding

| ID | Screen and route | Purpose | Key components | Empty / Loading / Error | Roles | Phase |
|---|---|---|---|---|---|---|
| A1 | Sign up `/signup` | Create user account (email + password or Google, per Better Auth in doc 00 §2). | Card form, Google button, password strength meter, terms + privacy checkbox with notice version | Empty: n/a. Loading: button spinner, form disabled. Error: inline field errors; "Email already in use — sign in instead" link; rate-limit message after repeated tries. | Public | P1 |
| A2 | Sign in `/signin` | Authenticate. | Email/password, Google, "Forgot password", optional 2FA step | Error: generic "Email or password is wrong" (no account enumeration); lockout notice with time left. | Public | P1 |
| A3 | Verify email / reset password `/verify`, `/reset` | Confirm email; reset flow. | OTP/link landing, new password form | Error: expired link → "Send a new link" button. | Public | P1 |
| A4 | Accept invitation `/invite/[token]` | Join a workspace with a pre-set role. | Workspace name, inviter, role badge, accept/decline | Error: expired or revoked invite → "Ask {inviter} to resend". Already a member → redirect. | Invitee | P1 |
| A5 | Create workspace `/new` | Name workspace, pick country (India default), timezone (Asia/Kolkata default), currency INR. | Form, slug preview | Error: slug taken → suggestions. | Any signed-in user | P1 |
| A6 | Onboarding wizard `/w/[ws]/setup` | Guided setup to M1 "armed" (see §7). | StepWizard, progress, per-step panels, "Save and exit" | Loading: per-step skeleton. Error: per-step recovery (see §7.5). | `owner`, `admin` | P1 |
| A7 | Shopify install landing `/shopify/install` | Entry point when merchant installs from the Shopify App Store: link the shop to a new or existing workspace. | Shop name, "Create new workspace" / "Link to existing", Shopify Billing notice | Error: shop already linked to another workspace → contact owner of that workspace (name masked) or support. HMAC/OAuth failure → retry. | Shopify store staff | P1 |

### 5.2 Home

| ID | Screen and route | Purpose | Key components | Empty / Loading / Error | Roles | Phase |
|---|---|---|---|---|---|---|
| H1 | Home `/w/[ws]` | During setup: checklist to M1 and M2 plus "what's next". After setup: today's attributed revenue, messages sent, active journeys, issues needing action. | SetupChecklist, KPI tiles (4), "Needs attention" list, recent activity feed, health pill detail | Empty (new workspace): checklist only, with illustration and "Start setup" CTA. Loading: KPI tile skeletons. Error: tile-level error "Couldn't load — Retry", other tiles still render. | All | P1 |
| H2 | Notifications `/w/[ws]/notifications` | All notifications with filters and mark-as-read. | List with type icons, filter chips | Empty: "You're all caught up." Error: retry banner. | All | P1 |

### 5.3 Journeys

| ID | Screen and route | Purpose | Key components | Empty / Loading / Error | Roles | Phase |
|---|---|---|---|---|---|---|
| J1 | Journeys list `/w/[ws]/journeys` | See all journeys with state (Draft, Armed, Live, Paused, Archived), enrolled count, 7-day attributed revenue. | DataTable, StatusBadge, quick pause/resume toggle, "New journey" | Empty: playbook cards for the 8 prebuilt journeys (doc 00 §4) with "Use this". Loading: table skeleton. Error: table-level retry. | `owner`,`admin`,`marketer`; read: `developer`,`analyst` | P1 |
| J2 | Playbook gallery `/w/[ws]/journeys/new` | Pick a prebuilt journey: abandoned cart 1/2/3, COD confirmation, COD-to-prepaid nudge, welcome, browse abandonment, order status/shipping (doc 00 §4). Plus "Start blank". | PlaybookCard (what it does, trigger, number of messages, templates needed, expected setup time), filter by goal | Empty: n/a (global `playbooks` always present). Error: if `playbooks` fail to load, show "Start blank" only, with a retry. | `owner`,`admin`,`marketer` | P1 |
| J3 | Journey canvas `/w/[ws]/journeys/[id]` | Build and edit a journey. | React Flow canvas, node palette, inspector panel, validation panel, outline view, publish bar (see §8) | Empty (blank journey): one Trigger node with "Choose a trigger" prompt. Loading: canvas skeleton with node placeholders. Error: save conflict → "Someone else edited this journey" with compare/overwrite; validation errors listed in panel. | Edit: `owner`,`admin`,`marketer`; read-only: `developer`,`analyst` | P1 |
| J4 | Version history `/…/[id]/versions` | List `journey_versions`, see who published what and when, view a side-by-side diff, restore as new draft. | Version list, VisualDiff (added/removed/changed nodes coloured), AuditDiff for settings | Empty: "Only one version so far." Error: retry. | Same as J3 | P1 |
| J5 | Journey monitor `/…/[id]/monitor` | Live view: enrollments by node, exits by reason, conversions, errors. | Canvas in read mode with per-node counters overlay, enrollment table, error list with "Retry failed steps" | Empty: "No one has entered this journey yet. It will start when {trigger} happens." Loading: counters skeleton. Error: partial data notice with timestamp of last successful refresh. | All journey roles | P1 |
| J6 | Enrollment detail (side sheet) | One contact's path through a journey: each `journey_step_runs` row with time, result, message status. | Vertical stepper, message status chips, "Remove from journey" | Error: step error with provider error code and plain-English meaning. | Journey roles (PII masked per role) | P1 |

### 5.4 Campaigns

| ID | Screen and route | Purpose | Key components | Empty / Loading / Error | Roles | Phase |
|---|---|---|---|---|---|---|
| K1 | Campaigns list `/w/[ws]/campaigns` | All broadcasts with status (Draft, Scheduled, Awaiting approval, Sending, Sent, Cancelled, Failed), audience, spend, attributed revenue. | DataTable, status filters, "New campaign" | Empty: "Send your first broadcast" with 3 example uses (new launch, sale, back-in-stock). Error: retry. | `owner`,`admin`,`marketer`; read `analyst` | P1 |
| K2 | Campaign builder `/…/campaigns/[id]/edit` | Four steps: Audience → Message → Schedule → Review & dry run (§10). | Stepper, SegmentPicker, TemplatePicker, VariableMapper, SchedulePicker, DryRunPanel, CostEstimate, test send | Loading: dry-run calculating state (progress text "Counting eligible contacts…"). Error: dry run fails → can't proceed; shows cause. | `owner`,`admin`,`marketer` | P1 |
| K3 | Campaign report `/…/campaigns/[id]` | Funnel: targeted → sent → delivered → read → clicked → converted; failures by reason; cost; attributed revenue. | Funnel chart, failure-reason table, cost summary, timeline of send progress, "Duplicate" | Empty (scheduled): countdown and "Cancel". Loading: chart skeleton. Error: partial data note. | Campaign roles + `analyst` | P1 |

### 5.5 Audience

| ID | Screen and route | Purpose | Key components | Empty / Loading / Error | Roles | Phase |
|---|---|---|---|---|---|---|
| C1 | Contacts list `/w/[ws]/contacts` | Search and filter contacts; see consent at a glance. | DataTable, filter builder (attribute, consent, tag, segment), ConsentChip columns per channel, bulk add tag/remove from segment/export | Empty: "Contacts appear here when your Shopify store syncs or you import a CSV." Two CTAs. While first Shopify sync runs: progress bar "Syncing customers: 12,400 of ~40,000". Error: search timeout → narrower filter suggestion. | `owner`,`admin`,`marketer`; masked: `agent`,`analyst` | P1 |
| C2 | Contact profile `/…/contacts/[id]` | One customer's full story (§11). | Profile header, consent matrix, timeline, right rail | Empty timeline: "No activity yet." Error: section-level retry. | Same as C1 | P1 |
| C3 | Import contacts `/…/contacts/import` | CSV upload with column mapping and **consent source declaration**. | File drop, preview table, ColumnMapper, consent declaration (purpose, source, notice version, date), dedupe options, summary | Error: per-row error report downloadable as CSV; "Invalid phone" rows skipped, not fatal. Hard stop if user does not declare consent source for marketing purpose. | `owner`,`admin`,`marketer` | P1 |
| C4 | Segments list `/…/segments` | Saved segments with live count and last refresh; prebuilt RFM segments. | DataTable, RFM grid card | Empty: prebuilt RFM segments shown as "suggested" with "Create". Error: count failed → "Count unavailable" chip. | Campaign roles | P1 |
| C5 | Segment builder `/…/segments/[id]` | Build rule groups (AND/OR) over attributes, orders, events, consent; live estimated count. | RuleGroup builder, field picker, operator picker, live count with debounce, sample 10 contacts | Loading: count spinner inside count chip only. Error: invalid rule highlighted inline. | Campaign roles | P1 |
| C6 | Consent and suppression `/…/consent` | View `suppression_list`, opt-out events, add/remove suppressions with reason; view consent counts per purpose. | Tabs: Suppression list, Recent opt-outs, Consent summary (marketing/transactional/service × channel) | Empty: "No suppressed contacts." Error: retry. | `owner`,`admin`; read `marketer` | P1 |
| C7 | Data requests `/…/data-requests` | DPDP data principal requests: access/export, correction, erasure (`erasure_requests`). | Request list with due date, status, action buttons (export, erase with typed confirmation) | Empty: "No requests." Error: erasure job failure with retry and support link. | `owner`,`admin` | P1 |

### 5.6 Templates

| ID | Screen and route | Purpose | Key components | Empty / Loading / Error | Roles | Phase |
|---|---|---|---|---|---|---|
| T1 | Templates list `/w/[ws]/templates` | WhatsApp templates with Meta status (Draft, Submitted, Approved, Rejected, Paused, Disabled), category, language, quality, used-in count. | DataTable, StatusBadge, "Sync from Meta", "New template" | Empty: "Start from a ready template" — starter templates for each playbook. Loading: skeleton. Error: Meta sync failed → banner with last successful sync time. | Campaign roles; read `developer`,`analyst` | P1 |
| T2 | Template builder `/…/templates/[id]/edit` | Create/edit a template with live WhatsApp preview and limits (§9). | Form sections, VariablePicker, ButtonEditor, MediaUpload, WhatsAppPreview (light/dark, Android/iOS frame), LintPanel, Submit | Error: Meta rejection reason shown with suggested fix. | Campaign roles | P1 |
| T3 | Template detail `/…/templates/[id]` | Versions (`template_versions`), status history, where used (journeys/campaigns), performance. | Tabs: Overview, Versions, Usage, Performance | Empty performance: "Not sent yet." | Campaign roles + read | P1 |
| T4 | Email templates `/…/templates/email` | Email channel templates (doc 00 §4 includes email in P1). | Block-based editor (P1: simple sections + HTML import), subject/preheader, preview desktop/mobile, test send | Error: missing unsubscribe link → blocks save for marketing purpose. | Campaign roles | P1 |

### 5.7 Inbox

| ID | Screen and route | Purpose | Key components | Empty / Loading / Error | Roles | Phase |
|---|---|---|---|---|---|---|
| I1 | Replies log `/w/[ws]/inbox` (P1 shape) | Read-only log of `inbound_messages`: button replies, quick replies, STOP/opt-out keywords and what the system did. No reply composer in P1 (doc 00 §4). | Table: time, contact, message, matched rule (e.g., "COD confirmed", "Opt-out"), action taken | Empty: "Customer replies to your messages will show here." Error: retry. | `owner`,`admin`,`marketer` | P1 |
| I2 | Shared inbox `/…/inbox` (P2 shape) | Team inbox for WhatsApp (and later IG). | Three-pane: conversation list, thread, contact/order context; assignment, status, SLA timer, quick replies, 24-hour window indicator | Empty: "No open conversations." Error: realtime disconnected banner with reconnect. | `agent`+ | P2 |
| I3 | Conversation + AI copilot | Agent replies with AI suggestions (doc 15). | Suggestion chips, "Insert" (never auto-send), summary card, order lookup card | Error: AI unavailable → copilot panel collapses with notice; inbox still works. | `agent`+ | P2 |
| I4 | AI assistant setup | Configure support bot: intents, knowledge sources, tone, handoff rules. Created **inactive** (doc 15). | Stepper, knowledge source list, test chat, policy summary | Empty: setup wizard. Error: knowledge crawl errors per URL. | `owner`,`admin` | P2 |
| I5 | AI approvals queue | Actions proposed by AI that need human approval (exchanges, payment links above cap, MCP activations). | Approval cards with diff, amount, customer, policy reason; Approve / Reject with note | Empty: "Nothing waiting for approval." | `owner`,`admin` (configurable) | P2 |
| I6 | AI conversation review | Sample and review bot conversations, flag bad answers, feed evaluation set. | Transcript viewer with redaction, rating, tags | Empty: "No bot conversations yet." | `owner`,`admin` | P2 |

### 5.8 Analytics

| ID | Screen and route | Purpose | Key components | Empty / Loading / Error | Roles | Phase |
|---|---|---|---|---|---|---|
| N1 | Overview `/w/[ws]/analytics` | Headline KPIs and trends. | KPI tiles, line chart, channel split, top journeys/campaigns table, AttributionLabel | Empty: "Reports fill in after your first messages are sent." Loading: skeleton. Error: tile-level. | All except `agent` | P1 |
| N2 | Attribution `/…/analytics/attribution` | Attributed orders and revenue by journey, campaign, template, channel. | Table + bar chart, window selector (from workspace setting), order drill-down | Empty: same as N1. | Same | P1 |
| N3 | Delivery and failures `/…/analytics/delivery` | Message status funnel and failure reasons with fixes. | Funnel, FailureReason table (code, plain meaning, count, fix link) | Empty: "No failures. Good." | Same + `developer` | P1 |
| N4 | Costs `/…/analytics/costs` | Spend by channel, category, campaign; estimated vs actual. | Stacked bars, `message_charges` table, BillingModeLabel | Empty: "No charges yet." | `owner`,`admin`,`billing`,`analyst` | P1 |
| N5 | Exports `/…/analytics/exports` | Request CSV exports (async), download when ready, expiry 7 days. | Export list, status, download | Empty: "No exports yet." Error: failed export with retry. | Report roles (raw PII exports only `owner`/`admin`) | P1 |

### 5.9 Settings — workspace, channels, store, team, compliance

| ID | Screen and route | Purpose | Key components | Empty / Loading / Error | Roles | Phase |
|---|---|---|---|---|---|---|
| S1 | Workspace general `/…/settings` | Name, slug, timezone, default language, brand logo/colour (for email), attribution window, quiet hours default, campaign-approval threshold. | Form sections with save bar | Error: save failure inline. | `owner`,`admin` | P1 |
| S2 | Channels overview `/…/settings/channels` | Cards per channel: WhatsApp, Email, SMS (P2), RCS/IG/Push (P3, shown as "Coming later", not padlocked). | ChannelCard with status, "Connect"/"Manage" | Empty: all "Not connected" with Connect CTAs. | `owner`,`admin`; read `developer` | P1 |
| S3 | WhatsApp account `/…/channels/whatsapp` | Embedded Signup, phone numbers, display name status, quality rating, messaging limit tier, business verification state, billing mode label (`merchant_direct_meta` default). | HealthIndicator, number list, "Add number", "Reconnect", billing mode explainer: "You pay Meta directly, we add nothing." | Empty: Embedded Signup CTA with what-you-need checklist. Error: token expired → "Reconnect" with explanation; quality dropped → guidance. | `owner`,`admin` | P1 |
| S4 | Email domain `/…/channels/email` | Add sending domain, show SPF/DKIM/DMARC DNS records, verify, set from-name and reply-to. | DnsRecordTable with copy buttons, Verify button, status per record | Error: record mismatch shows expected vs found value. | `owner`,`admin`,`developer` | P1 |
| S5 | SMS / DLT `/…/channels/sms` | Enter merchant's DLT entity ID, headers, content templates (doc 00 §2 says merchant's own DLT entity). | Forms, template mapping table | Error: aggregator validation errors. | `owner`,`admin` | P2 |
| S6 | Store connection `/…/settings/store` | Shopify connection status, scopes granted, webhook subscription health, sync status per object (orders, checkouts, customers, products, fulfilments), "Resync". | SyncStatusTable, last event time, reconnect | Error: app uninstalled/token revoked → red banner and journeys auto-paused notice. | `owner`,`admin`,`developer` | P1 |
| S7 | Team and roles `/…/settings/team` | Invite members, change roles, remove, transfer ownership. | Member table, InviteDialog, RoleSelect with role description | Empty: only owner → "Invite your team". Error: seat limit reached → meter and "Upgrade" (volume, not feature). | `owner`,`admin` | P1 |
| S8 | Compliance and consent `/…/settings/compliance` | Notice versions (text + version id), opt-out keywords (STOP, UNSUBSCRIBE, plus Hindi variants later), quiet hours, frequency caps, transactional-consent derivation toggle (doc 00 §6.1, counsel OPEN). | Notice version editor (immutable once published), keyword list, caps form | Error: save errors inline. | `owner`,`admin` | P1 |
| S9 | Audit log `/…/settings/audit` | Read `audit_logs`: actor, action, target, before/after, IP, via (UI/API/MCP). | Filterable table, AuditDiff side sheet | Empty: rare; "No activity in this range." | `owner`,`admin` | P1 |
| S10 | My profile and notifications `/…/settings/me` | Name, password, 2FA, sessions, notification preferences, UI language (P1: English only, Hindi shown as "Coming soon"), theme (light/dark/system). | Forms, sessions list with revoke | — | All | P1 |

### 5.10 Billing

| ID | Screen and route | Purpose | Key components | Empty / Loading / Error | Roles | Phase |
|---|---|---|---|---|---|---|
| B1 | Plan and subscription `/…/settings/billing` | Current plan, billing channel (`direct` Razorpay INR or `shopify` USD), renewal date, usage meters (contacts, MTU, seats). | PlanCard, UsageMeter ×3, "Change plan" | Trial: trial card with days left. Error: payment failed → banner with retry and grace-period date. | `owner`,`billing`; read `admin` | P1 |
| B2 | Wallet `/…/settings/billing/wallet` | Balance, top-up, `wallet_ledger` entries, low-balance threshold. Shown only when a wallet-billed channel is on (doc 00 §5: wallet only for channels we bill). | BalanceCard, TopUpDialog (UPI/bank transfer first), Ledger table, threshold form | Empty: "Your wallet is used only for {channels}. WhatsApp is billed by Meta directly." Error: top-up failed/pending reconciliation states. | `owner`,`billing` | P1 |
| B3 | Usage and charges `/…/billing/usage` | Itemised `message_charges` by day/channel/category/campaign; usage counters. | Filters, table, CSV export | Empty: "No charges this period." | `owner`,`billing`,`admin` | P1 |
| B4 | Invoices `/…/billing/invoices` | Download GST invoices (direct channel); for Shopify channel, link to Shopify billing. | Invoice table, GSTIN form | Empty: "Invoices appear after your first payment." | `owner`,`billing` | P1 |
| B5 | Change plan / checkout `/…/billing/plans` | Compare plans (volume-based), select, pay via Razorpay or approve via Shopify Billing. | PlanComparison, proration preview, checkout | Error: payment gateway error with plain text; Shopify approval declined → stay on current plan. | `owner` | P1 |

### 5.11 Developer

| ID | Screen and route | Purpose | Key components | Empty / Loading / Error | Roles | Phase |
|---|---|---|---|---|---|---|
| D1 | API keys `/…/settings/developer/keys` | Create, label, scope, expire, revoke API keys (`api_keys` with `scopes`, hash + prefix only). | KeyTable (prefix, scopes, created by, last used, expiry), CreateKeyDialog with ScopePicker, SecretReveal (shown once) | Empty: "Create a key to use the REST API" + docs link + curl example. Error: create failed. | `owner`,`admin`,`developer` | P1 |
| D2 | Webhook endpoints `/…/developer/webhooks` | Add endpoints, pick events, signing secret, health. | EndpointTable with success rate (24h), status (Active, Failing, Paused by you), "Add endpoint" | Empty: explainer + sample payload + verify-signature snippets. | Developer roles | P1 |
| D3 | Endpoint detail + delivery log | Per-endpoint `webhook_deliveries`: event, attempt count, HTTP status, latency, next retry time. | Delivery table with filters (status, event type, time), "Send test event", rotate secret, pause/resume | Empty: "No deliveries yet — send a test event." Error: log query failed → retry. | Developer roles | P1 |
| D4 | Delivery detail + replay (side sheet) | See request headers/body, each attempt's response, replay one delivery. | Attempt timeline, CodeBlock (JSON), "Replay now" | Error: replay rejected (endpoint paused) → explanation. | Developer roles | P1 |
| D5 | Dead-letter queue `/…/developer/dead-letters` | `webhook_dead_letters` after retries exhausted; bulk replay by filter. | Table, bulk select, "Replay selected", "Replay all matching filter" with count confirmation | Empty: "Nothing in the dead-letter queue." | Developer roles | P1 |
| D6 | Connected AI apps (MCP) `/…/developer/ai-apps` | See OAuth-connected MCP clients, scopes granted, last activity, revoke; pending activation approvals. | ClientTable, ScopeList, activity log | Empty: "Connect Claude or another AI assistant" with instructions. | `owner`,`admin` | P2 |

### 5.12 P2/P3 placeholders (listed so IA leaves room)

| ID | Screen | Phase |
|---|---|---|
| X1 | Pop-ups and lead capture builder | P2 |
| X2 | A/B test setup and results (inside campaign and journey split node) | P2 |
| X3 | Agency workspace switcher + client overview | P2 |
| X4 | Instagram DM channel | P3 |
| X5 | Web push channel | P3 |
| X6 | RCS channel | P3 |
| X7 | AI voice settings and call log | P3 |
| X8 | Catalog + in-chat payments | P3 |

**Count:** 7 auth + 2 home + 6 journeys + 3 campaigns + 7 audience + 4 templates + 6 inbox + 5 analytics + 10 settings + 5 billing + 6 developer = **61 app screens/sheets** (49 in P1), plus 8 later placeholders.

---

## 6. Screen inventory — admin console

The admin console is for our staff. Admin roles (proposed, stored on `admin_users`): `super_admin`, `support`, `billing_ops`, `compliance`. Every admin action writes to the admin audit log with a required **reason** field. "View-as" is read-only and time-boxed (30 minutes) and the merchant sees a "Support viewed your workspace" entry in their audit log (S9).

| ID | Screen | Purpose | Key components | Empty / Loading / Error | Admin roles | Phase |
|---|---|---|---|---|---|---|
| AD1 | Admin sign-in | SSO + mandatory 2FA, IP allow-list. | SSO button, 2FA | Error: denied with no detail. | All | P1 |
| AD2 | Ops dashboard | Platform health: signups/day, active workspaces, messages/min, queue depth (Trigger.dev), webhook DLQ size, error rates, Meta API error rate. | KPI tiles, sparklines, incident banner control | Loading: skeleton. Error: per-tile. | All | P1 |
| AD3 | Workspaces list | Search by name, slug, shop domain, owner email, WABA ID. | DataTable, plan/billing channel filters, risk flags | Empty search: "No match." | All | P1 |
| AD4 | Workspace detail | Plan, billing channel, usage, channels health, recent errors, members, flags, notes. | Tabs, notes timeline, "Start view-as" (reason required) | Error: partial data notice. | All (billing tab: `billing_ops`) | P1 |
| AD5 | View-as (read-only) | See the merchant UI exactly as owner sees it, read-only, PII masked unless `compliance` grants. | Red persistent banner "Viewing as … read-only · 24:10 left · End" | — | `support`,`super_admin` | P1 |
| AD6 | Users search | Find users across workspaces; lock/unlock account; force sign-out. | DataTable, user detail sheet | — | `support`,`super_admin` | P1 |
| AD7 | Plans and pricing config | Edit global `plans` (limits, INR and USD prices — HYPOTHESIS values), effective dates; changes create a new version, never edit in place. | Form + version list, two-person approval | — | `super_admin` | P1 |
| AD8 | Billing ops | Wallet adjustments (credit/debit with reason) into `wallet_ledger`, refunds, failed payment follow-up, reconciliation mismatches. | Adjustment form with **two-person approval** above a threshold, reconciliation table | Error: ledger write conflict. | `billing_ops` | P1 |
| AD9 | Feature flags | `feature_flags` global, by plan, by workspace (gradual rollout, beta access e.g., AI pilot). | Flag table, targeting rules, audit | — | `super_admin` | P1 |
| AD10 | Provider health | Meta Cloud API, email provider, SMS aggregator (P2): latency, error codes, rate-limit hits; per-WABA quality alerts. | Charts, alert rules | — | `support`,`super_admin` | P1 |
| AD11 | Webhook and DLQ ops | Cross-tenant view of failing endpoints, `inbound_events` backlog, bulk replay for platform-caused incidents. | Tables, replay by incident window | — | `super_admin` | P1 |
| AD12 | Compliance and abuse queue | Workspaces with sudden quality drop, high opt-out rate, spam complaints, imported lists without consent source; actions: warn, throttle, suspend sending. | Queue with evidence, action buttons with reason | Empty: "Queue clear." | `compliance` | P1 |
| AD13 | Data requests ops | Track `erasure_requests` SLA across workspaces, stuck jobs, legal holds. | Table with due-date colouring | — | `compliance` | P1 |
| AD14 | Playbook library editor | Edit global `playbooks` (journey definitions + starter template text), publish new versions. | JSON/visual editor, version list, preview in canvas | — | `super_admin` | P1 |
| AD15 | Admin audit log | Every admin action with reason. Append-only. | Table, export | — | `super_admin`,`compliance` | P1 |

---

## 7. Onboarding wizard

### 7.1 What success means

The prior session estimated onboarding **p50 ≈ 26 minutes** and split the old "live in 30 minutes" idea into two milestones [DIGEST §17][INFERRED — our own estimate]:

- **M1 "Armed":** Shopify connected, WhatsApp number connected, at least one journey (abandoned cart by default) published and active, its templates submitted to Meta. The journey will start sending the moment templates are approved and a trigger happens. This is the part we control.
- **M2 "First message delivered":** the first real message from a journey or campaign reaches a customer with status `delivered` in `message_events`. This depends on Meta template review and on a real shopper abandoning a cart, so we do not control its timing.

**Public claim rule:** marketing site, App Store listing and sales decks must **not** say "live in 30 minutes" or any time claim until beta data (at least 30 onboarded merchants, ESTIMATE of a reasonable sample) shows p50 time-to-M1 under the claimed time. Until then the allowed copy is: "Guided setup you can finish in one sitting" and "We'll tell you the moment your first message is delivered."

### 7.2 Step list and time budget

Time budget is p50 ESTIMATE for a merchant who already has a Facebook Business account and a phone number not registered on the WhatsApp app. p90 is shown to make the long tail visible.

| # | Step | What the user does | What we do in background | p50 | p90 | Skippable? |
|---|---|---|---|---|---|---|
| 0 | Account + workspace | Sign up (A1), create workspace (A5) or arrive from Shopify install (A7). | Create workspace, default settings (Asia/Kolkata, INR, quiet hours 21:00–09:00 HYPOTHESIS default). | 2:00 | 4:00 | No |
| 1 | Connect Shopify | Click "Connect Shopify", approve scopes in Shopify. | Register webhooks, start backfill sync (customers, orders last 12 months, products, checkouts). Show progress but **do not wait** for sync. | 2:00 | 5:00 | No (P1 is Shopify-first) |
| 2 | Brand basics | Confirm store name, category (dropdown), support email/phone, logo (prefilled from Shopify where possible). | Prefill from Shopify shop object. | 1:30 | 3:00 | Partly (logo optional) |
| 3 | Connect WhatsApp | Meta Embedded Signup popup: log in to Facebook, pick/create business portfolio, create/pick WABA, add phone number, verify by OTP, set display name. | Exchange token, store in `provider_credentials` (encrypted), create `channel_accounts`, subscribe to webhooks, fetch quality and limits. | 8:00 | 25:00 | Can "Save and finish later"; M1 not possible without it |
| 4 | Consent and compliance basics | Confirm checkout consent notice text (we show a suggested line for the Shopify checkout), opt-out keywords, quiet hours. | Create first notice version; record actor and time. | 2:00 | 4:00 | No (defaults pre-filled; user confirms) |
| 5 | Choose first journey | Abandoned cart (pre-selected) or COD confirmation. See the flow summary, edit message text in a simple form (not the canvas), confirm first delay (default 30 min, doc 00 §4). | Create journey from `playbooks`, create templates from starter text, run lint. | 4:00 | 8:00 | Can choose "Skip — I'll build my own" (M1 then waits for a manual journey) |
| 6 | Submit templates + preview | Review WhatsApp preview, click "Submit to Meta". Optional: "Preview on my phone" (see §7.4). | Submit templates, store `template_versions`, show status "Submitted". | 3:00 | 6:00 | Preview skippable |
| 7 | Arm the journey | Click "Activate". Plain summary: "When a shopper leaves checkout with a phone number and doesn't order for 30 minutes, we'll send…". | Publish `journey_versions`, set state Armed. **M1 reached.** | 1:00 | 2:00 | — |
| — | Reading, thinking, switching tabs | — | — | 2:30 | 8:00 | — |
| | **Total to M1** | | | **≈26:00** | **≈65:00** | |

After M1 the wizard ends on a **"You're armed" screen** with: what happens next, current template status (live, from Meta webhooks), and a checklist of optional steps that moved to H1:

- Connect email domain (S4) — ~10 min plus DNS propagation.
- Invite team (S7).
- Turn on COD confirmation / welcome journeys (one click each from J2).
- Top up wallet — only if a wallet-billed channel is on.
- Read "How attribution works" (1-minute explainer).

### 7.3 Milestone tracking and celebration

- Event names (product analytics, not merchant analytics): `onb_step_viewed`, `onb_step_completed`, `onb_step_error`, `onb_m1_armed`, `onb_m2_first_delivered`, each with `workspace_id`, step, duration, error code. These feed the beta measurement that decides whether a time claim is allowed (§7.1).
- When M2 happens, the owner gets an in-app toast + email: "Your first abandoned-cart message was delivered to a customer at 14:32." Optionally WhatsApp to owner (P2). No confetti on M1 — M1 is a promise, not a result. A small confetti moment on M2 is fine (respects reduced motion).
- H1 shows a "Time to first message" card: "Armed 2 h ago · Templates: 2 of 3 approved · Waiting for the first abandoned cart."

### 7.4 "Preview on my phone" without an approved template

Before approval, a template cannot be sent as a business-initiated message [EXT-VERIFY: Meta template rules]. Planned approach: we show a QR / `wa.me` link to the merchant's newly connected number with a prefilled text "preview". When the owner sends it, a customer-service window opens and we reply with the rendered content as a free-form session message marked "[Preview]" [EXT-VERIFY: Meta service-window rules and whether this counts as a billable service conversation]. If Meta rules make this unsafe, the step falls back to the on-screen preview only.

### 7.5 Error recovery per step

| Step | Likely failure | UI response |
|---|---|---|
| 1 Shopify | Merchant is staff without app-install permission | "Only the store owner or staff with app permissions can connect. Send this link to them" + copy link. |
| 1 Shopify | Store on a plan or region with restrictions [EXT-VERIFY] | Explain and offer support chat. |
| 3 WhatsApp | Phone number already registered on WhatsApp / WhatsApp Business app | Explain the choices in plain language (use a new number, or migrate/coexistence if Meta supports it for this case [EXT-VERIFY]) with a "Talk to us" option. Do not leave the user at a raw Meta error. |
| 3 WhatsApp | Business not verified → low limits | Continue anyway; show "Your number can message a limited number of customers per day until Meta verifies your business" [EXT-VERIFY exact limits]. Link to verification guide. |
| 3 WhatsApp | Popup blocked / closed | Detect closure; "The Meta window closed before finishing. Try again" + browser popup help. |
| 3 WhatsApp | Display name rejected | Show reason; continue setup — journey can still arm; we notify when name is approved. |
| 5 Journey | Lint fails (e.g., marketing words in a utility template) | Inline fix suggestions; "Fix for me" applies the safe edit. |
| 6 Submit | Meta API error | Keep draft, retry button, status "Not submitted" so M1 is honest. |
| Any | User leaves | Progress saved per step; H1 checklist resumes at the right step; reminder email after 24 h (one only). |

### 7.6 Wizard UX rules

- Left: vertical step list with ticks and time hints ("about 8 min"). Right: the step.
- One primary button per step: "Continue". "Back" always works without losing data.
- Each step has a "Why we need this" expandable line (trust-building, no jargon).
- Show **total time remaining estimate** that updates (e.g., "About 14 minutes left") — estimate, not a promise.
- Mobile: the wizard works on mobile except Embedded Signup may be awkward; show "Best done on a laptop" before step 3 but allow continuing.

---

## 8. Journey canvas UX

### 8.1 Layout

```
┌───────────────────────────────────────────────────────────────────────┐
│ ← Journeys  Abandoned cart 1/2/3   [Draft v4]  Validation: 0 ⚠ 1 ℹ   [Test] [Publish] │
├──────────┬──────────────────────────────────────────────┬─────────────┤
│ Palette  │                 Canvas (React Flow)            │ Inspector   │
│ Triggers │   [Trigger: Checkout abandoned]                │ (selected   │
│ Messages │          │                                     │  node form) │
│ Logic    │   [Wait 30 min]                                │             │
│ Actions  │          │                                     │             │
│ Exit     │   [Condition: ordered?]──yes──[Exit: converted]│             │
│          │          │no                                   │             │
│ Outline  │   [Send WhatsApp: cart_reminder_1]             │             │
│ toggle   │   …                                [minimap][zoom][fit]       │
└──────────┴──────────────────────────────────────────────┴─────────────┘
```

### 8.2 Node types (P1)

| Group | Node | Settings | Notes |
|---|---|---|---|
| Trigger | Shopify event (checkout abandoned, order created, order paid, order fulfilled, fulfilment updated, customer created, product viewed for browse abandonment) | Filters (cart value, COD vs prepaid, tags, first order) | Exactly one trigger per journey in P1. |
| Trigger | Segment entry | Segment picker, check frequency | |
| Trigger | API event | Event name, schema preview | From public REST API. |
| Trigger | Inbound reply | Button payload / keyword | Used by COD confirmation. |
| Logic | Wait (delay) | Duration, or "until time of day", respects quiet hours | |
| Logic | Wait for event | Event + timeout branch | e.g., "wait up to 24 h for reply". |
| Logic | Condition (if/else) | Rule builder (same as segment builder) | Branching available on all plans (principle 6). |
| Logic | Multi-split | Up to 5 branches + "else" | |
| Logic | A/B split | P2 | |
| Message | Send WhatsApp template | Template, variable mapping, consent purpose (auto from template category, editable only to stricter) | |
| Message | Send email | Email template, purpose | |
| Message | Send SMS | P2 | |
| Action | Update contact (tag, attribute) | | |
| Action | Webhook call | URL (from saved endpoints or ad hoc), payload template, timeout, retry | Available on all plans. Interakt limits the webhook node to Advanced/Enterprise [DIGEST §3][CONFIRMED]; we deliberately do not. |
| Action | Create payment link (COD-to-prepaid) | P1 needs payment provider integration — depends on doc 06/integrations; if not in P1, node is hidden and playbook uses a static checkout link. OPEN. | |
| Exit | Goal / Exit | Reason label (converted, opted out, manual) | Journeys also have global exit rules (e.g., "exit if order placed"). |

Limits (HYPOTHESIS, revisit after beta): max 100 nodes per journey, max 10 branches deep, max total wait 90 days.

### 8.3 Interactions

- **Add node:** drag from palette, or click the "+" on any edge to insert (most used on touchpad). "+" opens a searchable mini-palette at that point.
- **Auto-layout:** top-to-bottom layout using dagre (or elkjs) on "Tidy up" and after insert; manual positions are kept unless the user clicks Tidy up.
- **Select & edit:** clicking a node opens the inspector. The node card shows a one-line summary ("Wait 30 min", "Send cart_reminder_1 · Marketing").
- **Undo/redo:** `Ctrl/⌘+Z`, `Ctrl/⌘+Shift+Z`; history of 100 steps in memory; autosave of the draft every 5 s after change (debounced) with "Saved" indicator.
- **Copy/paste nodes** within and across journeys (same workspace).
- **Keyboard:** arrow keys move selection along edges; Enter opens inspector; Delete removes (with undo toast); `?` shows shortcuts.
- **Zoom:** fit view on open; minimap; zoom range 25%–200%.

### 8.4 Validation (lint panel)

Shown live; Publish is disabled while any **error** exists. Warnings allow publish with acknowledgement.

| Severity | Rule example |
|---|---|
| Error | Node not connected; trigger missing; send node without template; variable not mapped; template rejected/disabled; webhook URL not HTTPS. |
| Error | Marketing template in a journey with no marketing-consent check — we add the consent check automatically; the error only appears if the user removed it. |
| Warning | Template still pending Meta approval → journey will be "Armed", not "Live". |
| Warning | First delay under 15 min for cart abandonment (may annoy shoppers still paying). |
| Warning | Two messages within 1 hour to the same contact. |
| Warning | No exit on "order placed" in a cart journey. |
| Info | Estimated messages/day based on last 30 days of triggers and estimated cost (HYPOTHESIS rates per doc 00 §5). |

### 8.5 States and publishing

- **Draft** (editable) → **Publish** creates a new immutable `journey_versions` row.
- Journey state shown to the user: **Draft**, **Armed** (published, waiting on template approval or channel), **Live**, **Paused**, **Archived**. Armed vs Live is computed from template and channel status, not set by the user.
- **Version policy for existing enrollments:** default "Existing customers continue on the version they started; new entries use the new version". Advanced option: "Move waiting customers to the new version where nodes match" (P2).
- **Pause:** stops new sends immediately; enrollments wait; on resume, choose "Continue where they were" or "Skip messages that are now late (older than X)". Default skip-late for cart journeys (a cart reminder 3 days late is spam).

### 8.6 Test mode

"Test" button opens a sheet: pick a test contact (must be a workspace member's own number with consent) or "simulate with sample data". Simulation shows the path the contact would take, with every condition evaluated and every wait shown as "would wait 30 min" (skippable in test). Real test sends require approved templates.

### 8.7 Monitor overlay

In J5, each node shows: entered, currently waiting, sent, failed, converted after this node. Edges thickness ∝ volume (with numeric labels for accessibility — never colour or thickness alone).

### 8.8 Accessible alternative: Outline view

Canvas UIs are hard for screen reader and keyboard users. The **Outline view** toggle renders the same journey as a nested, keyboard-navigable tree (ARIA `tree` role) with the same inspector. Every action possible on the canvas is possible in Outline view (add after, add branch, delete, edit). This is a release gate for the canvas.

### 8.9 Mobile behaviour (view/pause only)

- Below 768 px, J3 opens in **read-only** mode: canvas pan/zoom, tap node to see summary and stats, Outline view available.
- Allowed actions on mobile: **Pause / Resume** (with confirmation dialog stating impact: "12 customers are waiting in this journey. Pausing stops all sends now."), view monitor, view versions.
- Not allowed on mobile: add/edit/delete nodes, publish. A banner says "Editing journeys works on a larger screen."

### 8.10 Performance budget

- 100-node journey renders and is interactive within 1.5 s on a mid-range laptop (ESTIMATE target).
- Use React Flow `onlyRenderVisibleElements`; memoised custom nodes; inspector forms lazy-loaded.

---

## 9. Template builder with WhatsApp preview and limits

### 9.1 Layout

Two columns on desktop: **form on left**, **sticky live preview on right**. On tablet, preview moves into a toggle tab. Preview frame options: Android/iOS, light/dark chat theme, and "with sample values / with variable names".

### 9.2 Form sections

1. **Basics:** template name (auto-slugged to lowercase with underscores, uniqueness checked), category (Marketing, Utility, Authentication), language (English, Hindi, others; one template per language — "Add language" creates siblings).
2. **Header (optional):** None / Text / Image / Video / Document (location header later). Media upload with size/type checks.
3. **Body:** rich text limited to WhatsApp formatting (bold, italic, strikethrough, monospace), variable insertion via **VariablePicker** that inserts `{{1}}` but shows a friendly chip "{{1}} first_name". Each variable needs a **sample value** (required by Meta for review [EXT-VERIFY]) and a **mapping** (contact field, order field, static text, fallback).
4. **Footer (optional):** short text.
5. **Buttons (optional):** Quick reply, Visit website (static or dynamic URL with one variable suffix), Call phone number, Copy offer code. Drag to reorder.
6. **Submit:** lint must pass; shows what happens next ("Meta usually reviews within … " — no time promise; [EXT-VERIFY] Meta review times).

### 9.3 Limits shown live

All WhatsApp limits below are from general knowledge of Meta's template rules and must be checked against current Meta docs before build: **[EXT-VERIFY] for every row.** The UI will read these from a config file (`whatsapp_limits.json`) so they can change without a deploy.

| Field | Planned limit to enforce [EXT-VERIFY] | UI behaviour |
|---|---|---|
| Template name | ≤ 512 chars, lowercase, digits, underscore | Auto-format as user types |
| Header text | ≤ 60 chars, max 1 variable | Counter "42/60" |
| Body | ≤ 1,024 chars | Counter; turns amber at 90%, red over |
| Footer | ≤ 60 chars, no variables | Counter |
| Buttons | Total up to 10; quick-reply and CTA grouping rules; URL buttons ≤ 2; phone ≤ 1 | ButtonEditor disables "Add" with reason |
| Button text | ≤ 25 chars | Counter |
| Variables | Sequential `{{1}}..{{n}}`, not adjacent, not at start/end of body | Lint error with fix |
| Media | Image JPEG/PNG ≤ 5 MB; video MP4 ≤ 16 MB; document PDF ≤ 100 MB | Upload validation |

For context only: Interakt documents its in-flow message limits as 1,024 chars, 3 buttons, 10 list items [DIGEST §3][CONFIRMED] — this is a competitor's product limit, not Meta's template rule, so it does not set our limits.

### 9.4 Preview component (WhatsAppPreview)

- Renders header media/text, body with formatting, footer in muted text, buttons as WhatsApp-style rows, timestamp and ticks.
- Light chat theme colours (preview only, not brand tokens): incoming bubble `#FFFFFF` with text `#111B21` (17.46:1), outgoing bubble `#D9FDD3` with `#111B21` (15.75:1), meta text `#667781` on white (4.65:1), link `#027EB5` on white (4.51:1). Dark preview: bubble `#005C4B` with `#E9EDEF` (6.77:1), incoming `#202C33` with `#E9EDEF` (12.13:1). These approximate WhatsApp's look so the merchant gets a true feel; they are drawn by us, not screenshots, and carry no WhatsApp logo.
- "Show on phone" toggles a device frame. "Copy preview image" exports PNG for sharing with the team.

### 9.5 Lint rules (pre-submission)

| Rule | Severity | Fix offered |
|---|---|---|
| Category Utility but text has promotional words ("sale", "% off", "offer") | Warning — Meta may re-categorise to Marketing [EXT-VERIFY] | "Switch to Marketing" or "Remove promo text" |
| Missing sample values | Error | Highlight field |
| Variable adjacent `{{1}}{{2}}` | Error | Insert space |
| Body starts or ends with variable | Error | Add text |
| Marketing template without opt-out hint | Warning | Add "Reply STOP to unsubscribe" quick reply/footer |
| URL shortener domain in URL button | Warning | Explain risk |
| All caps > 30% | Info | Tone suggestion |
| Hindi template with Latin digits in amount | Info | Optional |

### 9.6 Status lifecycle UI

`Draft → Submitted → Approved | Rejected`; later `Paused` or `Disabled` by Meta for quality [EXT-VERIFY], and category change notices. Each transition comes from Meta webhooks and writes a status history row; the UI shows a timeline. **Rejected** shows Meta's reason code + plain-English meaning + "Edit and resubmit" (creates a new `template_versions` row). Where a template is used in a live journey and becomes Paused/Disabled, the journey goes to **Armed** with a red warning and the owner is notified.

### 9.7 AI entry point (reserved)

A "Draft with AI" button area is reserved in the header of T2 but hidden in P1 by feature flag. P2 behaviour is defined in doc 15 §4.1.

---

## 10. Campaign builder with dry-run audience and cost

### 10.1 Steps

**Step 1 — Audience.** Choose segment(s) to include and exclude, or upload a list (goes through C3 import with consent declaration). Live **eligible count** updates as the user changes selections.

**Step 2 — Message.** Channel (WhatsApp or Email in P1). Pick approved template; map variables; preview with a real contact (search a contact, preview renders with their data, masked per role). Optional UTM parameters auto-added to URL buttons for attribution.

**Step 3 — Schedule.** Send now, or schedule (date + time in workspace timezone; show "That's 10:30 am IST"). Option: "Respect quiet hours" (default on; sends held until window opens). Throughput: "Send speed" auto-set from WhatsApp messaging tier; optional "spread over N hours".

**Step 4 — Review and dry run.** Mandatory. The **DryRunPanel**:

```
Audience
  Selected segments ................................. 48,210
  − No marketing consent on WhatsApp ................ −6,904
  − On suppression list ............................... −312
  − Invalid / non-WhatsApp numbers (last known) ..... −1,120
  − Frequency cap (got a marketing msg in last 24h) . −2,003
  − Quiet hours (held, will send at 09:00) ........... (0 dropped, 0 held)
  = Will receive ..................................... 37,871

Cost estimate (Marketing category, India)
  37,871 × ₹0.86–₹0.99 per message* ............ ₹32,686 – ₹37,598
  Who pays: Meta bills your WhatsApp business account directly.
            We add nothing to Meta's price.
  * Planning rate range. Final rate is set by Meta. [rates are HYPOTHESIS]

Checks
  ✓ Template approved (sale_dec_v2, Marketing, English)
  ✓ Sender quality: Green · Messaging limit: 100K/day
  ⚠ 2,140 contacts also in "Abandoned cart" journey today
```

Rules:
- The dropped-reason list always shows; zero rows can collapse.
- Cost range uses both planning rates from doc 00 §5 (₹0.8631 and ₹0.9926) until the Meta rate card is verified; utility uses ~₹0.145. The footnote always shows while rates are HYPOTHESIS. Rates come from a config table, never hardcoded in UI.
- **Billing mode label:** for `merchant_direct_meta`, text is "Meta bills your WhatsApp business account directly. We add nothing to Meta's price." Never "0% markup" (doc 00 §3). For `platform_wallet` (P3), text shows wallet balance after send and blocks if insufficient.
- Email cost: plan-included volume meter; overage shown if any.
- **Confirm:** button "Send to 37,871 people". For audiences above the workspace threshold, typed confirmation ("type SEND") or approval request flow (§2).
- Test send to self available before confirm.

### 10.2 During and after send

- Progress bar with sent/delivered counts, **Pause** and **Cancel remaining** actions (cancelling never retracts already sent messages — copy says so).
- Report K3 after completion. Cost line shows "estimated" until `message_charges` reconciles with Meta pricing webhooks/analytics [EXT-VERIFY data source], then "actual".

### 10.3 Empty and error states

- No approved templates: Step 2 shows "You need an approved template" + "Create template" (opens T2 in new tab, returns on approval).
- Dry run timeout (very large audience): "Counting is taking longer — we'll notify you when the count is ready", and the user can leave.
- WhatsApp disconnected: blocking error at step 4 with "Reconnect".

---

## 11. Contact profile and timeline

### 11.1 Header

- Name, avatar initials, primary phone (masked per role) and email, location (city/state from Shopify address), first seen, customer since.
- **Key numbers:** orders, total spend (₹ with en-IN grouping), AOV, last order date, RFM segment chip (e.g., "Champions"), COD share (% orders COD).
- **Consent matrix** (ConsentMatrix component): rows = channel (WhatsApp, Email, SMS P2), columns = purpose (marketing, transactional, service). Each cell: Granted / Withdrawn / Unknown, with tooltip showing source, notice version, actor, captured_at, withdrawn_at (from `consents` and `consent_events`). Editing a cell opens a dialog requiring source and reason; withdrawing is one click; granting marketing consent manually requires selecting evidence type (e.g., "Customer asked in chat") and is logged.
- Actions: Add tag, Add to segment (static), Remove from journey, Suppress, Export data (DPDP access), Erase (owner/admin; typed confirmation; creates `erasure_requests`).

### 11.2 Timeline

Reverse-chronological, grouped by day, infinite scroll. Event types and icons:

| Event | Source table | Shows |
|---|---|---|
| Order placed / paid / fulfilled / cancelled | `orders`, `fulfillments` | Order number, amount, payment method (COD/prepaid), items (collapsed), attributed to (journey/campaign) |
| Checkout started / abandoned | `checkouts` | Cart value, items, recovery link status |
| Message sent → delivered → read → clicked / failed | `messages`, `message_events` | Template name, channel, status chips with times, cost line (role-gated), failure reason |
| Reply / button click | `inbound_messages` | Text or button label, matched rule |
| Journey entered / exited | `journey_enrollments` | Journey name, version, exit reason |
| Consent change | `consent_events` | Purpose, channel, from → to, source, actor |
| Profile change | `audit_logs` (contact-scoped) | Field changed, actor |
| AI conversation (P2) | `ai_conversations` | Summary, resolution status, actions taken |

Filters: All, Orders, Messages, Journeys, Consent. Search within timeline. Each row expands into a detail sheet. Timeline loads the last 90 days first, then pages back.

### 11.3 Right rail

Segments (dynamic membership with "why" tooltip showing the rule that matched), active journeys with current step, tags, custom attributes (editable), identities (`contact_identities`: phone, email, Shopify customer ID) with merge suggestion if duplicates (merge is P2).

### 11.4 States

- Loading: header skeleton + 5 timeline row skeletons.
- Erased contact: profile shows "This contact's personal data was erased on {date} at their request." Aggregates remain in reports as pseudonymised (HMAC per doc 00 §6.2).
- Error: section-level retry; header loads independently of timeline.

---

## 12. Analytics screens

### 12.1 Honesty rules (apply to every chart)

1. Every revenue number carries an **AttributionLabel**: "Attributed · last click · 5-day window" (window from workspace setting; default proposed 5 days for click, HYPOTHESIS — doc 00 §4 says last-click within window; the actual default is set in the analytics doc).
2. We never display a ROI multiple as a headline badge without the formula beside it. The digest shows multiple competitors using self-reported ROI figures (Retner "8x–20X / 65X ROAS", BiteSpeed "17x–25x") [DIGEST §2, §6][VENDOR-CLAIM]; ours must be computed and explainable. Our ratio label: "Attributed revenue ÷ message spend".
3. Data freshness stamp on every report ("Updated 4 min ago"). `daily_metrics` rollups are labelled when today's data is partial.
4. Date range up to 13 months with comparison period. Interakt limits reports to 31 days [DIGEST §3][CONFIRMED]; we treat long ranges as a basic expectation.
5. Definitions drawer ("ⓘ How we count this") on every KPI.

### 12.2 Screens

**N1 Overview** — KPI tiles: Attributed revenue, Orders attributed, Messages delivered, Spend (Meta + our channels, label which is estimate), Revenue ÷ spend. Line chart (daily). Channel split. Top 5 journeys and campaigns. COD block: COD orders confirmed via WhatsApp, COD-to-prepaid conversions (counts and %), because COD flows are core to Indian D2C (doc 00 §4).

**N2 Attribution** — table by source (journey/campaign/template/channel) with sent, clicked, orders, revenue, revenue per message; drill to the orders list with each order's touch path (`attribution_touches`, `conversions`).

**N3 Delivery and failures** — funnel sent → delivered → read → clicked, by channel and template; failure reasons table mapping provider error codes to plain English and a fix (e.g., "Not a WhatsApp user", "Template paused by Meta", "Rate limit — we retried", "Quality-related limit"). [EXT-VERIFY] Meta error code list.

**N4 Costs** — from `message_charges`: by day, channel, category (marketing/utility/service), campaign/journey. Estimated vs actual columns. For `merchant_direct_meta`, label "Paid to Meta by you (for your reference)".

**N5 Exports** — async CSV of any report; PII columns included only for `owner`/`admin`.

### 12.3 Chart rules

- Recharts (or Tremor-style wrappers) with the categorical palette in §15.3; max 6 series per chart; above that, group into "Other".
- Every chart has a table toggle ("View as table") for accessibility and copy-paste.
- Tooltips show exact values with en-IN formatting; axes use compact lakh/crore notation in `en-IN` (e.g., "₹12.4L").
- Empty chart state is a sentence, not a flat line at zero.

---

## 13. Billing and wallet screens

### 13.1 Two billing channels

doc 00 §3: `direct` (Razorpay, INR) and `shopify` (Shopify Billing API, USD). The UI decides which flows to show from `subscriptions.billing_channel` (name owned by Architecture).

| Area | Direct (Razorpay, INR) | Shopify (USD) |
|---|---|---|
| Plan change | B5 checkout via Razorpay; GST invoice | Redirect to Shopify charge approval; return URL lands on B1 with result |
| Invoices | B4 lists our GST invoices; GSTIN capture | B4 shows "Billed through Shopify" + link to Shopify admin |
| Wallet (if any wallet-billed channel) | Razorpay/UPI/bank transfer top-up | Shopify usage charges or direct wallet — OPEN (depends on Shopify rules) [EXT-VERIFY] |

### 13.2 Plan and subscription (B1)

- Plan card: name, price (HYPOTHESIS values from `plans`: Starter ₹2,499, Growth ₹5,999, Scale ₹14,999, Enterprise custom), next renewal, billing channel.
- **Usage meters** for contacts, MTU, seats with thresholds (80% amber, 100% red) and what happens at limit (soft limit with grace, never silent sending stops — exact rule owned by pricing doc).
- No feature padlocks (principle 6). The comparison table in B5 lists volumes and support level (doc 13 owns SLA text; B5 links to it rather than restating).

### 13.3 Wallet (B2)

- Shown only when a wallet-billed channel is enabled (doc 00 §5). At P1 launch, WhatsApp is `merchant_direct_meta`, so many merchants will not see a wallet at all. The empty state explains why.
- **Balance card:** balance, "Runs out in about N days at current usage" (ESTIMATE label), low-balance threshold.
- **Top up dialog:** amounts (min ₹1,000 per doc 00 §5; presets ₹1,000 / ₹5,000 / ₹10,000 / custom). Payment method order: **UPI first, then bank transfer (NEFT/IMPS with virtual account), then cards/netbanking.** Show fees transparently: if a convenience fee applies to cards, show it before payment. Rationale: assumed 2% gateway fee (unverified, doc 00 §5) cuts Scale contribution from ~56% to ~31% [DIGEST §17][INFERRED].
- **Ledger:** `wallet_ledger` rows: date, type (top-up, charge batch, refund, adjustment), amount (+/−), balance after, reference (link to invoice or usage batch). Downloadable.
- **States:** top-up pending (bank transfer can take time) shows "Pending — we'll credit when the bank confirms"; failed payment shows reason and "Try UPI instead".
- Auto-recharge: P2.

### 13.4 Usage and charges (B3)

Table of `message_charges` grouped by day; columns: channel, category, count, unit rate, amount, billing mode (Meta-direct vs wallet), estimated/actual flag. Filters and CSV export.

### 13.5 Trial and dunning

- Trial banner (§4.1); at day 12 an in-app card and email "Your trial ends in 2 days. Journeys keep running only on a paid plan." At trial end: journeys **pause** (not delete), banner "Choose a plan to resume".
- Payment failure: 7-day grace (HYPOTHESIS), daily banner, owner/billing emails; at grace end journeys pause. All copy states exactly what will pause and when.

---

## 14. Developer settings

### 14.1 API keys (D1)

- **Create key dialog:** name, environment label (live/test), scopes (checkbox tree grouped by resource: contacts:read/write, events:write, messages:send, templates:read, journeys:read, campaigns:read/write, webhooks:manage, analytics:read), expiry (30/90/365 days/never — "never" shows a warning), optional IP allow-list (P2).
- **Show once:** full key appears once in a SecretReveal with copy button and "I've stored it safely" checkbox before closing. Afterwards only prefix (e.g., `pk_live_7Hc2…`) is shown (doc 00 §6.6: only hash + prefix stored).
- Table: name, prefix, scopes (chips, truncated with "+3"), created by, created at, last used (time + IP country), expiry, Revoke. Revoke requires confirmation and is immediate.
- Code samples panel: curl, Node, Python for "send an event" and "upsert contact".

### 14.2 Webhook endpoints (D2)

- Add endpoint: HTTPS URL, description, event types (checkbox list with sample payload preview per event), signing secret (generated; reveal + rotate with overlap period during which both secrets sign — 24 h, HYPOTHESIS).
- Health columns: success rate 24h, p95 latency, last delivery, status.
- **Status policy (UX view; doc 06 owns the engine):** retries with exponential backoff, then dead-letter (doc 00 §4). An endpoint is **never silently disabled.** If it fails continuously for a long period (e.g., 24 h, HYPOTHESIS), it may be marked **Failing** and we email the developer + owner; deliveries continue to queue to DLQ for replay. Only the user can pause an endpoint. This contrasts with Interakt's auto-disable after 5 failures in 10 min and no retries [DIGEST §3][CONFIRMED], and with Zoko's unsigned webhooks [DIGEST §10][CONFIRMED] — the digest identifies webhook reliability as a low-competition gap [DIGEST §15][CONFIRMED].

### 14.3 Delivery log (D3)

Filterable table of `webhook_deliveries`: time, event type, event ID, status (Delivered, Retrying, Failed → DLQ), attempts (e.g., 3/8), last HTTP code, latency, next retry at. Search by event ID or contact ID. Retention 30 days in UI (HYPOTHESIS; doc 05 owns retention).

### 14.4 Delivery detail and replay (D4)

Side sheet: request headers (signature header shown, secret never shown), JSON body (CodeBlock with copy), each attempt's response code, response body (first 2 KB), latency, error (DNS, TLS, timeout). Buttons: **Replay now** (creates a new attempt with same event ID and a replay flag header so receivers can dedupe), **Copy as curl**.

### 14.5 Dead-letter queue (D5)

Table of `webhook_dead_letters` with reason. Bulk replay: select rows or "Replay all matching filter (2,314 events)" with confirmation; replay respects original order per contact where possible and rate limits to protect the receiver (shown: "Replaying at 10/s, about 4 min").

### 14.6 Signature verification help

Inline snippet (Node/Python/PHP) for HMAC-SHA256 verification, timestamp tolerance, and idempotency guidance. "Send test event" button for each event type.

### 14.7 Connected AI apps (D6, P2)

Lists MCP clients connected via OAuth; per client: name, connected by, scopes, last call, number of pending approvals; Revoke. Activation approvals for anything an AI client creates appear in I5 and as notifications. Details in doc 15 §4.5.

---

## 15. Design tokens

Tokens are CSS variables consumed by Tailwind (shadcn convention: `--background`, `--foreground`, `--primary`, etc.) with semantic names. Hex values below are the source of truth; implementation may store them as HSL for shadcn compatibility. Neutral scale is based on Tailwind's slate; primary is indigo (deliberately not WhatsApp green, so the product does not look like a WhatsApp clone and status-green stays meaningful).

### 15.1 Colour — light theme

Contrast ratios computed with the WCAG 2.x relative-luminance formula (script run during writing; values rounded to 2 decimals). AA thresholds: 4.5:1 normal text, 3:1 large text (≥24px regular or ≥18.66px bold) and non-text UI parts.

| Token | Hex | Use |
|---|---|---|
| `--bg` | `#FFFFFF` | Page background |
| `--surface` | `#F8FAFC` | Cards, sidebar |
| `--surface-2` | `#F1F5F9` | Hover rows, inset areas |
| `--border` | `#E2E8F0` | Decorative dividers only |
| `--border-input` | `#64748B` | Input, checkbox, radio borders (must meet 3:1) |
| `--fg` | `#0F172A` | Primary text |
| `--fg-muted` | `#475569` | Secondary text |
| `--fg-subtle` | `#64748B` | Placeholder, helper text |
| `--primary` | `#4338CA` | Primary buttons, links, focus |
| `--primary-hover` | `#3730A3` | Hover/pressed |
| `--primary-fg` | `#FFFFFF` | Text on primary |
| `--success` / `--success-bg` | `#15803D` / `#F0FDF4` | Delivered, Live, Approved |
| `--warning` / `--warning-bg` | `#B45309` / `#FFFBEB` | Armed, Pending, Low balance |
| `--danger` / `--danger-bg` | `#B91C1C` / `#FEF2F2` | Failed, Rejected, destructive |
| `--info` / `--info-bg` | `#1D4ED8` / `#EFF6FF` | Info banners |
| `--focus-ring` | `#4338CA` | 2px ring + 2px offset |

Computed contrast (light):

| Pair | Ratio | AA normal text | AA large / UI |
|---|---|---|---|
| fg on bg | 17.85 | Pass | Pass |
| fg on surface | 17.06 | Pass | Pass |
| fg on surface-2 | 16.30 | Pass | Pass |
| fg-muted on bg | 7.58 | Pass | Pass |
| fg-muted on surface | 7.24 | Pass | Pass |
| fg-subtle on bg | 4.76 | Pass | Pass |
| fg-subtle on surface | 4.55 | Pass (narrow) | Pass |
| primary-fg on primary | 7.90 | Pass | Pass |
| primary-fg on primary-hover | 9.93 | Pass | Pass |
| primary (link) on bg | 7.90 | Pass | Pass |
| primary (link) on surface | 7.55 | Pass | Pass |
| success on bg | 5.02 | Pass | Pass |
| success on success-bg | 4.79 | Pass | Pass |
| warning on bg | 5.02 | Pass | Pass |
| warning on warning-bg | 4.84 | Pass | Pass |
| danger on bg | 6.47 | Pass | Pass |
| danger on danger-bg | 5.91 | Pass | Pass |
| info on bg | 6.70 | Pass | Pass |
| info on info-bg | 6.16 | Pass | Pass |
| focus-ring on bg | 7.90 | — | Pass |
| border-input (`#64748B`) on bg | 4.76 | — | Pass |
| border-input on surface | 4.55 | — | Pass |
| border (`#E2E8F0`) on bg | 1.23 | — | **Fail — decorative only, never the only boundary of a control** |
| slate-400 `#94A3B8` on bg | 2.56 | Fail | **Fail — do not use for input borders or icons that carry meaning** |

Rule from the table: `fg-subtle` on `surface-2` is not allowed for body text (not computed as passing; avoid). Placeholder text uses `fg-subtle` only on `bg`/`surface`.

### 15.2 Colour — dark theme

| Token | Hex | Use |
|---|---|---|
| `--bg` | `#0B1120` | Page background |
| `--surface` | `#111827` | Cards, sidebar |
| `--surface-2` | `#1E293B` | Hover rows |
| `--border` | `#334155` | Decorative dividers |
| `--border-input` | `#64748B` | Input borders |
| `--fg` | `#F1F5F9` | Primary text |
| `--fg-muted` | `#CBD5E1` | Secondary text |
| `--fg-subtle` | `#94A3B8` | Helper text |
| `--primary` | `#A5B4FC` | Primary buttons, links |
| `--primary-hover` | `#C7D2FE` | Hover |
| `--primary-fg` | `#0B1120` | Text on primary |
| `--success` / `--success-bg` | `#4ADE80` / `#052E16` | |
| `--warning` / `--warning-bg` | `#FBBF24` / `#2A1A05` | |
| `--danger` / `--danger-bg` | `#F87171` / `#2B0B0B` | |
| `--info` / `--info-bg` | `#93C5FD` / `#0C1A3A` | |
| `--focus-ring` | `#A5B4FC` | |

Computed contrast (dark):

| Pair | Ratio | AA normal | AA large / UI |
|---|---|---|---|
| fg on bg | 17.19 | Pass | Pass |
| fg on surface | 16.19 | Pass | Pass |
| fg on surface-2 | 13.35 | Pass | Pass |
| fg-muted on bg | 12.68 | Pass | Pass |
| fg-muted on surface | 11.95 | Pass | Pass |
| fg-subtle on bg | 7.34 | Pass | Pass |
| fg-subtle on surface | 6.92 | Pass | Pass |
| primary-fg on primary | 9.45 | Pass | Pass |
| primary-fg on primary-hover | 12.62 | Pass | Pass |
| primary (link) on bg | 9.45 | Pass | Pass |
| primary (link) on surface | 8.90 | Pass | Pass |
| success on bg | 10.81 | Pass | Pass |
| success on success-bg | 8.55 | Pass | Pass |
| warning on bg | 11.28 | Pass | Pass |
| warning on warning-bg | 10.08 | Pass | Pass |
| danger on bg | 6.81 | Pass | Pass |
| danger on danger-bg | 6.57 | Pass | Pass |
| info on bg | 10.44 | Pass | Pass |
| info on info-bg | 9.51 | Pass | Pass |
| focus-ring on bg | 9.45 | — | Pass |
| border-input `#64748B` on bg | 3.96 | — | Pass |
| border `#334155` on bg | 1.82 | — | **Decorative only** |

Status meaning never relies on colour alone: every StatusBadge has an icon and a word.

### 15.3 Chart palette (categorical)

| Slot | Light (on `#FFFFFF`) | Ratio | Dark (on `#111827`) | Ratio |
|---|---|---|---|---|
| 1 | `#4338CA` indigo | 7.90 | `#A5B4FC` | 8.90 |
| 2 | `#0E7490` cyan | 5.36 | `#67E8F9` | 12.24 |
| 3 | `#B45309` amber | 5.02 | `#FBBF24` | 10.63 |
| 4 | `#BE185D` pink | 6.04 | `#F9A8D4` | 9.78 |
| 5 | `#15803D` green | 5.02 | `#4ADE80` | 10.18 |
| 6 | `#6D28D9` violet | 7.10 | `#C4B5FD` | 9.61 |

All slots exceed 3:1 against their background (non-text graphics requirement). Adjacent series are also distinguished by marker shape or dash pattern, and each chart has a "View as table" toggle. Colour-blind check (deuteranopia simulation) is a design-review step before build; green (5) and amber (3) are never used as the only pair in a 2-series chart.

### 15.4 Typography

- **Font families:** `Inter` (variable) for Latin UI; `Noto Sans Devanagari` for Hindi (loaded only when locale = hi); `JetBrains Mono` for code, IDs and API keys. Loaded via `next/font` with `display: swap` and subsetting.
- **Base size 14px** for dense app UI; 16px for marketing site and onboarding body copy.
- Hindi uses line-height +0.1 over Latin for matras.

| Token | Size / line-height | Weight | Use |
|---|---|---|---|
| `text-display` | 36 / 44 | 600 | Onboarding hero, empty-state hero |
| `text-h1` | 28 / 36 | 600 | Page titles (desktop) |
| `text-h2` | 22 / 30 | 600 | Section titles |
| `text-h3` | 18 / 26 | 600 | Card titles |
| `text-h4` | 16 / 24 | 600 | Sub-sections, dialog titles |
| `text-body` | 14 / 22 | 400 | Default UI text |
| `text-body-lg` | 16 / 26 | 400 | Onboarding, long help |
| `text-sm` | 13 / 20 | 400 | Table cells, helper |
| `text-xs` | 12 / 16 | 500 | Badges, captions (never for essential info alone) |
| `text-kpi` | 32 / 40 | 600, tabular-nums | KPI tiles |
| `text-mono` | 13 / 20 | 400 | Code, IDs |

Numbers in tables and KPIs use `font-variant-numeric: tabular-nums`.

### 15.5 Spacing

4px base. Scale tokens: `0, 2, 4, 6, 8, 12, 16, 20, 24, 32, 40, 48, 64, 80` (px), mapped to Tailwind defaults (`0.5`=2px … `20`=80px). Layout rules: page padding 24px desktop / 16px mobile; card padding 16–24px; form field vertical gap 16px; section gap 32px. Touch targets ≥ 44×44 px on mobile; ≥ 24×24 px minimum anywhere (WCAG 2.2 SC 2.5.8 [EXT-VERIFY wording]).

### 15.6 Radius

| Token | Value | Use |
|---|---|---|
| `--radius-sm` | 4px | Badges, chips |
| `--radius` | 8px | Inputs, buttons (shadcn default base) |
| `--radius-lg` | 12px | Cards, dialogs |
| `--radius-xl` | 16px | Sheets, journey nodes |
| `--radius-full` | 9999px | Avatars, pills |

### 15.7 Shadows (elevation)

| Token | Light | Dark | Use |
|---|---|---|---|
| `--shadow-xs` | `0 1px 2px rgb(15 23 42 / 0.06)` | none (use border) | Inputs |
| `--shadow-sm` | `0 1px 3px rgb(15 23 42 / 0.10), 0 1px 2px rgb(15 23 42 / 0.06)` | `0 0 0 1px #334155` | Cards |
| `--shadow-md` | `0 4px 8px -2px rgb(15 23 42 / 0.10), 0 2px 4px -2px rgb(15 23 42 / 0.06)` | `0 0 0 1px #334155, 0 4px 8px rgb(0 0 0 / 0.4)` | Popovers, dropdowns, journey node selected |
| `--shadow-lg` | `0 12px 24px -6px rgb(15 23 42 / 0.16)` | `0 0 0 1px #334155, 0 12px 24px rgb(0 0 0 / 0.5)` | Dialogs, sheets |

Dark theme relies on surface steps + 1px borders more than shadows.

### 15.8 Motion

| Token | Duration | Easing | Use |
|---|---|---|---|
| `--motion-instant` | 0ms | — | Reduced-motion fallback |
| `--motion-fast` | 120ms | `cubic-bezier(0.2, 0, 0, 1)` | Hover, press, toggles |
| `--motion-base` | 200ms | `cubic-bezier(0.2, 0, 0, 1)` | Popovers, tooltips, accordions |
| `--motion-slow` | 300ms | `cubic-bezier(0.3, 0, 0, 1)` | Sheets, dialogs enter |
| `--motion-exit` | 150ms | `cubic-bezier(0.4, 0, 1, 1)` | Exits (faster than enters) |
| `--motion-emphasis` | 500ms | spring-like | M2 celebration only |

Rules: respect `prefers-reduced-motion` (all transitions → opacity-only or instant; no canvas auto-pan animations; no confetti). No animation loops except loading indicators. Journey canvas zoom/fit animations ≤ 300ms.

### 15.9 Other tokens

- **Z-index:** base 0, sticky 10, dropdown 40, sheet 50, dialog 60, toast 70, command palette 80.
- **Breakpoints:** sm 640, md 768, lg 1024, xl 1280, 2xl 1536 (Tailwind defaults).
- **Icon sizes:** 16 (inline), 20 (buttons), 24 (nav). Icon set: lucide-react (shadcn default). Channel icons are our own simple glyphs; no third-party brand logos inside the app beyond what partner brand guidelines allow [EXT-VERIFY Meta/Shopify brand rules].

---

## 16. Component library (shadcn/ui based)

### 16.1 Base (from shadcn/ui, themed with tokens)

Accordion, Alert, AlertDialog, Avatar, Badge, Breadcrumb, Button, Calendar, Card, Checkbox, Collapsible, Command, ContextMenu, Dialog, Drawer (vaul, mobile), DropdownMenu, Form (react-hook-form + zod), HoverCard, Input, InputOTP, Label, Menubar, NavigationMenu, Pagination, Popover, Progress, RadioGroup, Resizable, ScrollArea, Select, Separator, Sheet, Sidebar, Skeleton, Slider, Sonner (toasts), Switch, Table, Tabs, Textarea, Toggle, ToggleGroup, Tooltip.

### 16.2 Product composites (we build)

| Component | Purpose | Notes |
|---|---|---|
| `AppShell` | Sidebar + top bar + health pill + trial banner | Responsive drawer/bottom tabs |
| `PageHeader` | Title, description, primary + overflow actions | |
| `DataTable` | TanStack Table wrapper: server pagination, sorting, filters, column visibility, bulk actions, sticky header, row skeletons | Keyboard row navigation |
| `FilterBuilder` / `RuleGroup` | AND/OR rule editor for segments and conditions | Shared by C5 and journey Condition node |
| `EmptyState` | Illustration slot, title, one sentence, primary + secondary CTA | |
| `ErrorState` | Inline/section/page variants with retry and support ref ID | |
| `StatusBadge` | Icon + word + colour for every lifecycle (journey, template, campaign, delivery, webhook) | Central mapping file |
| `ConsentChip` / `ConsentMatrix` | Channel × purpose consent display and edit | Tooltip with evidence |
| `KpiTile` | Value, delta vs comparison, sparkline, info drawer | tabular-nums |
| `AttributionLabel` | Standard label for attributed figures | |
| `CurrencyAmount` | ₹ formatting with en-IN grouping (1,24,560), compact (₹12.4L, ₹1.2Cr), USD for Shopify billing | Intl.NumberFormat('en-IN') |
| `PhoneInput` | E.164 with +91 default, validation, masked display | libphonenumber-js |
| `DateRangePicker` | Presets (Today, 7d, 30d, This month, custom), comparison | Timezone aware |
| `StepWizard` | Vertical steps, save-and-exit, time hints | Onboarding, import, campaign |
| `WhatsAppPreview` | Template rendering (§9.4) | Light/dark, Android/iOS |
| `EmailPreview` | Desktop/mobile email preview | Sandboxed iframe |
| `VariablePicker` / `VariableMapper` | Insert `{{n}}`, map to data with fallback | |
| `ButtonEditor` | WhatsApp buttons with limits | |
| `LintPanel` | Errors/warnings/info list with "Fix" actions | Template + journey |
| `DryRunPanel` / `CostEstimate` | Audience waterfall + cost range + billing mode label | §10 |
| `BillingModeLabel` | Exact approved wording for who pays | Copy is locked (§19) |
| `UsageMeter` | Volume meter with thresholds | |
| `JourneyCanvas` + `JourneyNode` set | React Flow custom nodes, edge "+" inserter, minimap | §8 |
| `JourneyOutline` | Accessible tree alternative to canvas | §8.8 |
| `Timeline` / `TimelineItem` | Contact profile events | Virtualised |
| `HealthIndicator` | Channel/endpoint health with tooltip | |
| `SecretReveal` | Show-once secret with copy and acknowledgement | |
| `CodeBlock` | Syntax-highlighted JSON/curl with copy | Shiki at build time |
| `AuditDiff` | Before/after JSON diff | |
| `ScopePicker` | API key/OAuth scopes tree | |
| `DnsRecordTable` | Email DNS records with copy and verify status | |
| `ApprovalCard` | AI/MCP/campaign approval with diff and reason | P2 |
| `ChannelIcon` | Our glyphs per channel | |

### 16.3 Storybook and testing

- Every composite has a Storybook story with light/dark, empty/loading/error variants, and Hindi pseudo-locale.
- Automated a11y: `@storybook/addon-a11y` (axe) in CI, failing on serious/critical issues.
- Visual regression on key stories (Chromatic or Playwright screenshots).

---

## 17. Accessibility checklist (WCAG 2.2 AA, release gate)

**Perceivable**
- [ ] Text contrast ≥ 4.5:1 (large ≥ 3:1) — token pairs in §15 verified; new pairs need computed ratio in PR.
- [ ] Non-text contrast ≥ 3:1 for input borders, focus rings, chart marks, icons that carry meaning.
- [ ] Never colour alone: status = icon + word; charts = colour + pattern/label; consent = text label.
- [ ] All images have alt text; decorative images `alt=""`.
- [ ] Charts have "View as table" and a text summary.
- [ ] Content reflows at 320 CSS px wide without horizontal scroll (except data tables, which scroll inside their container, and the journey canvas, which has Outline view).
- [ ] Text resizes to 200% without loss.

**Operable**
- [ ] Every action reachable by keyboard; visible focus ring (2px, `--focus-ring`, 2px offset); focus not obscured by sticky headers (WCAG 2.2 SC 2.4.11).
- [ ] Skip-to-content link.
- [ ] Logical focus order; dialogs trap focus and return focus on close.
- [ ] Journey canvas has full Outline view equivalent (§8.8); drag-and-drop has a non-drag alternative (WCAG 2.2 SC 2.5.7) — "+" inserter and "Move to…" menu.
- [ ] Target size ≥ 24×24 px (SC 2.5.8); 44×44 on mobile.
- [ ] No time limits on forms; session timeout warns 2 min before with "Stay signed in".
- [ ] Reduced motion respected.

**Understandable**
- [ ] `lang` attribute set per locale; Hindi passages inside English UI get `lang="hi"`.
- [ ] Labels on all inputs (not placeholder-only); errors described in text, linked with `aria-describedby`, and summarised at top of long forms.
- [ ] Consistent navigation and naming across screens.
- [ ] Redundant entry avoided (SC 3.3.7): onboarding prefills from Shopify; don't ask twice.
- [ ] Accessible authentication (SC 3.3.8): allow password managers and paste; OTP fields accept paste.

**Robust**
- [ ] Use Radix primitives (via shadcn) for ARIA patterns; no custom ARIA where a native element works.
- [ ] Live regions for async results (dry-run count, save status, toast) with `aria-live="polite"`.
- [ ] Tested with NVDA + Firefox, VoiceOver + Safari (macOS/iOS), TalkBack + Chrome on one Android device before each release of a new major screen.

**Process**
- [ ] axe CI on Storybook and on Playwright page tests for P1 screens.
- [ ] Manual keyboard pass for each new screen in PR checklist.
- [ ] Accessibility statement page published at launch with contact for issues.

---

## 18. Internationalisation (English first, Hindi later)

### 18.1 Phasing

- **P1:** English (`en-IN`) only, but **every string** goes through `next-intl` message catalogues. No hardcoded UI text in components (lint rule: `eslint-plugin-i18next`-style check or custom rule).
- **P2/P3:** Hindi (`hi-IN`) UI. Decision gate: beta merchant demand + a native-speaker reviewer engaged. Machine translation can draft, a human reviews every string.

### 18.2 Technical rules

- Message keys are semantic and namespaced: `journeys.list.empty.title`, not English sentences as keys.
- ICU MessageFormat for plurals and selects: `{count, plural, one {# contact} other {# contacts}}`. Hindi plural rules differ — ICU handles them.
- Numbers and currency via `Intl.NumberFormat('en-IN')` → lakh/crore grouping (1,24,560). Compact notation custom: "₹12.4L", "₹1.2Cr" for `en-IN`; for `hi-IN` use "₹12.4 लाख" (reviewed).
- Dates via `Intl.DateTimeFormat` with workspace timezone (default Asia/Kolkata); store UTC.
- **UI language ≠ template language.** A merchant may use an English UI and send Hindi templates. Template language selection lists Meta-supported language codes [EXT-VERIFY].
- Text expansion: design components to tolerate +40% length (Hindi strings and Devanagari stack height). Buttons never fixed-width.
- Fonts: Noto Sans Devanagari loaded only for `hi`. Test Hinglish (Latin script Hindi) in templates — common in Indian D2C messaging — as normal Latin text.
- Pseudo-locale (`en-XA` style accented + 40% longer) in Storybook and staging to catch hardcoded and clipped strings.
- Server errors return codes, not English sentences; the client maps codes to messages.

### 18.3 Translation workflow

Catalogues in repo (`messages/en-IN.json`, `messages/hi-IN.json`); translation management tool optional later. A PR that adds keys must add `en-IN` values; missing `hi-IN` values fall back to English with a dashboard count of untranslated keys.

---

## 19. Copy and tone guide

### 19.1 Voice

- **Plain, direct, friendly.** Short sentences. The owner and many merchants read English as a second language and use Hinglish; avoid idioms ("ballpark", "touch base"), avoid jargon unless it's the merchant's own vocabulary (COD, RTO, AOV, abandoned cart are fine).
- **Honest about what we control.** Meta approval, delivery and costs set by Meta are not ours; say so.
- **Calm in errors.** Say what happened, why (if known), and what to do next. Never blame the user.

### 19.2 Patterns

| Situation | Pattern | Example |
|---|---|---|
| Empty state | What this is + how it fills + action | "Customer replies to your messages will show here. Start a journey to begin." |
| Error | What happened + next step + reference | "We couldn't reach Meta to submit your template. Your draft is saved. Try again in a minute. (Ref: 7F2A)" |
| Confirmation (destructive) | Exact impact + object name | "Delete 'Diwali sale'? This campaign's report will also be deleted. This can't be undone." |
| Success | Fact + next step | "Template submitted to Meta. We'll notify you when it's reviewed." |
| Waiting on Meta | State + not our timing | "Waiting for Meta's review. This is usually quick but can take longer; we'll tell you as soon as it's done." |

### 19.3 Words to use / avoid

| Use | Avoid | Why |
|---|---|---|
| "Armed", "Live", "Paused" | "Running" for armed journeys | Armed ≠ sending |
| "Attributed revenue (last click, 5 days)" | "Revenue generated", "ROI 20x" | Honest attribution |
| "Meta bills you directly. We add nothing to Meta's price." | "0% markup on Meta rates" | doc 00 §3 forbids until BSP route |
| "Estimate" | "Exact cost" before reconciliation | Rates are HYPOTHESIS |
| "Customers who agreed to marketing messages" | "Your list" | Consent purpose clarity |
| "Opt out", "Unsubscribe" | "Leave" | Clear legal meaning |
| "Contact" | "Lead", "User" (in audience context) | Consistency |
| "Workspace" | "Account", "Org" | Consistency with data model |
| "Journey" | "Flow", "Automation" interchangeably | One word per concept (help docs can mention "flow" as synonym) |
| "Campaign" | "Broadcast" in UI labels | One word (search synonyms ok) |

### 19.4 Banned claims (UI, marketing site, App Store, sales)

1. "Live in 30 minutes" or any setup-time claim — until beta validated (§7.1).
2. "0% markup" / "zero markup on Meta" — until `platform_wallet` route exists (doc 00 §3).
3. Guaranteed delivery, guaranteed approval, guaranteed ROI.
4. Unverified ROI multiples or "X times revenue" headline numbers.
5. Naming any competitor in product UI. (Comparison pages are a marketing decision outside this doc and must follow evidence rules in doc 00 §7.)
6. "AI resolves X% of chats" before the P2 pilot measures it (doc 15).
7. "DPDP compliant" as a badge — say "Built to help you meet DPDP Act obligations" only after counsel review [EXT-VERIFY].

### 19.5 Formatting

- Sentence case for all UI text (buttons, titles): "Create journey", not "Create Journey".
- Numbers: en-IN grouping; ₹ symbol before amount without space ("₹2,499"); GST shown as "+ GST" where prices exclude it.
- Times: "10:30 am IST" in schedules; relative time ("4 min ago") with absolute on hover.
- Button labels are verbs: "Send to 37,871 people", "Activate journey", "Replay delivery".

---

## 20. Competitor UX lessons (digest only)

Each lesson cites the digest; the "what we do" column is our plan, not a claim about the competitor.

| # | Digest fact | Lesson | What we do |
|---|---|---|---|
| 1 | Top complaints across the category: support quality and billing opacity [DIGEST §15][CONFIRMED] | Cost must be visible before every send | DryRunPanel with cost range + billing mode label (§10); costs report (N4); ledger (B2) |
| 2 | Interakt webhooks: auto-disable after 5 failures in 10 min, no retries; 3-second response requirement [DIGEST §3][CONFIRMED] | Silent integration failure is a trust killer | Delivery log, replay, DLQ, no silent disable, health pill (§14) |
| 3 | Zoko webhooks unsigned [DIGEST §10][CONFIRMED]; Bik and Interakt API use Basic auth [DIGEST §8, §3][CONFIRMED] | Security UX is part of developer experience | Signed webhooks with rotation UI; scoped API keys shown once (§14) |
| 4 | Most competitors gate API, webhooks, branching and RBAC behind higher plans [DIGEST §15][CONFIRMED]; Interakt webhook node only on Advanced/Enterprise and branching Advanced-only [DIGEST §3]; Bik RBAC only Scale+ [DIGEST §8] | Padlocks frustrate small teams | No feature padlocks; volume meters only (principle 6) |
| 5 | Interakt reports limited to 31 days [DIGEST §3][CONFIRMED]; Gallabox complaints include thin reporting [DIGEST §9][CONFIRMED] | Merchants want season-over-season views | 13-month ranges + comparison (§12) |
| 6 | Retner dashboard figures labelled sample data; ROI claims self-reported [DIGEST §2][VENDOR-CLAIM]; BiteSpeed ROI 17x–25x [DIGEST §6][VENDOR-CLAIM] | Inflated numbers erode trust | Attribution labels, formulas, no headline multiples (§12.1) |
| 7 | Interakt pricing page left "Lorem ipsum" FAQ [DIGEST §3][CONFIRMED]; GoKwik hero counters/FAQ placeholders [DIGEST §1][CONFIRMED] | Placeholder content looks careless | CI check: block deploy if strings match placeholder patterns ("lorem", "TODO", "XX") in `messages/*.json` |
| 8 | Interakt pre-Meta-verification limit: 10 chats + 2 notifications/day [DIGEST §3][CONFIRMED] | Unverified-business limits surprise users | Onboarding step 3 explains limits honestly; H1 shows verification status (§7.5) |
| 9 | Interakt Shopify abandoned-checkout fires after 15 min; one ongoing campaign per event [DIGEST §3][CONFIRMED]; GoKwik case studies show 30-min cart delay [DIGEST §1][CONFIRMED] | Delay is a meaningful merchant choice; one-per-event is limiting | Default 30 min (doc 00), editable; multiple journeys per trigger allowed with overlap warning |
| 10 | GoKwik flows: welcome, abandoned cart 1/2/3, browse abandonment, COD confirmation, prepaid nudge [DIGEST §1][CONFIRMED]; COD flows, cart recovery and journey builder are the highest-competition areas [DIGEST §15][CONFIRMED] | Table stakes — must be excellent, fast to start | Playbook gallery first (§5.3 J2), onboarding arms cart journey |
| 11 | Retner MCP: OAuth 2.1, dry-run on send tools returning audience size + cost, new assistants created inactive [DIGEST §2][CONFIRMED] | Good guardrail pattern | Same dry-run concept in UI campaign builder; D6 + I5 approvals (doc 15) |
| 12 | Retner prepaid wallet charged even during trial [DIGEST §2][CONFIRMED]; Bik minimum wallet recharge ₹10,000 [DIGEST §8][CONFIRMED] | High wallet entry friction | Wallet only when a wallet-billed channel is on; ₹1,000 minimum (doc 00) |
| 13 | Bik voice agent enabled by support only [DIGEST §8][CONFIRMED]; BiteSpeed complaints include AI call numbers flagged as spam [DIGEST §6][CONFIRMED] | Voice needs strong guardrails | Voice is P3 behind counsel review (doc 15 §5) |
| 14 | Public pricing + self-serve trial is a differentiator because most hide pricing [DIGEST §15][CONFIRMED]; GoKwik sales via demo, docs robots-blocked [DIGEST §1][CONFIRMED] | Self-serve UX must actually work without a sales call | Wizard to M1 without human help; public docs |
| 15 | Interakt "Team creation coming soon" [DIGEST §3][CONFIRMED] | Multi-user basics expected | Team and roles in P1 (S7) |
| 16 | Retner compare pages carry "Ask AI" prompts biased to Retner [DIGEST §2][CONFIRMED] | Manipulative patterns may backfire | No dark patterns: no pre-ticked consent, no hidden cancellation, cancel plan in two clicks |
| 17 | Bik help center has 108 journey articles [DIGEST §8][CONFIRMED]; Zoko 25 flow articles [DIGEST §10][CONFIRMED] | Help content per playbook is expected | Each playbook card links to one help article + inline "How it works" |
| 18 | Unified Email+SMS+RCS+WhatsApp in one journey builder: only Kwik, Retner, BiteSpeed [DIGEST §15][CONFIRMED] | Multi-channel canvas is a differentiator later | Node palette designed for channel growth (Email P1, SMS P2, others P3) |

---

## 21. New tables requested

The UX plan needs a few small tables not in doc 00 §9. Architecture decides final shape; all carry `workspace_id NOT NULL`, composite FKs, RLS forced (doc 00 §6.6).

| Table | Columns (proposed) | Why |
|---|---|---|
| `onboarding_progress` | `workspace_id`, `step` text, `status` (not_started/in_progress/done/skipped), `started_at`, `completed_at`, `error_code`, `m1_at`, `m2_at` | Resume wizard; measure p50 for the public-claim rule |
| `notifications` | `workspace_id`, `id`, `user_id`, `type`, `payload` jsonb, `created_at`, `read_at` | H2 notification centre |
| `notification_preferences` | `workspace_id`, `user_id`, `type`, `in_app` bool, `email` bool, `whatsapp` bool (P2) | S10 |
| `user_preferences` | `user_id` (not workspace-scoped; RLS by user), `locale`, `theme`, `sidebar_collapsed`, `last_workspace_id` | UI personalisation |
| `exports` | `workspace_id`, `id`, `requested_by`, `kind`, `filters` jsonb, `status`, `file_path`, `expires_at`, `contains_pii` bool | N5 |
| `channel_rate_cards` (global) | `channel`, `category`, `country`, `currency`, `rate`, `source`, `valid_from`, `is_verified` bool | DryRunPanel cost ranges from config, flagged unverified |

`journeys.state` should allow `draft`, `armed`, `live`, `paused`, `archived`, with armed/live derived or stored — Architecture decides.

---

## 22. Challenges to doc 00

1. **Roles enum not specified.** doc 00 says "roles (enum-backed)". This doc proposes `owner, admin, marketer, agent, developer, analyst, billing` (§2). Architecture should confirm; no divergence intended.
2. **Payment-link node in P1.** doc 00 lists COD-to-prepaid nudge as a P1 prebuilt journey but does not list a payment provider integration for creating payment links. UX can use a static checkout/prepaid link in P1; a dynamic payment link (Razorpay) needs an integration decision. Flagged OPEN, not diverging.
3. **"Inbox" in P1 nav.** doc 00 says no shared inbox UI in P1. We include a read-only "Replies" log (I1) to make inbound processing visible. This is display only, consistent with "minimal inbound processing". If the owner wants zero inbox surface in P1, I1 moves under Analytics.

---

## 23. Open questions for the owner

1. Default attribution window to display (we assumed 5-day click as HYPOTHESIS; analytics doc may differ).
2. Campaign-approval threshold default (off vs 10,000 recipients) — matters for agencies.
3. Should journeys pause or keep running during payment grace period?
4. Brand colour: is indigo acceptable as the placeholder primary until a product name and brand are chosen?
5. Hindi UI timing: P2 or P3? Needs a native reviewer.
6. Is "Preview on my phone" via service-window session message acceptable once Meta rules are verified (§7.4)?
7. Minimum beta sample before allowing any setup-time claim (we proposed 30 merchants).
