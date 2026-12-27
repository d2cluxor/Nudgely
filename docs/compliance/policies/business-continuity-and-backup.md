# Business continuity and backup policy

| Field        | Value                                                      |
| ------------ | ---------------------------------------------------------- |
| Owner        | <Engineering lead — name>                                  |
| Version      | 0.1                                                        |
| Status       | Draft — needs owner approval                               |
| Review cycle | Every 12 months and after any restore in anger             |
| Approval     | Approved by \_\_\_\_\_\_\_\_\_\_\_\_ on \_\_\_\_\_\_\_\_\_ |

ISO 27001:2022 Annex A 5.29, 5.30, 8.13, 8.14. SOC 2 A1.2, A1.3, CC7.5, CC9.1.

## 1. What matters most

In order: (1) no data lost or leaked, (2) inbound webhooks received (Meta and Shopify retry for a
while, so short outages lose little [EXT-VERIFY retry windows]), (3) transactional messages sent
(COD confirmations, order updates), (4) the dashboard and inbox, (5) campaigns and analytics.

## 2. Targets

The plan's targets (security plan doc 12 §7.2: 5-minute RPO) need point-in-time recovery, which
the single server does not have yet. These are the honest targets for today and the next step.

| Scenario                              | RPO today (data we may lose)  | RTO today (time to be back)                  | Next step                                                     |
| ------------------------------------- | ----------------------------- | -------------------------------------------- | ------------------------------------------------------------- |
| Bad release                           | 0                             | 30 minutes                                   | Roll back: check out the previous commit, build, `pm2 reload` |
| Bad migration or mistaken data change | Up to 24 hours (nightly dump) | 4 hours                                      | WAL archiving for point-in-time recovery (gap G-13)           |
| Server lost (disk failure, provider)  | Up to 24 hours                | 8 hours                                      | WAL archiving; a documented rebuild on a new VPS              |
| Server compromised                    | Up to 24 hours                | 24 hours (rebuild clean, rotate all secrets) | Same                                                          |
| Hosting provider down for days        | Up to 24 hours                | 48 hours on another provider                 | Keep the off-server backup with a different provider          |
| Meta, Shopify or Resend outage        | 0 (we keep state)             | Depends on them                              | Messages queue and retry; show a banner                       |

## 3. Backups

| What                       | How                                                    | When                                                              | Kept                                                                                                                | Where                                                    |
| -------------------------- | ------------------------------------------------------ | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| Full database              | `pg_dump --format=custom` by `deploy/backup.sh`        | Nightly 02:15 (cron) and before every update (`deploy/update.sh`) | 14 days on the server (`BACKUP_KEEP_DAYS`)                                                                          | Server `~/backups` (mode 700, files 600)                 |
| Off-server copy            | `rclone copy` of each dump when `RCLONE_REMOTE` is set | Nightly                                                           | Set by the remote's lifecycle: target 35 daily + 12 monthly (security plan §17) [owner decision C5: 12 vs 3 months] | `<remote — provider and region; India region preferred>` |
| Settings files and secrets | Copy of the three `.env.local` files                   | On every change                                                   | Until replaced                                                                                                      | Password manager                                         |
| Code                       | Git                                                    | Every push                                                        | Forever                                                                                                             | GitHub                                                   |

Rules:

- The off-server copy is required in production (`docs/DEPLOY.md` §6 says "do not skip").
- Backups contain all personal data. They get the same protection as the database. **Target:**
  encrypt the off-server copy (rclone crypt or provider encryption) — gap G-09.
- Erasure and backups: backups are not edited after an erasure. They age out on schedule.
  After any restore, re-run completed erasures newer than the backup before the service serves
  traffic (security plan §18.3 step 11). **Target:** a script for this replay (gap G-14).
- Tokens inside backups stay encrypted with per-workspace keys.

## 4. Restore drill

- **Monthly:** run `deploy/restore-check.sh`. It restores the newest backup into a throwaway
  database, counts rows in `workspaces`, `contacts`, `orders` and `messages`, then drops it.
  Save the output.
- **Quarterly (recorded drill):** console task "Backup restore drill" (C11). Restore the
  newest **off-server** copy (not the local one) onto a separate machine or database, time it
  from start to "app can read data", check row counts against production, and write in the task:
  backup date, duration (actual RTO), counts, problems, who did it. Attach the script output.
- A failed drill is a Sev 3 incident; two failed in a row is Sev 2.
- **Gap G-05:** no recorded drill exists yet. One passed drill is needed before the Type I audit.

## 5. Continuity plan (short version)

1. The engineering lead and a deputy can both rebuild the server from `docs/DEPLOY.md`. Both have
   access to the password manager vault, the hosting account, DNS and the backup remote.
2. If the server is lost: create a new VPS, follow `docs/DEPLOY.md` §2–4, restore the newest
   backup with `pg_restore`, copy the `.env.local` files from the password manager, point DNS at
   the new IP, check health endpoints, then lift sending brand by brand.
3. Tell brands through the status channel (`<status page or email list>`) within 1 hour of a
   Sev 1 outage, then every hour.
4. If a key person is unavailable, the deputy in `../00-isms-scope-and-context.md` §6 acts.
5. Test the whole plan once a year as part of the incident tabletop.

## 6. Redundancy

Today there is one server: a single point of failure. This risk is accepted for the first few
hundred stores (`../risk-register.md` R-06) with the backup and rebuild plan above. Review when
monthly revenue or brand count passes `<threshold set by owner>`; options are a managed Postgres
with point-in-time recovery and a second app server.
