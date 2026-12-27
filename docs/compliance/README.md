# Nudgely security and compliance programme (ISO 27001 + SOC 2)

| Field        | Value                                                      |
| ------------ | ---------------------------------------------------------- |
| Owner        | <ISMS owner — name>                                        |
| Version      | 0.1                                                        |
| Status       | Draft — needs owner approval                               |
| Review cycle | Every 12 months, and after any major change or incident    |
| Approval     | Approved by \_\_\_\_\_\_\_\_\_\_\_\_ on \_\_\_\_\_\_\_\_\_ |

## What this folder is

This folder is Nudgely's written security programme. It is the set of documents an auditor reads
first. It covers two frameworks at once:

- **ISO/IEC 27001:2022** — an international standard for an "information security management
  system" (ISMS). A certification body audits it and issues a certificate.
- **SOC 2** — an American audit report, written by a licensed CPA firm, against the AICPA Trust
  Services Criteria. Indian D2C brands and their agencies increasingly ask for it.

Most of the work is shared. One policy, one risk register and one evidence calendar serve both.

## Honest status (read this first)

- **Nudgely has no ISO 27001 certificate and no SOC 2 report.** Nothing in this folder is a claim
  that we do.
- Every document here is version 0.1 and a draft. None is approved yet.
- The rule from the security plan (`docs/plan/10-security-and-privacy.md` §22–23) stays: **no
  badges, logos or "compliant" wording on the website, in sales decks or in answers to brands
  until the report or certificate exists.** The public `/security` page lists real controls only.
- Many controls are already built into the product (tenant walls in the database, encryption of
  stored tokens, two-step sign-in, audit logs, erasure, backups). The gaps are mostly about
  people and paperwork: named roles, signed policies, training records, laptop management,
  background checks, an external penetration test, a log copy kept in India, and one recorded
  restore drill. See [gap-assessment.md](gap-assessment.md).
- Legal facts (CERT-In, DPDP Act and Rules, Meta and Shopify terms) are marked **[EXT-VERIFY]**
  where we have not checked the primary source. A lawyer must check them before we rely on them.

## The path to a report and a certificate

Times are estimates from today, assuming the owner starts the owner actions now.

| Step | What happens                                                                 | Who                     | Rough time                           |
| ---- | ---------------------------------------------------------------------------- | ----------------------- | ------------------------------------ |
| 1    | Owner names the people in the roles table (`00-isms-scope-and-context.md`)   | Owner                   | 1 week                               |
| 2    | Owner reads and approves each policy (signs the approval line)               | Owner                   | 2–3 weeks                            |
| 3    | Close the "must close before Type I" gaps (`gap-assessment.md`)              | Security lead + owner   | 2–4 months                           |
| 4    | Pick a compliance tool (optional) and a SOC 2 auditor (CPA firm)             | Owner                   | 2–4 weeks, in parallel with 3        |
| 5    | **SOC 2 Type I** — auditor checks that controls are designed well on one day | Auditor                 | 2–6 weeks of fieldwork               |
| 6    | **SOC 2 Type II** observation window — controls must run every day           | Everyone                | 3–12 months (usually 6) [EXT-VERIFY] |
| 7    | Type II report issued                                                        | Auditor                 | ~1 month after the window            |
| 8    | Internal audit + management review (needed for ISO)                          | Internal auditor, owner | Once before Stage 1                  |
| 9    | **ISO 27001 Stage 1** — certification body reads the documents               | Certification body      | 1–2 days                             |
| 10   | **ISO 27001 Stage 2** — certification body tests that controls work          | Certification body      | 2–5 days, 1–3 months after Stage 1   |
| 11   | Certificate issued; surveillance audits every year; recertify every 3 years  | Certification body      | Ongoing [EXT-VERIFY]                 |

Recommended order: SOC 2 Type I first (fastest proof for brands), then run the Type II window and
the ISO work together, because the evidence is the same.

### What only the owner can do

1. **Name the people.** ISMS owner, security lead, CERT-In point of contact, DPDP grievance
   officer, internal auditor. One person can hold several roles in a small team, but the internal
   auditor must not audit their own work.
2. **Decide the legal entity** that signs contracts and appears on the report (sole
   proprietorship vs a company — open in `docs/plan/00-assumptions-and-decisions.md` §8).
3. **Pick a compliance tool or decide not to.** Options include Vanta, Drata, Sprinto and Scrut
   (Sprinto and Scrut are India-based). Cost is roughly USD 7–15k a year [EXT-VERIFY]. Without
   a tool, the console's Compliance pages and this folder are enough for a small team, but the
   auditor will sample more by hand.
4. **Pick an auditor.** For SOC 2: a licensed CPA firm (many work with Indian start-ups through
   the compliance tools). For ISO 27001: a certification body accredited by an IAF member (for
   example NABCB in India, or UKAS/ANAB) [EXT-VERIFY]. Do not use the same firm for consulting
   and auditing.
