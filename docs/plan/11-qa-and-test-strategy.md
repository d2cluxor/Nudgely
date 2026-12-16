# 11 — QA and Test Strategy

Owner team: QA Lead (with Security Engineer and SRE). Status: planning document, 15 Dec 2026. **Nothing here is built.** All tests, suites, tools and pipelines are planned. Follows `docs/00-assumptions-and-decisions.md` (doc 00); disagreements go in §20.

Tags: `[DIGEST §x][TAG]` competitor facts; `[EXT-VERIFY]` external rules not verified in this session; `ESTIMATE`; `HYPOTHESIS`; `OPEN`.

Related docs: doc 03 (P1 feature specs with Given/When/Then acceptance criteria — our functional cases trace to them), doc 05 (SQL), doc 06 (API/webhooks), doc 07 (channels), doc 08 (journey engine), doc 10 (security — threat IDs T01–T32), doc 12 (CI/CD, environments, alerts), doc 13 (billing; owns the support SLA table), doc 16 (roadmap).

---

## 1. Summary for the owner

- We will test in layers: many fast unit tests, a solid layer of database and API integration tests, a smaller set of browser end-to-end (E2E) tests for the money paths, plus load and failure ("chaos") tests before launch.
- **Tenant isolation gets its own suite** of 60 database tests that run on every change to the database. A failure blocks the release — no exceptions.
- **We never depend on Meta or Shopify being up to run our tests.** We use three tiers: a local simulator, recorded real payloads, and a small set of live sandbox tests run nightly.
- The catalogue in §8–§11 lists **~470 named test cases** (IDs like `PJ-012`), including every P1 prebuilt journey: abandoned cart 1/2/3, COD confirmation, COD-to-prepaid, welcome, browse abandonment and order status/shipping.
- Release gates (§14) and a 15-item P1 Definition of Done (§15) decide when we can launch.

---

## 2. Quality principles

1. **Shift left on the risky parts**: tenant isolation, consent, money (wallet, charges), message sending, webhooks. These get tests at every layer.
2. **Test behaviour from doc 03 acceptance criteria**; each P1 spec's Given/When/Then maps to at least one automated test (traceability column `Spec` in the catalogue uses doc 03 feature IDs where known; QA will fill gaps during sprint 1).
3. **Deterministic tests**: fixed clocks (fake timers), seeded random data, no network to real providers in PR pipelines.
4. **Idempotency everywhere** is tested by sending everything twice.
5. **Indian context in fixtures**: +91 numbers, INR with paise, GST, IST display vs UTC storage, Hindi/Hinglish STOP words, COD-heavy order mix, pincodes, festival-sale load shapes.
6. **No test uses real shopper data.** Recorded payloads are scrubbed (§6.3).
7. **Flaky test policy**: a flaky test is quarantined within 24 h (tag `@quarantine`, ticket created), fixed or deleted within 5 working days. Quarantined tests may not cover a release-gate area (§14) — if they do, the gate is red.

---

## 3. Test pyramid (target proportions — ESTIMATE)

| Layer | Share of cases | Count at P1 launch (ESTIMATE) | Runtime target | Runs on |
|---|---|---|---|---|
| Unit (pure functions, adapters with fakes, React components) | ~60% | 1,500–2,500 assertions in ~600 files | < 3 min | Every push |
| Database (pgTAP: RLS, constraints, triggers, functions) | ~10% | ~150 tests incl. 60 RLS cases | < 2 min | Every PR touching `db/` + nightly |
| Integration / API (Vitest + real Postgres in Docker + Redis + provider simulators) | ~18% | ~450 | < 8 min (sharded) | Every PR |
| Contract (recorded provider payloads, our public API schema, outbound webhook schema) | ~5% | ~120 | < 2 min | Every PR |
| E2E (Playwright, browser) | ~5% | ~80 flows | < 15 min (4 shards) | PR to `main` (smoke subset 15 flows); full on staging nightly |
| Performance (k6) | ~1% | 12 scenarios | 15–60 min each | Weekly on staging + before release |
| Chaos / failure | ~1% | 20 scenarios | varies | Pre-release + monthly game day |
| Live sandbox (Meta test number, Shopify dev store) | <1% | ~15 | < 20 min | Nightly + pre-release |

The ~430 catalogue cases in this doc are **named scenarios**; each may expand to several assertions in code.

---

## 4. Tooling

| Need | Tool (planned) | Notes |
|---|---|---|
| Unit + integration tests | **Vitest** | TS-native, fast; `vi.useFakeTimers()` for delays |
| React components | Vitest + Testing Library | Accessibility queries by role |
| E2E | **Playwright** | Chromium, WebKit, Firefox for smoke; mobile viewport for journey view/pause (doc 09) |
| DB tests | **pgTAP** via `pg_prove` against Supabase local (Docker) | Same Postgres 16 major as prod |
| Load | **k6** (OSS) | Run from a runner in ap-south-1 to mimic Indian traffic |
| Contract tests | Vitest + JSON Schema (Ajv) + recorded payload fixtures; OpenAPI diff (`oasdiff` [EXT-VERIFY]) for our public API | Breaking change = fail |
| Provider simulator | In-repo `provider-sim` service (Hono/Node) imitating Meta Graph send/template endpoints, Meta webhooks, Shopify Admin GraphQL + webhooks, SES, Razorpay | Deterministic; scriptable faults (429, 5xx, timeouts, slow) |
| Job testing | Trigger.dev local dev server / test utilities [EXT-VERIFY test helpers]; plus our own "job harness" that runs task functions directly with fake clock | Journey delays (30 min, 24 h) tested with fake time |
| Mutation testing (critical libs only) | Stryker [EXT-VERIFY] | For consent gate, pricing/charges, signature verify — target mutation score ≥ 80% |
| Security scanning | Semgrep/CodeQL, OSV, gitleaks, OWASP ZAP | See doc 10 §13 |
| Accessibility | axe-core in Playwright | WCAG 2.1 AA critical violations = fail |
| Visual regression | Playwright screenshots on key screens (journey canvas, template preview) | Non-blocking at P1 |
| Test management | Cases stored as code + this catalogue; results in CI artefacts; flaky dashboard | No separate TCM tool in P1 |
| Synthetic monitoring (prod) | Checkly or Playwright-on-cron [EXT-VERIFY tool] | Doc 12 alerts |

---

## 5. Test environments and data

| Env | Purpose | Data | Providers |
|---|---|---|---|
| Local | Dev + unit/integration | Seed script: 3 workspaces, 5k contacts, 2k orders, all journeys | Simulator only |
| CI (ephemeral) | PR pipelines | Fresh DB per job (Supabase CLI / Docker), migrations from zero + seed | Simulator + recorded payloads |
| Preview (Vercel preview + Supabase branch) | PR review, E2E smoke | Seed per branch | Simulator (default); toggle for live sandbox disabled |
| Staging | Release candidates, nightly full E2E, k6, chaos | Synthetic 1k workspaces / 10M contacts (load seed), scrubbed fixtures | Simulator + live sandbox (Meta test WABA, Shopify dev stores) |
| Production | Synthetic monitoring only | Dedicated "canary" workspace owned by us | Live (our own test numbers / store) |

Detailed environment set-up is in doc 12 §2.

**Synthetic data generator** (`tools/seed`): Faker with `en_IN` locale [EXT-VERIFY locale availability], phone numbers from reserved test ranges (we will use numbers under our own control or clearly fake ranges flagged `is_test=true` so the sender refuses to send to them outside the simulator), INR amounts, 60% COD / 40% prepaid mix (HYPOTHESIS based on typical Indian D2C), pincodes from a public list.

---

## 6. Three-tier provider testing

Providers: Meta WhatsApp Cloud API, Shopify (Admin API + webhooks + Billing), email (SES/Resend), Razorpay. (SMS DLT in P2.)

### 6.1 Tier 1 — Simulator (every PR)
- `provider-sim` mimics request/response shapes and webhook callbacks.
- Fault injection via headers or a control API: `429` with/without `Retry-After`, `500/502/503`, timeouts, slow responses (p99 5 s), malformed JSON, out-of-order status webhooks (`delivered` before `sent`), duplicate webhooks, missing fields, expired token errors, template rejected/paused events, quality-rating change events.
- Shopify simulator can emit webhook **storms** (e.g., 50k `orders/create` in 10 minutes) for load tests.
- Signatures: simulator signs payloads exactly as the provider does (Meta `X-Hub-Signature-256`, Shopify base64 HMAC) [EXT-VERIFY formats], so our verify code is exercised.

### 6.2 Tier 2 — Recorded payloads (contract tests, every PR)
- A library `fixtures/providers/<provider>/<api-version>/<event>.json` of **real payloads captured** from sandbox accounts (and later from prod with scrubbing), each with the original headers.
- Contract tests assert: our parser accepts every recorded payload; required fields we depend on exist; unknown new fields are ignored; signature verification passes with the recorded secret (sandbox secret only).
- **Version drift check**: when Meta Graph API version or Shopify API version is bumped (Shopify releases quarterly versions [EXT-VERIFY]), re-record and diff; failing diff blocks the bump PR.
- Scrubbing script replaces names, phones, emails, addresses with synthetic values and re-signs with the test secret.

