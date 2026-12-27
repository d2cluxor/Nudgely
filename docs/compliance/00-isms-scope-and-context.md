# ISMS scope and context (ISO 27001:2022 clauses 4–10)

| Field        | Value                                                      |
| ------------ | ---------------------------------------------------------- |
| Owner        | <ISMS owner — name>                                        |
| Version      | 0.1                                                        |
| Status       | Draft — needs owner approval                               |
| Review cycle | Every 12 months, at the management review                  |
| Approval     | Approved by \_\_\_\_\_\_\_\_\_\_\_\_ on \_\_\_\_\_\_\_\_\_ |

This document answers the questions in clauses 4 to 10 of ISO 27001: what our business is, who
cares about our security, what the ISMS covers, who is in charge, what we aim for, and how we
check and improve. The same answers serve the SOC 2 "system description".

## 1. Context of the organisation (clause 4.1)

**What Nudgely does.** Nudgely is a software-as-a-service product for Indian direct-to-consumer
(D2C) brands, mostly on Shopify. Brands use it to send WhatsApp, email, SMS and RCS messages to
their customers: abandoned-cart reminders, cash-on-delivery confirmations, order updates,
campaigns and replies in a shared inbox. It also runs an AI reply assistant, an AI campaign
planner, a phone app for the team inbox, and integrations with Shopify, Razorpay, Shiprocket,
GoKwik, Shopflo, Judge.me, Nector, Gorgias and Freshdesk.

**Why security matters to us.**

- We hold personal data of millions of shoppers on behalf of brands: names, phone numbers,
  emails, addresses, orders and chat messages.
- We hold keys that can send messages in a brand's name (Meta WhatsApp tokens, Shopify tokens,
  Razorpay keys). A stolen key could spam customers or get a brand's WhatsApp number banned.
- Brands choose a vendor partly on trust. Larger brands and agencies send security
  questionnaires and ask for SOC 2 or ISO 27001.

**Internal issues.** Small team (planned around six builders at launch). One production server
today (see §4). Fast feature pace. Most controls are automated in code rather than run by people.

**External issues.**

- Indian law: the Digital Personal Data Protection Act 2023 and DPDP Rules 2025 (main duties
  expected to apply from around May 2027) [EXT-VERIFY]; CERT-In Directions of 28 April 2022
  (6-hour incident reporting, 180-day logs in India) [EXT-VERIFY]; IT Act 2000; TRAI rules for
  commercial SMS (DLT registration) [EXT-VERIFY].
- Platform rules: Meta WhatsApp Business policies and messaging limits; Shopify Partner Program
  and app requirements (including privacy webhooks); Google RCS rules; email bulk-sender rules.
- Threats: account takeover, phishing of staff, token theft, abuse of the platform for spam,
  supply-chain attacks through npm packages, outages of Meta, Shopify or our host.

## 2. Interested parties and their requirements (clauses 4.2)

| Interested party                      | What they need from us                                                                 | How we meet it                                                    |
| ------------------------------------- | -------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Brands (our customers)                | Their data kept apart from other brands; no leaks; service up; a DPA; deletion on exit | RLS, encryption, backups, DPA (planned), erasure tools            |
| Brands' shoppers (data principals)    | Messages only with consent; easy opt-out; erasure when asked                           | Consent ledger, STOP handling, erasure flow                       |
| Agencies and partners                 | Access only to brands they manage                                                      | Partner role and checks (migration 069)                           |
| Nudgely staff                         | Clear rules; tools that make the safe way easy                                         | Policies, console with two-step sign-in                           |
| Owner / investors                     | Low risk of fines, bans and outages; a path to certification                           | This programme                                                    |
| Meta                                  | WhatsApp policy compliance; secure handling of tokens and app secret                   | Signature checks, encrypted tokens, quality monitoring            |
| Shopify                               | App requirements, privacy webhooks answered on time                                    | `customers/redact`, `shop/redact`, `customers/data_request` wired |
| Razorpay, Resend, MSG91, Google, Expo | Terms of use, no abuse, key safety                                                     | Vendor policy, encrypted keys                                     |
| CERT-In                               | Incident reports within 6 hours; logs on request; a point of contact [EXT-VERIFY]      | Incident policy, logging policy, named POC                        |
| Data Protection Board of India        | Breach intimation; cooperation [EXT-VERIFY]                                            | Incident and privacy policies                                     |
| Auditors / certification body         | Evidence that controls work over time                                                  | Console → Compliance, this folder                                 |

## 3. Scope of the ISMS (clause 4.3)

**In scope.**

- The Nudgely product: the web dashboard and platform console (`apps/web`), the webhook and link
  server (`apps/ingress`), the background worker (`apps/worker`), the shared packages
  (`packages/*`), the PostgreSQL database (`db/`), the phone app (`apps/mobile`) and the Shopify
  app extension (`shopify/`).
