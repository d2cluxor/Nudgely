# Asset inventory

| Field        | Value                                                      |
| ------------ | ---------------------------------------------------------- |
| Owner        | <Security lead — name>                                     |
| Version      | 0.1                                                        |
| Status       | Draft — needs owner approval                               |
| Review cycle | Quarterly, with the risk register review                   |
| Approval     | Approved by \_\_\_\_\_\_\_\_\_\_\_\_ on \_\_\_\_\_\_\_\_\_ |

ISO 27001:2022 Annex A 5.9. SOC 2 CC6.1, C1.1. Classes: Secret / Confidential / Internal / Public
(`policies/asset-management.md` §3). Angle-bracket fields are for the owner to fill in.

## 1. Production systems

| ID   | Asset                          | What it is                                                                                                                            | Class        | Owner | Location                                          | Notes                                                    |
| ---- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- | ------------ | ----- | ------------------------------------------------- | -------------------------------------------------------- |
| S-01 | Production VPS                 | Ubuntu 24.04; runs Nginx, PM2 apps and PostgreSQL 16                                                                                  | Confidential | EL    | `<provider, plan, data-centre city>`              | Hostname `<…>`, IP `<…>`; firewall SSH + HTTPS only      |
| S-02 | `nudgely-web`                  | Next.js dashboard, platform console `/admin`, public pages, REST API `/api/v1`, phone app API                                         | Confidential | EL    | S-01, port 3000 (localhost)                       | `apps/web`                                               |
| S-03 | `nudgely-ingress`              | Webhooks, short links, payment pages, storefront pixel, chat widget                                                                   | Confidential | EL    | S-01, port 3001 (localhost)                       | `apps/ingress`; public as `go.<domain>`                  |
| S-04 | `nudgely-worker`               | Background jobs and schedules (sending, sync, erasure, retention)                                                                     | Confidential | EL    | S-01, health on localhost:3002                    | `apps/worker`, `packages/jobs`                           |
| S-05 | PostgreSQL 16 database         | All brand and platform data; RLS; roles `app_user`, `app_ingress`, `app_auth`, `app_admin`, `app_definer`, `app_staff`, `app_partner` | Confidential | EL    | S-01, localhost:5432                              | Migrations `db/migrations/001–078`                       |
| S-06 | Nginx + TLS certificates       | Reverse proxy, rate limits, HSTS; Let's Encrypt via certbot                                                                           | Internal     | EL    | S-01                                              | `deploy/nginx/`                                          |
| S-07 | Settings files `.env.local` ×3 | All production secrets (KEK, auth secret, pepper, provider secrets)                                                                   | **Secret**   | EL    | S-01 (mode 600) + password manager                | Never on laptops or in Git                               |
| S-08 | Local backups                  | Nightly `pg_dump` files, 14 days                                                                                                      | Confidential | EL    | S-01 `~/backups`                                  | `deploy/backup.sh`                                       |
| S-09 | Off-server backups             | rclone copy of each dump                                                                                                              | Confidential | EL    | `<remote provider, bucket, region>`               | Encryption: `<yes/no>` (gap G-09)                        |
| S-10 | Domains and DNS                | `app.<domain>`, `go.<domain>`, marketing domain                                                                                       | Internal     | OW    | `<registrar / DNS provider>`                      | Two-factor on account: `<yes/no>`                        |
| S-11 | Phone app builds               | Expo / EAS project; store listings                                                                                                    | Internal     | EL    | Expo, Apple App Store, Google Play                | `apps/mobile`                                            |
| S-12 | Shopify app                    | App configuration and extensions (web pixel)                                                                                          | Internal     | OW    | Shopify Partner dashboard                         | `shopify/`                                               |
| S-13 | Monitoring                     | Uptime monitors, healthchecks.io heartbeat, alert webhook channel                                                                     | Internal     | EL    | `<UptimeRobot / Better Stack>`, `<Slack/Discord>` | `docs/DEPLOY.md` §7                                      |
| S-14 | Status page (planned)          | Public status                                                                                                                         | Public       | SU    | `<tool>`                                          | Gap G-29                                                 |
| S-15 | AWS KMS keys (planned)         | Tenant KEK and erasure HMAC key                                                                                                       | **Secret**   | EL    | `<AWS account, India region>`                     | Gap G-11; `KMS_TENANT_KEK_ID`, `KMS_ERASURE_HMAC_KEY_ID` |

## 2. Data stores and main data sets

| ID   | Data set                                  | Where                                                                                                                                   | Class        | Data classes (plan §14) |
| ---- | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ------------ | ----------------------- |
| D-01 | Shopper contacts and identities           | `contacts`, `contact_identities`                                                                                                        | Confidential | D1                      |
| D-02 | Orders, checkouts, fulfilments            | `orders`, `order_items`, `checkouts`, `fulfillments`                                                                                    | Confidential | D2                      |
| D-03 | Consent evidence                          | `consents`, `consent_events` (append-only)                                                                                              | Confidential | D3                      |
| D-04 | Messages, replies, media                  | `messages`, `inbound_messages`, `media_files`                                                                                           | Confidential | D4                      |
| D-05 | Behaviour and journeys                    | `journey_*`, `attribution_touches`, `conversions`                                                                                       | Confidential | D5                      |
| D-06 | Raw webhook payloads                      | `inbound_events`                                                                                                                        | Confidential | D6                      |
| D-07 | User accounts, sessions, two-step secrets | `users`, `auth_sessions`, `auth_two_factors`, `workspace_members`                                                                       | Confidential | D7                      |
| D-08 | Provider credentials (encrypted)          | `provider_credentials`, `workspace_keys`                                                                                                | **Secret**   | D8                      |
| D-09 | Billing, wallet, invoices                 | `wallet_ledger` (append-only), invoices, payments                                                                                       | Confidential | D9                      |
| D-10 | Audit logs                                | `audit_logs`, `platform_audit_logs` (append-only)                                                                                       | Confidential | D10                     |
| D-11 | Security programme records                | `compliance_task_runs`, `staff_access_reviews`, `workspace_access_reviews`, `security_incidents`, `retention_runs` (C11, migration 078) | Confidential | D10                     |
| D-12 | AI knowledge and memories                 | `ai_knowledge`, `contact_memories`                                                                                                      | Confidential | D4                      |
| D-13 | Application and server logs               | PM2 logs, Nginx logs, `/var/log`                                                                                                        | Confidential | D10                     |

