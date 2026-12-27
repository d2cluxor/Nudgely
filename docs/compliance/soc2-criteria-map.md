# SOC 2 Trust Services Criteria map

| Field        | Value                                                      |
| ------------ | ---------------------------------------------------------- |
| Owner        | <Security lead — name>                                     |
| Version      | 0.1                                                        |
| Status       | Draft — needs owner approval                               |
| Review cycle | Every 12 months and before each SOC 2 audit                |
| Approval     | Approved by \_\_\_\_\_\_\_\_\_\_\_\_ on \_\_\_\_\_\_\_\_\_ |

Framework: AICPA 2017 Trust Services Criteria (TSP section 100), with the revised points of focus
published in 2022 [EXT-VERIFY edition the auditor will use]. Status words are as in the SoA.
"ISO" lists the matching ISO 27001:2022 Annex A controls, so one piece of evidence serves both.

## Recommended scope

| Category                 | In first report? | Why                                                                                                                                                                                                                                                                                                |
| ------------------------ | ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Security** (CC1–CC9)   | Yes (required)   | Every SOC 2 report includes it.                                                                                                                                                                                                                                                                    |
| **Availability** (A1)    | Yes              | Brands depend on COD confirmations and cart reminders going out on time; they ask about uptime and backups.                                                                                                                                                                                        |
| **Confidentiality** (C1) | Yes              | We hold brands' customer lists, orders and provider keys, which brands treat as confidential business data.                                                                                                                                                                                        |
| Processing Integrity     | Not yet          | It needs documented, tested controls on the completeness and accuracy of every send, charge and attribution figure. Our billing and attribution are new and still changing; add it once they settle and brands ask.                                                                                |
| Privacy (P1–P8)          | Not yet          | Most privacy duties for shoppers sit with brands (they are the fiduciaries). The DPDP Rules start around May 2027 [EXT-VERIFY] and counsel has not yet confirmed our notices and consent basis. Revisit after counsel review and the first Type II. Privacy work still happens under our policies. |

The report's "system description" uses `00-isms-scope-and-context.md` §3–4.

## Common Criteria (Security)

### CC1 Control environment

| ID    | Criterion (short)                                                                 | Our controls and evidence                                                                                                        | ISO            | Status       |
| ----- | --------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | -------------- | ------------ |
| CC1.1 | Commitment to integrity and ethical values                                        | Information security and acceptable use policies; signed acknowledgements; "no badges until earned" rule                         | 5.1, 5.10, 6.2 | Owner action |
| CC1.2 | Board / oversight body independent from management exercises oversight            | Owner is top management; yearly management review; outside internal auditor. No board yet — auditor will note the size exception | 5.4, 5.35      | Owner action |
| CC1.3 | Management establishes structures, reporting lines, authorities, responsibilities | Roles table (`00-isms-scope-and-context.md` §6); staff levels in console (migration 041)                                         | 5.2, 5.3       | Owner action |
| CC1.4 | Commitment to attract, develop and retain competent individuals                   | Screening, onboarding, yearly training (`policies/hr-security.md`); task "Security awareness training" (C11)                     | 6.1, 6.3       | Planned      |
| CC1.5 | Individuals held accountable for internal control responsibilities                | Disciplinary process; named owners on risks, tasks and assets; task completions record who (C11 `compliance_task_runs.done_by`)  | 6.4, 5.4       | Partly       |

### CC2 Communication and information

| ID    | Criterion (short)                                       | Our controls and evidence                                                                                                            | ISO             | Status |
| ----- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | --------------- | ------ |
| CC2.1 | Obtains or generates relevant, quality information      | Audit logs, alerts, uptime monitors, console overview live checks (C11), retention runs                                              | 8.15, 8.16      | Partly |
| CC2.2 | Internally communicates objectives and responsibilities | Policies in Git; onboarding; training; security channel                                                                              | 5.1, 6.3        | Partly |
| CC2.3 | Communicates with external parties                      | `/privacy`, `/terms`; `/security` page and `/.well-known/security.txt` (C11); brand incident notices; sub-processor list; DPA (G-23) | 5.14, 5.24, 6.8 | Partly |

### CC3 Risk assessment