5. **Approve budget.** Rough year-one estimate from the security plan §23: compliance tool USD
   7–15k, SOC 2 Type I USD 8–20k, penetration test ₹4–8 lakh, ISO certification ₹3–6 lakh
   [EXT-VERIFY market rates].
6. **Engage privacy counsel** for DPDP questions (notice, transactional consent basis, DPA).
7. **Sign the policies** and run the first management review.

## How evidence is collected

Auditors do not trust documents alone. They ask for proof that each control ran. We collect that
proof in three places:

1. **Platform console → Compliance** (`/admin/compliance`, built in C11). It shows live control
   checks (for example, the share of Nudgely staff with two-step sign-in), the recurring
   compliance tasks with their evidence notes, staff and brand access reviews, the security
   incident register, the nightly retention job runs, and a CSV evidence export. Task names are
   listed in [evidence-calendar.md](evidence-calendar.md).
2. **The code repository.** Pull requests, CI runs (`.github/workflows/ci.yml`), migrations and
   tests are evidence of secure development and change control.
3. **Outside systems** we screenshot or export once per period: hosting provider console, GitHub
   organisation settings, Meta Business settings, password manager, laptop management tool (when
   chosen), HR files (signed policies, NDAs, training records).

Rule: when a recurring task is done, attach or link the evidence in the console task the same
day. A task without evidence counts as not done.

## Document index

| Document                                                                                 | What it is                                                      |
| ---------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| [00-isms-scope-and-context.md](00-isms-scope-and-context.md)                             | ISO clauses 4–10: context, scope, leadership, roles, objectives |
| [policies/information-security.md](policies/information-security.md)                     | Top-level policy; links all others                              |
| [policies/access-control.md](policies/access-control.md)                                 | Who gets access, two-step sign-in, reviews, removal             |
| [policies/acceptable-use.md](policies/acceptable-use.md)                                 | Rules for staff using Nudgely systems and data                  |
| [policies/asset-management.md](policies/asset-management.md)                             | Inventory, data classes, labelling, disposal                    |
| [policies/cryptography-and-keys.md](policies/cryptography-and-keys.md)                   | Encryption and key handling                                     |
| [policies/secure-development-and-change.md](policies/secure-development-and-change.md)   | How code is written, reviewed, tested and released              |
| [policies/logging-and-monitoring.md](policies/logging-and-monitoring.md)                 | What we log, how long, who watches                              |
| [policies/incident-response.md](policies/incident-response.md)                           | Severity, steps, CERT-In 6 hours, DPDP, Meta/Shopify notices    |
| [policies/business-continuity-and-backup.md](policies/business-continuity-and-backup.md) | Backups, RPO/RTO, restore drills                                |
| [policies/vendor-and-subprocessor.md](policies/vendor-and-subprocessor.md)               | Choosing and reviewing suppliers                                |
| [policies/data-retention-and-deletion.md](policies/data-retention-and-deletion.md)       | How long each data class is kept; what the C11 job deletes      |
| [policies/privacy-and-data-protection.md](policies/privacy-and-data-protection.md)       | DPDP Act duties as processor and fiduciary                      |
| [policies/hr-security.md](policies/hr-security.md)                                       | Hiring, NDA, training, leaving                                  |
| [policies/physical-and-remote-work.md](policies/physical-and-remote-work.md)             | Working from home, laptops, phones, cloud data centres          |
| [policies/risk-management.md](policies/risk-management.md)                               | How we score and treat risks                                    |
| [risk-register.md](risk-register.md)                                                     | The current risks, scored                                       |
| [asset-inventory.md](asset-inventory.md)                                                 | Systems, data stores, vendors, repos, devices                   |
| [statement-of-applicability.md](statement-of-applicability.md)                           | All 93 ISO 27001:2022 Annex A controls with status and evidence |
| [soc2-criteria-map.md](soc2-criteria-map.md)                                             | SOC 2 criteria (Security, Availability, Confidentiality) mapped |
| [evidence-calendar.md](evidence-calendar.md)                                             | Every recurring activity, who, when, where the proof lives      |
| [internal-audit-plan.md](internal-audit-plan.md)                                         | How we audit ourselves once a year                              |
| [management-review-template.md](management-review-template.md)                           | Agenda and minutes template for the yearly review               |
| [subprocessors.md](subprocessors.md)                                                     | Third parties that touch personal data                          |
| [gap-assessment.md](gap-assessment.md)                                                   | What is missing before a SOC 2 Type I audit, in order           |

## How to change these documents

- Edit in the repository through a pull request, like code. Git history is the version history.
- Bump the version (0.1 → 0.2 for edits, 1.0 when the owner first approves).
- After approval, write the approver and date on the approval line.
- Review every document at least once a year (console task "Policy review and sign-off").