### 6.3 Tier 3 — Live sandbox (nightly + pre-release)
- Meta: test WABA + test phone number from the developer app; send approved template to 2–3 team phones; verify webhooks arrive at the staging `ingress` and statuses flow to `message_events` [EXT-VERIFY test-number limits].
- Shopify: development store(s) with our app installed; create orders via Admin API; verify webhooks, product sync, fulfilment updates, `app/uninstalled`, and the mandatory privacy webhooks triggered from Partner dashboard tooling [EXT-VERIFY].
- SES sandbox (verified recipients only) [EXT-VERIFY].
- Razorpay test mode.
- Failures here open a ticket automatically; they block a release only if reproduced twice (provider sandboxes are flaky).

---

## 7. Tenant isolation (RLS) test suite — 60 cases

Each **table case** (RLS-001 … RLS-047) runs six generated assertions with `app_user` (and `app_worker` where it has grants): (a) no GUC → error 42501; (b) workspace A sees only A's rows; (c) A cannot UPDATE B's row (0 rows affected); (d) A cannot DELETE B's row; (e) A cannot INSERT a row with B's `workspace_id`; (f) composite FK blocks reference to B's parent row (where the table has tenant FKs). Append-only tables replace (c)/(d) with "UPDATE/DELETE denied for everyone". Doc 10 §7.5 has the skeleton.

| ID | Table | Special notes |
|---|---|---|
| RLS-001 | `workspaces` | Policy on `id`; members cannot list other workspaces |
| RLS-002 | `workspace_members` | Workspace switcher uses `app.my_workspaces()` only |
| RLS-003 | `invitations` | Token lookup via SECURITY DEFINER function, not table scan |
| RLS-004 | `audit_logs` | Append-only; staff break-glass entries visible to the tenant |
| RLS-005 | `stores` | Shop domain unique globally but rows tenant-scoped |
| RLS-006 | `products` | FK to `stores` composite |
| RLS-007 | `orders` | FK to `contacts`, `stores` composite |
| RLS-008 | `order_items` | Carries `workspace_id`; FK to `orders` composite |
| RLS-009 | `checkouts` | FK to `contacts` composite |
| RLS-010 | `fulfillments` | FK to `orders` composite |
| RLS-011 | `inbound_events` | `app_ingress` can INSERT only; cannot SELECT anything |
| RLS-012 | `contacts` | Core case; also checked via API (RLS-048) |
| RLS-013 | `contact_identities` | Same phone in two workspaces stays two rows |
| RLS-014 | `consents` | Current state; FK to `contacts` composite |
| RLS-015 | `consent_events` | Append-only |
| RLS-016 | `suppression_list` | HMAC values differ per workspace for same phone |
| RLS-017 | `segments` | — |
| RLS-018 | `segment_members` | Has `workspace_id` (prior gap [DIGEST §17]); FK to `segments` + `contacts` composite |
| RLS-019 | `erasure_requests` | — |
| RLS-020 | `channel_accounts` | WABA phone mapping |
| RLS-021 | `provider_credentials` | `app_user` has no SELECT on ciphertext columns; `app_worker` reads within tenant only |
| RLS-022 | `templates` | — |
| RLS-023 | `template_versions` | Carries `workspace_id` |
| RLS-024 | `messages` | FK to `contacts` composite (prior gap [DIGEST §17]) |
| RLS-025 | `message_events` | Append-only |
| RLS-026 | `message_charges` | Append-only cost lines |
| RLS-027 | `inbound_messages` | — |
| RLS-028 | `campaigns` | — |
| RLS-029 | `campaign_runs` | Immutable after launch except status columns |
| RLS-030 | `journeys` | — |
| RLS-031 | `journey_versions` | Has `workspace_id` (prior gap); immutable once published |
| RLS-032 | `journey_enrollments` | FK to `journey_versions` + `contacts` composite |
| RLS-033 | `journey_step_runs` | — |
| RLS-034 | `attribution_touches` | — |
| RLS-035 | `conversions` | — |
| RLS-036 | `daily_metrics` | Rollup job writes per workspace with GUC set |
| RLS-037 | `api_keys` | `key_hash` not selectable by `app_user` |
| RLS-038 | `webhook_endpoints` | Secret ciphertext not selectable by `app_user` |
| RLS-039 | `webhook_deliveries` | Append-only |
| RLS-040 | `webhook_dead_letters` | Replay creates new delivery in same workspace only |
| RLS-041 | `subscriptions` | — |
| RLS-042 | `invoices` | — |
| RLS-043 | `wallets` | — |
| RLS-044 | `wallet_ledger` | Append-only |
| RLS-045 | `usage_counters` | — |
| RLS-046 | `payment_transactions` | — |
| RLS-047 | `workspace_keys` (requested in doc 10 §26) | Only `app_worker` SELECT |

Cross-layer and structural cases:

| ID | Case | Expected |
|---|---|---|
| RLS-048 | API: workspace A's key calls `GET /v1/contacts/{B-contact-id}` | 404 (not 403 — no existence leak) |
| RLS-049 | Worker: job for workspace A whose payload is tampered to reference B's contact ID | DB returns no row; job fails with `TenantMismatch`; alert |
| RLS-050 | Pooling: run 1,000 alternating transactions for A and B on the same pooled connection; any row of the other tenant seen | Zero leaks; `set_config(...,true)` cleared at commit |
| RLS-051 | Every table in tenant registry has `workspace_id uuid NOT NULL` | Pass |
| RLS-052 | Child tables (`journey_versions`, `segment_members`, `order_items`, `template_versions`, …) carry `workspace_id` | Pass |
| RLS-053 | No single-column FK from a tenant table to another tenant table (catalog query on `pg_constraint`) | Zero results |
| RLS-054 | `relrowsecurity` and `relforcerowsecurity` true for every tenant table | Pass |
| RLS-055 | `app_user`, `app_worker`, `app_ingress`, `app_admin_ro` have `rolbypassrls=false`, `rolsuper=false` | Pass |
| RLS-056 | No runtime role owns any table | Pass |
| RLS-057 | Only `app_backup_ro` has BYPASSRLS and it cannot log in from outside the backup runner network (config check) | Pass |
| RLS-058 | `anon` and `authenticated` roles have zero privileges on tenant tables; Data API schema exposure off | Pass |
| RLS-059 | New-table guard: a migration that creates a table without registry entry + RLS fails CI | CI red |
| RLS-060 | Admin console: `app_admin_ro` with break-glass GUC for A cannot read B; aggregate functions return no PII columns | Pass |

---

## 8. Test case catalogue by module

Columns: **ID** · **Case** (short) · **Lvl** (U unit, D db, I integration/API, C contract, E e2e, P perf, X chaos, L live sandbox) · **Pri** (P0 must pass for release, P1 should, P2 nice). Spec references to doc 03 will be added by QA in sprint 1 (OPEN: doc 03 feature IDs not available to this team at writing time).

### 8.1 Authentication (AUTH) — 20
| ID | Case | Lvl | Pri |
|---|---|---|---|
| AUTH-001 | Email signup → verification email → verify → first workspace created with signer as `owner` | E | P0 |
| AUTH-002 | Unverified email cannot connect WhatsApp or send messages | I | P0 |
| AUTH-003 | Login rate limit per IP (20/10 min) returns 429 | I | P0 |
| AUTH-004 | Per-account lockout cool-down + notification email | I | P0 |
| AUTH-005 | Breached password rejected at signup and change | I | P1 |
| AUTH-006 | Password < 12 chars rejected; 128-char passphrase accepted; paste allowed | U | P1 |
| AUTH-007 | Google OAuth signup creates account with verified email | E | P0 |
| AUTH-008 | Google login with email matching existing password account requires email-link confirmation (no silent merge) | I | P0 |
| AUTH-009 | Password reset token single-use, expires 30 min, invalidates sessions | I | P0 |
| AUTH-010 | Granting `admin` role leaves it pending until 2FA enrolled | I | P0 |
| AUTH-011 | TOTP enrolment + login with valid/invalid/reused code | I | P0 |
| AUTH-012 | Passkey enrolment + login (Chromium virtual authenticator) | E | P1 |
| AUTH-013 | Recovery codes single-use, hashed, regenerate invalidates old | I | P1 |
| AUTH-014 | Step-up required for API key creation if last auth > 10 min | I | P0 |
| AUTH-015 | Session cookie has `__Host-`, HttpOnly, Secure, SameSite=Lax | I | P0 |
| AUTH-016 | Session rotates on login, 2FA, role change, workspace switch | I | P0 |
| AUTH-017 | Removing a member revokes their sessions immediately | I | P0 |
| AUTH-018 | Idle timeout 12 h; absolute 14 d; admin console 30 min / 8 h | I | P1 |
| AUTH-019 | "Sign out all devices" works across browsers | E | P2 |
| AUTH-020 | Workspace "Require 2FA for all" blocks non-enrolled members until enrolment | I | P1 |

