# 10 — Security and Privacy

Owner team: Security Engineer (with QA Lead and SRE). Status: planning document, 15 Dec 2026. **Nothing described here is built.** Every control below is planned ("will", "planned"). This document follows `docs/00-assumptions-and-decisions.md` (doc 00). Where we disagree with doc 00 we say so in §24 "Challenges to doc 00"; we do not silently diverge.

Evidence tags used in this document:
- `[DIGEST §x][TAG]` — competitor fact taken from `research/research-digest.md`.
- `[EXT-VERIFY]` — an external rule (Meta, Shopify, AWS, DPDP Act 2023 / DPDP Rules, CERT-In, Supabase, Vercel) that we believe is true but have **not** verified against the primary source in this session. Each one must be checked before build or before any public statement.
- `ESTIMATE` / `HYPOTHESIS` — our own numbers.
- `OPEN` — needs an owner or counsel decision.

Related docs: doc 02 (PRD v2, owns the RBAC matrix), doc 04 (architecture), doc 05 (database design and SQL — Architecture owns the SQL), doc 06 (API and webhooks), doc 07 (channels and compliance), doc 08 (journey engine), doc 11 (QA — security test cases), doc 12 (DevOps — backups, logging, alerts), doc 13 (billing, wallet and the single support SLA table), doc 16 (roadmap), doc 17 (risks and open decisions).

---

## 1. Summary for the owner (plain English)

1. **Every merchant's data is walled off in the database itself**, not just in app code. Postgres Row Level Security (RLS) will be switched on and *forced* on every tenant table. The app tells the database "I am working for workspace X" at the start of each transaction; the database refuses to show or change rows of any other workspace, even if the app code has a bug.
2. **Foreign keys carry the workspace too** (`(workspace_id, id)`), so one merchant's message can never point at another merchant's contact — the database rejects it.
3. **Provider tokens** (Meta WhatsApp system-user tokens, Shopify access tokens, SMTP/SES keys, SMS aggregator keys) will be encrypted with a per-workspace key that is itself locked by AWS KMS in Mumbai (ap-south-1). A database dump alone is useless to an attacker.
4. **Every webhook we receive is signature-checked** (Meta and Shopify), and **every webhook we send is signed**, retried with backoff, dead-lettered and replayable — unlike several competitors (see §22).
5. **Privacy law:** for the merchant's shoppers we are the merchant's *Data Processor* under the DPDP Act 2023; for our own users (merchant staff) we are a *Data Fiduciary*. We will support notice, consent records with purpose, erasure and breach reporting. **CERT-In requires cyber incidents to be reported within 6 hours** [EXT-VERIFY], so we plan a 6-hour reporting runbook from day one.
6. **Certifications are a roadmap, not a claim:** SOC 2 Type I around month 8 and ISO 27001 around months 13–16 from P1 build start — both HYPOTHESIS. Until then, no badges on the website.
7. Owner decisions needed are listed in §25.

---

## 2. Scope, roles and assumptions

### 2.1 In scope
- P1 system as in doc 00 §4: Next.js app on Vercel (`app` project), webhook ingress (`ingress` Vercel project, DB role `app_ingress`), docs site (`docs` project), Supabase Postgres 16 + Storage, Trigger.dev workers, Upstash Redis, AWS KMS / S3 / SES in ap-south-1, Better Auth, Razorpay and Shopify Billing, Meta Cloud API (Tech Provider, Embedded Signup), Shopify Admin API and webhooks, email provider adapter (SES or Resend).
- P2/P3 items appear only where a P1 design choice must anticipate them (for example SMS DLT credentials, AI tables).

### 2.2 Data roles (DPDP Act 2023 vocabulary) [EXT-VERIFY]
| Data | Who decides purpose | Our role | Merchant's role |
|---|---|---|---|
| Merchant shoppers (contacts, orders, messages) | Merchant | Data Processor | Data Fiduciary |
| Merchant staff accounts (workspace members) | PLATFORM | Data Fiduciary | — |
| Billing contact and invoices | PLATFORM | Data Fiduciary | — |
| Website visitors / marketing leads of PLATFORM | PLATFORM | Data Fiduciary | — |
| Platform telemetry (logs with IPs, user agents) | PLATFORM | Data Fiduciary (security purpose) | — |

Consequence: our DPA (§20) must bind us to act only on the merchant's documented instructions, and our product must give the merchant the tools to meet *their* fiduciary duties (notice versions, consent ledger, erasure, data export).

### 2.3 Security target
- **OWASP ASVS Level 2** for the app, ingress and public API. Mapping in §4 uses ASVS **4.0.3** chapter/requirement numbers because our team knows them; ASVS 5.0 was published in 2025 with renumbered requirements [EXT-VERIFY] — we will re-map before the SOC 2 readiness review (task SEC-MAP-5 in §23).
- OWASP API Security Top 10 (2023) for `/api/v1/*` [EXT-VERIFY].
- CIS-style hardening for AWS account (ap-south-1) and GitHub organisation.

### 2.4 Assumptions
- A1. The app uses a **direct Postgres connection pool** (Supavisor in transaction mode) with dedicated DB roles; we do **not** expose Supabase's auto-generated Data API (PostgREST) to browsers. The `anon` and `authenticated` Supabase roles get **no grants** on tenant tables. (Better Auth, not Supabase Auth, issues sessions, so Supabase's `auth.uid()` is not used.)
- A2. All server code runs in Vercel region `bom1` (Mumbai) where available [EXT-VERIFY]; Supabase project in `ap-south-1` (Mumbai) [EXT-VERIFY].
- A3. Trigger.dev cloud region for job execution is **not yet confirmed to be in India** [EXT-VERIFY]. See §24 challenge C3.
- A4. Staff count at P1 launch is ~6 builders (doc 00 §4). Controls are sized for a small team: few people, strong defaults, automation over process.

---

## 3. Architecture trust boundaries

```
 Shopper phone/email                     Merchant staff browser                 Merchant's servers
        │ (WhatsApp/email)                        │ HTTPS (session cookie)               │ HTTPS (API key)
        ▼                                         ▼                                      ▼
 ┌──────────────┐  webhooks   ┌───────────────────────────┐   ┌────────────────────────────────────┐
 │ Meta Cloud   │────────────▶│ Vercel project `ingress`  │   │ Vercel project `app`                │
 │ API, Shopify │  (signed)   │ verify sig → insert only  │   │ Next.js UI + /api/v1 + admin console│
 └──────────────┘             │ DB role app_ingress       │   │ DB role app_user (RLS, GUC)         │
        ▲                     └────────────┬──────────────┘   └──────────────┬──────────────────────┘
        │ Graph API / Admin API            │ INSERT inbound_events           │ SELECT/INSERT/UPDATE (RLS)
        │ (decrypted token, in memory)     ▼                                  ▼
 ┌──────┴───────────┐        ┌───────────────────────────────────────────────────────────────┐
 │ Trigger.dev      │◀──────▶│ Supabase Postgres 16 (ap-south-1): RLS forced on tenant tables│
 │ workers          │  DB    │ roles: app_user, app_worker, app_ingress, app_admin_ro,       │
 │ role app_worker  │        │ app_migrator (owner), app_backup_ro                           │
 └──────┬───────────┘        └───────────────────────────────────────────────────────────────┘
        │ Decrypt DEK                         ▲
        ▼                                     │ outbound webhooks (signed) to merchant endpoints
 ┌──────────────┐  ┌──────────────┐   ┌───────┴──────┐
 │ AWS KMS      │  │ Upstash Redis│   │ AWS S3 (ap-  │
 │ ap-south-1   │  │ rate limits, │   │ south-1)     │
 │ CMKs + HMAC  │  │ idempotency  │   │ backups,     │
 └──────────────┘  └──────────────┘   │ exports      │
                                      └──────────────┘
```

Trust boundaries (TB):
- **TB1 Internet → `ingress`**: untrusted payloads; only signature-verified requests are persisted.
- **TB2 Internet → `app`**: browser sessions and API keys; all input untrusted.
- **TB3 `app`/`worker`/`ingress` → Postgres**: separate DB roles; RLS is the last line of defence.
- **TB4 Workers → providers (Meta, Shopify, SES, SMS, Razorpay)**: outbound with decrypted tokens held only in memory for the call duration.
- **TB5 Platform → merchant endpoints** (outbound webhooks): we sign; merchant verifies. SSRF risk lives here.
- **TB6 Staff → admin console / cloud consoles**: highest privilege; SSO + hardware-key 2FA + audit.
- **TB7 CI/CD → production**: GitHub Actions OIDC to AWS and Vercel; no long-lived cloud keys in CI.

---

## 4. Threat model — STRIDE table mapped to ASVS L2

Legend: S = Spoofing, T = Tampering, R = Repudiation, I = Information disclosure, D = Denial of service, E = Elevation of privilege. Likelihood (L) and Impact (Imp) are H/M/L. ASVS references are 4.0.3 numbering (see §2.3). "Test" points to doc 11 case IDs.

