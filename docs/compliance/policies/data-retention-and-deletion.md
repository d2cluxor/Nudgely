# Data retention and deletion policy

| Field        | Value                                                      |
| ------------ | ---------------------------------------------------------- |
| Owner        | <Security lead — name> with <Grievance officer — name>     |
| Version      | 0.1                                                        |
| Status       | Draft — needs owner approval                               |
| Review cycle | Every 12 months, and when a law or product feature changes |
| Approval     | Approved by \_\_\_\_\_\_\_\_\_\_\_\_ on \_\_\_\_\_\_\_\_\_ |

ISO 27001:2022 Annex A 8.10, 5.33, 5.34. SOC 2 C1.2, CC6.5.

## 1. Rules

1. Keep personal data only as long as the purpose needs it, or the law requires it.
2. Every data class has a retention period (table in §2). The table follows the security plan
   (`docs/plan/10-security-and-privacy.md` §17).
3. Deletion is automatic wherever possible. Each automatic run leaves proof.
4. Brands decide retention for their shoppers' data within the limits we allow, because they are
   the data fiduciaries. We never keep it longer than the brand asks unless the law says so.
5. When a shopper's erasure request is approved, their personal data is removed at once (§4).

## 2. Retention table

"Enforced by" says what deletes the data today:

- **C11 job** = the nightly `security-retention` schedule (03:40 IST,
  `packages/jobs/src/tasks/security.ts`) which calls `app.sec_retention_run()`
  (`db/migrations/078_security_program.sql`) and writes a row to `retention_runs` with how many
  rows it removed from each table. Console → Compliance → Retention shows the runs.
- **Other job** = an existing worker task.
- **Not yet** = target only; gap listed.

| Class | Data                                                                        | Retention (target, plan §17)                                                                                | Enforced by                                                                                                                                               |
| ----- | --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D6    | Raw webhook payloads (`inbound_events`)                                     | 7 days once processed or ignored; 30 days if processing failed                                              | **C11 job**                                                                                                                                               |
| D6    | Webhook dedupe keys (`inbound_event_keys`)                                  | 30 days                                                                                                     | **C11 job**                                                                                                                                               |
| D6    | Unrouted webhooks (`inbound_events_unrouted`)                               | 7 days                                                                                                      | **C11 job**                                                                                                                                               |
| D11   | Outbound webhook attempts (`webhook_deliveries`)                            | 30 days after they finish                                                                                   | **C11 job**                                                                                                                                               |
| D11   | Webhook dead letters (`webhook_dead_letters`)                               | Until their replay window ends (30 days in the product today; plan said 14)                                 | **C11 job** (deletes past `expires_at`)                                                                                                                   |
| D7    | Expired sign-in sessions (`auth_sessions`)                                  | 7 days after expiry                                                                                         | **C11 job**                                                                                                                                               |
| D7    | Used or expired email codes (`auth_verifications`)                          | 1 day after expiry                                                                                          | **C11 job**                                                                                                                                               |
| D7    | Phone-app sessions and pairing codes (`mobile_sessions`, `mobile_pairings`) | Sessions at expiry; pairing codes 1 day after expiry                                                        | **C11 job**                                                                                                                                               |
| —     | Retention run records (`retention_runs`)                                    | 2 years                                                                                                     | **C11 job**                                                                                                                                               |
| D4    | Chat photos, PDFs, voice notes (`media_files` bytes)                        | 180 days by default; brand can change (`messaging_policies.media_retention_days`)                           | Other job (media purge, `packages/jobs/src/tasks/media.ts`)                                                                                               |
| —     | Push notification queue (`push_events`)                                     | 7 days after done                                                                                           | Other job (`packages/db/src/push.ts`)                                                                                                                     |
| D1    | Contacts and identities                                                     | Life of the workspace; optional purge 24 months after last activity (P2)                                    | Erasure on request; **not yet** for inactivity                                                                                                            |
| D2    | Orders, items, fulfilments                                                  | 3 years from order date                                                                                     | **Not yet** (gap G-15)                                                                                                                                    |
| D2    | Abandoned checkouts                                                         | 90 days                                                                                                     | **Not yet** (gap G-15)                                                                                                                                    |
| D3    | Consent records (`consents`, `consent_events`)                              | Life of contact + 3 years after withdrawal or erasure; pseudonymised after erasure                          | Kept (append-only); identifiers removed on erasure                                                                                                        |
| D4    | Message rendered bodies, message events, inbound messages                   | 13 months, then body removed and metadata kept                                                              | **Not yet** (gap G-15)                                                                                                                                    |
| D5    | Attribution, journey runs and enrolments                                    | 13 months                                                                                                   | **Not yet** (gap G-15)                                                                                                                                    |
| D8    | Provider credentials                                                        | Until disconnect; overwritten on disconnect                                                                 | Product (disconnect flows)                                                                                                                                |
| D9    | Invoices, wallet ledger, payment records, message charges                   | 8 years [EXT-VERIFY: Companies Act / GST periods]                                                           | Kept (append-only ledger)                                                                                                                                 |
| D10   | Audit logs (`audit_logs`, `platform_audit_logs`)                            | 2 years in the database; 400-day copy in India                                                              | Kept indefinitely today (append-only); copy **not yet** (gap G-03)                                                                                        |
| D10   | Application, Nginx and server logs                                          | 400 days in India storage (covers CERT-In 180 days and DPDP 1 year [EXT-VERIFY])                            | **Not yet** — rotated on the server only (gap G-03)                                                                                                       |
| D13   | Erasure requests                                                            | 3 years, holding only the HMAC of the identifier after completion                                           | Kept                                                                                                                                                      |
| —     | Database backups                                                            | 14 days on the server; off-server per remote lifecycle (target 35 daily + 12 or 3 monthly — owner decision) | `deploy/backup.sh` (`BACKUP_KEEP_DAYS`) + remote lifecycle                                                                                                |
| —     | Whole workspace after cancellation or Shopify `shop/redact`                 | Read-only 30 days, then deletion                                                                            | `shop/redact` creates an erasure request and notifies admins (`packages/db/src/shopify-sync.ts`); full workspace wipe is **not yet** automatic (gap G-16) |