| ID    | Criterion (short)                           | Our controls and evidence                                                                          | ISO        | Status |
| ----- | ------------------------------------------- | -------------------------------------------------------------------------------------------------- | ---------- | ------ |
| CC3.1 | Specifies objectives clearly                | Objectives with targets (`00-isms-scope-and-context.md` §8)                                        | Clause 6.2 | Partly |
| CC3.2 | Identifies and analyses risks               | `policies/risk-management.md`; `risk-register.md`; task "Risk register review" every 91 days (C11) | 5.7        | Partly |
| CC3.3 | Considers potential for fraud               | Fraud risks R-09, R-24, R-28 in the register; written reasons for staff access; append-only ledger | 5.3, 8.15  | Partly |
| CC3.4 | Identifies and assesses significant changes | Risk review on big changes; PR security notes                                                      | 5.8, 8.32  | Partly |

### CC4 Monitoring activities

| ID    | Criterion (short)                       | Our controls and evidence                                                                                    | ISO        | Status |
| ----- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ---------- | ------ |
| CC4.1 | Ongoing and separate evaluations        | Console → Compliance overview (C11); task "Internal audit" yearly; "External penetration test" yearly (G-04) | 5.35, 5.36 | Partly |
| CC4.2 | Evaluates and communicates deficiencies | Findings logged with owner and date (`00-isms-scope-and-context.md` §12); management review                  | Clause 10  | Partly |

### CC5 Control activities

| ID    | Criterion (short)                                 | Our controls and evidence                               | ISO          | Status       |
| ----- | ------------------------------------------------- | ------------------------------------------------------- | ------------ | ------------ |
| CC5.1 | Selects and develops control activities for risks | SoA linked to risk register                             | Clause 6.1.3 | Partly       |
| CC5.2 | General controls over technology                  | RLS, CI gates, encryption, access control (see CC6–CC8) | 8.25, 8.27   | Implemented  |
| CC5.3 | Deploys through policies and procedures           | `policies/`; `docs/DEPLOY.md`; `deploy/*.sh`            | 5.1, 5.37    | Owner action |

### CC6 Logical and physical access

| ID    | Criterion (short)                                                  | Our controls and evidence                                                                                                                                                                   | ISO                   | Status      |
| ----- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- | ----------- |
| CC6.1 | Logical access security software, infrastructure and architecture  | Forced RLS (`009_rls_policies.sql`); RBAC (`packages/core`); separate DB roles; field encryption (`packages/crypto`); firewall                                                              | 5.15, 8.3, 8.24, 8.20 | Implemented |
| CC6.2 | Registers and authorises users before issuing credentials          | Brand invitations single-use, accepted by invited email; staff added by console owner after sign-up; email verification gate                                                                | 5.16, 5.18            | Implemented |
| CC6.3 | Authorises, modifies, removes access by role; least privilege; SoD | Roles and staff levels; quarterly staff access review (C11 `staff_access_reviews`); brand team reviews (C11); offboarding in 24 hours                                                       | 5.18, 8.2, 5.3        | Partly      |
| CC6.4 | Restricts physical access to facilities and protected assets       | Inherited from hosting provider and backup remote; no office                                                                                                                                | 7.1–7.6               | Inherited   |
| CC6.5 | Discontinues protections only after data is removed (disposal)     | Device wipe and VPS disk deletion (`policies/asset-management.md` §8); retention job (C11)                                                                                                  | 7.14, 8.10            | Partly      |
| CC6.6 | Protects against threats from outside the system boundary          | ufw; Nginx rate limits; HTTPS + HSTS; webhook signature checks; two-step sign-in; breached-password check                                                                                   | 8.20, 8.21, 8.5       | Implemented |
| CC6.7 | Restricts transmission, movement and removal of information        | TLS; signed outbound webhooks; export limits and audit; removable-media rule; backup encryption (G-09)                                                                                      | 5.14, 7.10, 8.24      | Partly      |
| CC6.8 | Prevents or detects unauthorised or malicious software             | Frozen lockfile installs; Actions pinned by SHA; OSV-Scanner, `pnpm audit` and dependency review in `security.yml` (G-07, GitHub settings pending); OS malware protection on laptops (G-06) | 8.7, 8.19, 5.21       | Partly      |

### CC7 System operations