### 8.2 Workspaces, members and RBAC (RBAC) — 20
| ID | Case | Lvl | Pri |
|---|---|---|---|
| RBAC-001 | CI: every route/server action declares a permission (route enumeration) | U | P0 |
| RBAC-002 | Role→permission map generated from doc 02 matrix matches snapshot | U | P0 |
| RBAC-003 | Each role × each permission: allowed/denied as per doc 02 §2.2 matrix (table-driven, 7 roles `owner`, `admin`, `marketer`, `support_agent`, `analyst`, `developer`, `billing` × ~40 perms) | I | P0 |
| RBAC-004 | Invite member by email; invite expires in 7 days; accepted once | I | P0 |
| RBAC-005 | Invitation for existing user joins second workspace without new account | I | P1 |
| RBAC-006 | The single `owner` (doc 02: exactly one per workspace) cannot leave or be demoted without ownership transfer | I | P0 |
| RBAC-007 | Ownership transfer requires step-up and 2FA on new owner | I | P0 |
| RBAC-008 | `developer` can manage API keys/webhooks, cannot launch campaigns (per doc 02) | I | P0 |
| RBAC-009 | Marketer cannot access billing pages or API | I | P0 |
| RBAC-010 | `analyst` read-only (aggregate exports only, PII masked); `billing` sees no contact data; `support_agent` cannot send marketing | I | P0 |
| RBAC-011 | UI hides actions not permitted (no dead buttons) | E | P1 |
| RBAC-012 | Direct POST to forbidden action returns 403 with no side effect | I | P0 |
| RBAC-013 | Role change takes effect on next request (no stale cache > 60 s) | I | P1 |
| RBAC-014 | Workspace switch changes GUC; data of previous workspace not visible | E | P0 |
| RBAC-015 | Contact export only for permitted roles; owner emailed on export | I | P0 |
| RBAC-016 | Broadcast > 10k recipients requires step-up (HYPOTHESIS threshold) | I | P1 |
| RBAC-017 | Workspace deletion: owner only, step-up, 30-day read-only grace shown | E | P1 |
| RBAC-018 | Seats limit per plan enforced (volume, not features) | I | P1 |
| RBAC-019 | API key cannot exceed creator's permissions at creation | I | P0 |
| RBAC-020 | Removed creator: API key keeps working, owner notified, key flagged | I | P1 |

### 8.3 Shopify connection and sync (SHOP) — 25
| ID | Case | Lvl | Pri |
|---|---|---|---|
| SHOP-001 | OAuth install: `hmac` + `state` + `shop` param validated; bad hmac rejected | I | P0 |
| SHOP-002 | Install creates `stores` row and encrypted token in `provider_credentials` | I | P0 |
| SHOP-003 | Required webhooks subscribed (orders, checkouts, customers, products, fulfilments, app/uninstalled, privacy topics) | I/L | P0 |
| SHOP-004 | Historical backfill: customers, orders (last N days), products paginated with cost-based throttle respected [EXT-VERIFY GraphQL cost limits] | I | P0 |
| SHOP-005 | Backfill resumes after crash from cursor | X | P0 |
| SHOP-006 | `orders/create` → `orders`, `order_items`, contact upsert, identities linked | C | P0 |
| SHOP-007 | `orders/updated` with status change updates without duplicate | C | P0 |
| SHOP-008 | `checkouts/create` and `checkouts/update` → `checkouts` with recovery URL | C | P0 |
| SHOP-009 | `fulfillments/create`/`update` → `fulfillments` with tracking number + URL | C | P0 |
| SHOP-010 | `customers/create` with marketing opt-in → `consent_events` (`marketing`, source `shopify_checkout`) | C | P0 |
| SHOP-011 | `customers/update` opt-out → consent withdrawal | C | P0 |
| SHOP-012 | `products/update` updates price/image/availability | C | P1 |
| SHOP-013 | Duplicate webhook (same `X-Shopify-Webhook-Id`) processed once | I | P0 |
| SHOP-014 | Out-of-order webhooks (update before create) converge to correct state | I | P0 |
| SHOP-015 | Invalid HMAC → 401, nothing stored | I | P0 |
| SHOP-016 | Ingress responds < 1 s p99 under storm (target well inside Shopify timeout) | P | P0 |
| SHOP-017 | `app/uninstalled` → credentials wiped, journeys paused, owner emailed | I | P0 |
| SHOP-018 | Reinstall restores connection without duplicating contacts | I | P1 |
| SHOP-019 | Phone normalisation: "+91 98xxx", "098xxx", "98xxx" → E.164 | U | P0 |
| SHOP-020 | Order without phone: contact created with email only; WhatsApp steps skipped with reason | I | P0 |
| SHOP-021 | COD vs prepaid detected from gateway/payment fields (mapping table tested with recorded payloads) | C | P0 |
| SHOP-022 | Multi-currency store: amounts stored with currency; INR reporting conversion flagged OPEN | U | P2 |
| SHOP-023 | Shopify API version bump: recorded payload diff check | C | P1 |
| SHOP-024 | Shopify embedded admin loads with App Bridge and correct CSP `frame-ancestors` [EXT-VERIFY] | E | P1 |
| SHOP-025 | Live sandbox: dev store order → message sent via simulator → attribution recorded | L | P1 |

### 8.4 Contacts and import (CON) — 18
| ID | Case | Lvl | Pri |
|---|---|---|---|
| CON-001 | Create contact via UI with phone + email | E | P0 |
| CON-002 | Dedupe by phone identity; merge suggestion when email matches another contact | I | P0 |
| CON-003 | CSV import 100k rows completes < 5 min (ESTIMATE target) with progress | P | P1 |
| CON-004 | CSV import requires consent source + notice version for marketing eligibility | I | P0 |
| CON-005 | Rows without consent imported but marketing-ineligible | I | P0 |
| CON-006 | Invalid phone rows reported in error file, not silently dropped | I | P0 |
| CON-007 | Import against suppression list (HMAC match) keeps contact suppressed | I | P0 |
| CON-008 | Custom attributes: string/number/date/boolean; type errors reported | I | P1 |
| CON-009 | Contact timeline shows orders, messages, consent changes in order | E | P1 |
| CON-010 | Search by phone (last 4, full), email, name | I | P1 |
| CON-011 | Export CSV async; signed URL expires 15 min | I | P0 |
| CON-012 | Export escapes formula-injection cells | U | P1 |
| CON-013 | Contact limit per plan: soft warning at 90%, hard block on import at 110% (HYPOTHESIS) | I | P1 |
| CON-014 | Bulk delete requires step-up and writes audit log | I | P1 |
| CON-015 | API create/update contact idempotent with `Idempotency-Key` | I | P0 |
| CON-016 | Unicode names (Devanagari, Tamil, emoji) stored and rendered | U | P1 |
| CON-017 | Contact detail export (Data Principal access) JSON includes all classes | I | P0 |
| CON-018 | Import file > 50 MB rejected with clear error | I | P2 |

### 8.5 Consent ledger (CNS) — 20
| ID | Case | Lvl | Pri |
|---|---|---|---|
| CNS-001 | Consent stored per contact × channel × purpose (`marketing`/`transactional`/`service`) | D | P0 |
| CNS-002 | Every change writes `consent_events` with `notice_version`, `source`, `actor`, `captured_at` | D | P0 |
| CNS-003 | `consent_events` UPDATE/DELETE denied | D | P0 |
| CNS-004 | Marketing send blocked when marketing consent absent/withdrawn (all senders: campaign, journey, API) | I | P0 |
| CNS-005 | Transactional (COD/order/shipping) send allowed with `transactional` consent, blocked with neither consent nor basis | I | P0 |
| CNS-006 | Transactional derivation from order + checkout notice creates event with `source='order_checkout_notice'` (behind flag until counsel decides — doc 00 §6.1 OPEN) | I | P0 |
| CNS-007 | Service replies allowed only within customer-service window [EXT-VERIFY 24 h] | I | P0 |
| CNS-008 | STOP keyword (English) withdraws marketing on that channel within 60 s | I | P0 |
| CNS-009 | Hindi/Hinglish STOP variants ("band karo", "बंद करो") recognised | U | P0 |
| CNS-010 | STOP does not withdraw transactional consent; confirmation message explains | I | P0 |
| CNS-011 | "START"/re-subscribe restores marketing with new event | I | P1 |
| CNS-012 | Email one-click unsubscribe header works (List-Unsubscribe-Post) [EXT-VERIFY] | I | P0 |
| CNS-013 | Withdrawal propagates to running journeys before next marketing step | I | P0 |
| CNS-014 | Consent via API requires `source` + `notice_version` | I | P0 |
| CNS-015 | Consent override by user with permission writes `actor` and reason | I | P1 |
| CNS-016 | Notice versions: publishing a new version does not change old events | D | P1 |
| CNS-017 | Consent report export per contact (evidence) | I | P1 |
| CNS-018 | Suppression list beats consent (erased person never marketed) | I | P0 |
| CNS-019 | Channel isolation: WhatsApp opt-out does not affect email consent | I | P0 |
| CNS-020 | Race: STOP received while broadcast batch in flight → no further marketing to that contact after event commit | X | P0 |