When the table changes, change the code and this policy in the same pull request, and update the
public `/privacy` page (it currently says raw webhook payloads are kept "about 30 days", which is
now a maximum).

## 3. Proof of deletion

- `retention_runs`: one row per night with start, finish, rows removed per table and any error.
  The job is batched (5,000 rows per table per night), so a backlog clears over a few nights.
- If a run records an error, or no run appears for a night, the security lead investigates within
  2 working days. The monthly "Security log review" task includes a look at the runs.
- Auditors sample runs from Console → Compliance → Retention or the CSV evidence export
  (`retention` kind).

## 4. Erasure of a shopper's data

Built in `packages/db/src/erasure.ts` (migrations 032 and later):

1. A brand team member records the request and how the person was verified, or Shopify sends
   `customers/redact`.
2. An owner or admin approves (Shopify requests are approved on arrival and run by the worker
   sweep, `packages/jobs/src/tasks/erasure.ts`).
3. Everything that names the person is removed: name, phone, email, attributes, identities,
   message addresses and rendered values, reply texts, checkout and order contact fields, raw
   payloads, journey context, segment memberships, AI memories, media files, form tokens.
4. The contact row stays as an empty tombstone so append-only consent history keeps its link;
   identity HMACs go on the suppression list so a later import cannot make the person marketable
   again.
5. Aggregates (order totals, counts) stay.
6. Backups are not edited; they expire. After a restore, completed erasures newer than the backup
   must be re-run (gap G-14 for a script).

Brands forward shopper requests; we do not take erasure requests directly from shoppers for brand
data. We pass any we receive to the brand within 2 working days (security plan §18.1).

## 5. Our own data (Nudgely as fiduciary)

- Staff and brand team accounts: deleted 30 days after the account is closed; audit rows keep the
  user ID only.
- Leads and marketing contacts: deleted 24 months after last contact unless they are customers.
- HR records: kept as Indian employment law requires [EXT-VERIFY], then deleted.

## 6. Legal hold

During an incident or legal dispute, the security lead may pause deletion of specific data in
writing. Record the hold, its reason and its end in the incident record.
