# Logging and monitoring policy

| Field        | Value                                                      |
| ------------ | ---------------------------------------------------------- |
| Owner        | <Engineering lead — name>                                  |
| Version      | 0.1                                                        |
| Status       | Draft — needs owner approval                               |
| Review cycle | Every 12 months                                            |
| Approval     | Approved by \_\_\_\_\_\_\_\_\_\_\_\_ on \_\_\_\_\_\_\_\_\_ |

ISO 27001:2022 Annex A 8.15, 8.16, 8.17, 8.6, 5.28. SOC 2 CC7.1, CC7.2, CC4.1, A1.1.

## 1. What we log

| Log                        | What it records                                                                                | Where (today)                                                                                           |
| -------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Brand audit log            | Changes by brand users, API keys and staff inside a workspace; secrets redacted by the trigger | `audit_logs` table, append-only (`db/migrations/010_audit_and_guards.sql`); visible in Settings → Audit |
| Platform audit log         | Every console write and every time staff open a brand, with the reason                         | `platform_audit_logs`, append-only (migration 041); Console → Audit                                     |
| Consent history            | Every consent grant and withdrawal                                                             | `consent_events`, append-only                                                                           |
| Money ledger               | Wallet movements                                                                               | `wallet_ledger`, append-only                                                                            |
| Sign-in sessions           | Sessions with IP and user agent                                                                | Better Auth tables (`auth_sessions`, migration 013)                                                     |
| Webhook deliveries         | Outbound delivery attempts and results                                                         | `webhook_deliveries`, dead-letter list                                                                  |
| Application logs           | Web, ingress and worker output and errors                                                      | PM2 log files on the server, rotated by `pm2-logrotate`                                                 |
| Web server logs            | Requests and errors                                                                            | Nginx access and error logs on the server                                                               |
| Server logs                | SSH logins, sudo, system events                                                                | `/var/log/auth.log`, journald on the server                                                             |
| Security programme records | Compliance tasks, access reviews, incidents, retention runs                                    | Console → Compliance (C11)                                                                              |

Rules:

- Never log secrets, full tokens, passwords, two-step codes or message bodies. Log IDs.
- Timestamps are UTC with time zone (Postgres `timestamptz`; ISO-8601 in logs).
- Audit tables are protected twice: privileges revoked and a trigger that blocks update, delete
  and truncate even for the table owner (migration 010).

## 2. How long logs are kept

| Log                             | Target                                                                                        | Today                                                                                                  |
| ------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Audit logs (brand and platform) | 2 years in the database; copy of at least 400 days in India                                   | In the database; no separate copy yet                                                                  |
| Application, Nginx, server logs | At least 180 days, stored in India (CERT-In) [EXT-VERIFY]; 1 year for DPDP Rules [EXT-VERIFY] | Rotated on the server (default pm2-logrotate keeps a few files); **does not meet 180 days** — gap G-03 |

**Plan for G-03:** ship application, Nginx and auth logs daily to an object store in an India
region (for example S3 ap-south-1, or the backup remote in India) with a 400-day lifecycle and
write-once (object lock) if available. Include the log copy in the backup restore drill.

## 3. Monitoring and alerts

| Check                            | How                                                                                                                    | Who is told        |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------ |
| Server errors in web and ingress | `onRequestError` in `src/instrumentation.ts` posts to `ALERT_WEBHOOK_URL`                                              | Team alert channel |
| Worker job failures              | A job that fails for good, a failed schedule, an unhandled rejection post to the same webhook                          | Team alert channel |
| Uptime                           | External monitors on `/api/health` (app) and `/healthz` (go) (`docs/DEPLOY.md` §7)                                     | On-call engineer   |
| Worker heartbeat                 | Cron pings healthchecks.io every 5 minutes while the worker is healthy                                                 | On-call engineer   |
| Disk space and backup size       | Manual `df -h` in the first weeks; target: automatic alert at 80%                                                      | Engineering lead   |
| Platform health                  | Console → Health (`apps/web/src/app/(admin)/admin/health`)                                                             | Developers         |
| Messaging health                 | WhatsApp quality rating and messaging limit per number (`channel_accounts`, migration 004; limit warning in campaigns) | Brand and support  |
| Security control health          | Console → Compliance live checks (C11)                                                                                 | Security lead      |

Alerts are rate-limited (once per 10 minutes per kind, at most 30 an hour per process) so the
channel stays readable.

**Planned:** alerts on many failed sign-ins, new console staff added, a brand opened by staff
outside working hours, and SSH login from a new IP.

## 4. Review

- The on-call engineer reads the alert channel every working day.
- Once a month the security lead does the console task "Security log review" (C11): console
  audit log, failed sign-ins and system health; notes go in the task.
- The security lead reviews the platform audit log (staff opening brands) monthly and samples
  reasons for quality.
- Log review findings go to the incident process if they look like an incident.

## 5. Clocks

The server uses systemd-timesyncd (Ubuntu default) or chrony to keep time. CERT-In asks for sync
with NIC or NPL time servers or traceable sources [EXT-VERIFY]. Action: set the server to use
`time.nplindia.org` or `samay1.nic.in` (gap G-19) and record the setting.

## 6. Evidence

When an incident happens, copy the relevant logs to a separate protected place before they rotate
(incident policy step 4). Record who copied them and when (chain of custody).

## 7. Capacity

The engineering lead checks CPU, memory, disk and database size monthly and before big brands
join. A single VPS is sized at 4 vCPU / 8 GB / 100 GB to start (`docs/DEPLOY.md`). Plan an
upgrade when any of these stays above 70% for a week.