- The production server(s), backups and the off-server backup copy.
- The source code repository and CI (GitHub `d2cluxor/Nudgely`, `.github/workflows/ci.yml`).
- The people who build, run and support Nudgely, and the laptops and phones they use for work.
- Sub-processors listed in [subprocessors.md](subprocessors.md), as far as we choose and manage
  them.
- Processes: development and change, access management, incident response, backup and restore,
  vendor management, privacy requests, support.

**Out of scope.**

- Brands' own systems: their Shopify store, their Meta Business account, their Razorpay or MSG91
  account, their helpdesk. We protect the keys they give us, but not those systems.
- Physical security of data centres (inherited from the hosting provider; see the SoA, theme 7).
- Marketing website content and sales tools, unless they hold customer personal data
  (re-check when chosen).
- The owner's other businesses.

**Locations.** Remote team in India (no office today — `<office address if any>`). Production
server at `<hosting provider and region — owner to confirm; India region preferred>`.

**Boundaries and interfaces.** Data enters through: the dashboard (staff), webhooks from Meta,
Shopify, Resend, Razorpay, MSG91, Google RBM and app integrations (ingress), the public REST API
(API keys), the Shopify web pixel and website chat button, and the phone app API. Data leaves
through: provider APIs (Meta, Resend, MSG91, Google RBM, Shopify, Razorpay, Anthropic, Expo,
helpdesks), outbound webhooks to brand endpoints, data exports, and backups.

## 4. The system as it really is today

The security plan (`docs/plan/10-security-and-privacy.md`) describes a target design on Vercel,
Supabase and AWS. **What is built today is simpler.** Auditors test what is real, so this
section is the truth and the plan is the roadmap.

| Part             | Today                                                                                        | Evidence                                                 |
| ---------------- | -------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| Hosting          | One Ubuntu 24.04 VPS running web, ingress, worker and PostgreSQL 16, behind Nginx with HTTPS | `docs/DEPLOY.md`, `deploy/ecosystem.config.cjs`          |
| Network          | Firewall allows only SSH and HTTPS; database and apps listen on localhost                    | `docs/DEPLOY.md` §2                                      |
| Database         | PostgreSQL 16, forced row-level security on every tenant table, separate login roles         | `db/migrations/009_rls_policies.sql`, `013_auth.sql`     |
| Token encryption | AES-256-GCM per field, per-workspace data keys wrapped by a local key or AWS KMS             | `packages/crypto/src/envelope.ts`, `key-provider.ts`     |
| Backups          | Nightly `pg_dump`, 14 days on server, off-server copy via rclone, monthly restore check      | `deploy/backup.sh`, `deploy/restore-check.sh`            |
| Alerts           | Errors to a Slack/Discord webhook; external uptime monitors; worker heartbeat                | `docs/DEPLOY.md` §7                                      |
| Logs             | PM2 logs on the server; audit logs in the database                                           | `db/migrations/010_audit_and_guards.sql`, `041_…`        |
| CI               | Format, lint, typecheck, unit tests, build, migrations + RLS isolation test on every PR      | `.github/workflows/ci.yml`, `db/tests/run_validation.sh` |

## 5. Leadership and commitment (clause 5)

The owner of Nudgely is top management for the ISMS. The owner:

- approves the information security policy and every other policy in `policies/`;
- names the people in §6 and gives them time and budget;
- chairs the yearly management review (template: `management-review-template.md`);
- accepts or rejects residual risks above the acceptance level (see `policies/risk-management.md`);
- makes sure security is part of product decisions (for example, no feature ships that bypasses
  row-level security).

The information security policy is in [policies/information-security.md](policies/information-security.md).

## 6. Roles, responsibilities and authorities (clause 5.3)

Fill in the names. Do not leave a role empty: write "owner" if the owner holds it. A deputy is
needed for every role that has a deadline (incident response, CERT-In reporting).

| Role                        | Name                               | Deputy          | Responsibilities                                                                                                           |
| --------------------------- | ---------------------------------- | --------------- | -------------------------------------------------------------------------------------------------------------------------- |
| ISMS owner (top management) | <ISMS owner — name>                | <deputy — name> | Approves policies and risk acceptance; chairs management review; budget                                                    |
| Security lead               | <Security lead — name>             | <deputy — name> | Runs the programme day to day; risk register; access reviews; incident commander by default; evidence calendar             |
| CERT-In point of contact    | <CERT-In POC — name, phone, email> | <deputy — name> | Registered with CERT-In; files incident reports within 6 hours; answers CERT-In requests [EXT-VERIFY registration process] |
| DPDP grievance officer      | <Grievance officer — name, email>  | <deputy — name> | Answers data principals and brands on privacy complaints; published on `/privacy` (`LEGAL_GRIEVANCE_OFFICER`)              |
| Engineering lead            | <Engineering lead — name>          | <deputy — name> | Secure development, code review rules, dependency updates, backups and restore drills, server hardening                    |
| Support lead                | <Support lead — name>              | <deputy — name> | Brand-facing notices during incidents; forwards privacy requests; first line for brand access-review questions             |
| Internal auditor            | <Internal auditor — name or firm>  | —               | Yearly internal audit; must be independent of the area audited (an outside consultant is fine)                             |
| HR / people owner           | <HR owner — name>                  | —               | Screening, NDAs, onboarding and offboarding checklists, training records                                                   |
| Privacy counsel (external)  | <Counsel — firm>                   | —               | DPDP interpretation, DPA, notices, breach notification wording                                                             |
| All staff and contractors   | Everyone                           | —               | Follow policies; report events at once; complete training; protect devices                                                 |