| ID    | Criterion (short)                                                       | Our controls and evidence                                                                                                                                                                   | ISO        | Status      |
| ----- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | ----------- |
| CC7.1 | Detects configuration changes and new vulnerabilities                   | Config in Git; CI on every PR; gitleaks, Semgrep, OSV-Scanner, CodeQL in `security.yml` on every PR and weekly (G-07: GitHub alerts and push protection still to switch on); pentest (G-04) | 8.8, 8.9   | Partly      |
| CC7.2 | Monitors components for anomalies indicating malicious acts or failures | Alert webhook; uptime monitors; heartbeat; task "Security log review" monthly (C11); security-event alerts (G-28); log retention (G-03)                                                     | 8.15, 8.16 | Partly      |
| CC7.3 | Evaluates security events to decide if they are incidents               | Severity table; incident register (C11)                                                                                                                                                     | 5.25       | Implemented |
| CC7.4 | Responds to identified incidents                                        | `policies/incident-response.md`; CERT-In 6-hour clock and overdue counter (C11); POC registration (G-22)                                                                                    | 5.26, 5.5  | Partly      |
| CC7.5 | Recovers from identified incidents                                      | Restore procedures; root cause required to close (C11); task "Incident response exercise"                                                                                                   | 5.27, 8.13 | Partly      |

### CC8 Change management

| ID    | Criterion (short)                                                     | Our controls and evidence                                                                                                                                                                       | ISO              | Status |
| ----- | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- | ------ |
| CC8.1 | Authorises, designs, develops, tests, approves and implements changes | PRs; CI (format, lint, typecheck, tests, build, migrations twice, RLS test) and security checks (`security.yml`); `deploy/update.sh` backs up first; required review and required checks (G-08) | 8.25, 8.29, 8.32 | Partly |

### CC9 Risk mitigation

| ID    | Criterion (short)                                     | Our controls and evidence                                                                                   | ISO        | Status  |
| ----- | ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ---------- | ------- |
| CC9.1 | Mitigates risks from business disruption              | `policies/business-continuity-and-backup.md`; risk register; insurance `<cyber insurance — owner decision>` | 5.29, 5.30 | Partly  |
| CC9.2 | Assesses and manages vendor and business partner risk | `policies/vendor-and-subprocessor.md`; `subprocessors.md`; task "Vendor and sub-processor review" (C11)     | 5.19–5.22  | Planned |

## Availability

| ID   | Criterion (short)                                                       | Our controls and evidence                                                                              | ISO                   | Status  |
| ---- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | --------------------- | ------- |
| A1.1 | Maintains, monitors and evaluates capacity                              | Monthly capacity check; uptime monitors; Console → Health                                              | 8.6                   | Partly  |
| A1.2 | Environmental protections, software, backup and recovery infrastructure | Inherited data-centre protections; nightly + off-server backups; rebuild plan; PITR (G-13)             | 8.13, 8.14, 7.5, 7.11 | Partly  |
| A1.3 | Tests recovery plan procedures                                          | `deploy/restore-check.sh` monthly; task "Backup restore drill" every 91 days (C11); first drill (G-05) | 5.30                  | Planned |

## Confidentiality

| ID   | Criterion (short)                                 | Our controls and evidence                                                                                                     | ISO             | Status |
| ---- | ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | --------------- | ------ |
| C1.1 | Identifies and maintains confidential information | Data classes (`policies/asset-management.md` §3); encryption of secrets; RLS; access reviews                                  | 5.12, 8.24, 8.3 | Partly |
| C1.2 | Disposes of confidential information              | Nightly retention job with `retention_runs` (C11); erasure; backup expiry; brand-data retention (G-15); workspace wipe (G-16) | 8.10            | Partly |

## Count

| Group     | Criteria |
| --------- | -------- |
| CC1       | 5        |
| CC2       | 3        |
| CC3       | 4        |
| CC4       | 2        |
| CC5       | 3        |
| CC6       | 8        |
| CC7       | 5        |
| CC8       | 1        |
| CC9       | 2        |
| A1        | 3        |
| C1        | 2        |
| **Total** | **38**   |

## What Type I and Type II will sample

- **Type I (one date):** policies approved, roles named, risk register, SoA, system description,
  and one example of each control (for example one completed access review, one restore drill,
  CI settings, branch protection screenshot, RLS test output).
- **Type II (a period, usually 6 months):** samples across the period — every quarterly access
  review, restore drills, a sample of pull requests with review and CI, all incidents with
  timelines, new joiners with screening, NDA and training, leavers removed within 24 hours,
  retention runs, vendor reviews, the pentest and its fixes. See `evidence-calendar.md`.