| # | STRIDE | Asset / entry point | Threat | L | Imp | Planned control(s) | ASVS 4.0.3 | Test (doc 11) |
|---|---|---|---|---|---|---|---|---|
| T01 | S | Login (email+password) | Credential stuffing against merchant staff accounts | H | H | Better Auth rate limit per IP + per account (Upstash), breached-password check (k-anonymity HIBP range API [EXT-VERIFY]), 12-char min, progressive delay, lockout notice email | V2.1.1, V2.1.7, V2.2.1 | AUTH-003..006 |
| T02 | S | Google OAuth login | Account takeover via unverified email linking | M | H | Only link Google identity to an existing account when Google `email_verified=true` and the user confirms via emailed link; never auto-merge | V2.5.x, V3.5.x | AUTH-008 |
| T03 | S | Owner/admin accounts | Phished password on a high-privilege account | M | H | Mandatory 2FA (TOTP or passkey/WebAuthn) for `owner` and `admin` roles; enforced at role grant; step-up re-auth for destructive actions | V2.7, V2.8, V4.3.1 | AUTH-010..014 |
| T04 | S | Meta webhook (`ingress`) | Forged inbound message / status event | M | H | Verify `X-Hub-Signature-256` HMAC-SHA256 over raw body with app secret, constant-time compare; reject before parse [EXT-VERIFY] | V13.1.x, V9.2 | SEC-001..003 |
| T05 | S | Shopify webhook (`ingress`) | Forged order/checkout event triggering messages | M | H | Verify `X-Shopify-Hmac-Sha256` (base64 HMAC-SHA256 with app client secret) over raw body [EXT-VERIFY]; map `X-Shopify-Shop-Domain` to `stores` row | V13.1.x | SEC-004..006 |
| T06 | S | Public API | Stolen / leaked API key used by attacker | M | H | Keys hashed (§10), prefix shown, scopes (`scopes text[]`), optional IP allowlist, last-used tracking, GitHub secret-scanning partner pattern (planned P2) [EXT-VERIFY], instant revoke | V2.10, V4.1.3 | API-003..008 |
| T07 | T | Tenant data via app bug | IDOR: user of workspace A reads/edits workspace B rows by changing an ID | H | H | Forced RLS with `app.workspace_id` GUC; composite FKs; IDs are UUIDv7 (not guessable but not relied on) | V4.2.1, V4.1.1 | RLS-001..060 |
| T08 | T | Inbound events | Replay of a valid signed webhook to re-trigger a journey | M | M | Idempotency on provider event ID (unique `(provider, external_event_id)`), timestamp window where provider supplies one, Shopify `X-Shopify-Webhook-Id` dedupe [EXT-VERIFY] | V13.2.x, V11.1.x | SEC-007, CHAOS-005 |
| T09 | T | `audit_logs` | Insider or compromised admin erases evidence | L | H | Append-only: no UPDATE/DELETE grants to any runtime role, trigger blocks changes (D8-5), daily hash-chain anchor exported to S3 with Object Lock | V7.3.3, V7.3.4 | AUD-001..008 |
| T10 | T | Wallet / `wallet_ledger` | Balance tampering or double credit via race | M | H | Ledger append-only, balance derived; idempotency key on Razorpay payment ID; `SELECT … FOR UPDATE` on wallet row; Razorpay webhook signature check [EXT-VERIFY] | V11.1.x, V1.11 | BIL-008..012 |
| T11 | T | Journey definitions | Tampering with published journey version | L | M | `journey_versions` immutable once published; edits create new version; audit entry | V11.1.2 | JRN-010 |
| T12 | R | Campaign sends | Merchant disputes "we never sent that broadcast" | M | M | `audit_logs` row on campaign launch with actor, audience size, cost estimate; `campaign_runs` immutable; message-level `message_events` | V7.1.x, V7.2.x | AUD-003 |
| T13 | R | Consent changes | Merchant or shopper disputes opt-in/opt-out | M | H | `consent_events` append-only with `notice_version`, `source`, `actor`, `captured_at`, `withdrawn_at` (D8 / doc 00 §6.1) | V7.1.x | CNS-001..020 |
| T14 | R | Staff support actions | Support engineer impersonates merchant silently | L | H | Impersonation only via break-glass flow: merchant consent toggle or ticket ID, time-boxed (60 min), banner shown in merchant UI, `audit_logs` entries in the *merchant's* workspace | V7.1.3, V4.3.1 | ADM-004..006 |
| T15 | I | `provider_credentials` | DB dump leaks Meta/Shopify tokens | M | H | Envelope encryption: per-workspace DEK wrapped by KMS CMK, AES-256-GCM with AAD; plaintext never logged (§9) | V6.2.x, V6.4.x | SEC-010..014 |
| T16 | I | Logs / traces | PII (phone, email, message body) leaked to log vendor | H | M | Structured logger with redaction allow-list; message bodies never logged; phone shown as last-4 masked; OTel attribute scrubber in collector (doc 12) | V7.1.1, V8.3.4 | SEC-020..022 |
| T17 | I | Exports / CSV downloads | Data exfiltration by a low-role member | M | H | Export permission only for roles granted in doc 02 matrix; exports async to S3, signed URL 15 min, audit + email to owner | V4.1.x, V8.3.x | RBAC-015, SEC-023 |
| T18 | I | Supabase Data API | Browser accesses tables directly with anon key | M | H | Data API disabled or schema not exposed; no grants for `anon`/`authenticated`; CI check asserts no grants (doc 11 RLS-058) | V4.1.x, V14.x | RLS-058 |
| T19 | I | Outbound webhooks | SSRF — merchant registers `http://169.254.169.254/` or internal hostnames | M | H | HTTPS only, DNS resolve + block private/link-local/loopback ranges (IPv4+IPv6), re-check after redirects (no redirects followed), egress via fixed-IP proxy | V12.6.1, V5.2.6 | WHK-010..012 |
| T20 | I | Error pages / API errors | Stack traces leak internals | M | L | Generic error bodies with `request_id`; detailed errors only in logs | V7.4.1 | SEC-024 |
| T21 | D | `ingress` | Shopify webhook storm (bulk import, BFCM sale) overwhelms DB | H | H | Ingress does only verify + single INSERT; processing async in Trigger.dev with per-workspace concurrency keys; backpressure alerts (doc 12) | V11.1.4 (business logic limits) | CHAOS-003, PERF-004 |
| T22 | D | Public API | Abuse or runaway client loop | H | M | Upstash sliding-window limits per key + per workspace + per IP; 429 with `Retry-After`; plan-based quotas | V11.1.4, V13.2.x | API-010..012 |
| T23 | D | Meta sender reputation | One spamming merchant degrades shared app standing / triggers Meta enforcement | M | H | Abuse controls §12: trial caps, consent attestation on import, quality-rating auto-pause, block-rate monitor | V11.1.x | ABU-001..010 |
| T24 | D | Trigger.dev queue | Poison job retries forever, starving others | M | M | Max attempts, exponential backoff with jitter, DLQ, per-queue concurrency limits | V11.1.x | CHAOS-008 |
| T25 | E | RBAC | `marketer` calls owner-only endpoint (billing, member roles) | M | H | Central `authorize(action, resource)` policy function; deny-by-default; every route declares a permission; CI test enumerates routes without a permission (fails build) | V4.1.1, V4.1.3, V4.1.5 | RBAC-001..020 |
| T26 | E | DB roles | App role bypasses RLS (e.g., uses table owner or `postgres` role) | L | H | Runtime roles are NOT owners, no `BYPASSRLS`; `FORCE ROW LEVEL SECURITY`; pgTAP asserts role attributes | V4.1.x, V1.4.x | RLS-055..057 |
| T27 | E | Supply chain | Malicious npm package or compromised GitHub Action | M | H | Lockfile, `npm ci`, Renovate with 3-day cooldown, pinned Action SHAs, Socket/OSV scan in CI [EXT-VERIFY tool choice], branch protection, signed commits for release tags | V14.2.x, V10.3.x | CI gates (doc 12 §5) |
| T28 | E | Cloud consoles | Compromised staff laptop → AWS/Supabase/Vercel admin | L | H | SSO with hardware-key 2FA for all consoles, least privilege, no standing prod DB superuser access, JIT access with audit | V1.2.x | ops review |
| T29 | T | Template content | Merchant injects script into email template rendered in our UI preview | M | M | Email HTML sanitised server-side for preview in sandboxed iframe (`sandbox` attr, separate origin); CSP on app | V5.3.x, V14.4.x | SEC-025..026 |
| T30 | I | CSV contact import | Formula injection when merchant re-exports to Excel | M | L | Prefix cells starting with `= + - @` with `'` on export | V5.3.10 | CON-012 |
| T31 | S | Session cookies | Session fixation / theft via XSS | L | H | HttpOnly, Secure, SameSite=Lax cookies; session rotation on login and privilege change; strict CSP with nonces | V3.2.x, V3.4.x, V14.4.3 | AUTH-015..018 |
| T32 | T | CSRF on state-changing UI routes | Cross-site form posts | L | M | SameSite cookies + Origin header check on all non-GET server actions | V4.2.2 | SEC-027 |

32 rows. Residual risks with H×H after controls: T07 (relies on correct GUC setting in every code path — mitigated by the "fail closed" function in §7.3), T21 (capacity), T23 (merchant behaviour outside our control).

---

## 5. Authentication

### 5.1 Identity provider: Better Auth (doc 00 §2)
- **Methods at P1:** email + password, Google OAuth, email magic link (optional, for invitations). Passkeys (WebAuthn) as a 2FA factor and optionally as primary login once Better Auth's passkey plugin is validated in a spike [EXT-VERIFY plugin maturity].
- **Org/workspace plugin** maps to our `workspaces`, `workspace_members`, `invitations`. A user can belong to many workspaces; the active workspace is chosen per session and stored server-side in the session record (not in a client-editable cookie).
- **Password policy (ASVS V2.1):** min 12 characters, max 128, no composition rules, check against breached-password corpus, allow paste, show strength meter. Stored with the library's default slow hash (scrypt/argon2id per Better Auth config) [EXT-VERIFY default algorithm]; we will configure argon2id if supported.
- **Email verification** required before a workspace can connect WhatsApp or send any message.
- **Account recovery:** emailed single-use token, 30-minute TTL, invalidates all sessions on password change, notifies owner of the workspace when an admin/owner resets.

### 5.2 Sessions
| Setting | Value (planned) |
|---|---|
| Storage | Server-side session table managed by Better Auth (DB) + Redis cache for lookups |
| Cookie | `__Host-` prefix, HttpOnly, Secure, SameSite=Lax, Path=/ |
| Idle timeout | 12 hours (staff UI); 30 minutes idle for admin console |
| Absolute lifetime | 14 days; admin console 8 hours |
| Rotation | On login, 2FA completion, role change, workspace switch |
| Revocation | "Sign out all devices" for users; owners can revoke any member's sessions; removing a member revokes instantly |
| Step-up | Re-auth (password or 2FA) within last 10 minutes required for: changing roles, transferring ownership, rotating webhook secrets, creating API keys, exporting contacts, requesting workspace deletion, changing payout/billing details |

### 5.3 Two-factor authentication
- **Mandatory for `owner` and `admin`** in every workspace and for all `admin_users` (our staff, hardware key or passkey only — no TOTP for staff).
- Enforcement point: when a member is granted `owner`/`admin`, the grant is pending until they enrol 2FA (max 7 days grace for the first owner at signup; actions in the step-up list are blocked until enrolment).
- Factors: TOTP (RFC 6238) and passkeys. SMS OTP is **not** offered (SIM swap risk, DLT cost).
- Recovery codes: 10 single-use codes, hashed, shown once.
- Workspace setting "Require 2FA for all members" available on all plans (we do not gate security features by plan — consistent with doc 00 §5 "plans differ by volume").

### 5.4 API authentication (detail in §10 and doc 06)
- Bearer API keys with scopes for server-to-server.
- OAuth 2.1 client flow is reserved for the P2 MCP server (doc 15). Not in P1.
- **No Basic auth** anywhere (contrast: Interakt and Bik use Basic auth [DIGEST §3][CONFIRMED], [DIGEST §8][CONFIRMED]).

---

## 6. Authorisation (RBAC)