### 8.6 WhatsApp channel and templates (WA / TPL) — 22
| ID | Case | Lvl | Pri |
|---|---|---|---|
| WA-001 | Embedded Signup completes; WABA + phone stored in `channel_accounts`; token encrypted | L | P0 |
| WA-002 | Embedded Signup cancelled midway leaves no partial state | I | P1 |
| WA-003 | Webhook subscription for WABA created [EXT-VERIFY subscribed_apps] | L | P0 |
| WA-004 | Send template message (text, image header, buttons) via simulator | I | P0 |
| WA-005 | Send failure codes mapped to our reasons (invalid number, not on WhatsApp, template paused, rate limited) [EXT-VERIFY error codes] | C | P0 |
| WA-006 | Status webhooks `sent`→`delivered`→`read` create `message_events`; out-of-order handled | C | P0 |
| WA-007 | Failed status with error updates `messages.status` and stops retries for permanent errors | C | P0 |
| WA-008 | `whatsapp_billing_mode` = `merchant_direct_meta`: no wallet debit for Meta charges; `message_charges` records estimate for analytics only | I | P0 |
| WA-009 | Pricing category from webhook recorded on `message_charges` [EXT-VERIFY pricing object] | C | P1 |
| WA-010 | Quality rating drop event → marketing auto-pause for that number (doc 10 ABU-C4) | I | P0 |
| WA-011 | Token expired/invalid → channel marked `needs_reconnect`, owner alerted, sends paused | I | P0 |
| TPL-001 | Create template (marketing/utility), variables validated (`{{1}}` sequence) | I | P0 |
| TPL-002 | Submit to Meta; status `PENDING` → `APPROVED`/`REJECTED` via webhook | C | P0 |
| TPL-003 | Rejection reason shown; edit creates new `template_versions` row | I | P0 |
| TPL-004 | Template sync pulls existing templates from WABA | I | P0 |
| TPL-005 | Body > 1,024 chars rejected client and server side [EXT-VERIFY limit] | U | P1 |
| TPL-006 | Header media upload: type/size checks [EXT-VERIFY limits] | I | P1 |
| TPL-007 | Language variants (en, hi) under one template name | I | P1 |
| TPL-008 | Preview renders variables with sample contact; XSS payload in variable rendered as text | E | P0 |
| TPL-009 | Paused/disabled template blocks sends and surfaces in journey health | I | P0 |
| TPL-010 | Category change by Meta (utility → marketing) recorded and consent gate re-applied [EXT-VERIFY] | C | P1 |
| TPL-011 | Template delete prevented while used by active journey/campaign | I | P1 |

### 8.7 Email channel (EML) — 12
| ID | Case | Lvl | Pri |
|---|---|---|---|
| EML-001 | Sending domain setup shows DKIM/SPF/DMARC records; verify check | I | P0 |
| EML-002 | Send blocked until domain verified | I | P0 |
| EML-003 | Adapter: SES and Resend implementations pass the same contract suite | C | P0 |
| EML-004 | Bounce webhook → `message_events` failed + hard bounce suppresses email identity | C | P0 |
| EML-005 | Complaint webhook → marketing consent withdrawn on email | C | P0 |
| EML-006 | Click tracking link rewrite → `attribution_touches` | I | P0 |
| EML-007 | Unsubscribe link in every marketing email; footer with merchant address | I | P0 |
| EML-008 | HTML sanitised; preview sandboxed iframe | E | P0 |
| EML-009 | Plain-text alternative generated | U | P2 |
| EML-010 | Workspace auto-pause at half provider bounce/complaint threshold | I | P1 |
| EML-011 | Large broadcast throttled to provider rate | P | P1 |
| EML-012 | Hindi subject lines encoded correctly (RFC 2047) | U | P1 |

### 8.8 Segments and RFM (SEG) — 15
| ID | Case | Lvl | Pri |
|---|---|---|---|
| SEG-001 | Rule builder: attribute, order count, total spent, last order date, tags | I | P0 |
| SEG-002 | AND/OR groups evaluate correctly (table-driven) | U | P0 |
| SEG-003 | Segment preview count matches materialised `segment_members` | I | P0 |
| SEG-004 | RFM scores (1–5) computed per doc 14 definition; boundary values | U | P0 |
| SEG-005 | Named RFM segments (Champions, At Risk, …) map correctly | U | P1 |
| SEG-006 | Dynamic segment refresh after new order within SLA (≤ 15 min, HYPOTHESIS) | I | P1 |
| SEG-007 | Segment of 1M contacts materialises < 2 min on staging (ESTIMATE target) | P | P1 |
| SEG-008 | Segment used by running campaign is snapshotted at launch | I | P0 |
| SEG-009 | Consent filter applied automatically for marketing sends (not user-removable) | I | P0 |
| SEG-010 | Suppressed/erased contacts never in segment output | I | P0 |
| SEG-011 | Delete segment in use is blocked | I | P1 |
| SEG-012 | Timezone: "ordered in last 7 days" uses IST day boundaries | U | P1 |
| SEG-013 | COD-only / prepaid-only filters | I | P0 |
| SEG-014 | Segment export respects RBAC | I | P1 |
| SEG-015 | Invalid rule JSON rejected by schema | U | P1 |

### 8.9 Broadcast campaigns (CMP) — 20
| ID | Case | Lvl | Pri |
|---|---|---|---|
| CMP-001 | Create campaign: channel, template, segment, schedule | E | P0 |
| CMP-002 | Dry-run shows audience size, consent-eligible count, cost estimate (₹) before launch | I | P0 |
| CMP-003 | Launch writes `campaign_runs` + audit entry with actor, size, estimate | I | P0 |
| CMP-004 | Scheduled campaign fires at IST time chosen | I | P0 |
| CMP-005 | Quiet hours (e.g., 21:00–09:00 IST, HYPOTHESIS default) defer marketing sends | I | P0 |
| CMP-006 | Throughput respects per-number Meta rate [EXT-VERIFY] and messaging tier limit | I | P0 |
| CMP-007 | Tier limit reached → remainder queued for next window, merchant informed | I | P1 |
| CMP-008 | Pause/resume mid-send: no duplicates, no gaps | X | P0 |
| CMP-009 | Cancel stops further sends within 30 s | I | P0 |
| CMP-010 | Worker crash mid-batch: resume without double-sending (idempotency per contact × run) | X | P0 |
| CMP-011 | Campaign report: sent/delivered/read/clicked/failed/revenue | I | P0 |
| CMP-012 | Personalisation variables fall back to defaults when missing | U | P0 |
| CMP-013 | Wallet insufficient (for wallet-billed channels) blocks launch with top-up prompt | I | P1 |
| CMP-014 | Trial limits (1 broadcast/day, 1,000 marketing msgs/day — HYPOTHESIS, doc 10 ABU-C1) | I | P0 |
| CMP-015 | New workspace > 5k recipients → manual review queue | I | P1 |
| CMP-016 | Block/opt-out rate > 2% in 1 h → auto-pause | I | P0 |
| CMP-017 | Email campaign end-to-end via simulator | I | P0 |
| CMP-018 | Campaign duplicate (clone) keeps settings, new ID | E | P2 |
| CMP-019 | 100k-recipient campaign completes within target (§10) | P | P0 |
| CMP-020 | Campaign launch via API requires `campaigns:write` scope; dry-run endpoint available | I | P1 |

### 8.10 Journey builder and engine (JRN) — 22
| ID | Case | Lvl | Pri |
|---|---|---|---|
| JRN-001 | Canvas: add trigger, delay, condition, message, exit nodes (React Flow) | E | P0 |
| JRN-002 | Validation: unreachable nodes, missing template, cycles without delay flagged | U | P0 |
| JRN-003 | Publish creates immutable `journey_versions` row | D | P0 |
| JRN-004 | Editing published journey creates draft; publish v2; existing enrolments stay on v1 (doc 08 policy) | I | P0 |
| JRN-005 | Trigger from Shopify event enrols contact once per entry rule (re-entry rules honoured) | I | P0 |
| JRN-006 | Delay node with fake clock: 30 min, 24 h, until-time-of-day IST | I | P0 |
| JRN-007 | Condition node: order placed since enrolment → exit | I | P0 |
| JRN-008 | Goal/exit event cancels pending steps | I | P0 |
| JRN-009 | Consent re-checked at each message step | I | P0 |
| JRN-010 | Tampering: API cannot modify a published version | I | P0 |
| JRN-011 | Pause journey: no new enrolments, pending steps hold; resume continues | I | P0 |
| JRN-012 | Delete journey with active enrolments requires confirmation; enrolments cancelled | I | P1 |
| JRN-013 | Step failure retries with backoff; permanent failure logged in `journey_step_runs` | I | P0 |
| JRN-014 | Duplicate trigger event within 1 s → single enrolment | X | P0 |
| JRN-015 | Journey analytics per node: entered, sent, converted | I | P1 |
| JRN-016 | Mobile viewport: view and pause only (doc 09) | E | P1 |
| JRN-017 | 10k concurrent enrolments in delay state do not degrade DB (Trigger.dev waits, not DB polling) | P | P0 |
| JRN-018 | Quiet hours apply to marketing steps; transactional steps not delayed | I | P0 |
| JRN-019 | Webhook node (P1? — doc 08 decides) posts signed payload; if out of P1 mark N/A | I | P2 |
| JRN-020 | Clone a playbook into a workspace creates editable journey | E | P0 |
| JRN-021 | Version history and diff view | E | P2 |
| JRN-022 | Trigger.dev run cancelled when enrolment cancelled (no orphan runs) | I | P0 |

### 8.11 Prebuilt journeys / playbooks (PJ) — 34
Every P1 playbook (doc 00 §4) has happy path, exit path, consent path and data-edge cases.

