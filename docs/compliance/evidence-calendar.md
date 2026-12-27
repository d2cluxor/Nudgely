# Evidence calendar

| Field        | Value                                                      |
| ------------ | ---------------------------------------------------------- |
| Owner        | <Security lead — name>                                     |
| Version      | 0.1                                                        |
| Status       | Draft — needs owner approval                               |
| Review cycle | Every 12 months                                            |
| Approval     | Approved by \_\_\_\_\_\_\_\_\_\_\_\_ on \_\_\_\_\_\_\_\_\_ |

Every recurring security activity, how often, who does it, where the proof lives, and what an
auditor will ask to see. "Console task" means a task on **Console → Compliance** (`/admin/compliance`),
seeded by migration `078_security_program.sql` (C11). When a task is done, the person records the
date, notes and an evidence link (https) in the console the same day. The console shows each task's
next due date.

## Recurring console tasks (C11)

| Console task (key)                                | Every    | Owner                 | What to do                                                                                                      | Evidence to attach                                                                                                                  | What an auditor samples                                                    |
| ------------------------------------------------- | -------- | --------------------- | --------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Access review (`access_review`)                   | 91 days  | Security lead + owner | Run the staff access review in Console → Compliance → Access review; check outside systems; remind brand owners | Completed review (built in), screenshots of GitHub, hosting, Meta, Shopify, Razorpay, Resend, DNS and password manager member lists | Every quarter in the period; that removals happened; that leavers are gone |
| Backup restore drill (`restore_drill`)            | 91 days  | Engineering lead      | Restore the off-server backup to a separate database, check counts and app start, time it                       | Script output, duration, row counts                                                                                                 | Each drill; measured RTO vs target; failures followed up                   |
| Risk register review (`risk_review`)              | 91 days  | Security lead         | Update `risk-register.md`: scores, new risks, closed actions; check asset inventory                             | Link to the PR that changed the register                                                                                            | Register versions over time; owner sign-off on accepted risks              |
| Security log review (`log_review`)                | 30 days  | Security lead         | Console audit log (brand openings and reasons), failed sign-ins, Console → Health, retention runs               | Notes of what was reviewed and anything raised                                                                                      | A sample of months; that issues became incidents or findings               |
| External penetration test (`pentest`)             | 365 days | Owner                 | Outside firm tests web, API, webhooks, phone app; fix high/critical                                             | Report, fix list, retest letter                                                                                                     | Report date in period; fixes within target times                           |
| Policy review and sign-off (`policy_review`)      | 365 days | Owner                 | Re-read every policy, update, approve new versions                                                              | Link to the PR and signed approval lines                                                                                            | Approval dates; staff acknowledgement of new versions                      |
| Incident response exercise (`incident_tabletop`)  | 365 days | Security lead         | Tabletop of a realistic scenario with the CERT-In 6-hour clock                                                  | Notes: scenario, attendees, timeline, actions                                                                                       | That it happened; actions tracked                                          |
| Vendor and sub-processor review (`vendor_review`) | 365 days | Security lead         | Check each vendor in `subprocessors.md`: reports, region, contract, still needed                                | Collected SOC 2/ISO reports, questionnaires, updated list                                                                           | Review of critical vendors; DPAs in place                                  |
| Security awareness training (`security_training`) | 365 days | HR owner              | Everyone completes training; new joiners within 30 days                                                         | Attendance list with dates, training material                                                                                       | Each person in scope, incl. new joiners in the period                      |
| Internal audit (`internal_audit`)                 | 365 days | Internal auditor      | Audit per `internal-audit-plan.md`                                                                              | Audit report and findings                                                                                                           | Independence of auditor; findings closed                                   |
| Management review (`management_review`)           | 365 days | Owner                 | Review using `management-review-template.md`                                                                    | Signed minutes                                                                                                                      | Inputs and decisions as ISO 9.3 requires                                   |

## Records the product creates by itself

| Record                                | Frequency                  | Where                                                                  | What an auditor samples                                   |
| ------------------------------------- | -------------------------- | ---------------------------------------------------------------------- | --------------------------------------------------------- |
| Nightly retention run                 | Daily 03:40 IST            | `retention_runs`; Console → Compliance → Retention (C11)               | Runs across the period; errors investigated               |
| Staff two-step coverage               | Live                       | Console → Compliance overview (C11, `app.sec_overview`)                | 100% of active staff                                      |
| Security incidents with CERT-In clock | Per incident               | Console → Compliance → Incidents (C11)                                 | All incidents; report times vs 6 hours; root causes       |
| Brand team access reviews             | When brand owners run them | Settings → Team → Access review (C11, `workspace_access_reviews`)      | That the feature exists and is used (brands' own control) |
| Platform audit log                    | Every console action       | `platform_audit_logs`; Console → Audit                                 | Staff brand openings have reasons                         |
| Brand audit log                       | Every change               | `audit_logs`; Settings → Audit                                         | Sensitive actions logged                                  |
| CI runs                               | Every pull request         | GitHub Actions history                                                 | Sample of merged PRs had passing CI and a review          |
| Nightly backups                       | Daily 02:15                | `~/backup.log` on server; off-server remote listing                    | Backups exist for sampled dates                           |
| Restore check                         | Monthly                    | Output of `deploy/restore-check.sh` (save to the drill task or folder) | Monthly results                                           |
| Uptime                                | Continuous                 | Uptime monitor reports                                                 | Monthly uptime vs 99.5% objective                         |
| Erasure requests                      | Per request                | Settings → Compliance → Erasure (brand); `erasure_requests`            | Completed within the due date                             |

**Evidence export:** Console → Compliance → Evidence (C11) downloads CSV files for tasks, access
reviews, incidents, retention runs, staff list and console audit log for a date range. Each export
is itself recorded in the platform audit log.

## Event-driven records

| Event                     | Record                                                                                        | Where                                |
| ------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------ |
| New joiner                | Contract with confidentiality, screening, policy sign, training, device check, access request | HR folder; onboarding checklist      |
| Leaver                    | Offboarding checklist completed within 24 hours                                               | HR folder; next access review        |
| Production release        | Git commit, backup log line from `deploy/update.sh`                                           | GitHub; server                       |
| Emergency change          | Incident record + review within 2 working days                                                | Incident register                    |
| New vendor                | Vendor check answers, DPA                                                                     | `subprocessors.md`; compliance drive |
| Key rotation              | Date, key, who                                                                                | Change log `<location>`              |
| Policy exception          | Issue with label `isms-exception`, owner approval                                             | GitHub issues                        |
| Finding (audit, incident) | Issue with label `isms-finding`, owner, due date                                              | GitHub issues                        |

## Year at a glance (first year, from approval)

| Month | Activities                                                                               |
| ----- | ---------------------------------------------------------------------------------------- |
| 1     | Policy sign-off; access review; risk review; restore drill; log review; training for all |
| 2     | Log review; vendor review                                                                |
| 3     | Log review; pentest (before Type I)                                                      |
| 4     | Access review; risk review; restore drill; log review                                    |
| 5     | Log review; incident exercise                                                            |
| 6     | Log review                                                                               |
| 7     | Access review; risk review; restore drill; log review                                    |
| 8     | Log review                                                                               |
| 9     | Log review; internal audit                                                               |
| 10    | Access review; risk review; restore drill; log review                                    |
| 11    | Log review; management review                                                            |
| 12    | Log review; policy review for year 2                                                     |