### 6.1 Source of truth
The roles and the full permission matrix are owned by **doc 02 (PRD v2) §2**: `owner` (exactly one per workspace), `admin`, `marketer`, `support_agent`, `analyst`, `developer` (new in v2) and `billing`, plus platform staff in `admin_users`. This document does not restate the matrix; it defines how it is enforced. If doc 02 and this doc disagree, doc 02 wins on *who can do what*, this doc wins on *how it is enforced*.

Roles are stored in `workspace_members.role` backed by the `roles` enum (doc 00 §9). Our staff are in `admin_users`, which is separate from merchant roles and never shares a session with a merchant account.

### 6.2 Enforcement model
1. **Permission catalogue** in code: `permissions.ts` lists actions like `campaign.launch`, `contacts.export`, `billing.manage`, `api_keys.create`, `webhooks.manage`, `members.manage`, `journeys.publish`, `consent.override`, `erasure.request`.
2. **Role → permissions map** generated from doc 02's matrix (single JSON file; reviewed in PR by Product).
3. **Every route handler / server action** must call `authorize(ctx, permission, resource?)` before any data access. A lint rule and a CI test enumerate all route files and fail if any lacks a declared permission (doc 11 RBAC-001).
4. **Database does tenant isolation; app does role checks.** RLS ensures *which workspace*; RBAC ensures *which action*. We do not encode roles in RLS policies at P1 except for two sensitive tables where a DB backstop is cheap:
   - `provider_credentials`: readable only by `app_worker` role (the UI role `app_user` gets no SELECT on ciphertext columns — UI sees only status columns through a view).
   - `api_keys`: `app_user` can SELECT only `id, name, prefix, scopes, last_used_at, created_at, revoked_at` via column grants; hash column is readable only by the API-auth function (`SECURITY DEFINER`).
5. **API keys** carry `scopes text[]` (D8-6). The scope list mirrors permission names (`contacts:read`, `contacts:write`, `messages:send`, `campaigns:read`, `webhooks:manage`, …). A key can never exceed the permissions of the member who created it at creation time; if that member is removed, the key keeps working (keys belong to the workspace) but the owner is notified and the key is flagged for review.

### 6.3 Sensitive actions (always audited, step-up required)
Granting/revoking `admin`; transferring ownership; connecting/disconnecting a WABA or Shopify store; rotating provider credentials; creating/revoking API keys; adding/rotating webhook endpoints and secrets; exporting contacts; bulk deleting contacts; overriding consent; launching a broadcast above 10,000 recipients (HYPOTHESIS threshold); wallet withdrawal/refund requests; deleting the workspace.

### 6.4 Admin console (our staff)
- Separate route group under the same `app` project but behind a separate hostname (e.g. `admin.<domain>`), IP allow-list (office VPN / Cloudflare Access style zero-trust — tool OPEN), staff SSO, hardware-key 2FA.
- Default access is **metadata only** (workspace name, plan, usage counters, health). Viewing tenant PII requires a **break-glass session**: reason + ticket ID, 60-minute expiry, writes `audit_logs` rows into the merchant's workspace so the merchant can see them.
- DB access for the admin console uses role `app_admin_ro` which does **not** have `BYPASSRLS`; instead it sets `app.workspace_id` for the specific tenant being viewed, plus `app.actor_kind='staff'`. Cross-tenant aggregate views (counts, usage) are exposed via `SECURITY DEFINER` functions that return no PII.

---

## 7. Tenant isolation design

### 7.1 D8 rules restated as engineering checks (doc 00 §6.6)
| D8 rule | Engineering control | Automated check |
|---|---|---|
| 1. `workspace_id NOT NULL` on every tenant table | Migration template; table registry `meta.tenant_tables` | pgTAP: every table in registry has `workspace_id uuid NOT NULL` (RLS-051) |
| 2. Child tables carry `workspace_id` (incl. `journey_versions`, `segment_members`) | Fixed the gap found in prior `001_init.sql` [DIGEST §17] | pgTAP column checks (RLS-052) |
| 3. Composite FKs `(workspace_id, id)` | Every parent has `UNIQUE (workspace_id, id)`; children reference both columns | pgTAP: no single-column FK from a tenant table to another tenant table (RLS-053) |
| 4. RLS enabled + forced | `ALTER TABLE … ENABLE ROW LEVEL SECURITY; ALTER TABLE … FORCE ROW LEVEL SECURITY;` | pgTAP: `relrowsecurity` and `relforcerowsecurity` true (RLS-054) |
| 5. `audit_logs` append-only | No UPDATE/DELETE grants + `BEFORE UPDATE OR DELETE` trigger raises | pgTAP (AUD-001..004) |
| 6. `api_keys` `scopes text[]`, hash + prefix only | Column design; no plaintext column exists | pgTAP column checks (API-001) |

Global (non-tenant) tables: `plans`, `playbooks`, `feature_flags` (global rows; per-workspace overrides carry `workspace_id`), `admin_users`, `roles` enum. These have RLS enabled with read-only policies for runtime roles and writes only by `app_migrator` / admin functions.

### 7.2 Database roles
| Role | Used by | Login | Owns tables | BYPASSRLS | Grants (summary) |
|---|---|---|---|---|---|
| `app_migrator` | CI migration job only | yes (CI via OIDC-fetched secret) | yes | no (FORCE RLS applies anyway) | DDL |
| `app_user` | `app` Vercel project (UI + API) | yes | no | **no** | DML on tenant tables subject to RLS; column-restricted on `provider_credentials`, `api_keys` |
| `app_worker` | Trigger.dev jobs | yes | no | **no** | DML subject to RLS; SELECT on `provider_credentials` ciphertext |
| `app_ingress` | `ingress` Vercel project | yes | no | **no** | `INSERT` on `inbound_events` only + `EXECUTE` on `ingress_resolve_workspace()` (see §24 C1) |
| `app_admin_ro` | Admin console | yes | no | **no** | SELECT subject to RLS; EXECUTE on admin aggregate functions |
| `app_backup_ro` | Daily logical dump job (doc 12) | yes | no | yes (needed for full dump) — credentials held only in the backup runner, rotated monthly | SELECT all |
| `anon`, `authenticated` (Supabase built-ins) | none | — | no | no | **REVOKE ALL** on schema `public` tenant tables |

`app_backup_ro` is the only BYPASSRLS role; it is not reachable from any internet-facing deployment.

### 7.3 Session context via GUC (fail-closed)
Every DB transaction from `app_user`, `app_worker` and `app_admin_ro` begins with:

```sql
BEGIN;
SELECT set_config('app.workspace_id', $1, true);   -- true = local to this transaction
SELECT set_config('app.actor_id',     $2, true);   -- user id, api key id, or job id
SELECT set_config('app.actor_kind',   $3, true);   -- 'user' | 'api_key' | 'job' | 'staff'
-- … queries …
COMMIT;
```

`set_config(..., true)` is the function form of `SET LOCAL`, which is safe with Supavisor transaction pooling because it ends with the transaction [EXT-VERIFY pooler behaviour]. Session-level `SET` is **banned** by lint rule because it leaks across pooled connections.

Helper function (planned, Architecture owns final SQL in doc 05):

```sql
CREATE SCHEMA IF NOT EXISTS app;

CREATE OR REPLACE FUNCTION app.current_workspace_id()
RETURNS uuid
LANGUAGE plpgsql STABLE
AS $$
DECLARE v text;
BEGIN
  v := current_setting('app.workspace_id', true);  -- returns NULL if unset
  IF v IS NULL OR v = '' THEN
    RAISE EXCEPTION 'app.workspace_id not set' USING ERRCODE = '42501';
  END IF;
  RETURN v::uuid;
END $$;
```

Raising instead of returning NULL means a forgotten `set_config` causes a loud error in tests and Sentry, not a silent empty result.

Standard policy pattern for each tenant table `t`:

```sql
ALTER TABLE t ENABLE ROW LEVEL SECURITY;
ALTER TABLE t FORCE ROW LEVEL SECURITY;

CREATE POLICY t_tenant_select ON t FOR SELECT
  TO app_user, app_worker, app_admin_ro
  USING (workspace_id = app.current_workspace_id());

CREATE POLICY t_tenant_insert ON t FOR INSERT
  TO app_user, app_worker
  WITH CHECK (workspace_id = app.current_workspace_id());

CREATE POLICY t_tenant_update ON t FOR UPDATE
  TO app_user, app_worker
  USING (workspace_id = app.current_workspace_id())
  WITH CHECK (workspace_id = app.current_workspace_id());

CREATE POLICY t_tenant_delete ON t FOR DELETE
  TO app_user, app_worker
  USING (workspace_id = app.current_workspace_id());
```

Exceptions:
- `audit_logs`: SELECT + INSERT policies only; no UPDATE/DELETE policy and no grant.
- `consent_events`, `wallet_ledger`, `message_events`, `webhook_deliveries`: append-only in the same way (INSERT + SELECT only). Corrections are new rows.
- `inbound_events`: `app_ingress` INSERT policy `WITH CHECK (workspace_id IS NOT NULL)` using the resolver (C1); workers read with tenant policy.
- `workspaces`: policy `id = app.current_workspace_id()`.
- `workspace_members` listing "my workspaces" across tenants (workspace switcher) uses a `SECURITY DEFINER` function `app.my_workspaces(user_id)` that returns only id/name/role for that user; no cross-tenant table read.

Performance: every tenant table gets an index whose **first column is `workspace_id`**; policies use a plain equality so the planner can use it. `app.current_workspace_id()` is `STABLE` so it is evaluated once per statement. Doc 11 PERF-010 checks plan shapes.

### 7.4 Composite foreign keys (example)

```sql
-- parent
ALTER TABLE contacts ADD CONSTRAINT contacts_ws_id_uk UNIQUE (workspace_id, id);
-- child
ALTER TABLE messages
  ADD CONSTRAINT messages_contact_fk
  FOREIGN KEY (workspace_id, contact_id)
  REFERENCES contacts (workspace_id, id);
```

This closes the prior gap where `messages.contact_id` could point at another tenant's contact [DIGEST §17].

### 7.5 pgTAP test skeleton (runs in CI on every migration — doc 11 §6, doc 12 §5)