| ID | Case | Lvl | Pri |
|---|---|---|---|
| PJ-001 | **Abandoned cart 1**: checkout created, no order in 30 min (default first delay) → message 1 with recovery link | I | P0 |
| PJ-002 | Cart 1: order placed at minute 29 → no message, enrolment exits | I | P0 |
| PJ-003 | **Abandoned cart 2**: still no order after delay 2 (doc 08 default) → message 2 | I | P0 |
| PJ-004 | **Abandoned cart 3**: after delay 3 → message 3 with optional discount code variable | I | P0 |
| PJ-005 | Cart 1/2/3: order after message 2 → exit, conversion attributed to message 2 | I | P0 |
| PJ-006 | Cart: checkout updated (items changed) does not create second enrolment | I | P0 |
| PJ-007 | Cart: no marketing consent → no message (cart reminders are marketing [EXT-VERIFY category]) | I | P0 |
| PJ-008 | Cart: checkout without phone but with email → email branch if configured | I | P1 |
| PJ-009 | Cart: delay configurable; changing default to 60 min applies to new enrolments only | I | P1 |
| PJ-010 | Cart: recovery URL click tracked → `attribution_touches` | I | P0 |
| PJ-011 | **COD confirmation**: COD order created → utility template with Confirm/Cancel buttons immediately | I | P0 |
| PJ-012 | COD confirm button reply → order tagged confirmed in Shopify + `orders` updated | I | P0 |
| PJ-013 | COD cancel button reply → order tagged/cancel request per merchant setting; merchant notified | I | P0 |
| PJ-014 | COD no reply in N hours → reminder; still none → mark `unconfirmed` tag | I | P0 |
| PJ-015 | COD confirmation uses `transactional` purpose; works without marketing consent | I | P0 |
| PJ-016 | Prepaid order does not enter COD confirmation | I | P0 |
| PJ-017 | Duplicate button reply webhook → single Shopify update | X | P0 |
| PJ-018 | Shopify API 429 on tag update → retried, eventually applied | X | P0 |
| PJ-019 | **COD-to-prepaid nudge**: COD order → message with payment link (Razorpay/Shopify per doc 08) | I | P0 |
| PJ-020 | C2P: payment completed → order marked prepaid; nudge journey exits; conversion recorded | I | P0 |
| PJ-021 | C2P: order cancelled before payment → exit | I | P1 |
| PJ-022 | C2P: link expiry honoured; expired link shows friendly message | I | P1 |
| PJ-023 | C2P interplay with COD confirmation: sequence/order per doc 08 (no conflicting messages within 2 min) | I | P0 |
| PJ-024 | **Welcome**: new customer/subscriber with marketing consent → welcome series | I | P0 |
| PJ-025 | Welcome: existing customer re-imported does not re-trigger | I | P0 |
| PJ-026 | **Browse abandonment**: product viewed (storefront pixel event) by identified contact, no cart/order in window → message | I | P0 |
| PJ-027 | Browse: anonymous visitor not messaged | I | P0 |
| PJ-028 | Browse: frequency cap (max 1 per 24 h per contact, HYPOTHESIS) | I | P0 |
| PJ-029 | Browse: suppressed if cart journey active for same contact | I | P1 |
| PJ-030 | **Order status/shipping**: order confirmed → utility message | I | P0 |
| PJ-031 | Shipping: fulfilment created with tracking → shipped message with tracking URL | I | P0 |
| PJ-032 | Shipping: out-for-delivery / delivered updates if source provides them (Shopify fulfilment events; carrier integrations P2) | C | P1 |
| PJ-033 | All playbooks: install into workspace in one click; templates auto-created and submitted | E | P0 |
| PJ-034 | All playbooks: "armed" state (M1) shown while templates pending approval; first message (M2) tracked | E | P0 |

### 8.12 Minimal inbound processing (INB) — 12
| ID | Case | Lvl | Pri |
|---|---|---|---|
| INB-001 | Button reply webhook → `inbound_messages` + routed to waiting journey step | C | P0 |
| INB-002 | Quick reply payload IDs map to correct branch | I | P0 |
| INB-003 | Free-text inbound stored, opens service window, no inbox UI (P2) — shown in contact timeline | I | P0 |
| INB-004 | STOP / opt-out keywords (see CNS-008/009) | I | P0 |
| INB-005 | Inbound from unknown number creates contact with `service` purpose only | I | P0 |
| INB-006 | Inbound media message metadata stored; media not downloaded in P1 (HYPOTHESIS) | C | P1 |
| INB-007 | Reply to a message from an expired journey → no branch, stored only | I | P1 |
| INB-008 | Inbound for a phone number not mapped → `inbound_events_unrouted` (doc 10 C1) | I | P0 |
| INB-009 | Auto-reply outside hours (if configured) uses `service` purpose within window | I | P2 |
| INB-010 | Inbound processing latency p95 < 5 s from webhook to journey continuation | P | P0 |
| INB-011 | Emoji/Devanagari keyword matching | U | P1 |
| INB-012 | Outbound webhook `message.inbound` emitted to merchant endpoints | I | P1 |

### 8.13 Attribution and analytics (ATT) — 12
| ID | Case | Lvl | Pri |
|---|---|---|---|
| ATT-001 | Last-click within window: order after click attributed to that message | I | P0 |
| ATT-002 | Click outside window → unattributed | U | P0 |
| ATT-003 | Two clicks: last one wins | U | P0 |
| ATT-004 | Window configurable per workspace (default per doc 14) | I | P1 |
| ATT-005 | Revenue uses order total net of refunds when refund webhook arrives | I | P1 |
| ATT-006 | COD order revenue counted only after confirmation/delivery? — per doc 14 rule; test both flags | I | P1 |
| ATT-007 | `daily_metrics` rollup equals raw aggregation (reconciliation test) | D | P0 |
| ATT-008 | Rollup idempotent on re-run | D | P0 |
| ATT-009 | Dashboard numbers match CSV export | E | P1 |
| ATT-010 | IST day boundaries in reports | U | P0 |
| ATT-011 | Erased contact's conversions remain via pseudo_id; totals unchanged | I | P0 |
| ATT-012 | Report queries for 13 months on 10k-merchant data under 3 s p95 (§10) | P | P1 |

### 8.14 Public API and API keys (API) — 15
| ID | Case | Lvl | Pri |
|---|---|---|---|
| API-001 | `api_keys` has no plaintext column; stores prefix + hash + `scopes text[]` | D | P0 |
| API-002 | Key shown once at creation | E | P0 |
| API-003 | Valid key + scope → 200; missing scope → 403 | I | P0 |
| API-004 | Revoked key → 401 within 60 s across instances | I | P0 |
| API-005 | Malformed / unknown prefix → 401 constant-time path | I | P0 |
| API-006 | IP allow-list enforced when set | I | P1 |
| API-007 | `last_used_at` updated (debounced) | I | P2 |
| API-008 | Expired key rejected | I | P1 |
| API-009 | OpenAPI spec matches implementation (schema contract) | C | P0 |
| API-010 | Rate limit per key 600/min → 429 + `Retry-After` + `RateLimit-*` headers | I | P0 |
| API-011 | Workspace aggregate limit 1,200/min across keys | I | P1 |
| API-012 | `Idempotency-Key` on POST returns same response for 24 h | I | P0 |
| API-013 | Pagination cursor stable under inserts | I | P1 |
| API-014 | Error format consistent (`error.code`, `message`, `request_id`), no stack traces | I | P0 |
| API-015 | Breaking change detection (`oasdiff`) blocks PR | C | P0 |

### 8.15 Outbound webhooks (WHK) — 18
| ID | Case | Lvl | Pri |
|---|---|---|---|
| WHK-001 | Register endpoint (HTTPS only); secret generated `whsec_…` shown once | I | P0 |
| WHK-002 | Delivery signed: `webhook-id`, `webhook-timestamp`, `webhook-signature v1,…`; verify with reference implementation | C | P0 |
| WHK-003 | Retry schedule (10 attempts ~47 h with jitter) on 5xx/timeouts (fake clock) | I | P0 |
| WHK-004 | 410 Gone disables endpoint immediately with notice | I | P1 |
| WHK-005 | After final attempt → `webhook_dead_letters` + email to owner/developer | I | P0 |
| WHK-006 | Endpoint marked failing (not disabled) after repeated failures; auto-pause only after 3 days 100% failure | I | P0 |
| WHK-007 | Replay single DLQ item; replay time range | I | P0 |
| WHK-008 | Secret rotation: dual signatures for 24 h | I | P0 |
| WHK-009 | Same `webhook-id` across retries | I | P0 |
| WHK-010 | SSRF: private IPs (10/8, 172.16/12, 192.168/16, 127/8, 169.254.169.254, ::1, fc00::/7) rejected at registration and at send | I | P0 |
| WHK-011 | DNS rebinding: hostname resolving to public then private → blocked at send (IP pinning) | X | P0 |
| WHK-012 | Redirects not followed | I | P0 |
| WHK-013 | Timeout 10 s; slow endpoint does not block other tenants (per-endpoint concurrency) | X | P0 |
| WHK-014 | Event catalogue schemas (contract) — `contact.erased`, `message.*`, `order.*`, `journey.*` per doc 06 | C | P0 |
| WHK-015 | Delivery log retains 30 days; response body truncated at 2 KB | I | P2 |
| WHK-016 | Test-send button | E | P1 |
| WHK-017 | Ordering: per-contact events delivered in order where doc 06 promises ordering; otherwise documented as unordered | I | P1 |
| WHK-018 | Throughput: 1M deliveries/hour on staging without DLQ growth with healthy endpoints | P | P1 |

