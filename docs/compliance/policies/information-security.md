# Information security policy

| Field        | Value                                                      |
| ------------ | ---------------------------------------------------------- |
| Owner        | <ISMS owner — name>                                        |
| Version      | 0.1                                                        |
| Status       | Draft — needs owner approval                               |
| Review cycle | Every 12 months                                            |
| Approval     | Approved by \_\_\_\_\_\_\_\_\_\_\_\_ on \_\_\_\_\_\_\_\_\_ |

ISO 27001:2022 clause 5.2, Annex A 5.1, 5.2, 5.4, 5.36, 5.37. SOC 2 CC1.1, CC2.2, CC5.3.

## 1. Why we have this policy

Brands trust Nudgely with their customers' personal data and with keys that send messages in
their name. Losing that trust ends the business. This policy sets out what we promise and how we
keep the promise.

## 2. What we commit to

1. **Keep each brand's data apart.** The database itself blocks one brand from seeing another's
   rows (row-level security). No feature may bypass it.
2. **Protect secrets.** Provider tokens and keys are encrypted at rest and never logged.
3. **Give the least access needed.** Staff and brand users get only what their role needs.
   Strong sign-in is required for anyone with power.
4. **Know what happened.** Important actions are logged in append-only audit logs.
5. **Be ready for bad days.** We back up, test restores, and have an incident plan that meets
   the CERT-In 6-hour rule [EXT-VERIFY].
6. **Follow the law and platform rules.** DPDP Act 2023, CERT-In Directions, IT Act, TRAI DLT,
   Meta and Shopify terms [EXT-VERIFY].
7. **Be honest.** We never claim a certification we do not hold. No badges until a report or
   certificate exists.
8. **Improve all the time.** We review risks every quarter and this programme every year.

## 3. Who this applies to

Everyone who works on Nudgely: employees, contractors, interns and agencies with access to our
systems or data. It covers all systems in the ISMS scope (`../00-isms-scope-and-context.md` §3).

## 4. The policy set

This policy is the top of the tree. These policies sit under it and have the same force:

| Policy                                                                 | Main topic                                 |
| ---------------------------------------------------------------------- | ------------------------------------------ |
| [access-control.md](access-control.md)                                 | Accounts, roles, two-step sign-in, reviews |
| [acceptable-use.md](acceptable-use.md)                                 | Staff rules for systems and data           |
| [asset-management.md](asset-management.md)                             | Inventory, data classes, disposal          |
| [cryptography-and-keys.md](cryptography-and-keys.md)                   | Encryption and key handling                |
| [secure-development-and-change.md](secure-development-and-change.md)   | Coding, review, testing, release           |
| [logging-and-monitoring.md](logging-and-monitoring.md)                 | Logs, alerts, clocks                       |
| [incident-response.md](incident-response.md)                           | Incidents, CERT-In, DPDP, notices          |
| [business-continuity-and-backup.md](business-continuity-and-backup.md) | Backups, restore, continuity               |
| [vendor-and-subprocessor.md](vendor-and-subprocessor.md)               | Suppliers and sub-processors               |
| [data-retention-and-deletion.md](data-retention-and-deletion.md)       | How long data is kept, how it is deleted   |
| [privacy-and-data-protection.md](privacy-and-data-protection.md)       | DPDP duties                                |
| [hr-security.md](hr-security.md)                                       | Hiring, training, leaving                  |
| [physical-and-remote-work.md](physical-and-remote-work.md)             | Remote work, devices, data centres         |
| [risk-management.md](risk-management.md)                               | Risk method                                |

## 5. Roles

- **Owner (top management):** approves policies, accepts risks, funds the programme.
- **Security lead:** runs the programme, keeps the evidence calendar, leads incidents.
- **Every person:** follows the policies and reports anything suspicious at once to the security
  lead (`<security contact email or channel>`).

Full roles table: `../00-isms-scope-and-context.md` §6.

## 6. Operating procedures

Procedures that people run by hand are written down where they are used:
`docs/DEPLOY.md` (server setup, backups, updates), `deploy/*.sh` (backup, restore check,
update), and the steps sections of each policy. If a procedure changes, the document changes in
the same pull request.

## 7. Compliance and exceptions

- The security lead checks compliance with policies through the evidence calendar, access
  reviews and the yearly internal audit.
- An exception must be asked for in writing (an issue with label `isms-exception`), say why,
  how long, and what reduces the risk meanwhile. The owner approves or rejects. Exceptions last
  at most 6 months, then are reviewed.
- Breaking a policy on purpose may lead to disciplinary action (`hr-security.md` §6).

## 8. Review

The owner reviews this policy every 12 months, after a major incident, or after a big change to
the product or team (for example, moving off the single server).