```sql
-- tests/db/rls_isolation.test.sql
BEGIN;
SELECT plan(12);

-- Fixtures: two workspaces, one contact each (inserted as app_migrator)
INSERT INTO workspaces (id, name) VALUES
  ('00000000-0000-0000-0000-0000000000a1','WS A'),
  ('00000000-0000-0000-0000-0000000000b1','WS B');
INSERT INTO contacts (id, workspace_id, display_name) VALUES
  ('00000000-0000-0000-0000-00000000c0a1','00000000-0000-0000-0000-0000000000a1','Alice'),
  ('00000000-0000-0000-0000-00000000c0b1','00000000-0000-0000-0000-0000000000b1','Bob');

-- 1. Structural checks
SELECT ok( (SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE relname='contacts'),
           'contacts: RLS enabled and forced');
SELECT col_not_null('public','segment_members','workspace_id','segment_members.workspace_id NOT NULL');
SELECT col_not_null('public','journey_versions','workspace_id','journey_versions.workspace_id NOT NULL');

-- 2. Role attribute checks
SELECT is( (SELECT rolbypassrls FROM pg_roles WHERE rolname='app_user'), false, 'app_user has no BYPASSRLS');
SELECT is( (SELECT rolbypassrls FROM pg_roles WHERE rolname='app_worker'), false, 'app_worker has no BYPASSRLS');

-- 3. Behavioural checks as app_user
SET LOCAL ROLE app_user;

SELECT throws_ok($$ SELECT count(*) FROM contacts $$, '42501', NULL,
                 'no GUC → query fails closed');

SELECT set_config('app.workspace_id','00000000-0000-0000-0000-0000000000a1', true);
SELECT is( (SELECT count(*)::int FROM contacts), 1, 'WS A sees only its own contact');
SELECT is( (SELECT display_name FROM contacts LIMIT 1), 'Alice', 'WS A sees Alice, not Bob');

SELECT is( (WITH u AS (UPDATE contacts SET display_name='x'
             WHERE id='00000000-0000-0000-0000-00000000c0b1' RETURNING 1)
            SELECT count(*)::int FROM u), 0, 'WS A cannot update WS B contact');

SELECT throws_ok($$ INSERT INTO contacts (id, workspace_id, display_name)
                   VALUES (gen_random_uuid(),'00000000-0000-0000-0000-0000000000b1','Mallory') $$,
                 '42501', NULL, 'WS A cannot insert a row into WS B');

SELECT throws_ok($$ INSERT INTO messages (id, workspace_id, contact_id, channel)
                   VALUES (gen_random_uuid(),'00000000-0000-0000-0000-0000000000a1',
                           '00000000-0000-0000-0000-00000000c0b1','whatsapp') $$,
                 '23503', NULL, 'composite FK blocks cross-tenant contact reference');

SELECT throws_ok($$ UPDATE audit_logs SET action='x' $$, NULL, NULL, 'audit_logs is append-only');

SELECT * FROM finish();
ROLLBACK;
```

A generator script will emit the same 6 behavioural assertions (select own, cannot select other, cannot update other, cannot delete other, cannot insert into other, composite FK) for every table in `meta.tenant_tables`, so new tables are covered automatically. Doc 11 §7 lists the ~60 named isolation cases.

### 7.6 Other isolation layers
- **Storage (Supabase Storage / S3):** object keys prefixed `ws/<workspace_id>/…`; downloads only via server-generated signed URLs after RBAC check; buckets private; no public buckets except the marketing site assets.
- **Redis:** all keys prefixed `ws:<workspace_id>:`; no cross-tenant keys except global rate-limit buckets.
- **Trigger.dev:** every job payload carries `workspace_id`; job wrapper sets the GUC before any DB call; jobs that fan out (broadcast) pass workspace_id to children; concurrency key per workspace so one tenant cannot starve others.
- **Analytics:** `daily_metrics` and later ClickHouse tables carry `workspace_id`; ClickHouse access only via server API that injects the workspace filter (row policies in ClickHouse when introduced [EXT-VERIFY]).
- **Logs:** `workspace_id` is a log attribute so support can filter; logs themselves are internal only.

---

## 8. Secrets management (platform secrets)

| Secret | Where stored | Who can read | Rotation |
|---|---|---|---|
| Meta app secret (for webhook HMAC + token exchange) | Vercel env (encrypted, "sensitive" type) for `ingress` + AWS Secrets Manager for workers | `ingress`, workers | On suspicion; Meta allows reset [EXT-VERIFY]; dual-secret window not available from Meta → plan a 5-minute maintenance window |
| Shopify app client secret | Same | `ingress`, `app` (OAuth), workers | Shopify supports secret rotation with overlap [EXT-VERIFY] |
| Razorpay key secret + webhook secret | AWS Secrets Manager | billing worker, `ingress` | Yearly + on staff exit |
| DB passwords per role | Supabase + Vercel env | respective project | 90 days (automated via script, doc 12 RB-24) |
| Better Auth secret (cookie signing) | Vercel env | `app` | Yearly; supports old-secret list for overlap [EXT-VERIFY] |
| API key pepper | AWS Secrets Manager (fetched at cold start) | `app` | Versioned; old pepper kept for verify-only until all keys re-hashed on next use |
| KMS CMK | AWS KMS (never leaves HSM) | IAM roles of workers only | Automatic annual rotation enabled [EXT-VERIFY] |

Rules:
- No secrets in Git (pre-commit gitleaks + GitHub secret scanning + push protection).
- No long-lived AWS access keys: Vercel and GitHub Actions use OIDC federation to assume IAM roles [EXT-VERIFY Vercel OIDC support]; Trigger.dev workers use a scoped IAM user only if OIDC is unavailable (OPEN, tracked in §24 C3).
- Separate AWS accounts for prod and non-prod; KMS keys never shared across accounts.

---

## 9. Provider-token envelope encryption

### 9.1 What is encrypted
`provider_credentials` rows (doc 00 §9) hold: Meta system-user / business integration tokens from Embedded Signup, Shopify offline access tokens, SES/Resend API keys if merchant-owned, SMS aggregator API keys and DLT entity data (P2), Razorpay keys if merchant-supplied (none in P1), outbound webhook signing secrets (we also encrypt these — they are secrets the merchant relies on).

### 9.2 Key hierarchy
```
AWS KMS CMK  alias/platform-prod-tenant-kek   (symmetric, ap-south-1, auto-rotate yearly)
   └── per-workspace DEK (256-bit) generated by KMS GenerateDataKey
          with EncryptionContext {"workspace_id": "<uuid>", "purpose": "provider_credentials"}
          stored ONLY in wrapped form in workspace_keys.encrypted_dek
             └── AES-256-GCM encrypts each credential value

AWS KMS HMAC key alias/platform-prod-erasure-hmac   (HMAC_SHA_256 key spec) [EXT-VERIFY]
   └── per-workspace erasure key = KMS GenerateMac(message = "erasure-v1|" || workspace_id)
          (deterministic; never stored; cached in worker memory ≤ 15 min)
```

New table requested (see §26): `workspace_keys (workspace_id, key_version, purpose, kms_key_arn, encrypted_dek, created_at, retired_at)`.

### 9.3 Encrypt / decrypt procedure
- **Encrypt:** load (or create) active DEK for workspace → KMS `Decrypt` with the same EncryptionContext → plaintext DEK in memory → generate 96-bit random nonce → AES-256-GCM with **AAD = `workspace_id || provider_credentials.id || key_version || field_name`** → store `ciphertext`, `nonce`, `auth_tag` (or combined), `key_version`. Zero the DEK buffer after use (best effort in Node).
- **Decrypt:** only in `app_worker` (Trigger.dev) and in the `app` OAuth callback path where a token must be stored. The UI never decrypts. Decrypted tokens live only in function scope; never in logs, traces, errors or job payloads (jobs pass `credential_id`, not the token).
- **Caching:** decrypted DEKs may be cached in worker memory for ≤ 5 minutes keyed by `(workspace_id, key_version)` to cut KMS calls; never in Redis.
- **KMS cost/limits:** KMS charges per 10k requests and has per-account request quotas [EXT-VERIFY]; with caching, ESTIMATE < 2 KMS calls per workspace per active minute.

### 9.4 Rotation
| Layer | Trigger | Method |
|---|---|---|
| CMK | Yearly automatic (KMS keeps old versions for decrypt) | No re-encryption needed |
| DEK | Every 12 months, staff exit with key access, or suspected exposure of a workspace | Create `key_version+1`; background job re-encrypts that workspace's credentials; mark old `retired_at`; delete old wrapped DEK after 30 days |
| Provider token | Meta token invalidation, Shopify app uninstall/reinstall, merchant-initiated "reconnect" | Replace credential row; old ciphertext overwritten; audit entry |
| Erasure HMAC key | Never rotated per workspace (rotation would break pseudonymised joins); the KMS HMAC key can be rotated only by creating a new key and new `erasure-v2` label for new workspaces | Documented exception |

### 9.5 Crypto-shredding on workspace deletion
When a workspace is deleted (after the retention grace period in §17), we delete its wrapped DEKs. Any credential ciphertext that survives in backups becomes undecryptable. This is our main answer for "erase from backups" — backups age out on their own schedule (doc 12 §7) while secrets inside them are already dead.

---

## 10. API key design

- **Format:** `plt_live_<8-char prefix>_<32-byte random, base62>` (test keys `plt_test_…`). The `plt_` prefix makes keys detectable by secret scanners.
- **Storage (`api_keys`):** `id, workspace_id, name, prefix, key_hash, hash_version, scopes text[], created_by, created_at, last_used_at, last_used_ip, expires_at, revoked_at, allowed_ips cidr[]` (final columns owned by doc 05). No plaintext column exists.
- **Hash:** `HMAC-SHA256(pepper_vN, full_key)`. A slow password hash is unnecessary because keys have 190+ bits of entropy; HMAC with a server-side pepper means a DB leak alone does not allow offline verification.
- **Lookup:** find by `prefix` (indexed, unique), then constant-time compare of the HMAC.
- **Shown once** at creation; UI shows prefix + last 4 thereafter.
- **Expiry:** optional; default none, but owner gets a reminder at 365 days of age.
- **Scopes** enforced per endpoint (doc 06 lists scope per route).
- **Rate limits** per key and per workspace (§12).
- **Leak response:** if a key is found in public (GitHub scanning partner programme in P2 [EXT-VERIFY]) → auto-revoke + email owner.

---

## 11. Webhook security

### 11.1 Inbound — Meta WhatsApp Cloud API [EXT-VERIFY all items in this subsection]
- **Subscription verification:** GET with `hub.mode=subscribe`, `hub.verify_token`, `hub.challenge`; respond with challenge only if verify token matches our configured value (constant-time compare).
- **Event POSTs:** header `X-Hub-Signature-256: sha256=<hex>` = HMAC-SHA256 of the **raw request body** using the Meta **app secret**. Our ingress will:
  1. Read raw bytes (disable body parsing in the Next.js route; use `request.arrayBuffer()`).
  2. Reject if header missing → 401.
  3. Compute HMAC with current app secret; compare with `crypto.timingSafeEqual` on equal-length buffers → 401 on mismatch.
  4. Only then parse JSON, resolve workspace by `phone_number_id` / WABA ID via `ingress_resolve_workspace()`, INSERT into `inbound_events` with `provider='meta'`, `external_event_id` (message ID / status ID), `received_at`, raw payload (JSONB) — and respond 200 fast.
