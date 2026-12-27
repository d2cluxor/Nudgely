# Internal audit plan

| Field        | Value                                                      |
| ------------ | ---------------------------------------------------------- |
| Owner        | <ISMS owner — name>                                        |
| Version      | 0.1                                                        |
| Status       | Draft — needs owner approval                               |
| Review cycle | Every 12 months                                            |
| Approval     | Approved by \_\_\_\_\_\_\_\_\_\_\_\_ on \_\_\_\_\_\_\_\_\_ |

ISO 27001:2022 clause 9.2; Annex A 5.35. SOC 2 CC4.1, CC4.2.

## 1. Purpose

An internal audit checks, before the outside auditors do, that (a) the ISMS meets ISO 27001 and our
own policies, and (b) the controls really run. ISO requires one full cycle before the Stage 1
audit. It also gives the SOC 2 auditor comfort under CC4.1.

## 2. Who audits

- `<Internal auditor — name or firm>`. An outside consultant with ISO 27001 Lead Auditor or
  Internal Auditor training is the simplest choice for a small team [EXT-VERIFY typical cost].
- The auditor must not audit their own work. If a team member audits, they may not audit an area
  they run (for example the engineering lead cannot audit change management).
- The owner appoints the auditor in writing.

## 3. Programme (one cycle per year)

Cover every clause 4–10 and every applicable Annex A theme at least once a year. Areas with
higher risk get deeper sampling.

| Area                                    | Clauses / controls       | Depth (risk-based)       | Quarter           |
| --------------------------------------- | ------------------------ | ------------------------ | ----------------- |
| ISMS core: scope, risk, SoA, objectives | 4, 5, 6, 7.5, 9.1        | Full                     | Q3                |
| Access control and privileged access    | 5.15–5.18, 8.2, 8.3, 8.5 | Deep (risks R-04, R-05)  | Q3                |
| Tenant isolation and secure development | 8.25–8.29, 8.32, 8.4     | Deep (R-01)              | Q3                |
| Cryptography and keys                   | 8.24, 5.17               | Normal                   | Q3                |
| Logging, monitoring, clocks             | 8.15–8.17                | Deep (R-18)              | Q3                |
| Incident management                     | 5.24–5.28, 6.8           | Deep (R-17)              | Q3                |
| Backup and continuity                   | 5.29, 5.30, 8.13, 8.14   | Deep (R-06, R-07)        | Q3                |
| Retention, deletion, privacy            | 5.34, 8.10               | Normal                   | Q3                |
| Vendors and cloud                       | 5.19–5.23                | Normal                   | Q3                |
| People                                  | 6.1–6.8                  | Normal                   | Q3                |
| Devices and physical                    | 7.x, 8.1                 | Light (mostly inherited) | Q3                |
| Improvement and management review       | 9.3, 10                  | Full                     | Q4 (after review) |

"Q3" = the third quarter after policy approval, so that at least two quarters of evidence exist.

## 4. How to audit each area

1. Read the policy and the SoA rows.
2. Interview the control owner: "show me how you do this".
3. Sample evidence. Suggested samples:
   - Access reviews: all of the last two quarters; check removals were done.
   - Pull requests: 10 random merged PRs; each had passing CI and, once required, a reviewer
     other than the author.
   - Leavers: all in the period; access removed within 24 hours (check console staff list,
     GitHub, hosting).
   - Joiners: all in the period; contract, NDA, screening, policy signature, training.
   - Restore drills: all in the period; measured RTO.
   - Retention runs: 10 random nights in `retention_runs`; check no errors or follow-up done.
   - Incidents: all; CERT-In decision recorded; root cause present; reportable ones filed in 6 hours.
   - Staff brand openings: 10 random rows in the platform audit log; reasons make sense.
   - Vendors: the 5 most critical; current report or questionnaire on file.
4. Test one technical control directly, for example run `bash db/tests/run_validation.sh`
   locally and confirm the RLS isolation test passes, or try to open the console without
   two-step sign-in on a test account.
5. Record each result as **Conforms**, **Observation** (could be better), **Minor
   non-conformity** (a slip that does not break the system), or **Major non-conformity**
   (control missing or failing in a way that breaks the requirement).

## 5. Report

The auditor writes a short report: scope, dates, people interviewed, samples taken, findings with
evidence, and an overall opinion. The report is attached to the console task "Internal audit"
(C11) and goes to the management review.

## 6. Follow-up

- Each finding gets an owner, a root cause and a corrective action with a date (major: 30 days;
  minor: 90 days).
- Track findings as GitHub issues labelled `isms-finding` until the console has a findings list.
- The auditor or security lead checks that the action worked before closing.

## 7. Checklist template

| #   | Requirement / control | Question asked | Evidence seen (file, record, screenshot) | Result | Finding ID |
| --- | --------------------- | -------------- | ---------------------------------------- | ------ | ---------- |
| 1   |                       |                |                                          |        |            |
| 2   |                       |                |                                          |        |            |