## 3. Code and build

| ID   | Asset             | Location                                  | Class    | Owner | Notes                                              |
| ---- | ----------------- | ----------------------------------------- | -------- | ----- | -------------------------------------------------- |
| C-01 | Source repository | GitHub `d2cluxor/Nudgely`                 | Internal | EL    | Org two-factor required: `<yes/no>` (gap G-08)     |
| C-02 | CI pipeline       | GitHub Actions `.github/workflows/ci.yml` | Internal | EL    | No production secrets in CI                        |
| C-03 | Dependencies      | npm registry via `pnpm-lock.yaml`         | Internal | EL    | OSV-Scanner, `pnpm audit`, Dependabot in CI (G-07) |
| C-04 | These documents   | `docs/compliance/`                        | Internal | SL    | Versioned in Git                                   |

## 4. Vendor and admin accounts

One row per account that can change production or reach data. Two people at most hold admin.

| ID   | Service                        | Purpose                                   | Admin holder(s)      | Two-factor | Notes               |
| ---- | ------------------------------ | ----------------------------------------- | -------------------- | ---------- | ------------------- |
| V-01 | Hosting provider               | VPS                                       | `<name>`, `<deputy>` | `<yes/no>` |                     |
| V-02 | Backup remote                  | Off-server backups                        | `<name>`             | `<yes/no>` |                     |
| V-03 | DNS / registrar                | Domains                                   | `<name>`             | `<yes/no>` |                     |
| V-04 | GitHub organisation            | Code                                      | `<name>`, `<deputy>` | `<yes/no>` |                     |
| V-05 | Meta Business + Meta app       | WhatsApp, Instagram, Embedded Signup      | `<name>`             | `<yes/no>` | App secret in S-07  |
| V-06 | Shopify Partner                | Shopify app                               | `<name>`             | `<yes/no>` |                     |
| V-07 | Razorpay (Nudgely's own)       | Plan billing                              | `<name>`             | `<yes/no>` |                     |
| V-08 | Resend                         | System and brand email                    | `<name>`             | `<yes/no>` |                     |
| V-09 | Anthropic                      | AI replies and AI planner                 | `<name>`             | `<yes/no>` | `ANTHROPIC_API_KEY` |
| V-10 | Expo / EAS                     | Phone app builds and push                 | `<name>`             | `<yes/no>` | `EXPO_ACCESS_TOKEN` |
| V-11 | Google Cloud                   | Google sign-in, RCS (RBM) service account | `<name>`             | `<yes/no>` |                     |
| V-12 | Apple Developer / Google Play  | Store listings                            | `<name>`             | `<yes/no>` |                     |
| V-13 | Password manager               | Company secrets                           | `<name>`, `<deputy>` | `<yes/no>` |                     |
| V-14 | Team chat and email            | Communication, alerts                     | `<name>`             | `<yes/no>` |                     |
| V-15 | Monitoring tools               | Uptime, heartbeat                         | `<name>`             | `<yes/no>` |                     |
| V-16 | TURN server (WhatsApp calling) | Call relay (`CALL_TURN_URL`)              | `<name>`             | `<yes/no>` | Provider `<…>`      |
| V-17 | Compliance tool (when chosen)  | Evidence automation                       | `<name>`             | `<yes/no>` | Gap G-24            |

## 5. End-user devices

| ID   | Device                                     | Holder   | OS / version | Disk encryption | Screen lock | Managed (MDM) | SSH key to prod | Last checked |
| ---- | ------------------------------------------ | -------- | ------------ | --------------- | ----------- | ------------- | --------------- | ------------ |
| E-01 | `<laptop model>`                           | `<name>` | `<…>`        | `<yes/no>`      | `<yes/no>`  | `<yes/no>`    | `<yes/no>`      | `<date>`     |
| E-02 | `<laptop model>`                           | `<name>` | `<…>`        | `<yes/no>`      | `<yes/no>`  | `<yes/no>`    | `<yes/no>`      | `<date>`     |
| E-03 | `<phone with authenticator / Nudgely app>` | `<name>` | `<…>`        | `<yes/no>`      | `<yes/no>`  | n/a           | n/a             | `<date>`     |

## 6. People-related assets

| ID   | Asset                                    | Where                     | Owner |
| ---- | ---------------------------------------- | ------------------------- | ----- |
| P-01 | Contracts, NDAs, policy acknowledgements | `<HR folder>`             | HR    |
| P-02 | Screening records                        | `<HR folder, restricted>` | HR    |
| P-03 | Training records                         | Console task + `<folder>` | SL    |

Owner codes: OW = owner, SL = security lead, EL = engineering lead, SU = support lead, HR = HR owner.