- Meta retries failed deliveries for a period [EXT-VERIFY duration]; our idempotency key absorbs duplicates.
- Body size cap 1 MB at ingress (Meta payloads are small; media is fetched separately with the token).

### 11.2 Inbound — Shopify [EXT-VERIFY all items in this subsection]
- Header `X-Shopify-Hmac-Sha256` = **base64** HMAC-SHA256 of the raw body with the app's client secret. Compare in constant time after base64 decode.
- Also read `X-Shopify-Topic`, `X-Shopify-Shop-Domain`, `X-Shopify-Webhook-Id` (dedupe key), `X-Shopify-Triggered-At`, `X-Shopify-API-Version`.
- Respond within Shopify's timeout (about 5 seconds) [EXT-VERIFY]; Shopify retries on failure and may remove a subscription after sustained failures [EXT-VERIFY] — hence ingress must be minimal and highly available (doc 12 SLO).
- **Mandatory privacy webhooks** for App Store apps: `customers/data_request`, `customers/redact`, `shop/redact` [EXT-VERIFY]. These feed our erasure flow (§18).
- OAuth install: verify `hmac` query parameter on install/callback, validate `state` nonce, validate `shop` parameter matches `*.myshopify.com` pattern [EXT-VERIFY].
- **Shopify Billing** callbacks and app-uninstalled webhook (`app/uninstalled`) trigger credential revocation and journey pause.

### 11.3 Inbound — Razorpay [EXT-VERIFY]
`X-Razorpay-Signature` HMAC-SHA256 with webhook secret over raw body. Payment confirmation is additionally verified by API fetch of the payment before crediting `wallet_ledger`.

### 11.4 Outbound webhooks (ours → merchant endpoints)
P1 requirement (doc 00 §4): retries, exponential backoff, dead-letter queue and replay. Security design:

- **Signing scheme** (compatible with the "Standard Webhooks" convention [EXT-VERIFY]):
  - Headers: `webhook-id` (unique delivery ID, stable across retries), `webhook-timestamp` (Unix seconds), `webhook-signature: v1,<base64(HMAC-SHA256(secret, id + "." + timestamp + "." + raw_body))>`.
  - Secret per `webhook_endpoints` row, format `whsec_<base64 32 bytes>`, stored encrypted (§9).
  - Merchants are told to reject timestamps older than 5 minutes and to dedupe on `webhook-id`.
- **Secret rotation:** new secret issued; for 24 hours we send **two signatures** (space-separated `v1,<new> v1,<old>`) so merchants can roll without downtime.
- **Retries:** schedule (HYPOTHESIS, doc 06 owns final): immediate, 30 s, 2 min, 10 min, 30 min, 1 h, 3 h, 6 h, 12 h, 24 h (10 attempts over ~47 h) with ±20% jitter; 2xx = success; 410 Gone = disable endpoint; other 4xx/5xx/timeouts (10 s) = retry.
- **No silent auto-disable:** after the final attempt, the delivery moves to `webhook_dead_letters`; the endpoint is marked `failing` (not disabled) and the owner + developer roles get an email. An endpoint is auto-paused only after 3 days of 100% failure, with notice, and all events during pause go to the DLQ for replay. Contrast Interakt's auto-disable after 5 failures in 10 minutes with no retries [DIGEST §3][CONFIRMED].
- **Replay:** UI and API to replay a single delivery or a time range from `webhook_dead_letters`; replay uses a new `webhook-id` suffix `…:replay:<n>` and a fresh timestamp.
- **SSRF protection** (T19): HTTPS only; port 443 only (8443 allowed on request); resolve DNS and reject private (RFC 1918), loopback, link-local (incl. 169.254.169.254), CGNAT 100.64/10, IPv6 ULA/link-local; pin the resolved IP for the request; do not follow redirects; egress through a fixed-IP NAT/proxy whose IPs we publish so merchants can allow-list.
- **Payload minimisation:** events include IDs and the minimum PII needed (phone in E.164 only where the event is about a message); merchants can fetch details via API.
- **Delivery logs** (`webhook_deliveries`) store request headers (signature redacted), status code, latency, and the first 2 KB of the response body, kept 30 days.

---

## 12. Rate limiting and abuse prevention

### 12.1 Rate limits (Upstash Redis, sliding window) — HYPOTHESIS values, tuned in beta
| Surface | Key | Limit |
|---|---|---|
| Login | IP | 20 / 10 min |
| Login | account | 10 / 15 min, then 15-min cool-down + email |
| Password reset / magic link | email | 5 / hour |
| Signup | IP | 10 / hour; Cloudflare Turnstile (or equivalent) challenge after 3 [EXT-VERIFY tool] |
| Public API | API key | 600 / min (all plans; burst 100 / s) — not plan-gated, unlike Interakt's 300/min Growth tier [DIGEST §3][CONFIRMED] |
| Public API | workspace | 1,200 / min across keys |
| `POST /messages` (single send) | workspace | 50 / s, plus Meta throughput ceiling of the phone number [EXT-VERIFY: default ~80 msg/s per number] |
| Contact import | workspace | 5 concurrent imports, 1M rows / day |
| Export | workspace | 10 / day |
| Outbound webhook test | endpoint | 10 / min |
| `ingress` | per source IP | high (10k / min) — signature check is cheap; WAF absorbs floods |

Responses: HTTP 429, `Retry-After`, and `RateLimit-*` headers.

### 12.2 Abuse: spam senders and Meta quality protection
The biggest platform-level risk is one merchant spamming and harming Meta's view of our app (as a Tech Provider) or getting their own numbers restricted. Controls:

| ID | Control | Detail (HYPOTHESIS thresholds) |
|---|---|---|
| ABU-C1 | Business verification before scale | Before the merchant's WABA completes Meta business verification, Meta's own limits apply [EXT-VERIFY]; we add: trial workspaces max 1,000 marketing messages/day and 1 broadcast/day |
| ABU-C2 | Consent attestation on import | CSV import requires choosing a consent source + notice version; rows without consent are imported as contacts but **not** marketing-eligible (consent ledger, doc 07) |
| ABU-C3 | Consent gate at send time | Journey/campaign sender checks `consents` for `marketing` purpose on the channel; `transactional` purpose for COD/order/shipping utility messages; `service` within the customer-service window [EXT-VERIFY window rules] |
| ABU-C4 | Quality rating monitor | Poll/receive phone-number quality and messaging-limit updates from Meta webhooks [EXT-VERIFY event names]; on drop to Medium: warn; on Low/"flagged": auto-pause all marketing broadcasts for that number, keep transactional flowing |
| ABU-C5 | Block / opt-out rate monitor | Per campaign: if STOP/opt-out + block signals exceed 2% of delivered within 1 hour, pause the campaign and notify |
| ABU-C6 | Template-level throttling | Respect Meta template pausing / quality signals [EXT-VERIFY]; never auto-resubmit a rejected template more than 3 times |
| ABU-C7 | New-account velocity | Workspace < 7 days old: broadcasts > 5,000 recipients require manual review by our trust team (admin console queue) |
| ABU-C8 | Content scanning | Basic rules on outgoing broadcast text: URL shorteners blocklist, known phishing domains (Google Safe Browsing API [EXT-VERIFY]), lending/crypto keywords → review queue |
| ABU-C9 | Email reputation | SES bounce and complaint thresholds (SES suggests keeping bounce < 5% and complaint < 0.1% [EXT-VERIFY]); per-workspace sending domains with DKIM/SPF/DMARC verified before send; auto-pause at half the provider limit |
| ABU-C10 | STOP keywords | Inbound "STOP", "UNSUBSCRIBE", Hindi/Hinglish variants ("band karo", "ruko") → `consent_events` withdrawal for marketing on that channel within 1 minute; confirmation message (utility) |
| ABU-C11 | Kill switch | Staff can suspend sending for a workspace or for the whole platform (feature flag) — runbook RB-18 in doc 12 |
| ABU-C12 | Payment fraud | Wallet top-ups: Razorpay risk signals; card top-ups capped for new accounts (₹25,000 first 7 days, HYPOTHESIS) |

---

## 13. Application security baseline

- **Input validation:** Zod schemas at every API boundary; reject unknown fields on write endpoints.
- **Output encoding:** React default escaping; `dangerouslySetInnerHTML` banned by lint except in the sandboxed email-preview component.
- **CSP:** `default-src 'self'; script-src 'self' 'nonce-…' 'strict-dynamic'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'` (plus needed third parties, e.g., Razorpay checkout, Shopify App Bridge for embedded admin [EXT-VERIFY embedded-app CSP requirements: Shopify requires `frame-ancestors` to allow the shop admin domain for embedded apps]).
- **Headers:** HSTS (preload after 30 days stable), `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy` minimal.
- **File uploads** (media for templates, CSV imports): size caps (CSV 50 MB, media per Meta limits [EXT-VERIFY]), MIME sniffing, stored in private bucket, images re-encoded server-side, no SVG uploads.
- **SQL:** parameterised queries only (query builder / Drizzle or Kysely — doc 04 decides); raw SQL requires review label.
- **Dependency management:** Renovate, OSV scanning, `npm audit` gate on high/critical in prod deps.
- **SAST:** Semgrep (or CodeQL) on PR; secrets scanning; IaC scanning for Terraform.
- **DAST:** OWASP ZAP baseline against preview deployments weekly; authenticated scan against staging before each release train.
- **Pentest:** external pentest before public launch (budget ESTIMATE ₹4–8 lakh, OPEN vendor), then yearly and after major architecture change.
- **Bug bounty:** `security.txt` + private disclosure email at launch; paid programme after SOC 2 Type I.

---

## 14. PII inventory and data map