### 8.16 Billing, trial and wallet (BIL) — 22
| ID | Case | Lvl | Pri |
|---|---|---|---|
| BIL-001 | 14-day trial starts at signup, no card; countdown visible | E | P0 |
| BIL-002 | Trial expiry → read-only + sends paused; data kept per doc 13 | I | P0 |
| BIL-003 | Direct billing (Razorpay, INR) subscribe to Starter/Growth/Scale (HYPOTHESIS prices) | L | P0 |
| BIL-004 | GST invoice generated with GSTIN, HSN/SAC, correct tax split (CGST+SGST vs IGST) [EXT-VERIFY] | U | P0 |
| BIL-005 | Shopify Billing channel: recurring charge created, accepted, `subscriptions.channel='shopify'` | L | P0 |
| BIL-006 | Shopify charge declined → access per doc 13 policy | I | P0 |
| BIL-007 | Plan upgrade/downgrade proration per doc 13 | U | P0 |
| BIL-008 | Wallet top-up: Razorpay webhook signature verified; credit once per payment ID | I | P0 |
| BIL-009 | Duplicate Razorpay webhook → single `wallet_ledger` credit | X | P0 |
| BIL-010 | Concurrent debits never drive balance below allowed floor (row lock test, 100 parallel) | D | P0 |
| BIL-011 | `wallet_ledger` append-only; balance = sum of ledger | D | P0 |
| BIL-012 | Payment API fetch double-check before credit | I | P0 |
| BIL-013 | Minimum recharge ₹1,000 enforced (HYPOTHESIS) | U | P1 |
| BIL-014 | `message_charges` line per billable message with rate version | I | P0 |
| BIL-015 | `merchant_direct_meta` mode: no wallet debit for WhatsApp | I | P0 |
| BIL-016 | `platform_wallet` mode disabled in P1 (P3) — UI hides, API rejects | I | P0 |
| BIL-017 | Usage counters (contacts, MTU, seats) increment and reset per cycle | I | P0 |
| BIL-018 | Over-limit behaviour per doc 13 (soft/hard) | I | P1 |
| BIL-019 | Public INR pricing page renders plans from `plans` table | E | P1 |
| BIL-020 | Refund flow creates negative ledger entry with reason and approver | I | P1 |
| BIL-021 | Invoice PDF numbering sequential per financial year without gaps [EXT-VERIFY GST rule] | U | P0 |
| BIL-022 | Low-balance alert to owner at threshold | I | P1 |

### 8.17 Admin console (ADM) — 10
| ID | Case | Lvl | Pri |
|---|---|---|---|
| ADM-001 | Admin hostname requires staff SSO + hardware key | E | P0 |
| ADM-002 | Default view shows metadata only, no PII | I | P0 |
| ADM-003 | IP allow-list enforced | I | P0 |
| ADM-004 | Break-glass: reason + ticket required; 60-min expiry | I | P0 |
| ADM-005 | Break-glass access writes `audit_logs` in merchant workspace; merchant sees banner | I | P0 |
| ADM-006 | Impersonation cannot change billing or delete workspace | I | P0 |
| ADM-007 | Workspace suspend (kill switch) stops all sends within 60 s | I | P0 |
| ADM-008 | Platform-wide send kill switch via feature flag | I | P0 |
| ADM-009 | Manual review queue approve/reject large broadcasts | E | P1 |
| ADM-010 | Feature flag per workspace toggles behaviour without deploy | I | P1 |

### 8.18 Audit logs (AUD) — 8
| ID | Case | Lvl | Pri |
|---|---|---|---|
| AUD-001 | `audit_logs` UPDATE denied for all runtime roles | D | P0 |
| AUD-002 | `audit_logs` DELETE denied; trigger raises even for owner role | D | P0 |
| AUD-003 | Sensitive actions list (doc 10 §6.3) each produce an entry with actor, IP, target, before/after summary | I | P0 |
| AUD-004 | TRUNCATE denied | D | P0 |
| AUD-005 | Daily hash-chain anchor exported to S3 Object Lock; verification script detects a tampered row | I | P1 |
| AUD-006 | Audit log UI filter by actor/action/date; export for owners | E | P1 |
| AUD-007 | API-key actions attributed to key ID + name | I | P0 |
| AUD-008 | Staff actions marked `actor_kind=staff` | I | P0 |

### 8.19 Privacy and erasure (ERA) — 14
| ID | Case | Lvl | Pri |
|---|---|---|---|
| ERA-001 | Erase contact via UI → `erasure_requests` created, completes, status visible | E | P0 |
| ERA-002 | After erasure: no plaintext phone/email anywhere in tenant tables (scan query) | D | P0 |
| ERA-003 | `pseudo_id` = HMAC-SHA256 with per-workspace KMS-derived key (doc 00 §6.2); same phone → different pseudo in two workspaces | I | P0 |
| ERA-004 | Pseudo values not equal to plain SHA-256 of phone (guard against wrong implementation) | U | P0 |
| ERA-005 | Suppression list blocks re-import marketing eligibility | I | P0 |
| ERA-006 | Active enrolments cancelled; scheduled messages cancelled | I | P0 |
| ERA-007 | Orders kept with PII nulled; revenue totals unchanged | I | P0 |
| ERA-008 | `consent_events` pseudonymised but retained | D | P0 |
| ERA-009 | Shopify `customers/redact` triggers erasure; `customers/data_request` produces export to merchant | C | P0 |
| ERA-010 | `shop/redact` triggers whole-workspace erasure path | C | P0 |
| ERA-011 | Workspace deletion shreds `workspace_keys`; old ciphertext undecryptable | I | P0 |
| ERA-012 | Restore drill: erasure replay re-applies requests completed after backup time | X | P0 |
| ERA-013 | `contact.erased` outbound webhook emitted | I | P1 |
| ERA-014 | Erasure idempotent (run twice → same end state) | I | P0 |

### 8.20 Security-specific (SEC) — 27
| ID | Case | Lvl | Pri |
|---|---|---|---|
| SEC-001 | Meta webhook with valid `X-Hub-Signature-256` accepted | C | P0 |
| SEC-002 | Meta webhook: missing/invalid signature → 401, nothing inserted | I | P0 |
| SEC-003 | Meta GET verification: wrong verify token → 403; right → echo challenge | I | P0 |
| SEC-004 | Shopify webhook valid base64 HMAC accepted | C | P0 |
| SEC-005 | Shopify invalid HMAC → 401 | I | P0 |
| SEC-006 | Signature computed over raw bytes (whitespace-altered JSON fails) | U | P0 |
| SEC-007 | Replayed Meta/Shopify event deduped by external event ID | I | P0 |
| SEC-008 | Razorpay webhook signature verified | I | P0 |
| SEC-009 | Ingress body > 1 MB rejected | I | P1 |
| SEC-010 | Provider token stored as AES-256-GCM ciphertext; DB value ≠ plaintext; nonce unique per encryption | I | P0 |
| SEC-011 | AAD binding: ciphertext copied to another workspace's row fails to decrypt | I | P0 |
| SEC-012 | KMS EncryptionContext mismatch fails decrypt | I | P0 |
| SEC-013 | DEK rotation re-encrypts all credentials; old version retired | I | P1 |
| SEC-014 | Decrypted token never appears in logs (log capture assertion with canary token) | I | P0 |
| SEC-015 | `app_user` cannot SELECT `provider_credentials` ciphertext columns | D | P0 |
| SEC-016 | Job payloads contain no PII (schema lint on task payload types) | U | P0 |
| SEC-017 | CSP header present with nonce; no `unsafe-inline` scripts | I | P0 |
| SEC-018 | HSTS, nosniff, referrer-policy, frame-ancestors headers | I | P0 |
| SEC-019 | Dependency scan: no high/critical in prod deps | C | P0 |
| SEC-020 | Logger redacts phone/email/body fields (unit tests on redactor) | U | P0 |
| SEC-021 | OTel collector scrubber removes PII attributes | I | P1 |
| SEC-022 | Sentry events scrubbed (beforeSend) | U | P1 |
| SEC-023 | Export signed URL cannot be used after 15 min or by other workspace | I | P0 |
| SEC-024 | 500 errors show generic body + request_id | I | P0 |
| SEC-025 | Stored XSS payloads in contact name, template text, segment name rendered inert across UI | E | P0 |
| SEC-026 | Email preview iframe sandboxed, separate origin | E | P0 |
| SEC-027 | CSRF: cross-origin POST to server action rejected (Origin check) | I | P0 |

### 8.21 Abuse controls (ABU) — 10
| ID | Case | Lvl | Pri |
|---|---|---|---|
| ABU-001 | Trial caps enforced (doc 10 ABU-C1) | I | P0 |
| ABU-002 | Import without consent attestation → not marketing-eligible | I | P0 |
| ABU-003 | Quality rating Medium → warning; Low → marketing auto-pause, transactional continues | I | P0 |
| ABU-004 | Opt-out/block rate > 2% in 1 h → campaign paused | I | P0 |
| ABU-005 | New workspace large broadcast → review queue | I | P1 |
| ABU-006 | Blocklisted shortener/phishing URL in broadcast → review queue | I | P1 |
| ABU-007 | Email bounce/complaint threshold auto-pause | I | P1 |
| ABU-008 | Signup velocity: Turnstile challenge after 3 signups/IP/hour | I | P1 |
| ABU-009 | Workspace kill switch stops all channels | I | P0 |
| ABU-010 | New-account wallet card top-up cap | I | P2 |

Catalogue subtotal (§7–§8): RLS 60 + AUTH 20 + RBAC 20 + SHOP 25 + CON 18 + CNS 20 + WA/TPL 22 + EML 12 + SEG 15 + CMP 20 + JRN 22 + PJ 34 + INB 12 + ATT 12 + API 15 + WHK 18 + BIL 22 + ADM 10 + AUD 8 + ERA 14 + SEC 27 + ABU 10 = **436**. Plus PERF (§10) 12 and CHAOS (§11) 20 = **468 named cases**.

---

## 9. P1 journey coverage matrix

Every P1 journey (doc 00 §4) must be covered at each level before launch. ✔ = planned coverage, case IDs in brackets.

