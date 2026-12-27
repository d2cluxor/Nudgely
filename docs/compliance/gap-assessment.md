# Gap assessment — before a SOC 2 Type I audit

| Field        | Value                                                      |
| ------------ | ---------------------------------------------------------- |
| Owner        | <Security lead — name>                                     |
| Version      | 0.1                                                        |
| Status       | Draft — needs owner approval                               |
| Review cycle | Monthly until the Type I audit, then quarterly             |
| Approval     | Approved by \_\_\_\_\_\_\_\_\_\_\_\_ on \_\_\_\_\_\_\_\_\_ |

An honest list of what is missing, as of 27 December 2026. Ordered by what blocks an audit first.
Effort: **S** = up to 2 days, **M** = up to 2 weeks, **L** = more than 2 weeks. "Who": OW = owner,
SL = security lead, EL = engineering lead, HR = HR owner, EXT = outside firm.

## What is already strong

Auditors will find good, automated evidence for: tenant isolation in the database (forced RLS,
tested in CI on every change), encryption of provider tokens, hashed API keys and phone tokens,
webhook signature checks, two-step sign-in enforced for staff, append-only audit logs, a staff
console with written reasons for opening a brand, erasure with proof, nightly backups with a
restore script, and — new in C11 — recurring compliance tasks, access reviews (staff and brand),
an incident register with the CERT-In clock, nightly retention with proof, and a CSV evidence
export.

## Gaps

### Must close before the Type I audit

| ID   | Gap                                                                                                                                                   | Why it matters                                          | Effort            | Who     | Controls (ISO / SOC 2)         |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- | ----------------- | ------- | ------------------------------ |
| G-01 | **Named people** for ISMS owner, security lead, CERT-In POC, grievance officer, internal auditor, deputies                                            | Nothing can be assigned or audited without names        | S                 | OW      | 5.2 / CC1.3                    |
| G-02 | **Policies approved and signed**; all staff acknowledge the information security and acceptable use policies                                          | Unsigned drafts are not controls                        | S                 | OW, all | 5.1, 5.10 / CC1.1, CC5.3       |
| G-03 | **Log copy in India for 400 days** (app, Nginx, auth logs) — today logs rotate on the server                                                          | CERT-In 180-day rule [EXT-VERIFY]; investigations       | M                 | EL      | 8.15, 5.28 / CC7.2             |
| G-04 | **External penetration test** of web, API, ingress and phone app; fix high and critical                                                               | Auditors and brands expect it; finds what we missed     | M (+ vendor time) | OW, EXT | 8.8, 8.29 / CC4.1, CC7.1       |
| G-05 | **One recorded restore drill** from the off-server copy, with measured time, run by the deputy too                                                    | Proves backups work; tests key-person risk              | S                 | EL      | 8.13, 5.30 / A1.3              |
| G-06 | **Laptop management (MDM)** or at least a quarterly device check with disk encryption, updates, screen lock evidence                                  | Laptops hold SSH keys and exports                       | M                 | SL      | 8.1, 7.9 / CC6.8               |
| G-07 | **CI security scanning**: gitleaks, Semgrep, OSV / Dependabot, pin Actions by SHA (TODO in `ci.yml`), GitHub push protection                          | Supply chain and secret leaks                           | S–M               | EL      | 8.8, 5.21, 8.28 / CC7.1, CC6.8 |
| G-08 | **GitHub settings**: organisation two-factor required, branch protection on main with one required review and passing CI, no force-push; screenshot   | Change control evidence                                 | S                 | EL, OW  | 8.32, 8.4, 5.3 / CC8.1         |
| G-09 | **Encrypt off-server backups** (rclone crypt or provider-side) and record the key location                                                            | Backups hold all personal data                          | S                 | EL      | 8.13, 8.24 / CC6.7             |
| G-10 | **Confirm hosting region and disk encryption at rest** (or enable LUKS); record in `subprocessors.md`                                                 | `/privacy` says data is encrypted at rest; must be true | S–M               | EL, OW  | 8.24, 5.23 / C1.1              |
| G-12 | **Background checks** for people with production or console owner/developer access                                                                    | Screening control                                       | M                 | HR      | 6.1 / CC1.4                    |
| G-18 | **Security awareness training** delivered and recorded for everyone                                                                                   | Required yearly; phishing is the top risk               | S                 | HR, SL  | 6.3 / CC1.4, CC2.2             |
| G-21 | **Vendor review**: collect SOC 2/ISO reports and DPAs for hosting, backup remote, Resend, Anthropic, Expo, Razorpay; fill `<…>` in `subprocessors.md` | Vendor control evidence                                 | M                 | SL      | 5.19–5.22 / CC9.2              |
| G-22 | **Register the CERT-In point of contact** [EXT-VERIFY process] and prepare report templates                                                           | 6-hour reporting must be possible                       | S                 | OW      | 5.5 / CC7.4                    |
| G-24 | **Choose a SOC 2 auditor** (and a compliance tool, or decide not to)                                                                                  | Long lead time                                          | S (decision)      | OW      | —                              |
| G-30 | **Legal entity decided; contracts with confidentiality/IP clauses and NDAs** for everyone                                                             | Who is audited; people controls                         | M                 | OW      | 6.2, 6.6 / CC1.1               |
| G-27 | **Server hardening evidence**: unattended security updates, fail2ban or equivalent, SSH key-only confirmed, root login off; record a baseline         | Configuration and vulnerability control                 | S                 | EL      | 8.9, 8.8, 8.20 / CC6.6         |