### 14.1 PII inventory (by data class)
| Class ID | Data class | Examples | Source | Canonical tables | Sensitivity | Encryption |
|---|---|---|---|---|---|---|
| D1 | Shopper identifiers | phone (E.164), email, Shopify customer ID, name | Shopify webhooks/API, CSV import, inbound WhatsApp | `contacts`, `contact_identities` | High (personal data) | At rest (Supabase disk encryption) + TLS |
| D2 | Shopper address & order data | shipping address, items, amounts, payment method (COD/prepaid), order status | Shopify | `orders`, `order_items`, `checkouts`, `fulfillments` | High | At rest |
| D3 | Consent records | purpose, channel, notice_version, source, actor, timestamps | Checkout, imports, inbound STOP, API | `consents`, `consent_events` | High (legal evidence) | At rest; append-only |
| D4 | Message content & metadata | template params, rendered body, media IDs, delivery statuses, clicks | Our sends + Meta/SES status webhooks | `messages`, `message_events`, `inbound_messages` | High (may contain order details) | At rest |
| D5 | Behavioural events | browse/product views, cart events, journey enrolments | Shopify, storefront pixel (P1 browse abandonment) | `checkouts`, `journey_enrollments`, `journey_step_runs`, `attribution_touches`, `conversions` | Medium | At rest |
| D6 | Raw webhook payloads | Full JSON from Meta/Shopify | `ingress` | `inbound_events` | High (contains D1/D2/D4) | At rest; short retention |
| D7 | Merchant staff accounts | name, email, password hash, 2FA secrets, sessions, IPs | Signup | `workspace_members`, Better Auth tables, `invitations` | High | 2FA secrets encrypted (app-level) |
| D8 | Provider credentials & secrets | Meta tokens, Shopify tokens, webhook secrets | OAuth / Embedded Signup | `provider_credentials`, `webhook_endpoints` | Critical | Envelope (§9) |
| D9 | Billing data | GSTIN, billing address, invoices, payment refs (no card numbers — Razorpay holds) | Merchant | `subscriptions`, `invoices`, `wallets`, `wallet_ledger`, `payment_transactions`, `message_charges` | Medium (business) | At rest |
| D10 | Security & audit logs | actor, IP, user agent, action, target | System | `audit_logs`, log platform | Medium | At rest; append-only |
| D11 | API & webhook delivery logs | request metadata, response snippets | System | `webhook_deliveries`, `webhook_dead_letters`, API access logs | Medium | At rest |
| D12 | Pseudonymised aggregates | HMAC'd contact keys in rollups after erasure | Erasure flow | `daily_metrics`, `conversions` (pseudonymised) | Low | — |
| D13 | Erasure requests | requester, scope, status, proof | Merchant / Shopify redact webhook | `erasure_requests` | Medium | At rest |

No special-category data is intentionally collected (DPDP Act has no special category list like GDPR, but health/financial data in free-text replies is possible) [EXT-VERIFY]. Free-text inbound replies (D4) may contain anything; we treat D4 as High.

We do **not** store full card numbers, UPI PINs or bank credentials; Razorpay is the PCI-scoped party [EXT-VERIFY Razorpay PCI scope for our integration type].

### 14.2 Data map (flows)
| Flow | From → To | Data classes | Transport | Location |
|---|---|---|---|---|
| F1 | Shopify → `ingress` → `inbound_events` → workers → commerce tables | D1, D2, D5, D6 | HTTPS + HMAC | India (Vercel bom1 [EXT-VERIFY], Supabase ap-south-1) |
| F2 | Meta → `ingress` → `inbound_events` → `inbound_messages`, `message_events` | D1, D4, D6 | HTTPS + HMAC | India |
| F3 | Workers → Meta Cloud API (send) | D1 (phone), D4 | HTTPS + bearer token | Meta infrastructure (outside India — Meta is a separate controller/processor for WhatsApp transport) [EXT-VERIFY] |
| F4 | Workers → SES / Resend (email) | D1 (email), D4 | HTTPS | SES ap-south-1; Resend region OPEN [EXT-VERIFY] |
| F5 | Workers → merchant webhook endpoints | D1 (minimal), D4 metadata | HTTPS + signature | Merchant's choice (merchant is fiduciary) |
| F6 | App UI ↔ browser | All tenant classes per RBAC | HTTPS | — |
| F7 | Job orchestration via Trigger.dev | Job payloads (IDs only, no PII by rule) | HTTPS | Trigger.dev cloud region OPEN [EXT-VERIFY] — see §24 C3 |
| F8 | Logs/traces → observability vendor | D10, IDs, masked phone | HTTPS | Vendor region OPEN; CERT-In logs copy in India (§16) |
| F9 | Backups → S3 ap-south-1 | All | TLS + SSE-KMS | India |
| F10 | Billing → Razorpay / Shopify Billing | D9 | HTTPS | India / Shopify (outside India) |
| F11 | Error tracking (Sentry) | Stack traces, request IDs, user ID (no PII bodies) | HTTPS | Vendor region OPEN |

Rule for F7, F8, F11: **no shopper PII in payloads** — job payloads carry IDs; the worker reads PII from the DB in India. A lint rule and runtime scrubber enforce this.

---

## 15. DPDP Act 2023 obligations [EXT-VERIFY — entire section; counsel review required, OPEN]

Our understanding (to be confirmed by Indian privacy counsel — doc 00 §8 lists "DPDP counsel engagement" as an owner decision):
- The Digital Personal Data Protection Act, 2023 was passed in August 2023, and the DPDP Rules were notified in November 2025 with a phased commencement: Data Protection Board provisions immediately, consent-manager provisions after ~12 months, and most fiduciary obligations (notice, consent, security safeguards, breach notification, rights) after ~18 months, i.e. around **May 2027** [EXT-VERIFY exact dates]. We plan to be compliant **at P1 launch** anyway, because merchants will ask and Shopify/Meta terms already require privacy hygiene.
- Penalties go up to ₹250 crore per instance for failure to take reasonable security safeguards [EXT-VERIFY].

### 15.1 Obligation table
| Obligation (our reading) | Who bears it | What PLATFORM will provide (planned) |
|---|---|---|
| **Notice** before/at consent: itemised data, purpose, how to withdraw, how to complain to the Board, in English or any 8th-Schedule language on request [EXT-VERIFY] | Merchant (fiduciary) for shoppers; PLATFORM for staff users | `notice_version` field on every consent; notice templates (English + Hindi starter text, counsel-reviewed) merchants can embed at checkout/popups; our own privacy notice for staff users |
| **Consent**: free, specific, informed, unconditional, unambiguous, clear affirmative action; as easy to withdraw as to give [EXT-VERIFY] | Merchant | Three purposes (`marketing`, `transactional`, `service` — doc 00 §6.1) per contact × channel; STOP keyword withdrawal; one-click unsubscribe in email; `consent_events` evidence. Deriving `transactional` consent from an order with phone + checkout notice is **OPEN for counsel** (doc 00 §6.1) — it may instead rest on "legitimate use" for a voluntarily provided purpose [EXT-VERIFY s.7(a)] |
| **Legitimate uses** without consent (e.g., data voluntarily provided for a specified purpose) [EXT-VERIFY] | Merchant | Product does not rely on this for marketing; possibly for order-status utility messages (counsel) |
| **Processor contract**: fiduciary may engage a processor only under a valid contract [EXT-VERIFY] | Merchant + PLATFORM | DPA (§20) accepted at signup / by Shopify install; enterprise signed copy |
| **Security safeguards** (encryption, access control, logs, backups, contracts with processors) — Rules list minimum measures and **1-year log retention** for detection/investigation [EXT-VERIFY] | Both | Everything in §§5–13; log retention table §17 |
| **Breach notification**: inform each affected Data Principal without delay, and the Data Protection Board — initial intimation without delay and detailed report within **72 hours** [EXT-VERIFY] | Fiduciary (merchant); processor must inform fiduciary | Our DPA commits us to notify the merchant **without undue delay and within 24 hours** of confirmation (HYPOTHESIS commitment, tighter than law to leave merchant time); breach runbook RB-30 (doc 12) produces per-workspace affected-contact lists and draft notices |
| **Erasure** when consent withdrawn or purpose no longer served, unless retention required by law; processor must also erase [EXT-VERIFY] | Merchant, executed by us | Erasure flow §18; per-contact and per-workspace; Shopify `customers/redact` and `shop/redact` wired in |
| **Rights of Data Principal**: access summary, correction/completion/updating, erasure, grievance redressal, nominate [EXT-VERIFY] | Merchant | Contact detail export (JSON/CSV) per contact; edit; erase; grievance contact field in workspace settings shown in notice templates |
| **Grievance redressal** within the period set by Rules (we understand up to 90 days) [EXT-VERIFY] | Merchant; PLATFORM for staff users | Our own grievance officer contact published; SLA 30 days for our users |
| **Children's data**: verifiable parental consent for under-18s; no tracking/behavioural monitoring/targeted advertising directed at children [EXT-VERIFY] | Merchant | Merchant terms prohibit knowingly targeting minors; product offers no age fields; flag for counsel whether D2C categories (toys) need extra steps |
| **Significant Data Fiduciary** extra duties (DPO in India, DPIA, audits) if notified [EXT-VERIFY] | Possibly large merchants; PLATFORM unlikely early | Not planned at P1; revisit at 10k merchants |
| **Cross-border transfer**: permitted except to countries the government restricts [EXT-VERIFY] | Both | Keep primary data in India anyway (§14.2) |
| **Data retention / erasure for large platforms** (e.g., e-commerce entities above a user threshold must erase after a period of inactivity with prior notice) [EXT-VERIFY applicability to merchants] | Large merchants | Inactivity-based purge option per workspace (P2) |

### 15.2 Our own fiduciary duties (staff users, leads)
Privacy notice; cookie banner for marketing site (analytics opt-in); account deletion self-serve for users not owning a workspace; grievance officer; breach runbook.

---

## 16. CERT-In incident reporting and log retention [EXT-VERIFY — entire section]

Our understanding of CERT-In Directions under section 70B(6) of the IT Act, dated 28 April 2022:
- **Report specified cyber incidents to CERT-In within 6 hours** of noticing them or being brought to notice. The list of reportable incident types is broad (e.g., targeted scanning of critical systems, compromise of systems, unauthorised access to IT systems/data, website defacement, malicious code attacks, attacks on servers, identity theft/spoofing/phishing, data breaches and data leaks, attacks on IoT, attacks on application/cloud, DoS/DDoS…).
- **Maintain logs of all ICT systems for a rolling 180 days within Indian jurisdiction** and provide them to CERT-In on request.
- **Synchronise clocks** to NTP servers of NIC or NPL (or traceable sources).
- **Designate a Point of Contact** and register with CERT-In.
- Additional obligations exist for VPN/cloud/data-centre providers and virtual asset providers; we believe those categories do not apply to us as a SaaS application, but counsel must confirm.