| Journey | Unit (logic) | Integration (sim, fake clock) | Contract (recorded payloads) | E2E (UI install + run) | Live sandbox | Chaos | Perf |
|---|---|---|---|---|---|---|---|
| Abandoned cart 1/2/3 (first delay 30 min) | ✔ delay calc, exit rules | ✔ PJ-001..010 | ✔ SHOP-008 checkout payloads | ✔ PJ-033/034 | ✔ L-03 | ✔ CHAOS-003, -005 | ✔ PERF-006 |
| COD confirmation | ✔ COD detection SHOP-021 | ✔ PJ-011..016 | ✔ button reply payloads INB-001 | ✔ | ✔ L-04 | ✔ PJ-017/018 | ✔ PERF-007 |
| COD-to-prepaid nudge | ✔ link builder | ✔ PJ-019..023 | ✔ payment webhook | ✔ | ✔ L-05 (Razorpay test) | ✔ CHAOS-011 | — |
| Welcome | ✔ entry rules | ✔ PJ-024/025 | ✔ customers/create | ✔ | ✔ L-06 | — | — |
| Browse abandonment | ✔ frequency cap | ✔ PJ-026..029 | ✔ pixel event schema | ✔ | ✔ L-07 | — | ✔ PERF-008 |
| Order status / shipping | ✔ status mapping | ✔ PJ-030..032 | ✔ fulfillment payloads | ✔ | ✔ L-08 | ✔ CHAOS-004 | — |
| Custom journey (builder) | ✔ JRN-002 | ✔ JRN-004..015 | — | ✔ JRN-001, -020 | — | ✔ JRN-014 | ✔ JRN-017 |
| Broadcast campaign | ✔ CMP-012 | ✔ CMP-002..016 | ✔ status payloads | ✔ CMP-001 | ✔ L-09 | ✔ CMP-008/010 | ✔ CMP-019 |

Live sandbox set (L-01 … L-15): L-01 Embedded Signup; L-02 template submit/approve; L-03 cart flow on dev store; L-04 COD confirm buttons; L-05 C2P payment; L-06 welcome; L-07 browse event; L-08 fulfilment message; L-09 small broadcast (3 phones); L-10 STOP keyword; L-11 SES email + bounce simulator address [EXT-VERIFY]; L-12 Shopify uninstall/reinstall; L-13 Shopify privacy webhooks; L-14 Razorpay wallet top-up test mode; L-15 Shopify Billing test charge.

---

## 10. Performance targets and tests

### 10.1 Targets (SLO candidates — final SLOs in doc 12 §9)
| Area | Target (ESTIMATE / HYPOTHESIS) |
|---|---|
| App page load (dashboard, logged in) | LCP p75 < 2.5 s on Indian 4G profile; TTFB p95 < 600 ms from Mumbai |
| API read endpoints | p95 < 300 ms, p99 < 800 ms |
| API write endpoints | p95 < 500 ms |
| `ingress` acknowledgement | p99 < 500 ms; availability 99.95% |
| Webhook-to-DB (inbound event inserted) | p99 < 1 s |
| Inbound event → journey action (e.g., COD button → Shopify tag) | p95 < 10 s |
| Abandoned-cart message send-time accuracy | 95% of messages within ±2 min of scheduled time |
| Broadcast throughput | Limited by Meta per-number rate [EXT-VERIFY ~80 msg/s default]; our pipeline must sustain ≥ 200 msg/s per workspace and ≥ 2,000 msg/s platform-wide at 1k merchants |
| 100k-recipient broadcast | Completes < 30 min at 80 msg/s ceiling (≈ 21 min theoretical) |
| Segment materialisation | 1M contacts < 2 min |
| Reports | 13-month range p95 < 3 s at 10k-merchant data volume (Postgres rollups; ClickHouse after ~1k merchants per doc 00) |
| Outbound webhooks | 1M deliveries/hour platform-wide |

### 10.2 k6 scenarios (PERF)
| ID | Scenario | Load shape | Pass criteria |
|---|---|---|---|
| PERF-001 | Dashboard + reports browse | 500 VUs, 30 min | p95 targets above, error < 0.1% |
| PERF-002 | Public API mixed read/write | 2,000 req/s, 20 min | p95 < 300 ms reads; no 5xx |
| PERF-003 | Rate-limit correctness under load | 5 keys over limit | Exactly-limit successes ± 1% |
| PERF-004 | Ingress storm: Shopify 50k `orders/create` in 10 min + Meta 200k statuses in 10 min | Spike | ingress p99 < 500 ms; zero dropped; queue drains < 20 min |
| PERF-005 | Broadcast 100k recipients × 5 concurrent workspaces | Sustained | Throughput ≥ target; no DB CPU > 70% sustained |
| PERF-006 | Cart journeys: 20k checkouts/hour with delays | 2 h soak | Send-time accuracy 95% ± 2 min |
| PERF-007 | COD confirmation button replies 5k/min | Spike | p95 action < 10 s |
| PERF-008 | Browse events 1M/hour (pixel ingest) | Sustained | ingest p99 < 1 s |
| PERF-009 | Contact import 5 × 100k concurrently | Burst | Each < 5 min; app latency unaffected (p95 +20% max) |
| PERF-010 | RLS overhead: same queries with/without policy (EXPLAIN plans use `workspace_id` index) | Benchmark | Overhead < 10%; no seq scans on large tables |
| PERF-011 | Outbound webhooks 1M/hour with 5% slow endpoints | 1 h | No head-of-line blocking; healthy endpoints p95 latency < 5 s from event |
| PERF-012 | 24 h soak at 1k-merchant synthetic load | Soak | No memory growth; no connection pool exhaustion; error budget intact |

Staging data volume for perf: 1k workspaces, 10M contacts, 30M orders, 200M `message_events` (ESTIMATE ~400 GB). Generation script runs once and is snapshotted.

---

## 11. Chaos and failure tests (CHAOS)

Run on staging pre-release and as a monthly game day (doc 12). Each scenario has: hypothesis, injection, expected behaviour, alert expected (doc 12 alert ID).

| ID | Scenario | Injection | Expected behaviour |
|---|---|---|---|
| CHAOS-001 | Meta returns 429 (throughput) | Simulator 429 with `Retry-After` for 10 min | Senders back off honouring header; no message lost; campaign ETA updated; alert A-14 if > 15 min |
| CHAOS-002 | Meta 5xx burst | 50% 503 for 15 min | Retries with jitter, max attempts; DLQ for exhausted; no duplicates (idempotency key per message) |
| CHAOS-003 | Shopify webhook storm | 100k events in 10 min (flash sale) | Ingress OK; per-workspace concurrency prevents tenant starvation; lag alert A-07 fires and clears |
| CHAOS-004 | Shopify out-of-order + delayed fulfilment events | Shuffle + 2 h delay | Final state correct; no "shipped" message after "delivered" |
| CHAOS-005 | Duplicate webhooks (×3) from Meta and Shopify | Replay each event 3× within 1 s and after 1 h | Processed once; dedupe metrics increment |
| CHAOS-006 | Meta status webhooks never arrive for 1 h | Drop statuses | Messages stay `sent`; reconciliation job marks unknown after window; reports flagged |
| CHAOS-007 | Expired Meta token mid-campaign | Simulator returns auth error | Channel `needs_reconnect`; campaign paused; owner alerted; resumes cleanly after reconnect |
| CHAOS-008 | Poison job (throws every time) | Bad payload | Max attempts then DLQ; queue throughput for others unaffected |
| CHAOS-009 | Trigger.dev unavailable 15 min | Block worker egress | Ingress continues to store events; backlog processed after recovery; scheduled sends late but not lost; alert A-10 |
| CHAOS-010 | Postgres failover / restart | Supabase restart on staging | App returns 503 briefly; retries; no partial writes; RTO within doc 12 target |
| CHAOS-011 | Razorpay webhook delayed 2 h | Delay | C2P journey still exits on later payment; wallet credited once |
| CHAOS-012 | Redis (Upstash) down | Block | Policy: API rate limit fails open with local in-memory fallback; send-throttle fails closed (pause sends); alert A-12 |
| CHAOS-013 | KMS throttled / unavailable | Simulate `ThrottlingException` | Cached DEKs keep sends going ≤ 5 min; then sends pause; no plaintext fallback |
| CHAOS-014 | Clock skew on worker | +5 min skew | Webhook timestamp checks tolerate; delays computed from DB `now()` |
| CHAOS-015 | Merchant webhook endpoint hangs | 30 s hang | 10 s timeout; other endpoints unaffected |
| CHAOS-016 | Ingress deploy rollback during storm | Rollback mid-load | Zero lost events (Vercel atomic deploys) |
| CHAOS-017 | Migration lock contention | Long-running migration on big table | Migration safety rules (doc 12 §6) prevent; test that `lock_timeout` aborts safely |
| CHAOS-018 | SES suppression / sending paused by provider | Simulate account pause | Email channel paused, alert, journeys skip email branch per config |
| CHAOS-019 | Restore drill with erasure replay | Restore yesterday's dump to scratch | Erasures since backup re-applied (ERA-012) |
| CHAOS-020 | Region-level outage of a sub-processor (tabletop) | Tabletop exercise | DR plan steps per doc 12 §7 executed on paper; gaps recorded |

---

## 12. Security testing cadence