### Should close before Type I (auditor will likely note them)

| ID   | Gap                                                                                                                               | Why it matters                                    | Effort       | Who | Controls           |
| ---- | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- | ------------ | --- | ------------------ |
| G-11 | **Move the key-encryption key to AWS KMS** in an India region (`KMS_TENANT_KEK_ID`, `KMS_ERASURE_HMAC_KEY_ID`); re-wrap data keys | Today the KEK sits on the same server as the data | M            | EL  | 8.24 / CC6.1       |
| G-17 | **Require two-step sign-in for brand owners and admins** (plan §5.3) and add a platform-wide coverage figure to the console       | Account takeover of brands                        | M            | EL  | 8.5 / CC6.1        |
| G-19 | **Set NTP to NIC/NPL servers** and record it                                                                                      | CERT-In clock rule [EXT-VERIFY]                   | S            | EL  | 8.17 / CC7.2       |
| G-23 | **Publish the DPA and the brand-facing sub-processor list**                                                                       | Processor contract duty under DPDP [EXT-VERIFY]   | M (counsel)  | OW  | 5.20, 5.34 / CC2.3 |
| G-26 | **Step-up re-authentication** for exports, role changes, API keys, webhook secrets (README "Auth notes": not yet)                 | Limits damage from a stolen session               | M            | EL  | 8.5 / CC6.1        |
| G-28 | **Security-event alerts**: many failed sign-ins, new console staff, staff opening a brand at night, SSH from a new IP             | Detection                                         | M            | EL  | 8.16 / CC7.2       |
| G-29 | **Status page** and brand outage communication template                                                                           | Availability communication                        | S            | SU  | 5.30 / CC2.3, A1.2 |
| G-31 | **Cyber insurance** decision                                                                                                      | Risk transfer for breach costs                    | S (decision) | OW  | CC9.1              |

### Before or during the Type II window and ISO Stage 1

| ID   | Gap                                                                                                      | Effort | Who     | Controls          |
| ---- | -------------------------------------------------------------------------------------------------------- | ------ | ------- | ----------------- |
| G-13 | **Point-in-time recovery** (WAL archiving off server) to cut RPO from 24 h toward 5 min                  | M      | EL      | 8.13 / A1.2       |
| G-14 | **Erasure replay script** run after any restore                                                          | S      | EL      | 8.10 / C1.2       |
| G-15 | **Retention for brand data**: messages 13 months, orders 3 years, abandoned checkouts 90 days (plan §17) | M      | EL      | 8.10 / C1.2       |
| G-16 | **Automatic whole-workspace deletion** after cancellation or `shop/redact`, with DEK shredding           | M      | EL      | 8.10 / C1.2       |
| G-20 | **Staging server** separate from production                                                              | M      | EL      | 8.31 / CC8.1      |
| G-25 | **Internal audit and management review** done once (ISO requires before Stage 1)                         | M      | EXT, OW | 9.2, 9.3 / CC4.1  |
| G-32 | **Findings list in the console** (today: GitHub issues labelled `isms-finding`)                          | S      | EL      | Clause 10 / CC4.2 |

## Top 10 in one line each

1. Name the people (G-01).
2. Approve and sign the policies (G-02).
3. Pick the auditor and decide the legal entity (G-24, G-30).
4. Keep logs 400 days in India (G-03).
5. Book the external pentest (G-04).
6. Do one restore drill from the off-server copy (G-05).
7. Laptop management with disk-encryption evidence (G-06).
8. Turn on GitHub branch protection and CI security scanning (G-07, G-08).
9. Encrypt backups and confirm disk encryption and hosting region (G-09, G-10).
10. Background checks, training records and vendor DPAs (G-12, G-18, G-21).

## Rough timeline if started in January 2027

| Month      | Work                                                                                      |
| ---------- | ----------------------------------------------------------------------------------------- |
| Jan 2027   | G-01, G-02, G-22, G-24, G-30 decisions; G-07, G-08, G-09, G-19, G-27 (engineering, quick) |
| Feb 2027   | G-03, G-05, G-06, G-10, G-18, G-21; book pentest                                          |
| Mar 2027   | G-04 pentest and fixes; G-12; G-11 or G-17 started                                        |
| Apr 2027   | SOC 2 Type I fieldwork (if auditor booked in January) [EXT-VERIFY lead times]             |
| May 2027 → | Type II window starts; G-13 to G-16, G-20, G-25 during the window                         |