### 16.1 Planned implementation
| Requirement | Plan |
|---|---|
| 6-hour reporting | Sev1/Sev2 security incident runbook (doc 12 RB-29) has a "CERT-In clock" started at detection; the Incident Commander decides reportability within 2 hours; Security Engineer files the report by hour 5. Template pre-filled (incident type, systems, indicators, actions). |
| Point of contact | Security Engineer (primary) + founder (backup), registered before launch. |
| 180-day logs in India | Application, ingress, auth, admin-console, DB audit and AWS CloudTrail logs are shipped to an **S3 bucket in ap-south-1** (Object Lock governance mode, 400-day retention to also cover the DPDP 1-year guidance) in addition to whatever observability vendor we use. Vercel log drains → our collector → S3 (doc 12 §8). |
| Clock sync | Vercel/AWS/Supabase hosts use provider NTP (Amazon Time Sync etc.); we record that provider time sources are traceable and document it; all timestamps UTC ISO-8601 with ms. Counsel to confirm provider NTP is acceptable [EXT-VERIFY]. |
| Evidence preservation | On Sev1 security incidents, snapshot affected logs to a legal-hold prefix. |

---

## 17. Retention table per data class (planned defaults — merchant-configurable within limits)

| Class | Data | Default retention | Merchant can change? | After retention | Legal driver |
|---|---|---|---|---|---|
| D1 | Contacts & identities | Life of workspace; or 24 months after last activity (opt-in auto-purge, P2) | Yes (shorter) | Erase (§18) | DPDP purpose limitation [EXT-VERIFY] |
| D2 | Orders, items, checkouts, fulfilments | 3 years from order date (abandoned checkouts: 90 days) | Shorter allowed | Erase / pseudonymise | Merchant tax records are kept in Shopify, not here |
| D3 | `consents`, `consent_events` | Life of contact + 3 years after withdrawal or erasure (evidence), stored pseudonymised after erasure | No (minimum) | Pseudonymised evidence retained | Proof of consent; limitation periods (counsel) |
| D4 | `messages` (rendered body) | 13 months | Shorter allowed | Body deleted; metadata kept pseudonymised | Disputes, analytics |
| D4 | `message_events` | 13 months raw; rollups forever in `daily_metrics` | Shorter allowed | Delete | — |
| D4 | `inbound_messages` | 13 months | Shorter allowed | Delete | — |
| D5 | `attribution_touches`, `journey_step_runs`, `journey_enrollments` | 13 months | Shorter allowed | Delete / rollup | — |
| D6 | `inbound_events` (raw payloads) | **7 days** (30 days for failed-processing rows) | No | Hard delete | Minimisation; replay window |
| D7 | Staff accounts | Life of account + 30 days | — | Delete; audit references keep user ID only | — |
| D8 | `provider_credentials` | Until disconnect; immediate overwrite on disconnect | — | Overwrite + delete; DEK shredded on workspace deletion | Security |
| D9 | Invoices, `wallet_ledger`, `payment_transactions`, `message_charges` | **8 years** | No | Archive (cold S3) | Income-tax/GST record-keeping [EXT-VERIFY period: Companies Act 8 yrs, GST 72 months after annual return] |
| D10 | `audit_logs` | 2 years in DB; 400 days minimum copy in S3 India | No | Archive | CERT-In 180 days, DPDP Rules 1 year [EXT-VERIFY], SOC 2 |
| D10 | Application/infra logs | 30 days hot in vendor; **400 days** in S3 ap-south-1 | No | Delete | CERT-In / DPDP [EXT-VERIFY] |
| D11 | `webhook_deliveries` | 30 days | No | Delete | — |
| D11 | `webhook_dead_letters` | 14 days (replay window) | No | Delete | — |
| D12 | Pseudonymised aggregates | Life of workspace | — | Delete with workspace | — |
| D13 | `erasure_requests` | 3 years (proof of erasure; contains only HMAC of the identifier after completion) | No | Delete | Accountability |
| — | Backups (doc 12 §7) | PITR 7–14 days; daily logical dumps 35 days; monthly 12 months | No | Expire by S3 lifecycle | Restore needs; crypto-shredding covers secrets |
| — | Whole workspace after cancellation | Read-only 30 days, then deletion; Shopify `shop/redact` timing honoured [EXT-VERIFY: Shopify sends shop/redact ~48h after uninstall] | Owner can request immediate deletion | Hard delete + DEK shred | DPDP, Shopify |

Retention jobs: nightly Trigger.dev job per table class, batched deletes by partition where tables are partitioned by month (`messages`, `message_events`, `inbound_events`, `webhook_deliveries` — doc 05). Dropping old partitions is preferred to row deletes.

---

## 18. Erasure flow (per-workspace KMS-derived HMAC-SHA256)

### 18.1 Triggers
1. Merchant action in UI ("Erase contact") or API `DELETE /v1/contacts/{id}?erase=true`.
2. Shopify `customers/redact` webhook [EXT-VERIFY].
3. Shopper request forwarded by merchant (we do not take erasure requests directly from shoppers for merchant data — we forward to the merchant within 2 business days because the merchant is the fiduciary).
4. Workspace deletion / Shopify `shop/redact` (whole-tenant erasure).

### 18.2 Pseudonymisation key (doc 00 §6.2 — binding)
- `K_ws = KMS.GenerateMac(KeyId=alias/platform-prod-erasure-hmac, MacAlgorithm=HMAC_SHA_256, Message="erasure-v1|" || workspace_id)` [EXT-VERIFY API].
- `pseudo(x) = HMAC-SHA256(K_ws, normalise(x))` where normalise = E.164 for phones, lower-case trimmed for emails, string for Shopify customer IDs.
- Why: plain SHA-256 of a phone number is reversible by brute force (India has ~10^10 mobile numbers); a per-workspace secret key makes it infeasible without KMS access, and different workspaces get unlinkable pseudonyms (no cross-merchant profiling — also a contrast to any "network" model).
- `K_ws` is never stored; generated on demand by `app_worker` with IAM permission `kms:GenerateMac` on that key only.

### 18.3 Steps (Trigger.dev job `erase-contact`, idempotent)
1. Create `erasure_requests` row: `workspace_id, contact_id, source (ui|api|shopify_redact|workspace_delete), requested_by, requested_at, status='pending', due_by = requested_at + 30 days (HYPOTHESIS internal SLA; Shopify requires completion within 30 days [EXT-VERIFY])`.
2. Compute `pseudo_id = pseudo(primary identifier)`; store on the request.
3. Add `pseudo(phone)` and `pseudo(email)` to `suppression_list` so a later import or Shopify sync cannot silently re-create marketing eligibility for an erased person (suppression is by HMAC, not by plaintext). Re-creation via a *new* order is allowed (new data, new purpose) but marketing consent starts empty.
4. Cancel active `journey_enrollments` for the contact; cancel scheduled messages.
5. Hard-delete: `contact_identities`, `inbound_messages` bodies, `messages` rendered bodies and params, `segment_members` rows, `checkouts` linked to the contact, order PII fields (name, address, phone, email set to NULL; order totals and line items kept for revenue analytics with `contact_id` replaced by NULL and `contact_pseudo_id = pseudo_id`).
6. Pseudonymise: `consent_events` keep purpose/timestamps/notice_version but identifier columns replaced with `pseudo_id` (evidence that consent existed and was withdrawn); `attribution_touches`, `conversions` keep `pseudo_id`.
7. Delete `contacts` row.
8. Purge `inbound_events` rows containing the identifier (search by HMAC index column populated at ingest — planned `inbound_events.subject_pseudo_ids uuid[]`/`bytea[]`; else they age out within 7 days anyway).
9. Emit outbound webhook `contact.erased` (payload: contact ID, pseudo_id — so merchant systems can mirror) and `audit_logs` row.
10. Mark `erasure_requests.status='completed'`, `completed_at`; keep the pseudo_id only.
11. Backups: not edited. They expire per doc 12 §7 (≤ 35 days daily, 12 monthly — the monthly copies are the long tail; see §24 C5). On restore, the erasure replay job re-applies all `erasure_requests` completed after the backup timestamp **before** the restored DB serves traffic (doc 12 RB-08 step).

### 18.4 Whole-workspace erasure
Steps 4–10 for all contacts via partition drops where possible; delete `provider_credentials`; revoke Meta/Shopify tokens via API [EXT-VERIFY revocation endpoints]; delete Storage prefix `ws/<id>/`; shred `workspace_keys` DEKs; keep invoices and ledger (D9, legal) with contact PII already absent; keep `audit_logs` for the D10 period.

---

## 19. Breach and incident handling (security)

Severity aligns with doc 12 §11 and doc 11's bug matrix. Security-specific additions:

| Step | Time from detection | Owner |
|---|---|---|
| Declare incident, open channel, assign Incident Commander (IC) | 0–15 min | First responder |
| Contain (revoke keys, kill switch, block IPs, rotate secrets) | 0–2 h | IC + Security |
| CERT-In reportability decision | ≤ 2 h | Security Engineer + founder |
| CERT-In report filed (if reportable) | ≤ 6 h [EXT-VERIFY] | Security Engineer |
| Merchant notification (affected workspaces) | ≤ 24 h after confirmation (DPA commitment, HYPOTHESIS) | Founder + Support lead |
| Support merchants' notices to Board / Data Principals (DPDP) | Board detailed report ≤ 72 h [EXT-VERIFY] | Merchant (fiduciary) with our data |
| Notify Meta / Shopify if platform tokens or app secret involved | As per their terms [EXT-VERIFY] | Founder |
| Post-incident review | ≤ 5 business days | IC |

---

## 20. Data Processing Agreement (DPA) — outline

Planned to be counsel-drafted; outline only. Published at `/legal/dpa` with version history; accepted click-through at signup and via Shopify install terms; countersigned PDF for Scale/Enterprise on request.

1. **Parties and roles** — merchant = Data Fiduciary; PLATFORM = Data Processor (DPDP Act 2023); GDPR-style controller/processor terms as a rider for merchants with EU shoppers (P2).
2. **Subject matter, duration, nature and purpose** — messaging, automation, analytics for the merchant's customers; for the term of the subscription plus deletion period.
3. **Categories of Data Principals and personal data** — references §14 classes D1–D6.
4. **Instructions** — process only on documented instructions (product configuration + API calls = instructions); notify if an instruction seems unlawful.
5. **Confidentiality** — staff bound by confidentiality; access on least privilege; break-glass access logged and visible to merchant.
6. **Security measures** — Annex listing §§5–13 controls (encryption, RLS, 2FA, logging, backups, pentest).
7. **Sub-processors** — list (§21), 30 days' advance notice of changes by email + RSS, merchant right to object and terminate the affected service with pro-rata refund.
8. **Assistance with Data Principal rights** — export, correction, erasure tooling; forwarding of requests within 2 business days.
9. **Breach notification** — without undue delay and within 24 hours of confirmation (HYPOTHESIS), with the details needed for the merchant's own DPDP/CERT-In obligations.
10. **Deletion and return** — export available 30 days after cancellation, then deletion within 30 days; backups expire per schedule; certificate of deletion on request.
11. **Audit rights** — provide SOC 2 / ISO reports when available; until then, security questionnaire answers + pentest summary; on-site audits for Enterprise at merchant cost.
12. **Data location** — primary storage and processing in India (ap-south-1); listed exceptions (Meta transport, any sub-processor outside India) with safeguards.
13. **Liability** — linked to the main terms; counsel to set caps.
14. **Government access requests** — notify merchant unless legally prohibited.
15. **Order of precedence** — DPA prevails over main terms for data protection matters.