| Activity | Frequency | Owner | Gate? |
|---|---|---|---|
| SAST (Semgrep/CodeQL), secrets scan, dependency scan | Every PR | CI | Yes — high/critical block |
| RLS suite (§7) | Every PR touching `db/`, nightly full | CI | Yes — any failure blocks |
| SEC-*/AUTH-*/RBAC-* integration suites | Every PR | CI | Yes |
| ZAP baseline (unauthenticated) | Weekly on preview/staging | Security | No (triage within 5 days) |
| ZAP authenticated scan | Each release train | Security | High findings block |
| Manual threat-model review of new features | Per feature with new data flow | Security + feature lead | Yes for P0 features |
| External pentest | Before public launch; yearly | Vendor (OPEN) | Critical/high must be fixed before launch |
| Tabletop incident exercise (CERT-In 6 h clock) | Quarterly | Security + SRE | — |

---

## 13. Compatibility, accessibility and localisation

| Area | Coverage |
|---|---|
| Browsers | Chrome/Edge latest 2, Safari latest 2 (macOS + iOS), Firefox latest; Android Chrome for mobile views |
| Devices | Desktop 1280–1920 width; tablet; mobile 360×800 (common Indian Android) for dashboard + journey view/pause |
| Network | Playwright throttled "Fast 3G/4G" profile for key pages |
| Accessibility | axe: zero critical/serious on 20 key screens; keyboard-only path for journey publish, campaign launch; screen-reader labels on canvas nodes (doc 09) |
| Localisation | next-intl: English UI at P1; message templates in English, Hindi, Hinglish; Devanagari rendering in previews; INR formatting (₹1,00,000 lakh grouping) |
| Time | All storage UTC; UI IST default; DST-free but tests for non-IST merchants (UK/EU stores) show their timezone |

---

## 14. Release gates

### 14.1 PR gate (merge to `main`)
1. Lint, typecheck, unit tests green.
2. Integration + contract suites green.
3. pgTAP + RLS suite green (if `db/` changed: full; else smoke 10 tables).
4. E2E smoke (15 flows) green on preview.
5. No new high/critical SAST/dependency findings.
6. Migration safety checks (doc 12 §6) green.
7. OpenAPI breaking-change check green (or `api-breaking` label with doc 06 owner approval and version bump).
8. Coverage not lower than baseline on changed critical packages (`consent`, `billing`, `crypto`, `webhooks`, `journey-engine`) — threshold 85% lines on these packages.
9. One code review approval; two for `db/`, `crypto/`, `auth/`, `billing/`.

### 14.2 Release gate (staging → production)
1. Full E2E on staging green (0 P0 failures; P1 failures triaged).
2. Live sandbox L-01…L-15 green or known-provider-issue waiver.
3. No open Sev1/Sev2 bugs (§16) in the release scope.
4. Perf regression: PERF-001/-002/-004 within 10% of last baseline.
5. Migrations rehearsed on a staging copy with prod-like volume; duration recorded.
6. Rollback plan written in the release ticket (doc 12 §5).
7. Feature flags default OFF for new risky features.
8. Release notes + support briefing done.

### 14.3 Launch gate (P1 public launch) — in addition
1. P1 Definition of Done (§15) all ✔.
2. External pentest: no open critical/high.
3. Chaos CHAOS-001…-019 executed at least once with pass or accepted risk.
4. Restore drill done within last 7 days (doc 12 §7).
5. On-call roster and runbooks ready (doc 12 §11–12).
6. Beta: ≥ 5 merchants live ≥ 2 weeks with M2 "first message delivered" and no Sev1 in the last 7 days (HYPOTHESIS).

---

## 15. P1 Definition of Done (15 items)

A P1 feature (and P1 as a whole) is done only when all are true:

1. **Acceptance criteria** in doc 03 are automated as tests and green.
2. **Tenant isolation**: every new table is in the tenant registry, has `workspace_id NOT NULL`, composite FKs, forced RLS and generated RLS cases passing (§7).
3. **RBAC**: every new route/action declares a permission matching doc 02; role-matrix tests updated.
4. **Consent**: any feature that sends messages passes through the single consent gate with the right purpose (`marketing`/`transactional`/`service`) and has CNS cases.
5. **Idempotency**: every webhook handler, job and POST endpoint is idempotent with a test that sends twice.
6. **Audit**: sensitive actions write `audit_logs` (AUD-003 list updated).
7. **Observability**: structured logs (PII-redacted), metrics and traces added; at least one alert or dashboard panel if the feature can fail silently (doc 12 §9).
8. **Provider tiers**: simulator support + recorded payload contract tests; live sandbox case if a provider is involved.
9. **Performance**: meets §10 target or has a documented exception approved by the SRE.
10. **Security review**: threat-model delta reviewed; no open high/critical findings; secrets via approved paths only.
11. **Migrations** follow doc 12 safety rules and were rehearsed on staging volume.
12. **Docs**: API reference (doc 06 / docs site) and in-app help updated; changelog entry.
13. **Accessibility**: axe clean on new screens; keyboard path exists.
14. **Feature flag + rollback**: risky features behind a flag; rollback steps written.
15. **Support readiness**: runbook entry (if operationally relevant), support macro, and error messages that tell the merchant what to do next.

---

## 16. Bug severity matrix

Bug severity (product defects) is separate from incident severity (doc 12 §11) but uses the same Sev labels so on-call and QA speak one language. Response times for **customer-facing support** are owned by doc 13's SLA table; the fix targets below are internal engineering targets, not customer commitments.

| Sev | Definition | Examples | Internal fix target (HYPOTHESIS) | Release impact |
|---|---|---|---|---|
| **Sev1 — Critical** | Data leak across tenants, security breach, messages sent without consent or to wrong recipients at scale, money lost/duplicated, platform-wide outage of sending or ingress | RLS bypass; duplicate broadcast to 100k; wallet double credit; ingress down | Hotfix within 24 h (work starts immediately) | Blocks any release; may trigger kill switch |
| **Sev2 — High** | Core P1 flow broken for many merchants without workaround; wrong analytics affecting billing; compliance control failing | Cart journey not sending; STOP not processed; invoices wrong GST | ≤ 3 business days | Blocks release containing it |
| **Sev3 — Medium** | Feature partly broken with workaround; single-merchant impact; performance below target | Segment preview count off; slow report; template sync delay | Next release train (≤ 2 weeks) | Does not block unless in launch gate area |
| **Sev4 — Low** | Cosmetic, copy, minor UX | Alignment, typo, tooltip | Backlog, batch | No |

Priority (P0–P3) is set separately by Product based on customer impact and roadmap; Sev1 is always P0.

Triage rules: QA Lead triages within 1 business day; any suspected Sev1 security or tenant-isolation bug is escalated to the Security Engineer immediately and handled under doc 10 §19.

---

## 17. Test data management and privacy

- Recorded payload scrubbing (§6.2) is mandatory; a CI check scans fixtures for real-looking Indian mobile numbers not in the synthetic allow-list.
- Production data is **never** copied to staging/preview. Perf data is synthetic.
- Test WABA numbers and dev stores are listed in `tools/test-accounts.md` (owner: QA Lead), credentials in the secrets manager, not in the repo.
- Team phones used for live sandbox tests are opted in with recorded consent (we eat our own consent ledger).

## 18. QA process, metrics and staffing

- **Process**: QA pairs with developers at story kick-off to write test cases from doc 03 acceptance criteria; automation is written in the same PR; exploratory testing session (60 min) per feature before release.
- **Metrics** (weekly): escaped defects by severity; flaky test rate (< 1% target); mean time to detect via synthetic monitors; RLS suite runtime; coverage on critical packages; P1 journey live-sandbox pass rate.
- **Staffing (ESTIMATE)**: 1 QA Lead (automation-focused) for P1 with ~6 builders (doc 00 §4); developers own unit/integration tests; Security Engineer owns SEC/RLS suites; SRE owns PERF/CHAOS. If team is smaller (doc 16 scenarios), QA Lead role is shared and the launch gate keeps the same items — scope is cut, not quality.

## 19. Test automation roadmap (aligned with doc 16 sprints — indicative)
| Sprint (2 wks) | QA deliverables |
|---|---|
| 1 | Test harness, CI skeleton, seed generator, pgTAP + RLS generator, simulator skeleton (Meta send + webhooks) |
| 2 | Shopify simulator + recorded payloads; AUTH/RBAC suites |
| 3 | Consent + contacts suites; first E2E smoke |
| 4 | Journey engine harness with fake clock; PJ cart + COD cases |
| 5 | Campaign + segments; k6 baseline PERF-001/002 |
| 6 | Billing/wallet; webhooks outbound; SSRF tests |
| 7 | Live sandbox nightly; chaos CHAOS-001..008 |
| 8+ (to launch) | Full PERF + CHAOS, pentest support, launch gate run |

## 20. Challenges to doc 00 and open items
| # | Item | Note |
|---|---|---|
| Q1 | Doc 03 feature IDs not available to this team while writing | QA to add `Spec` column mapping in sprint 1 |
| Q2 | Transactional consent derivation is OPEN (doc 00 §6.1) | Tests CNS-006 written behind a flag; both outcomes testable |
| Q3 | Browse abandonment needs a storefront pixel/identification source not named in doc 00 | Doc 07/08 must define; PJ-026..029 assume an identified-visitor event |
| Q4 | `inbound_events_unrouted` (doc 10 C1) | INB-008 depends on Architecture accepting the new table |
| Q5 | Delay defaults for cart 2/3, COD reminder timing, C2P ordering | Owned by doc 08; tests parameterised |
| Q6 | Meta per-number throughput and tier limits [EXT-VERIFY] | Perf targets assume ~80 msg/s; re-baseline after verification |