## 7. Planning: risks and opportunities (clause 6.1)

- Method: [policies/risk-management.md](policies/risk-management.md) (likelihood × impact, 1–5).
- Current risks: [risk-register.md](risk-register.md).
- Controls chosen: [statement-of-applicability.md](statement-of-applicability.md).
- Risk treatment plan: the "Treatment" and "Planned action" columns of the risk register, plus
  [gap-assessment.md](gap-assessment.md).

## 8. Information security objectives (clause 6.2)

Each objective has a measure, a target and a source of data. They are reviewed at the
management review. Live numbers appear on Console → Compliance where marked (C11).

| #   | Objective                                        | Measure                                                           | Target                                    | Data source                                                                                                          |
| --- | ------------------------------------------------ | ----------------------------------------------------------------- | ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| O1  | No brand can see another brand's data            | Cross-tenant data incidents; RLS isolation test result in CI      | 0 incidents; 100% CI runs pass            | Incident register (C11); CI history                                                                                  |
| O2  | Strong sign-in for everyone with power           | % of Nudgely staff with two-step sign-in                          | 100% (enforced by code)                   | Console → Compliance overview: staff with two-step (C11)                                                             |
| O3  | Strong sign-in for brand owners and admins       | % of brand owners/admins with two-step sign-in                    | ≥ 60% by month 6, ≥ 80% by month 12       | Not a live console check yet: brand access reviews show two-step per member (C11); a platform-wide count is gap G-17 |
| O4  | Access stays right-sized                         | Quarterly staff access review done on time; findings closed       | 4 of 4 per year; 100% closed in 30 days   | Console → Compliance → Access reviews (C11)                                                                          |
| O5  | Backups actually restore                         | Restore drill done and passed; measured restore time              | 4 of 4 quarterly drills; RTO ≤ 8 h        | Console task "Backup restore drill" (C11)                                                                            |
| O6  | Data is not kept longer than the retention table | Nightly retention job success rate                                | ≥ 99% of nights succeed                   | `retention_runs` (C11)                                                                                               |
| O7  | Incidents handled on time                        | Reportable incidents filed with CERT-In within 6 hours            | 100%                                      | Incident register clock (C11)                                                                                        |
| O8  | Vulnerabilities fixed fast                       | Critical / high findings from pentest or advisories fixed         | Critical ≤ 7 days, high ≤ 30 days         | Pentest report; issue tracker                                                                                        |
| O9  | People know the rules                            | Staff who completed yearly awareness training and signed policies | 100% within 30 days of joining and yearly | Console task "Security awareness training"                                                                           |
| O10 | Service is available                             | Monthly uptime of dashboard and webhook server (external monitor) | ≥ 99.5%                                   | Uptime monitor reports                                                                                               |

## 9. Support (clause 7)

- **Resources:** budget lines in the README "What only the owner can do".
- **Competence:** role holders get training suited to the role (for example, the CERT-In POC
  reads the CERT-In Directions and FAQ; engineers take secure coding training). Records kept in
  the HR file.
- **Awareness:** yearly training for all staff; policy acknowledgement at joining
  (`policies/hr-security.md`).
- **Communication:** security news inside the team goes in the team chat security channel
  `<channel name>`. External communication during incidents follows
  `policies/incident-response.md`. The public `/security` page and `/.well-known/security.txt`
  (C11) tell outsiders how to report a vulnerability.
- **Documented information:** this folder, under Git version control. Records (evidence) live in
  Console → Compliance and the places listed in `evidence-calendar.md`.

## 10. Operation (clause 8)

Operational controls are described in each policy and listed in the SoA. Risk assessments run
quarterly and on major change (console task "Risk register review"). Risk treatment follows the
risk register.

## 11. Performance evaluation (clause 9)

- **Monitoring and measurement:** objectives in §8, live checks on Console → Compliance.
- **Internal audit:** once a year, see [internal-audit-plan.md](internal-audit-plan.md).
- **Management review:** once a year and after a serious incident, see
  [management-review-template.md](management-review-template.md).

## 12. Improvement (clause 10)

- Non-conformities (a control that did not run, an audit finding, an incident lesson) are logged
  as findings with an owner and due date. Until the C11 console has a findings list, log them as
  GitHub issues with the label `isms-finding`.
- Each finding gets a root cause and a corrective action. The security lead checks that the
  action worked before closing it.
- Lessons from incidents feed back into the risk register and policies.