Contrast: Retner's terms were found to have no separate DPA, no sub-processor list and no SLA [DIGEST §2][CONFIRMED]. We will publish all three (SLA in doc 13).

---

## 21. Sub-processor list (planned — not yet contracted)

| Sub-processor | Purpose | Data classes | Location (planned) | Status |
|---|---|---|---|---|
| Supabase Inc. (on AWS) | Primary database, storage | All tenant data | ap-south-1 Mumbai [EXT-VERIFY] | Planned |
| Vercel Inc. | App hosting, ingress, edge network, logs | All in transit; logs | Functions bom1 Mumbai [EXT-VERIFY]; edge global | Planned |
| Amazon Web Services (India) | KMS, S3 backups/log archive, SES email, Secrets Manager, CloudTrail | All (backups), D1/D4 (email) | ap-south-1 | Planned |
| Trigger.dev | Background jobs orchestration | Job metadata (IDs only by rule) | OPEN [EXT-VERIFY] (see §24 C3) | Planned |
| Upstash | Redis (rate limits, caches, idempotency keys) | IDs, hashed keys | ap-south-1 if available [EXT-VERIFY] | Planned |
| Meta Platforms | WhatsApp Cloud API transport | D1 phone, D4 | Global | Required by channel (Meta also has its own terms with merchant) |
| Shopify | Commerce data source; Shopify Billing | D1, D2, D9 | Global | Required for Shopify merchants |
| Razorpay | Payments for direct billing and wallet | D9 | India | Planned |
| Resend (alternative to SES) | Email sending | D1 email, D4 | OPEN [EXT-VERIFY] | Optional behind adapter |
| Sentry (or equivalent) | Error tracking | IDs, stack traces (PII scrubbed) | OPEN — EU/US | Planned |
| Observability vendor (Grafana Cloud / Axiom / Better Stack — doc 12 decides) | Logs, metrics, traces | D10, masked IDs | OPEN | Planned |
| Status page provider | Public status | none | — | Planned |
| Email support / helpdesk tool | Merchant support tickets | Merchant staff contacts; may include shopper data in screenshots | OPEN | Planned |
| SMS aggregator (DLT) | P2 SMS | D1 phone, D4 | India | P2 |
| LLM provider(s) | P2 AI features | D4 (minimised) | OPEN | P2 — not active in P1 |

---

## 22. Competitor weaknesses we will avoid (from the digest only)

| Weakness seen | Source | Our planned design |
|---|---|---|
| Interakt webhooks auto-disable after 5 failures in 10 minutes and do **no retries**; 3-second response requirement | [DIGEST §3][CONFIRMED] | 10 retries over ~47 h with backoff + jitter, DLQ, replay; endpoint marked failing not disabled; 10-second timeout (§11.4) |
| Zoko webhooks are **unsigned** | [DIGEST §10][CONFIRMED] | HMAC-SHA256 signatures with timestamp + ID, dual-signature rotation (§11.4) |
| Bik API uses **Basic auth** | [DIGEST §8][CONFIRMED] | Scoped bearer API keys, hashed at rest, prefix-identifiable, IP allow-list option (§10) |
| Interakt API uses Basic auth | [DIGEST §3][CONFIRMED] | Same as above |
| Retner: no SLA or separate DPA in terms; no sub-processor list | [DIGEST §2][CONFIRMED] | Public DPA (§20), sub-processor list with change notice (§21), single SLA table (doc 13) |
| Most competitors gate API, webhooks and RBAC behind higher plans | [DIGEST §15][CONFIRMED pattern; exceptions Bik, Zoko] | API, webhooks, RBAC, 2FA enforcement on all plans (doc 00 §5) |
| Bik RBAC only on Scale+ | [DIGEST §8][CONFIRMED] | RBAC on all plans |
| Retner/GoKwik show ISO/SOC 2/PCI badges | [DIGEST §1][CONFIRMED], [DIGEST §2][CONFIRMED] | We show **no badge until the report/certificate exists** (§23); a "Security" page lists actual controls instead |
| Retner G2 shows badges with 0 reviews | [DIGEST §2][CONFIRMED] | No unearned trust marks |

---

## 23. Compliance roadmap (HYPOTHESIS timeline, months from P1 build start)

| Month | Milestone |
|---|---|
| 0–1 | Security policies v1 (access control, incident response, change management, vendor management, data retention, acceptable use); risk register; asset inventory; choose compliance automation tool (Vanta/Drata/Sprinto — OPEN, cost ESTIMATE USD 7–15k/yr [EXT-VERIFY]) |
| 1–3 | Controls built into P1: SSO+2FA on all consoles, MDM on laptops, background checks for staff with prod access, CI gates, logging to S3 India, backups + restore drill |
| 3 (P1 launch ~wk 12–14) | External pentest done and high/critical fixed; public Security page; DPA + sub-processor list published; CERT-In POC registered |
| 3–5 | SEC-MAP-5: re-map controls to ASVS 5.0 [EXT-VERIFY]; vendor risk reviews of all sub-processors; tabletop incident exercise #1 |
| ~8 | **SOC 2 Type I** report (point-in-time) — HYPOTHESIS; requires auditor engagement by month 5 |
| 8–14 | SOC 2 Type II observation window (minimum 3 months, typical 6) [EXT-VERIFY]; ISO 27001 ISMS: scope, Statement of Applicability, internal audit, management review |
| **13–16** | **ISO 27001:2022 certification** (Stage 1 + Stage 2 audit) — HYPOTHESIS |
| ~14–17 | SOC 2 Type II report — HYPOTHESIS |
| Ongoing | Yearly pentest; quarterly access reviews; DPDP readiness review before Rules' main obligations commence (~May 2027) [EXT-VERIFY] |

Budget ESTIMATE (year 1): compliance tool USD 7–15k, SOC 2 Type I audit USD 8–20k, pentest ₹4–8 lakh, ISO 27001 certification body ₹3–6 lakh [all EXT-VERIFY market rates]. Owner decision (§25).

---

## 24. Challenges to doc 00 (we do not silently diverge)

| # | Topic | Issue | Our proposal |
|---|---|---|---|
| C1 | `inbound_events` and D8-1 (`workspace_id NOT NULL`) with `app_ingress` "insert only" | Ingress must know the workspace to satisfy NOT NULL, but "insert only" forbids reading `channel_accounts` / `stores` to resolve it | Grant `app_ingress` EXECUTE on one `SECURITY DEFINER` function `ingress_resolve_workspace(provider text, external_account_id text) RETURNS uuid` (reads only the mapping). Events that cannot be resolved (e.g., webhook for an uninstalled shop) go to a new non-tenant table `inbound_events_unrouted` (platform-only, 7-day retention) — **new table requested** |
| C2 | Envelope encryption needs a home for wrapped DEKs | Not in canonical list | **New table requested:** `workspace_keys` (§26) |
| C3 | Data residency of Trigger.dev and observability vendors | Doc 00 fixes ap-south-1 for KMS but not job/log vendors; CERT-In wants logs in India [EXT-VERIFY] | Rule: job payloads carry IDs only; log copy to S3 ap-south-1; owner to confirm Trigger.dev region or self-host Trigger.dev workers in ap-south-1 (OPEN) |
| C4 | Doc 00 says "RLS on every tenant table" but does not define global tables | `plans`, `playbooks`, `feature_flags`, `admin_users` are global | Treat as non-tenant tables with RLS read-only policies; `feature_flags` per-workspace overrides carry `workspace_id` |
| C5 | Erasure vs backups | Monthly backups kept 12 months (doc 12) keep erased PII up to a year | Accept with erasure replay on restore + disclose in DPA; or cap monthly backups at 3 months (owner decision) |
| C6 | Transactional consent derivation (doc 00 §6.1 OPEN) | DPDP "legitimate use" may be the better legal basis than "derived consent" | Counsel to decide; product supports both (purpose `transactional` with `source='order_checkout_notice'` or `basis='legitimate_use'` column — doc 05 to add `basis` if counsel agrees) |
| C7 | Doc 00 section numbering (§9 before §8) | Cosmetic | None |

## 25. Owner decisions needed (security/privacy)
1. Engage DPDP counsel now (needed for notice templates, transactional consent basis, DPA) — doc 00 §8.
2. Compliance automation tool + SOC 2 auditor budget (§23).
3. Trigger.dev cloud vs self-hosted workers in India (C3).
4. Monthly backup retention 12 vs 3 months (C5).
5. Pentest vendor and budget before launch.
6. Who is the CERT-In point of contact and grievance officer (needs a named person; owner's agency is a sole proprietorship — legal entity question in doc 00 §8 affects who registers).

## 26. New tables requested (for Architecture / doc 05)
| Table | Columns (proposed) | Tenant? |
|---|---|---|
| `workspace_keys` | `workspace_id uuid NOT NULL`, `key_version int NOT NULL`, `purpose text NOT NULL check in ('provider_credentials','webhook_secrets')`, `kms_key_arn text NOT NULL`, `encrypted_dek bytea NOT NULL`, `created_at timestamptz NOT NULL default now()`, `retired_at timestamptz`, PK `(workspace_id, purpose, key_version)` | Yes (RLS; readable only by `app_worker`) |
| `inbound_events_unrouted` | `id uuid PK`, `provider text`, `external_account_id text`, `external_event_id text`, `headers jsonb`, `payload jsonb`, `received_at timestamptz`, `reason text` | No (platform-only; `app_ingress` INSERT; 7-day retention) |
| `meta.tenant_tables` | `table_name text PK`, `has_rls bool`, `append_only bool` | No (test registry; may be a view over pg_catalog + comments instead) |

Columns requested on existing tables: `inbound_events.subject_pseudo_ids bytea[]` (§18 step 8), `erasure_requests.pseudo_id bytea`, `suppression_list.pseudo_hash bytea`, `consents/consent_events.basis text` (pending counsel, C6), `orders.contact_pseudo_id bytea`.

---

*End of doc 10. Security test cases live in doc 11 (§7 RLS, SEC-, AUTH-, RBAC-, API-, WHK-, ERA-, ABU- prefixes). Logging, backups, alerts and incident runbooks live in doc 12.*
