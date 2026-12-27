# Management review — template

| Field        | Value                                                      |
| ------------ | ---------------------------------------------------------- |
| Owner        | <ISMS owner — name>                                        |
| Version      | 0.1                                                        |
| Status       | Draft — needs owner approval                               |
| Review cycle | Held every 12 months and after any Sev 1 incident          |
| Approval     | Approved by \_\_\_\_\_\_\_\_\_\_\_\_ on \_\_\_\_\_\_\_\_\_ |

ISO 27001:2022 clause 9.3. SOC 2 CC1.2, CC2.3, CC4.2. Copy this file to
`management-review-<YYYY-MM>.md` for each meeting (or keep minutes elsewhere and link them in the
console task "Management review", C11).

---

## Meeting details

| Item           | Value                              |
| -------------- | ---------------------------------- |
| Date           |                                    |
| Chair          | <ISMS owner — name>                |
| Attendees      | Security lead, engineering lead, … |
| Period covered | from \_\_\_\_ to \_\_\_\_          |

## Inputs (ISO 9.3.2) — fill in before the meeting

| #   | Input                                                        | Summary / numbers                                                                      |
| --- | ------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| a   | Status of actions from previous reviews                      |                                                                                        |
| b   | Changes in external and internal issues                      | New laws or rules (DPDP Rules phases, CERT-In, Meta, Shopify); team or hosting changes |
| c   | Changes in needs and expectations of interested parties      | Brand security questionnaires, contract asks                                           |
| d   | Information security performance:                            |                                                                                        |
| d1  | — non-conformities and corrective actions                    | Open / closed findings                                                                 |
| d2  | — monitoring and measurement results                         | Objectives O1–O10 table below                                                          |
| d3  | — audit results                                              | Internal audit, pentest, SOC 2 / ISO audits                                            |
| d4  | — fulfilment of information security objectives              |                                                                                        |
| e   | Feedback from interested parties                             | Brand complaints, vulnerability reports via `/security`                                |
| f   | Results of risk assessment and status of risk treatment plan | Very high / high risks; accepted risks                                                 |
| g   | Opportunities for improvement                                |                                                                                        |

### Objectives scorecard

Numbers from Console → Compliance (C11) and the sources in `00-isms-scope-and-context.md` §8.

| #   | Objective                           | Target                             | Actual | Met? |
| --- | ----------------------------------- | ---------------------------------- | ------ | ---- |
| O1  | No cross-brand data incidents       | 0; 100% CI RLS test pass           |        |      |
| O2  | Staff with two-step sign-in         | 100%                               |        |      |
| O3  | Brand owners/admins with two-step   | ≥ 60% (month 6) / ≥ 80% (month 12) |        |      |
| O4  | Quarterly access reviews on time    | 4 of 4                             |        |      |
| O5  | Restore drills passed; RTO          | 4 of 4; ≤ 8 h                      |        |      |
| O6  | Retention job success               | ≥ 99% of nights                    |        |      |
| O7  | CERT-In reports within 6 hours      | 100%                               |        |      |
| O8  | Vulnerability fix times             | Critical ≤ 7 d; high ≤ 30 d        |        |      |
| O9  | Training and policy acknowledgement | 100%                               |        |      |
| O10 | Uptime                              | ≥ 99.5%                            |        |      |

### Incidents in the period

| Ref | Severity | Personal data | CERT-In reported in time | Root cause | Actions done |
| --- | -------- | ------------- | ------------------------ | ---------- | ------------ |
|     |          |               |                          |            |              |

## Discussion notes

\_\_\_

## Outputs (ISO 9.3.3) — decisions

| #   | Decision or action                                            | Owner | Due |
| --- | ------------------------------------------------------------- | ----- | --- |
| 1   | Changes to scope, policies or objectives                      |       |     |
| 2   | Risks accepted (list IDs and scores)                          |       |     |
| 3   | Resources and budget (tools, auditors, people)                |       |     |
| 4   | Improvement actions                                           |       |     |
| 5   | Is the ISMS suitable, adequate and effective? (yes / no, why) |       |     |

## Sign-off

Chair: \_\_\_\_\_\_\_\_\_\_\_\_ Date: \_\_\_\_\_\_\_\_\_\_\_\_
